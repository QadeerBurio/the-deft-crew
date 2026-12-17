const { createHmac, timingSafeEqual, randomInt, randomBytes } = require('node:crypto');
const { isObjectIdOrHexString } = require('mongoose');
const VoucherCampaign = require('../../models/VoucherCampaign');
const VoucherDrawEntry = require('../../models/VoucherDrawEntry');
const VoucherGroup = require('../../models/VoucherGroup');
const { validateEligibility, evaluator } = require('./voucherEligibility');
const { validateGroupIds, canJoinGroups } = require('./voucherGroups');
const Reward = require('../../models/Reward');
const RewardRedemption = require('../../models/RewardRedemption');
const { eligible, validateAudience } = require('./rewardRules');
const { hasVoucherEligibility, genderAllocation, voucherClaimOpen, voucherAllocation, voucherExpiry, localTime } = require('./brandVoucher');
const { brandStockLeft, createRewardCode, extraStockLeft } = require('./rewardStock');
const { generateCode } = require('./rewardCodes');
const { validateTrigger, triggered } = require('./voucherTriggers');
const { snapshotVoucher, issueWallet } = require('./voucherWallet');
const { recordSafe } = require('../domainEvents');
const { rewardRedeemMethods, sharedMethods, primaryMethod } = require('../../utils/redeemMethod');

function approvalReady(campaign) {
  const approval = campaign.approval;
  if (!approval) return true;
  if (approval.internalRequired && approval.internalState !== 'approved') return false;
  if (!approval.brandRequired) return true;
  const approved = new Set((approval.brandApprovals || []).map(item => String(item.brand)));
  return approval.requiredBrands.every(brand => approved.has(String(brand)));
}

function open(campaign, now = new Date()) {
  return campaign.active && approvalReady(campaign) && (!campaign.startsAt || campaign.startsAt <= now) &&
    (!campaign.endsAt || campaign.endsAt > now);
}

function codeDigest(code) {
  return createHmac('sha256', process.env.JWT_SECRET).update('voucher-campaign:' + code).digest('hex');
}

function unlocked(campaign, supplied) {
  if (!campaign.distribution || ['open', 'auto', 'draw', 'spin'].includes(campaign.distribution)) return true;
  if (typeof supplied !== 'string' || supplied.length > 100 || !campaign.unlockDigest) return false;
  const prefix = 'tdc-voucher-event:';
  if (campaign.distribution === 'event_qr' && !supplied.startsWith(prefix)) return false;
  let credential = campaign.distribution === 'event_qr' ? supplied.slice(prefix.length) : supplied;
  if (campaign.distribution === 'event_qr' && credential.includes(':')) {
    const [id, code, extra] = credential.split(':');
    if (id !== String(campaign._id) || extra !== undefined) return false;
    credential = code;
  }
  const code = credential.trim().toUpperCase();
  return timingSafeEqual(Buffer.from(codeDigest(code), 'hex'), Buffer.from(campaign.unlockDigest, 'hex'));
}

