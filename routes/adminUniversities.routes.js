// routes/adminUniversities.routes.js — /api/admin/universities: the admin's university list (admins only, checked
// against the database). Every change is logged in AdminActionLog (action "university.*").
//   GET    /?search=&city=&status=&country=   every entry (approved / hidden / unmatched) with student counts;
//                                    country=PK: Pakistan (blank country too), any other code: that country (feat/admissions)
//   GET    /countries                the countries in the list, [{ code, count }] (PK includes blank)
//   GET    /cities                   cities in the list (filter); also tells the portal the page is available
//   POST   /                         { name, shortName?, city, aliases?, country?, officialDomains? }  add (approved)
//   PATCH  /:id                      { name?, shortName?, city?, aliases?, country?, officialDomains? } edit
//                                    country: ISO code, blank / PK = Pakistan; a foreign university never shows at
//                                    signup; officialDomains: its own web domains (admissions links must be on them)
//   POST   /:id/hide | /:id/show
// An addition or edit shows in the app and portal dropdowns within a minute (GET /api/universities is cached 60 s).
//   POST   /merge                    { fromId, toId }  every student / offer / confession moves, the old name becomes an alias
//   GET    /unmatched                old typed names students have that aren't on the list, with counts, a suggestion with a
//                                    confidence (high / medium / low / none) and alternatives; high first. Read only.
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
const log = require("../services/adminActionLog");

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

const clean = (s, max = 150) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const cleanAliases = (a) => (Array.isArray(a) ? a : String(a || "").split(",")).map((x) => clean(x, 150)).filter(Boolean).slice(0, 60);
const FIELDS = ["name", "shortName", "city", "aliases", "status", "rejectReason", "mergedInto", "country", "officialDomains"];
// "https://www.Unibo.it/admissions" → "unibo.it"; "www." dropped; anything that isn't a domain → refused
const cleanDomain = (d) => String(d || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "").replace(/\.$/, "");
function cleanDomains(list) {
  const out = [];
  for (const raw of (Array.isArray(list) ? list : String(list || "").split(/[\s,;]+/)).filter((x) => String(x).trim())) {
    const d = cleanDomain(raw);
    if (!/^([a-z0-9-]+\.)+[a-z]{2,}$/.test(d)) throw Object.assign(new Error(`"${String(raw).slice(0, 60)}" isn't a web domain (e.g. unibo.it)`), { status: 400, code: "DOMAIN_INVALID" });
    if (!out.includes(d)) out.push(d);
  }
  return out.slice(0, 20);
}
const snap = (u) => (u ? log.pick(u.toObject ? u.toObject() : u, FIELDS) : null);
const row = (u, counts) => ({
  id: String(u._id), name: u.name, shortName: u.shortName || "", city: u.city || "", province: u.province || "", aliases: u.aliases || [],
  country: u.country || "PK", officialDomains: u.officialDomains || [],
  status: u.status || "unmatched", source: u.source || "signup", students: counts.get(String(u._id)) || 0,
  rejectReason: u.rejectReason || "", mergedInto: u.mergedInto ? String(u.mergedInto) : null, requestedAt: u.createdAt || null,
});
const audit = (req, action, u, before, after, reason = "") => log.record({ admin: req.userId, action, targetType: "University", targetId: String(u._id), before, after, reason, requestId: req.id });

function applyFields(u, body) {
  if (body.name !== undefined) { const n = clean(body.name); if (n.length < 3) throw Object.assign(new Error("Name is too short"), { status: 400, code: "NAME_REQUIRED" }); u.name = n; u.key = unis.keyOf(n); }
  if (body.shortName !== undefined) u.shortName = clean(body.shortName, 30);
  if (body.city !== undefined) u.city = clean(body.city, 80);
  if (body.aliases !== undefined) u.aliases = cleanAliases(body.aliases);
  if (body.country !== undefined) {
    const c = clean(body.country, 60).toUpperCase();
    if (c && !/^[A-Z]{2}$/.test(c)) throw Object.assign(new Error("Country must be a 2-letter code like IT (blank = Pakistan)"), { status: 400, code: "COUNTRY_INVALID" });
    u.country = c === "PK" ? "" : c;
  }
  if (body.officialDomains !== undefined) u.officialDomains = cleanDomains(body.officialDomains);
}
const load = async (id) => {
  if (!isId(id)) throw Object.assign(new Error("University not found"), { status: 404, code: "NOT_FOUND" });
  const u = await University.findById(id);
  if (!u) throw Object.assign(new Error("University not found"), { status: 404, code: "NOT_FOUND" });
  return u;
};

router.get("/", handle(async (req, res) => {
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
  if (q) list = list.filter((u) => [u.name, u.shortName, ...(u.aliases || [])].some((x) => unis.keyOf(x).includes(q)) || unis.keyOf(u.city).startsWith(q));
  const counts = await unis.countsFor(list.map((u) => u._id));
  const order = { unmatched: 0, approved: 1, pending: 2, hidden: 3 };
  ok(req, res, list.map((u) => row(u, counts)).sort((a, b) => order[a.status] - order[b.status] || b.students - a.students || a.name.localeCompare(b.name)));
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
    await audit(req, action, u, before, snap(u), clean(req.body?.reason, 500));
    unis.bust();
    ok(req, res, row(u, await unis.countsFor([u._id])));
  }));
}

async function mergeAndLog(req, fromId, toId, action, reason = "") {
  const from = await load(fromId);
  const to = await load(toId);
  const before = { from: snap(from), to: snap(to) };
  const r = await unis.merge(from._id, to._id);
  await audit(req, action, from, before, { from: snap(await load(from._id)), to: snap(await load(to._id)), moved: r.moved }, reason);
  return r;
}
router.post("/merge", handle(async (req, res) => ok(req, res, await mergeAndLog(req, req.body?.fromId, req.body?.toId, "university.merge"))));

router.get("/unmatched", handle(async (req, res) => ok(req, res, await unis.unmatched())));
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
      const u = await load(id);
      if (u.status) throw Object.assign(new Error("This name is already on the list"), { status: 409, code: "NOT_UNMATCHED" });
      const to = await load(it?.toId);
      if (to.status !== "approved") throw Object.assign(new Error("Match to a university that is on the list"), { status: 400, code: "TARGET_NOT_LISTED" });
      const r = await mergeAndLog(req, u._id, to._id, "university.match", `bulk match (${items.length} selected)`);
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
router.post("/unmatched/:id/match", handle(async (req, res) => {
  const u = await load(req.params.id);
  if (u.status) return fail(req, res, 409, "NOT_UNMATCHED", "This name is already on the list");
  const to = await load(req.body?.toId);
  if (to.status !== "approved") return fail(req, res, 400, "TARGET_NOT_LISTED", "Match to a university that is on the list");
  ok(req, res, await mergeAndLog(req, u._id, to._id, "university.match"));
}));
router.post("/unmatched/:id/add", handle(async (req, res) => {
  const u = await load(req.params.id);
  if (u.status) return fail(req, res, 409, "NOT_UNMATCHED", "This name is already on the list");
  const before = snap(u);
  applyFields(u, req.body || {});
  if (!u.city) return fail(req, res, 400, "CITY_REQUIRED", "Add the city");
  u.status = "approved";
  u.source = u.source || "signup";
  if (!u.key) u.key = unis.keyOf(u.name);
  await u.save();
  await User.updateMany({ university: u._id }, { $set: { universityName: u.name } });
  await audit(req, "university.add_unmatched", u, before, snap(u));
  unis.bust();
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
