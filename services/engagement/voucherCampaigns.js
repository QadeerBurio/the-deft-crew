const { randomInt } = require('node:crypto');
const { isObjectIdOrHexString } = require('mongoose');
const VoucherCampaign = require('../../models/VoucherCampaign');
const VoucherGroup = require('../../models/VoucherGroup');
const { validateGroupIds, canJoinGroups } = require('./voucherGroups');
const Reward = require('../../models/Reward');
const RewardRedemption = require('../../models/RewardRedemption');
const { eligible, validateAudience } = require('./rewardRules');
const { hasVoucherEligibility, voucherClaimOpen, voucherAllocation, voucherExpiry, localTime } = require('./brandVoucher');
const { brandStockLeft, createRewardCode } = require('./rewardStock');
const { generateCode } = require('./rewardCodes');
const { recordSafe } = require('../domainEvents');

function open(campaign, now = new Date()) {
  return campaign.active && (!campaign.startsAt || campaign.startsAt <= now) &&
    (!campaign.endsAt || campaign.endsAt > now);
}

async function validate(raw) {
  const { title, description, strategy, pool, issueLimit, startsAt, endsAt } = raw;
  if (typeof title !== 'string' || !title.trim() || title.length > 120 || typeof description !== 'string' || description.length > 1000) {
    throw new TypeError('Enter a title and a valid campaign description.');
  }
  if (!['fixed', 'choose', 'equal', 'weighted', 'stock'].includes(strategy) || !Array.isArray(pool) ||
      !pool.length || pool.length > 50 || (strategy === 'fixed' && pool.length !== 1)) {
    throw new TypeError('Choose an assignment method and its voucher pool.');
  }
  if (pool.some(row => !isObjectIdOrHexString(row?.reward) || !Number.isSafeInteger(row.weight) ||
      row.weight < 1 || row.weight > 1000)) throw new TypeError('Select valid vouchers and weights.');
  const ids = pool.map(row => String(row.reward).toLowerCase());
  if (new Set(ids).size !== ids.length || await Reward.countDocuments({
    _id: { $in: ids }, 'voucher.version': 2, 'voucher.poolOnly': true,
  }) !== ids.length) throw new TypeError('Choose different QR vouchers marked for campaign pools.');
  if (issueLimit != null && (!Number.isSafeInteger(issueLimit) || issueLimit < 1 || issueLimit > 1000000)) {
    throw new TypeError('Enter a positive campaign issue limit.');
  }
  const date = value => {
    if (!value) return undefined;
    const result = new Date(value);
    if (!Number.isFinite(result.getTime())) throw new TypeError('Enter a valid campaign date.');
    return result;
  };
  const start = date(startsAt), end = date(endsAt);
  if (start && end && start >= end) throw new TypeError('The campaign end must follow its start.');
  return { title: title.trim(), description: description.trim(), strategy, pool, issueLimit, startsAt: start, endsAt: end,
    audience: await validateAudience(raw.audience || {}), groups: await validateGroupIds(raw.groups), active: raw.active === true };
}

async function options(campaign, student) {
  const rewards = await Reward.find({ _id: { $in: campaign.pool.map(row => row.reward) }, active: true,
    'voucher.version': 2, 'voucher.poolOnly': true }).populate('brands', 'name brandName').lean();
  const byId = new Map(rewards.map(reward => [String(reward._id), reward]));
  return (await Promise.all(campaign.pool.map(async row => {
    const reward = byId.get(String(row.reward));
    if (!reward || !eligible(reward, student) || !voucherClaimOpen(reward.voucher) || !hasVoucherEligibility(reward, student)) return null;
    const brand = reward.brands[0];
    if (!brand?._id) return null;
    const allocation = voucherAllocation(reward.voucher, student);
    const now = new Date();
    const live = { $or: [{ status: 'used' }, { status: 'active', expiresAt: { $gt: now } }] };
    const [total, uniCount, dailyCount, userCount] = await Promise.all([
      brandStockLeft(reward._id, brand._id, reward.voucher.totalStock),
      allocation ? RewardRedemption.countDocuments({ reward: reward._id, voucherUniversity: allocation.university, ...live }) : 0,
      reward.voucher.dailyCap ? RewardRedemption.countDocuments({ reward: reward._id, voucherClaimDay: localTime(now).date }) : 0,
      reward.perUserLimit ? RewardRedemption.countDocuments({ reward: reward._id, user: student._id }) : 0,
    ]);
    const stock = Math.min(total, allocation ? allocation.stock - uniCount : Infinity,
      reward.voucher.dailyCap ? reward.voucher.dailyCap - dailyCount : Infinity);
    return stock > 0 && (!reward.perUserLimit || userCount < reward.perUserLimit) ? { reward, brand, stock, weight: row.weight, allocation } : null;
  }))).filter(Boolean);
}

