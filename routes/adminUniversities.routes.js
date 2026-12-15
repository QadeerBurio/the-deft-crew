// routes/adminUniversities.routes.js — /api/admin/universities: the admin's university list (admins only, checked
// against the database). Every change is logged in AdminActionLog (action "university.*").
//   GET    /?search=&city=&status=&country=&type=   every entry (approved / hidden / unmatched) with student counts;
//                                    country=PK: Pakistan (blank country too), any other code: that country (feat/admissions)
//                                    type=university|college|school, or none (not set yet) (feat/university-type)
//                                    feat/universities-pages (all optional; without page: the whole list, as before):
//                                    page (from 1) + limit (default 50, at most 100) → { rows, total, page, limit, pages }
//                                    sort=students: most students first (then name); merged=0: leave out merged-away entries
//   GET    /countries                the countries in the list, [{ code, count }] (PK includes blank)
//   GET    /cities                   cities in the list (filter); also tells the portal the page is available
//   POST   /                         { name, shortName?, city, aliases?, country?, officialDomains?, type? }  add (approved)
//   PATCH  /:id                      { name?, shortName?, city?, aliases?, country?, officialDomains?, type? } edit
//                                    type: university | college | school, blank = not set; anything else 400 TYPE_INVALID
//                                    country: ISO code, blank / PK = Pakistan; a foreign university never shows at
//                                    signup; officialDomains: its own web domains (admissions links must be on them)
//   POST   /:id/hide | /:id/show
// An addition or edit shows in the app and portal dropdowns within a minute (GET /api/universities is cached 60 s).
//   POST   /merge                    { fromId, toId }  every student / offer / confession moves, the old name becomes an alias
//   GET    /unmatched                old typed names students have that aren't on the list, with counts, a suggestion with a
//                                    confidence (high / medium / low / none) and alternatives; high first. Read only.
//                                    ?page=&limit= (feat/universities-pages) → { rows, total, page, limit, pages,
//                                    groups: { high, review, none } } (the group sizes over every page)
//   GET    /unmatched/summary        { unmatched, students, matchedToday }
//   POST   /unmatched/:id/match      { toId }  = merge into that university
//   POST   /unmatched/match-bulk     { items: [{ id, toId }] } (up to 200)  each one merged and logged on its own;
//                                    { matched, students, failed: [{ id, code, message }] }
//   POST   /unmatched/:id/add        { name?, shortName?, city, aliases? }  becomes an approved university as it is
const express = require("express");
const mongoose = require("mongoose");
const auth = require("../middleware/auth.middleware");
const User = require("../models/User");
const University = require("../models/University");
const unis = require("../services/universities");

const router = express.Router();
const isId = (v) => mongoose.Types.ObjectId.isValid(String(v || ""));
const ok = (req, res, data, status = 200) => res.status(status).json({ success: true, data, requestId: req.id || null });
const fail = (req, res, status, code, message) => res.status(status).json({ success: false, error: { code, message }, requestId: req.id || null });

async function requireAdmin(req, res, next) {
  try {
    if (req.isGuest || !isId(req.userId)) return fail(req, res, 401, "SIGN_IN", "Sign in first");
    const u = await User.findById(req.userId).select("role").lean();
    if (!require("../services/adminAccess").isAdminAccount(u)) return fail(req, res, 403, "FORBIDDEN", "Admins only");
    next();
  } catch (err) {
    console.error("[admin-universities]", err?.message);
    fail(req, res, 500, "SERVER_ERROR", "Something went wrong");
  }
}
router.use(auth, requireAdmin);
const handle = (fn) => (req, res) => fn(req, res).catch((err) => {
  if (err?.status) return fail(req, res, err.status, err.code, err.message);
  if (err?.code === 11000) return fail(req, res, 409, "NAME_TAKEN", "A university with this name already exists: merge into it instead");
  console.error("[admin-universities]", err?.message);
  fail(req, res, 500, "SERVER_ERROR", "Something went wrong");
});

