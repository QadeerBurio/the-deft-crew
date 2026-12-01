// routes/adminAdmissions.routes.js — /api/admin/admissions: the admissions tracker in the admin portal (feat/admissions).
// Admins only (checked against the database). Every write is logged in AdminActionLog (action "admission.*").
// scholarships.manage proposes (drafts, edits, imports, "verified"); admissions.review publishes, archives and decides
// queued edits. Nothing an admin types reaches the app until a reviewer publishes or approves it.
//   GET    /?state=&country=&status=&q=&stale=1   rows (newest first) with status, state, last verified, pending edits
//   GET    /stale                  published, not closed, not verified in 30+ days (or never): nearest deadline first
//   GET    /review                 { drafts, changes }: drafts to publish (editor, import, estimates) and pending edits
//   GET    /template               the CSV template (header + a made-up example row)
//   POST   /bulk-import?dryRun=1   multipart "file" (.csv / .xlsx): drafts; duplicates and bad rows skipped with reasons
//   GET    /:id                    { admission, changes } the row and its edit history
//   POST   /                       { universityId, ...fields }  a new draft
//   PATCH  /:id                    a draft: changed at once; a published row: a pending edit (202 { change })
//   DELETE /:id                    a draft only
//   POST   /:id/verify             lastVerifiedAt = now, verifiedBy = you (you checked the official page)
//   POST   /:id/publish            admissions.review: draft → published (a confirmed row replaces its estimate)
//   POST   /:id/archive            admissions.review: hidden from the app, kept
//   POST   /changes/:id/approve    admissions.review: the edit is applied
//   POST   /changes/:id/reject     admissions.review: { note }
const express = require("express");
const mongoose = require("mongoose");
const multer = require("multer");
const auth = require("../middleware/auth.middleware");
const User = require("../models/User");
const University = require("../models/University");
const Admission = require("../models/Admission");
const AdmissionChange = require("../models/AdmissionChange");
const C = require("../config/admissions");
const log = require("../services/adminActionLog");
const view = require("../services/admissions/view");
const { statusOf } = require("../services/admissions/status");
const { cleanFields } = require("../services/admissions/fields");
const life = require("../services/admissions/lifecycle");
const importer = require("../services/admissions/importer");
const { readSheet } = require("../utils/importRows");

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });
const isId = (v) => mongoose.Types.ObjectId.isValid(String(v || "")) && /^[0-9a-f]{24}$/i.test(String(v));
const ok = (req, res, data, status = 200) => res.status(status).json({ success: true, data, requestId: req.id || null });
const fail = (req, res, status, code, message, extra = {}) => res.status(status).json({ success: false, error: { code, message, ...extra }, requestId: req.id || null });

async function requireAdmin(req, res, next) {
  try {
    if (req.isGuest || !isId(req.userId)) return fail(req, res, 401, "SIGN_IN", "Sign in first");
    const u = await User.findById(req.userId).select("role").lean();
    if (!require("../services/adminAccess").isAdminAccount(u)) return fail(req, res, 403, "FORBIDDEN", "Admins only");
    next();
  } catch (err) {
    console.error("[admin-admissions]", err?.message);
    fail(req, res, 500, "SERVER_ERROR", "Something went wrong");
  }
}
router.use(auth, requireAdmin);
const handle = (fn) => (req, res) => fn(req, res).catch((err) => {
  if (err?.status) return fail(req, res, err.status, err.code || "ERROR", err.message, err.errors ? { errors: err.errors } : {});
  if (err?.code === 11000) return fail(req, res, 409, "DUPLICATE", "An admission with this university + intake + call + level + programme already exists");
  console.error("[admin-admissions]", err?.message);
  fail(req, res, 500, "SERVER_ERROR", "Something went wrong");
});

