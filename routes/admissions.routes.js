// routes/admissions.routes.js — /api/admissions: the admissions tracker in the app (feat/admissions). Signed-in
// students with the flag admissionsV1 (off by default); anyone else gets 404, so older builds and other students see
// nothing new. Only published rows; status is computed from the dates (services/admissions/status.js) and an estimate
// is always "expected", never open.
//   GET /?country=IT&level=master&open=1&noFee=1&noIelts=1&dsu=1&q=&closed=1
//        → { items: [card], facets: { countries: [{ code, name, count }], levels: [...] }, total }
//        open: open or closing soon (estimates never); noIelts: an MOI / English proficiency letter is accepted;
//        dsu: has a DSU regional scholarship step; closed rows only with closed=1. "My CGPA" is filtered on the phone
//        (owner: it never leaves the phone), from each card's cgpa list.
//        Order: closing soon, open (nearest deadline first), upcoming, expected, closed
//   GET /saved/mine  → { items: [{ kind: "admission" | "scholarship", id, title, deadline, daysLeft, status? }] } (saved
//        with POST /api/engagement/saved/admission/:id or /scholarship/:programmeId)
//   GET /:id         → { admission: detail, related: [programmes], saved }
const express = require("express");
const mongoose = require("mongoose");
const auth = require("../middleware/auth.middleware");
const flags = require("../config/featureFlags");
const Admission = require("../models/Admission");
const University = require("../models/University");
const SavedItem = require("../models/SavedItem");
const Exchange = require("../models/Exchange");
const C = require("../config/admissions");
const view = require("../services/admissions/view");
const { isOpen } = require("../services/admissions/status");
const { keyOf } = require("../services/universities");
const reminders = require("../services/admissions/reminders");

const router = express.Router();
const isId = (v) => mongoose.Types.ObjectId.isValid(String(v || "")) && /^[0-9a-f]{24}$/i.test(String(v));
const notFound = (res) => res.status(404).json({ success: false, error: { code: "NOT_FOUND", message: "Not found" } });
const fail = (res, status, code, message) => res.status(status).json({ success: false, error: { code, message } });

router.use(auth, (req, res, next) => {
  if (req.isGuest || !isId(req.userId)) return notFound(res);
  if (!flags.isEnabled("admissionsV1", { id: String(req.userId), role: req.userRole })) return notFound(res);
  next();
});
const handle = (fn) => (req, res) => fn(req, res).catch((err) => {
  console.error("[admissions]", err?.message);
  fail(res, 500, "SERVER_ERROR", "Couldn't load admissions");
});

const ORDER = { closing_soon: 0, open: 1, upcoming: 2, expected: 3, closed: 4 };
const sortKey = (c) => (c.status.code === "upcoming" ? c.opens || "9999" : c.deadline || "9999");
const yes = (v) => v === "1" || v === "true";

router.get("/", handle(async (req, res) => {
  const now = new Date();
  const rows = await Admission.find({ state: "published" }).limit(2000).lean();
  const all = rows.map((a) => view.card(a, now));
  const country = String(req.query.country || "").toUpperCase().slice(0, 2);
  const level = String(req.query.level || "").toLowerCase();
  const q = keyOf(String(req.query.q || "").slice(0, 100));
  const items = all.filter((c) => {
    if (c.status.code === "closed" && !yes(req.query.closed)) return false;
    if (country && c.country !== country) return false;
    if (level && c.level !== level) return false;
    if (yes(req.query.open) && !isOpen(c.status)) return false;
    if (yes(req.query.noFee) && !c.fee.none) return false;
    if (yes(req.query.noIelts) && c.english.moiAccepted !== "yes") return false;
    if (yes(req.query.dsu) && !c.steps.includes("dsu")) return false;
    if (q && !keyOf(`${c.university.name} ${c.programme} ${c.city} ${c.countryName}`).includes(q)) return false;
    return true;
  }).sort((a, b) => ORDER[a.status.code] - ORDER[b.status.code] || sortKey(a).localeCompare(sortKey(b)) || a.university.name.localeCompare(b.university.name));
  const counts = new Map();
  for (const c of all) if (c.status.code !== "closed") counts.set(c.country, (counts.get(c.country) || 0) + 1);
  const countries = [...counts].map(([code, count]) => ({ code, name: view.countryName(code), count })).sort((a, b) => a.name.localeCompare(b.name));
  res.json({ success: true, items, total: items.length, facets: { countries, levels: C.LEVELS.map((l) => ({ code: l, label: C.LABELS.level[l] })) } });
}));

router.get("/saved/mine", handle(async (req, res) => {
  const now = new Date();
  const saved = await SavedItem.find({ user: req.userId, kind: { $in: ["admission", "scholarship"] } }).sort({ createdAt: -1 }).lean();
  const admissions = new Map((await Admission.find({ _id: { $in: saved.filter((s) => s.kind === "admission").map((s) => s.refId) }, state: "published" }).lean()).map((a) => [String(a._id), a]));
  const programmes = new Map((await Exchange.find({ _id: { $in: saved.filter((s) => s.kind === "scholarship").map((s) => s.refId) }, active: true }).populate("scholarship").lean()).map((p) => [String(p._id), p]));
  const items = [];
  for (const s of saved) {
    if (s.kind === "admission") {
      const a = admissions.get(String(s.refId));
      if (!a) continue;
      const c = view.card(a, now);
      items.push({ kind: "admission", id: c.id, title: `${c.university.name}: ${c.programme || c.levelLabel} (${c.callLabel})`, deadline: c.deadline, daysLeft: c.status.daysLeft, status: c.status, isEstimate: c.isEstimate });
    } else {
      const p = programmes.get(String(s.refId));
      if (!p) continue;
      const t = reminders.scholarshipTarget(p, now);
      items.push({ kind: "scholarship", id: String(p._id), title: p.title, university: p.university, deadline: t?.deadline || null, daysLeft: t ? t.daysLeft : null });
    }
  }
  items.sort((a, b) => (a.daysLeft ?? 1e9) - (b.daysLeft ?? 1e9));
  res.json({ success: true, items });
}));

router.get("/:id", handle(async (req, res) => {
  if (!isId(req.params.id)) return notFound(res);
  const a = await Admission.findOne({ _id: req.params.id, state: "published" }).lean();
  if (!a) return notFound(res);
  const uni = await University.findById(a.university).select("name shortName aliases").lean();
  const saved = !!(await SavedItem.findOne({ user: req.userId, kind: "admission", refId: a._id }).select("_id").lean());
  res.json({ success: true, admission: view.detail(a), related: await view.related(a, uni), saved });
}));

module.exports = router;
