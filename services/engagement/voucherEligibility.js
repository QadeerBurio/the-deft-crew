const EngagementProfile = require('../../models/EngagementProfile');
const EngagementEvent = require('../../models/EngagementEvent');
const UserBadge = require('../../models/UserBadge');
const { validateAudience } = require('./rewardRules');

const day = 86400000;
const windowMetrics = new Set(['app_opens', 'active_days', 'last_active', 'inactive']);
const countMetrics = new Set(['app_opens', 'active_days', 'streak', 'referrals', 'badge_count']);
const textMetrics = new Set(['badge', 'level']);
const dateMetrics = new Set(['signup_before', 'signup_after']);

async function validateEligibility(raw) {
  if (raw == null) return undefined;
  if (!raw || typeof raw !== 'object' || !['all', 'any'].includes(raw.match) || !Array.isArray(raw.rules) || raw.rules.length > 20) {
    throw new TypeError('Choose a valid eligibility rule set.');
  }
  const rules = raw.rules.map(rule => {
    const metric = rule?.metric;
    if (!(windowMetrics.has(metric) || countMetrics.has(metric) || textMetrics.has(metric) || dateMetrics.has(metric) ||
      ['verified', 'alumni', 'current_student'].includes(metric))) throw new TypeError('Choose a supported eligibility rule.');
    const validNumber = (value, max) => Number.isSafeInteger(value) && value >= 1 && value <= max;
    if (windowMetrics.has(metric) && !validNumber(rule.days, 365)) throw new TypeError('Set a window of 1 to 365 days.');
    if (countMetrics.has(metric) && !validNumber(rule.minimum, 100000)) throw new TypeError('Set a positive minimum for count rules.');
    if (textMetrics.has(metric) && (typeof rule.value !== 'string' || !/^[a-z0-9_-]{1,80}$/i.test(rule.value))) {
      throw new TypeError('Enter the exact badge or Crew level identifier.');
    }
    const date = dateMetrics.has(metric) && typeof rule.value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(rule.value)
      ? new Date(rule.value + 'T00:00:00+05:00') : undefined;
    if (dateMetrics.has(metric) && !Number.isFinite(+date)) throw new TypeError('Choose a signup date.');
    return { metric, ...(windowMetrics.has(metric) ? { days: rule.days } : {}),
      ...(countMetrics.has(metric) ? { minimum: rule.minimum } : {}),
      ...(textMetrics.has(metric) ? { value: rule.value.toLowerCase() } : {}),
      ...(date ? { date } : {}),
    };
  });
  const excluded = await validateAudience({ students: raw.excludedStudents ?? [] });
  return { match: raw.match, rules, excludedStudents: excluded.students };
}

function evaluator(student, now = new Date()) {
  const cache = new Map();
  const once = (key, run) => {
    if (!cache.has(key)) cache.set(key, Promise.resolve().then(run));
    return cache.get(key);
  };
  const profile = () => once('profile', () => EngagementProfile.findOne({ user: student._id })
    .select('stats.lastActiveAt streak.count level.id verifiedReferralCount').lean());
  const badges = () => once('badges', () => UserBadge.find({ user: student._id }).select('badgeId').lean());

  async function check(rule) {
    const { metric, days, minimum, value, date } = rule;
    const cutoff = new Date(+now - days * day);
    let observed;
    let matched;
    if (metric === 'app_opens' || metric === 'active_days') {
      const filter = { user: student._id, name: 'app_open', createdAt: { $gte: cutoff, $lte: now } };
      observed = await once(`${metric}:${days}`, async () => metric === 'app_opens'
        ? EngagementEvent.countDocuments(filter)
        : (await EngagementEvent.distinct('dayKey', filter)).filter(Boolean).length);
      matched = observed >= minimum;
    } else if (metric === 'badge' || metric === 'badge_count') {
      const list = await badges();
      observed = metric === 'badge' ? list.some(item => item.badgeId === value) : list.length;
      matched = metric === 'badge' ? observed : observed >= minimum;
    } else if (metric === 'signup_before' || metric === 'signup_after') {
      observed = student.createdAt || null;
      matched = !!observed && (metric === 'signup_before' ? +new Date(observed) < +new Date(date) : +new Date(observed) >= +new Date(date));
    } else if (['verified', 'alumni', 'current_student'].includes(metric)) {
      observed = metric === 'verified' ? student.status === 'Verified' : metric === 'alumni' ? student.isAlumni === true : student.isAlumni !== true;
      matched = observed;
    } else {
      const state = await profile();
      if (metric === 'level') {
        observed = state?.level?.id || 'member';
        matched = observed === value;
      } else if (metric === 'streak' || metric === 'referrals') {
        observed = (metric === 'streak' ? state?.streak?.count : state?.verifiedReferralCount) ?? 0;
        matched = observed >= minimum;
      } else {
        observed = state?.stats?.lastActiveAt || null;
        // Missing activity is treated as inactive only after the account is old enough.
        const last = observed || student.createdAt;
        matched = metric === 'last_active' ? !!observed && +new Date(observed) >= +cutoff
          : !!last && +new Date(last) < +cutoff;
      }
    }
    return { metric, matched, observed };
  }

  return async config => {
    if (!config) return { eligible: true };
    if (config.excludedStudents?.some(id => String(id) === String(student._id))) return { eligible: false };
    const observations = await Promise.all((config.rules || []).map(check));
    return { eligible: !observations.length || (config.match === 'any' ? observations.some(row => row.matched)
      : observations.every(row => row.matched)), observations };
  };
}

module.exports = { validateEligibility, evaluator };
