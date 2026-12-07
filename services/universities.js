// services/universities.js — the shared university list (models/University.js): the full list, search, matching
// typed names, merging duplicates and the admin's "unmatched names". Only admins add to the list (students can't).
// Matching (careers) never calls this.
//   all()                       every approved university, A–Z, with aliases (the app / portal dropdowns)
//   keyOf(text)                 the name normalised for matching
//   search(q, { limit })        approved universities whose name / short name / aliases match (case and space don't matter)
//   bestMatch(text, city?)      the approved university a typed name most likely means, or null ("did you mean …?")
//   unmatchedEntry(name)        an old app build's typed name that matches nothing: kept as an unmatched entry (never listed)
//   displayName(user)           the name to show for a student (shared list first, the old text as a fallback)
//   unmatched()                 the old typed names students have, grouped with counts and a suggested match with a
//                               confidence (high / medium / low / none, services/universityMatch.js) and alternatives
//   unmatchedSummary()          { unmatched, students, matchedToday } for the admin page's counts
//   merge(fromId, toId)         every student / offer / confession moves to `toId`; `from`'s name becomes an alias
//   recount(ids)                studentCount for these universities
const mongoose = require("mongoose");
const University = require("../models/University");
const matcher = require("./universityMatch");

const STOP = new Set(["the", "of", "and", "for", "in", "at", "pakistan", "pk"]);
const CAMPUS = /\b(main|city|north|south|east|west|new|old|gulshan|clifton|airport|defence|road|link|m-9|campus|branch|sub-campus)\b/g;

/** "NED University of Engg. & Tech — Karachi" -> "ned university engg tech karachi" */
function keyOf(text) {
  return String(text || "")
    .toLowerCase()
    .normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .replace(/&/g, " and ")
    .replace(/[—–-]/g, " ")
    .replace(/[^a-z0-9 ]+/g, " ")
    .split(/\s+/).filter((w) => w && !STOP.has(w)).join(" ");
}
// the same name without campus / city words, for "did you mean"
const coreOf = (text, city = "") => {
  const cityWords = new Set(keyOf(city).split(" ").filter(Boolean));
  return keyOf(text).replace(CAMPUS, " ").split(/\s+/).filter((w) => w && !cityWords.has(w)).join(" ");
};
// short forms students type ("Inst. of Business Mgmt", "Univ of Engg & Tech")
const ABBR = { inst: "institute", instt: "institute", univ: "university", uni: "university", engg: "engineering", eng: "engineering", tech: "technology", mgmt: "management", sci: "sciences", science: "sciences", intl: "international", govt: "government", med: "medical", coll: "college" };
const tokens = (k) => new Set(String(k || "").split(" ").filter(Boolean).map((w) => ABBR[w] || w));
// share of words in common; a word also counts when one is the start of the other ("comput" / "computer")
const jaccard = (a, b) => {
  const A = [...tokens(a)]; const B = [...tokens(b)];
  if (!A.length || !B.length) return 0;
  const same = (x, y) => x === y || (x.length >= 4 && y.length >= 4 && (x.startsWith(y) || y.startsWith(x)));
  const n = A.filter((x) => B.some((y) => same(x, y))).length;
  return n / (A.length + B.length - n);
};

// feat/admissions: blank country = Pakistan (every entry before it). Signup, a student's university, the app / portal
// dropdowns and matching list Pakistan only.
const LOCAL = { $or: [{ country: { $exists: false } }, { country: null }, { country: "" }, { country: "PK" }] };
const isLocal = (u) => !!u && (!u.country || String(u.country).toUpperCase() === "PK");

// approved entries, in memory (a few hundred rows): search stays fast without a text index
let cache = null;
let cacheAt = 0;
const TTL = 60 * 1000; // an admin's change shows within a minute everywhere (and at once on the server that made it)
async function approved() {
  if (cache && Date.now() - cacheAt < TTL) return cache;
  // Pakistan only (feat/admissions: a foreign university, for the admissions tracker, has a country; blank = Pakistan)
  const rows = await University.find({ status: "approved", ...LOCAL }).select("name shortName city province aliases key studentCount").lean();
  cache = rows.map((u) => ({ ...u, keys: [keyOf(u.name), keyOf(u.shortName), ...(u.aliases || []).map(keyOf)].filter(Boolean), compact: [u.name, u.shortName, ...(u.aliases || [])].map((x) => keyOf(x).replace(/ /g, "")) }));
  cacheAt = Date.now();
  return cache;
}
const bust = () => { cache = null; };