const LOGGED = ["state", "intake", "call", "level", "programme", "opens", "deadline", "fee", "applyUrl", "sourceUrl", "lastVerifiedAt", "isEstimate"];
const snap = (a) => (a ? log.pick(a.toObject ? a.toObject() : a, LOGGED) : null);
const audit = (req, action, a, before, after, reason = "") => log.recordSafe({ admin: req.userId, action, targetType: "Admission", targetId: String(a._id), before, after, reason, requestId: req.id });

const STALE_MS = C.STALE_DAYS * 24 * 3600e3;
const isStale = (a, now) => !a.lastVerifiedAt || now - new Date(a.lastVerifiedAt).getTime() > STALE_MS;
function adminRow(a, pending, now) {
  return { ...view.detail(a, now), state: a.state, source: a.source, isStale: isStale(a, now), verifiedBy: a.verifiedBy ? String(a.verifiedBy) : null, pendingChanges: pending.get(String(a._id)) || 0, updatedAt: a.updatedAt || null, publishedAt: a.publishedAt || null };
}
async function pendingCounts() {
  const m = new Map();
  for (const c of await AdmissionChange.find({ status: "pending" }).select("admission").lean()) m.set(String(c.admission), (m.get(String(c.admission)) || 0) + 1);
  return m;
}
const load = async (id) => {
  if (!isId(id)) throw life.httpError(404, "NOT_FOUND", "Admission not found");
  const a = await Admission.findById(id);
  if (!a) throw life.httpError(404, "NOT_FOUND", "Admission not found");
  return a;
};
const loadUniversity = async (id) => {
  if (!isId(id)) throw life.httpError(400, "UNIVERSITY_REQUIRED", "Pick a university from the list");
  const u = await University.findOne({ _id: id, status: "approved" }).lean();
  if (!u) throw life.httpError(400, "UNIVERSITY_REQUIRED", "Pick a university from the list");
  return u;
};
const invalid = (errors) => Object.assign(life.httpError(400, "INVALID", errors[0].message), { errors });

router.get("/", handle(async (req, res) => {
  const now = Date.now();
  const filter = {};
  if (C.STATES.includes(String(req.query.state))) filter.state = String(req.query.state);
  if (req.query.country) filter.country = String(req.query.country).toUpperCase().slice(0, 2);
  const rows = await Admission.find(filter).sort({ createdAt: -1 }).limit(2000).lean();
  const pending = await pendingCounts();
  const q = String(req.query.q || "").toLowerCase().slice(0, 100);
  const status = String(req.query.status || "");
  const list = rows.map((a) => adminRow(a, pending, now)).filter((r) => (!status || r.status.code === status)
    && (!q || `${r.university.name} ${r.programme} ${r.city} ${r.intake}`.toLowerCase().includes(q))
    && (req.query.stale !== "1" || (r.state === "published" && r.isStale && r.status.code !== "closed")));
  ok(req, res, { items: list, total: list.length });
}));

router.get("/stale", handle(async (req, res) => {
  const now = Date.now();
  const rows = await Admission.find({ state: "published" }).lean();
  const pending = await pendingCounts();
  const list = rows.filter((a) => isStale(a, now) && statusOf(a, new Date(now)).code !== "closed").map((a) => adminRow(a, pending, now))
    .sort((x, y) => (x.deadline || "9999").localeCompare(y.deadline || "9999"));
  ok(req, res, { items: list, total: list.length, days: C.STALE_DAYS });
}));

router.get("/review", handle(async (req, res) => {
  const now = Date.now();
  const drafts = await Admission.find({ state: "draft" }).sort({ createdAt: 1 }).lean();
  const changes = await AdmissionChange.find({ status: "pending" }).sort({ createdAt: 1 }).lean();
  const byId = new Map((await Admission.find({ _id: { $in: changes.map((c) => c.admission) } }).lean()).map((a) => [String(a._id), a]));
  const pending = await pendingCounts();
  ok(req, res, {
    drafts: drafts.map((a) => adminRow(a, pending, now)),
    changes: changes.filter((c) => byId.has(String(c.admission))).map((c) => ({
      id: String(c._id), admission: adminRow(byId.get(String(c.admission)), pending, now), changes: c.changes, source: c.source, note: c.note || "",
      proposedBy: c.proposedBy ? String(c.proposedBy) : null, createdAt: c.createdAt,
    })),
  });
}));

