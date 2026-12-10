const loyalty = require('../loyalty');
const Offer = require('../../models/Offer');
const RewardRedemption = require('../../models/RewardRedemption');
const { withTransaction } = require('../../utils/transaction');
const { billDiscount, acceptedAtBrand } = require('./rewardRules');

const { LoyaltyError } = loyalty;
const moneyKinds = ['percent', 'amount'];

function eligibleRewardFilter(brandId, studentId) {
  return {
    user: studentId, status: 'active', expiresAt: { $gt: new Date() },
    'snapshot.voucher': { $exists: false },
    'snapshot.benefit.kind': { $in: moneyKinds },
    ...acceptedAtBrand(brandId),
  };
}

async function readyRewardsByStudent(brandId, studentIds) {
  if (!studentIds.length) return new Map();
  const codes = await RewardRedemption.find(eligibleRewardFilter(brandId, { $in: studentIds }))
    .select('_id user snapshot expiresAt').sort({ expiresAt: 1, _id: 1 }).lean();
  const byStudent = new Map();
  for (const code of codes) {
    const id = String(code.user);
    if (!byStudent.has(id)) byStudent.set(id, []);
    byStudent.get(id).push({
      id: String(code._id), title: code.snapshot.title, benefit: code.snapshot.benefit, terms: code.snapshot.terms, expiresAt: code.expiresAt,
    });
  }
  return byStudent;
}

async function readyRewards(brandId, studentId) {
  return (await readyRewardsByStudent(brandId, [studentId])).get(String(studentId)) || [];
}

async function quoteCheckout({ offer, studentId, quote, bill, includeLoyaltyItem = false, legacyLoyaltyId, pointsRewards }) {
  if (!Number.isFinite(bill) || bill < 0.01 || bill > 1_000_000 || Math.round(bill * 100) / 100 !== bill) {
    throw new LoyaltyError(400, 'INVALID_BILL', 'Enter a valid bill amount in PKR, up to 1,000,000.');
  }
  const offerPct = quote.applies ? quote.discountPct : Number(offer.discountPercentage) || 0;
  const base = loyalty.breakdownOf({ bill, offerPct });
  let best = { source: 'offer', rewardId: null, breakdown: base };
  const loyaltyId = quote.available?.id || legacyLoyaltyId;
  if (loyaltyId && (quote.available?.kind !== 'item' || includeLoyaltyItem || legacyLoyaltyId)) {
    const plan = await loyalty.planReward({
      rewardId: loyaltyId, brandId: offer.brand, studentId, bill, offerPct, combineOverride: 'replace',
    });
    if (plan.breakdown.used === 'reward' || plan.breakdown.giveItem) {
      best = { source: 'loyalty', rewardId: String(plan.reward._id), breakdown: plan.breakdown, plan };
    }
  }

  for (const reward of pointsRewards ?? await readyRewards(offer.brand, studentId)) {
    const calculated = billDiscount(reward.benefit, bill);
    if (!calculated || calculated.discountAmount <= best.breakdown.totalDiscount) continue;
    const breakdown = {
      ...base, offerDiscount: 0, reward: { ...reward.benefit, label: reward.title },
      combine: 'replace', used: 'reward', rewardDiscount: calculated.discountAmount,
      totalDiscount: calculated.discountAmount, pay: calculated.amountDue, giveItem: null, rewardSource: 'points',
    };
    best = { source: 'points', rewardId: reward.id, breakdown, bill: calculated };
  }
  return best;
}

async function redeemPointsReward(checkout, { offer, studentId, redemption, actor }) {
  let used = null;
  try {
    const { result } = await withTransaction(async (session) => {
      used = await RewardRedemption.findOneAndUpdate(
        { ...eligibleRewardFilter(offer.brand, studentId), _id: checkout.rewardId },
        { $set: { status: 'used', usedAt: new Date(), usedBy: actor, bill: checkout.bill, offerRedemptionId: redemption._id } },
        { returnDocument: 'after', session }
      ).lean();
      if (!used) throw new LoyaltyError(409, 'REWARD_UNAVAILABLE', 'This reward is no longer available. Calculate the discount again.');
      const written = await Offer.updateOne(
        { _id: offer._id, status: { $ne: 'archived' } },
        { $push: { redemptions: { ...redemption, pointsRewardId: used._id } } },
        { session }
      );
      if (!written.modifiedCount) throw new Error('Could not record the purchase');
      return used;
    });
    return result;
  } catch (err) {
    if (used && !(await Offer.exists({ _id: offer._id, 'redemptions._id': redemption._id }))) {
      await RewardRedemption.updateOne(
        { _id: used._id, offerRedemptionId: redemption._id },
        { $set: { status: 'active', usedAt: null, usedBy: null }, $unset: { bill: 1, offerRedemptionId: 1 } }
      );
    }
    throw err;
  }
}

module.exports = { readyRewards, readyRewardsByStudent, quoteCheckout, redeemPointsReward };
