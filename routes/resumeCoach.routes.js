// routes/resumeCoach.routes.js
// Plan P3-4b, mounted at /api/resume/ai (flags resumeV2 + resumeCoach per student; off: 404, as if absent):
//   POST /coach       { action, facts }        → { suggestions, usedFacts, questions, ... }  (services/resumeCoach.js)
//   POST /check       { field, text, current } → { issues }       live checks for one field (spelling cached by text)
//   POST /autofix     { resumeId }             → { changes, patch } "fix everything", previewed; the app saves the patch
//   POST /transcribe  multipart "audio" (≤ 60 s, ≤ 2 MB)  → { text }  speak mode (also needs resumeSpeak); never stored
//   resume full fix, "build it by chatting" (services/resumeChat.js), saved per resume on the server:
//   GET  /chat/:resumeId?topic=&alt=   → { all (the conversation so far), messages, suggestions, state, gaps, done }
//   POST /chat/:resumeId        { text }               → the new messages (cards for what was added), suggestions, gaps
//   POST /chat/:resumeId/keep   { entryId, lines, kind } → lines written to that entry (by id), the next question
//   POST /chat/:resumeId/next                          → done with the suggestions: the next question
//   coach v3 (resumeCoachV3 on AND the app sends X-Resume-Client: coach-v3, round 2): the chat answers carry quality
//   (resumeQualityV3), V3 gaps and suggestions.cards (before / after). Without the header (older apps) the chat is
//   exactly V2, even with the flag on: old phones stay on V2 until they get the update.
//   GET /quality/:resumeId → { score, label, parts, caps, recruiterFlags, spelling } (same gate; its own limit,
//   resume_quality 240 / hour; spelling: the cached AI spelling of the resume text, the builder scores with it too)
// The other routes share the per-user limit resume_ai with the builder's other AI helpers. English only.
const express = require("express");
const multer = require("multer");
const auth = require("../middleware/auth.middleware");
const { perUser } = require("../utils/userRateLimit");
const { isEnabled } = require("../config/featureFlags");
const coach = require("../services/resumeCoach");
const chat = require("../services/resumeChat");

const router = express.Router();
const isId = (v) => /^[0-9a-f]{24}$/i.test(String(v || ""));
const fail = (res, status, code, message) => res.status(status).json({ success: false, code, message, error: message });
const on = (name, req) => isEnabled(name, { id: String(req.userId), role: req.userRole || "student" });
const gate = (...names) => (req, res, next) => {
  if (req.isGuest || !isId(req.userId)) return fail(res, 401, "SIGN_IN", "sign in first");
  return names.every((n) => on(n, req)) ? next() : fail(res, 404, "NOT_FOUND", "not found");
};
const handle = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (e) {
    if (e instanceof coach.CoachError || e instanceof chat.ChatError) return fail(res, e.status, e.code, e.message);
    console.error("[resume-coach]", e.message);
    return fail(res, 502, "AI_UNAVAILABLE", "the coach couldn't help right now. try again in a moment.");
  }
};
const limit = perUser("resume_ai");
const COACH = [auth, gate("resumeV2", "resumeCoach")];
// the new app says it can show the v3 chat (before / after cards, the V3 score): X-Resume-Client: coach-v3
const V3_CLIENT = "coach-v3";
const v3Client = (req) => String(req.get("x-resume-client") || "").toLowerCase().split(/[\s,]+/).includes(V3_CLIENT);
const v3For = (req) => v3Client(req) && on("resumeCoachV3", req);
const ctxOf = (req) => ({ v3: v3For(req) });

router.post("/coach", ...COACH, limit, handle(async (req, res) => res.json({ success: true, data: await coach.coach(req.body || {}) })));
router.post("/check", ...COACH, limit, handle(async (req, res) => {
  const { field, text, current } = req.body || {};
  if (!["bullet", "summary", "title", "email", "phone", "linkedin"].includes(field)) return fail(res, 400, "BAD_FIELD", "field: bullet | summary | title | email | phone | linkedin");
  res.json({ success: true, data: await coach.check({ field, text, current: !!current, userId: String(req.userId) }) });
}));
router.post("/autofix", ...COACH, limit, handle(async (req, res) => {
  const id = req.body?.resumeId;
  if (!isId(id)) return fail(res, 400, "BAD_ID", "resumeId required");
  const resume = await require("../models/Resume").findOne({ _id: id, user: req.userId }).lean();
  if (!resume) return fail(res, 404, "NOT_FOUND", "resume not found");
  res.json({ success: true, data: coach.autofix(resume) });
}));

