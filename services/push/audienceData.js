// services/push/audienceData.js — push targeting phase 1: the data behind scripts/push-audience-audit.js and
// scripts/push-audience-backfill.js (kept here so tests run them on a fake database).
//   audit({ now })            → numbers only (see the script)
//   backfill({ apply, now })  → { plan counts, review rows, written counts }; writes only with apply: true
// Privacy (owner): never returns or prints a name, e-mail, phone, token or user id. The only text is university names:
// the directory's, and names students typed that 2 or more students share (a name typed by one student only is counted
// as a "singleton", never shown); a typed value that looks like an e-mail or a phone number is never shown either.
// Matching (services/events/audience.matchUniversity, the rule My Campus uses): exact name or alias of exactly one
// approved university (case, spaces, "&"/"and", accents and punctuation don't matter). Safe close match, also applied:
//   - "compact": the same letters with the spaces taken out ("NED University" vs "NEDUniversity…")
//   - "short": the typed value is the short name of exactly one approved university (and 3+ letters)
// Anything else that looks close (most of the words in common) goes to the review list and is never matched.
// Never overwrites (owner): a student with any university id stored keeps it (even one merged or hidden: counted);
// a city is filled only when the account has none, from the matched university's city.
const mongoose = require("mongoose");
const { matchUniversity } = require("../events/audience");
const { projectOf } = require("./audience");

const model = (name, file) => mongoose.models[name] || require(`../../models/${file}`);
const norm = (s) => String(s || "").toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();
const compact = (s) => norm(s).replace(/ /g, "");
const STOP = new Set(["the", "of", "and", "university", "institute", "college", "school", "campus", "pakistan", "karachi", "lahore", "islamabad"]);
const words = (s) => new Set(norm(s).split(" ").filter((w) => w.length > 1 && !STOP.has(w)));
const personalLooking = (s) => /@/.test(s) || /\d{6,}/.test(String(s).replace(/[\s-]/g, ""));
const emptyCity = (c) => !String(c || "").trim();

async function directory() {
  const University = model("University", "University");
  const rows = await University.find({}).select("_id name shortName city status mergedInto aliases").lean();
  const byId = new Map(rows.map((r) => [String(r._id), r]));
  const approved = rows.filter((r) => r.status === "approved" || r.status == null);
  return { byId, approved, get: (id) => byId.get(String(id)) || null };
}

/** exact (the shared rule), then the two safe close rules; else review candidates */
function matchOne(user, dir) {
  const m = matchUniversity(user, dir.get, dir.approved);
  if (m.id) return { id: m.id, how: m.how === "id" ? "id" : "exact" };
  const typed = m.typed || "";
  if (!typed) return { id: null, typed: "" };
  const c = compact(typed);
  const byCompact = dir.approved.filter((u) => compact(u.name) === c || (u.aliases || []).some((a) => compact(a) === c));
  if (c.length >= 6 && byCompact.length === 1) return { id: String(byCompact[0]._id), how: "compact" };
  const byShort = dir.approved.filter((u) => u.shortName && norm(u.shortName) === norm(typed));
  if (norm(typed).replace(/ /g, "").length >= 3 && byShort.length === 1) return { id: String(byShort[0]._id), how: "short" };
  // review: most of the meaningful words in common (never applied)
  const w = words(typed);
  const candidates = w.size ? dir.approved.filter((u) => {
    const v = words(u.name);
    const common = [...w].filter((x) => v.has(x)).length;
    return common > 0 && common / Math.max(w.size, v.size) >= 0.5;
  }).slice(0, 3).map((u) => u.name) : [];
  return { id: null, typed: typed.trim(), candidates, ambiguousShort: byShort.length > 1 };
}

/** students in pages of `batch` (by _id); fn(page) */
async function eachStudentPage(fields, fn, batch = 2000) {
  const User = model("User", "User");
  let last = null;
  for (;;) {
    const q = { role: "student", ...(last ? { _id: { $gt: last } } : {}) };
    const page = await User.find(q).select(fields).sort({ _id: 1 }).limit(batch).lean();
    if (!page.length) return;
    last = page[page.length - 1]._id;
    await fn(page);
    if (page.length < batch) return;
  }
}

function groupTyped(map) {
  const shown = []; let singletons = 0; let personal = 0;
  for (const [, v] of map) {
    if (v.personal) { personal += v.count; continue; }
    if (v.count < 2) { singletons += 1; continue; }
    shown.push(v);
  }
  shown.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  return { shown, singletons, personal };
}

