// services/engagement/referralSignup.js
// The referral awards paid when a student signs up with a code (moved unchanged from routes/auth.routes.js,
// signup step 7c, so the e-mail verification step can call the same code; plan P1 follow-up).
const EngagementEvent = require('../../models/EngagementEvent');

// work that runs after the reply (badges, the squad mission): each task is registered the moment it is scheduled,
// so settle() can wait for exactly the ones started so far (tests; no fixed sleeps). Same timing as setImmediate.
const inflight = new Set();
function later(fn) {
  const p = new Promise((resolve) => setImmediate(resolve)).then(fn).catch(() => {});
  inflight.add(p);
  p.finally(() => inflight.delete(p));
  return p;
}
/** resolves when every background task started so far (and any it started) is done */
async function settle() {
  while (inflight.size) await Promise.all([...inflight]);
}

  // ═══════════════════════════════════════════════════════════
  // 7c. AWARD +50 (signup bonus) + +100 (immediate verification)
  //     BOTH on signup — total +150 to referrer
  //     AND +100 welcome to referee (new user)
  // ═══════════════════════════════════════════════════════════
// opts.verifiedOnly (referralVerifyGate): verifiedReferralCount counts only referees who confirmed their e-mail.
async function awardSignupReferral(referrer, user, opts = {}) {
  try {
    const points = require("./points");

    // ── +50 to REFERRER (invite bonus) ──
    const signupKey = `referral_signup_bonus:${user._id}`;
    try {
      await EngagementEvent.create({
        user: referrer._id,
        name: 'referral_signup_bonus',
        feature: null,
        dayKey: new Date().toISOString().split('T')[0],
        meta: { refereeId: String(user._id) },
        source: 'server',
        dedupeKey: signupKey,
      });
    } catch (e) {
      // ignore duplicate event
    }

    const signupAward = await points.award(
      String(referrer._id),
      50,
      'referral:signup_bonus',
      {
        actorRole: 'referral',
        refType: 'referral',
        refId: String(user._id),
        idemKey: signupKey,
      }
    );
    console.log('[signup] referrer +50:', signupAward);

    // ── +100 to REFERRER (verified referral, immediate) ──
    const verifiedKey = `referral:verified:referrer:${referrer._id}:${user._id}`;
    const verifiedAward = await points.award(
      String(referrer._id),
      100,
      'referral:verified',
      {
        actorRole: 'referral',
        refType: 'referral',
        refId: String(user._id),
        idemKey: verifiedKey,
      }
    );
    console.log('[signup] referrer +100:', verifiedAward);

    // ── +100 to REFEREE (welcome bonus for new user) ──
    const welcomeKey = `referral:welcome:${user._id}`;
    const welcomeAward = await points.award(
      String(user._id),
      100,
      'referral:welcome',
      {
        actorRole: 'referral',
        refType: 'referral',
        refId: String(referrer._id),
        idemKey: welcomeKey,
      }
    );
    console.log('[signup] referee +100:', welcomeAward);

    // P2-7 (ambassadorV2 on for the new student): celebrate with the real amount, once
    if (welcomeAward && !welcomeAward.duplicate) {
      try {
        if (require('../../config/featureFlags').isEnabled('ambassadorV2', { id: String(user._id), role: 'student' })) {
          const first = String(referrer.name || '').trim().split(/\s+/)[0] || 'a friend';
          await require('./popups').enqueue(String(user._id), {
            kind: 'referral_welcome', mood: 'hype',
            line: `you joined with ${first}'s code. +100 pts are yours.`,
            cta: { label: 'view crew', route: 'Points', params: {} },
            payload: { referrerId: String(referrer._id), amount: 100 },
            priority: 30,
          });
        }
      } catch (e) {
        console.error('[signup] referee popup failed:', e.message);
      }
    }

    // ── Update verifiedReferralCount on referrer's profile ──
    try {
      const EngagementProfile = require("../../models/EngagementProfile");
      const User2 = require("../../models/User");
      const referees = await User2.find(opts.verifiedOnly ? { referredBy: referrer._id, emailVerified: { $ne: false } } : { referredBy: referrer._id })
        .select('_id')
        .lean();
      const refereeIds = referees.map((r) => r._id);

      // For immediate-credit model, all referees count as verified
      const verifiedCount = refereeIds.length;

      await EngagementProfile.findOneAndUpdate(
        { user: referrer._id },
        { $set: { verifiedReferralCount: verifiedCount } },
        { upsert: true }
      );
    } catch (e) {
      console.error('[signup] verifiedReferralCount sync failed:', e.message);
    }

    // ── Popup for referrer ──
    try {
      const popups = require("./popups");
      await popups.enqueue(String(referrer._id), {
        kind: 'referral_credited',
        mood: 'hype',
        line: `${user.name || 'someone'} just joined with your code! +150 pts.`,
        cta: { label: 'view crew', route: 'Points', params: {} },
        payload: { refereeId: String(user._id), amount: 150 },
        priority: 30,
      });
    } catch (e) {
      console.error('[signup] popup enqueue failed:', e.message);
    }

    // ── Re-evaluate referrer level + badges ──
    try {
      const { evaluateLevelsNow, evaluateBadgesNow } = require("./engine");
      await evaluateLevelsNow(String(referrer._id));
      later(() => evaluateBadgesNow(String(referrer._id)));
    } catch (e) {
      console.error('[signup] eval failed:', e.message);
    }
  } catch (e) {
    console.error("[signup] referral awards FAILED:", e.message);
    console.error(e.stack);
  }
}

