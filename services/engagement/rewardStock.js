const RewardRedemption = require('../../models/RewardRedemption');

function liveClaims(now) {
  return { $or: [{ status: 'used' }, { status: 'active', expiresAt: { $gt: now } }] };
}

async function brandStockLeft(reward, brand, stock) {
  return Math.max(0, stock - await RewardRedemption.countDocuments({
    reward, rewardBrand: brand, ...liveClaims(new Date()),
  }));
}

function availableSlot(claims, field, capacity) {
  const slots = new Set(claims.map(claim => claim[field]).filter(Number.isInteger));
  const outside = claims.filter(claim => !Number.isInteger(claim[field]) || claim[field] > capacity).length;
  let slot = 1;
  while (slots.has(slot)) slot += 1;
  return claims.length < capacity && slot <= capacity - outside ? slot : null;
}

async function createRewardCode(data, stock, voucherLimits = {}) {
  if (stock == null) return RewardRedemption.create(data);
  const scope = { reward: data.reward, rewardBrand: data.rewardBrand };
  const now = new Date();
  await RewardRedemption.updateMany({
    ...scope, status: 'active', expiresAt: { $lte: now },
    $or: [{ brandStockSlot: { $exists: true } }, { universityStockSlot: { $exists: true } }],
  }, { $set: { status: 'expired' }, $unset: { brandStockSlot: '', universityStockSlot: '' } });

  for (let attempt = 0; attempt < 8; attempt += 1) {
    if (data.voucherCampaign && await RewardRedemption.exists({ voucherCampaign: data.voucherCampaign, user: data.user })) {
      throw Object.assign(new Error('You already claimed this campaign.'), { code: 'VOUCHER_USER_LIMIT' });
    }
    const [claims, dailyClaims, userClaims] = await Promise.all([
      RewardRedemption.find({ ...scope, ...liveClaims(now) }).select('brandStockSlot voucherUniversity universityStockSlot').lean(),
      voucherLimits.dailyCap == null ? [] : RewardRedemption.find({ reward: data.reward, voucherClaimDay: data.voucherClaimDay }).select('dailyStockSlot').lean(),
      voucherLimits.perUserLimit ? RewardRedemption.find({ reward: data.reward, user: data.user }).select('voucherUserSlot').lean() : [],
    ]);
    const brandStockSlot = availableSlot(claims, 'brandStockSlot', stock);
    if (brandStockSlot == null) break;
    const slots = { brandStockSlot };
    if (voucherLimits.campaignIssueLimit) {
      const issued = await RewardRedemption.find({ voucherCampaign: data.voucherCampaign }).select('campaignIssueSlot').lean();
      slots.campaignIssueSlot = availableSlot(issued, 'campaignIssueSlot', voucherLimits.campaignIssueLimit);
      if (slots.campaignIssueSlot == null) break;
    }
    if (voucherLimits.universityStock != null) {
      const universityClaims = claims.filter(claim => String(claim.voucherUniversity) === String(data.voucherUniversity));
      slots.universityStockSlot = availableSlot(universityClaims, 'universityStockSlot', voucherLimits.universityStock);
      if (slots.universityStockSlot == null) break;
    }
    if (voucherLimits.dailyCap != null) {
      slots.dailyStockSlot = availableSlot(dailyClaims, 'dailyStockSlot', voucherLimits.dailyCap);
      if (slots.dailyStockSlot == null) break;
    }
    if (voucherLimits.perUserLimit) {
      slots.voucherUserSlot = availableSlot(userClaims, 'voucherUserSlot', voucherLimits.perUserLimit);
      if (slots.voucherUserSlot == null) throw Object.assign(new Error('You already claimed this voucher.'), { code: 'VOUCHER_USER_LIMIT' });
    }
    try {
      return await RewardRedemption.create({ ...data, ...slots });
    } catch (error) {
      if (error.code !== 11000) throw error;
    }
  }
  throw Object.assign(new Error('The available stock or claim quota has been reached. Refresh and try again.'), { code: 'BRAND_STOCK_UNAVAILABLE' });
}

module.exports = { brandStockLeft, createRewardCode };
