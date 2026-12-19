// routes/appFlags.routes.js
// Switches the app reads (config/featureFlags.js; Railway variables, no app update to change one).
//
//   GET /api/app/flags    → { metaEvents: boolean }   public, no sign-in: the flags as for nobody in
//                           particular (a percentage or role rule counts as off)
//   GET /api/app/flags/me → { metaEvents: boolean }   the same flags for whoever is signed in (a guest
//                           has role "guest" and no id), so a flag can reach some users first
//
// metaEvents: Meta App Events in the app (still only after the student allows it in the app). Off
// unless FLAG_META_EVENTS (or the older META_EVENTS_ENABLED) switches it on, so a missing or
// mistyped variable keeps Meta off.

const express = require('express');
const auth = require('../middleware/auth.middleware');
const { clientFlags, publicFlags } = require('../config/featureFlags');

const router = express.Router();

router.get('/flags', (req, res) => {
  // short cache: a switch-off reaches phones within minutes
  res.set('Cache-Control', 'public, max-age=60');
  res.json(publicFlags());
});

router.get('/flags/me', auth, (req, res) => {
  // per user: never cached by a shared cache
  res.set('Cache-Control', 'private, no-store');
  const user = req.isGuest ? { role: 'guest' } : { id: String(req.userId), role: req.userRole };
  // feat/university-rules: campusOff_<group> is true only when a university rule switches that group off for this
  // student (missing = available, so an older server or a guest never hides anything)
  const campus = {};
  if (user.id) for (const g of require('../utils/featureGroups').GROUP_KEYS) if (require('../services/universityRules').groupOff(g, user.id)) campus[`campusOff_${g}`] = true;
  res.json({ ...clientFlags(user), ...campus });
});

// ---------- app version policy (feat/app-version-policy) ----------
// GET /api/app/version-policy → { minimum, recommended, message, stores: { android, ios }, updatedAt }   public
// The app shows "update required" below minimum and a banner below recommended (empty: nothing).
router.get('/version-policy', async (req, res) => {
  try {
    res.set('Cache-Control', 'public, max-age=60');
    res.json(await require('../services/appVersion').policy());
  } catch (err) {
    console.error('[app/version-policy]', err?.message || err);
    // never block the app on a server problem: no policy = no screen, no banner
    res.json({ minimum: '', recommended: '', message: '', stores: require('../services/appVersion').STORES, updatedAt: null });
  }
});

// ---------- which builds carry the Meta IDs (chore/meta-build-guard) ----------
//   POST /api/app/meta-build  { platform: ios|android, appVersion: "1.2.1", build: "89", enabled: boolean }
//        public (the app reports at first launch, before anyone signs in), once per build per install; nothing
//        about the user or the device. 204. At most 20 reports per address per hour.
//   GET  /api/app/meta-builds  admin: the builds seen, newest first, and the ones reporting Meta off
const { rateLimit } = require('express-rate-limit');
const MetaBuildReport = require('../models/MetaBuildReport');
const User = require('../models/User');
const { clientIp } = require('../services/loginGuard');

const reportLimit = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req) => `meta-build:${clientIp(req)}`,
  validate: false, // the key is our own (last X-Forwarded-For entry), not req.ip
  handler: (req, res) => res.status(429).json({ code: 'RATE_LIMITED', message: 'Too many reports' }),
});

router.post('/meta-build', reportLimit, async (req, res) => {
  try {
    const b = req.body || {};
    const platform = String(b.platform || '');
    const appVersion = String(b.appVersion || '');
    const build = String(b.build ?? '');
    if (!['ios', 'android'].includes(platform) || !/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(appVersion) || !/^\d{1,9}$/.test(build) || typeof b.enabled !== 'boolean') {
      return res.status(400).json({ code: 'INVALID_REPORT', message: 'platform, appVersion (x.y.z), build (digits) and enabled (true/false)' });
    }
    const now = new Date();
    await MetaBuildReport.updateOne(
      { platform, appVersion, build, enabled: b.enabled },
      { $inc: { count: 1 }, $set: { lastAt: now }, $setOnInsert: { firstAt: now } },
      { upsert: true }
    );
    res.status(204).end();
  } catch (err) {
    if (err?.code === 11000) return res.status(204).end(); // two first reports at once: the other one counted
    console.error('[meta-build] report failed:', err.message);
    res.status(500).json({ code: 'SERVER_ERROR', message: 'Something went wrong' });
  }
});

