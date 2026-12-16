// routes/engagement.routes.js
const express = require('express');
const router = express.Router();
const auth = require('../middleware/auth.middleware');
const EngagementProfile = require('../models/EngagementProfile');
const UserBadge = require('../models/UserBadge');
const Reward = require('../models/Reward');
const Offer = require('../models/Offer');
const RewardRedemption = require('../models/RewardRedemption');
const Notification = require('../models/Notification');
const { voucherClaimOpen, voucherExpiry, hasVoucherEligibility, genderAllocation, voucherAllocation, localTime, canRedeemVoucher } = require('../services/engagement/brandVoucher');
const VoucherCampaign = require('../models/VoucherCampaign');
const voucherCampaigns = require('../services/engagement/voucherCampaigns');
const { brandReport } = require('../services/engagement/voucherReports');
const voucherWallet = require('../services/engagement/voucherWallet');
const voucherGifts = require('../services/engagement/voucherGifts');
const voucherOffer = require('../services/engagement/voucherOffer');
const VoucherCounter = require('../models/VoucherCounter');
const voucherQr = require('../services/engagement/voucherQr');
const { createRewardCode, brandStockLeft, extraStockLeft, markUsed } = require('../services/engagement/rewardStock');
const rewardRules = require('../services/engagement/rewardRules');
const PointsLedger = require('../models/PointsLedger');
const SavedItem = require('../models/SavedItem');
const User = require('../models/User');
const cfg = require('../config/engagement.config');
const missions = require('../services/engagement/missions');
const { recordSafe } = require('../services/domainEvents');
const streakSvc = require('../services/engagement/streak');
const drops = require('../services/engagement/drops');
const goalsSvc = require('../services/engagement/goals'); // P5c (onboardingGoals, homeNextAction)
const { track } = require('../services/engagement');
const { dayKey, semesterKey } = require('../utils/karachiTime');
const { rewardRedeemMethod, redemptionRedeemMethod, rewardRedeemMethods, redemptionRedeemMethods } = require('../utils/redeemMethod');
const { brandStudent, brandStudentPopulate } = require('../utils/brandStudent');
const CodeGenerator = require('../services/codeGenerator');
const mongoose = require('mongoose');   // 🆕
const { total: totalBadges } = require('../config/badges'); // ✅ FIXED
const GENERIC_500 = "Something went wrong. Please try again."; // 500s never send internal error text to the client

function requireAuth(req, res, next) {
  if (req.isGuest) return res.status(401).json({ message: 'Authentication required' });
  next();
}
// ============================================================
// BRAND REDEMPTION — verification + marking used
// Rule:
//   • If reward.brand is set  → only that brand can redeem
//   • If reward.brand is null → ANY brand can redeem (platform-wide)
// ============================================================

// Helper: ensure the caller is a brand
async function requireBrand(req, res, next) {
  if (req.isGuest) {
    return res.status(401).json({ message: 'Authentication required' });
  }
  const user = await User.findById(req.userId).select('role').lean();
  if (!user || user.role !== 'brand') {
    return res.status(403).json({ message: 'Brand access required' });
  }
  next();
}

// Helper: can this brand redeem this reward?
// Returns { allowed: bool, reason?: string }
function canBrandRedeem(brandId, redemption) {
  const brands = rewardRules.brandIdsForRedemption(redemption);
  const allowed = brands.length === 0 || brands.some(id => String(id) === String(brandId));
  return { allowed, reason: allowed ? null : 'this code is not for your brand' };
}

async function brandHistoryFilter(brandId) {
  const rewards = await Reward.find({ $or: [{ brand: brandId }, { brands: brandId }] }).select('_id').lean();
  return { wallet: { $exists: false }, $or: [
    ...rewardRules.issuedForBrand(brandId),
    { usedBy: brandId },
    {
      'snapshot.brands': { $exists: false }, 'snapshot.brand': { $exists: false },
      rewardBrand: null, reward: { $in: rewards.map(reward => reward._id) },
    },
  ] };
}

// ────────────────────────────────────────────────────────────
// POST /api/engagement/brand/redemptions/lookup
// Brand staff enters a code → returns validity + details
// ────────────────────────────────────────────────────────────
// at most 30 checks a minute per brand account (fix/rewards-batch-a): plenty for a busy counter, far too few to guess codes
const lookupLimit = require('express-rate-limit').rateLimit({
  windowMs: 60_000, limit: 30, keyGenerator: req => String(req.userId),
  message: { valid: false, reason: 'Too many code checks. Wait a minute and try again.' },
});
router.post('/brand/redemptions/lookup', auth, requireBrand, lookupLimit, async (req, res) => {
  try {
    const { code, qr } = req.body || {};
    const scan = qr && voucherQr.read(qr, 'voucher-scan');
    // every scan token comes from this brand's own counter QR (the student-shown QR without a brand is gone)
    if (qr && (!scan || scan.brand !== String(req.userId))) return res.status(400).json({ valid: false, reason: 'Scan a fresh voucher QR from the student app.' });
    if (!code && !scan) {
      return res.status(400).json({ valid: false, reason: 'code required' });
    }

    const normalized = String(code).trim().toUpperCase();

    const redemption = await RewardRedemption.findOne(scan ? { _id: scan.sub } : { code: normalized })
      .populate(brandStudentPopulate('user'))
      .populate({
        path: 'reward',
        select: 'title description costPoints kind brand brands validDays active',
        populate: { path: 'brand', select: 'name brandName logo' },
      })
      .lean();

    if (!redemption) {
      return res.status(404).json({ valid: false, reason: 'code not found' });
    }

    // ✅ Enforce brand ownership rule
    const check = canBrandRedeem(req.userId, redemption);
    if (!check.allowed) {
      return res.status(403).json({
        valid: false,
        reason: check.reason,
      });
    }
    // feat/account-suspension: a suspended student's vouchers are paused (kept for when the suspension ends)
    const pausedLookup = await require('../services/suspension').pausedStudent(redemption.user?._id || redemption.user);
    if (pausedLookup) return res.status(403).json({ valid: false, reason: pausedLookup.message, code: pausedLookup.code });

    const voucher = redemption.snapshot?.voucher;
    const v2 = voucher?.version === 2;
    // how this code redeems (feat/redeem-methods): a scan only when it has "qr", a typed code only when it has "code".
    // Both ways end in the same review and the same confirm below (a confirmation token for this brand), so every
    // voucher rule applies to a typed code exactly as to a scan.
    const methods = redemptionRedeemMethods(redemption);
    if (scan && !methods.includes('qr')) return res.status(400).json({ valid: false, reason: 'This reward is redeemed with its code, not a scan.' });
    if (!scan && !methods.includes('code')) return res.status(400).json({ valid: false, reason: 'Scan this voucher from the student app.' });
    if (scan && (scan.version || 0) !== (redemption.giftVersion || 0)) return res.status(400).json({ valid: false, reason: 'Scan a fresh voucher QR.' });
    if (redemption.wallet) {
      // The lookup populates user details only for legacy responses. Wallet checks need the user id.
      const wallet = { ...redemption, user: redemption.user?._id || redemption.user };
      const { row, reason } = await voucherWallet.checkWallet(wallet, req.userId);
      if (reason) return res.status(400).json({ valid: false, reason });
      const branches = row.rules.branchIds?.length ? await require('../models/Branch')
        .find({ _id: { $in: row.rules.branchIds }, brand: req.userId }).select('name').lean() : [];
      return res.json({ valid: true, confirmation: voucherQr.sign(wallet._id, 'voucher-confirm', String(req.userId), wallet.giftVersion),
        redemption: { _id: wallet._id, status: 'active', expiresAt: wallet.expiresAt, reward: {
          title: row.title, description: row.description, benefit: row.benefit, brand: row.brandName,
          voucher: { ...row.rules, branches },
        } },
      });
    }
    const voucherBranches = voucher?.branchIds?.length ? await require('../models/Branch')
      .find({ _id: { $in: voucher.branchIds }, brand: req.userId }).select('name').lean() : [];
    const expired = new Date(redemption.expiresAt) < new Date();
    const paused = voucher && !v2 && !redemption.reward?.active;
    const usable = redemption.status === 'active' && !expired && !paused;

    // Figure out the brand display name
    const issuedBrands = rewardRules.brandIdsForRedemption(redemption);
    const brands = issuedBrands.length
      ? await User.find({ _id: { $in: issuedBrands } }).select('name brandName').lean()
      : [];
    const brandNames = new Map(brands.map(brand => [String(brand._id), brand.brandName || brand.name]));

    res.json({
      valid: usable,
      confirmation: usable ? voucherQr.sign(redemption._id, 'voucher-confirm', String(req.userId), redemption.giftVersion) : undefined,
      reason: !usable ? (expired ? 'expired' : paused ? 'voucher paused' : redemption.status) : null,
      redemption: {
        _id: redemption._id,
        code: methods.includes('code') ? redemption.code : undefined,
        status: redemption.status,
        costPoints: redemption.costPoints,
        createdAt: redemption.createdAt,
        expiresAt: redemption.expiresAt,
        usedAt: redemption.usedAt,
        // brands see the student's first name and university only (feat/brand-privacy)
        // a QR-only brand voucher shows no student, as before; anything a code can redeem shows first name + university
        user: v2 && !methods.includes('code') ? null : brandStudent(redemption.user),
        reward: {
          title: redemption.reward?.title || redemption.snapshot?.title,
          description:
            redemption.snapshot?.description || redemption.reward?.description,
          kind: redemption.snapshot?.kind || redemption.reward?.kind,
          redeemMethod: redemptionRedeemMethod(redemption),
          redeemMethods: methods,
          terms: redemption.snapshot?.terms,
          voucher: voucher ? { ...voucher, branches: voucherBranches } : undefined,
          benefit: redemption.snapshot?.benefit?.kind ? redemption.snapshot.benefit : null,
          brand: issuedBrands.length ? issuedBrands.map(id => brandNames.get(String(id)) || 'Brand').join(', ') : null,
          // an older reward saved for all brands (feat/brand-privacy: new rewards must name their brands)
          platformWide: !issuedBrands.length,
        },
      },
    });
  } catch (err) {
    console.error('[brand/lookup]', err);
    res.status(500).json({ valid: false, reason: GENERIC_500 });
  }
});

