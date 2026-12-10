const { createHash } = require('node:crypto');
const { Types } = require('mongoose');
const VoucherDrawEntry = require('../../models/VoucherDrawEntry');
const VoucherCampaign = require('../../models/VoucherCampaign');
const RewardRedemption = require('../../models/RewardRedemption');
const Notification = require('../../models/Notification');
const User = require('../../models/User');
const EngagementProfile = require('../../models/EngagementProfile');
const { birthdaysOn } = require('./voucherTriggers');
const { localTime } = require('./brandVoucher');
const { audienceQuery } = require('./rewardRules');
const { open, claim } = require('./voucherCampaigns');

const batch = 40;
const minute = 60000;
const day = 86400000;
let running = false;

async function issueBatch(now = new Date()) {
  const lease = new Date(+now + 5 * minute);
  const campaign = await VoucherCampaign.findOneAndUpdate({
    active: true, distribution: 'auto',
    $and: [
      { $or: [{ startsAt: null }, { startsAt: { $lte: now } }] },
      { $or: [{ endsAt: null }, { endsAt: { $gt: now } }] },
      { $or: [{ 'automation.nextRunAt': null }, { 'automation.nextRunAt': { $lte: now } }] },
      { $or: [{ 'automation.leaseUntil': null }, { 'automation.leaseUntil': { $lte: now } }] },
    ],
  }, { $set: { 'automation.leaseUntil': lease } }, { sort: { 'automation.nextRunAt': 1, _id: 1 }, returnDocument: 'after' }).lean();
  if (!campaign) return false;

  const scope = { _id: campaign._id, 'automation.leaseUntil': lease };
  const full = campaign.issueLimit && await RewardRedemption.countDocuments({ voucherCampaign: campaign._id }) >= campaign.issueLimit;
  if (full || !open(campaign, now)) {
    await VoucherCampaign.updateOne(scope, { $set: { 'automation.leaseUntil': null, 'automation.nextRunAt': new Date(+now + day) } });
    return true;
  }

  const birthday = campaign.trigger?.kind === 'birthday';
  const date = localTime(now).date;
  const cursor = birthday && campaign.automation?.birthdayDate !== date ? null : campaign.automation?.cursor;
  const candidates = birthday ? await EngagementProfile.find({
    voucherBirthday: { $in: birthdaysOn(now) }, ...(cursor ? { user: { $gt: cursor } } : {}),
  }).select('user').sort({ user: 1 }).limit(batch).lean() : null;
  const query = audienceQuery(campaign, cursor);
  if (candidates) {
    const ids = candidates.map(row => row.user);
    const allowed = query._id?.$in;
    query._id = { ...query._id, $in: allowed ? ids.filter(id => allowed.some(member => String(member) === String(id))) : ids };
  }
  const students = await User.find(query).select('_id gender city university status email emailVerified createdAt isAlumni verifiedAt')
    .sort({ _id: 1 }).limit(batch).lean();
  for (const student of students) {
    if (await RewardRedemption.exists({ voucherCampaign: campaign._id, user: student._id })) continue;
    await claim(campaign._id, student, undefined, undefined, { automatic: true });
  }

  const complete = (candidates || students).length < batch;
  await VoucherCampaign.updateOne(scope, { $set: {
    'automation.leaseUntil': null, 'automation.cursor': complete ? null : candidates ? candidates.at(-1).user : students.at(-1)._id,
    ...(birthday ? { 'automation.birthdayDate': date } : {}),
    'automation.nextRunAt': new Date(+now + (complete ? 15 * minute : minute)),
  } });
  return true;
}

