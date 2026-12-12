// utils/userRateLimit.js
// Per-user limits for expensive reads: Resume Studio PDFs (each one is rendered on the server) and the
// business analytics pages (each one scans many records). Put the limiter after the route's own sign-in and
// role checks, so it counts signed-in users only, keyed by their id.
//
//   perUser("resume_pdf", { max: 30, windowMin: 10 })
//     RATE_LIMIT_RESUME_PDF_MAX         requests per user per window (read on every request: a Railway
//                                       variable change applies after the restart, no code change)
//     RATE_LIMIT_RESUME_PDF_WINDOW_MIN  the window in minutes (read once at start)
//   A missing or unreadable value uses the default. Over the limit: 429 RATE_LIMITED with Retry-After.
//
// Counts are kept in this server's memory: with more than one instance, each counts on its own (the
// effective limit is max x instances), and a restart starts the counts again.
const { rateLimit } = require("express-rate-limit");

const LIMITS = {
  resume_pdf: { max: 30, windowMin: 10 }, // draft previews, approved exports, the employer's snapshot PDF
  analytics: { max: 60, windowMin: 10 }, // /api/analytics/*
  funnel_events: { max: 120, windowMin: 10 }, // upgrade v2 funnel events on POST /api/engagement/events
  confession_post: { max: 5, windowMin: 60 }, // new confessions (flag confessionSafety, plan P4-1)
  confession_comment: { max: 30, windowMin: 60 }, // confession comments (flag confessionSafety)
  confession_report: { max: 20, windowMin: 60 }, // confession / comment reports (flag confessionSafety)
  confession_precheck: { max: 60, windowMin: 60 }, // the text check before an image upload (flag confessionSafety)
  crew_apply: { max: 5, windowMin: 60 }, // ambassador applications (plan P2-3, flag ambassadorV2)
  crew_moment: { max: 10, windowMin: 60 }, // campus moments (plan P2-5, flag ambassadorV2)
  resume_ai: { max: 120, windowMin: 60 }, // the builder's AI helpers (enhance-text, suggest-skills; P3 #7: generous)
};

// resume coach v3 (owner, 13 Dec): inside resume_ai, the calls on the bigger coach model (rewrite, summary, probe) are
// also capped per user per day (Karachi day). Over the cap the coach uses fixed questions and the small model.
//   RATE_LIMIT_RESUME_AI_COACH_DAY_MAX   coach-model calls per user per day (default 40; read on every call)
// Counted in this server's memory, like the limits above.
const COACH_DAY_DEFAULT = 40;
const coachDay = new Map(); // userId → { day, n }
const karachiDay = (now = Date.now()) => new Date(now + 5 * 3600 * 1000).toISOString().slice(0, 10);
const coachModelBudget = {
  max: () => Math.floor(positive(process.env.RATE_LIMIT_RESUME_AI_COACH_DAY_MAX, COACH_DAY_DEFAULT)),
  /** one coach-model call for this user: true if allowed (and counted), false when the day's cap is reached */
  take(userId, now = Date.now()) {
    if (!userId) return false;
    const day = karachiDay(now);
    const k = String(userId);
    const cur = coachDay.get(k);
    const rec = cur && cur.day === day ? cur : { day, n: 0 };
    if (rec.n >= coachModelBudget.max()) { coachDay.set(k, rec); return false; }
    rec.n += 1;
    coachDay.set(k, rec);
    if (coachDay.size > 50000) coachDay.delete(coachDay.keys().next().value);
    return true;
  },
  used: (userId, now = Date.now()) => { const rec = coachDay.get(String(userId)); return rec && rec.day === karachiDay(now) ? rec.n : 0; },
  _reset: () => coachDay.clear(),
};

const envKey = (name, part) => `RATE_LIMIT_${name.toUpperCase()}_${part}`;
const positive = (raw, fallback) => {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
const settings = (name) => {
  const d = LIMITS[name];
  if (!d) throw new Error(`unknown rate limit: ${name}`);
  return { max: Math.floor(positive(process.env[envKey(name, "MAX")], d.max)), windowMin: positive(process.env[envKey(name, "WINDOW_MIN")], d.windowMin) };
};

function perUser(name) {
  const windowMs = Math.round(settings(name).windowMin * 60 * 1000);
  return rateLimit({
    windowMs,
    limit: () => settings(name).max,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    keyGenerator: (req) => `${name}:${req.userId}`,
    handler: (req, res) => {
      const reset = req.rateLimit?.resetTime ? new Date(req.rateLimit.resetTime).getTime() : Date.now() + windowMs;
      const retryAfterSeconds = Math.max(1, Math.ceil((reset - Date.now()) / 1000));
      res.setHeader("Retry-After", String(retryAfterSeconds));
      res.status(429).json({
        success: false,
        error: { code: "RATE_LIMITED", message: `Too many requests. Try again in ${Math.ceil(retryAfterSeconds / 60)} minute(s).`, retryAfterSeconds },
        requestId: req.id || null,
      });
    },
  });
}

module.exports = { perUser, settings, LIMITS, coachModelBudget };
