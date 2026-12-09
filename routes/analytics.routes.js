// routes/analytics.routes.js — /api/analytics (services/analytics/businessAnalytics.js). Read-only figures from
// authoritative records, for admins, brands and employers only (students get nothing new; no flag needed).
//   GET /admin/overview?from&to    admin: discounts, loyalty, Surprise Box, hiring, employers
//   GET /admin/metrics?preset|from&to  admin: the metrics + overview pages (Karachi days, vs previous period)
//   GET /admin/resume-metrics      admin: resume templates, applications, interviews, hires, public pages (P3d)
//   GET /admin/app-growth?preset|from&to  admin: downloads, uninstalls, funnel, accounts, active, features (feat/app-growth)
//   GET /admin/breakdown?by=university|city|campus_city&preset|from&to[&university=&city=]  admin: students and feature
//                                  use by university / city (feat/admin-breakdown; read only, cached 60 s)
//   /admin/metrics also takes ?university= / ?city= (every student figure narrowed to those students)
//   GET /brands/me?from&to         brand: its own redemptions, repeat customers, loyalty, Surprise Box
//   GET /employers/me?from&to      employer: its own hiring funnel (+ First Hire Free summary when piloted)
// Each is limited per user (RATE_LIMIT_ANALYTICS_MAX / _WINDOW_MIN, default 60 per 10 minutes): 429 RATE_LIMITED.
// Replies: { success: true, data, requestId } or { success: false, error: { code, message }, requestId }.
const express = require("express");
const mongoose = require("mongoose");
const auth = require("../middleware/auth.middleware");
const User = require("../models/User");
const analytics = require("../services/analytics/businessAnalytics");

const router = express.Router();
const limit = require("../utils/userRateLimit").perUser("analytics");
const ok = (req, res, data) => res.json({ success: true, data, requestId: req.id || null });
const fail = (req, res, status, code, message) => res.status(status).json({ success: false, error: { code, message }, requestId: req.id || null });
const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (err.status && err.code) return fail(req, res, err.status, err.code, err.message);
    console.error("[analytics]", err?.message);
    return fail(req, res, 500, "SERVER_ERROR", "Something went wrong");
  }
};
const role = (r) => async (req, res, next) => {
  if (req.isGuest || !mongoose.Types.ObjectId.isValid(String(req.userId || ""))) return fail(req, res, 401, "SIGN_IN", "Sign in first");
  const u = await User.findById(req.userId).select("role").lean();
  if (!u || u.role !== r) return fail(req, res, 403, "FORBIDDEN", "Not allowed for your account");
  next();
};

const publicChat = require("../services/analytics/publicChat");
const { rateLimit } = require("express-rate-limit");
const { clientIp } = require("../services/loginGuard");
const chatLimit = rateLimit({
  windowMs: 60_000, limit: 60, standardHeaders: "draft-7", legacyHeaders: false,
  keyGenerator: (req) => clientIp(req), validate: false,
});
router.post("/public-chat", chatLimit, handle(async (req, res) => {
  const fields = publicChat.eventFields(req.body);
  if (!fields) return fail(req, res, 400, "INVALID_CHAT_EVENT", "Invalid chatbot usage event.");
  await publicChat.record(fields);
  return res.status(204).end();
}));
router.get("/admin/public-chat", auth, role("admin"), limit, handle(async (req, res) => {
  const access = require("../services/adminAccess");
  if (!access.has(await access.callerOf(req), "analytics.view")) return fail(req, res, 403, "FORBIDDEN", "Analytics access is required.");
  ok(req, res, await publicChat.report(req.query.preset));
}));

router.get("/admin/overview", auth, role("admin"), limit, handle(async (req, res) => ok(req, res, await analytics.adminOverview(req.query))));
// the metrics and overview pages (one calculation: services/analytics/adminMetrics.js)
router.get("/admin/metrics", auth, role("admin"), limit, handle(async (req, res) => ok(req, res, await require("../services/analytics/adminMetrics").adminMetrics(req.query))));
// P3d: the resume metrics table (templates, applications with "my tdc resume", interviews, hires, public pages)
router.get("/admin/resume-metrics", auth, role("admin"), limit, handle(async (req, res) => ok(req, res, await require("../services/analytics/resumeMetrics").resumeMetrics())));
// feat/app-growth: the app growth page (services/analytics/appGrowth.js; read only)
router.get("/admin/app-growth", auth, role("admin"), limit, handle(async (req, res) => ok(req, res, await require("../services/analytics/appGrowth").appGrowth(req.query))));
// feat/admin-breakdown: students and feature use by university / city (services/analytics/breakdown.js; read only)
router.get("/admin/breakdown", auth, role("admin"), limit, handle(async (req, res) => ok(req, res, await require("../services/analytics/breakdown").breakdown(req.query))));
router.get("/brands/me", auth, role("brand"), limit, handle(async (req, res) => ok(req, res, await analytics.brandInsights(req.userId, req.query))));
router.get("/employers/me", auth, role("employee"), limit, handle(async (req, res) => {
  ok(req, res, await analytics.employerResults(req.userId, req.query, { trialService: require("../services/career/trialService") }));
}));

// Phase A: the permission each admin route needs (middleware/adminAccess.js; shadow mode until adminRbacEnforce).
// { inline }: an own-or-admin route; its handler checks the permission itself.
require("../middleware/adminAccess").applyPermissions(router, {
  "GET /admin/overview": "analytics.view",
  "GET /admin/metrics": "analytics.view",
  "GET /admin/resume-metrics": "analytics.view",
  "GET /admin/app-growth": "analytics.view",
  "GET /admin/breakdown": "analytics.view",
  "GET /admin/public-chat": "analytics.view", // (e964ee42; the handler checks it too) every admin route has a permission
}, "analytics.routes.js");

module.exports = router;