async function audit({ now = new Date() } = {}) {
  const dir = await directory();
  const EngagementProfile = model("EngagementProfile", "EngagementProfile");
  const n = {
    students: 0,
    university: { storedApproved: 0, storedNotApproved: 0, matchableByName: 0, unmatchedTyped: 0, none: 0 },
    city: { with: 0, without: 0, fillableFromUniversity: 0 },
    reach: { d14cdf3a: 0, noProject: 0, otherProject: 0, noToken: 0, pushRefused: 0 },
  };
  const typed = new Map();
  await eachStudentPage("_id university universityName city +pushTokens", async (page) => {
    const refused = new Set((await EngagementProfile.distinct("user", { user: { $in: page.map((u) => u._id) }, osPushPermission: "denied" })).map(String));
    for (const u of page) {
      n.students += 1;
      const stored = u.university ? dir.get(u.university) : null;
      const m = matchOne(u, dir);
      if (stored && m.how === "id") n.university.storedApproved += 1;
      else if (u.university) n.university.storedNotApproved += 1;
      else if (m.id) n.university.matchableByName += 1;
      else if (m.typed) {
        n.university.unmatchedTyped += 1;
        const k = norm(m.typed);
        const row = typed.get(k) || { name: m.typed.slice(0, 80), count: 0, personal: personalLooking(m.typed) };
        row.count += 1; typed.set(k, row);
      } else n.university.none += 1;
      if (emptyCity(u.city)) {
        n.city.without += 1;
        const uni = m.id ? dir.get(m.id) : null;
        if (uni && !emptyCity(uni.city)) n.city.fillableFromUniversity += 1;
      } else n.city.with += 1;
      const p = projectOf(u.pushTokens || []);
      if (!p) n.reach.noToken += 1;
      else if (refused.has(String(u._id))) n.reach.pushRefused += 1;
      else n.reach[p] += 1;
    }
  });
  const g = groupTyped(typed);
  return { ...n, unmatchedNames: g.shown.map(({ name, count }) => ({ name, count })), unmatchedSingletons: g.singletons, unmatchedPersonalLooking: g.personal, at: now.toISOString() };
}

async function backfill({ apply = false, batch = 500, now = new Date() } = {}) {
  const dir = await directory();
  const User = model("User", "User");
  const plan = { setUniversity: new Map(), setCity: new Map() }; // university id → [user ids]; city → [user ids]
  const n = { students: 0, university: { exact: 0, compact: 0, short: 0, kept: 0, review: 0, nothingTyped: 0 }, city: { fill: 0, keptSet: 0, noCityKnown: 0 } };
  const review = new Map();
  await eachStudentPage("_id university universityName city", async (page) => {
    for (const u of page) {
      n.students += 1;
      let uniId = null;
      if (u.university) { // never overwrite a stored id
        n.university.kept += 1;
        const m = matchUniversity(u, dir.get, dir.approved);
        uniId = m.how === "id" ? m.id : null;
      } else {
        const m = matchOne(u, dir);
        if (m.id) {
          n.university[m.how] += 1; uniId = m.id;
          if (!plan.setUniversity.has(m.id)) plan.setUniversity.set(m.id, []);
          plan.setUniversity.get(m.id).push(u._id);
        } else if (m.typed) {
          n.university.review += 1;
          const k = norm(m.typed);
          const row = review.get(k) || { name: m.typed.slice(0, 80), count: 0, personal: personalLooking(m.typed), candidates: m.candidates || [] };
          row.count += 1; review.set(k, row);
        } else n.university.nothingTyped += 1;
      }
      if (!emptyCity(u.city)) { n.city.keptSet += 1; continue; }
      const city = uniId ? String(dir.get(uniId)?.city || "").trim() : "";
      if (!city) { n.city.noCityKnown += 1; continue; }
      n.city.fill += 1;
      if (!plan.setCity.has(city)) plan.setCity.set(city, []);
      plan.setCity.get(city).push(u._id);
    }
  });
  const written = { university: 0, city: 0, batches: 0 };
  if (apply) {
    const noUni = { $or: [{ university: null }, { university: { $exists: false } }] };
    const noCity = { $or: [{ city: "" }, { city: null }, { city: { $exists: false } }, { city: /^\s+$/ }] };
    for (const [uni, ids] of plan.setUniversity) {
      for (let i = 0; i < ids.length; i += batch) {
        const r = await User.updateMany({ $and: [{ _id: { $in: ids.slice(i, i + batch) }, role: "student" }, noUni] }, { $set: { university: new mongoose.Types.ObjectId(uni) } });
        written.university += r.modifiedCount || 0; written.batches += 1;
      }
    }
    for (const [city, ids] of plan.setCity) {
      for (let i = 0; i < ids.length; i += batch) {
        const r = await User.updateMany({ $and: [{ _id: { $in: ids.slice(i, i + batch) }, role: "student" }, noCity] }, { $set: { city } });
        written.city += r.modifiedCount || 0; written.batches += 1;
      }
    }
  }
  const g = groupTyped(review);
  return {
    apply, ...n,
    plan: { universities: plan.setUniversity.size, students: [...plan.setUniversity.values()].reduce((s, a) => s + a.length, 0), cities: plan.setCity.size, cityStudents: [...plan.setCity.values()].reduce((s, a) => s + a.length, 0) },
    review: g.shown.map(({ name, count, candidates }) => ({ name, count, candidates })), reviewSingletons: g.singletons, reviewPersonalLooking: g.personal,
    written, at: now.toISOString(),
  };
}

module.exports = { audit, backfill, matchOne, norm, _test: { personalLooking, words } };
