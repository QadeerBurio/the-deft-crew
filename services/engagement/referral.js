// services/engagement/referral.js
const User = require('../../models/User');
const EngagementEvent = require('../../models/EngagementEvent');
const EngagementProfile = require('../../models/EngagementProfile');
const points = require('./points');
const popups = require('./popups');
const { dayKey } = require('../../utils/karachiTime');

// ═══════════════════════════════════════════════════════════════
// STAGE 1 — Instant +50 on signup (referrer only)
// ═══════════════════════════════════════════════════════════════
async function creditReferralOnSignup(refereeUserId) {
  if (!refereeUserId) return { credited: false, reason: 'no_id' };

  const referee = await User.findById(refereeUserId)
    .select('referredBy name')
    .lean();

  if (!referee || !referee.referredBy) {
    return { credited: false, reason: 'no_referrer' };
  }

  const referrerId = String(referee.referredBy);
  const refereeIdStr = String(refereeUserId);
  const dedupeKey = `referral_signup_bonus:${refereeIdStr}`;

  // Best-effort event log
  try {
    await EngagementEvent.create({
      user: referrerId,
      name: 'referral_signup_bonus',
      feature: null,
      dayKey: dayKey(),
      meta: { refereeId: refereeIdStr },
      source: 'server',
      dedupeKey,
    });
  } catch (err) {
    if (err.code !== 11000) {
      console.error('[referral] signup event error:', err.message);
    }
  }

  // ALWAYS attempt award (idempotent)
  let awarded = false;
  try {
    const r = await points.award(referrerId, 50, 'referral:signup_bonus', {
      actorRole: 'referral',
      refType: 'referral',
      refId: refereeIdStr,
      idemKey: dedupeKey,
    });
    awarded = !r?.duplicate;
    console.log('[referral] signup +50 result:', JSON.stringify(r));
  } catch (e) {
    console.error('[referral] signup +50 FAILED:', e.message);
    return { credited: false, reason: 'award_failed' };
  }

  if (awarded) {
    try {
      await popups.enqueue(referrerId, {
        kind: 'referral_signup',
        mood: 'excited',
        line: `${referee.name || 'someone'} just joined with your code! +50 pts.`,
        cta: { label: 'view crew', route: 'Points', params: {} }, // the app's crew screen (was 'RewardsScreen': no such screen)
        payload: { refereeId: refereeIdStr, amount: 50 },
        priority: 25,
      });
    } catch (e) {
      console.error('[referral] signup popup failed:', e.message);
    }
  }

  return { credited: awarded, referrerId, refereeId: refereeIdStr, points: 50 };
}

// ═══════════════════════════════════════════════════════════════
// STAGE 2 — +100 to BOTH on referee's FIRST sort (verified)
// ═══════════════════════════════════════════════════════════════
async function creditReferral(refereeUserId) {
  if (!refereeUserId) return { credited: false, reason: 'no_id' };

  console.log(`[referral] creditReferral called for referee=${refereeUserId}`);

  const referee = await User.findById(refereeUserId)
    .select('referredBy name email')
    .lean();

  if (!referee) {
    console.log('[referral] referee not found:', refereeUserId);
    return { credited: false, reason: 'referee_not_found' };
  }

  if (!referee.referredBy) {
    console.log(
      `[referral] referee has NO referrer: ${referee.name} (${referee.email})`
    );
    return { credited: false, reason: 'no_referrer' };
  }

  const referrerId = String(referee.referredBy);
  const refereeIdStr = String(refereeUserId);

  console.log(
    `[referral] referrer=${referrerId} referee=${refereeIdStr} (${referee.name})`
  );

  const eventKey = `referral_credited:${refereeIdStr}`;
  const referrerIdemKey = `referral:verified:referrer:${referrerId}:${refereeIdStr}`;
  const refereeIdemKey = `referral:welcome:${refereeIdStr}`;

  // Best-effort event log — DON'T bail on duplicate
  try {
    await EngagementEvent.create({
      user: referrerId,
      name: 'referral_credited',
      feature: null,
      dayKey: dayKey(),
      meta: { refereeId: refereeIdStr },
      source: 'server',
      dedupeKey: eventKey,
    });
  } catch (err) {
    if (err.code !== 11000) {
      console.error('[referral] event error:', err.message);
    }
    // Continue to award regardless
  }

  // ── Award REFERRER +100 ──
  let referrerAwarded = false;
  let referrerBalance = 0;
  try {
    const r = await points.award(referrerId, 100, 'referral:verified', {
      actorRole: 'referral',
      refType: 'referral',
      refId: refereeIdStr,
      idemKey: referrerIdemKey,
    });
    referrerAwarded = !r?.duplicate;
    referrerBalance = r?.balance ?? 0;
    console.log(
      `[referral] referrer +100 → awarded=${referrerAwarded} duplicate=${!!r?.duplicate} balance=${referrerBalance}`
    );
  } catch (e) {
    console.error('[referral] ❌ referrer +100 FAILED:', e.message);
    console.error(e.stack);
  }

  // ── Award REFEREE +100 (welcome) ──
  let refereeAwarded = false;
  try {
    const r = await points.award(refereeIdStr, 100, 'referral:welcome', {
      actorRole: 'referral',
      refType: 'referral',
      refId: referrerId,
      idemKey: refereeIdemKey,
    });
    refereeAwarded = !r?.duplicate;
    console.log(
      `[referral] referee +100 → awarded=${refereeAwarded} duplicate=${!!r?.duplicate}`
    );
  } catch (e) {
    console.error('[referral] ❌ referee +100 FAILED:', e.message);
  }

  // ── Recompute verifiedReferralCount ──
  const verifiedCount = await computeVerifiedCount(referrerId);

  await EngagementProfile.findOneAndUpdate(
    { user: referrerId },
    { $set: { verifiedReferralCount: verifiedCount } },
    { upsert: true, returnDocument: 'after' }
  );

  // ── Re-evaluate referrer level + badges ──
  try {
    const { evaluateLevelsNow, evaluateBadgesNow } = require('./engine');
    await evaluateLevelsNow(referrerId);
    setImmediate(() => evaluateBadgesNow(referrerId).catch(() => {}));
  } catch (e) {
    console.error('[referral] eval failed:', e.message);
  }

  // ── Popup for referrer (only if newly awarded) ──
  if (referrerAwarded) {
    try {
      await popups.enqueue(referrerId, {
        kind: 'referral_credited',
        mood: 'hype',
        line: `${referee.name || 'someone'} just sorted their first card — +100 crew points.`,
        cta: { label: 'view crew', route: 'Points', params: {} },
        payload: { refereeId: refereeIdStr, amount: 100 },
        priority: 30,
      });
    } catch (e) {
      console.error('[referral] popup failed:', e.message);
    }

    setImmediate(async () => {
      try {
        const pushGateway = require('./pushGateway');
        await pushGateway.sendFromCopy(
          referrerId,
          'referral_joined',
          'social',
          { friend_name: referee?.name || 'a friend' },
          { route: 'Points', params: {} }
        );
      } catch (e) {
        console.error('[referral] push failed:', e.message);
      }
    });
  }

  return {
    credited: referrerAwarded || refereeAwarded,
    referrerId,
    refereeId: refereeIdStr,
    referrerAwarded,
    refereeAwarded,
    verifiedCount,
  };
}