// resume full fix: the chat interview (its AI calls share resume_ai like every other coach call)
const TOPIC = /^[a-z_]{1,40}$/;
router.get("/chat/:resumeId", ...COACH, handle(async (req, res) => {
  if (!isId(req.params.resumeId)) return fail(res, 400, "BAD_ID", "resumeId required");
  const topic = TOPIC.test(String(req.query.topic || "")) ? String(req.query.topic) : null;
  res.json({ success: true, data: await chat.start(req.userId, req.params.resumeId, { topic, entryId: isId(req.query.entryId) ? req.query.entryId : null, alt: req.query.alt === "1" || req.query.alt === "true", review: req.query.review === "1" }, ctxOf(req)) });
}));
router.post("/chat/:resumeId", ...COACH, limit, handle(async (req, res) => {
  if (!isId(req.params.resumeId)) return fail(res, 400, "BAD_ID", "resumeId required");
  res.json({ success: true, data: await chat.say(req.userId, req.params.resumeId, typeof req.body?.text === "string" ? req.body.text : "", ctxOf(req)) });
}));
router.post("/chat/:resumeId/keep", ...COACH, handle(async (req, res) => {
  if (!isId(req.params.resumeId)) return fail(res, 400, "BAD_ID", "resumeId required");
  const { entryId, lines, originals, kind } = req.body || {};
  if (entryId != null && !isId(entryId)) return fail(res, 400, "BAD_ID", "entryId");
  res.json({ success: true, data: await chat.keep(req.userId, req.params.resumeId, { entryId, lines: Array.isArray(lines) ? lines : [], originals, kind: kind === "summary" ? "summary" : undefined }, ctxOf(req)) });
}));
router.post("/chat/:resumeId/next", ...COACH, handle(async (req, res) => {
  if (!isId(req.params.resumeId)) return fail(res, 400, "BAD_ID", "resumeId required");
  res.json({ success: true, data: await chat.next(req.userId, req.params.resumeId, ctxOf(req)) });
}));

// coach v3: the recruiter-style score of one resume (resumeQualityV3; V2 stays resume.strength for older apps). The
// spelling is the cached AI check of the resume text (one call per new text, capped per user per day; offline list
// only over the cap or when the AI is down); the result is also stored on resume.quality.
const v3Gate = (req, res, next) => (v3Client(req) ? next() : fail(res, 404, "NOT_FOUND", "not found"));
router.get("/quality/:resumeId", auth, gate("resumeV2", "resumeCoach", "resumeCoachV3"), v3Gate, perUser("resume_quality"), handle(async (req, res) => {
  if (!isId(req.params.resumeId)) return fail(res, 400, "BAD_ID", "resumeId required");
  const Resume = require("../models/Resume");
  const doc = await Resume.findOne({ _id: req.params.resumeId, user: req.userId });
  if (!doc) return fail(res, 404, "NOT_FOUND", "resume not found");
  const plain = JSON.parse(JSON.stringify(doc.toObject()));
  const { resumeQualityV3, spellingText } = require("../utils/resumeQualityV3");
  const spelling = await coach.spelling(spellingText(plain), { userId: String(req.userId) });
  const page = (Resume.strengthNow(doc).sections || []).find((s) => s.key === "page");
  const { allFlags, ...q } = resumeQualityV3(plain, { pageGot: page ? page.got : 0, spelling });
  await Resume.updateOne({ _id: doc._id, user: req.userId }, { $set: { quality: require("../services/resumeChatV3").storedQuality(q) } });
  res.json({ success: true, data: { ...q, spelling } });
}));

const audio = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024, files: 1 } }).single("audio");
router.post("/transcribe", auth, gate("resumeV2", "resumeSpeak"), limit, (req, res, next) => audio(req, res, (err) => (err ? fail(res, 413, "TOO_LONG", "keep it under a minute.") : next())), handle(async (req, res) => {
  const seconds = Number(req.body?.seconds);
  if (Number.isFinite(seconds) && seconds > 60) return fail(res, 413, "TOO_LONG", "keep it under a minute.");
  const out = await coach.transcribe(req.file?.buffer, req.file?.mimetype || "audio/m4a");
  res.json({ success: true, data: out }); // the audio was only in memory; nothing is kept
}));

module.exports = router;