async function validate(raw) {
  const distribution = raw.distribution ?? 'open';
  const code = typeof raw.unlockCode === 'string' ? raw.unlockCode.trim().toUpperCase() : '';
  if (!['open', 'promo', 'event_qr', 'auto', 'draw', 'spin'].includes(distribution) ||
      (['promo', 'event_qr'].includes(distribution) && !/^[A-Z0-9-]{6,40}$/.test(code))) {
    throw new TypeError('Enter a promo or event code of 6 to 40 letters, numbers or hyphens.');
  }
  const unlockDigest = ['promo', 'event_qr'].includes(distribution) ? codeDigest(code) : undefined;
  const trigger = distribution === 'auto' ? validateTrigger(raw.trigger) : undefined;
  const exclusiveGroup = typeof raw.exclusiveGroup === 'string' ? raw.exclusiveGroup.trim().toLowerCase() : undefined;
  const priority = raw.priority ?? 0;
  if ((exclusiveGroup && !/^[a-z0-9-]{1,48}$/.test(exclusiveGroup)) ||
      !Number.isSafeInteger(priority) || priority < 0 || priority > 1000) {
    throw new TypeError('Use a group ID with letters, numbers and hyphens, and a priority of 0 to 1,000.');
  }
  const scope = raw.scope ?? 'single';
  const { title, description, strategy, pool, issueLimit, startsAt, endsAt } = raw;
  if (typeof title !== 'string' || !title.trim() || title.length > 120 || typeof description !== 'string' || description.length > 1000) {
    throw new TypeError('Enter a title and a valid campaign description.');
  }
  if (!['single', 'pick_one', 'pass'].includes(scope) || !['fixed', 'choose', 'equal', 'weighted', 'stock'].includes(strategy) || !Array.isArray(pool) ||
      !pool.length || pool.length > 50 || (scope === 'single' && strategy === 'fixed' && pool.length !== 1) || (scope !== 'single' && pool.length < 2)) {
    throw new TypeError('Choose an assignment method and its voucher pool.');
  }
  if (pool.some(row => !isObjectIdOrHexString(row?.reward) || !Number.isSafeInteger(row.weight) ||
      row.weight < 1 || row.weight > 1000)) throw new TypeError('Select valid vouchers and weights.');
  await validateGroupIds([...new Set(pool.map(row => row.group).filter(id => id != null))]);
  const ids = pool.map(row => String(row.reward).toLowerCase());
  if (new Set(ids).size !== ids.length || await Reward.countDocuments({
    _id: { $in: ids }, 'voucher.version': 2, 'voucher.poolOnly': true,
  }) !== ids.length) throw new TypeError('Choose different QR vouchers marked for campaign pools.');
  if (scope !== 'single') {
    const rows = await Reward.find({ _id: { $in: ids } }).select('brands voucher redeemMethods').lean();
    if (new Set(rows.map(row => String(row.brands?.[0]))).size !== ids.length) throw new TypeError('Use one voucher per brand in a wallet campaign.');
    // a wallet redeems by the methods all its vouchers share (feat/redeem-methods): they must share at least one
    const all = rows.map(rewardRedeemMethods);
    if (!['qr', 'code'].some(m => all.every(ms => ms.includes(m)))) {
      throw new TypeError('The vouchers in a wallet campaign must share a way to redeem (QR at counter or promo code).');
    }
  }
  if (issueLimit != null && (!Number.isSafeInteger(issueLimit) || issueLimit < 1 || issueLimit > 1000000)) {
    throw new TypeError('Enter a positive campaign issue limit.');
  }
  let usage;
  if (raw.usage != null) {
    const { uses, unlimited, frequency = 'any', cooldownDays = 0 } = raw.usage;
    if (scope !== 'single' || !['any', 'day', 'week', 'month'].includes(frequency) ||
        !Number.isSafeInteger(cooldownDays) || cooldownDays < 0 || cooldownDays > 365 ||
        (unlimited !== true && (!Number.isSafeInteger(uses) || uses < 2 || uses > 100))) {
      throw new TypeError('Repeat use requires a single-brand assignment, 2 to 100 uses or unlimited use, and a valid frequency.');
    }
    usage = { uses: unlimited === true ? undefined : uses, unlimited: unlimited === true, frequency, cooldownDays };
  }
  const completionPoints = raw.completionPoints ?? 0;
  if (!Number.isSafeInteger(completionPoints) || completionPoints < 0 || completionPoints > 10000 ||
      (completionPoints && scope !== 'pass')) throw new TypeError('Enter valid completion points for a multi-brand pass.');
  const payer = raw.funding?.payer ?? 'brand';
  const brandPercent = payer === 'split' ? raw.funding?.brandPercent : payer === 'brand' ? 100 : 0;
  const costPerRedemption = raw.funding?.costPerRedemption ?? 0;
  if (!['brand', 'tdc', 'split'].includes(payer) || !Number.isSafeInteger(brandPercent) || brandPercent < 0 || brandPercent > 100 ||
      (payer === 'split' && (brandPercent === 0 || brandPercent === 100)) ||
      !Number.isSafeInteger(costPerRedemption) || costPerRedemption < 0 || costPerRedemption > 1000000) {
    throw new TypeError('Choose a valid funding split and whole-PKR redemption cost.');
  }
  if (['auto', 'draw', 'spin'].includes(distribution) && scope === 'single' && strategy === 'choose') {
    throw new TypeError('Select fixed or random assignment for this distribution.');
  }
  if (distribution === 'spin' && (scope !== 'single' || !['equal', 'weighted', 'stock'].includes(strategy))) {
    throw new TypeError('Spin requires a single voucher with random assignment.');
  }
  const internalRequired = trigger?.kind === 'referral' || raw.approval?.internalRequired === true;
  const brandRequired = raw.approval?.brandRequired === true;
  const rows = brandRequired ? await Reward.find({ _id: { $in: ids } }).select('brands').lean() : [];
  const requiredBrands = [...new Set(rows.flatMap(row => row.brands.map(String)))];
  if (brandRequired && !requiredBrands.length) throw new TypeError('Choose vouchers linked to partner brands for approval.');
  const approval = { internalRequired, brandRequired, internalState: internalRequired ? 'draft' : 'approved', requiredBrands };
  const funding = { payer, brandPercent, costPerRedemption };
  const date = value => {
    if (!value) return undefined;
    const result = new Date(value);
    if (!Number.isFinite(result.getTime())) throw new TypeError('Enter a valid campaign date.');
    return result;
  };
  const start = date(startsAt), end = date(endsAt);
  if (start && end && start >= end) throw new TypeError('The campaign end must follow its start.');
  const drawAt = distribution === 'draw' ? date(raw.drawAt) : undefined;
  if (distribution === 'draw' && (!end || !drawAt || drawAt < end || !issueLimit)) {
    throw new TypeError('Set an entry deadline, a draw time at or after the deadline, and a winner limit.');
  }
  return { drawAt, exclusiveGroup: exclusiveGroup || undefined, priority, giftable: raw.giftable === true, title: title.trim(), description: description.trim(), scope, strategy, distribution, trigger, unlockDigest, pool, issueLimit, completionPoints, usage, startsAt: start, endsAt: end,
    audience: await validateAudience(raw.audience || {}), eligibility: await validateEligibility(raw.eligibility), groups: await validateGroupIds(raw.groups), excludedGroups: await validateGroupIds(raw.excludedGroups), funding, approval, active: raw.active === true && !internalRequired && !brandRequired };
}

