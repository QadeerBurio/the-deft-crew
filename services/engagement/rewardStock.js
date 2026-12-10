const RewardRedemption = require('../../models/RewardRedemption');

function liveClaims(now) {
  return { $or: [{ status: 'used' }, { status: 'active', expiresAt: { $gt: now } }] };
}

async function brandStockLeft(reward, brand, stock) {
  return Math.max(0, stock - await RewardRedemption.countDocuments({
    reward, rewardBrand: brand, ...liveClaims(new Date()),
  }));
}

async function createRewardCode(data, stock) {
  if (stock == null) return RewardRedemption.create(data);
  const scope = { reward: data.reward, rewardBrand: data.rewardBrand };
  const now = new Date();
  // A used slot is permanent. An expired reservation can be freed without a scheduled job.
  await RewardRedemption.updateMany({
    ...scope, status: 'active', expiresAt: { $lte: now }, brandStockSlot: { $exists: true },
  }, { $set: { status: 'expired' }, $unset: { brandStockSlot: '' } });
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const claims = await RewardRedemption.find({ ...scope, ...liveClaims(now) }).select('brandStockSlot').lean();
    const slots = new Set(claims.map(claim => claim.brandStockSlot).filter(Number.isInteger));
    const outside = claims.filter(claim => !Number.isInteger(claim.brandStockSlot) || claim.brandStockSlot > stock).length;
    let slot = 1;
    while (slots.has(slot)) slot += 1;
    if (claims.length >= stock || slot > stock - outside) break;
    try {
      return await RewardRedemption.create({ ...data, brandStockSlot: slot });
    } catch (error) {
      if (error.code !== 11000) throw error;
      // Another claim won this slot. Read the current stock and try the next slot.
    }
  }
  throw Object.assign(new Error('This brand is out of reward stock or busy. Refresh and try again.'), { code: 'BRAND_STOCK_UNAVAILABLE' });
}

module.exports = { brandStockLeft, createRewardCode };
