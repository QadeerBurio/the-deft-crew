// backend/routes/rewards.routes.js
const express = require('express');
const { randomUUID } = require('node:crypto');
const router = express.Router();
const auth = require('../middleware/auth.middleware');
const Reward = require('../models/Reward');
const RewardRedemption = require('../models/RewardRedemption');
const User = require('../models/User');
const { voucherClaimOpen, voucherExpiry, hasVoucherEligibility, genderAllocation, voucherAllocation, localTime } = require('../services/engagement/brandVoucher');
const { createRewardCode } = require('../services/engagement/rewardStock');
const { ownerFilter } = require('../services/engagement/voucherGifts');
const rewardRules = require('../services/engagement/rewardRules');
const PointsLedger = require('../models/PointsLedger');
const EngagementProfile = require('../models/EngagementProfile');
const { spend, refund } = require('../services/engagement/points');
const { takeSlot, releaseSlot } = require('../models/RedemptionGuard');
const { generateCode } = require('../services/engagement/rewardCodes');
const { recordSafe } = require('../services/domainEvents');

router.use(auth);

// ─── GET /rewards — active rewards with stock ───
router.get('/', async (req, res) => {
  try {
    if (req.userRole !== 'student') return res.status(403).json({ message: 'Student access required' });
    const student = await User.findById(req.userId).select('_id city university gender status').lean();
    const rewards = await Reward.find({ active: true, 'voucher.poolOnly': { $ne: true }, ...rewardRules.catalogCost })
      .populate('brand', 'name brandName logo')
      .populate('brands', 'name brandName logo')
      .sort({ costPoints: 1 })
      .lean();

    res.json(rewards.filter(reward => rewardRules.validCost(reward) && rewardRules.eligible(reward, student) && voucherClaimOpen(reward.voucher) && hasVoucherEligibility(reward, student))
      .map(({ recipientStudent, audience, announcement, ...reward }) => ({
      ...reward, personal: rewardRules.audienceOf({ recipientStudent, audience }).students.length === 1, stockLeft: reward.stock ?? null,
    })));
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ─── GET /rewards/my-redemptions ───
router.get('/my-redemptions', async (req, res) => {
  try {
    const items = await RewardRedemption.find({ ...ownerFilter(req.userId), walletId: null })
      .sort({ createdAt: -1 })
      .limit(100)
      .populate('reward', 'title image costPoints kind')
      .lean();
    res.json(items);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ─── GET /rewards/ledger?cursor=...&limit=50 ───
router.get('/ledger', async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 50, 200);
    const cursor = req.query.cursor;

    const query = { user: req.userId };
    if (cursor) {
      const c = new Date(cursor);
      if (!isNaN(c.getTime())) query.createdAt = { $lt: c };
    }

    const items = await PointsLedger.find(query)
      .sort({ createdAt: -1 })
      .limit(limit + 1)
      .lean();

    let nextCursor = null;
    let result = items;
    if (items.length > limit) {
      result = items.slice(0, limit);
      nextCursor = items[limit].createdAt.toISOString();
    }

    res.json({ items: result, nextCursor });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ─── POST /rewards/:id/redeem ───
router.post('/:id/redeem', async (req, res) => {
  try {
    if (req.userRole !== 'student') return res.status(403).json({ message: 'Student access required' });
    const userId = req.userId;
    const rewardId = req.params.id;

    const [reward, student] = await Promise.all([
      Reward.findById(rewardId),
      User.findById(userId).select('_id city university gender status').lean(),
    ]);
    if (!reward || !reward.active || reward.voucher?.poolOnly || !rewardRules.validCost(reward) || !rewardRules.eligible(reward, student)) {
      return res.status(404).json({ message: 'reward not available' });
    }

    const scope = rewardRules.claimScope(reward, req.body?.brandId);
    if (!voucherClaimOpen(reward.voucher)) return res.status(409).json({ message: 'This voucher is outside its claim window.' });
    const allocation = voucherAllocation(reward.voucher, student);
    if (allocation === null) return res.status(403).json({ message: 'No vouchers are allocated to your university.' });
    if (!hasVoucherEligibility(reward, student)) return res.status(403).json({ message: 'Verify your university to claim this voucher.' });
    if (!scope) return res.status(400).json({ message: 'Choose an eligible brand to claim this reward.', code: 'REWARD_BRAND_REQUIRED' });

    let profile = await EngagementProfile.findOne({ user: userId }).lean();
    if (!profile && reward.costPoints > 0) profile = (await EngagementProfile.create({ user: userId })).toObject();
    if ((profile?.points?.balance || 0) < reward.costPoints) {
      return res.status(400).json({ message: 'not enough points' });
    }

    const perUserLimit = scope.limit;
    const userKey = perUserLimit && reward.voucher?.version !== 2 ? `reward-user:${userId}:${reward._id}${scope.keySuffix}` : null;
    if (userKey) {
      const mine = await RewardRedemption.countDocuments({ user: userId, reward: reward._id, ...scope.filter });
      if (!(await takeSlot(userKey, perUserLimit, mine, null))) {
        return res.status(400).json({ message: 'you already redeemed this' });
      }
    }

    const hasStockLimit = typeof reward.stock === 'number';
    const release = async () => {
      if (hasStockLimit) await Reward.updateOne({ _id: reward._id }, { $inc: { stock: 1 } });
      if (userKey) await releaseSlot(userKey);
    };
    if (hasStockLimit) {
      let reserved;
      try {
        reserved = await Reward.findOneAndUpdate(
          { _id: reward._id, active: true, $or: [{ recipientStudent: null }, { recipientStudent: userId }], stock: { $gte: 1 } },
          { $inc: { stock: -1 } },
          { returnDocument: 'after' }
        );
      } catch (err) {
        if (userKey) await releaseSlot(userKey);
        throw err;
      }
      if (!reserved) {
        if (userKey) await releaseSlot(userKey);
        return res.status(400).json({ message: 'sold out' });
      }
    }

    // deduct points atomically (only if the balance still covers it)
    const idem = `reward_redeem:${randomUUID()}`;
    try {
      if (reward.costPoints > 0) await spend(userId, reward.costPoints, 'reward_redeemed', 'reward', String(reward._id), idem);
    } catch (e) {
      await release();
      if (e.code === 'INSUFFICIENT_POINTS') return res.status(400).json({ message: 'not enough points' });
      throw e;
    }

    // create redemption
    const code = generateCode('TDC');
    const expiresAt = voucherExpiry(reward);

    let redemption;
    try {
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
    } catch (e) {
      if (reward.costPoints > 0) await refund(userId, reward.costPoints, 'reward_redeem_failed', 'reward', String(reward._id));
      await release();
      if (['BRAND_STOCK_UNAVAILABLE', 'VOUCHER_USER_LIMIT'].includes(e.code)) return res.status(409).json({ message: e.message, code: e.code });
      throw e;
    }

    await recordSafe('reward.redeemed', String(redemption._id), {
      actor: userId, subject: { kind: 'RewardRedemption', id: redemption._id },
      data: { reward: String(reward._id), costPoints: reward.costPoints },
    });

    const updated = await EngagementProfile.findOne({ user: userId }).lean();

    res.json({
      ok: true,
      redemption: {
        _id: redemption._id,
        code: redemption.code,
        expiresAt: redemption.expiresAt,
        status: redemption.status,
      },
      balance: updated?.points?.balance || 0,
      lifetime: updated?.points?.lifetime || 0,
    });
  } catch (err) {
    console.error('[redeem]', err);
    res.status(500).json({ message: err.message });
  }
});

module.exports = router;