async function options(campaign, student) {
  const rewards = await Reward.find({ _id: { $in: campaign.pool.map(row => row.reward) }, active: true,
    'voucher.version': 2, 'voucher.poolOnly': true }).populate('brands', 'name brandName').lean();
  const byId = new Map(rewards.map(reward => [String(reward._id), reward]));
  const groupIds = campaign.pool.map(row => row.group).filter(Boolean);
  const groups = groupIds.length ? await VoucherGroup.find({ _id: { $in: groupIds } }).lean() : [];
  return (await Promise.all(campaign.pool.map(async row => {
    if (row.group && !await canJoinGroups({ groups: [row.group] }, student, groups)) return null;
    const reward = byId.get(String(row.reward));
    if (!reward || !eligible(reward, student) || !voucherClaimOpen(reward.voucher) || !hasVoucherEligibility(reward, student)) return null;
    const brand = reward.brands[0];
    if (!brand?._id) return null;
    const allocation = voucherAllocation(reward.voucher, student);
    const now = new Date();
    const live = { $or: [{ status: 'used' }, { status: 'active', expiresAt: { $gt: now } }] };
    const [total, uniCount, dailyCount, userCount, extra] = await Promise.all([
      brandStockLeft(reward._id, brand._id, reward.voucher.totalStock),

      allocation ? RewardRedemption.countDocuments({ reward: reward._id, voucherUniversity: allocation.university, ...live }) : 0,
      reward.voucher.dailyCap ? RewardRedemption.countDocuments({ reward: reward._id, voucherClaimDay: localTime(now).date }) : 0,
      reward.perUserLimit ? RewardRedemption.countDocuments({ reward: reward._id, user: student._id }) : 0,
      extraStockLeft(reward._id, reward.voucher, student.gender, now),
    ]);
    const stock = Math.min(total, extra, allocation ? allocation.stock - uniCount : Infinity,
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

const audienceMatches = (campaign, student) => eligible(campaign, student) &&
  (!campaign.audience?.universities?.length || student.status === 'Verified');
const permitted = (campaign, student) => open(campaign) && audienceMatches(campaign, student);

// fix/brand-voucher-visibility: which campaigns tell students they're there ("a new voucher for you"): the ones a student
// claims in the app. Promo / event-QR campaigns need a code the brand gives out; automatic ones hand themselves out.
const ANNOUNCED = ['open', 'draw', 'spin'];
const announces = (campaign) => ANNOUNCED.includes(campaign?.distribution || 'open');
/** the announcement a new / re-activated campaign starts with (undefined: never announced) */
const announcementFor = (campaign) => (announces(campaign) ? { status: campaign.active ? 'queued' : 'draft', afterStudent: null, leaseUntil: null } : undefined);

/**
 * Would this campaign show, claimable, in this student's rewards list right now? The same rules as catalog(): open,
 * for them (audience, groups, eligibility, no conflicting campaign), a voucher left for them, not claimed or entered,
 * under the issue limit. student: the fields catalog() reads.
 */
async function claimableFor(campaign, student, groups = null) {
  if (!student || !permitted(campaign, student)) return false;
  if (!await canJoinGroups(campaign, student, groups || undefined)) return false;
  const evaluate = evaluator(student);
  if (!(await evaluate(campaign.eligibility)).eligible || await conflicts(campaign, student, evaluate)) return false;
  const [already, count, pool, entered] = await Promise.all([
    RewardRedemption.exists({ voucherCampaign: campaign._id, $or: [{ user: student._id }, { voucherOwner: student._id }] }),
    campaign.issueLimit ? RewardRedemption.countDocuments({ voucherCampaign: campaign._id }) : 0, options(campaign, student),
    campaign.distribution === 'draw' ? VoucherDrawEntry.exists({ campaign: campaign._id, user: student._id }) : null,
  ]);
  return !entered && !already && pool.length > 0 && (!campaign.issueLimit || count < campaign.issueLimit);
}

async function conflicts(campaign, student, evaluate = evaluator(student)) {
  if (!campaign.exclusiveGroup) return false;
  if (await RewardRedemption.exists({ voucherConflictGroup: campaign.exclusiveGroup,
    $or: [{ user: student._id }, { voucherConflictOwner: student._id }],
  })) return true;
  // A locked promo or a scheduled draw cannot hide an open campaign merely by existing.
  const higher = await VoucherCampaign.find({ active: true, exclusiveGroup: campaign.exclusiveGroup,
    distribution: { $in: ['open', 'spin'] }, priority: { $gt: campaign.priority || 0 },
  }).lean();
  for (const item of higher) {
    if (!permitted(item, student) || !await canJoinGroups(item, student) || !(await evaluate(item.eligibility)).eligible) continue;
    if (item.issueLimit && await RewardRedemption.countDocuments({ voucherCampaign: item._id }) >= item.issueLimit) continue;
    if ((await options(item, student)).length) return true;
  }
  return false;
}

async function catalog(student) {
  if (!student) return [];
  const campaigns = await VoucherCampaign.find({ active: true, distribution: { $ne: 'auto' } }).lean();
  const ids = [...new Set(campaigns.flatMap(item => [...(item.groups || []), ...(item.excludedGroups || [])].map(String)))];
  const groups = ids.length ? await VoucherGroup.find({ _id: { $in: ids } }).lean() : [];
  const evaluate = evaluator(student);
  const qualifying = await Promise.all(campaigns.filter(item => permitted(item, student)).map(async item =>
    await canJoinGroups(item, student, groups) && (await evaluate(item.eligibility)).eligible && !await conflicts(item, student, evaluate) ? item : null));
  return Promise.all(qualifying.filter(Boolean).map(async campaign => {
    const [already, count, pool, entered] = await Promise.all([
      RewardRedemption.exists({ voucherCampaign: campaign._id, $or: [{ user: student._id }, { voucherOwner: student._id }] }),
      campaign.issueLimit ? RewardRedemption.countDocuments({ voucherCampaign: campaign._id }) : 0, options(campaign, student),
      campaign.distribution === 'draw' ? VoucherDrawEntry.exists({ campaign: campaign._id, user: student._id }) : null,
    ]);
    const walletMode = ['pick_one', 'pass'].includes(campaign.scope);
    return {
      _id: campaign._id, title: campaign.title, description: campaign.description, claimMode: 'free', costPoints: 0,
      // a campaign hands out its pool's vouchers: the methods they all share (feat/redeem-methods)
      ...(() => { const ms = sharedMethods(pool.map(({ reward }) => reward)); return { redeemMethod: primaryMethod(ms), redeemMethods: ms }; })(),
      voucherCampaign: true, distribution: campaign.distribution || 'open', walletMode: walletMode ? campaign.scope : undefined, requiresBrand: !walletMode && campaign.strategy === 'choose',
      entered: !!entered,
      canRedeem: !entered && !already && pool.length > 0 && (!campaign.issueLimit || count < campaign.issueLimit),
      userRedeemed: already ? 1 : 0, perUserLimit: 1,
      brands: walletMode || campaign.strategy === 'choose' ? pool.map(({ reward, brand, stock }) => ({
        _id: reward._id, name: brand.brandName || brand.name, benefit: reward.benefit, terms: reward.description, stockLeft: stock,
      })) : [],
    };
  }));
}

async function claim(campaignId, student, selection, code, { automatic = false, drawWinner = false } = {}) {
  const campaign = isObjectIdOrHexString(campaignId) && await VoucherCampaign.findById(campaignId).select('+unlockDigest').lean();
  if (!student || !campaign || !unlocked(campaign, code) || !await canJoinGroups(campaign, student)) return null;
  const drawReady = campaign.distribution === 'draw' && campaign.active && approvalReady(campaign) &&
    campaign.drawAt <= new Date() && !campaign.drawCompletedAt && audienceMatches(campaign, student);
  if (drawWinner ? !drawReady : !permitted(campaign, student) || campaign.distribution === 'draw') return null;
  if ((campaign.distribution === 'auto') !== automatic) return null;
  if (automatic && !await triggered(campaign, student)) return null;
  const source = drawWinner ? 'draw' : automatic ? campaign.trigger.kind : campaign.distribution || 'open';
  const evaluate = evaluator(student);
  if (await conflicts(campaign, student, evaluate)) return null;
  const qualification = await evaluate(campaign.eligibility);
  if (!qualification.eligible) return null;
  const pool = await options(campaign, student);
  if (['pick_one', 'pass'].includes(campaign.scope)) return issueWallet(campaign, student, pool, qualification.observations, source, automatic || drawWinner);
  const candidates = campaign.strategy === 'choose'
    ? pool.filter(row => String(row.reward._id) === String(selection))
    : ordered(pool, campaign.strategy);
  if (campaign.usage && candidates.length) {
    return issueWallet({ ...campaign, scope: 'repeat' }, student, [candidates[0]], qualification.observations, source, automatic || drawWinner);
  }
  for (const { reward, brand, allocation } of candidates) {
    const voucher = reward.voucher;
    try {
      const redemption = await createRewardCode({
        reward: reward._id, rewardBrand: brand._id, user: student._id, costPoints: 0, voucherCampaign: campaign._id,
        ...(campaign.exclusiveGroup ? { voucherConflictGroup: campaign.exclusiveGroup, voucherConflictOwner: student._id } : {}),
        voucherOwner: student._id, voucherGiftable: campaign.giftable === true, giftVersion: 0,
        campaignUserSlot: 1, voucherAutoIssued: automatic || drawWinner || undefined, voucherIssueSource: source, voucherEligibility: qualification.observations, voucherClaimDay: localTime().date, voucherGender: student.gender || undefined, voucherUniversity: student.university || undefined,
        voucherProfile: { university: student.university || undefined, gender: student.gender, city: student.city, verified: student.status === 'Verified' },
        code: generateCode('TDC'), expiresAt: voucherExpiry(reward), status: 'active',
        snapshot: { title: reward.title, description: reward.description, brands: [brand._id], benefit: reward.benefit,
          voucher: snapshotVoucher(voucher), redeemMethods: rewardRedeemMethods(reward) }, // fixed at claim (feat/redeem-methods)
      }, voucher.totalStock, { campaignIssueLimit: campaign.issueLimit, universityStock: allocation?.stock,
        dailyCap: voucher.dailyCap, weeklyCap: voucher.weeklyCap, genderStock: genderAllocation(voucher, student.gender)?.stock, perUserLimit: reward.perUserLimit });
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

async function enterDraw(id, student) {
  const campaign = isObjectIdOrHexString(id) && await VoucherCampaign.findById(id).lean();
  if (!student || campaign?.distribution !== 'draw' || !permitted(campaign, student) ||
      !await canJoinGroups(campaign, student) || !(await evaluator(student)(campaign.eligibility)).eligible ||
      !(await options(campaign, student)).length) return false;
  try {
    await VoucherDrawEntry.updateOne({ campaign: campaign._id, user: student._id }, {
      $setOnInsert: { order: randomBytes(16).toString('hex'), status: 'entered' },
    }, { upsert: true });
  } catch (error) {
    if (error.code !== 11000) throw error;
  }
  return true;
}

module.exports = { audienceMatches, approvalReady, open, validate, catalog, claim, enterDraw, claimableFor, announces, announcementFor, ANNOUNCED };