// ────────────────────────────────────────────────────────────
// POST /api/engagement/brand/redemptions/:id/use
// Brand marks a code as used
// ────────────────────────────────────────────────────────────
router.post('/brand/redemptions/:id/use', auth, requireBrand, async (req, res) => {
  try {
    const redemption = await RewardRedemption.findById(req.params.id).populate(
      'reward',
      'brand brands title kind active'
    ).lean();

    if (!redemption) {
      return res.status(404).json({ message: 'redemption not found' });
    }

    // ✅ Enforce brand ownership rule
    const check = canBrandRedeem(req.userId, redemption);
    if (!check.allowed) {
      return res.status(403).json({ message: check.reason });
    }
    const pausedUse = await require('../services/suspension').pausedStudent(redemption.user); // feat/account-suspension
    if (pausedUse) return res.status(403).json(pausedUse);

    if (redemption.status !== 'active') {
      return res.status(400).json({
        message: `already ${redemption.status}`,
        status: redemption.status,
      });
    }

    if (new Date(redemption.expiresAt) < new Date()) {
      await RewardRedemption.updateOne({ _id: redemption._id, status: 'active' }, { $set: { status: 'expired' }, $unset: { brandStockSlot: '', universityStockSlot: '', genderStockSlot: '' } });
      return res
        .status(400)
        .json({ message: 'code expired', status: 'expired' });
    }

    const voucher = redemption.snapshot?.voucher;
    // a QR brand voucher, or any code that can be scanned (feat/redeem-methods), is confirmed only with the token its
    // review handed out, scan or typed code alike: one review, one confirm, and one use whichever way it came
    if (voucher?.version === 2 || redemptionRedeemMethods(redemption).includes('qr')) {
      const confirmation = voucherQr.read(req.body?.confirmation, 'voucher-confirm');
      if (!confirmation || confirmation.sub !== String(redemption._id) || confirmation.brand !== String(req.userId) || (confirmation.version || 0) !== (redemption.giftVersion || 0)) {
        return res.status(403).json({ message: 'Scan a fresh voucher QR before confirming redemption.' });
      }
    }
    if (redemption.wallet) {
      const now = new Date();
      const lease = new Date(+now + 60000);
      const lock = await RewardRedemption.findOneAndUpdate({ _id: redemption._id, status: 'active', expiresAt: { $gt: now },
        ...(redemption.giftVersion == null ? { giftVersion: null } : { giftVersion: redemption.giftVersion }),
        $or: [{ walletLockUntil: null }, { walletLockUntil: { $lte: now } }],
      }, { $set: { walletLockUntil: lease } }, { returnDocument: 'after' }).lean();
      if (!lock) return res.status(409).json({ message: 'This wallet voucher is unavailable or another redemption is in progress.' });
      try {
        const used = await voucherWallet.redeemWallet(lock, req.userId, req.body || {});
        return res.json({ ok: true, redemption: { _id: used._id, status: 'used', bill: used.bill, usedAt: used.usedAt } });
      } catch (error) {
        if (error instanceof TypeError || ['VOUCHER_ALREADY_USED', 'BRAND_STOCK_UNAVAILABLE', 'VOUCHER_USER_LIMIT'].includes(error.code)) {
          return res.status(400).json({ message: error.message });
        }
        throw error;
      } finally {
        await RewardRedemption.updateOne({ _id: redemption._id, walletLockUntil: lease }, { $unset: { walletLockUntil: '' } });
      }
    }
    const voucherError = canRedeemVoucher(voucher, redemption.reward?.active, req.body || {});
    if (voucherError) return res.status(400).json({ message: voucherError });
    if (voucher?.branchIds?.length && !await require('../models/Branch').exists({ _id: req.body.branchId, brand: req.userId })) {
      return res.status(400).json({ message: 'This branch is no longer available.' });
    }

    let bill;
    try {
      bill = voucherOffer.calculate(redemption.snapshot?.benefit, voucher, req.body || {});
    } catch (err) {
      return res.status(400).json({ message: err.message });
    }

    if (!bill && rewardRules.billBelowMinimum(redemption.snapshot?.benefit, req.body?.billAmount)) {
      const minimum = redemption.snapshot.benefit.minBillAmount.toLocaleString('en-PK');
      return res.status(400).json({ message: `This reward requires a minimum bill of PKR ${minimum}.`, code: 'BELOW_MINIMUM_BILL' });
    }

    // one conditional update: only one of two simultaneous "use" taps succeeds
    const branchLimit = voucher?.branchStock?.find(row => String(row.branch) === String(req.body?.branchId))?.stock;
    if (voucher?.branchStock?.length && branchLimit == null) return res.status(400).json({ message: 'Choose a branch allocated voucher stock.' });
    const used = await markUsed(
      { _id: redemption._id, status: 'active', expiresAt: { $gt: new Date() },
        ...(voucher?.version === 2 ? { giftVersion: redemption.giftVersion ?? null, ...voucherGifts.idle(new Date()) } : {}),
      },
      { status: 'used', usedAt: new Date(), usedBy: req.userId, ...(voucher?.branchIds?.length ? { usedBranch: req.body.branchId } : {}), ...(bill ? { bill } : {}) },
      redemption.reward?._id || redemption.reward, req.body?.branchId, branchLimit
    ).catch(error => {
      if (error.code === 'BRANCH_STOCK_UNAVAILABLE') return null;
      throw error;
    });
    if (!used) {
      return res.status(400).json({ message: branchLimit == null ? 'This reward can no longer be used.' : 'This branch has no stock left or the voucher is no longer active.' });
    }
    await voucherOffer.awardCashback(used).catch(error => console.error('[voucher cashback]', error.message));
    try {
      const brand = await User.findById(req.userId).select('brandName name').lean().catch(() => req.user);
      const title = (redemption.snapshot?.title || redemption.reward?.title || 'Your reward').slice(0, 120);
      const brandName = (brand?.brandName || brand?.name || 'the brand').slice(0, 80);
      await Notification.create({
        recipient: used.voucherOwner || used.user,
        title: 'Reward used',
        description: `${title} was marked as used by ${brandName}.`,
        type: 'System',
        icon: 'gift',
        mood: 'sorted',
        metadata: {
          event: 'points_reward_used',
          pushType: 'points_reward_used',
          route: 'Rewards',
          recipientId: String(used.user),
          params: { usedRedemptionId: String(used._id) },
        },
      });
    } catch (err) {
      console.error('[brand/use] reward notification failed:', err.message);
    }
    await recordSafe('reward.used', String(redemption._id), {
      actor: req.userId, subject: { kind: 'RewardRedemption', id: redemption._id },
      data: { reward: String(redemption.reward) },
    });
    redemption.status = used.status;
    redemption.usedAt = used.usedAt;

    res.json({
      ok: true,
      redemption: {
        _id: redemption._id,
        code: redemption.code,
        status: redemption.status,
        usedAt: redemption.usedAt,
        ...(bill ? { bill } : {}),
      },
    });
  } catch (err) {
    console.error('[brand/use]', err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// ────────────────────────────────────────────────────────────
// POST /api/engagement/brand/redemptions/auto-expire
// Brand runs this (or cron) to expire past-due codes
// ────────────────────────────────────────────────────────────
router.post('/brand/redemptions/auto-expire', auth, requireBrand, async (req, res) => {
  try {
    // ✅ Only expire codes this brand owns OR this brand used
    const result = await RewardRedemption.updateMany(
      {
        ...await brandHistoryFilter(req.userId),
        status: 'active',
        expiresAt: { $lt: new Date() },
      },
      { $set: { status: 'expired' }, $unset: { brandStockSlot: '', universityStockSlot: '', genderStockSlot: '' } }
    );
    res.json({ ok: true, expired: result.modifiedCount });
  } catch (err) {
    console.error("[engagement.routes.js]", err?.message || err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// ────────────────────────────────────────────────────────────
// GET /api/engagement/brand/redemptions
// Brand sees:
//   • codes for THEIR rewards
//   • codes THIS brand marked as used
// ────────────────────────────────────────────────────────────
router.get('/brand/redemptions', auth, requireBrand, async (req, res) => {
  try {
    const items = await RewardRedemption.find(await brandHistoryFilter(req.userId))
      .sort({ createdAt: -1 })
      .limit(500)
      .populate(brandStudentPopulate('user'))
      .populate('reward', 'title costPoints brand')
      .lean();

    const enriched = items.filter(r => r.snapshot?.voucher?.version !== 2).map((r) => ({
      _id: r._id,
      code: r.code,
      status: r.status,
      costPoints: r.costPoints,
      createdAt: r.createdAt,
      expiresAt: r.expiresAt,
      usedAt: r.usedAt,
      user: brandStudent(r.user),
      rewardTitle: r.snapshot?.title || r.reward?.title || 'reward',
      redeemMethod: redemptionRedeemMethod(r),
      redeemMethods: redemptionRedeemMethods(r),
      bill: r.bill,
    }));

    res.json({ items: enriched });
  } catch (err) {
    console.error("[engagement.routes.js]", err?.message || err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// ────────────────────────────────────────────────────────────
// GET /api/engagement/brand/redeem-stats
// Stats for codes this brand owns OR used
// ────────────────────────────────────────────────────────────
router.get('/brand/voucher-report', auth, requireBrand, async (req, res, next) => {
  try {
    res.json(await brandReport(req.userId, req.query));
  } catch (error) {
    if (error instanceof TypeError) return res.status(400).json({ message: error.message });
    next(error);
  }
});

router.get('/brand/voucher-approvals', auth, requireBrand, async (req, res, next) => {
  try {
    const rows = await VoucherCampaign.find({ 'approval.brandRequired': true, 'approval.requiredBrands': req.userId })
      .select('title description funding approval.brandApprovals').lean();
    res.json(rows.map(row => ({ _id: row._id, title: row.title, description: row.description, funding: row.funding,
      approved: row.approval.brandApprovals.some(item => String(item.brand) === String(req.userId)),
    })));
  } catch (error) { next(error); }
});

router.post('/brand/voucher-approvals/:id', auth, requireBrand, async (req, res, next) => {
  try {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.sendStatus(404);
    const scope = { _id: req.params.id, 'approval.brandRequired': true, 'approval.requiredBrands': req.userId };
    const result = await VoucherCampaign.findOneAndUpdate({ ...scope, 'approval.brandApprovals.brand': { $ne: req.userId } },
      { $push: { 'approval.brandApprovals': { brand: req.userId, approvedAt: new Date() } } }, { returnDocument: 'after' });
    if (!result && !await VoucherCampaign.exists(scope)) return res.sendStatus(404);
    if (result) await recordSafe('voucher.campaign.brand-approved', `${result._id}:${req.userId}`, {
      actor: req.userId, subject: { kind: 'VoucherCampaign', id: result._id },
    });
    res.json({ approved: true });
  } catch (error) { next(error); }
});

router.get('/brand/redeem-stats', auth, requireBrand, async (req, res) => {
  try {
    const match = await brandHistoryFilter(req.userId);

    const [total, active, used, expired, cancelled] = await Promise.all([
      RewardRedemption.countDocuments(match),
      RewardRedemption.countDocuments({ ...match, status: 'active' }),
      RewardRedemption.countDocuments({ ...match, status: 'used' }),
      RewardRedemption.countDocuments({ ...match, status: 'expired' }),
      RewardRedemption.countDocuments({ ...match, status: 'cancelled' }),
    ]);

    const usedRedemptions = await RewardRedemption.find({
      usedBy: req.userId,
      status: 'used',
    })
      .select('costPoints')
      .lean();
    const pointsLiability = usedRedemptions.reduce(
      (s, r) => s + (r.costPoints || 0),
      0
    );

    res.json({ total, active, used, expired, cancelled, pointsLiability });
  } catch (err) {
    console.error("[engagement.routes.js]", err?.message || err);
    res.status(500).json({ message: GENERIC_500 });
  }
});
// ============================================================
// GET /api/engagement/me
// ============================================================
// routes/engagement.routes.js — /me endpoint (COMPLETE FIX)

router.get('/me', auth, async (req, res) => {
  try {
    if (req.isGuest) {
      return res.json({ guest: true, flags: cfg.flags(cfg.STAGE) });
    }

    const userIdObj = new mongoose.Types.ObjectId(req.userId);

    // fix/meta-health (speed): the four reads don't depend on each other: one round trip to the database instead of
    // four in a row (the ledger total keeps its own fallback to the profile below)
    const [profile, earnedBadges, userDoc, ledgerAgg] = await Promise.all([
      EngagementProfile.findOne({ user: req.userId }).lean(),
      UserBadge.countDocuments({ user: req.userId }),
      User.findById(req.userId).select('referralCount referralCode').lean(),
      // One pass over my positive ledger rows (was three aggregates every 60 s poll):
      // total, and the part whose reason starts with "referral". Activity = the rest.
      PointsLedger.aggregate([
        { $match: { user: userIdObj, delta: { $gt: 0 } } },
        {
          $group: {
            _id: null,
            total: { $sum: '$delta' },
            referral: {
              $sum: {
                $cond: [{ $eq: [{ $substrCP: [{ $ifNull: ['$reason', ''] }, 0, 8] }, 'referral'] }, '$delta', 0],
              },
            },
          },
        },
      ]).then(([agg] = []) => ({ agg }), (e) => ({ error: e })),
    ]);
    const today = dayKey();
    const flags = cfg.flags(cfg.STAGE);
    const sortedCount = profile?.sortedCount || 0;
    const total = 8;

    const cards = missions.FEATURES.map((f) => {
      const sorted = !!profile?.sorted?.[f];
      const snooze = (profile?.snoozes || []).find(
        (s) => s.feature === f && new Date(s.until) > new Date()
      );
      return {
        feature: f,
        mood: sorted ? 'sorted' : 'broke',
        sorted,
        sortedAt: profile?.sorted?.[f] || null,
        lineBefore: missions.LINES[f].before,
        lineAfter: missions.LINES[f].after,
        route: missions.ROUTES[f].route,
        params: missions.ROUTES[f].params,
        snoozedUntil: snooze?.until || null,
      };
    });

    const next = missions.nextCard(profile);
    const streakHealth = streakSvc.healthOf(profile?.streak, today);
    const referralCount = userDoc?.referralCount || 0;
    const referralCode = userDoc?.referralCode || '';

    // ═══════════════════════════════════════════════════════════
    // 🆕 DERIVE ALL POINTS FROM LEDGER (source of truth)
    // ═══════════════════════════════════════════════════════════
    let lifetime = 0;
    let lifetimeReferral = 0;
    let lifetimeActivity = 0;

    try {
      if (ledgerAgg.error) throw ledgerAgg.error;
      const agg = ledgerAgg.agg;
      lifetime = agg?.total || 0;
      lifetimeReferral = agg?.referral || 0;
      lifetimeActivity = lifetime - lifetimeReferral;
    } catch (e) {
      console.warn('[engagement/me] ledger agg failed:', e.message);
      lifetime = profile?.points?.lifetime || 0;
      lifetimeReferral = profile?.points?.lifetimeReferral || 0;
      lifetimeActivity = Math.max(0, lifetime - lifetimeReferral);
    }

    // Fallback if ledger is empty but profile has values
    if (lifetime === 0 && (profile?.points?.lifetime || 0) > 0) {
      lifetime = profile.points.lifetime;
      lifetimeReferral = profile.points.lifetimeReferral || 0;
      lifetimeActivity = Math.max(0, lifetime - lifetimeReferral);
    }

    const balance = profile?.points?.balance || 0;
    const verifiedReferralCount = profile?.verifiedReferralCount || 0;
    const tiersIssued = profile?.level?.tiersIssued || [];

    let nextTier = null;
    try {
      const { nextTierStatus } = require('../services/engagement/levels');
      const syntheticProfile = {
        ...profile,
        points: { ...(profile?.points || {}), lifetime, lifetimeReferral },
      };
      nextTier = nextTierStatus(syntheticProfile);
    } catch (e) {
      console.warn('[engagement/me] nextTierStatus failed:', e.message);
    }

    let tierDiscount = null;
    const td = profile?.tierDiscount;
    if (td?.validUntil && new Date(td.validUntil) > new Date()) {
      tierDiscount = {
        percent:    td.percent || 0,
        capRs:      td.capRs || 0,
        validUntil: td.validUntil,
        tierId:     td.tierId || null,
      };
    }

    const sk = semesterKey();
    const examUses = (profile?.streak?.examModeUses || []).filter(
      (u) => u.semesterKey === sk
    ).length;
    const examActive = !!(
      profile?.streak?.examModeUntil &&
      profile.streak.examModeUntil >= today
    );

    return res.json({
      flags,
      tour: { completed: !!profile?.tourCompletedAt },
      missions: { sortedCount, total, cards, next },

      streak:
        flags.soloStreak && profile?.streak
          ? {
              count: profile.streak.count || 0,
              best: profile.streak.best || 0,
              health: streakSvc.healthOf(profile.streak, today),
              freezesLeft: profile.streak.freezesLeft ?? 1,
              lastActionDay: profile.streak.lastActionDay || null,
              examModeUntil: profile.streak.examModeUntil || null,
              examModeActive: examActive,
              examModeUsesThisSemester: examUses,
              examModeRemaining: Math.max(0, 2 - examUses),
            }
          : null,

      points: {
        balance,
        lifetime,
        lifetimeReferral,
        activityPoints: lifetimeActivity,
        level: profile?.level?.id || 'member',
      },

      level: {
        id:          profile?.level?.id || 'member',
        reachedAt:   profile?.level?.reachedAt || null,
        tiersIssued,
      },

      tierDiscount,
      nextTier,

      stats: { totalSaved: profile?.stats?.totalSaved || 0 },
      badges: { earned: earnedBadges, total: totalBadges },

      referralCount,
      referralCode,
      verifiedReferralCount,

      popups: (profile?.pendingPopups || [])
        .sort((a, b) => (b.priority || 0) - (a.priority || 0))
        .map((p) => ({
          id: p._id,
          kind: p.kind,
          mood: p.mood,
          line: p.line,
          cta: p.cta,
        })),

      notifPrefs: prefsOut(req, profile?.notifPrefs),

      askPushPermission: !profile?.pushPermissionAskedAt && sortedCount >= 1,
    });
  } catch (err) {
    console.error('[engagement/me] error:', err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// ============================================================
// GET /api/engagement/home
// ============================================================
router.get('/home', auth, async (req, res) => {
  try {
    if (req.isGuest)
      return res.json({ guest: true, drop: null, missions: null, streak: null });

    const profile = await EngagementProfile.findOne({ user: req.userId }).lean();
    const today = dayKey();
    const dropDoc = await drops.todayDrop();
    // Includes my vote + counts + target, so after a reload the card still
    // shows the result and the "view" button
    const dropDTO = dropDoc ? await drops.dropForUser(dropDoc, req.userId) : null;

    // P5c (onboardingGoals): with goals picked, their cards come first and "next" comes from them (same shape)
    const goalsOn = goalsSvc && isEnabled('onboardingGoals', { id: String(req.userId), role: req.userRole || 'student' });
    const goals = goalsOn ? (profile?.goals || []) : [];
    const baseCards = missions.FEATURES.map((f) => ({
      feature: f,
      mood: profile?.sorted?.[f] ? 'sorted' : 'broke',
      sorted: !!profile?.sorted?.[f],
      sortedAt: profile?.sorted?.[f] || null,
      lineBefore: missions.LINES[f].before,
      lineAfter: missions.LINES[f].after,
      route: missions.ROUTES[f].route,
      params: missions.ROUTES[f].params,
    }));
    const cards = goals.length ? goalsSvc.orderCards(baseCards, goals) : baseCards;

    res.json({
      drop: dropDTO,
      missions: {
        sortedCount: profile?.sortedCount || 0,
        total: 8,
        cards,
        next: goals.length ? goalsSvc.nextCardFor(profile, goals) : missions.nextCard(profile),
      },
      // goalsAsked: the sheet was shown once already, or goals are picked (owner: never again after skip or completion)
      ...(goalsOn ? { goals, goalsAsked: !!(goals.length || profile?.goalsAskedAt) } : {}),
      streak: profile?.streak
        ? {
            count: profile.streak.count || 0,
            best: profile.streak.best || 0,
            health: streakSvc.healthOf(profile.streak, today),
            examModeUntil: profile.streak.examModeUntil || null,
          }
        : null,
    });
  } catch (err) {
    console.error('[engagement/home] error:', err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// ============================================================
// P5c (flag onboardingGoals): POST /api/engagement/goals { goals: [1-2 of save_money, internship, meet_people,
// resume] } → { goals }. Off (or a guest): 404, as if absent.
// ============================================================
router.post('/goals', auth, async (req, res) => {
  try {
    if (req.isGuest || !isEnabled('onboardingGoals', { id: String(req.userId), role: req.userRole || 'student' })) return res.status(404).json({ message: 'Not found' });
    // owner (25 Nov 2026): { asked: true } when the sheet is shown (once only; a skip changes nothing else)
    if (req.body?.asked === true) {
      const p = await EngagementProfile.findOne({ user: req.userId }).select('goalsAskedAt').lean();
      if (!p) await EngagementProfile.updateOne({ user: req.userId }, { $set: { goalsAskedAt: new Date() } }, { upsert: true });
      else if (!p.goalsAskedAt) await EngagementProfile.updateOne({ user: req.userId }, { $set: { goalsAskedAt: new Date() } });
      return res.json({ asked: true });
    }
    const goals = goalsSvc.cleanGoals(req.body?.goals);
    if (!goals) return res.status(400).json({ message: 'pick one or two goals.', error: 'pick one or two goals.' });
    await EngagementProfile.updateOne({ user: req.userId }, { $set: { goals } }, { upsert: true });
    res.json({ goals });
  } catch (err) {
    console.error('[engagement/goals] error:', err.message);
    res.status(500).json({ message: 'something went wrong. try again.' });
  }
});

// ============================================================
// P5c (flag homeNextAction): GET /api/engagement/next-action → { action: { kind, mood, line, cta } | null }
// One card at a time, from facts the server already has (services/engagement/goals.js nextAction). Off: 404.
// ============================================================
router.get('/next-action', auth, async (req, res) => {
  try {
    if (req.isGuest || !isEnabled('homeNextAction', { id: String(req.userId), role: req.userRole || 'student' })) return res.status(404).json({ message: 'Not found' });
    const Resume = require('../models/Resume');
    const [profile, user, resume, dropDoc] = await Promise.all([
      EngagementProfile.findOne({ user: req.userId }).select('sorted').lean(),
      User.findById(req.userId).select('referralCount').lean(),
      Resume.findOne({ user: req.userId }).sort({ updatedAt: -1 }).select('completionPercentage strength').lean(),
      drops.todayDrop(),
    ]);
    const drop = dropDoc ? await drops.dropForUser(dropDoc, req.userId) : null;
    const action = goalsSvc.nextAction({
      // resume full fix: with resumeV2 the card reads "resume strength" v2 (content depth + page fill)
      resumePercent: resume ? Number((isEnabled('resumeV2', { id: String(req.userId), role: req.userRole || 'student' }) ? resume.strength : resume.completionPercentage) || 0) : null,
      claimedEver: !!profile?.sorted?.discounts,
      dropOpenNotAnswered: !!drop && !drop.myChoice,
      referralCount: Number(user?.referralCount || 0),
    });
    res.json({ action });
  } catch (err) {
    console.error('[engagement/next-action] error:', err.message);
    res.status(500).json({ message: 'something went wrong. try again.' });
  }
});

// ============================================================
// POST /api/engagement/events
// ============================================================
// upgrade v2 funnel events (config/funnelEvents.js): a per-user limit applies to them only, so the older five
// events behave exactly as before
const funnelEvents = require('../config/funnelEvents');
const funnelLimit = require('../utils/userRateLimit').perUser('funnel_events');
const limitFunnel = (req, res, next) =>
  (!req.isGuest && funnelEvents.isFunnelEvent(req.body?.name) ? funnelLimit(req, res, next) : next());

const installMeta = (meta) => {
  const out = {};
  if (meta && typeof meta === 'object') {
    if (/^[A-Za-z0-9-]{16,64}$/.test(String(meta.installId || ''))) out.installId = String(meta.installId);
    if (['ios', 'android'].includes(meta.platform)) out.platform = meta.platform;
    if (/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(String(meta.appVersion || ''))) out.appVersion = String(meta.appVersion);
  }
  return out;
};
router.post('/events', auth, limitFunnel, async (req, res) => {
  try {
    const { name, meta } = req.body || {};
    const ALLOWED = new Set([
      'app_open', 'tour_completed', 'card_snoozed', 'popup_seen', 'push_opened',
      // feat/app-growth: a reply from the AI chat (the app sends it once per Karachi day)
      'ai_chat_used',
    ]);
    const funnel = funnelEvents.isFunnelEvent(name);
    if (!ALLOWED.has(name) && !funnel)
      return res.status(400).json({ message: 'event not allowed from client' });

    if (!req.isGuest) {
      // funnel events: small plain meta only; meta.refId (if any) makes each occurrence its own row
      // feat/app-growth: app_open / ai_chat_used keep only the anonymous install fields (random install id, platform,
      // app version); anything else the phone sends is dropped
      const m = funnel ? funnelEvents.cleanMeta(meta) : ['app_open', 'ai_chat_used'].includes(name) ? installMeta(meta) : meta;
      await track(req.userId, name, { meta: m, source: 'client' });
    }
    res.status(204).end();
  } catch (err) {
    console.error("[engagement.routes.js]", err?.message || err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// ============================================================
// POST /api/engagement/tour/complete
// ============================================================
router.post('/tour/complete', auth, requireAuth, async (req, res) => {
  await EngagementProfile.updateOne(
    { user: req.userId },
    { $set: { tourCompletedAt: new Date() } }
  );
  res.json({ ok: true });
});

// ============================================================
// POST /api/engagement/tooltips/:id/seen
// ============================================================
router.post('/tooltips/:id/seen', auth, requireAuth, async (req, res) => {
  await EngagementProfile.updateOne(
    { user: req.userId },
    { $addToSet: { tooltipsSeen: req.params.id } }
  );
  res.json({ ok: true });
});

// ============================================================
// POST /api/engagement/missions/:feature/snooze
// ============================================================
router.post('/missions/:feature/snooze', auth, requireAuth, async (req, res) => {
  const { feature } = req.params;
  if (!missions.FEATURES.includes(feature))
    return res.status(400).json({ message: 'unknown feature' });

  const profile = await EngagementProfile.findOne({ user: req.userId });
  const existing = (profile.snoozes || []).find((s) => s.feature === feature);
  const count = existing?.count || 0;
  if (count >= 2) return res.status(409).json({ message: 'snooze limit reached' });

  const until = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

  await EngagementProfile.updateOne(
    { user: req.userId },
    { $pull: { snoozes: { feature } } }
  );
  await EngagementProfile.updateOne(
    { user: req.userId },
    { $push: { snoozes: { feature, until, count: count + 1 } } }
  );

  res.json({ ok: true, until, remainingSnoozes: 2 - (count + 1) });
});

// ============================================================
// POST /api/engagement/popups/:id/ack
// Removes a popup from the user's queue. Idempotent.
// ============================================================
router.post('/popups/:id/ack', auth, requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    if (!id) {
      return res.status(400).json({ ok: false, message: 'popup id required' });
    }

    // Validate ObjectId so we don't silently no-op
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ ok: false, message: 'invalid popup id' });
    }

    const result = await EngagementProfile.updateOne(
      { user: req.userId },
      { $pull: { pendingPopups: { _id: new mongoose.Types.ObjectId(id) } } }
    );

    // Return actual removal count so mobile can verify
    return res.json({
      ok: true,
      removed: result.modifiedCount,
      alreadyAcked: result.modifiedCount === 0,
    });
  } catch (err) {
    console.error('[popups/ack]', err);
    res.status(500).json({ ok: false, message: GENERIC_500 });
  }
});

// ============================================================
// GET /api/engagement/badges
// Re-evaluates live (catches referralCount changes outside events)
// ============================================================
router.get('/badges', auth, requireAuth, async (req, res) => {
  try {
    // 🆕 Live badge evaluation — this is the critical fix for referral tiers
    try {
      const { evaluateBadgesNow } = require('../services/engagement/engine');
      await evaluateBadgesNow(req.userId);
    } catch (e) {
      console.warn('[engagement/badges] live eval failed:', e.message);
    }

    const { badges: all } = require('../config/badges'); // ✅ FIXED
    const earned = await UserBadge.find({ user: req.userId }).lean();
    const earnedById = Object.fromEntries(
      earned.map((b) => [b.badgeId, b.earnedAt])
    );

    res.json(
      all.map((b) => ({
        id: b.id,
        group: b.group,
        title: b.title,
        line: b.line,
        mood: b.mood,
        points: b.points || 0,
        earnedAt: earnedById[b.id] || null,
      }))
    );
  } catch (err) {
    console.error('[engagement/badges]', err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// ============================================================
// GET /api/engagement/points/ledger
// ============================================================
router.get('/points/ledger', auth, requireAuth, async (req, res) => {
  const limit = Math.min(parseInt(req.query.limit) || 20, 200);
  const cursor = req.query.cursor;
  const filter = { user: req.userId };
  if (cursor) filter._id = { $lt: cursor };

  const items = await PointsLedger.find(filter)
    .sort({ _id: -1 })
    .limit(limit + 1)
    .lean();

  const hasMore = items.length > limit;
  const slice = hasMore ? items.slice(0, limit) : items;
  const nextCursor = hasMore ? slice[slice.length - 1]._id : null;

  res.json({
    items: slice.map((i) => ({
      _id: i._id,
      delta: i.delta,
      reason: i.reason,
      balanceAfter: i.balanceAfter,
      createdAt: i.createdAt,
    })),
    nextCursor,
  });
});

// ============================================================
// GET /api/engagement/rewards
// ============================================================
// ============================================================
// GET /api/engagement/rewards
// ============================================================
router.get('/rewards', auth, requireAuth, async (req, res) => {
  try {
    if (req.userRole !== 'student') return res.status(403).json({ message: 'Student access required' });
    const userId = req.userId;
    const profile = await EngagementProfile.findOne({ user: userId })
      .select('points')
      .lean();
    const balance = profile?.points?.balance || 0;

    const student = await User.findById(userId).select('_id city university gender status email emailVerified isAlumni createdAt').lean();
    const rewards = await Reward.find({ active: true, 'voucher.poolOnly': { $ne: true }, ...rewardRules.catalogCost })
      .populate('brand', 'name brandName logo')
      .populate({ path: 'brands', select: 'name brandName logo', transform: (doc, id) => doc || id })
      .sort({ costPoints: 1 })
      .lean();

    const eligibleRewards = rewards.filter((reward) => rewardRules.validCost(reward) && rewardRules.eligible(reward, student)
      && voucherClaimOpen(reward.voucher) && hasVoucherEligibility(reward, student));
    const pickerBrandIds = [...new Set(eligibleRewards
      .filter((reward) => reward.redemptionMode === 'per_brand' || reward.brandTerms?.length)
      .flatMap((reward) => (reward.brands || []).map((brand) => String(brand._id || brand))))];
    const offers = pickerBrandIds.length ? await Offer.find({
      brand: { $in: pickerBrandIds }, status: { $ne: 'archived' }, image: { $type: 'string', $ne: '' },
      $or: [{ university: null }, { university: { $exists: false } }],
    }).select('brand image').sort({ createdAt: -1, _id: -1 }).lean() : [];
    const offerImages = new Map();
    for (const offer of offers) {
      const brandId = String(offer.brand);
      if (offer.image?.trim() && !offerImages.has(brandId)) offerImages.set(brandId, offer.image.trim());
    }

    // compute stockLeft + userRedemptionCount in parallel
    const withMeta = await Promise.all(
      eligibleRewards.map(async (r) => {
        const voucherBrand = r.brands?.[0]?._id || r.brands?.[0];
        const voucher = r.voucher;
        const allocation = voucherAllocation(voucher, student);
        let stockLeft = r.stock ?? null;
        let voucherDetails;
        if (voucher) {
          const [total, allocated, daily, branches, extra] = await Promise.all([
            brandStockLeft(r._id, voucherBrand, voucher.totalStock),
            allocation ? RewardRedemption.countDocuments({ reward: r._id, voucherUniversity: allocation.university,
              $or: [{ status: 'used' }, { status: 'active', expiresAt: { $gt: new Date() } }],
            }) : 0,
            voucher.dailyCap != null ? RewardRedemption.countDocuments({ reward: r._id, voucherClaimDay: localTime().date }) : 0,
            voucher.branchIds?.length ? require('../models/Branch').find({ _id: { $in: voucher.branchIds } }).select('name').lean() : [],
            extraStockLeft(r._id, voucher, student.gender),
          ]);
          stockLeft = Math.max(0, Math.min(total, extra, allocation ? allocation.stock - allocated : Infinity,
            voucher.dailyCap != null ? voucher.dailyCap - daily : Infinity));
          voucherDetails = { version: voucher.version, eligibleItems: voucher.eligibleItems, excludedItems: voucher.excludedItems, blackoutDates: voucher.blackoutDates, branches, branchIds: voucher.branchIds, minimumOrder: voucher.minimumOrder, weekdays: voucher.weekdays, startTime: voucher.startTime, endTime: voucher.endTime, dineInOnly: voucher.dineInOnly, orderModes: voucher.orderModes, regularDiscountPercent: voucher.regularDiscountPercent };
        }
        const perUserLimit = r.perUserLimit ?? 1;

        const perBrand = r.redemptionMode === 'per_brand';
        const claimQuery = {
          user: userId,
          reward: r._id,
          ...(perBrand || voucher?.version === 2 ? {} : { status: { $in: ['active', 'used'] } }),
        };
        const claimed = perBrand ? await RewardRedemption.find(claimQuery).select('rewardBrand').lean() : null;
        const userRedeemed = claimed?.length ?? await RewardRedemption.countDocuments(claimQuery);
        const requiresBrand = perBrand || !!r.brandTerms?.length;
        const brands = await Promise.all((r.brands || []).map(async brand => {
          const id = brand._id || brand;
          const scope = requiresBrand ? rewardRules.claimScope({ ...r, brands: [id] }, String(id)) : null;
          const used = claimed?.filter(item => String(item.rewardBrand) === String(id)).length ?? 0;
          return {
            _id: id, name: brand.brandName || brand.name || 'Brand', logo: brand.logo, offerImage: offerImages.get(String(id)),
            claimed: perBrand && used >= scope.limit,
            benefit: scope?.benefit || null, terms: scope?.terms, perUserLimit: perBrand ? scope.limit : undefined,
            stockLeft: scope?.stock == null ? null : await brandStockLeft(r._id, id, scope.stock),
          };
        }));

        return {
          _id: r._id,
          title: r.title,
          description: r.description,
          redemptionMode: perBrand ? 'per_brand' : 'shared',
          requiresBrand,
          brands,
          brand: r.brand
            ? { name: r.brand.brandName || r.brand.name, logo: r.brand.logo }
            : null,
          image: r.image,
          costPoints: r.costPoints,
          benefit: r.benefit || null,
          voucher: voucherDetails,
          claimMode: r.claimMode || 'points',
          kind: r.kind,
          redeemMethod: rewardRedeemMethod(r),
          redeemMethods: rewardRedeemMethods(r),
          validDays: r.validDays,
          affordable: balance >= r.costPoints,
          stockLeft,
          perUserLimit,
          personal: rewardRules.audienceOf(r).students.length === 1,
          userRedeemed,
          canRedeem:
            balance >= r.costPoints &&
            (stockLeft === null || stockLeft > 0) &&
            (!requiresBrand || brands.some(brand => !brand.claimed && brand.stockLeft !== 0)) &&
            (perBrand || !perUserLimit || userRedeemed < perUserLimit),
        };
      })
    );

    res.json([...withMeta, ...await voucherCampaigns.catalog(student)]);
  } catch (err) {
    console.error('[rewards GET]', err);
    res.status(500).json({ message: GENERIC_500 });
  }
});
// ============================================================
// GET /api/engagement/rewards/my-redemptions
// ============================================================
router.get('/rewards/birthday', auth, requireAuth, async (req, res, next) => {
  try {
    if (req.userRole !== 'student') return res.sendStatus(403);
    const profile = await EngagementProfile.findOne({ user: req.userId }).select('+voucherBirthday').lean();
    res.set('Cache-Control', 'no-store').json({ birthday: profile?.voucherBirthday || null });
  } catch (error) { next(error); }
});

router.put('/rewards/birthday', auth, requireAuth, async (req, res, next) => {
  try {
    if (req.userRole !== 'student') return res.sendStatus(403);
    const birthday = req.body?.birthday;
    if (birthday !== null && !require('../services/engagement/voucherTriggers').validBirthday(birthday)) {
      return res.status(400).json({ message: 'Enter a valid month and day (MM-DD).' });
    }
    if (birthday === null) await EngagementProfile.updateOne({ user: req.userId }, { $unset: { voucherBirthday: '' } });
    else await EngagementProfile.updateOne({ user: req.userId }, { $set: { voucherBirthday: birthday } }, { upsert: true });
    res.set('Cache-Control', 'no-store').json({ birthday });
  } catch (error) { next(error); }
});

const counterLimit = require('express-rate-limit').rateLimit({
  windowMs: 60_000, limit: 20, keyGenerator: req => String(req.userId),
});

router.post('/brand/voucher-counter', auth, requireBrand, counterLimit, async (req, res, next) => {
  try {
    const counter = await VoucherCounter.create({ brand: req.userId, expiresAt: new Date(Date.now() + 180000) });
    res.set('Cache-Control', 'no-store').status(201).json({
      id: counter._id, expiresAt: counter.expiresAt, qr: voucherQr.sign(counter._id, 'voucher-counter', String(req.userId)),
    });
  } catch (error) { next(error); }
});

router.get('/brand/voucher-counter/:id', auth, requireBrand, async (req, res, next) => {
  try {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.sendStatus(404);
    const counter = await VoucherCounter.findOne({ _id: req.params.id, brand: req.userId, expiresAt: { $gt: new Date() } }).lean();
    if (!counter) return res.sendStatus(404);
    res.set('Cache-Control', 'no-store').json({
      qr: counter.claim ? voucherQr.sign(counter.claim, 'voucher-scan', String(req.userId), counter.giftVersion) : null,
    });
  } catch (error) { next(error); }
});

router.post('/rewards/redemptions/:id/counter', auth, requireAuth, counterLimit, async (req, res, next) => {
  try {
    if (req.userRole !== 'student' || !mongoose.isObjectIdOrHexString(req.params.id)) return res.sendStatus(404);
    const ticket = voucherQr.read(req.body?.qr, 'voucher-counter');
    if (!ticket) return res.status(400).json({ message: 'Scan a fresh counter QR from the brand portal.' });
    const now = new Date();
    const claim = await RewardRedemption.findOne({ _id: req.params.id, ...voucherGifts.ownerFilter(req.userId),
      status: 'active', expiresAt: { $gt: now } }).lean();
    if (!claim) return res.status(404).json({ message: 'This voucher is unavailable.' });
    // any reward that redeems by QR at counter (a brand voucher or a reward campaign, feat/redeem-methods); the brand
    // must be one of the reward's own (canBrandRedeem below)
    if (!redemptionRedeemMethods(claim).includes('qr')) return res.status(409).json({ message: 'This reward is redeemed with its code: show the code to staff.' });
    if (!canBrandRedeem(ticket.brand, claim).allowed) return res.status(403).json({ message: 'This voucher cannot be used at this brand.' });
    if (claim.wallet) {
      const result = await voucherWallet.checkWallet(claim, ticket.brand, now);
      if (result.reason) return res.status(409).json({ message: result.reason });
    }
    const result = await VoucherCounter.findOneAndUpdate({
      _id: ticket.sub, brand: ticket.brand, expiresAt: { $gt: now }, $or: [{ claim: null }, { claim: claim._id, giftVersion: claim.giftVersion ?? 0 }],
    }, { $set: { claim: claim._id, giftVersion: claim.giftVersion ?? 0 } }, { returnDocument: 'after' });
    if (!result) return res.status(409).json({ message: 'Ask staff for a fresh counter QR.' });
    await RewardRedemption.updateOne({ _id: claim._id, ...voucherGifts.ownerFilter(req.userId), voucherFirstShownAt: null },
      { $set: { voucherFirstShownAt: now } });
    res.json({ ok: true });
  } catch (error) { next(error); }
});

// GET /rewards/redemptions/:id/qr (a QR the student showed staff) was removed in fix/rewards-batch-a: the app no longer
// shows it and no portal screen could scan it. Students scan the brand's counter QR (POST /rewards/redemptions/:id/counter).

const giftLimit = require('express-rate-limit').rateLimit({
  windowMs: 60_000, limit: 10, keyGenerator: req => String(req.userId),
  message: { message: 'Too many gift attempts. Try again in a minute.' },
});
router.post('/rewards/redemptions/:id/gift', auth, requireAuth, giftLimit, async (req, res, next) => {
  try {
    if (req.userRole !== 'student' || !mongoose.isObjectIdOrHexString(req.params.id)) return res.sendStatus(404);
    const gift = await voucherGifts.invite(req.params.id, req.userId, req.body?.email);
    if (!gift) return res.status(409).json({ message: 'This voucher is not available to gift.' });
    res.set('Cache-Control', 'no-store').status(201).json(gift);
  } catch (error) {
    if (error instanceof TypeError) return res.status(400).json({ message: error.message });
    next(error);
  }
});

router.delete('/rewards/redemptions/:id/gift', auth, requireAuth, giftLimit, async (req, res, next) => {
  try {
    if (req.userRole !== 'student' || !mongoose.isObjectIdOrHexString(req.params.id)) return res.sendStatus(404);
    if (!await voucherGifts.cancelInvite(req.params.id, req.userId)) return res.status(409).json({ message: 'This invitation cannot be cancelled.' });
    res.json({ ok: true });
  } catch (error) { next(error); }
});

router.post('/rewards/gifts/accept', auth, requireAuth, giftLimit, async (req, res, next) => {
  try {
    if (req.userRole !== 'student') return res.sendStatus(403);
    const student = await User.findById(req.userId).select('_id city university gender status email emailVerified isAlumni createdAt').lean();
    const result = await voucherGifts.accept(req.body?.token, student);
    if (!result) return res.status(409).json({ message: 'This gift is unavailable for your verified account.' });
    res.json({ ok: true, id: result._id, title: result.snapshot.title });
  } catch (error) { next(error); }
});

router.get('/rewards/my-redemptions', auth, requireAuth, async (req, res) => {
  try {
    const items = await RewardRedemption.find({ ...voucherGifts.ownerFilter(req.userId), walletId: null })
      .sort({ createdAt: -1 })
      .limit(100)
      .populate('reward', 'title image costPoints kind')
      .populate('rewardBrand', 'name brandName')
      .lean();
    const wallets = items.filter(item => item.wallet);
    const uses = wallets.length ? await RewardRedemption.find({ walletId: { $in: wallets.map(item => item._id) } }).select('walletId rewardBrand').lean() : [];
    const shown = await Promise.all(items.map(item => item.wallet
      ? voucherWallet.presentWallet(item, uses.filter(use => String(use.walletId) === String(item._id)), true)
      : item));
    res.json(shown.map((item, i) => ({ ...item, redeemMethod: redemptionRedeemMethod(items[i]), redeemMethods: redemptionRedeemMethods(items[i]) })));
  } catch (err) {
    console.error("[engagement.routes.js]", err?.message || err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// ============================================================
// POST /api/engagement/rewards/:id/redeem
// ============================================================
// ============================================================
// POST /api/engagement/rewards/:id/redeem
// ============================================================
const voucherClaimLimit = require('express-rate-limit').rateLimit({
  windowMs: 60_000, limit: 15, keyGenerator: req => String(req.userId),
  message: { message: 'Too many claim attempts. Try again in a minute.' },
});
router.post('/voucher-campaigns/:id/claim', auth, requireAuth, voucherClaimLimit, async (req, res, next) => {
  try {
    if (req.userRole !== 'student') return res.sendStatus(403);
    const student = await User.findById(req.userId).select('_id city university gender status email emailVerified isAlumni createdAt').lean();
    if (req.body?.enterDraw === true) {
      if (!await voucherCampaigns.enterDraw(req.params.id, student)) return res.status(409).json({ message: 'Draw entry is unavailable.' });
      return res.status(201).json({ entered: true });
    }
    const claim = await voucherCampaigns.claim(req.params.id, student, req.body?.voucherId, req.body?.unlockCode);
    if (!claim) return res.status(409).json({ message: 'No vouchers are available for you in this campaign.' });
    res.status(201).json({ ok: true, redemption: {
      _id: claim._id, status: claim.status, expiresAt: claim.expiresAt, snapshot: claim.snapshot, wallet: claim.wallet,
    } });
  } catch (error) { next(error); }
});

router.post('/rewards/:id/redeem', auth, requireAuth, async (req, res) => {
  try {
    if (req.userRole !== 'student') return res.status(403).json({ message: 'Student access required' });
    const userId = req.userId;
    const rewardId = req.params.id;

    // 1. load reward
    const [reward, student] = await Promise.all([
      Reward.findById(rewardId),
      User.findById(userId).select('_id city university gender status').lean(),
    ]);
    if (!reward || !reward.active || reward.voucher?.poolOnly || !rewardRules.validCost(reward) || !rewardRules.eligible(reward, student)) {
      return res.status(404).json({ message: 'reward not found' });
    }

    const scope = rewardRules.claimScope(reward, req.body?.brandId);
    if (!voucherClaimOpen(reward.voucher)) return res.status(409).json({ message: 'This voucher is outside its claim window.' });
    const allocation = voucherAllocation(reward.voucher, student);
    if (allocation === null) return res.status(403).json({ message: 'No vouchers are allocated to your university.' });
    if (!hasVoucherEligibility(reward, student)) return res.status(403).json({ message: 'Verify your university to claim this voucher.' });
    if (!scope) return res.status(400).json({ message: 'Choose an eligible brand to claim this reward.', code: 'REWARD_BRAND_REQUIRED' });

    // 2. load profile & check balance
    const profile = await EngagementProfile.findOne({ user: userId });
    if (!profile && reward.costPoints > 0) {
      return res.status(404).json({ message: 'profile not found' });
    }
    const balance = profile?.points?.balance || 0;
    if (balance < reward.costPoints) {
      return res.status(409).json({
        message: 'not enough points',
        balance,
        required: reward.costPoints,
      });
    }

    // 3. stock check (atomic decrement)
    if (reward.stock !== null && reward.stock !== undefined) {
      const updated = await Reward.findOneAndUpdate(
        { _id: reward._id, active: true, $or: [{ recipientStudent: null }, { recipientStudent: userId }], stock: { $gte: 1 } },
        { $inc: { stock: -1 } },
        { returnDocument: 'after' }
      );
      if (!updated) {
        return res.status(409).json({ message: 'out of stock' });
      }
    }

    // 4. per-user limit, taken atomically (two simultaneous redeems can't both pass)
    const { takeSlot, releaseSlot } = require('../models/RedemptionGuard');
    const perUserLimit = scope.limit;
    const userKey = perUserLimit && reward.voucher?.version !== 2 ? `reward-user:${userId}:${reward._id}${scope.keySuffix}` : null;
    let slotTaken = false;
    let redemption;
    let spendResult;
    try {
      if (userKey) {
        const mine = await RewardRedemption.countDocuments({
          user: userId,
          reward: reward._id,
          ...scope.filter,
        });
        if (!(await takeSlot(userKey, perUserLimit, mine, null))) {
          if (reward.stock !== null && reward.stock !== undefined) {
            await Reward.updateOne({ _id: reward._id }, { $inc: { stock: 1 } });
          }
          return res.status(409).json({ message: 'you already redeemed this' });
        }
        slotTaken = true;
      }

      // 5. create redemption FIRST so we have an id for idempotency
      const { generateCode } = require('../services/engagement/rewardCodes');
      const code = generateCode('TDC');
      const expiresAt = voucherExpiry(reward);

      redemption = await createRewardCode({
        user: userId,
        reward: reward._id,
        rewardBrand: scope.brand,
        ...(reward.voucher?.version === 2 ? { voucherProfile: { university: student.university || undefined, gender: student.gender, city: student.city, verified: student.status === 'Verified' } } : {}),
        ...(reward.voucher ? { voucherUniversity: student.university || undefined, voucherGender: student.gender || undefined, voucherClaimDay: localTime().date } : {}),
        code,
        costPoints: reward.costPoints,
        expiresAt,
        status: 'active',
        promoCode: reward.kind === 'promo_code' ? code : null,
        snapshot: {
          title: reward.title,
          description: reward.description,
          kind: reward.kind,
          // how this code redeems, fixed at claim (feat/redeem-methods)
          redeemMethods: rewardRedeemMethods(reward),
          brand: reward.brand,
          brands: scope.brands,
          benefit: scope.benefit || undefined,
          terms: scope.terms,
          voucher: reward.voucher ? {
            version: reward.voucher.version, blackoutDates: reward.voucher.blackoutDates, branchStock: reward.voucher.branchStock, eligibleItems: reward.voucher.eligibleItems, excludedItems: reward.voucher.excludedItems, minimumOrder: reward.voucher.minimumOrder, branchIds: reward.voucher.branchIds, weekdays: reward.voucher.weekdays,
            startTime: reward.voucher.startTime, endTime: reward.voucher.endTime, dineInOnly: reward.voucher.dineInOnly, regularDiscountPercent: reward.voucher.regularDiscountPercent, orderModes: reward.voucher.orderModes,
          } : undefined,
        },
      }, scope.stock, { universityStock: allocation?.stock, genderStock: genderAllocation(reward.voucher, student.gender)?.stock, weeklyCap: reward.voucher?.weeklyCap, dailyCap: reward.voucher?.dailyCap, perUserLimit: reward.voucher?.version === 2 ? perUserLimit : null });

      // 6. deduct points (spend wrapper) — idempotent per redemption
      const { spend } = require('../services/engagement/points');
      spendResult = reward.costPoints === 0 ? { balance, lifetime: profile?.points?.lifetime || 0 } : await spend(
        userId,
        reward.costPoints,
        'reward_redeemed',
        'reward',
        reward._id.toString(),
        `redeem:${redemption._id}`
      );
    } catch (e) {
      // rollback redemption if points spend failed
      if (redemption) await RewardRedemption.findByIdAndDelete(redemption._id);
      if (reward.stock !== null && reward.stock !== undefined) {
        await Reward.updateOne({ _id: reward._id }, { $inc: { stock: 1 } });
      }
      if (slotTaken) await releaseSlot(userKey);
      if (['BRAND_STOCK_UNAVAILABLE', 'VOUCHER_USER_LIMIT'].includes(e.code)) return res.status(409).json({ message: e.message, code: e.code });
      if (e.code === 'INSUFFICIENT_POINTS') {
        return res.status(409).json({ message: 'not enough points' });
      }
      throw e;
    }

    await recordSafe('reward.redeemed', String(redemption._id), {
      actor: userId, subject: { kind: 'RewardRedemption', id: redemption._id },
      data: { reward: String(reward._id), costPoints: reward.costPoints },
    });

    // 7. return
    res.status(201).json({
      ok: true,
      redemption: {
        _id: redemption._id,
        code: redemption.code,
        expiresAt: redemption.expiresAt,
        status: redemption.status,
        redeemMethod: rewardRedeemMethod(reward),
        redeemMethods: rewardRedeemMethods(reward),
      },
      balance: spendResult.balance,
      lifetime: spendResult.lifetime,
    });
  } catch (err) {
    console.error('[redeem]', err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// ============================================================
// Notification prefs
// ============================================================
// Every switch, on unless the student turned it off (old profiles miss the newer keys)
const NOTIF_PREF_DEFAULTS = {
  streaks: true,
  dailyDrop: true,
  deals: true,
  jobsScholarships: true,
  social: true,
  posts: true,
  confessions: true,
  skillshare: true,
};

// the "loyalty" switch (pushes about loyalty visits and tiers) lives in UserNotificationSetting and is shown
// only to students in the loyalty pilot (FLAG_LOYALTY_V2); everyone else sees exactly the switches they had
const { isEnabled } = require('../config/featureFlags');
const loyaltySwitch = async (req) => {
  if (!isEnabled('loyaltyV2', { id: String(req.userId), role: 'student' })) return {};
  return { loyalty: await require('../services/loyaltyNotify').loyaltyPushOn(req.userId) };
};
// CHAT-1: the "messages" switch (chat pushes) exists only for accounts with chatPushV1, like loyalty above; everyone
// else sees exactly the switches they had. Stored in notifPrefs.messages; missing = on.
const chatOn = (req) => isEnabled('chatPushV1', { id: String(req.userId), role: req.userRole || 'student' });
// N-5: "mode" and "digest" exist only for accounts with notifSettingsV2 (like messages / loyalty above)
const modesOn = (req) => isEnabled('notifSettingsV2', { id: String(req.userId), role: req.userRole || 'student' });
const MODES = ['everything', 'important', 'quiet'];
// push targeting phase 2: "what tdc sends you" (campaign categories) exist only for students with pushTargeting
const CAMPAIGN_PREFS = ['dealsNearMe', 'myCampus', 'events', 'rewards', 'tdcNews'];
const targetingOn = (req) => isEnabled('pushTargeting', { id: String(req.userId), role: req.userRole || 'student' });
const prefsOut = (req, notifPrefs) => {
  const p = { ...NOTIF_PREF_DEFAULTS, ...(notifPrefs || {}) };
  delete p.messages;
  delete p.mode;
  delete p.digest;
  for (const k of CAMPAIGN_PREFS) delete p[k];
  if (targetingOn(req)) for (const k of CAMPAIGN_PREFS) p[k] = notifPrefs?.[k] !== false;
  if (chatOn(req)) p.messages = notifPrefs?.messages !== false;
  if (modesOn(req)) {
    p.mode = MODES.includes(notifPrefs?.mode) ? notifPrefs.mode : 'everything';
    p.digest = notifPrefs?.digest === true;
  }
  return p;
};

router.get('/notification-prefs', auth, requireAuth, async (req, res) => {
  const profile = await EngagementProfile.findOne({ user: req.userId })
    .select('notifPrefs osPushPermission')
    .lean();
  res.json({
    ...prefsOut(req, profile?.notifPrefs),
    ...(await loyaltySwitch(req)),
    osPermission: profile?.osPushPermission || 'undetermined',
  });
});

// N-6 (pushOpenTracking): an opt-out (a switch turned off, a quieter mode, the phone's permission taken away) is
// recorded with its time, so the push report can count opt-outs within 24 h of a push type. Tracked accounts only.
async function recordOptOuts(req, keys) {
  try {
    if (!keys.length || !require('../services/pushTracking').forUser({ _id: req.userId, role: req.userRole || 'student' })) return;
    const { dayKey } = require('../utils/karachiTime');
    await require('../models/EngagementEvent').insertMany(keys.map((key) => ({ user: req.userId, name: 'notif_opt_out', feature: null, dayKey: dayKey(), meta: { key }, source: 'server' })));
  } catch (e) {
    console.warn('[notifications] opt-out not recorded:', e.message);
  }
}

router.put('/notification-prefs', auth, requireAuth, async (req, res) => {
  const before = await EngagementProfile.findOne({ user: req.userId }).select('notifPrefs').lean();
  const set = {};
  for (const k of Object.keys(NOTIF_PREF_DEFAULTS)) {
    if (typeof req.body[k] === 'boolean') set[`notifPrefs.${k}`] = req.body[k];
  }
  if (typeof req.body.messages === 'boolean' && chatOn(req)) set['notifPrefs.messages'] = req.body.messages;
  if (targetingOn(req)) for (const k of CAMPAIGN_PREFS) if (typeof req.body[k] === 'boolean') set[`notifPrefs.${k}`] = req.body[k];
  if (modesOn(req)) {
    if (MODES.includes(req.body.mode)) set['notifPrefs.mode'] = req.body.mode;
    if (typeof req.body.digest === 'boolean') set['notifPrefs.digest'] = req.body.digest;
  }
  // upsert: a student without an engagement profile could not save any switch before
  if (Object.keys(set).length) {
    await EngagementProfile.updateOne({ user: req.userId }, { $set: set }, { upsert: true });
    const was = before?.notifPrefs || {};
    const RANK = { everything: 0, important: 1, quiet: 2 };
    await recordOptOuts(req, Object.entries(set).filter(([k, v]) => {
      const key = k.replace('notifPrefs.', '');
      if (key === 'mode') return (RANK[v] || 0) > (RANK[was.mode] || 0);
      if (key === 'digest') return false;
      return v === false && was[key] !== false;
    }).map(([k, v]) => (k === 'notifPrefs.mode' ? `mode:${v}` : k.replace('notifPrefs.', ''))));
  }
  if (typeof req.body.loyalty === 'boolean' && isEnabled('loyaltyV2', { id: String(req.userId), role: 'student' })) {
    await require('../models/UserNotificationSetting').updateOne(
      { user: req.userId, key: 'loyalty' },
      { $set: { enabled: req.body.loyalty, updatedAt: new Date() } },
      { upsert: true }
    );
  }
  const profile = await EngagementProfile.findOne({ user: req.userId })
    .select('notifPrefs osPushPermission')
    .lean();
  res.json({
    ...prefsOut(req, profile?.notifPrefs),
    ...(await loyaltySwitch(req)),
    osPermission: profile?.osPushPermission || 'undetermined',
  });
});

router.post('/push-permission', auth, requireAuth, async (req, res) => {
  const { status } = req.body || {};
  if (!['granted', 'denied', 'undetermined'].includes(status)) {
    return res.status(400).json({ message: 'invalid status' });
  }
  const before = status === 'denied' ? await EngagementProfile.findOne({ user: req.userId }).select('osPushPermission').lean() : null;
  await EngagementProfile.updateOne(
    { user: req.userId },
    { $set: { osPushPermission: status, pushPermissionAskedAt: new Date() } }
  );
  if (status === 'denied' && before?.osPushPermission === 'granted') await recordOptOuts(req, ['os_permission']);
  res.status(204).end();
});


// ============================================================
// STREAK EXPIRY WARNING
// ============================================================

// ────────────────────────────────────────────────────────────
// GET /api/engagement/streak/at-risk
// Lightweight check for the current user — used by the home
// screen to show a "⚠️ Streak expires tonight" banner.
// ────────────────────────────────────────────────────────────
router.get('/streak/at-risk', auth, requireAuth, async (req, res) => {
  try {
    const streakExpiry = require('../services/engagement/streakExpiry');
    const status = await streakExpiry.isAtRisk(req.userId);
    res.json(status);
  } catch (err) {
    console.error('[streak/at-risk]', err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// ────────────────────────────────────────────────────────────
// POST /api/engagement/streak/expiry-warnings/send
// Cron endpoint — sends "streak expires tonight" pushes.
// Auth: either X-Cron-Key header matching CRON_SECRET,
//       or an authenticated admin user.
// Schedule: daily at 21:00 Asia/Karachi.
// ────────────────────────────────────────────────────────────
router.post('/streak/expiry-warnings/send', async (req, res) => {
  try {
    const cronKey = req.headers['x-cron-key'] || req.body?.cronKey;
    const expected = process.env.CRON_SECRET;

    let authorized = false;

    if (expected && cronKey === expected) {
      authorized = true;
    } else {
      // Fallback: require authenticated admin
      try {
        await new Promise((resolve, reject) => {
          auth(req, res, (err) => (err ? reject(err) : resolve()));
        });
        if (req.isGuest) {
          return res.status(401).json({ message: 'unauthorized' });
        }
        const me = await User.findById(req.userId).select('role').lean();
        if (!(await require("../services/adminAccess").allowedFor(req.userId, "push.send", "POST /api/engagement/streak/expiry-warnings/send"))) {
          return res.status(403).json({ message: 'admin or cron key required' });
        }
        authorized = true;
      } catch (e) {
        return res.status(401).json({ message: 'unauthorized' });
      }
    }

    if (!authorized) {
      return res.status(401).json({ message: 'unauthorized' });
    }

    const streakExpiry = require('../services/engagement/streakExpiry');
    // once a day, shared with the 20:00 job: a second call the same day sends nothing
    const result = await streakExpiry.sendStreakExpiryWarningsOnce();
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error('[streak/expiry-warnings/send]', err);
    res.status(500).json({ message: GENERIC_500 });
  }
});
// ============================================================
// STREAK — exam mode
// ============================================================
router.get('/streak/status', auth, requireAuth, async (req, res) => {
  try {
    const profile = await EngagementProfile.findOne({ user: req.userId })
      .select('streak')
      .lean();

    const today = dayKey();
    const sk = semesterKey();
    const usesThisSemester = (profile?.streak?.examModeUses || []).filter(
      (u) => u.semesterKey === sk
    ).length;

    res.json({
      count: profile?.streak?.count || 0,
      best: profile?.streak?.best || 0,
      lastActionDay: profile?.streak?.lastActionDay || null,
      freezesLeft: profile?.streak?.freezesLeft ?? 1,
      examModeUntil: profile?.streak?.examModeUntil || null,
      examModeActive: !!(
        profile?.streak?.examModeUntil &&
        profile.streak.examModeUntil >= today
      ),
      examModeUsesThisSemester: usesThisSemester,
      examModeRemaining: Math.max(0, 2 - usesThisSemester),
      health: streakSvc.healthOf(profile?.streak, today),
    });
  } catch (err) {
    console.error('[streak/status]', err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

router.post('/streak/exam-mode', auth, requireAuth, async (req, res) => {
  try {
    const days = Math.min(Math.max(parseInt(req.body?.days) || 7, 1), 14);
    const profile = await EngagementProfile.findOne({ user: req.userId });

    if (!profile) {
      return res.status(404).json({ message: 'profile not found' });
    }

    const sk = semesterKey();
    const today = dayKey();
    const usesThisSemester = (profile.streak?.examModeUses || []).filter(
      (u) => u.semesterKey === sk
    ).length;

    const alreadyActive = !!(
      profile.streak?.examModeUntil && profile.streak.examModeUntil >= today
    );

    if (usesThisSemester >= 2 && !alreadyActive) {
      return res.status(409).json({
        message: 'used twice this semester.',
        semesterKey: sk,
        used: usesThisSemester,
      });
    }

    const until = dayKey(new Date(Date.now() + days * 24 * 60 * 60 * 1000));

    const update = { $set: { 'streak.examModeUntil': until } };
    if (!alreadyActive) {
      update.$push = {
        'streak.examModeUses': { semesterKey: sk, startedDay: today },
      };
    }

    await EngagementProfile.updateOne({ user: req.userId }, update);

    const fresh = await EngagementProfile.findOne({ user: req.userId });
    if (fresh.streak?.count > 0 && !fresh.streak.lastActionDay) {
      await EngagementProfile.updateOne(
        { user: req.userId },
        { $set: { 'streak.lastActionDay': dayKey(new Date(Date.now() - 86400000)) } }
      );
    }

    res.json({
      examModeUntil: until,
      days,
      semesterKey: sk,
      usesThisSemester: alreadyActive ? usesThisSemester : usesThisSemester + 1,
      remaining: Math.max(
        0,
        2 - (alreadyActive ? usesThisSemester : usesThisSemester + 1)
      ),
    });
  } catch (err) {
    console.error('[exam-mode POST]', err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

router.delete('/streak/exam-mode', auth, requireAuth, async (req, res) => {
  try {
    await EngagementProfile.updateOne(
      { user: req.userId },
      { $set: { 'streak.examModeUntil': null } }
    );
    res.json({ examModeUntil: null });
  } catch (err) {
    console.error("[engagement.routes.js]", err?.message || err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// ============================================================
// DAILY DROP
// ============================================================
router.get('/drops/today', auth, async (req, res) => {
  if (req.isGuest) return res.json(null);
  const drop = await drops.todayDrop();
  if (!drop) return res.json(null);
  res.json(await drops.dropForUser(drop, req.userId));
});

router.post('/drops/:dayKey/react', auth, requireAuth, async (req, res) => {
  try {
    const { choice } = req.body || {};
    if (!choice) return res.status(400).json({ message: 'choice required' });

    const { myChoice, counts, drop } = await drops.react(
      req.userId,
      req.params.dayKey,
      choice
    );

    // Points / streak tracking must never fail the vote itself
    let engagement = null;
    try {
      engagement = await track(req.userId, 'drop_reacted', {
        meta: { dayKey: req.params.dayKey, choice },
        dedupeKey: `drop_react:${req.userId}:${drop._id}`,
      });
    } catch (e) {
      console.error('[drops/react] track failed:', e.message);
    }

    // ✅ Also return the target so the app knows where to navigate
    const target = await drops.resolveTargetAsync(drop.contentRef, drop.type).catch(() => null);

    res.json({
      myChoice,
      counts,
      target,
      engagement: engagement || undefined,
    });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// ============================================================
// SAVED ITEMS
// ============================================================
router.post('/saved/:kind/:id', auth, requireAuth, async (req, res) => {
  const { kind, id } = req.params;
  if (!['scholarship', 'trip', 'admission'].includes(kind))
    return res.status(400).json({ message: 'invalid kind' });

  // feat/admissions: an admission (flag admissionsV1) or a scholarship programme is saved with its deadline, for the
  // 14 / 7 / 1-day reminders (services/admissions/reminders.js)
  let deadline = null;
  if (kind === 'admission' || kind === 'scholarship') {
    if (!mongoose.Types.ObjectId.isValid(String(id)) || !/^[0-9a-f]{24}$/i.test(String(id)))
      return res.status(404).json({ message: 'not found' });
    if (kind === 'admission') {
      const flags = require('../config/featureFlags');
      if (!flags.isEnabled('admissionsV1', { id: String(req.userId), role: req.userRole }))
        return res.status(404).json({ message: 'not found' });
      const a = await require('../models/Admission').findOne({ _id: id, state: 'published' }).select('deadline isEstimate').lean();
      if (!a) return res.status(404).json({ message: 'not found' });
      if (a.deadline && !a.isEstimate) deadline = new Date(`${a.deadline}T00:00:00Z`);
    } else {
      const p = await require('../models/Exchange').findOne({ _id: id, active: true }).populate('scholarship').lean();
      if (!p) return res.status(404).json({ message: 'not found' });
      const t = require('../services/admissions/reminders').scholarshipTarget(p, new Date());
      if (t) deadline = new Date(`${t.deadline}T00:00:00Z`);
    }
  }

  try {
    await SavedItem.create({ user: req.userId, kind, refId: id, deadline });
  } catch (err) {
    if (err.code !== 11000)
      console.error("[engagement.routes.js]", err?.message || err);
      return res.status(500).json({ message: GENERIC_500 });
  }

  if (kind === 'admission') return res.json({ saved: true });

  const eventName =
    kind === 'scholarship' ? 'scholarship_saved' : 'trip_saved';
  const engagement = await track(req.userId, eventName, {
    meta: { refId: id },
    dedupeKey: `saved:${req.userId}:${kind}:${id}`,
  });

  res.json({ saved: true, engagement: engagement || undefined });
});

router.delete('/saved/:kind/:id', auth, requireAuth, async (req, res) => {
  await SavedItem.deleteOne({
    user: req.userId,
    kind: req.params.kind,
    refId: req.params.id,
  });
  res.json({ saved: false });
});
// (POST /redemptions/lookup, /redemptions/:id/use and /redemptions/auto-expire were removed: they had no sign-in check,
// the lookup returned a student's name, email and roll number for any code, and no client used them. Brands use the
// signed-in /brand/redemptions/* routes above; admins use /api/admin/engagement/redemptions/*.)
// ═══════════════════════════════════════════════
// GET /api/engagement/brands
// Public-ish list of approved brands for reward dropdown
// (used by admin when creating rewards)
// ═══════════════════════════════════════════════
router.get('/brands', auth, async (req, res) => {
  try {
    const brands = await User.find({
      role: 'brand',
      brandApprovalStatus: 'approved',
    })
      .select('_id name brandName logo category address city isOnline isInStore')
      .sort({ brandName: 1, name: 1, createdAt: -1 })
      .lean();

    res.json(
      brands.map((b) => ({
        _id: b._id,
        name: b.brandName || b.name || 'Brand',
        logo: b.logo || null,
        category: b.category || 'General',
        city: b.city || '',
        address: b.address || '',
        isOnline: !!b.isOnline,
        isInStore: !!b.isInStore,
      }))
    );
  } catch (err) {
    console.error('[engagement/brands]', err);
    res.status(500).json({ message: GENERIC_500 });
  }
});


// ============================================================
// REFERRAL SYSTEM
// ============================================================

// ────────────────────────────────────────────────────────────
// GET /api/engagement/referrals/me
// Complete referral state for the current user
// ────────────────────────────────────────────────────────────
// routes/engagement.routes.js — /referrals/me endpoint (COMPLETE FIX)

// routes/engagement.routes.js — replace /referrals/me

router.get('/referrals/me', auth, requireAuth, async (req, res) => {
  try {
    const userId = req.userId;
    const userIdObj = new mongoose.Types.ObjectId(userId);

    const userDoc = await User.findById(userId)
      .select('name referralCode referralCount canApplyForTdcCard')
      .lean();

    if (!userDoc) return res.status(404).json({ message: 'user not found' });

    const profile = await EngagementProfile.findOne({ user: userId })
      .select('verifiedReferralCount points level')
      .lean();

    // ── The counts, live (fix/referral-count: services/engagement/referral.js referralBreakdown) ──
    //   rawCount: the stored portal counter; verified: the e-mail gate passed (older accounts
    //   without the field count), not held; pending: waiting for the e-mail code; held: over the daily cap, not credited
    const { referralBreakdown } = require('../services/engagement/referral');
    const breakdown = await referralBreakdown(userId);
    const liveVerifiedCount = breakdown.verified;

    // ── Sync profile if mismatch (self-healing) ──
    if (liveVerifiedCount !== (profile?.verifiedReferralCount || 0)) {
      await EngagementProfile.updateOne(
        { user: userId },
        { $set: { verifiedReferralCount: liveVerifiedCount } }
      );
    }

    // lifetimeReferral from ledger
    let lifetimeReferral = 0;
    try {
      const r = await PointsLedger.aggregate([
        {
          $match: {
            user: userIdObj,
            delta: { $gt: 0 },
            reason: { $regex: '^referral' },
          },
        },
        { $group: { _id: null, total: { $sum: '$delta' } } },
      ]);
      lifetimeReferral = r?.[0]?.total || 0;
    } catch (e) {
      lifetimeReferral = profile?.points?.lifetimeReferral || 0;
    }

    const verifiedCount = liveVerifiedCount;
    // Match the student account counter shown in the admin portal.
    const rawCount = userDoc.referralCount || 0;

    // ── The friends (newest 50), each with its status ──
    const referees = [...breakdown.referees]
      .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
      .slice(0, 50);

    const refereeIds = referees.map((r) => r._id);
    const refereeProfiles = await EngagementProfile.find({
      user: { $in: refereeIds },
    })
      .select('user sortedCount')
      .lean();

    const sortedByUser = new Map(
      refereeProfiles.map((p) => [String(p.user), p.sortedCount || 0])
    );

    const enrichedReferees = referees.map((r) => {
      const sortedCount = sortedByUser.get(String(r._id)) || 0;
      return {
        _id: r._id,
        name: r.name || 'Anonymous',
        email: r.email,
        profileImage: r.profileImage || null,
        joinedAt: r.createdAt,
        sortedCount, // missions done (shown as activity; no longer what "verified" means)
        status: r.status, // verified | pending_email | held | dismissed
        verified: r.status === 'verified',
      };
    });

    const pendingCount = breakdown.pending; // waiting for the e-mail code
    const heldCount = breakdown.held; // over the daily cap, waiting for an admin (not credited)

    return res.json({
      referralCode: userDoc.referralCode || '',
      canApplyForTdcCard: !!userDoc.canApplyForTdcCard,
      rawCount,
      verifiedCount,
      pendingCount,
      heldCount,
      lifetimeReferral,
      level: profile?.level?.id || 'member',
      tiersIssued: profile?.level?.tiersIssued || [],
      referees: enrichedReferees,
    });
  } catch (err) {
    console.error('[referrals/me] error:', err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// ────────────────────────────────────────────────────────────
// GET /api/engagement/referrals/leaderboard?period=all|month&university=<id>
// Top 10 referrers by VERIFIED referrals (a friend who joined with the code and started using tdc).
//   period=all (default, as before): all-time count · period=month: this Karachi month (from the points ledger's
//   'referral:verified' rows) · university: only referrers at that university (optional)
// First names only and no photos, for everyone (P1, owner): profileImage stays in the reply, always null.
// Added (optional): period, me { rank, count } (null when not ranked), next { name, more } (who to pass, and how many
// more verified friends that takes).
// ────────────────────────────────────────────────────────────
const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || 'anonymous';
const monthStartKarachi = (now = new Date()) => {
  const pkt = new Date(now.getTime() + 5 * 3600e3);
  return new Date(Date.UTC(pkt.getUTCFullYear(), pkt.getUTCMonth(), 1) - 5 * 3600e3);
};
router.get('/referrals/leaderboard', auth, requireAuth, async (req, res) => {
  try {
    const period = req.query.period === 'month' ? 'month' : 'all';
    const uni = mongoose.Types.ObjectId.isValid(String(req.query.university || '')) ? String(req.query.university) : null;
    let counts; // [{ user, count }]
    if (period === 'month') {
      const PointsLedger = require('../models/PointsLedger');
      const rows = await PointsLedger.find({ reason: 'referral:verified', createdAt: { $gte: monthStartKarachi() } }).select('user').lean();
      const m = new Map();
      for (const r of rows) m.set(String(r.user), (m.get(String(r.user)) || 0) + 1);
      counts = [...m.entries()].map(([user, count]) => ({ user, count }));
    } else {
      const profiles = await EngagementProfile.find({ verifiedReferralCount: { $gt: 0 } }).select('user verifiedReferralCount').lean();
      counts = profiles.map((p) => ({ user: String(p.user), count: p.verifiedReferralCount || 0 }));
    }
    const users = await User.find({ _id: { $in: counts.map((c) => c.user) } }).select('name university').lean();
    const byId = new Map(users.map((u) => [String(u._id), u]));
    const ranked = counts
      .filter((c) => byId.has(c.user) && (!uni || String(byId.get(c.user).university || '') === uni))
      .sort((a, b) => b.count - a.count || a.user.localeCompare(b.user))
      .map((c, i) => ({ rank: i + 1, userId: c.user, name: firstName(byId.get(c.user).name), profileImage: null, verifiedCount: c.count }));
    const meId = String(req.userId);
    const mine = ranked.find((r) => r.userId === meId) || null;
    const above = mine && mine.rank > 1 ? ranked[mine.rank - 2] : !mine && ranked.length ? ranked[Math.min(ranked.length, 10) - 1] : null;
    const myCount = mine ? mine.verifiedCount : 0;
    res.json({
      leaderboard: ranked.slice(0, 10),
      period,
      me: mine ? { rank: mine.rank, count: mine.verifiedCount } : null,
      next: above ? { name: above.name, more: above.verifiedCount - myCount + 1 } : null,
    });
  } catch (err) {
    console.error('[referrals/leaderboard] error:', err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// ──────────────────────────────────────────────────────
// GET /api/engagement/referrals/validate/:code
// Check if a referral code is valid (used during signup UX). No sign-in needed.
// P1 (owner): the referrer's FIRST name only and no photo (profileImage stays, always null), for everyone; at most
// 30 checks per address per 10 minutes, so codes can't be tried in bulk (429 RATE_LIMITED).
// ──────────────────────────────────────────────────────
const validateLimit = require('express-rate-limit').rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: () => Math.max(1, Number(process.env.RATE_LIMIT_REFERRAL_VALIDATE_MAX) || 30),
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req) => `referral-validate:${require('../services/loginGuard').clientIp(req)}`,
  validate: false,
  handler: (req, res) => res.status(429).json({ valid: false, code: 'RATE_LIMITED', reason: 'too many checks, try again in a few minutes' }),
});
router.get('/referrals/validate/:code', validateLimit, async (req, res) => {
  try {
    const code = String(req.params.code || '').trim().toUpperCase();
    if (!code) {
      return res.status(400).json({ valid: false, reason: 'code required' });
    }

    const user = await User.findOne({ referralCode: code })
      .select('name')
      .lean();

    if (!user) {
      return res.json({ valid: false, reason: 'code not found' });
    }

    res.json({
      valid: true,
      referrer: {
        name: user.name ? firstName(user.name) : 'a friend',
        profileImage: null,
      },
    });
  } catch (err) {
    console.error("[engagement.routes.js]", err?.message || err);
    res.status(500).json({ valid: false, reason: GENERIC_500 });
  }
});

// ────────────────────────────────────────────────────────────
// POST /api/engagement/referrals/backfill
// One-time recovery: awards +100 to any referrer/referee pair
// that shows verified but is missing the ledger entry.
// Safe to call multiple times (idempotent).
// ────────────────────────────────────────────────────────────
router.post('/referrals/backfill', auth, requireAuth, async (req, res) => {
  try {
    // Optional admin gate — uncomment if you want to restrict
    // const me = await User.findById(req.userId).select('role').lean();
    // if (me?.role !== 'admin') {
    //   return res.status(403).json({ message: 'admin only' });
    // }

    const User = require('../models/User');
    const PointsLedger = require('../models/PointsLedger');
    const { award } = require('../services/engagement/points');

    // Find every user who was referred
    const referred = await User.find({ referredBy: { $ne: null } })
      .select('_id referredBy name')
      .lean();

    let referrerAwarded = 0;
    let refereeAwarded = 0;
    let referrerSkipped = 0;
    let refereeSkipped = 0;
    let notVerified = 0;

    for (const ref of referred) {
      const referrerId = String(ref.referredBy);
      const refereeIdStr = String(ref._id);

      // Only backfill for referees who have sorted at least one card
      const refProfile = await EngagementProfile.findOne({ user: ref._id })
        .select('sortedCount')
        .lean();

      if (!refProfile || (refProfile.sortedCount || 0) === 0) {
        notVerified++;
        continue;
      }

      // ── Referrer +100 ──
      const referrerIdemKey = `referral:verified:referrer:${referrerId}:${refereeIdStr}`;
      const existingReferrer = await PointsLedger.findOne({
        $or: [{ idemKey: referrerIdemKey }, { dedupeKey: referrerIdemKey }],
      }).lean();

      if (!existingReferrer) {
        try {
          const r = await award(referrerId, 100, 'referral:verified', {
            actorRole: 'referral',
            refType: 'referral',
            refId: refereeIdStr,
            idemKey: referrerIdemKey,
          });
          if (r?.awarded) {
            referrerAwarded++;
            console.log(`[referrals/backfill] +100 → referrer ${referrerId} for referee ${refereeIdStr}`);
          } else {
            referrerSkipped++;
          }
        } catch (e) {
          console.error('[referrals/backfill] referrer award failed:', e.message);
        }
      } else {
        referrerSkipped++;
      }

      // ── Referee +100 (welcome) ──
      const refereeIdemKey = `referral:welcome:${refereeIdStr}`;
      const existingReferee = await PointsLedger.findOne({
        $or: [{ idemKey: refereeIdemKey }, { dedupeKey: refereeIdemKey }],
      }).lean();

      if (!existingReferee) {
        try {
          const r = await award(refereeIdStr, 100, 'referral:welcome', {
            actorRole: 'referral',
            refType: 'referral',
            refId: referrerId,
            idemKey: refereeIdemKey,
          });
          if (r?.awarded) {
            refereeAwarded++;
            console.log(`[referrals/backfill] +100 → referee ${refereeIdStr}`);
          } else {
            refereeSkipped++;
          }
        } catch (e) {
          console.error('[referrals/backfill] referee award failed:', e.message);
        }
      } else {
        refereeSkipped++;
      }
    }

    res.json({
      ok: true,
      scanned: referred.length,
      notVerified,
      referrerAwarded,
      refereeAwarded,
      referrerSkipped,
      refereeSkipped,
    });
  } catch (err) {
    console.error('[referrals/backfill]', err);
    res.status(500).json({ message: GENERIC_500 });
  }
});
// Phase A: the permission each admin route needs (middleware/adminAccess.js; shadow mode until adminRbacEnforce).
// { inline }: an own-or-admin route; its handler checks the permission itself.
require("../middleware/adminAccess").applyPermissions(router, {
  "POST /streak/expiry-warnings/send": {"inline":"push.send"},
}, "engagement.routes.js");

module.exports = router;