const Reward = require('../../models/Reward');
const Branch = require('../../models/Branch');
const University = require('../../models/University');
const RewardRedemption = require('../../models/RewardRedemption');
const { brandStockLeft } = require('./rewardStock');
const { localTime } = require('./brandVoucher');

const dayMs = 86400000;
const maxRows = 10000;
const normalize = value => String(value || 'Unspecified');

function dateRange(raw = {}, now = new Date()) {
  const parse = value => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new TypeError('Use dates in YYYY-MM-DD format.');
    const date = new Date(value + 'T00:00:00+05:00');
    if (!Number.isFinite(+date) || localTime(date).date !== value) throw new TypeError('Choose a valid report date.');
    return date;
  };
  const end = raw.to ? new Date(+parse(raw.to) + dayMs) : new Date(+parse(localTime(now).date) + dayMs);
  const start = raw.from ? parse(raw.from) : new Date(+end - 30 * dayMs);
  if (+start >= +end || +end - +start > 90 * dayMs) throw new TypeError('Choose a report range of 1 to 90 days.');
  return { start, end, from: localTime(start).date, to: localTime(new Date(+end - 1)).date };
}

function buckets(rows, key, minimum = 1) {
  const counts = new Map();
  for (const row of rows) {
    const label = normalize(key(row));
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  return [...counts].filter(([, count]) => count >= minimum)
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .map(([label, count]) => ({ label, count }));
}

async function usedRows(filter, range) {
  const rows = await RewardRedemption.find({
    ...filter, status: 'used', wallet: { $exists: false }, 'snapshot.voucher.version': 2,
    usedAt: { $gte: range.start, $lt: range.end },
  }).select('rewardBrand usedBranch voucherUniversity voucherProfile.gender voucherProfile.city usedAt walletId').limit(maxRows + 1).lean();
  if (rows.length > maxRows) throw new TypeError('Choose a shorter date range for this report.');
  return rows;
}

async function labels(rows, brands) {
  const ids = field => [...new Set(rows.map(row => row[field]).filter(Boolean).map(String))];
  const [branches, universities, brandRows] = await Promise.all([
    Branch.find({ _id: { $in: ids('usedBranch') } }).select('name').lean(),
    University.find({ _id: { $in: ids('voucherUniversity') } }).select('name').lean(),
    brands ? require('../../models/User').find({ _id: { $in: ids('rewardBrand') } }).select('name brandName').lean() : [],
  ]);
  return {
    branch: new Map(branches.map(row => [String(row._id), row.name])),
    university: new Map(universities.map(row => [String(row._id), row.name])),
    brand: new Map(brandRows.map(row => [String(row._id), row.brandName || row.name])),
  };
}

function splits(rows, names, privateMinimum = 1) {
  return {
    branches: buckets(rows, row => names.branch.get(String(row.usedBranch))),
    universities: buckets(rows, row => names.university.get(String(row.voucherUniversity)), privateMinimum),
    genders: buckets(rows, row => row.voucherProfile?.gender, privateMinimum),
    cities: buckets(rows, row => row.voucherProfile?.city, privateMinimum),
    days: buckets(rows, row => localTime(new Date(row.usedAt)).date),
    hours: buckets(rows, row => localTime(new Date(row.usedAt)).time.slice(0, 2) + ':00'),
  };
}

async function brandReport(brand, query) {
  const range = dateRange(query);
  const [rows, vouchers, claims] = await Promise.all([
    usedRows({ rewardBrand: brand }, range),
    Reward.find({ brands: brand, 'voucher.version': 2 }).select('title active voucher.totalStock').lean(),
    RewardRedemption.countDocuments({ rewardBrand: brand, walletId: null, 'snapshot.voucher.version': 2, createdAt: { $gte: range.start, $lt: range.end } }),
  ]);
  const names = await labels(rows, false);
  return {
    from: range.from, to: range.to, claims, redeemed: rows.length, splits: splits(rows, names, 5),
    vouchers: await Promise.all(vouchers.map(async voucher => ({
      title: voucher.title, active: voucher.active, total: voucher.voucher.totalStock,
      left: await brandStockLeft(voucher._id, brand, voucher.voucher.totalStock),
    }))),
  };
}

async function campaignContext(campaign, range, claims, now) {
  const start = new Date(Math.max(+range.start, +(campaign.startsAt || campaign.createdAt || range.start)));
  const end = new Date(Math.min(+range.end, +(campaign.endsAt || range.end), +now));
  const firstOpens = end > start ? await require('../../models/AppInstall').countDocuments({ at: { $gte: start, $lt: end } }) : 0;

  const cohort = new Map();
  for (const claim of claims) {
    const issued = +new Date(claim.createdAt);
    if (!Number.isFinite(issued) || issued + 30 * dayMs > +now) continue;
    const id = String(claim.user);
    if (!cohort.has(id) || issued < cohort.get(id)) cohort.set(id, issued);
  }
  const result = { firstOpens, firstOpensFrom: end > start ? start : null, firstOpensTo: end > start ? end : null,
    cohortSize: cohort.size, before: null, after: null, comparisonLimited: false };
  if (!cohort.size) return result;
  if (cohort.size > 500) return { ...result, comparisonLimited: true };

  const dates = [...cohort.values()];
  const from = new Date(Math.min(...dates) - 30 * dayMs);
  const to = new Date(Math.max(...dates) + 30 * dayMs);
  const users = [...cohort.keys()];
  const timeFilter = { $gte: from, $lt: to };
  const [opens, badges, referrals] = await Promise.all([
    require('../../models/EngagementEvent').find({ user: { $in: users }, name: 'app_open', createdAt: timeFilter })
      .select('user createdAt').limit(maxRows + 1).lean(),
    require('../../models/UserBadge').find({ user: { $in: users }, earnedAt: timeFilter })
      .select('user earnedAt').limit(maxRows + 1).lean(),
    require('../../models/PointsLedger').find({ user: { $in: users }, reason: 'referral:verified', delta: { $gt: 0 }, createdAt: timeFilter })
      .select('user createdAt').limit(maxRows + 1).lean(),
  ]);
  if (opens.length > maxRows || badges.length > maxRows || referrals.length > maxRows) return { ...result, comparisonLimited: true };
  const before = { appOpens: 0, badgesEarned: 0, verifiedReferrals: 0 };
  const after = { appOpens: 0, badgesEarned: 0, verifiedReferrals: 0 };
  for (const [rows, field, key] of [[opens, 'createdAt', 'appOpens'], [badges, 'earnedAt', 'badgesEarned'], [referrals, 'createdAt', 'verifiedReferrals']]) {
    for (const row of rows) {
      const delta = +new Date(row[field]) - cohort.get(String(row.user));
      if (delta >= -30 * dayMs && delta < 0) before[key] += 1;
      if (delta >= 0 && delta < 30 * dayMs) after[key] += 1;
    }
  }
  return { ...result, before, after };
}

async function campaignReport(campaign, query) {
  const range = dateRange(query);
  const parent = { voucherCampaign: campaign._id };
  const issuedInRange = { ...parent, createdAt: { $gte: range.start, $lt: range.end } };
  const now = new Date();
  const [walletIds, issued, expired, revoked, shown, sources] = await Promise.all([
    RewardRedemption.find({ ...parent, wallet: { $exists: true } }).distinct('_id'),
    RewardRedemption.countDocuments(issuedInRange),
    RewardRedemption.countDocuments({ ...issuedInRange, $or: [{ status: 'expired' }, { status: 'active', expiresAt: { $lte: now } }] }),
    RewardRedemption.countDocuments({ ...issuedInRange, status: 'cancelled' }),
    RewardRedemption.countDocuments({ ...parent, voucherFirstShownAt: { $gte: range.start, $lt: range.end } }),
    RewardRedemption.find(issuedInRange).select('voucherIssueSource user createdAt').limit(maxRows + 1).lean(),
  ]);
  if (sources.length > maxRows) throw new TypeError('Choose a shorter date range for this report.');
  const rows = await usedRows({ $or: [parent, { walletId: { $in: walletIds } }] }, range);
  const [names, context] = await Promise.all([labels(rows, true), campaignContext(campaign, range, sources, now)]);
  const cost = (campaign.funding?.costPerRedemption || 0) * rows.length;
  const brandCost = Math.round(cost * (campaign.funding?.brandPercent ?? 100)) / 100;
  return {
    from: range.from, to: range.to, issued, expired, revoked, shown, context, issueSources: buckets(sources, row => row.voucherIssueSource), redemptions: rows.length,
    funding: { projectedCost: cost, brandShare: brandCost, tdcShare: cost - brandCost },
    splits: { ...splits(rows, names), brands: buckets(rows, row => names.brand.get(String(row.rewardBrand))) },
  };
}

module.exports = { brandReport, campaignReport };
