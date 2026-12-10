const { weekRange, genderAllocation } = require('./brandVoucher');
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

async function extraStockLeft(reward, voucher, gender, now = new Date()) {
  const allocation = genderAllocation(voucher, gender);
  if (allocation === null) return 0;
  const week = weekRange(now);
  const [genderUsed, weekUsed] = await Promise.all([
    allocation ? RewardRedemption.countDocuments({ reward, voucherGender: gender, ...liveClaims(now) }) : 0,
    voucher?.weeklyCap != null ? RewardRedemption.countDocuments({ reward, voucherClaimDay: { $gte: week.start, $lt: week.end } }) : 0,
  ]);
  return Math.min(allocation ? allocation.stock - genderUsed : Infinity, voucher?.weeklyCap != null ? voucher.weeklyCap - weekUsed : Infinity);
}

async function markUsed(filter, changes, reward, branch, branchLimit) {
  if (branchLimit == null) return RewardRedemption.findOneAndUpdate(filter, { $set: changes }, { returnDocument: 'after' });
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const rows = await RewardRedemption.find({ reward, usedBranch: branch, status: 'used' }).select('branchStockSlot').lean();
    const slot = availableSlot(rows, 'branchStockSlot', branchLimit);
    if (slot == null) break;
    try {
      return await RewardRedemption.findOneAndUpdate(filter, { $set: { ...changes, branchStockSlot: slot } }, { returnDocument: 'after' });
    } catch (error) {
      if (error.code !== 11000) throw error;
    }
  }
  throw Object.assign(new Error('This branch has no voucher stock left.'), { code: 'BRANCH_STOCK_UNAVAILABLE' });
}

async function createRewardCode(data, stock, voucherLimits = {}) {
  if (stock == null) return RewardRedemption.create(data);
  const scope = { reward: data.reward, rewardBrand: data.rewardBrand };
  const now = new Date();
  const week = weekRange(now);
  if (voucherLimits.weeklyCap != null) data = { ...data, voucherClaimWeek: week.start };
  await RewardRedemption.updateMany({
    ...scope, status: 'active', expiresAt: { $lte: now },
    $or: [{ brandStockSlot: { $exists: true } }, { universityStockSlot: { $exists: true } }],
  }, { $set: { status: 'expired' }, $unset: { brandStockSlot: '', universityStockSlot: '', genderStockSlot: '' } });

  for (let attempt = 0; attempt < 8; attempt += 1) {
    if (data.walletId && await RewardRedemption.exists({ walletId: data.walletId, walletUseKey: data.walletUseKey })) {
      throw Object.assign(new Error('This voucher has already been used for this redemption.'), { code: 'VOUCHER_ALREADY_USED' });
    }
    if (data.voucherCampaign && await RewardRedemption.exists({ voucherCampaign: data.voucherCampaign, $or: [{ user: data.user }, { voucherOwner: data.user }] })) {
      throw Object.assign(new Error('You already claimed this campaign.'), { code: 'VOUCHER_USER_LIMIT' });
    }
    if (data.voucherConflictGroup && await RewardRedemption.exists({ voucherConflictGroup: data.voucherConflictGroup,
      $or: [{ user: data.user }, { voucherConflictOwner: data.user }],
    })) throw Object.assign(new Error('You already claimed a voucher from this campaign group.'), { code: 'VOUCHER_USER_LIMIT' });
    const [claims, dailyClaims, userClaims] = await Promise.all([
      RewardRedemption.find({ ...scope, ...liveClaims(now) }).select('brandStockSlot voucherUniversity universityStockSlot voucherGender genderStockSlot').lean(),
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
    if (voucherLimits.genderStock != null) {
      const genderClaims = claims.filter(claim => claim.voucherGender === data.voucherGender);
      slots.genderStockSlot = availableSlot(genderClaims, 'genderStockSlot', voucherLimits.genderStock);
      if (slots.genderStockSlot == null) break;
    }
    if (voucherLimits.weeklyCap != null) {
      const weeklyClaims = await RewardRedemption.find({ reward: data.reward, voucherClaimDay: { $gte: week.start, $lt: week.end } })
        .select('weeklyStockSlot').lean();
      slots.weeklyStockSlot = availableSlot(weeklyClaims, 'weeklyStockSlot', voucherLimits.weeklyCap);
      if (slots.weeklyStockSlot == null) break;
    }
    if (voucherLimits.branchStock != null) {
      const branchClaims = await RewardRedemption.find({ reward: data.reward, usedBranch: data.usedBranch, status: 'used' })
        .select('branchStockSlot').lean();
      slots.branchStockSlot = availableSlot(branchClaims, 'branchStockSlot', voucherLimits.branchStock);
      if (slots.branchStockSlot == null) break;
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

module.exports = { extraStockLeft, markUsed, availableSlot, brandStockLeft, createRewardCode };
