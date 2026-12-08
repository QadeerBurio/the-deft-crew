const { createHash } = require('node:crypto');
const { Types } = require('mongoose');
const Reward = require('../../models/Reward');
const User = require('../../models/User');
const Notification = require('../../models/Notification');
const { jobEnabled } = require('../../config/featureFlags');

const BATCH_SIZE = 24;
const LEASE_MS = 120_000;
let running = false;

function notificationId(rewardId, studentId) {
  const hex = createHash('sha256').update(`reward-available:${rewardId}:${studentId}`).digest('hex').slice(0, 24);
  return new Types.ObjectId(hex);
}

async function deliver(reward, student, id) {
  const rewardId = String(reward._id);
  try {
    // Notification.create saves to the inbox and uses the existing automatic push to this recipient.
    await Notification.create({
      _id: id,
      recipient: student._id,
      title: 'New points reward',
      description: `${reward.title.slice(0, 120)} is available for ${reward.costPoints} Crew Points.`,
      type: 'Promotion',
      icon: 'gift',
      mood: 'excited',
      metadata: {
        event: 'reward_available', pushType: 'reward_available', route: 'Rewards', params: { rewardId },
        ...(reward.image ? { rewardImage: reward.image.slice(0, 512) } : {}),
        ...(reward.recipientStudent ? { recipientId: String(student._id) } : {}),
      },
    });
  } catch (err) {
    if (err.code !== 11000) throw err; // A retried batch already saved this student's notification.
  }
}

async function processBatch() {
  const now = new Date();
  const leaseUntil = new Date(now.getTime() + LEASE_MS);
  const reward = await Reward.findOneAndUpdate(
    { 'announcement.status': 'queued', $or: [
      { 'announcement.leaseUntil': null },
      { 'announcement.leaseUntil': { $lt: now } },
    ] },
    { $set: { 'announcement.leaseUntil': leaseUntil } },
    { sort: { createdAt: 1 }, returnDocument: 'after' }
  ).lean();
  if (!reward) return false;

  const job = reward.announcement;
  const lease = { _id: reward._id, 'announcement.leaseUntil': leaseUntil };
  if (!reward.active || String(reward.recipientStudent ?? '') !== String(job.recipientStudent ?? '')) {
    await Reward.updateOne(lease, { $set: { 'announcement.status': 'cancelled', 'announcement.leaseUntil': null } });
    return true;
  }

  const filters = { role: 'student' };
  if (job.recipientStudent) filters._id = job.recipientStudent;
  else if (job.afterStudent) filters._id = { $gt: job.afterStudent };
  const students = await User.find(filters).select('_id').sort({ _id: 1 }).limit(BATCH_SIZE).lean();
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