router.get("/template", handle(async (req, res) => {
  res.set("Content-Type", "text/csv; charset=utf-8");
  res.set("Content-Disposition", 'attachment; filename="admissions_template.csv"');
  res.send(importer.templateCsv());
}));

router.post("/bulk-import", upload.single("file"), handle(async (req, res) => {
  if (!req.file || !req.file.buffer) return fail(req, res, 400, "FILE_REQUIRED", "No file uploaded. Please attach a .csv or .xlsx file.");
  const { rows, date1904 } = readSheet(req.file.buffer);
  if (!rows.length) return fail(req, res, 400, "EMPTY", "Uploaded file has no data rows.");
  if (rows.length > 2000) return fail(req, res, 400, "TOO_MANY", "Up to 2000 rows per file");
  const dryRun = req.query.dryRun === "1" || req.query.dryRun === "true";
  const out = await importer.importRows(rows, { date1904, by: req.userId, dryRun });
  if (!dryRun && out.created) log.recordSafe({ admin: req.userId, action: "admission.import", targetType: "Admission", targetId: "bulk", after: { created: out.created, skipped: out.skipped }, requestId: req.id });
  ok(req, res, out);
}));

router.post("/changes/:id/approve", handle(async (req, res) => {
  if (!isId(req.params.id)) return fail(req, res, 404, "NOT_FOUND", "Change not found");
  const change = await AdmissionChange.findById(req.params.id);
  if (!change) return fail(req, res, 404, "NOT_FOUND", "Change not found");
  const before = snap(await Admission.findById(change.admission).lean());
  const a = await life.approve(change, req.userId);
  audit(req, "admission.change.approve", a, before, snap(a));
  ok(req, res, { admission: adminRow(a.toObject(), await pendingCounts(), Date.now()) });
}));

router.post("/changes/:id/reject", handle(async (req, res) => {
  if (!isId(req.params.id)) return fail(req, res, 404, "NOT_FOUND", "Change not found");
  const change = await AdmissionChange.findById(req.params.id);
  if (!change) return fail(req, res, 404, "NOT_FOUND", "Change not found");
  await life.reject(change, req.userId, req.body?.note);
  log.recordSafe({ admin: req.userId, action: "admission.change.reject", targetType: "Admission", targetId: String(change.admission), reason: String(req.body?.note || "").slice(0, 200), requestId: req.id });
  ok(req, res, { id: String(change._id), status: change.status });
}));

router.get("/:id", handle(async (req, res) => {
  const a = await load(req.params.id);
  const changes = await AdmissionChange.find({ admission: a._id }).sort({ createdAt: -1 }).limit(50).lean();
  ok(req, res, {
    admission: adminRow(a.toObject(), await pendingCounts(), Date.now()),
    changes: changes.map((c) => ({ id: String(c._id), changes: c.changes, status: c.status, source: c.source, note: c.note || "", reviewNote: c.reviewNote || "", createdAt: c.createdAt, reviewedAt: c.reviewedAt })),
  });
}));

router.post("/", handle(async (req, res) => {
  const uni = await loadUniversity(req.body?.universityId);
  const { value, errors } = cleanFields(req.body || {}, uni);
  if (errors.length) throw invalid(errors);
  const a = await Admission.create({ ...value, state: "draft", source: "editor", createdBy: req.userId });
  audit(req, "admission.create", a, null, snap(a));
  ok(req, res, { admission: adminRow(a.toObject(), new Map(), Date.now()) }, 201);
}));