function ordered(candidates, strategy) {
  const remaining = [...candidates], result = [];
  while (remaining.length) {
    const weights = remaining.map(row => strategy === 'stock' ? row.stock : strategy === 'weighted' ? row.weight : 1);
    let draw = randomInt(weights.reduce((sum, weight) => sum + weight, 0));
    const index = weights.findIndex(weight => (draw -= weight) < 0);
    result.push(remaining.splice(index, 1)[0]);
  }
  return result;
}

const permitted = (campaign, student) => open(campaign) && eligible(campaign, student) &&
  (!campaign.audience?.universities?.length || student.status === 'Verified');

async function catalog(student) {
  if (!student) return [];
  const campaigns = await VoucherCampaign.find({ active: true }).lean();
  const ids = [...new Set(campaigns.flatMap(item => (item.groups || []).map(String)))];
  const groups = ids.length ? await VoucherGroup.find({ _id: { $in: ids } }).lean() : [];
  const qualifying = await Promise.all(campaigns.filter(item => permitted(item, student)).map(async item =>
    await canJoinGroups(item, student, groups) ? item : null));
  return Promise.all(qualifying.filter(Boolean).map(async campaign => {
    const [already, count, pool] = await Promise.all([
      RewardRedemption.exists({ voucherCampaign: campaign._id, user: student._id }),
      campaign.issueLimit ? RewardRedemption.countDocuments({ voucherCampaign: campaign._id }) : 0, options(campaign, student),
    ]);
    return {
      _id: campaign._id, title: campaign.title, description: campaign.description, claimMode: 'free', costPoints: 0,
      voucherCampaign: true, requiresBrand: campaign.strategy === 'choose',
      canRedeem: !already && pool.length > 0 && (!campaign.issueLimit || count < campaign.issueLimit),
      userRedeemed: already ? 1 : 0, perUserLimit: 1,
      brands: campaign.strategy === 'choose' ? pool.map(({ reward, brand, stock }) => ({
        _id: reward._id, name: brand.brandName || brand.name, benefit: reward.benefit, terms: reward.description, stockLeft: stock,
      })) : [],
    };
  }));
}

async function claim(campaignId, student, selection) {
  const campaign = isObjectIdOrHexString(campaignId) && await VoucherCampaign.findById(campaignId).lean();
  if (!student || !campaign || !permitted(campaign, student) || !await canJoinGroups(campaign, student)) return null;
  const pool = await options(campaign, student);
  const candidates = campaign.strategy === 'choose'
    ? pool.filter(row => String(row.reward._id) === String(selection))
    : ordered(pool, campaign.strategy);
  for (const { reward, brand, allocation } of candidates) {
    const voucher = reward.voucher;
    try {
      const redemption = await createRewardCode({
        reward: reward._id, rewardBrand: brand._id, user: student._id, costPoints: 0, voucherCampaign: campaign._id,
        campaignUserSlot: 1, voucherClaimDay: localTime().date, voucherUniversity: student.university || undefined,
        voucherProfile: { university: student.university || undefined, gender: student.gender, city: student.city, verified: student.status === 'Verified' },
        code: generateCode('TDC'), expiresAt: voucherExpiry(reward), status: 'active',
        snapshot: { title: reward.title, description: reward.description, brands: [brand._id], benefit: reward.benefit,
          voucher: { version: 2, branchIds: voucher.branchIds, weekdays: voucher.weekdays, startTime: voucher.startTime,
            endTime: voucher.endTime, minimumOrder: voucher.minimumOrder, blackoutDates: voucher.blackoutDates, dineInOnly: voucher.dineInOnly } },
      }, voucher.totalStock, { campaignIssueLimit: campaign.issueLimit, universityStock: allocation?.stock,
        dailyCap: voucher.dailyCap, perUserLimit: reward.perUserLimit });
      await recordSafe('voucher.campaign.claimed', String(redemption._id), {
        actor: student._id, subject: { kind: 'RewardRedemption', id: redemption._id }, data: { campaign: String(campaign._id) },
      });
      return redemption;
    } catch (error) {
      if (!['BRAND_STOCK_UNAVAILABLE', 'VOUCHER_USER_LIMIT'].includes(error.code)) throw error;
    }
  }
  return null;
}

module.exports = { validate, catalog, claim };
