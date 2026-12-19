// routes/adminFeatures.routes.js — /api/admin/features: turn features on per account (brand, employer, student)
// from the admin portal. Admins only, checked against the database (never the token alone). Every change needs a
// reason and is written to AdminActionLog (feature.grant / feature.revoke / feature.reset / feature.default) in the
// same transaction as the row. No other route writes FeatureAccess or FeatureDefault, so no brand, employer or student
// can change its own features.
//
//   GET /flags                    grantable flags: label, roles, Railway state (counts only), forced on / off counts,
//                                 the student default (on / off / not set, who and why) for the flags that have one
//   GET /account/:id              per flag for one account: { killed, forced, studentDefault, defaultForRole,
//                                 fromRailway, source, effective, lastChange } (a brand: + how many students have it)
//   PUT /account/:id/:flag        { state: "on" | "off" | "default", reason }   forced on, forced off, or reset to
//                                 default (the row removed); { enabled: true / false } still works (= on / off)
//   PUT /defaults/:flag           { role: "student" | "brand" | "employee", enabled, reason }   the default for every
//                                 account of that role (on unless turned off; FeatureDefault;
//                                 resumeStudioV2, careerRatings, loyaltyV2, careerTimeline, careerMatching, surplusBoxes)
//   POST /bulk                    { flag, state | enabled, accountIds (max 500), reason }   → { changed, unchanged, skipped }
//   GET /flag/:flag               ?offset=&limit=   every account with admin access, newest first
// Replies: { success: true, data, requestId } or { success: false, error: { code, message }, requestId }.
const express = require("express");
const mongoose = require("mongoose");
const auth = require("../middleware/auth.middleware");
const User = require("../models/User");
const access = require("../services/featureAccess");
const uniRules = require("../services/universityRules"); // feat/university-rules
const appVersion = require("../services/appVersion"); // feat/app-version-policy

const router = express.Router();
const isId = (v) => mongoose.Types.ObjectId.isValid(String(v || ""));
const ok = (req, res, data) => res.status(200).json({ success: true, data, requestId: req.id || null });
const fail = (req, res, status, code, message) => res.status(status).json({ success: false, error: { code, message }, requestId: req.id || null });

async function requireAdmin(req, res, next) {
  try {
    if (req.isGuest || !isId(req.userId)) return fail(req, res, 401, "SIGN_IN", "Sign in first");
    const u = await User.findById(req.userId).select("role").lean();
    if (!require("../services/adminAccess").isAdminAccount(u)) return fail(req, res, 403, "FORBIDDEN", "Admins only");
    next();
  } catch (err) {
    console.error("[admin-features]", err.message);
    fail(req, res, 500, "SERVER_ERROR", "Something went wrong");
  }
}

const handle = (fn) => async (req, res) => {
  try {
    ok(req, res, await fn(req));
  } catch (err) {
    if (err instanceof access.FeatureAccessError) return fail(req, res, err.status, err.code, err.message);
    if (err instanceof uniRules.RuleError) return fail(req, res, err.status, err.code, err.message);
    if (err instanceof appVersion.VersionError) return fail(req, res, err.status, err.code, err.message);
    console.error("[admin-features]", err.message);
    fail(req, res, 500, "SERVER_ERROR", "Something went wrong");
  }
};

router.use(auth, requireAdmin);

router.get("/flags", handle(async () => access.flagsOverview()));

router.get("/account/:id", handle(async (req) => access.accountView(req.params.id)));

router.put("/account/:id/:flag", handle(async (req) => access.setAccess({
  adminId: req.userId, accountId: req.params.id, flag: req.params.flag,
  state: req.body?.state, enabled: req.body?.enabled, reason: req.body?.reason, requestId: req.id,
})));

router.put("/defaults/:flag", handle(async (req) => access.setDefault({
  adminId: req.userId, flag: req.params.flag, role: req.body?.role ?? "student",
  enabled: req.body?.enabled, reason: req.body?.reason, requestId: req.id,
})));

router.post("/bulk", handle(async (req) => access.bulk({
  adminId: req.userId, accountIds: req.body?.accountIds, flag: req.body?.flag,
  state: req.body?.state, enabled: req.body?.enabled, reason: req.body?.reason, requestId: req.id,
})));

router.get("/flag/:flag", handle(async (req) => access.listFlag(req.params.flag, { offset: req.query.offset, limit: req.query.limit })));

