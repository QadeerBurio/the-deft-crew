// routes/adminEngagement.routes.js
const express = require('express');
const { randomUUID } = require('node:crypto');
const { recordSafe } = require('../services/domainEvents');
const { isObjectIdOrHexString } = require('mongoose');
const router = express.Router();
const auth = require('../middleware/auth.middleware');
const DailyDrop = require('../models/DailyDrop');
const DropReaction = require('../models/DropReaction');
const Reward = require('../models/Reward');
const RewardRedemption = require('../models/RewardRedemption');
const EngagementProfile = require('../models/EngagementProfile');
const EngagementEvent = require('../models/EngagementEvent');
const UserBadge = require('../models/UserBadge');
const PointsLedger = require('../models/PointsLedger');
const PushLog = require('../models/PushLog');
const User = require('../models/User');

const VoucherGroup = require('../models/VoucherGroup');
const { validateGroup, memberCount, groupUsage } = require('../services/engagement/voucherGroups');
const VoucherCampaign = require('../models/VoucherCampaign');
const { campaignReport } = require('../services/engagement/voucherReports');
const voucherCampaigns = require('../services/engagement/voucherCampaigns');
const rewardRules = require('../services/engagement/rewardRules');
const University = require('../models/University');
const rewardAnnouncements = require('../services/engagement/rewardAnnouncements');
const pushGateway = require('../services/engagement/pushGateway');
const GENERIC_500 = "Something went wrong. Please try again."; // 500s never send internal error text to the client

