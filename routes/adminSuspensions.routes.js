// routes/adminSuspensions.routes.js (feat/account-suspension)
// Admins with students.suspend ("suspend accounts (students, brands, employers)"): suspend, extend, lift; the
// Suspended accounts page; appeals. Every change goes through services/suspension.js (history, action log, caches).
//   GET  /api/admin/suspensions/meta                       durations, reasons, whether enforcement is configured
//   GET  /api/admin/suspensions?role=&code=&permanent=yes|no&appeals=waiting&q=&page=&pageSize=
//                                                          accounts suspended now (an older "banned" = permanently)
//   GET  /api/admin/suspensions/users/:id                  one account: current suspension, history, appeals
//   POST /api/admin/suspensions/users/:id/suspend          { duration, date?, code, note, notify? }
//   POST /api/admin/suspensions/users/:id/extend           { duration, date?, code?, note }
//   POST /api/admin/suspensions/users/:id/lift             { note }
//   GET  /api/admin/suspensions/appeals?status=open|lifted|kept|all
//   POST /api/admin/suspensions/appeals/:id/decide         { decision: lift | keep, reply }
// Never an admin account, never yourself (409 / 400 with a code the portal shows).
const express = require("express");
const mongoose = require("mongoose");
const auth = require("../middleware/auth.middleware");
const User = require("../models/User");
const AccountAppeal = require("../models/AccountAppeal");
const suspension = require("../services/suspension");
const accountStatus = require("../services/accountStatus");
const flags = require("../config/featureFlags");

const router = express.Router();
const PERMISSION = "students.suspend";
const fail = (res, status, code, message) => res.status(status).json({ code, message, error: message });
const requireSuspendAdmin = async (req, res, next) => {
  if (req.isGuest) return fail(res, 401, "SIGNED_OUT", "Sign in to continue.");
  const where = `${req.method} /api/admin/suspensions${req.route?.path || ""}`;
  if (!(await require("../services/adminAccess").allowedFor(req.userId, PERMISSION, where))) return fail(res, 403, "ADMIN_PERMISSION_REQUIRED", "Only admins who can suspend accounts.");
  next();
};
const handle = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (err) {
    if (err instanceof suspension.SuspensionError) return fail(res, err.status, err.code, err.message);
    console.error("[admin-suspensions]", err?.message || err);
    fail(res, 500, "SERVER_ERROR", "Something went wrong. Please try again.");
  }
};
const ctxOf = (req) => ({ adminId: req.userId, io: req.app.get("io"), requestId: req.id || req.get?.("x-request-id") || "" });
const isId = (v) => mongoose.Types.ObjectId.isValid(String(v || "")) && /^[0-9a-f]{24}$/i.test(String(v));
const display = (u) => (u ? u.brandName || u.companyName || u.name || "" : "");
const roleWord = (r) => suspension.ROLE_WORD[r] || r;
const enforcedFor = (u) => flags.isEnabled("accountStatusEnforce", { id: String(u._id), role: u.role });

const REASON_LABELS = { spam: "spam", fake_account: "fake account", code_misuse: "code misuse", abuse: "abuse", other: "other" };

function current(u, now = new Date()) {
  if (!suspension.suspendedNow(u, now)) return null;
  const until = u.accountStatus === "banned" || !u.suspensionExpiry ? null : new Date(u.suspensionExpiry);
  return {
    status: u.accountStatus,
    permanent: !until,
    until,
    untilText: until ? accountStatus.karachiText(until) : null,
    code: u.suspension?.code || null,
    reason: u.suspension?.code ? accountStatus.REASONS[u.suspension.code] : u.suspensionReason || "",
    note: u.suspension?.note || "",
    by: u.suspension?.by ? String(u.suspension.by) : null,
    at: u.suspension?.at || null,
    emailed: !!u.suspension?.emailed,
    source: u.suspension?.at ? "portal" : "older", // older: from a report flow, before this page
  };
}

router.get("/meta", auth, requireSuspendAdmin, handle(async (req, res) => {
  res.json({
    durations: [["1d", "1 day"], ["3d", "3 days"], ["7d", "7 days"], ["30d", "30 days"], ["custom", "until a date"], ["permanent", "permanently"]].map(([value, label]) => ({ value, label })),
    reasons: suspension.CODES.map((value) => ({ value, label: REASON_LABELS[value], words: accountStatus.REASONS[value] })),
    enforcementConfigured: flags.pilotConfigured("accountStatusEnforce"),
  });
}));

