// backend/routes/rewards.routes.js
const express = require('express');
const { randomUUID } = require('node:crypto');
const router = express.Router();
const auth = require('../middleware/auth.middleware');
const Reward = require('../models/Reward');
const RewardRedemption = require('../models/RewardRedemption');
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
    const rewards = await Reward.find({ active: true, costPoints: { $gte: 1 }, $or: [{ recipientStudent: null }, { recipientStudent: req.userId }] })
      .populate('brand', 'name brandName logo')
      .sort({ costPoints: 1 })
      .lean();

    res.json(rewards.map(({ recipientStudent, announcement, ...reward }) => ({
      ...reward, personal: Boolean(recipientStudent), stockLeft: reward.stock ?? null,
    })));
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ─── GET /rewards/my-redemptions ───
router.get('/my-redemptions', async (req, res) => {
  try {
    const items = await RewardRedemption.find({ user: req.userId })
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

    const reward = await Reward.findById(rewardId);
    if (!reward || !reward.active || !Number.isSafeInteger(reward.costPoints) || reward.costPoints < 1 ||
        (reward.recipientStudent && String(reward.recipientStudent) !== String(userId))) {
      return res.status(404).json({ message: 'reward not available' });
    }

    let profile = await EngagementProfile.findOne({ user: userId }).lean();
    if (!profile) profile = (await EngagementProfile.create({ user: userId })).toObject();
    if ((profile.points?.balance || 0) < reward.costPoints) {
      return res.status(400).json({ message: 'not enough points' });
    }

    const perUserLimit = reward.perUserLimit ?? 1;
    const userKey = perUserLimit ? `reward-user:${userId}:${reward._id}` : null;
    if (userKey) {
      const mine = await RewardRedemption.countDocuments({ user: userId, reward: reward._id, status: { $in: ['active', 'used'] } });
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
      await spend(userId, reward.costPoints, 'reward_redeemed', 'reward', String(reward._id), idem);
    } catch (e) {
      await release();
      if (e.code === 'INSUFFICIENT_POINTS') return res.status(400).json({ message: 'not enough points' });
      throw e;
    }

    // create redemption
    const code = generateCode('TDC');
    const expiresAt = new Date(
      Date.now() + (reward.validDays || 30) * 24 * 60 * 60 * 1000
    );

    let redemption;
    try {
      redemption = await RewardRedemption.create({
        user: userId,
        reward: reward._id,
        rewardBrand: reward.brand || null,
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
        },
      });
    } catch (e) {
      await refund(userId, reward.costPoints, 'reward_redeem_failed', 'reward', String(reward._id));
      await release();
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
      balance: updated.points.balance,
      lifetime: updated.points.lifetime,
    });
  } catch (err) {
    console.error('[redeem]', err);
    res.status(500).json({ message: err.message });
  }
});

module.exports = router;