const admin = require("../services/universityAdmin"); // the same writes the university-map script uses
const { snap, applyFields, load } = admin;
const who = (req) => ({ admin: req.userId, requestId: req.id });
const row = (u, counts) => ({
  id: String(u._id), name: u.name, shortName: u.shortName || "", city: u.city || "", province: u.province || "", aliases: u.aliases || [],
  country: u.country || "PK", officialDomains: u.officialDomains || [], type: u.type || "",
  status: u.status || "unmatched", source: u.source || "signup", students: counts.get(String(u._id)) || 0,
  rejectReason: u.rejectReason || "", mergedInto: u.mergedInto ? String(u.mergedInto) : null, requestedAt: u.createdAt || null,
});
const audit = (req, action, u, before, after, reason = "") => admin.audit(who(req), action, u, before, after, reason);
// ?page=&limit= → { page, limit } or null (no page: the whole list, as before). A bad value: 400.
function paging(q) {
  if (q.page === undefined || q.page === "") return null;
  const page = Number(q.page);
  const limit = q.limit === undefined || q.limit === "" ? 50 : Number(q.limit);
  if (!Number.isInteger(page) || page < 1 || page > 100000) throw Object.assign(new Error("page must be a whole number from 1"), { status: 400, code: "PAGE_INVALID" });
  if (!Number.isInteger(limit) || limit < 1) throw Object.assign(new Error("limit must be a whole number from 1 to 100"), { status: 400, code: "LIMIT_INVALID" });
  return { page, limit: Math.min(limit, 100) };
}
const pageOf = (list, p, extra = {}) => ({ rows: list.slice((p.page - 1) * p.limit, p.page * p.limit), total: list.length, page: p.page, limit: p.limit, pages: Math.max(1, Math.ceil(list.length / p.limit)), ...extra });

router.get("/", handle(async (req, res) => {
  const p = paging(req.query);
  const q = unis.keyOf(req.query.search || "");
  const filter = {};
  const status = String(req.query.status || "");
  if (status === "unmatched") filter.$or = [{ status: { $exists: false } }, { status: null }];
  else if (["approved", "pending", "hidden"].includes(status)) filter.status = status;
  if (req.query.city) filter.city = String(req.query.city).slice(0, 80);
  const country = String(req.query.country || "").toUpperCase().slice(0, 2);
  if (country === "PK") {
    if (filter.$or) { filter.$and = [{ $or: filter.$or }, unis.LOCAL]; delete filter.$or; } else Object.assign(filter, unis.LOCAL);
  } else if (/^[A-Z]{2}$/.test(country)) filter.country = country;
  let list = await University.find(filter).lean();
  const type = String(req.query.type || "").toLowerCase();
  if (type === "none") list = list.filter((u) => !u.type);
  else if (admin.TYPES.includes(type)) list = list.filter((u) => u.type === type);
  if (String(req.query.merged) === "0") list = list.filter((u) => !u.mergedInto);
  if (q) list = list.filter((u) => [u.name, u.shortName, ...(u.aliases || [])].some((x) => unis.keyOf(x).includes(q)) || unis.keyOf(u.city).startsWith(q));
  const counts = await unis.countsFor(list.map((u) => u._id));
  const order = { unmatched: 0, approved: 1, pending: 2, hidden: 3 };
  const byStudents = req.query.sort === "students";
  const rows = list.map((u) => row(u, counts)).sort((a, b) => (byStudents ? 0 : order[a.status] - order[b.status]) || b.students - a.students || a.name.localeCompare(b.name));
  ok(req, res, p ? pageOf(rows, p) : rows);
}));

router.get("/countries", handle(async (req, res) => {
  const m = new Map();
  for (const u of await University.find({}).select("country").lean()) { const c = u.country || "PK"; m.set(c, (m.get(c) || 0) + 1); }
  ok(req, res, [...m].map(([code, count]) => ({ code, count })).sort((a, b) => (a.code === "PK" ? -1 : b.code === "PK" ? 1 : a.code.localeCompare(b.code))));
}));

router.get("/cities", handle(async (req, res) => ok(req, res, [...new Set((await University.find({ city: { $ne: "" } }).select("city").lean()).map((u) => u.city))].sort())));

router.post("/", handle(async (req, res) => {
  const u = new University({ status: "approved", source: "admin" });
  applyFields(u, req.body || {});
  if (!u.name) return fail(req, res, 400, "NAME_REQUIRED", "Add the university's name");
  if (!u.city) return fail(req, res, 400, "CITY_REQUIRED", "Add the city");
  await u.save();
  await audit(req, "university.add", u, null, snap(u));
  unis.bust();
  ok(req, res, row(u, new Map()), 201);
}));

