const { createHash } = require('node:crypto');
const { Types } = require('mongoose');
const Reward = require('../../models/Reward');
const User = require('../../models/User');
const Notification = require('../../models/Notification');
const { jobEnabled } = require('../../config/featureFlags');

const { audienceOf, audienceQuery } = require('./rewardRules');

const BATCH_SIZE = 24;
const LEASE_MS = 120_000;
let running = false;

// fix/brand-voucher-visibility: a voucher campaign's "a new voucher for you" (same inbox note + push + app popup)
function campaignNotificationId(campaignId, studentId) {
  const hex = createHash('sha256').update(`campaign-available:${campaignId}:${studentId}`).digest('hex').slice(0, 24);
  return new Types.ObjectId(hex);
}

function notificationId(rewardId, studentId) {
  const hex = createHash('sha256').update(`reward-available:${rewardId}:${studentId}`).digest('hex').slice(0, 24);
  return new Types.ObjectId(hex);
}

async function deliver(reward, student, id) {
  const rewardId = String(reward._id);
  const benefit = reward.benefit;
  const details = benefit?.kind === 'percent' ? `${benefit.value}% off${benefit.maxDiscountAmount != null ? `, up to PKR ${benefit.maxDiscountAmount.toLocaleString('en-PK')} off` : ''}${benefit.minBillAmount != null ? ` on bills of PKR ${benefit.minBillAmount} or more` : ''}${benefit.maxBillAmount != null ? ` on the first PKR ${benefit.maxBillAmount}` : ''}`
    : benefit?.kind === 'amount' ? `PKR ${benefit.value} off`
      : benefit?.kind === 'item' ? `Free item: ${benefit.item}` : '';
  const cost = reward.claimMode === 'free' ? 'Free to claim' : `${reward.costPoints} Crew Points`;
  try {
    // Notification.create saves to the inbox and uses the existing automatic push to this recipient.
    await Notification.create({
      _id: id,
      recipient: student._id,
      title: reward.claimMode === 'free' ? 'New free reward' : 'New points reward',
      description: [reward.title.slice(0, 120), details, cost].filter(Boolean).join(' / '),
      type: 'Promotion',
      icon: 'gift',
      mood: 'excited',
      metadata: {
        event: 'reward_available', pushType: 'reward_available', route: 'Rewards', params: { rewardId }, claimMode: reward.claimMode,
        ...(reward.image ? { rewardImage: reward.image.slice(0, 512) } : {}),
        recipientId: String(student._id),
      },
    });
  } catch (err) {
    if (err.code !== 11000) throw err; // A retried batch already saved this student's notification.
  }
}

async function processBatch() {
  const now = new Date();
  const leaseUntil = new Date(now.getTime() + LEASE_MS);
  // a reward first (as before), then a voucher campaign (fix/brand-voucher-visibility)
  if (await processRewardBatch(now, leaseUntil)) return true;
  return processCampaignBatch(now, leaseUntil);
}

const STUDENT_FIELDS = '_id city university gender status email emailVerified isAlumni createdAt';
/**
 * fix/brand-voucher-visibility: one batch of a voucher campaign's announcement. Students are read in _id order (24 at a
 * time, resumable); each gets the note only if the campaign would show, claimable, in their rewards list now
 * (voucherCampaigns.claimableFor). A paused campaign waits (draft) and continues when it's live again; an ended one stops.
 */
async function processCampaignBatch(now, leaseUntil) {
  const VoucherCampaign = require('../../models/VoucherCampaign');
  const campaigns = require('./voucherCampaigns');
  const campaign = await VoucherCampaign.findOneAndUpdate(
    { 'announcement.status': 'queued', startsAt: { $not: { $gt: now } }, $or: [{ 'announcement.leaseUntil': null }, { 'announcement.leaseUntil': { $lt: now } }] },
    { $set: { 'announcement.leaseUntil': leaseUntil } },
    { sort: { createdAt: 1 }, returnDocument: 'after' }
  ).lean();
  if (!campaign) return false;
  const lease = { _id: campaign._id, 'announcement.leaseUntil': leaseUntil };
  if (campaign.endsAt && new Date(campaign.endsAt) <= now) {
    await VoucherCampaign.updateOne(lease, { $set: { 'announcement.status': 'cancelled', 'announcement.leaseUntil': null } });
    return true;
  }
  if (!campaigns.open(campaign, now)) { // paused or waiting for approval: continue when it's live again
    await VoucherCampaign.updateOne(lease, { $set: { 'announcement.status': 'draft', 'announcement.leaseUntil': null } });
    return true;
  }
  const after = campaign.announcement?.afterStudent;
  const query = { role: 'student', accountStatus: { $nin: ['suspended', 'banned', 'deactivated'] }, ...(after ? { _id: { $gt: after } } : {}) };
  const unis = (campaign.audience?.universities || []).map(String);
  if (unis.length) query.university = { $in: unis };
  const genders = campaign.audience?.genders || [];
  if (genders.length) query.gender = { $in: genders };
  const students = await User.find(query).select(STUDENT_FIELDS).sort({ _id: 1 }).limit(BATCH_SIZE).lean();
  const ids = [...new Set([...(campaign.groups || []), ...(campaign.excludedGroups || [])].map(String))];
  const groups = ids.length ? await require('../../models/VoucherGroup').find({ _id: { $in: ids } }).lean() : null;
  const targets = [];
  for (const student of students) if (await campaigns.claimableFor(campaign, student, groups)) targets.push({ student, id: campaignNotificationId(campaign._id, student._id) });
  const saved = targets.length ? await Notification.find({ _id: { $in: targets.map(t => t.id) } }).select('_id').lean() : [];
  const savedIds = new Set(saved.map(note => String(note._id)));
  const results = await Promise.allSettled(targets.filter(t => !savedIds.has(String(t.id))).map(({ student, id }) => deliverCampaign(campaign, student, id)));
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason; // the lease runs out and the batch is retried with the same notification ids
  await VoucherCampaign.updateOne(lease, { $set: {
    'announcement.status': students.length < BATCH_SIZE ? 'sent' : 'queued',
    'announcement.afterStudent': students.at(-1)?._id || after || null,
    'announcement.leaseUntil': null,
  } });
  return true;
}