async function runDraw(now = new Date()) {
  const lease = new Date(+now + 5 * minute);
  const campaign = await VoucherCampaign.findOneAndUpdate({
    active: true, distribution: 'draw', drawCompletedAt: null, drawAt: { $lte: now },
    $or: [{ 'automation.leaseUntil': null }, { 'automation.leaseUntil': { $lte: now } }],
  }, { $set: { 'automation.leaseUntil': lease } }, { sort: { drawAt: 1 }, returnDocument: 'after' }).lean();
  if (!campaign) return false;

  let winners = await RewardRedemption.countDocuments({ voucherCampaign: campaign._id });
  const entries = await VoucherDrawEntry.find({ campaign: campaign._id, status: 'entered' })
    .sort({ order: 1 }).limit(batch).lean();
  for (const entry of entries) {
    const filter = { _id: entry._id, status: 'entered' };
    if (await RewardRedemption.exists({ voucherCampaign: campaign._id, user: entry.user })) {
      await VoucherDrawEntry.updateOne(filter, { $set: { status: 'won' } });
      continue;
    }
    if (winners >= campaign.issueLimit) break;
    const student = await User.findOne({ _id: entry.user, role: 'student' })
      .select('_id gender city university status email emailVerified createdAt isAlumni verifiedAt').lean();
    const result = student && await claim(campaign._id, student, undefined, undefined, { drawWinner: true });
    if (result) winners += 1;
    await VoucherDrawEntry.updateOne(filter, { $set: { status: result ? 'won' : 'closed' } });
  }
  const done = winners >= campaign.issueLimit || entries.length < batch;
  if (done) await VoucherDrawEntry.updateMany({ campaign: campaign._id, status: 'entered' }, { $set: { status: 'closed' } });
  await VoucherCampaign.updateOne({ _id: campaign._id, 'automation.leaseUntil': lease }, {
    $set: { 'automation.leaseUntil': null, ...(done ? { drawCompletedAt: now } : {}) },
  });
  return true;
}

async function deliver(claimDoc, event, now) {
  const hex = createHash('sha256').update(`voucher:${event}:${claimDoc._id}`).digest('hex').slice(0, 24);
  const issued = event === 'issued';
  try {
    await Notification.create({
      _id: new Types.ObjectId(hex), recipient: claimDoc.voucherOwner || claimDoc.user, type: 'Promotion',
      title: issued ? (claimDoc.voucherIssueSource === 'draw' ? 'You won a voucher' : 'A voucher is waiting for you') : 'Your voucher expires soon',
      description: issued ? `${claimDoc.snapshot.title} is ready in My rewards.` : `Use ${claimDoc.snapshot.title} before it expires.`,
      metadata: { event: issued ? 'reward_available' : 'voucher_expiring', route: 'Rewards',
        params: { usedRedemptionId: String(claimDoc._id) }, recipientId: String(claimDoc.voucherOwner || claimDoc.user) },
    });
  } catch (error) {
    if (error.code !== 11000) throw error;
  }
  const field = issued ? 'voucherIssuedNotifiedAt' : 'voucherReminderAt';
  await RewardRedemption.updateOne({ _id: claimDoc._id, [field]: null }, { $set: { [field]: now } });
}

async function maintainWallet(now = new Date()) {
  const current = { status: 'active', 'snapshot.voucher.version': 2 };
  await RewardRedemption.updateMany({ ...current, expiresAt: { $lte: now } },
    { $set: { status: 'expired' }, $unset: { brandStockSlot: '', universityStockSlot: '', genderStockSlot: '' } });
  const active = { ...current, expiresAt: { $gt: now } };
  const [issued, expiring] = await Promise.all([
    RewardRedemption.find({ ...active, voucherAutoIssued: true, voucherIssuedNotifiedAt: null })
      .select('user voucherOwner snapshot.title voucherIssueSource').sort({ createdAt: 1 }).limit(batch).lean(),
    RewardRedemption.find({ ...active, expiresAt: { $gt: now, $lte: new Date(+now + 2 * day) }, voucherReminderAt: null })
      .select('user voucherOwner snapshot.title').sort({ expiresAt: 1 }).limit(batch).lean(),
  ]);
  await Promise.all([
    ...issued.map(row => deliver(row, 'issued', now)),
    ...expiring.map(row => deliver(row, 'expiring', now)),
  ]);
}

async function retryCashback() {
  const rows = await RewardRedemption.find({ status: 'used', 'snapshot.benefit.kind': 'cashback', cashbackAwardedAt: null })
    .sort({ usedAt: 1 }).limit(batch).lean();
  const { awardCashback } = require('./voucherOffer');
  await Promise.allSettled(rows.map(row => awardCashback(row)));
}

async function tick() {
  if (running) return;
  running = true;
  try {
    await issueBatch();
    await runDraw();
    await maintainWallet();
    await retryCashback();
  } catch (error) {
    console.error('[voucher automation]', error.message);
  } finally {
    running = false;
  }
}

function start() {
  void tick();
  return setInterval(tick, minute).unref();
}

module.exports = { issueBatch, runDraw, maintainWallet, start };