// ═══════════════════════════════════════════════════════════════
// fix/referral-count: who a student referred, one definition for every count (the crew screen, levels, badges, the
// leaderboard, the ambassador hub):
//   joined    every student whose referredBy is this user. Signup writes the referrer's ObjectId; an id stored as a
//             string (an old import or script) counts too, so the query skips Mongoose's casting (the raw collection).
//   verified  joined and past the e-mail gate: emailVerified not false (accounts from before e-mail verification have
//             no field and count), and not held or dismissed by the daily cap (models/ReferralHold)
//   pending   joined, still waiting for the e-mail code (emailVerified false)
//   held      held by the daily cap, waiting for an admin (not credited); dismissed: an admin said no
// (Until 3 Dec 2026 "verified" meant "did a first mission" here, while the signup rewards counted e-mail-verified
// friends: each one overwrote the other's verifiedReferralCount.)
// ═══════════════════════════════════════════════════════════════
const mongoose = require('mongoose');

/** the referredBy filter for a referrer: the ObjectId and the same id as a string (raw collection queries) */
function refereeFilter(referrerId, since = null) {
  const s = String(referrerId);
  const ids = mongoose.Types.ObjectId.isValid(s) ? [new mongoose.Types.ObjectId(s), s] : [s];
  return { referredBy: { $in: ids }, ...(since ? { createdAt: { $gte: since } } : {}) };
}

/** every student this user referred (raw documents: _id, name, email, profileImage, createdAt, emailVerified) */
async function refereesOf(referrerId, since = null) {
  return User.collection
    .find(refereeFilter(referrerId, since), { projection: { _id: 1, name: 1, email: 1, profileImage: 1, createdAt: 1, emailVerified: 1, role: 1 } })
    .toArray();
}

async function countJoined(referrerId, since = null) {
  return User.collection.countDocuments(refereeFilter(referrerId, since));
}

/** { joined, verified, pending, held, dismissed, referees: [{ ...doc, status }] } */
async function referralBreakdown(referrerId, since = null) {
  const referees = await refereesOf(referrerId, since);
  const holds = referees.length
    ? await require('../../models/ReferralHold').find({ referee: { $in: referees.map((r) => r._id) } }).select('referee status').lean()
    : [];
  const holdOf = new Map(holds.map((x) => [String(x.referee), x.status]));
  const out = { joined: referees.length, verified: 0, pending: 0, held: 0, dismissed: 0, referees: [] };
  for (const r of referees) {
    const hold = holdOf.get(String(r._id));
    const status = hold === 'held' ? 'held' : hold === 'dismissed' ? 'dismissed' : r.emailVerified === false ? 'pending_email' : 'verified';
    out[status === 'pending_email' ? 'pending' : status] += 1;
    out.referees.push({ ...r, status });
  }
  return out;
}

/** verified referrals (the e-mail gate passed, not held): what levels, badges and the leaderboard count */
async function computeVerifiedCount(referrerId) {
  return (await referralBreakdown(referrerId)).verified;
}

module.exports = {
  creditReferral,
  creditReferralOnSignup,
  computeVerifiedCount,
  countJoined,
  referralBreakdown,
  refereeFilter,
};