const view = (u) => ({ id: String(u._id), name: u.name, shortName: u.shortName || "", city: u.city || "", status: u.status || "unmatched" });

/** every approved university, A–Z, with its other names (for filtering in the dropdown) */
async function all() {
  return (await approved()).slice().sort((a, b) => a.name.localeCompare(b.name)).map((u) => ({ ...view(u), aliases: u.aliases || [] }));
}

async function search(q, { limit = 20 } = {}) {
  const list = await approved();
  const k = keyOf(q);
  if (!k) return list.slice().sort((a, b) => (b.studentCount || 0) - (a.studentCount || 0) || a.name.localeCompare(b.name)).slice(0, limit).map(view);
  const compact = k.replace(/ /g, "");
  const words = k.split(" ");
  const scored = [];
  for (const u of list) {
    let s = 0;
    if (u.compact.some((c) => c === compact)) s = 100; // "iobm", "fast nuces", "lums"
    else if (u.compact.some((c) => c.startsWith(compact))) s = 80;
    else if (u.keys.some((key) => words.every((w) => key.split(" ").some((t) => t.startsWith(w))))) s = 60; // every word starts a word
    else if (u.compact.some((c) => c.includes(compact)) || keyOf(u.city).startsWith(k)) s = 40;
    if (s) scored.push({ u, s });
  }
  return scored.sort((a, b) => b.s - a.s || (b.u.studentCount || 0) - (a.u.studentCount || 0) || a.u.name.localeCompare(b.u.name)).slice(0, limit).map((x) => view(x.u));
}

/** the approved university a typed name most likely is (name, short name, alias, or nearly the same words) */
async function bestMatch(text, city = "") {
  const list = await approved();
  const k = keyOf(text);
  if (!k) return null;
  const compact = k.replace(/ /g, "");
  const exact = list.find((u) => u.compact.includes(compact));
  if (exact) return exact;
  const core = coreOf(text, city);
  let best = null;
  let bestScore = 0;
  for (const u of list) {
    for (const key of u.keys) {
      const sc = Math.max(jaccard(core, coreOf(key, u.city)), jaccard(k, key));
      const sameCity = city && keyOf(city) === keyOf(u.city);
      const score = sc + (sameCity ? 0.1 : 0);
      if (score > bestScore) { bestScore = score; best = u; }
    }
  }
  return bestScore >= 0.75 ? best : null;
}

/** an old app build's typed name that matches nothing: one unmatched entry per name (no status: never in the list;
 *  the admin matches it under "unmatched names") */
async function unmatchedEntry(name) {
  const clean = String(name || "").replace(/\s+/g, " ").trim().slice(0, 150);
  if (clean.length < 2) return null;
  const existing = await University.findOne({ name: clean }).lean();
  if (existing) return existing.status === "hidden" && existing.mergedInto ? University.findById(existing.mergedInto).lean() : existing;
  try {
    return (await University.create({ name: clean, key: keyOf(clean), source: "signup" })).toObject();
  } catch (e) {
    if (e?.code !== 11000) throw e;
    return University.findOne({ name: clean }).lean();
  }
}

/** the name to show for a student: the shared list's, else the text they signed up with */
function displayName(user) {
  const u = user?.university;
  if (u && typeof u === "object" && u.name) return u.name;
  return user?.universityName || "";
}

/** students per university, for these ids (or all) */
async function countsFor(ids = null) {
  const User = mongoose.model("User");
  const filter = { role: "student", university: ids ? { $in: ids.map((x) => new mongoose.Types.ObjectId(String(x))) } : { $ne: null } };
  const m = new Map();
  for (const u of await User.find(filter).select("university").lean()) { const k = String(u.university); m.set(k, (m.get(k) || 0) + 1); }
  return m;
}
async function recount(ids) {
  const list = [...new Set((ids || []).filter(Boolean).map(String))];
  if (!list.length) return;
  const m = await countsFor(list);
  await Promise.all(list.map((id) => University.updateOne({ _id: id }, { $set: { studentCount: m.get(id) || 0 } })));
}