router.get('/meta-builds', auth, async (req, res) => {
  try {
    if (req.isGuest) return res.status(401).json({ message: 'Sign in first' });
    const me = await User.findById(req.userId).select('role').lean();
    if (!(await require("../services/adminAccess").allowedFor(req.userId, "features.manage", "GET /api/app/meta-builds"))) return res.status(403).json({ message: 'Admin access required' });
    const rows = await MetaBuildReport.find({}).sort({ lastAt: -1 }).limit(200).lean();
    const builds = rows.map((r) => ({ platform: r.platform, appVersion: r.appVersion, build: r.build, enabled: r.enabled, installs: r.count, firstAt: r.firstAt, lastAt: r.lastAt }));
    res.set('Cache-Control', 'private, no-store');
    res.json({ builds, metaOff: builds.filter((b) => !b.enabled) });
  } catch (err) {
    console.error('[meta-build] list failed:', err.message);
    res.status(500).json({ message: 'Something went wrong' });
  }
});

// ---------- the Meta consent sheet A/B test (feat/meta-sheet-ab, flag metaSheetEarlyV1) ----------
//   POST /api/app/meta-sheet  { event: "shown" | "yes" | "not_now" }  a signed-in student with the flag on, in the test
//        (the app sends it only for an account that signed up on that phone). The group comes from the account id
//        (services/metaSheetAb.js), never from the app. One row per student: "shown" once, the first answer wins.
//        204; the flag off for this student: 204 and nothing stored. Nothing here goes to Meta.
//   GET  /api/app/meta-sheet/results  admin (features.manage): counts per group only, no ids:
//        { flag, groups: { A: { shown, yes, notNow, noAnswer, yesRate }, B: { … } } }  (yesRate: yes / shown, or null)
const MetaSheetAb = require('../models/MetaSheetAb');
const metaSheetAb = require('../services/metaSheetAb');
const { isEnabled } = require('../config/featureFlags');

const sheetLimit = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 30,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req) => `meta-sheet:${clientIp(req)}`,
  validate: false,
  handler: (req, res) => res.status(429).json({ code: 'RATE_LIMITED', message: 'Too many reports' }),
});

router.post('/meta-sheet', sheetLimit, auth, async (req, res) => {
  try {
    if (req.isGuest || !req.userId) return res.status(401).json({ message: 'Sign in first' });
    const event = String(req.body?.event || '');
    if (!metaSheetAb.EVENTS.includes(event)) return res.status(400).json({ code: 'INVALID_EVENT', message: 'event: shown, yes or not_now' });
    if ((req.userRole || 'student') !== 'student') return res.status(204).end(); // students only
    if (!isEnabled(metaSheetAb.FLAG, { id: String(req.userId), role: 'student' })) return res.status(204).end(); // flag off: nothing
    const now = new Date();
    const group = metaSheetAb.groupOf(req.userId);
    // one row per student; an answer that arrives before "shown" still counts as shown
    await MetaSheetAb.updateOne({ user: req.userId }, { $setOnInsert: { user: req.userId, group, shownAt: now } }, { upsert: true });
    if (event !== 'shown') await MetaSheetAb.updateOne({ user: req.userId, answer: null }, { $set: { answer: event, answeredAt: now } });
    res.status(204).end();
  } catch (err) {
    if (err?.code === 11000) return res.status(204).end(); // two first reports at once: the other one made the row
    console.error('[meta-sheet] report failed:', err.message);
    res.status(500).json({ code: 'SERVER_ERROR', message: 'Something went wrong' });
  }
});

router.get('/meta-sheet/results', auth, async (req, res) => {
  try {
    if (req.isGuest) return res.status(401).json({ message: 'Sign in first' });
    if (!(await require("../services/adminAccess").allowedFor(req.userId, "features.manage", "GET /api/app/meta-sheet/results"))) return res.status(403).json({ message: 'Admin access required' });
    // counts only (six counts on an indexed collection: one row per student shown the sheet)
    const groups = {};
    for (const g of ['A', 'B']) {
      const [shown, yes, notNow] = await Promise.all([
        MetaSheetAb.countDocuments({ group: g }),
        MetaSheetAb.countDocuments({ group: g, answer: 'yes' }),
        MetaSheetAb.countDocuments({ group: g, answer: 'not_now' }),
      ]);
      groups[g] = { shown, yes, notNow, noAnswer: Math.max(0, shown - yes - notNow), yesRate: shown ? yes / shown : null };
    }
    res.set('Cache-Control', 'private, no-store');
    res.json({ flag: metaSheetAb.FLAG, groups });
  } catch (err) {
    console.error('[meta-sheet] results failed:', err.message);
    res.status(500).json({ message: 'Something went wrong' });
  }
});

// Phase A: the permission each admin route needs (middleware/adminAccess.js; shadow mode until adminRbacEnforce).
// { inline }: an own-or-admin route; its handler checks the permission itself.
require("../middleware/adminAccess").applyPermissions(router, {
  "GET /meta-builds": "features.manage",
  "GET /meta-sheet/results": "features.manage",
}, "appFlags.routes.js");

module.exports = router;
