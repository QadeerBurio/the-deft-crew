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
  crew_popup: { max: 20, windowMin: 60 }, // the new-student ambassador popup events (feat/ambassador-popup)
  resume_ai: { max: 120, windowMin: 60 }, // the builder's AI helpers (enhance-text, suggest-skills; P3 #7: generous)
  resume_quality: { max: 240, windowMin: 60 }, // coach v3: GET /api/resume/ai/quality (the builder asks after edits)
};

// Daily caps on paid AI calls (coach v3; owner, 13 Dec), per user per Karachi day, counted in Mongo (models/AiDayUsage)
// so every server instance shares them and a restart doesn't reset them:
//   coachModelBudget  calls on the bigger coach model (rewrite, summary, probe); over the cap: fixed questions and the
//                     small model.  RATE_LIMIT_RESUME_AI_COACH_DAY_MAX (default 40)
//   spellBudget       AI spelling checks of resume text; over the cap: the offline spelling list only.
//                     RATE_LIMIT_RESUME_SPELL_DAY_MAX (default 60)
// The max is read on every call (a Railway change applies after the restart). take() counts one call atomically (only
// while the count is under the max, so two calls at once can't pass it) and answers false when the day is used up,
// for a call without a user, or when the count can't be read (the cheaper path is taken; logged by error name only).
const karachiDay = (now = Date.now()) => new Date(now + 5 * 3600 * 1000).toISOString().slice(0, 10);
function dayBudget(kind, envName, fallback) {
  const model = () => require("../models/AiDayUsage");
  const max = () => Math.floor(positive(process.env[envName], fallback));
  return {
    kind,
    max,
    /** one call for this user: true if allowed (and counted), false when the day's cap is reached */
    async take(userId, now = Date.now()) {
      if (!userId) return false;
      const day = karachiDay(now);
      const user = String(userId);
      // the day's row ends 2 days after the Karachi day it counts
      const expiresAt = new Date(Date.parse(`${day}T00:00:00+05:00`) + 3 * 24 * 3600 * 1000);
      try {
        await model().updateOne({ user, kind, day, n: { $lt: max() } }, { $inc: { n: 1 }, $setOnInsert: { expiresAt } }, { upsert: true });
        return true;
      } catch (e) {
        if (e && e.code === 11000) return false; // the row exists and is at the max: the upsert's insert collides
        console.warn(`[ai-budget] ${kind}: count unavailable (${(e && e.name) || "Error"}), using the cheaper path`);
        return false;
      }
    },
    /** calls taken today (0 when unknown) */
    async used(userId, now = Date.now()) {
      if (!userId) return 0;
      try {
        const row = await model().findOne({ user: String(userId), kind, day: karachiDay(now) }).lean();
        return row ? row.n || 0 : 0;
      } catch (e) { return 0; }
    },
  };
}
const coachModelBudget = dayBudget("coach", "RATE_LIMIT_RESUME_AI_COACH_DAY_MAX", 40);
const spellBudget = dayBudget("spell", "RATE_LIMIT_RESUME_SPELL_DAY_MAX", 60);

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

module.exports = { perUser, settings, LIMITS, coachModelBudget, spellBudget, dayBudget, karachiDay };