// ── fix/invite-links: at most REFERRAL_DAILY_CAP (default 20) referrals credited per referrer per Karachi day ──
// One credited referral = one 'referral:verified' ledger row for the referrer. Past the cap the referral is held
// (models/ReferralHold: no points for either side yet), the admins are told once per referrer per day, and an admin
// releases (pays in full) or dismisses it (routes/adminCrew.routes.js /referral-holds).
const dailyCap = () => { const n = Number(process.env.REFERRAL_DAILY_CAP); return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 20; };
const karachiDayStart = (now) => new Date(`${require('../../utils/karachiTime').dayKey(now)}T00:00:00+05:00`);
async function creditedToday(referrerId, now = new Date()) {
  const PointsLedger = require('../../models/PointsLedger');
  return PointsLedger.countDocuments({ user: referrerId, reason: 'referral:verified', createdAt: { $gte: karachiDayStart(now) } });
}
/** over today's cap: keep a hold (once per new student), tell the admins on the referrer's first hold of the day. */
async function holdIfOverCap(referrer, user, now = new Date()) {
  const count = await creditedToday(referrer._id, now);
  if (count < dailyCap()) return null;
  const ReferralHold = require('../../models/ReferralHold');
  const day = require('../../utils/karachiTime').dayKey(now);
  let hold = await ReferralHold.findOne({ referee: user._id }).lean();
  if (!hold) {
    try { hold = (await ReferralHold.create({ referrer: referrer._id, referee: user._id, day, creditedThatDay: count })).toObject(); }
    catch (e) { if (e?.code !== 11000) throw e; hold = await ReferralHold.findOne({ referee: user._id }).lean(); }
    console.warn(`[referral] daily cap: referral of ${user._id} held for referrer ${referrer._id} (${count} credited today, cap ${dailyCap()})`);
    const firstToday = (await ReferralHold.countDocuments({ referrer: referrer._id, day })) === 1;
    if (firstToday) await alertAdmins(referrer, count, day).catch((e) => console.error('[referral] admin alert failed:', e.message));
  }
  return hold;
}
async function alertAdmins(referrer, count, day) {
  const User = require('../../models/User');
  const Notification = require('../../models/Notification');
  const admins = await User.find({ role: 'admin' }).select('_id').lean();
  const who = String(referrer.name || 'a student').trim() || 'a student';
  for (const a of admins) {
    await Notification.create({ recipient: a._id, title: 'Referrals held for review', description: `${who} reached ${count} credited referrals today (the daily cap is ${dailyCap()}). Further referrals are held until an admin releases or dismisses them.`, type: 'Alert', icon: 'alert-circle', metadata: { kind: 'referral_cap', referrerId: String(referrer._id), day } });
  }
}