async function deliverCampaign(campaign, student, id) {
  const campaignId = String(campaign._id);
  const how = campaign.distribution === 'draw' ? 'Enter the draw in the app' : campaign.distribution === 'spin' ? 'Spin for it in the app' : 'Free to claim';
  try {
    await Notification.create({
      _id: id,
      recipient: student._id,
      title: 'New voucher for you',
      description: [String(campaign.title || 'A new voucher').slice(0, 120), String(campaign.description || '').slice(0, 160), how].filter(Boolean).join(' / '),
      type: 'Promotion',
      icon: 'gift',
      mood: 'excited',
      metadata: { event: 'reward_available', pushType: 'reward_available', route: 'Rewards', params: { rewardId: campaignId }, claimMode: 'free', voucherCampaign: true, recipientId: String(student._id) },
    });
  } catch (err) {
    if (err.code !== 11000) throw err; // a retried batch already saved this student's note
  }
}

async function processRewardBatch(now, leaseUntil) {
  const reward = await Reward.findOneAndUpdate(
    { 'announcement.status': 'queued', 'voucher.poolOnly': { $ne: true }, 'voucher.claimStartsAt': { $not: { $gt: now } }, $or: [
      { 'announcement.leaseUntil': null },
      { 'announcement.leaseUntil': { $lt: now } },
    ] },
    { $set: { 'announcement.leaseUntil': leaseUntil } },
    { sort: { createdAt: 1 }, returnDocument: 'after' }
  ).lean();
  if (!reward) return false;

  const job = reward.announcement;
  const lease = { _id: reward._id, 'announcement.leaseUntil': leaseUntil };
  if (!reward.active || (reward.voucher?.claimEndsAt && new Date(reward.voucher.claimEndsAt) <= now) ||
      (reward.voucher?.hardEndsAt && new Date(reward.voucher.hardEndsAt) <= now) || JSON.stringify(audienceOf(reward)) !== JSON.stringify(audienceOf(job))) {
    await Reward.updateOne(lease, { $set: { 'announcement.status': 'cancelled', 'announcement.leaseUntil': null } });
    return true;
  }

  const query = audienceQuery(job, job.afterStudent);
  const allocations = reward.voucher?.universityStock || [];
  if (reward.voucher?.version === 2 && (allocations.length || query.university)) query.status = 'Verified';
  // fix/brand-voucher-visibility: a voucher split by gender is only for those genders (the rewards list already says so)
  const genders = (reward.voucher?.genderStock || []).filter(row => Number(row.stock) > 0).map(row => row.gender);
  if (reward.voucher?.genderStock?.length) query.gender = { $in: genders };
  if (allocations.length) {
    const universities = new Set(allocations.map(row => String(row.university)));
    query.university = { $in: (query.university?.$in ?? [...universities]).filter(id => universities.has(String(id))) };
  }
  const students = await User.find(query).select('_id').sort({ _id: 1 }).limit(BATCH_SIZE).lean();
  const targets = students.map(student => ({ student, id: notificationId(reward._id, student._id) }));
  const saved = targets.length
    ? await Notification.find({ _id: { $in: targets.map(target => target.id) } }).select('_id').lean()
    : [];
  const savedIds = new Set(saved.map(note => String(note._id)));
  const results = await Promise.allSettled(targets
    .filter(target => !savedIds.has(String(target.id)))
    .map(({ student, id }) => deliver(reward, student, id)));
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason; // Lease expiry permits a retry with the same notification IDs.

  await Reward.updateOne(lease, { $set: {
    'announcement.status': students.length < BATCH_SIZE ? 'sent' : 'queued',
    'announcement.afterStudent': students.at(-1)?._id || job.afterStudent,
    'announcement.leaseUntil': null,
  } });
  return true;
}

async function drain() {
  if (running) return;
  running = true;
  try {
    while (await processBatch()) { /* Each iteration claims one bounded batch. */ }
  } catch (err) {
    console.error('[reward announcements]', err.message);
  } finally {
    running = false;
  }
}

function kick() {
  if (jobEnabled('rewardAnnouncements')) setImmediate(drain);
}

function start() {
  kick();
  return setInterval(kick, 30_000).unref();
}

module.exports = { kick, start, processBatch };