router.get("/", auth, requireSuspendAdmin, handle(async (req, res) => {
  const now = new Date();
  const q = { accountStatus: { $in: ["suspended", "banned"] }, role: { $in: suspension.ROLES } };
  if (req.query.role === "student") q.role = { $in: ["student", "traveler"] };
  else if (["brand", "employee"].includes(req.query.role)) q.role = req.query.role;
  const rows = await User.find(q).select("_id role name brandName companyName university universityName accountStatus suspensionExpiry suspensionReason +suspension").lean();
  let list = rows.map((u) => ({ u, c: current(u, now) })).filter((x) => x.c);
  // fix/suspension-check: everyone suspended now, whatever the filters (the page's "suspended now" card)
  const allNow = req.query.role ? (await User.find({ accountStatus: { $in: ["suspended", "banned"] }, role: { $in: suspension.ROLES } }).select("_id role accountStatus suspensionExpiry").lean()).filter((u) => suspension.suspendedNow(u, now)).length : list.length;
  if (suspension.CODES.includes(req.query.code)) list = list.filter((x) => x.c.code === req.query.code);
  if (req.query.permanent === "yes") list = list.filter((x) => x.c.permanent);
  if (req.query.permanent === "no") list = list.filter((x) => !x.c.permanent);
  const needle = String(req.query.q || "").trim().toLowerCase().slice(0, 60);
  if (needle) list = list.filter((x) => display(x.u).toLowerCase().includes(needle));
  const open = await AccountAppeal.find({ status: "open", user: { $in: list.map((x) => x.u._id) } }).select("user createdAt").lean();
  const openBy = new Map(open.map((a) => [String(a.user), a]));
  if (req.query.appeals === "waiting") list = list.filter((x) => openBy.has(String(x.u._id)));
  const admins = new Map((await User.find({ _id: { $in: [...new Set(list.map((x) => x.c.by).filter(Boolean))] } }).select("name").lean()).map((a) => [String(a._id), a.name || ""]));
  list.sort((a, b) => (+new Date(b.c.at || 0)) - (+new Date(a.c.at || 0)));
  const pageSize = Math.min(Math.max(parseInt(req.query.pageSize, 10) || 25, 1), 100);
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const total = list.length;
  res.json({
    total, page, pageSize, allTotal: allNow,
    appealsWaiting: await AccountAppeal.countDocuments({ status: "open" }),
    enforcementConfigured: flags.pilotConfigured("accountStatusEnforce"),
    rows: list.slice((page - 1) * pageSize, page * pageSize).map(({ u, c }) => ({
      id: String(u._id), name: display(u), role: u.role, roleLabel: roleWord(u.role), university: u.universityName || "",
      ...c, byName: c.by ? admins.get(c.by) || "" : "", appealWaiting: openBy.has(String(u._id)), appealAt: openBy.get(String(u._id))?.createdAt || null,
    })),
  });
}));

router.get("/users/:id", auth, requireSuspendAdmin, handle(async (req, res) => {
  if (!isId(req.params.id)) return fail(res, 400, "INVALID_ID", "invalid account id.");
  const u = await User.findById(req.params.id).select("_id role name brandName companyName accountStatus suspensionExpiry suspensionReason adminAccess +suspension +suspensionHistory").lean();
  if (!u) return fail(res, 404, "NOT_FOUND", "account not found.");
  const appeals = await AccountAppeal.find({ user: u._id }).sort({ createdAt: -1 }).limit(20).lean();
  const ids = [...new Set([...(u.suspensionHistory || []).map((h) => h.by), ...appeals.map((a) => a.reviewedBy)].filter(Boolean).map(String))];
  const admins = new Map((await User.find({ _id: { $in: ids } }).select("name").lean()).map((a) => [String(a._id), a.name || ""]));
  const isAdmin = require("../services/adminAccess").isAdminAccount(u);
  res.json({
    id: String(u._id), name: display(u), role: u.role, roleLabel: roleWord(u.role),
    canSuspend: !isAdmin && suspension.ROLES.includes(u.role) && String(u._id) !== String(req.userId),
    cannotReason: isAdmin ? "admin accounts can't be suspended here. pause their admin access on the team page." : String(u._id) === String(req.userId) ? "you can't suspend your own account." : !suspension.ROLES.includes(u.role) ? "only student, brand and employer accounts can be suspended." : "",
    enforced: enforcedFor(u),
    current: current(u),
    history: (u.suspensionHistory || []).slice().reverse().map((h) => ({ ...h, by: h.by ? String(h.by) : null, byName: h.by ? admins.get(String(h.by)) || "" : "", untilText: h.until ? accountStatus.karachiText(h.until) : null })),
    appeals: appeals.map((a) => ({ id: String(a._id), status: a.status, text: a.text, reply: a.reply || "", at: a.createdAt, reviewedAt: a.reviewedAt, reviewedByName: a.reviewedBy ? admins.get(String(a.reviewedBy)) || "" : "" })),
  });
}));