router.patch("/:id", handle(async (req, res) => {
  const a = await load(req.params.id);
  if (a.state === "archived") throw life.httpError(409, "ARCHIVED", "This admission is archived");
  if (a.state === "published") {
    const change = await life.propose(a, req.body || {}, req.userId);
    log.recordSafe({ admin: req.userId, action: "admission.change.propose", targetType: "Admission", targetId: String(a._id), after: { fields: Object.keys(change.changes) }, requestId: req.id });
    return ok(req, res, { change: { id: String(change._id), changes: change.changes, status: change.status } }, 202);
  }
  const uni = await University.findById(a.university).lean();
  const body = { ...(req.body || {}) };
  delete body.isEstimate; // an estimate stays an estimate (and a confirmed row confirmed)
  const { value, errors } = cleanFields(body, uni, { partial: true });
  if (errors.length) throw invalid(errors);
  const before = snap(a);
  const { university, universityName, country, ...rest } = value;
  Object.assign(a, rest);
  await a.save();
  audit(req, "admission.update", a, before, snap(a));
  ok(req, res, { admission: adminRow(a.toObject(), await pendingCounts(), Date.now()) });
}));

router.delete("/:id", handle(async (req, res) => {
  const a = await load(req.params.id);
  if (a.state !== "draft") throw life.httpError(409, "NOT_DRAFT", "Only drafts can be deleted: archive a published admission instead");
  const before = snap(a);
  await Admission.deleteOne({ _id: a._id });
  audit(req, "admission.delete", a, before, null);
  ok(req, res, { id: String(a._id), deleted: true });
}));

router.post("/:id/verify", handle(async (req, res) => {
  const a = await load(req.params.id);
  if (a.state === "archived") throw life.httpError(409, "ARCHIVED", "This admission is archived");
  const before = snap(a);
  a.lastVerifiedAt = new Date();
  a.verifiedBy = req.userId;
  await a.save();
  audit(req, "admission.verify", a, before, snap(a));
  ok(req, res, { admission: adminRow(a.toObject(), await pendingCounts(), Date.now()) });
}));

router.post("/:id/publish", handle(async (req, res) => {
  const a = await load(req.params.id);
  if (a.state === "archived") throw life.httpError(409, "ARCHIVED", "This admission is archived");
  const uni = await University.findById(a.university).lean();
  const { errors } = cleanFields(a.toObject(), uni); // the links are checked again (a domain may have been removed)
  if (errors.length) throw invalid(errors);
  const before = snap(a);
  const out = await life.publish(a, req.userId);
  audit(req, "admission.publish", a, before, snap(a));
  ok(req, res, { admission: adminRow(a.toObject(), await pendingCounts(), Date.now()), movedSaves: out.movedSaves });
}));

router.post("/:id/archive", handle(async (req, res) => {
  const a = await load(req.params.id);
  if (a.state === "archived") throw life.httpError(409, "ARCHIVED", "Already archived");
  const before = snap(a);
  a.state = "archived";
  await a.save();
  await AdmissionChange.updateMany({ admission: a._id, status: "pending" }, { $set: { status: "superseded" } });
  audit(req, "admission.archive", a, before, snap(a));
  ok(req, res, { admission: adminRow(a.toObject(), await pendingCounts(), Date.now()) });
}));

// Phase A: the permission each route needs (middleware/adminAccess.js). Proposing = scholarships.manage; deciding =
// admissions.review (owner)
require("../middleware/adminAccess").applyPermissions(router, {
  "GET /": "scholarships.manage",
  "GET /stale": "scholarships.manage",
  "GET /review": "scholarships.manage",
  "GET /template": "scholarships.manage",
  "POST /bulk-import": "scholarships.manage",
  "GET /:id": "scholarships.manage",
  "POST /": "scholarships.manage",
  "PATCH /:id": "scholarships.manage",
  "DELETE /:id": "scholarships.manage",
  "POST /:id/verify": "scholarships.manage",
  "POST /:id/publish": "admissions.review",
  "POST /:id/archive": "admissions.review",
  "POST /changes/:id/approve": "admissions.review",
  "POST /changes/:id/reject": "admissions.review",
}, "adminAdmissions.routes.js");

module.exports = router;