// referralVerifyGate on for this referrer?
const gateOn = (referrer) => require('../../config/featureFlags').isEnabled('referralVerifyGate', { id: String(referrer._id), role: referrer.role });
const KEYS = (referrerId, userId) => [`referral_signup_bonus:${userId}`, `referral:verified:referrer:${referrerId}:${userId}`, `referral:welcome:${userId}`];

/**
 * Signup (routes/auth.routes.js step 7c). Gate off, or a new account that needs no e-mail code: pays now, as before.
 * Gate on and the student still has to confirm their e-mail: pays nothing now (verify-otp pays).
 */
async function onSignup(referrer, user) {
  // P2-7: an account that is verified at signup counts toward the referrer's squad this week (flag squadMission)
  if (user.emailVerified === true) later(() => require('../crew/squad').evaluate(referrer._id));
  if (gateOn(referrer) && user.emailVerified === false) {
    console.log(`[referral] gate: rewards for ${user._id} wait for the e-mail code`);
    return { paid: false, reason: 'waiting_for_email' };
  }
  if (await holdIfOverCap(referrer, user)) return { paid: false, reason: 'held_daily_cap' };
  await awardSignupReferral(referrer, user);
  return { paid: true };
}

/**
 * The e-mail code was confirmed (verify-otp). Gate on: pays the rewards the signup held back, once. Gate off, no
 * referrer, or already paid (all three ledger rows exist): nothing.
 */
async function onEmailVerified(user) {
  try {
    if (!user?.referredBy) return { paid: false, reason: 'no_referrer' };
    // P2-7: a friend who verified counts toward the referrer's squad this week (flag squadMission; off = nothing)
    later(() => require('../crew/squad').evaluate(user.referredBy));
    const User = require('../../models/User');
    const referrer = await User.findById(user.referredBy).select('_id role name').lean();
    if (!referrer) return { paid: false, reason: 'no_referrer' };
    if (!gateOn(referrer)) return { paid: false, reason: 'gate_off' };
    const keys = KEYS(referrer._id, user._id);
    const PointsLedger = require('../../models/PointsLedger');
    const have = await PointsLedger.countDocuments({ $or: [{ idemKey: { $in: keys } }, { dedupeKey: { $in: keys } }] });
    if (have >= keys.length) return { paid: false, reason: 'already_paid' };
    if (await holdIfOverCap(referrer, user)) return { paid: false, reason: 'held_daily_cap' };
    await awardSignupReferral(referrer, user, { verifiedOnly: true });
    return { paid: true };
  } catch (e) {
    console.error('[referral] gate: paying after verification failed:', e.message);
    return { paid: false, reason: 'error' };
  }
}

/** admin: pay a held referral in full (the cap doesn't apply to an admin's decision). Returns the updated hold or null. */
async function releaseHold(holdId, adminId) {
  const ReferralHold = require('../../models/ReferralHold');
  const User = require('../../models/User');
  const hold = await ReferralHold.findOneAndUpdate({ _id: holdId, status: 'held' }, { $set: { status: 'released', decidedBy: adminId, decidedAt: new Date() } }, { returnDocument: 'after' }).lean();
  if (!hold) return null;
  const [referrer, user] = await Promise.all([User.findById(hold.referrer).select('_id role name').lean(), User.findById(hold.referee).lean()]);
  if (referrer && user) await awardSignupReferral(referrer, user, { verifiedOnly: true });
  return hold;
}
/** admin: never pay a held referral */
async function dismissHold(holdId, adminId, note = '') {
  const ReferralHold = require('../../models/ReferralHold');
  return ReferralHold.findOneAndUpdate({ _id: holdId, status: 'held' }, { $set: { status: 'dismissed', decidedBy: adminId, decidedAt: new Date(), note: String(note || '').slice(0, 300) } }, { returnDocument: 'after' }).lean();
}

module.exports = { awardSignupReferral, onSignup, onEmailVerified, settle, releaseHold, dismissHold, creditedToday, dailyCap };