// ---------- feat/university-rules: features switched off for some universities (counts only, never a student) ----------
//   GET    /university-rules                 every rule (active first): target, universities, who / when / why, students
//   GET    /university-rules/targets         the groups (and student flags) a rule can switch off, in plain words
//   GET    /university-rules/universities?q= the picker: approved universities, and unmatched names ("merge first")
//   POST   /university-rules/preview         { target, universityIds, hideExisting } → counts, "what they will see"
//   POST   /university-rules                 { target, universityIds, hideExisting, reason } (restrict only for now)
//   DELETE /university-rules/:id             { reason } → removed: everything shows again
//   GET    /university-changes               students' changes of university waiting for an OK
//   POST   /university-changes/:id           { approve: true | false, reason }
router.get("/university-rules", handle(async () => uniRules.list()));
router.get("/university-rules/targets", handle(async () => {
  const fg = require("../utils/featureGroups");
  const flags = require("../config/featureFlags");
  return {
    groups: fg.GROUP_KEYS.map((k) => ({ key: k, label: fg.GROUPS[k].label, what: fg.GROUPS[k].what, content: fg.GROUPS[k].content, flags: fg.GROUPS[k].flags, needs: (fg.GROUPS[k].needs || []).map((n) => fg.GROUPS[n]?.label || n), confirmText: uniRules.allowConfirmText({ kind: "group", key: k }) })),
    flags: Object.keys(flags.FLAGS).filter((k) => flags.FLAGS[k].grant && flags.FLAGS[k].grant.roles.includes("student") && !fg.NEVER_FLAGS.includes(k))
      .map((k) => ({ key: k, label: flags.FLAGS[k].grant.label, groups: fg.groupsOfFlag(k) })),
  };
}));
router.get("/university-rules/universities", handle(async (req) => {
  const University = require("../models/University");
  const q = String(req.query.q || "").trim().slice(0, 80);
  if (q.length < 2) return [];
  const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  const rows = await University.find({ $or: [{ name: re }, { aliases: re }], mergedInto: null, status: { $ne: "hidden" } }).select("name status city studentCount").sort({ status: 1, name: 1 }).limit(25).lean();
  return rows.map((u) => ({ id: String(u._id), name: u.name, city: u.city || "", students: u.studentCount || 0, approved: u.status === "approved", mergeFirst: u.status !== "approved" }));
}));
router.post("/university-rules/preview", handle(async (req) => uniRules.preview({ target: req.body?.target, universityIds: req.body?.universityIds, hideExisting: req.body?.hideExisting, effect: req.body?.effect || "restrict" })));
router.post("/university-rules", handle(async (req) => uniRules.create({
  adminId: req.userId, target: req.body?.target, universityIds: req.body?.universityIds, effect: req.body?.effect || "restrict",
  hideExisting: req.body?.hideExisting, reason: req.body?.reason, confirm: req.body?.confirm, requestId: req.id,
})));
// feat/app-version-policy: the lowest app version allowed and the one recommended (the app's update screen / banner)
router.get("/app-version", handle(async () => appVersion.policy({ fresh: true })));
router.put("/app-version", handle(async (req) => appVersion.update({
  minimum: req.body?.minimum, recommended: req.body?.recommended, message: req.body?.message, reason: req.body?.reason,
}, req.userId)));
router.delete("/university-rules/:id", handle(async (req) => uniRules.remove({ adminId: req.userId, id: req.params.id, reason: req.body?.reason, requestId: req.id })));
router.get("/university-changes", handle(async () => require("../services/universityChangeLock").pending()));
router.post("/university-changes/:id", handle(async (req) => require("../services/universityChangeLock").decide({
  adminId: req.userId, id: req.params.id, approve: req.body?.approve === true, reason: req.body?.reason, requestId: req.id,
})));

// Phase A: the permission each admin route needs (middleware/adminAccess.js; shadow mode until adminRbacEnforce)
require("../middleware/adminAccess").applyPermissions(router, {
  "GET /flags": "features.manage",
  "GET /account/:id": "features.manage",
  "PUT /account/:id/:flag": "features.manage",
  "PUT /defaults/:flag": "features.manage",
  "POST /bulk": "features.manage",
  "GET /flag/:flag": "features.manage",
  "GET /university-rules": "features.manage",
  "GET /university-rules/targets": "features.manage",
  "GET /university-rules/universities": "features.manage",
  "POST /university-rules/preview": "features.manage",
  "POST /university-rules": "features.manage",
  "GET /app-version": "features.manage",
  "PUT /app-version": "features.manage",
  "DELETE /university-rules/:id": "features.manage",
  "GET /university-changes": "features.manage",
  "POST /university-changes/:id": "features.manage",
}, "adminFeatures.routes.js");

module.exports = router;
