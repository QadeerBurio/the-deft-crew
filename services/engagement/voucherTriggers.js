const EngagementProfile = require('../../models/EngagementProfile');
const UserBadge = require('../../models/UserBadge');
const DomainEvent = require('../../models/DomainEvent');

const kinds = ['live', 'signup', 'verified', 'profile_complete', 'first_redemption', 'inactive', 'level', 'badge', 'streak', 'referral', 'event_ticket', 'birthday'];
const day = 86400000;
const { localTime } = require('./brandVoucher');

function validBirthday(value) {
  if (typeof value !== 'string' || !/^\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`2000-${value}T00:00:00Z`);
  return Number.isFinite(+date) && date.toISOString().slice(5, 10) === value;
}

function birthdaysOn(now) {
  const date = localTime(now).date;
  const monthDay = date.slice(5);
  return monthDay === '02-28' && new Date(Date.UTC(Number(date.slice(0, 4)), 1, 29)).getUTCMonth() !== 1
    ? [monthDay, '02-29'] : [monthDay];
}

function birthdayMatches(value, now) {
  return birthdaysOn(now).includes(value);
}

function validateTrigger(raw) {
  if (!raw || !kinds.includes(raw.kind)) throw new TypeError('Choose an automatic issuance trigger.');
  const { kind, value } = raw;
  if (['inactive', 'streak', 'referral'].includes(kind) && (!Number.isSafeInteger(value) || value < 1 || value > 365)) {
    throw new TypeError('Enter a whole trigger threshold from 1 to 365.');
  }
  if (['level', 'badge'].includes(kind) && (typeof value !== 'string' || !/^[a-z0-9_-]{1,80}$/i.test(value))) {
    throw new TypeError('Enter the exact Crew level or badge ID.');
  }
  if (kind === 'event_ticket' && !require('mongoose').isObjectIdOrHexString(value)) {
    throw new TypeError('Enter the ID of the paid event.');
  }
  return { kind, number: typeof value === 'number' ? value : undefined, text: typeof value === 'string' ? value.toLowerCase() : undefined };
}

async function triggered(campaign, student, now = new Date()) {
  const { kind, number, text } = campaign.trigger || {};
  const start = campaign.startsAt || campaign.createdAt || new Date(0);
  const afterStart = value => value != null && +new Date(value) >= +new Date(start) && +new Date(value) <= +now;
  if (kind === 'live') return true;
  if (kind === 'signup') return student.emailVerified === true && afterStart(student.createdAt);
  if (kind === 'verified') return student.status === 'Verified' && afterStart(student.verifiedAt);
  if (kind === 'birthday') {
    const profile = await EngagementProfile.findOne({ user: student._id }).select('+voucherBirthday').lean();
    return birthdayMatches(profile?.voucherBirthday, now);
  }
  if (kind === 'event_ticket') {
    const { Event, Registration } = require('../../models/Event');
    if (!await Event.exists({ _id: text, status: 'approved' })) return false;
    return !!await Registration.exists({
      userId: student._id, eventId: text, 'payment.status': 'verified',
      'payment.reviewedAt': { $gte: start, $lte: now },
      'refund.status': { $nin: ['refund_pending', 'refunded'] },
      tickets: { $elemMatch: { status: { $in: ['valid', 'used'] } } },
    });
  }
  if (kind === 'badge') {
    const badge = await UserBadge.findOne({ user: student._id, badgeId: text }).select('earnedAt').lean();
    return afterStart(badge?.earnedAt);
  }
  if (kind === 'first_redemption') {
    const event = await DomainEvent.findOne({ type: 'offer.redeemed', 'data.student': String(student._id) }).sort({ at: 1 }).select('at').lean();
    return afterStart(event?.at);
  }
  const profile = await EngagementProfile.findOne({ user: student._id })
    .select('fullySortedAt stats.lastActiveAt level streak.count verifiedReferralCount').lean();
  if (kind === 'profile_complete') return afterStart(profile?.fullySortedAt);
  if (kind === 'inactive') {
    const last = profile?.stats?.lastActiveAt || student.createdAt;
    return !!last && +new Date(last) <= +now - number * day;
  }
  if (kind === 'level') return profile?.level?.id === text && afterStart(profile.level.reachedAt);
  if (kind === 'streak') return (profile?.streak?.count ?? 0) >= number;
  if (kind === 'referral') return student.emailVerified === true && (profile?.verifiedReferralCount ?? 0) >= number;
  return false;
}

module.exports = { birthdaysOn, validBirthday, birthdayMatches, validateTrigger, triggered };