function timeAgo(date) {
  if (!date) return 'never';
  const diff = Math.floor((Date.now() - new Date(date).getTime()) / 1000);
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

router.use(auth, require('../middleware/adminAccount')); // signed out → 401, not an admin → 403

// ═══════════════════════════════════════════════
// TEST PUSH — single / by role / all
// ═══════════════════════════════════════════════
router.post('/test-push', async (req, res) => {
  try {
    const { audience = 'single', userId, copyKey, title, body } = req.body || {};

    let targetUsers = [];

    if (audience === 'single') {
      if (!userId) return res.status(400).json({ message: 'userId required' });
      const user = await User.findById(userId).select('_id name email pushTokens').lean();
      if (!user) return res.status(404).json({ message: 'user not found' });
      targetUsers = [user];
    } else if (audience === 'all') {
      targetUsers = await User.find({ 'pushTokens.0': { $exists: true } })
        .select('_id name email pushTokens').limit(10000).lean();
    } else if (['student', 'brand', 'traveler', 'employee', 'admin'].includes(audience)) {
      targetUsers = await User.find({ role: audience, 'pushTokens.0': { $exists: true } })
        .select('_id name email pushTokens').limit(10000).lean();
    } else {
      return res.status(400).json({ message: `unknown audience: ${audience}` });
    }

    if (targetUsers.length === 0) {
      return res.json({
        ok: true, sent: 0, total: 0, failed: 0, skipped: 0,
        reason: 'no users with push tokens in this audience',
      });
    }

    // Resolve copy. Mood (= emoji, picture, sound) ALWAYS comes from the copy
    // key, also when the admin types a custom title/body, so the phone shows
    // exactly what the admin preview shows.
    const COPY_LABELS = {
      daily_drop: 'daily drop', streak_warning: 'streak at risk', streak_broken: 'streak broke',
      freeze_used: 'freeze saved', badge_earned: 'badge earned', tier_unlocked: 'level up',
      referral_joined: 'referral joined', win_back_soft: 'we kept your seat warm',
      welcome_back: 'welcome back', exclusive_offer: 'exclusive offer', win_back_ghost: 'we miss you',
      new_offer: 'new offer', new_for_you: 'new for you', app_update: 'app update',
      freeze_reset: 'freeze reset', transactional: 'tdc',
    };
    const key = copyKey || 'daily_drop';
    let resolvedTitle = title || COPY_LABELS[key] || 'tdc';
    let resolvedBody = body;
    let resolvedMood = 'sorted';
    try {
      const copy = require('../services/engagement/copy');
      const filled = copy.fill(key, {});
      resolvedMood = filled.mood || 'sorted';
      if (!resolvedBody) resolvedBody = filled.body || 'new notification';
    } catch {
      if (!resolvedBody) resolvedBody = 'new notification';
    }

    // Send
    const results = { sent: 0, failed: 0, skipped: 0, logIds: [], errors: [], reasons: {}, legacyDevices: 0, details: [] };

    for (const u of targetUsers) {
      try {
        const result = await pushGateway.sendPushToUser(u._id, {
          type: key,
          title: resolvedTitle,
          body: resolvedBody,
          mood: resolvedMood,
          data: { route: 'Home', params: {}, audience },
        });
        if (result?.sent) {
          results.sent++;
          results.legacyDevices += result.legacyDevices || 0;
          if (result.logId) results.logIds.push(result.logId);
        } else {
          results.skipped++;
          const r = result?.reason || 'unknown';
          results.reasons[r] = (results.reasons[r] || 0) + 1;
          const tokenCount = (u.pushTokens || []).length;
          console.warn(`[test-push] ✗ not sent → ${u.email || u._id} | reason=${r} | tokens=${tokenCount}${result?.error ? ` | ${result.error}` : ''}`);
          if (results.details.length < 20) {
            results.details.push({ email: u.email || String(u._id), reason: r, tokens: tokenCount, error: result?.error || null });
          }
        }
      } catch (e) {
        results.failed++;
        if (results.errors.length < 5) results.errors.push(`${u._id}: ${e.message}`);
      }
    }

    console.log(`[test-push] ${audience} sent=${results.sent} skip=${results.skipped} fail=${results.failed}`, results.reasons);

    // Plain-English reason so the admin panel can show why a user was skipped
    const REASON_TEXT = {
      no_token: 'user has no push token (not logged in on the new app build, or notifications denied)',
      no_valid_token: 'user only has old/invalid tokens. ask them to open the app and log in again',
      DeviceNotRegistered: 'app was uninstalled or reinstalled. token removed, user must open the app again',
      InvalidCredentials: 'FCM V1 key missing in EAS. run: eas credentials',
      MismatchSenderId: 'FCM key is from a different Firebase project than google-services.json',
      no_profile: 'user has no engagement profile',
      pref_off: 'user turned this notification type off',
      send_failed: 'Expo rejected the request (see Railway log line [test-push] ✗ for the exact error)',
      SEND_FAILED: 'Expo rejected the request (see Railway log line [test-push] ✗ for the exact error)',
      UNAUTHORIZED: 'Expo needs an access token: set EXPO_ACCESS_TOKEN in Railway (Enhanced Push Security is on)',
      PUSH_TOO_MANY_EXPERIENCE_IDS: 'user has tokens from Expo Go and the APK. Retried per app',
      expo_rejected: 'Expo rejected every device for this user',
      exception: 'server error while sending (see Railway log)',
    };
    const topReason = Object.keys(results.reasons).sort((a, b) => results.reasons[b] - results.reasons[a])[0];

    res.json({
      ok: results.sent > 0 || targetUsers.length === 0,
      audience,
      sent: results.sent, failed: results.failed,
      skipped: results.skipped, total: targetUsers.length,
      reasons: results.reasons,
      message: results.sent === 0 && topReason ? (REASON_TEXT[topReason] || topReason) : undefined,
      legacyDevices: results.legacyDevices,
      details: results.details,
      note: results.legacyDevices
        ? `${results.legacyDevices} device(s) still run an old app build: they get the general sound. Uninstall + install the new build.`
        : undefined,
      logIds: results.logIds.slice(0, 20),
      errors: results.errors,
    });
  } catch (err) {
    console.error('[test-push]', err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// ═══════════════════════════════════════════════
// BROADCAST — App Update
// ═══════════════════════════════════════════════
router.post('/broadcast/app-update', async (req, res) => {
  try {
    const { title, body, forceUpdate } = req.body || {};
    // the version in the push: the one asked for, else the recommended one (Feature switches → app version)
    const version = req.body?.version || (await require('../services/appVersion').policy()).recommended || undefined;
    const result = await pushGateway.broadcastToAll({
      copyKey: 'app_update',
      title: title || 'tdc just got better',
      body: body || 'new features live. update now.',
      mood: 'sorted',
      data: {
        route: 'Home',
        params: { version, forceUpdate },
        screen: 'AppUpdate',
        version,
      },
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error("[adminEngagement.routes.js]", err?.message || err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// ═══════════════════════════════════════════════
// BROADCAST — Freeze reset (all students)
// ═══════════════════════════════════════════════
router.post('/broadcast/freeze-reset', async (req, res) => {
  try {
    const result = await pushGateway.broadcastToRole('student', {
      copyKey: 'freeze_reset',
      mood: 'sorted',
      data: { route: 'Home', params: {} },
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error("[adminEngagement.routes.js]", err?.message || err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// ═══════════════════════════════════════════════
// BROADCAST — Custom
// ═══════════════════════════════════════════════
router.post('/broadcast/custom', async (req, res) => {
  try {
    const { audience = 'all', title, body, data = {} } = req.body;
    if (!title || !body) {
      return res.status(400).json({ message: 'title and body required' });
    }

    let result;
    if (audience === 'all') {
      result = await pushGateway.broadcastToAll({ title, body, mood: 'sorted', data });
    } else if (['student', 'brand', 'traveler', 'employee', 'admin'].includes(audience)) {
      result = await pushGateway.broadcastToRole(audience, { title, body, mood: 'sorted', data });
    } else {
      return res.status(400).json({ message: 'invalid audience' });
    }

    res.json({ ok: true, ...result });
  } catch (err) {
    console.error("[adminEngagement.routes.js]", err?.message || err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// ═══════════════════════════════════════════════
// NUDGE — manual triggers for testing
// ═══════════════════════════════════════════════
router.post('/nudge/feature/:userId', async (req, res) => {
  try {
    const nudges = require('../services/engagement/nudges');
    const result = await nudges.sendFeatureNudge(req.params.userId);
    res.json(result);
  } catch (err) {
    console.error("[adminEngagement.routes.js]", err?.message || err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

router.post('/nudge/win-back/:userId', async (req, res) => {
  try {
    const inactivity = require('../services/engagement/inactivity');
    const days = parseInt(req.body?.days) || 7;
    const result = await inactivity.sendWinBack(req.params.userId, days);
    res.json(result);
  } catch (err) {
    console.error("[adminEngagement.routes.js]", err?.message || err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// ═══════════════════════════════════════════════
// BULK NUDGES — every matching student, sent by the server (services/engagement/adminNudges.js)
// GET  /nudge-targets?kind=win_back|streak&limit=50 → { kind, total, items }
// POST /nudge-bulk { kind } → { kind, total, sent, skipped, failed, reasons } (409 while the same kind is running)
// ═══════════════════════════════════════════════
router.get('/nudge-targets', async (req, res) => {
  try {
    res.json(await require('../services/engagement/adminNudges').list(String(req.query.kind || ''), { limit: req.query.limit }));
  } catch (err) {
    if (err.status) return res.status(err.status).json({ message: err.message });
    console.error("[adminEngagement.routes.js]", err?.message || err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

router.post('/nudge-bulk', async (req, res) => {
  try {
    const result = await require('../services/engagement/adminNudges').sendAll(String(req.body?.kind || ''));
    console.log(`[nudge-bulk] ${result.kind} total=${result.total} sent=${result.sent} skipped=${result.skipped} failed=${result.failed}`, result.reasons);
    res.json({ ok: true, ...result });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ message: err.message });
    console.error("[adminEngagement.routes.js]", err?.message || err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// ═══════════════════════════════════════════════
// PUSH LOGS — activity feed
// ═══════════════════════════════════════════════
router.get('/push-logs', async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 30, 100);
    const filter = {};
    if (req.query.userId) filter.user = req.query.userId;
    if (req.query.type) filter.type = req.query.type;
    if (req.query.status) filter.status = req.query.status;

    const items = await PushLog.find(filter)
      .sort({ createdAt: -1 })
      .limit(limit)
      .populate('user', 'name email role')
      .lean();

    res.json({
      items: items.map((l) => ({
        _id: l._id,
        user: l.user ? { _id: l.user._id, name: l.user.name, role: l.user.role } : null,
        userName: l.user?.name || 'unknown',
        type: l.type,
        title: l.title,
        body: l.body,
        mood: l.mood,
        status: l.status,
        receiptStatus: l.receiptStatus,
        // why it failed, in words (e.g. "InvalidCredentials: no FCM V1 key for this EAS project")
        receiptError: l.receiptError || null,
        sentAt: l.sentAt,
        deliveredAt: l.deliveredAt,
        openedAt: l.openedAt,
        createdAt: l.createdAt,
      })),
    });
  } catch (err) {
    console.error("[adminEngagement.routes.js]", err?.message || err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// ═══════════════════════════════════════════════
// DROPS + METRICS + REWARDS (unchanged, from before)
// ═══════════════════════════════════════════════
router.get('/drops', async (req, res) => {
  try {
    const { from, to } = req.query;
    const filter = {};
    if (from && to) filter.dayKey = { $gte: from, $lte: to };
    const list = await DailyDrop.find(filter).sort({ dayKey: 1 }).lean();
    res.json(list);
  } catch (err) { console.error("[adminEngagement.routes.js]", err?.message || err); res.status(500).json({ message: GENERIC_500 }); }
});

// Daily Drops go to everyone, so a campus-only confession can never be one
async function campusConfessionError(payload) {
  const ref = payload?.contentRef;
  const isConfessionDrop =
    ['confession', 'best_confession'].includes(payload?.type) || ref?.kind === 'confession';
  if (!isConfessionDrop || !ref?.id) return null;
  try {
    const Confession = require('../models/Confession');
    const c = await Confession.findById(ref.id).select('visibility status').lean();
    if (c?.visibility === 'campus') {
      return 'This confession is campus-only. Pick a public confession for a Daily Drop.';
    }
    // plan P4-1: a held, hidden or removed confession can't be a Daily Drop
    if (c && !Confession.isLive(c)) {
      return 'This confession is held or hidden by confession safety. Pick a live confession for a Daily Drop.';
    }
  } catch (e) {}
  return null;
}

router.post('/drops', async (req, res) => {
  try {
    const payload = req.body;
    if (!payload.dayKey) return res.status(400).json({ message: 'dayKey required' });
    const campusErr = await campusConfessionError(payload);
    if (campusErr) return res.status(400).json({ message: campusErr });
    const existing = await DailyDrop.findOne({ dayKey: payload.dayKey });
    if (existing) {
      const updated = await DailyDrop.findOneAndUpdate({ dayKey: payload.dayKey }, { $set: payload }, { returnDocument: 'after' });
      return res.json(updated);
    }
    const drop = await DailyDrop.create(payload);
    res.status(201).json(drop);
  } catch (err) { console.error("[adminEngagement.routes.js]", err?.message || err); res.status(500).json({ message: GENERIC_500 }); }
});

router.put('/drops/:dayKey', async (req, res) => {
  try {
    const campusErr = await campusConfessionError(req.body);
    if (campusErr) return res.status(400).json({ message: campusErr });
    const drop = await DailyDrop.findOneAndUpdate(
      { dayKey: req.params.dayKey },
      { $set: req.body },
      { returnDocument: 'after', upsert: true }
    );
    res.json(drop);
  } catch (err) { console.error("[adminEngagement.routes.js]", err?.message || err); res.status(500).json({ message: GENERIC_500 }); }
});

router.post('/drops/:dayKey/publish-now', async (req, res) => {
  try {
    const drop = await DailyDrop.findOneAndUpdate(
      { dayKey: req.params.dayKey },
      { $set: { status: 'live', publishedAt: new Date(), pushedAt: new Date() } },
      { returnDocument: 'after' }
    );
    if (!drop) return res.status(404).json({ message: 'drop not found' });
    try {
      if (typeof pushGateway.sendDailyDropPush === 'function') {
        await pushGateway.sendDailyDropPush(drop);
      }
    } catch (e) { console.warn('[publish] push failed:', e.message); }
    res.json(drop);
  } catch (err) { res.status(500).json({ message: GENERIC_500 }); }
});

router.delete('/drops/:dayKey', async (req, res) => {
  try {
    await DailyDrop.deleteOne({ dayKey: req.params.dayKey });
    res.status(204).end();
  } catch (err) { console.error("[adminEngagement.routes.js]", err?.message || err); res.status(500).json({ message: GENERIC_500 }); }
});

router.get('/drops/:dayKey/results', async (req, res) => {
  try {
    const drop = await DailyDrop.findOne({ dayKey: req.params.dayKey });
    if (!drop) return res.status(404).json({ message: 'drop not found' });
    const counts = {};
    for (const opt of drop.action?.options || []) counts[opt] = 0;
    const agg = await DropReaction.aggregate([
      { $match: { drop: drop._id } },
      { $group: { _id: '$choice', n: { $sum: 1 } } },
    ]);
    for (const row of agg) counts[row._id] = row.n;
    const total = Object.values(counts).reduce((s, n) => s + n, 0);
    res.json({ dayKey: drop.dayKey, counts, total });
  } catch (err) { console.error("[adminEngagement.routes.js]", err?.message || err); res.status(500).json({ message: GENERIC_500 }); }
});

// the engagement page: last N weeks in Karachi days, test accounts left out, delivered pushes, used reward codes
// (services/analytics/engagementMetrics.js)
// N-6: the push report (services/analytics/pushReport.js): tracked pushes only; rates only with enough data
router.get('/push-report', async (req, res) => {
  try {
    res.json(await require('../services/analytics/pushReport').pushReport({ days: req.query.days }));
  } catch (err) {
    console.error('[admin/push-report]', err.message);
    res.status(500).json({ message: 'Could not build the push report' });
  }
});

router.get('/metrics', async (req, res) => {
  try {
    res.json(await require('../services/analytics/engagementMetrics').engagementMetrics({ weeks: req.query.weeks }));
  } catch (err) {
    console.error('[admin/metrics]', err);
    res.status(500).json({ message: GENERIC_500 });
  }
});



router.post('/points/adjust', async (req, res) => {
  try {
    const { userId, delta, note } = req.body || {};
    if (!userId || delta === undefined) return res.status(400).json({ message: 'userId and delta required' });
    const { award } = require('../services/engagement/points');
    const result = await award(userId, Number(delta), 'admin_adjust', 'admin', req.userId, `admin_adjust:${userId}:${Date.now()}`);
    res.json({ ...result, note: note || null });
  } catch (err) { console.error("[adminEngagement.routes.js]", err?.message || err); res.status(500).json({ message: GENERIC_500 }); }
});

router.post('/badges/award', async (req, res) => {
  try {
    const { userId, badgeId } = req.body;
    if (!userId || !badgeId) return res.status(400).json({ message: 'userId and badgeId required' });
    const { grant } = require('../services/engagement/badges');
    const ok = await grant(userId, badgeId);
    res.json({ awarded: ok });
  } catch (err) { console.error("[adminEngagement.routes.js]", err?.message || err); res.status(500).json({ message: GENERIC_500 }); }
});

router.get('/users/:userId/ledger', async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 50, 200);
    const items = await PointsLedger.find({ user: req.params.userId }).sort({ createdAt: -1 }).limit(limit).lean();
    res.json({ items });
  } catch (err) { console.error("[adminEngagement.routes.js]", err?.message || err); res.status(500).json({ message: GENERIC_500 }); }
});
// ═══════════════════════════════════════════════════════════
// GET /admin/engagement/profiles
// Returns every engagement profile with user details
// ═══════════════════════════════════════════════════════════
router.get('/profiles', async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 500, 5000);
    const items = await EngagementProfile.find({})
      .populate('user', 'name email rollNo role university')
      .sort({ 'stats.lastActiveAt': -1 })
      .limit(limit)
      .lean();

    // total: every profile, not just the ones returned (the Push Center showed "500" for 1,451 users)
    res.json({ items, total: await EngagementProfile.countDocuments({}), returned: items.length });
  } catch (err) {
    console.error('[admin/profiles]', err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// ═══════════════════════════════════════════════════════════
// POST /admin/engagement/nudge/streak/:userId
// Manual streak warning
// ═══════════════════════════════════════════════════════════
router.post('/nudge/streak/:userId', async (req, res) => {
  try {
    const profile = await EngagementProfile.findOne({ user: req.params.userId });
    if (!profile || profile.streak?.count < 2) {
      return res.status(400).json({ message: 'no at-risk streak' });
    }

    const result = await pushGateway.sendFromCopy(
      req.params.userId,
      'streak_warning',
      'streaks',
      { count: profile.streak.count },
      { route: 'Home', params: {} }
    );

    res.json(result);
  } catch (err) {
    console.error("[adminEngagement.routes.js]", err?.message || err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// ═══════════════════════════════════════════════════════════
// GET /admin/engagement/drilldown
// Returns users behind any metric
// ?kind=event|mission|level|badge|week|metric
// ?key=<value>
// ?weeks=8
// ═══════════════════════════════════════════════════════════
router.get('/drilldown', async (req, res) => {
  try {
    const { kind, key } = req.query;
    // the same range and rules as GET /metrics (services/analytics/engagementMetrics.js)
    const { weeksRange } = require('../services/analytics/engagementMetrics');
    const { testRule, isTestUser } = require('../services/analytics/accountRules');
    const { dayKey } = require('../utils/karachiTime');
    const rule = testRule();
    const { since } = weeksRange(req.query.weeks);

    let items = [];

    switch (kind) {
      // ─── EVENT: users who triggered this event ───
      case 'event': {
        const events = await EngagementEvent.find({
          name: key,
          createdAt: { $gte: since },
        })
          .sort({ createdAt: -1 })
          .limit(500)
          .populate('user', 'name email role rollNo')
          .lean();

        // Dedupe by user, but keep latest + count
        const byUser = new Map();
        for (const e of events) {
          const uid = String(e.user?._id || e.user);
          if (!uid) continue;
          const existing = byUser.get(uid);
          if (!existing) {
            byUser.set(uid, {
              _id: uid,
              name: e.user?.name || 'unknown',
              email: e.user?.email || '—',
              role: e.user?.role || '—',
              rollNo: e.user?.rollNo,
              when: e.createdAt,
              detail: `1× ${e.name}`,
              count: 1,
            });
          } else {
            existing.count += 1;
            existing.detail = `${existing.count}× ${e.name}`;
          }
        }
        items = Array.from(byUser.values()).sort(
          (a, b) => b.count - a.count
        );
        break;
      }

      // ─── MISSION: users who sorted this feature ───
      case 'mission': {
        const profiles = await EngagementProfile.find({
          [`sorted.${key}`]: { $ne: null },
        })
          .limit(500)
          .populate('user', 'name email role rollNo')
          .lean();

        items = profiles
          .filter((p) => p.user)
          .map((p) => ({
            _id: String(p.user._id),
            name: p.user.name,
            email: p.user.email,
            role: p.user.role,
            rollNo: p.user.rollNo,
            when: p.sorted?.[key],
            detail: `sorted ${key}`,
          }))
          .sort((a, b) => new Date(b.when) - new Date(a.when));
        break;
      }

      // ─── LEVEL: users in this level ───
      case 'level': {
        const profiles = await EngagementProfile.find({
          'level.id': key,
        })
          .limit(500)
          .populate('user', 'name email role rollNo')
          .lean();

        items = profiles
          .filter((p) => p.user)
          .map((p) => ({
            _id: String(p.user._id),
            name: p.user.name,
            email: p.user.email,
            role: p.user.role,
            rollNo: p.user.rollNo,
            when: p.level?.reachedAt,
            detail: `${p.points?.lifetime || 0} lifetime pts`,
          }))
          .sort((a, b) => new Date(b.when) - new Date(a.when));
        break;
      }

      // ─── BADGE: users who earned this badge ───
      case 'badge': {
        const badges = await UserBadge.find({
          badgeId: key,
          earnedAt: { $gte: since },
        })
          .sort({ earnedAt: -1 })
          .limit(500)
          .populate('user', 'name email role rollNo')
          .lean();

        items = badges
          .filter((b) => b.user)
          .map((b) => ({
            _id: String(b.user._id),
            name: b.user.name,
            email: b.user.email,
            role: b.user.role,
            rollNo: b.user.rollNo,
            when: b.earnedAt,
            detail: `earned ${key.replace(/_/g, ' ')}`,
          }));
        break;
      }

      // ─── WEEK: users active in that ISO week ───
      case 'week': {
        // key = "2026-W39"
        const [year, wStr] = String(key).split('-W');
        const weekNum = parseInt(wStr);
        const yearNum = parseInt(year);

        // Approximate range: start from ISO week's Monday
        const jan4 = new Date(Date.UTC(yearNum, 0, 4));
        const jan4DayNum = jan4.getUTCDay() || 7;
        const weekStart = new Date(jan4);
        weekStart.setUTCDate(jan4.getUTCDate() - jan4DayNum + 1 + (weekNum - 1) * 7);
        const weekEnd = new Date(weekStart);
        weekEnd.setUTCDate(weekStart.getUTCDate() + 7);

        const events = await EngagementEvent.find({
          createdAt: { $gte: weekStart, $lt: weekEnd },
        })
          .limit(2000)
          .populate('user', 'name email role rollNo')
          .lean();

        const byUser = new Map();
        for (const e of events) {
          const uid = String(e.user?._id || e.user);
          if (!uid || !e.user) continue;
          const existing = byUser.get(uid);
          if (!existing) {
            byUser.set(uid, {
              _id: uid,
              name: e.user.name,
              email: e.user.email,
              role: e.user.role,
              rollNo: e.user.rollNo,
              when: e.createdAt,
              detail: '1 action',
              count: 1,
            });
          } else {
            existing.count += 1;
            existing.detail = `${existing.count} actions`;
          }
        }
        items = Array.from(byUser.values()).sort(
          (a, b) => b.count - a.count
        );
        break;
      }

      // ─── METRIC: general stats ───
      case 'metric': {
        switch (key) {
          case 'totalProfiles': {
            const profiles = await EngagementProfile.find({})
              .limit(500)
              .populate('user', 'name email role rollNo')
              .lean();
            items = profiles
              .filter((p) => p.user)
              .map((p) => ({
                _id: String(p.user._id),
                name: p.user.name,
                email: p.user.email,
                role: p.user.role,
                rollNo: p.user.rollNo,
                when: p.createdAt,
                detail: `${p.sortedCount || 0}/8 sorted`,
              }));
            break;
          }

          case 'activeUsers': {
            const profiles = await EngagementProfile.find({
              'stats.lastActiveAt': { $gte: since },
            })
              .limit(500)
              .populate('user', 'name email role rollNo')
              .lean();
            items = profiles
              .filter((p) => p.user)
              .map((p) => ({
                _id: String(p.user._id),
                name: p.user.name,
                email: p.user.email,
                role: p.user.role,
                rollNo: p.user.rollNo,
                when: p.stats?.lastActiveAt,
                detail: `last active ${timeAgo(p.stats?.lastActiveAt)}`,
              }))
              .sort((a, b) => new Date(b.when) - new Date(a.when));
            break;
          }

          case 'badgesEarned': {
            const badges = await UserBadge.find({ earnedAt: { $gte: since } })
              .sort({ earnedAt: -1 })
              .limit(500)
              .populate('user', 'name email role rollNo')
              .lean();
            items = badges
              .filter((b) => b.user)
              .map((b) => ({
                _id: String(b.user._id),
                name: b.user.name,
                email: b.user.email,
                role: b.user.role,
                rollNo: b.user.rollNo,
                when: b.earnedAt,
                detail: b.badgeId.replace(/_/g, ' '),
              }));
            break;
          }

          case 'pushSent':
          case 'pushFailed':
          case 'pushQueued':
          case 'pushOpened': {
            // sent = delivered (the push service confirmed it)
            const filter = { sentAt: { $gte: since } };
            if (key === 'pushSent') filter.deliveredAt = { $ne: null };
            if (key === 'pushFailed') filter.status = 'failed';
            if (key === 'pushQueued') filter.status = 'queued';
            if (key === 'pushOpened') filter.openedAt = { $ne: null };
            const logs = await PushLog.find(filter)
              .sort({ createdAt: -1 })
              .limit(500)
              .populate('user', 'name email role rollNo')
              .lean();
            items = logs
              .filter((l) => l.user)
              .map((l) => ({
                _id: String(l.user._id),
                name: l.user.name,
                email: l.user.email,
                role: l.user.role,
                rollNo: l.user.rollNo,
                when: key === 'pushOpened' ? l.openedAt : l.sentAt,
                detail: `${l.type} · ${l.title || l.body?.slice(0, 40) || ''}`,
              }));
            break;
          }

          case 'rewardsRedeemed':
          case 'codesIssued': {
            // redeemed = codes used at the brand; issued = codes students took
            const redemptions = await RewardRedemption.find(key === 'rewardsRedeemed' ? { status: 'used', usedAt: { $gte: since } } : { createdAt: { $gte: since } })
              .sort({ createdAt: -1 })
              .limit(500)
              .populate('user', 'name email role rollNo')
              .populate('reward', 'title costPoints')
              .lean();
            items = redemptions
              .filter((r) => r.user)
              .map((r) => ({
                _id: String(r.user._id),
                name: r.user.name,
                email: r.user.email,
                role: r.user.role,
                rollNo: r.user.rollNo,
                when: r.createdAt,
                detail: `${key === 'rewardsRedeemed' ? 'used' : 'took'} ${r.reward?.title || 'reward'} (${r.costPoints} pts)`,
              }));
            break;
          }

          case 'fullySortedCount': {
            const profiles = await EngagementProfile.find({ sortedCount: 8 })
              .limit(500)
              .populate('user', 'name email role rollNo')
              .lean();
            items = profiles
              .filter((p) => p.user)
              .map((p) => ({
                _id: String(p.user._id),
                name: p.user.name,
                email: p.user.email,
                role: p.user.role,
                rollNo: p.user.rollNo,
                when: p.fullySortedAt,
                detail: 'all 8 sorted',
              }))
              .sort((a, b) => new Date(b.when) - new Date(a.when));
            break;
          }

          case 'streaks': {
            const profiles = await EngagementProfile.find({
              'streak.count': { $gt: 0 },
            })
              .sort({ 'streak.count': -1 })
              .limit(500)
              .populate('user', 'name email role rollNo')
              .lean();
            items = profiles
              .filter((p) => p.user)
              .map((p) => ({
                _id: String(p.user._id),
                name: p.user.name,
                email: p.user.email,
                role: p.user.role,
                rollNo: p.user.rollNo,
                when: p.streak?.lastActionDay,
                detail: `streak ${p.streak.count}d · best ${p.streak.best}d`,
              }));
            break;
          }

          case 'examModeActive': {
            const today = dayKey(); // Karachi date
            const profiles = await EngagementProfile.find({
              'streak.examModeUntil': { $gte: today },
            })
              .limit(500)
              .populate('user', 'name email role rollNo')
              .lean();
            items = profiles
              .filter((p) => p.user)
              .map((p) => ({
                _id: String(p.user._id),
                name: p.user.name,
                email: p.user.email,
                role: p.user.role,
                rollNo: p.user.rollNo,
                when: p.streak?.examModeUntil,
                detail: `exam until ${p.streak.examModeUntil}`,
              }));
            break;
          }

          case 'totalReferrals':
          case 'studentsWhoInvited': {
            // students who invited someone: accounts that signed up with their code (not the counter on the user)
            const referred = await User.find({ referredBy: { $ne: null } }).select('referredBy email').lean();
            const count = new Map();
            for (const u of referred) if (u.referredBy && !isTestUser(u, rule)) count.set(String(u.referredBy), (count.get(String(u.referredBy)) || 0) + 1);
            const users = await User.find({ _id: { $in: [...count.keys()] } })
              .limit(500)
              .select('name email role rollNo createdAt')
              .lean();
            items = users.map((u) => ({
              _id: String(u._id),
              name: u.name,
              email: u.email,
              role: u.role,
              rollNo: u.rollNo,
              when: u.createdAt,
              detail: `${count.get(String(u._id))} signed up with their code`,
            })).sort((x, y) => count.get(y._id) - count.get(x._id));
            break;
          }

          case 'invitedSignups': {
            const users = await User.find({ referredBy: { $ne: null }, createdAt: { $gte: since } })
              .sort({ createdAt: -1 })
              .limit(500)
              .select('name email role rollNo createdAt')
              .lean();
            items = users.map((u) => ({ _id: String(u._id), name: u.name, email: u.email, role: u.role, rollNo: u.rollNo, when: u.createdAt, detail: 'signed up with an invite code' }));
            break;
          }

          case 'totalDrops': {
            const drops = await DailyDrop.find({ createdAt: { $gte: since } })
              .sort({ createdAt: -1 })
              .limit(500)
              .lean();
            items = drops.map((d) => ({
              _id: String(d._id),
              name: d.title || 'untitled drop',
              email: d.dayKey,
              role: d.type,
              detail: `${d.action?.options?.length || 0} options`,
              when: d.createdAt,
            }));
            break;
          }

          case 'totalPointsAwarded': {
            const ledger = await PointsLedger.find({
              createdAt: { $gte: since },
              delta: { $gt: 0 },
            })
              .sort({ createdAt: -1 })
              .limit(500)
              .populate('user', 'name email role rollNo')
              .lean();
            items = ledger
              .filter((l) => l.user)
              .map((l) => ({
                _id: String(l.user._id),
                name: l.user.name,
                email: l.user.email,
                role: l.user.role,
                rollNo: l.user.rollNo,
                when: l.createdAt,
                detail: `+${l.delta} pts · ${l.reason?.replace(/_/g, ' ')}`,
              }));
            break;
          }

          default:
            items = [];
        }
        break;
      }

      default:
        items = [];
    }

    // test accounts never listed (same rule as the counts)
    items = items.filter((i) => !isTestUser({ _id: i._id, email: i.email }, rule));
    res.json({ kind, key, items, count: items.length });
  } catch (err) {
    console.error('[admin/drilldown]', err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// ═══════════════════════════════════════════════
// ADMIN — Rewards CRUD (upgrade of existing)
// ═══════════════════════════════════════════════

router.get('/reward-students', async (req, res) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
    if (q.length < 2) return res.json([]);
    const term = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const matches = [{ name: term }, { email: term }, { rollNo: term }];
    if (isObjectIdOrHexString(q)) matches.push({ _id: q });
    const students = await User.find({ role: 'student', $or: matches })
      .select('_id name rollNo universityName').sort({ name: 1, _id: 1 }).limit(15).lean();
    return res.json(students);
  } catch (err) {
    return res.status(500).json({ message: 'Could not find students' });
  }
});

router.get('/reward-audience', async (req, res) => {
  try {
    const brandId = req.query.brandId;
    if (brandId && !isObjectIdOrHexString(brandId)) return res.status(400).json({ message: 'Choose a valid brand.' });
    const [universities, cities, branches] = await Promise.all([
      University.find({ status: 'approved' }).select('_id name city').sort({ name: 1 }).lean(),
      User.distinct('city', { role: 'student' }),
      brandId ? require('../models/Branch').find({ brand: brandId }).select('name').sort({ name: 1 }).lean() : [],
    ]);
    res.json({ universities, branches, cities: [...new Set(cities.map(rewardRules.cityKey).filter(Boolean))].sort() });
  } catch (err) {
    res.status(500).json({ message: 'Could not load reward audiences.' });
  }
});

router.post('/reward-audience/preview', async (req, res) => {
  try {
    const audience = await rewardRules.validateAudience(req.body?.audience);
    res.json({ count: await User.countDocuments(rewardRules.audienceQuery({ audience })) });
  } catch (err) {
    res.status(err instanceof TypeError ? 400 : 500).json({ message: err.message });
  }
});

const { advancedKinds, validateOffer } = require('../services/engagement/voucherOffer');
const { normalizeMethods, rewardRedeemMethods, rewardRedeemMethod, LABELS: REDEEM_LABELS } = require('../utils/redeemMethod');
const { validateVoucher } = require('../services/engagement/brandVoucher');

router.get('/voucher-groups', async (req, res, next) => {
  try {
    // member counts and the campaigns using each group, for the list's edit / delete (feat/rewards-forms)
    const groups = await VoucherGroup.find().sort({ name: 1 }).lean();
    res.json(await Promise.all(groups.map(async group => {
      const [count, usedBy] = await Promise.all([memberCount(group), groupUsage(group._id)]);
      return {
        _id: group._id, name: group.name, kind: group.kind, ...count, usedBy,
        audience: { students: group.audience?.students || [], universities: group.audience?.universities || [], cities: group.audience?.cities || [], genders: group.audience?.genders || [] },
        emailCount: (group.emails || []).length,
      };
    })));
  } catch (error) { next(error); }
});

// PUT /voucher-groups/:id: rename or change who is in it; its type is set at creation. Campaigns using it follow the
// new membership at their next claim (feat/rewards-forms).
router.put('/voucher-groups/:id', async (req, res, next) => {
  try {
    const existing = isObjectIdOrHexString(req.params.id) && await VoucherGroup.findById(req.params.id).lean();
    if (!existing) return res.status(404).json({ message: 'Group not found.' });
    const body = req.body || {};
    if (body.kind && body.kind !== existing.kind) return res.status(400).json({ message: 'The group type is set when the group is created.' });
    // an e-mail list keeps its e-mails unless a new list is sent
    const upload = existing.kind === 'upload' && typeof body.csv !== 'string';
    const next_ = await validateGroup({ ...body, kind: existing.kind, ...(upload ? { csv: (existing.emails || []).join('\n') } : {}) });
    await VoucherGroup.updateOne({ _id: existing._id }, { $set: { name: next_.name, audience: next_.audience, emails: next_.emails } });
    await recordSafe('voucher.group.edited', `${existing._id}:${Date.now()}`, { actor: req.userId, subject: { kind: 'VoucherGroup', id: existing._id } });
    const saved = await VoucherGroup.findById(existing._id).lean();
    res.json({ _id: saved._id, name: saved.name, kind: saved.kind, ...(await memberCount(saved)) });
  } catch (error) {
    if (error instanceof TypeError) return res.status(400).json({ message: error.message });
    next(error);
  }
});

// DELETE /voucher-groups/:id: refused while a campaign uses it (its claims would change); remove it there first
router.delete('/voucher-groups/:id', async (req, res, next) => {
  try {
    const existing = isObjectIdOrHexString(req.params.id) && await VoucherGroup.findById(req.params.id).select('_id').lean();
    if (!existing) return res.status(404).json({ message: 'Group not found.' });
    const usedBy = await groupUsage(existing._id);
    if (usedBy.length) {
      return res.status(409).json({ code: 'GROUP_IN_USE', usedBy,
        message: `${usedBy.length} campaign${usedBy.length === 1 ? ' uses' : 's use'} this group. Remove it from ${usedBy.length === 1 ? 'that campaign' : 'those campaigns'} first.` });
    }
    await VoucherGroup.deleteOne({ _id: existing._id });
    await recordSafe('voucher.group.deleted', String(existing._id), { actor: req.userId, subject: { kind: 'VoucherGroup', id: existing._id } });
    res.sendStatus(204);
  } catch (error) { next(error); }
});

router.post('/voucher-groups', async (req, res, next) => {
  try {
    const group = await VoucherGroup.create(await validateGroup(req.body || {}));
    await recordSafe('voucher.group.created', String(group._id), { actor: req.userId, subject: { kind: 'VoucherGroup', id: group._id } });
    res.status(201).json({ _id: group._id, name: group.name, kind: group.kind });
  } catch (error) {
    if (error instanceof TypeError) return res.status(400).json({ message: error.message });
    next(error);
  }
});

router.get('/voucher-campaigns', async (req, res, next) => {
  try {
    const campaigns = await VoucherCampaign.find().sort({ createdAt: -1 }).lean();
    res.json(await Promise.all(campaigns.map(async campaign => {
      const filter = { voucherCampaign: campaign._id };
      const [issued, redeemed] = await Promise.all([
        RewardRedemption.countDocuments(filter), RewardRedemption.countDocuments({ ...filter, status: 'used' }),
      ]);
      return { ...campaign, issued, redeemed };
    })));
  } catch (error) { next(error); }
});

router.post('/voucher-campaigns', async (req, res, next) => {
  try {
    const fields = await voucherCampaigns.validate(req.body || {});
    // fix/brand-voucher-visibility: an open / draw / spin campaign tells the students it's for ("a new voucher for you"),
    // now if it's live, else when it's activated
    const campaign = await VoucherCampaign.create({ ...fields, createdBy: req.userId, announcement: voucherCampaigns.announcementFor(fields) });
    if (campaign.announcement?.status === 'queued') rewardAnnouncements.kick();
    await recordSafe('voucher.campaign.created', String(campaign._id), { actor: req.userId, subject: { kind: 'VoucherCampaign', id: campaign._id } });
    const { unlockDigest, ...created } = campaign.toObject();
    res.status(201).json(created);
  } catch (error) {
    if (error instanceof TypeError) return res.status(400).json({ message: error.message });
    next(error);
  }
});

router.patch('/voucher-campaigns/:id', async (req, res, next) => {
  try {
    if (!isObjectIdOrHexString(req.params.id) || typeof req.body?.active !== 'boolean') return res.sendStatus(400);
    const current = await VoucherCampaign.findById(req.params.id).lean();
    if (!current) return res.sendStatus(404);
    if (req.body.active && !voucherCampaigns.approvalReady(current)) return res.status(409).json({ message: 'Complete campaign approvals before activating it.' });
    let campaign = await VoucherCampaign.findByIdAndUpdate(req.params.id, { $set: { active: req.body.active } }, { returnDocument: 'after' });
    // fix/brand-voucher-visibility: activated → its announcement starts (or continues where a pause stopped it)
    if (campaign.active && campaign.announcement?.status === 'draft') {
      campaign = (await VoucherCampaign.findOneAndUpdate({ _id: campaign._id, 'announcement.status': 'draft' }, { $set: { 'announcement.status': 'queued', 'announcement.leaseUntil': null } }, { returnDocument: 'after' })) || campaign;
      rewardAnnouncements.kick();
    }
    await recordSafe('voucher.campaign.status', randomUUID(), { actor: req.userId, subject: { kind: 'VoucherCampaign', id: campaign._id }, data: { active: campaign.active } });
    res.json(campaign);
  } catch (error) { next(error); }
});

router.get('/voucher-campaigns/:id/report', async (req, res, next) => {
  try {
    if (!isObjectIdOrHexString(req.params.id)) return res.sendStatus(404);
    const campaign = await VoucherCampaign.findById(req.params.id).lean();
    if (!campaign) return res.sendStatus(404);
    res.json(await campaignReport(campaign, req.query));
  } catch (error) {
    if (error instanceof TypeError) return res.status(400).json({ message: error.message });
    next(error);
  }
});

router.post('/voucher-campaigns/:id/review', async (req, res, next) => {
  try {
    const { action } = req.body || {};
    if (!isObjectIdOrHexString(req.params.id) || !['submit', 'approve'].includes(action)) return res.sendStatus(400);
    const current = await VoucherCampaign.findById(req.params.id).lean();
    if (!current) return res.sendStatus(404);
    if (action === 'approve' && String(current.createdBy) === String(req.userId)) {
      return res.status(403).json({ message: 'Another admin must approve this campaign.' });
    }
    const expected = action === 'submit' ? 'draft' : 'review';
    const update = action === 'submit' ? { 'approval.internalState': 'review' }
      : { 'approval.internalState': 'approved', 'approval.approvedBy': req.userId, 'approval.approvedAt': new Date() };
    const campaign = await VoucherCampaign.findOneAndUpdate({
      _id: current._id, 'approval.internalRequired': true, 'approval.internalState': expected,
    }, { $set: update }, { returnDocument: 'after' });
    if (!campaign) return res.status(409).json({ message: 'This campaign is not in the right review state.' });
    await recordSafe('voucher.campaign.review', `${campaign._id}:${action}`, {
      actor: req.userId, subject: { kind: 'VoucherCampaign', id: campaign._id }, data: { action },
    });
    res.json(campaign);
  } catch (error) { next(error); }
});

async function validateReward(req, res, next) {
  // "kind" is no longer accepted (feat/redeem-method): it never changed how a reward is redeemed. Existing rewards keep
  // theirs; new ones get the schema default. The redeem method below is the one choice that matters.
  const fields = ['title', 'description', 'image', 'costPoints', 'stock', 'perUserLimit', 'validDays', 'active', 'brand', 'brands', 'recipientStudent', 'audience', 'claimMode', 'benefit', 'redemptionMode', 'brandTerms', 'voucher'];
  // how students redeem (feat/redeem-methods): QR at counter, promo code or both, for a brand voucher and a reward
  // campaign alike. A new reward needs it: redeemMethods (["qr"], ["code"], ["qr", "code"]) or the older form's single
  // redeemMethod ("qr" / "code"). On edit only redeemMethods changes it (an older form's single field is ignored there,
  // so it can never drop a method), and a method can't be dropped while students hold active codes.
  const rawMethods = req.body?.redeemMethods;
  const singleMethod = req.body?.redeemMethod;
  req.body = Object.fromEntries(fields.filter(field => Object.hasOwn(req.body || {}, field)).map(field => [field, req.body[field]]));
  const body = req.body;
  let methods = null;
  if (req.method === 'POST' || rawMethods !== undefined) {
    methods = normalizeMethods(rawMethods ?? singleMethod);
    if (!methods) return res.status(400).json({ message: 'Choose how students redeem this reward: QR at counter, promo code or both.' });
  }
  if (req.method === 'POST' || Object.hasOwn(body, 'costPoints') || Object.hasOwn(body, 'claimMode')) {
    body.claimMode = body.claimMode ?? 'points';
    if (!['points', 'free'].includes(body.claimMode) || !rewardRules.validCost(body)) {
      return res.status(400).json({ message: 'Free rewards cost 0 points. Points rewards need a positive whole number.' });
    }
  }
  // per-user limit (fix/rewards-batch-a): a whole number of at least 1, or null = unlimited (stored as 0, which every
  // claim path already reads as "no limit"). A typed 0 is refused, so "unlimited" is always a deliberate choice.
  if (Object.hasOwn(body, 'perUserLimit') && body.perUserLimit === null) body.perUserLimit = 0;
  else if (Object.hasOwn(body, 'perUserLimit') && body.perUserLimit === 0) {
    return res.status(400).json({ message: 'The per-user limit must be at least 1. Choose unlimited for no limit.' });
  }
  for (const [field, min] of [['stock', 0], ['perUserLimit', 0], ['validDays', 1]]) {
    if (!Object.hasOwn(body, field) || (field === 'stock' && body[field] === null)) continue;
    if (!Number.isSafeInteger(body[field]) || body[field] < min) {
      return res.status(400).json({ message: `${field} must be a whole number of at least ${min}.` });
    }
  }
  try {
    if (Object.hasOwn(body, 'audience')) {
      body.audience = await rewardRules.validateAudience(body.audience);
      body.recipientStudent = null;
    }
    if (Object.hasOwn(body, 'benefit')) body.benefit = validateOffer(body.benefit) || rewardRules.validateBenefit(body.benefit);
    if (Object.hasOwn(body, 'brands')) {
      if (!Array.isArray(body.brands) || body.brands.length > 100 ||
          body.brands.some(id => typeof id !== 'string' || !isObjectIdOrHexString(id))) {
        return res.status(400).json({ message: 'Select valid brands, up to 100 per reward.' });
      }
      body.brands = [...new Set(body.brands.map(id => id.toLowerCase()))];
      const count = await User.countDocuments({ _id: { $in: body.brands }, role: 'brand' });
      if (count !== body.brands.length) return res.status(400).json({ message: 'One or more selected brands could not be found.' });
      body.brand = null;
    } else if (Object.hasOwn(body, 'brand')) {
      // A legacy editor can still assign one brand (or explicitly clear the scope).
      body.brands = body.brand == null ? [] : [body.brand];
    }
    for (const [field, role] of [['brand', 'brand'], ['recipientStudent', 'student']]) {
      if (!Object.hasOwn(body, field) || body[field] === null) continue;
      if (!isObjectIdOrHexString(body[field]) || !await User.exists({ _id: body[field], role })) {
        return res.status(400).json({ message: `Choose a valid ${role}.` });
      }
    }
    if (Object.hasOwn(body, 'redemptionMode') && !['shared', 'per_brand'].includes(body.redemptionMode)) {
      return res.status(400).json({ message: 'Choose a reward redemption mode.' });
    }
    const existing = req.params.id ? await Reward.findById(req.params.id).select('redemptionMode brand brands brandTerms voucher benefit validDays redeemMethods').lean() : null;
    // "All brands" is gone for new rewards (feat/brand-privacy): a new reward names its brands, and a reward with
    // brands can't be widened to all of them. A reward that is already platform-wide keeps working and can be edited.
    const wasPlatformWide = existing && !existing.brand && !(existing.brands || []).length;
    const brandsNow = Object.hasOwn(body, 'brands') ? body.brands : null;
    if ((!existing && !brandsNow?.length) || (existing && !wasPlatformWide && brandsNow && !brandsNow.length)) {
      return res.status(400).json({ code: 'BRANDS_REQUIRED', message: 'Choose at least one brand. "All brands" is no longer available for new rewards.' });
    }
    if (existing && Object.hasOwn(body, 'redemptionMode') && body.redemptionMode !== (existing.redemptionMode || 'shared')) {
      return res.status(400).json({ message: 'The redemption mode is set when the reward is created.' });
    }
    if (existing && Object.hasOwn(body, 'voucher') && Boolean(body.voucher) !== Boolean(existing.voucher)) {
      return res.status(400).json({ message: 'The voucher type is set when the reward is created.' });
    }
    if (body.voucher != null || existing?.voucher) {
      const brands = body.brands ?? existing?.brands;
      if (existing?.voucher && brands?.map(String).join() !== existing.brands?.map(String).join()) {
        return res.status(400).json({ message: 'The brand cannot be changed on an existing voucher.' });
      }
      if ((body.redemptionMode || existing?.redemptionMode || 'shared') !== 'shared' || body.brandTerms?.length) {
        return res.status(400).json({ message: 'Create one entry per brand voucher.' });
      }
      if (Object.hasOwn(body, 'voucher')) {
        if (existing?.voucher && body.voucher.version !== existing.voucher.version) throw new TypeError('The voucher version is set at creation.');
        body.voucher = await validateVoucher(body.voucher, brands);
      }
      if ((body.voucher ?? existing?.voucher)?.version === 2) {
        body.claimMode = 'free';
        body.costPoints = 0;
      }
      const benefit = Object.hasOwn(body, 'benefit') ? body.benefit : existing?.benefit;
      if (!benefit) throw new TypeError('Choose a voucher benefit.');
      if ((body.voucher ?? existing?.voucher)?.regularDiscountPercent && !['percent', 'amount'].includes(benefit.kind)) {
        throw new TypeError('The regular discount can be combined with percentage and fixed-amount vouchers.');
      }
      body.benefit = benefit.kind === 'percent' ? { ...benefit, maxDiscountAmount: benefit.maxDiscountAmount ?? 1000 } : benefit;
      body.stock = null;
      if (!(body.validDays ?? existing?.validDays)) body.validDays = 7;
    }
    if (methods) {
      // add-only while codes are out: a student's code keeps the methods it was claimed with, and a method they rely on
      // can't vanish from the reward
      const dropped = existing ? rewardRedeemMethods(existing).filter(m => !methods.includes(m)) : [];
      if (dropped.length) {
        const held = await RewardRedemption.countDocuments({ reward: existing._id, status: 'active', expiresAt: { $gt: new Date() } });
        if (held) {
          return res.status(409).json({ code: 'REDEEM_METHOD_IN_USE', heldCodes: held,
            message: `${held} student${held === 1 ? ' holds an active code' : 's hold active codes'} redeemed by ${dropped.map(m => REDEEM_LABELS[m]).join(' and ')}. You can add a method, but not remove that one while codes are active.` });
        }
      }
      body.redeemMethods = methods;
    }
    if (advancedKinds.includes(body.benefit?.kind) && (body.voucher ?? existing?.voucher)?.version !== 2) {
      return res.status(400).json({ message: 'This offer type requires a QR brand voucher.' });
    }
    if (Object.hasOwn(body, 'brandTerms') || (Object.hasOwn(body, 'brands') && existing?.brandTerms?.length)) {
      body.brandTerms = rewardRules.validateBrandTerms(Object.hasOwn(body, 'brandTerms') ? body.brandTerms : existing.brandTerms, body.brands ?? existing?.brands ?? []);
    }
    if ((body.redemptionMode || existing?.redemptionMode) === 'per_brand' &&
        (body.brands ?? existing?.brands ?? []).length < 2) {
      return res.status(400).json({ message: 'Select at least two brands for one redemption per brand.' });
    }
    return next();
  } catch (err) {
    return res.status(err instanceof TypeError ? 400 : 500).json({ message: err instanceof TypeError ? err.message : 'Could not validate reward details' });
  }
}

// GET /admin/engagement/rewards — with redeemed stats
router.get('/rewards', async (req, res) => {
  try {
    const rewards = await Reward.find({})
      .populate('brand', 'name brandName logo')
      .populate({ path: 'brands', select: 'name brandName logo', transform: (doc, id) => doc || id })
      .populate({ path: 'recipientStudent', select: 'name rollNo universityName', transform: (doc, id) => doc || id })
      .populate({ path: 'audience.students', select: 'name rollNo universityName', transform: (doc, id) => doc || id })
      .sort({ createdAt: -1 })
      .lean();

    const withStats = await Promise.all(
      rewards.map(async (r) => {
        const [redeemed, active, used, expired] = await Promise.all([
          RewardRedemption.countDocuments({ reward: r._id }),
          RewardRedemption.countDocuments({ reward: r._id, status: 'active' }),
          RewardRedemption.countDocuments({ reward: r._id, status: 'used' }),
          RewardRedemption.countDocuments({ reward: r._id, status: 'expired' }),
        ]);
        const stockLeft = r.voucher
          ? await require('../services/engagement/rewardStock').brandStockLeft(r._id, r.brands[0]?._id || r.brands[0], r.voucher.totalStock)
          : r.stock ?? null;
        return { ...r, redeemMethod: rewardRedeemMethod(r), redeemMethods: rewardRedeemMethods(r), redeemedCount: redeemed, stats: { redeemed, active, used, expired, stockLeft } };
      })
    );

    res.json(withStats);
  } catch (err) {
    console.error("[adminEngagement.routes.js]", err?.message || err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// POST /admin/engagement/rewards
router.post('/rewards', validateReward, async (req, res) => {
  try {
    const reward = await Reward.create({
      ...req.body,
      announcement: { status: req.body.active === false ? 'draft' : 'queued', recipientStudent: req.body.recipientStudent || null, audience: req.body.audience },
    });
    if (reward.voucher?.version === 2) await recordSafe('voucher.created', String(reward._id), { actor: req.userId, subject: { kind: 'Reward', id: reward._id } });
    if (reward.announcement.status === 'queued') rewardAnnouncements.kick();
    res.status(201).json(reward);
  } catch (err) {
    console.error("[adminEngagement.routes.js]", err?.message || err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// PUT /admin/engagement/rewards/:id
router.put('/rewards/:id', validateReward, async (req, res) => {
  try {
    let reward = await Reward.findByIdAndUpdate(
      req.params.id,
      { $set: req.body },
      { returnDocument: 'after', runValidators: true }
    );
    if (!reward) return res.status(404).json({ message: 'reward not found' });
    if (reward.voucher?.version === 2) await recordSafe('voucher.edited', randomUUID(), { actor: req.userId, subject: { kind: 'Reward', id: reward._id } });
    if (reward.active && reward.announcement?.status === 'draft') {
      const queued = await Reward.findOneAndUpdate(
        { _id: reward._id, active: true, 'announcement.status': 'draft', recipientStudent: reward.recipientStudent ?? null },
        { $set: { 'announcement.status': 'queued', 'announcement.recipientStudent': reward.recipientStudent ?? null, 'announcement.audience': reward.audience || null } },
        { returnDocument: 'after' }
      );
      if (queued) {
        reward = queued;
        rewardAnnouncements.kick();
      }
    }
    res.json(reward);
  } catch (err) {
    console.error("[adminEngagement.routes.js]", err?.message || err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// DELETE /admin/engagement/rewards/:id
// Blocked while students still hold usable codes for it (fix/rewards-batch-a): deleting would leave those codes with
// no reward and no refund. The admin pauses it instead (PUT active: false stops new claims; the codes keep working).
router.delete('/rewards/:id', async (req, res) => {
  try {
    if (!isObjectIdOrHexString(req.params.id)) return res.status(404).json({ message: 'reward not found' });
    const activeCodes = await RewardRedemption.countDocuments({ reward: req.params.id, status: 'active', expiresAt: { $gt: new Date() } });
    if (activeCodes > 0) {
      return res.status(409).json({
        code: 'REWARD_HAS_ACTIVE_CODES', activeCodes,
        message: `${activeCodes.toLocaleString('en-PK')} student${activeCodes === 1 ? ' still holds an active code' : 's still hold active codes'} for this reward. Pause it instead: no new claims, and their codes keep working.`,
      });
    }
    await Reward.findByIdAndDelete(req.params.id);
    res.status(204).end();
  } catch (err) {
    console.error("[adminEngagement.routes.js]", err?.message || err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// GET /admin/engagement/rewards/:id/redemptions — who redeemed it
router.get('/rewards/:id/redemptions', async (req, res) => {
  try {
    const items = await RewardRedemption.find({ reward: req.params.id })
      .sort({ createdAt: -1 })
      .limit(500)
      .populate('user', 'name email rollNo role')
      .lean();
    res.json({ items });
  } catch (err) {
    console.error("[adminEngagement.routes.js]", err?.message || err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// POST /admin/engagement/redemptions/:id/cancel — refund points
router.post('/redemptions/:id/cancel', async (req, res) => {
  try {
    const redemption = await RewardRedemption.findById(req.params.id);
    if (!redemption) return res.status(404).json({ message: 'not found' });
    if (redemption.status !== 'active') {
      return res.status(400).json({ message: `cannot cancel a ${redemption.status} redemption` });
    }

    const cancelled = await RewardRedemption.updateOne({ _id: redemption._id, status: 'active',
      ...((redemption.wallet || redemption.voucherGiftable) ? require('../services/engagement/voucherGifts').idle(new Date()) : {}),
    }, {
      $set: { status: 'cancelled', cancelledAt: new Date() }, $unset: { brandStockSlot: '', universityStockSlot: '', genderStockSlot: '' },
    });
    if (!cancelled.modifiedCount) return res.status(409).json({ message: 'This code is no longer active.' });

    if (redemption.snapshot?.voucher?.version === 2) {
      await recordSafe('voucher.revoked', String(redemption._id), { actor: req.userId, subject: { kind: 'RewardRedemption', id: redemption._id } });
      await require('../models/Notification').create({
        recipient: redemption.voucherOwner || redemption.user, type: 'System', title: 'Voucher removed',
        description: `${redemption.snapshot.title || 'Your voucher'} was removed from your rewards.`,
        metadata: { route: 'Rewards' },
      }).catch(error => console.error('[voucher revoke notification]', error.message));
    }

    const { award } = require('../services/engagement/points');
    if (redemption.costPoints > 0) await award(
      redemption.user,
      redemption.costPoints,
      'reward_refund',
      'admin',
      req.userId,
      `refund:${redemption._id}`
    );

    res.json({ ok: true, refunded: redemption.costPoints });
  } catch (err) {
    console.error("[adminEngagement.routes.js]", err?.message || err);
    res.status(500).json({ message: GENERIC_500 });
  }
});
// Phase A: the permission each admin route needs (middleware/adminAccess.js; shadow mode until adminRbacEnforce)
require("../middleware/adminAccess").applyPermissions(router, {
  "POST /test-push": "push.send",
  "POST /broadcast/app-update": "push.send",
  "POST /broadcast/freeze-reset": "push.send",
  "POST /broadcast/custom": "push.send",
  "POST /nudge/feature/:userId": "push.send",
  "POST /nudge/win-back/:userId": "push.send",
  "POST /nudge/streak/:userId": "push.send",
  "GET /nudge-targets": "students.view",
  "POST /nudge-bulk": "push.send",
  "GET /push-logs": "analytics.view",
  "GET /push-report": "analytics.view",
  "GET /metrics": "analytics.view",
  "GET /drilldown": "analytics.view",
  "GET /profiles": "students.view",
  "GET /users/:userId/ledger": "students.view",
  "GET /drops": "drops.manage",
  "POST /drops": "drops.manage",
  "PUT /drops/:dayKey": "drops.manage",
  "POST /drops/:dayKey/publish-now": "drops.manage",
  "DELETE /drops/:dayKey": "drops.manage",
  "GET /drops/:dayKey/results": "drops.manage",
  "GET /voucher-groups": "rewards.manage",
  "POST /voucher-groups": "rewards.manage",
  "PUT /voucher-groups/:id": "rewards.manage",
  "DELETE /voucher-groups/:id": "rewards.manage",
  "GET /voucher-campaigns": "rewards.manage",
  "POST /voucher-campaigns": "rewards.manage",
  "GET /voucher-campaigns/:id/report": "rewards.manage",
  "POST /voucher-campaigns/:id/review": "rewards.manage",
  "PATCH /voucher-campaigns/:id": "rewards.manage",
  "GET /reward-audience": "rewards.manage",
  "POST /reward-audience/preview": "rewards.manage",
  "GET /reward-students": "rewards.manage",
  "GET /rewards": "rewards.manage",
  "POST /rewards": "rewards.manage",
  "PUT /rewards/:id": "rewards.manage",
  "DELETE /rewards/:id": "rewards.manage",
  "GET /rewards/:id/redemptions": "rewards.manage",
  "POST /redemptions/:id/cancel": "rewards.manage",
  "POST /points/adjust": "points.award",
  "POST /badges/award": "points.award",
}, "adminEngagement.routes.js");

module.exports = router;