router.patch("/:id", handle(async (req, res) => {
  const u = await load(req.params.id);
  const before = snap(u);
  applyFields(u, req.body || {});
  await u.save();
  await audit(req, "university.edit", u, before, snap(u));
  unis.bust();
  if (req.body?.name !== undefined) await User.updateMany({ university: u._id }, { $set: { universityName: u.name } });
  ok(req, res, row(u, await unis.countsFor([u._id])));
}));

for (const [path, status, action] of [["hide", "hidden", "university.hide"], ["show", "approved", "university.show"]]) {
  router.post(`/:id/${path}`, handle(async (req, res) => {
    const u = await load(req.params.id);
    const before = snap(u);
    if (status === "approved" && u.mergedInto) return fail(req, res, 400, "MERGED", "This entry was merged into another university");
    if (status === "approved" && !u.city) return fail(req, res, 400, "CITY_REQUIRED", "Add the city first (edit)");
    u.status = status;
    await u.save();
    await audit(req, action, u, before, snap(u), admin.clean(req.body?.reason, 500));
    unis.bust();
    ok(req, res, row(u, await unis.countsFor([u._id])));
  }));
}

router.post("/merge", handle(async (req, res) => ok(req, res, await admin.mergeAndLog(who(req), req.body?.fromId, req.body?.toId, "university.merge"))));

router.get("/unmatched", handle(async (req, res) => {
  const p = paging(req.query);
  const list = await unis.unmatched();
  if (!p) return ok(req, res, list);
  // the portal's three groups: high (with a suggestion), check these (medium / low with one), no match
  const group = (r) => (r.suggestion && r.confidence === "high" ? "high" : r.suggestion && ["medium", "low"].includes(r.confidence) ? "review" : "none");
  const groups = { high: 0, review: 0, none: 0 };
  for (const r of list) groups[group(r)] += 1;
  ok(req, res, pageOf(list, p, { groups }));
}));
router.get("/unmatched/summary", handle(async (req, res) => ok(req, res, await unis.unmatchedSummary())));
router.post("/unmatched/match-bulk", handle(async (req, res) => {
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  if (!items.length) return fail(req, res, 400, "NOTHING_SELECTED", "Select at least one name");
  if (items.length > 200) return fail(req, res, 400, "TOO_MANY", "Match up to 200 names at a time");
  const seen = new Set();
  const out = { matched: 0, students: 0, failed: [], results: [] };
  for (const it of items) {
    const id = String(it?.id || "");
    try {
      if (seen.has(id)) throw Object.assign(new Error("Listed twice"), { status: 400, code: "DUPLICATE" });
      seen.add(id);
      const r = await admin.matchUnmatched(who(req), id, it?.toId, { reason: `bulk match (${items.length} selected)` });
      out.matched += 1;
      out.students += r.moved.students || 0;
      out.results.push({ id, to: r.to, moved: r.moved });
    } catch (err) {
      if (!err?.status) console.error("[admin-universities] bulk", err?.message);
      out.failed.push({ id, code: err?.code || "SERVER_ERROR", message: err?.status ? err.message : "Something went wrong" });
    }
  }
  ok(req, res, out);
}));
router.post("/unmatched/:id/match", handle(async (req, res) => ok(req, res, await admin.matchUnmatched(who(req), req.params.id, req.body?.toId))));
router.post("/unmatched/:id/add", handle(async (req, res) => {
  const u = await admin.addUnmatched(who(req), req.params.id, req.body || {});
  ok(req, res, row(u, await unis.countsFor([u._id])));
}));

// Phase A: the permission each admin route needs (middleware/adminAccess.js; shadow mode until adminRbacEnforce)
require("../middleware/adminAccess").applyPermissions(router, {
  "GET /": "universities.manage",
  "GET /cities": "universities.manage",
  "GET /countries": "universities.manage",
  "POST /": "universities.manage",
  "PATCH /:id": "universities.manage",
  "POST /:id/hide": "universities.manage",
  "POST /:id/show": "universities.manage",
  "POST /merge": "universities.manage",
  "GET /unmatched": "universities.manage",
  "GET /unmatched/summary": "universities.manage",
  "POST /unmatched/match-bulk": "universities.manage",
  "POST /unmatched/:id/match": "universities.manage",
  "POST /unmatched/:id/add": "universities.manage",
}, "adminUniversities.routes.js");

module.exports = router;