const UNMATCHED = { $or: [{ status: { $exists: false } }, { status: null }] };
const CONFIDENCE_ORDER = { high: 0, medium: 1, low: 2, none: 3 };
/** old typed names (signup entries without a status) that students use, with counts, the most likely official
 *  university, how sure that is (high / medium / low / none) and a few alternatives. Read only. */
async function unmatched() {
  const rows = await University.find(UNMATCHED).select("name city").lean();
  if (!rows.length) return [];
  const [counts, list] = await Promise.all([countsFor(rows.map((r) => r._id)), approved()]);
  const { matchUniversity } = require("./events/audience");
  const byId = new Map(list.map((u) => [String(u._id), u]));
  const out = rows.map((r) => {
    const exact = matchUniversity({ universityName: r.name }, () => null, list).id;
    const s = exact
      ? { match: view(byId.get(exact)), confidence: "high", score: 1, reason: "Exact directory name or alias", alternatives: [] }
      : matcher.suggest(r.name, list, { city: r.city, view });
    return { id: String(r._id), name: r.name, city: r.city || "", students: counts.get(String(r._id)) || 0, suggestion: s.match, exact: !!exact, confidence: s.confidence, score: s.score, reason: s.reason, alternatives: s.alternatives };
  });
  return out.sort((a, b) => CONFIDENCE_ORDER[a.confidence] - CONFIDENCE_ORDER[b.confidence] || Number(b.exact) - Number(a.exact) || b.students - a.students || a.name.localeCompare(b.name));
}

// midnight in Pakistan (UTC+5, no daylight saving) as a Date
const startOfTodayPK = (now = new Date()) => { const pk = new Date(now.getTime() + 5 * 3600e3); pk.setUTCHours(0, 0, 0, 0); return new Date(pk.getTime() - 5 * 3600e3); };
/** the admin page's counts: unmatched names, students on them, names matched (or added as new) today */
async function unmatchedSummary(now = new Date()) {
  const rows = await University.find(UNMATCHED).select("_id").lean();
  const counts = rows.length ? await countsFor(rows.map((r) => r._id)) : new Map();
  const AdminActionLog = mongoose.models.AdminActionLog || require("../models/AdminActionLog");
  const done = await AdminActionLog.find({ targetType: "University", action: { $in: ["university.match", "university.add_unmatched"] }, at: { $gte: startOfTodayPK(now) } }).select("targetId").lean();
  return { unmatched: rows.length, students: [...counts.values()].reduce((a, b) => a + b, 0), matchedToday: new Set(done.map((d) => String(d.targetId))).size };
}

/** move everything from one entry to another; the old name stays findable as an alias */
async function merge(fromId, toId) {
  if (String(fromId) === String(toId)) throw Object.assign(new Error("Pick a different university to merge into"), { status: 400, code: "SAME_UNIVERSITY" });
  const [from, to] = await Promise.all([University.findById(fromId), University.findById(toId)]);
  if (!from || !to) throw Object.assign(new Error("University not found"), { status: 404, code: "NOT_FOUND" });
  if (to.status === "hidden") throw Object.assign(new Error("Merge into a university that is shown, not a hidden one"), { status: 400, code: "TARGET_HIDDEN" });
  const User = mongoose.model("User");
  const moved = {};
  moved.students = (await User.updateMany({ university: from._id }, { $set: { university: to._id, universityName: to.name } })).modifiedCount || 0;
  for (const m of ["Offer", "Confession"]) {
    const Model = mongoose.models[m] || require(`../models/${m}`);
    moved[m.toLowerCase() + "s"] = (await Model.updateMany({ university: from._id }, { $set: { university: to._id } })).modifiedCount || 0;
  }
  const aliases = new Set([...(to.aliases || []), from.name, ...(from.aliases || [])].filter((a) => a && a !== to.name));
  to.aliases = [...aliases].slice(0, 60);
  if (to.status !== "approved" && from.status === "approved") to.status = "approved";
  await to.save();
  from.status = "hidden";
  from.mergedInto = to._id;
  await from.save();
  await recount([from._id, to._id]);
  bust();
  return { from: view(from), to: view(to), moved };
}

module.exports = { LOCAL, isLocal, keyOf, coreOf, all, search, bestMatch, unmatchedEntry, displayName, unmatched, unmatchedSummary, startOfTodayPK, merge, recount, countsFor, view, bust, approved };