router.post("/users/:id/suspend", auth, requireSuspendAdmin, handle(async (req, res) => {
  const b = req.body || {};
  const out = await suspension.suspend(req.params.id, { duration: b.duration, date: b.date, code: b.code, note: b.note, notify: b.notify === true }, ctxOf(req));
  res.json({ ok: true, ...out });
}));
router.post("/users/:id/extend", auth, requireSuspendAdmin, handle(async (req, res) => {
  const b = req.body || {};
  const out = await suspension.extend(req.params.id, { duration: b.duration, date: b.date, code: b.code, note: b.note }, ctxOf(req));
  res.json({ ok: true, ...out });
}));
router.post("/users/:id/lift", auth, requireSuspendAdmin, handle(async (req, res) => {
  const out = await suspension.lift(req.params.id, { note: req.body?.note }, ctxOf(req));
  res.json({ ok: true, ...out });
}));

router.get("/appeals", auth, requireSuspendAdmin, handle(async (req, res) => {
  const status = ["open", "lifted", "kept", "all"].includes(req.query.status) ? req.query.status : "open";
  const rows = await AccountAppeal.find(status === "all" ? {} : { status }).sort({ createdAt: status === "open" ? 1 : -1 }).limit(200).lean();
  const users = new Map((await User.find({ _id: { $in: rows.map((a) => a.user) } }).select("_id role name brandName companyName accountStatus suspensionExpiry suspensionReason +suspension").lean()).map((u) => [String(u._id), u]));
  res.json({
    rows: rows.map((a) => {
      const u = users.get(String(a.user));
      return { id: String(a._id), status: a.status, text: a.text, reply: a.reply || "", at: a.createdAt, reviewedAt: a.reviewedAt,
        user: u ? { id: String(u._id), name: display(u), role: u.role, roleLabel: roleWord(u.role) } : null, current: u ? current(u) : null };
    }),
  });
}));

router.post("/appeals/:id/decide", auth, requireSuspendAdmin, handle(async (req, res) => {
  if (!isId(req.params.id)) return fail(res, 400, "INVALID_ID", "invalid appeal id.");
  const decision = req.body?.decision;
  if (!["lift", "keep"].includes(decision)) return fail(res, 400, "INVALID_DECISION", "decision: lift or keep.");
  const reply = String(req.body?.reply || "").trim().slice(0, 1000);
  if (decision === "keep" && reply.length < 3) return fail(res, 400, "REPLY_REQUIRED", "write a reply for the account (at least 3 characters).");
  const appeal = await AccountAppeal.findOne({ _id: req.params.id, status: "open" }).lean();
  if (!appeal) return fail(res, 409, "NOT_OPEN", "this appeal was already decided.");
  const now = new Date();
  if (decision === "lift") {
    await suspension.lift(appeal.user, { note: reply || "appeal accepted", via: "appeal" }, ctxOf(req));
  }
  const r = await AccountAppeal.updateOne({ _id: appeal._id, status: "open" }, { $set: { status: decision === "lift" ? "lifted" : "kept", reply, reviewedBy: req.userId, reviewedAt: now } });
  if (!r.modifiedCount && !r.nModified) return fail(res, 409, "NOT_OPEN", "this appeal was already decided.");
  await require("../services/adminActionLog").recordSafe({ admin: req.userId, action: `account.appeal_${decision}`, targetType: "AccountAppeal", targetId: String(appeal._id), after: { decision }, reason: reply });
  if (decision === "keep") {
    const u = await User.findById(appeal.user).select("name brandName companyName email").lean();
    if (u?.email) {
      try {
        const esc = (s) => String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
        await require("../utils/mailer").sendMail({ to: u.email, subject: "Your tdc appeal was reviewed", priority: "critical", kind: "account_appeal_reply",
          html: `<p>Hi ${esc(display(u) || "there")},</p><p>We reviewed your appeal. Your account stays suspended for now.</p><p>${esc(reply)}</p><p>The Deft Crew</p>` });
      } catch (e) { console.warn(`[admin-suspensions] appeal reply mail: ${e.message}`); }
    }
  }
  res.json({ ok: true, status: decision === "lift" ? "lifted" : "kept" });
}));

require("../middleware/adminAccess").applyPermissions(router, {
  "GET /meta": PERMISSION,
  "GET /": PERMISSION,
  "GET /users/:id": PERMISSION,
  "POST /users/:id/suspend": PERMISSION,
  "POST /users/:id/extend": PERMISSION,
  "POST /users/:id/lift": PERMISSION,
  "GET /appeals": PERMISSION,
  "POST /appeals/:id/decide": PERMISSION,
}, "adminSuspensions.routes");

module.exports = router;
