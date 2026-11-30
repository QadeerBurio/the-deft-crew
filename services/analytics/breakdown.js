// services/analytics/breakdown.js: students by university or by city, with feature usage for each (feat/admin-breakdown).
// GET /api/analytics/admin/breakdown?by=university|city|campus_city&preset|from&to[&university=&city=]. Read only.
// No second version of any number: every column is the metrics page's figure (adminMetrics.windowFigures /
// snapshotFigures: the same records, the same exclusions) or the app growth page's (offers claimed, Resume Studio, AI
// chat, events), split by the student's CURRENT university / city. A row that can't be placed (an account deleted since,
// or not a student) is shown apart, so each column adds up to the overview's number.
//   by university: the shared list's entry (short name, e.g. MUET), "unmatched names" (link: admin → universities →
//                  unmatched names), "none"
//   by city:       the student's own city, cleaned (a city on the app's list, "not set", "other",
//                  "Karachi (old default, unconfirmed)"); by campus_city: the city of the student's university
// A row with fewer than MIN_COHORT (5) students shows no numbers (null, "–" on the page). Confessions and posts are
// counted over the whole range only (never per day). Cached 60 s per range + filter.
const mongoose = require("mongoose");
const { rangeOf, MIN_COHORT } = require("./adminMetrics");
const { testRule, liveIds, NOT_ACTIVE } = require("./accountRules");
const { studentIndex, scopeOf, UNI_BUCKETS } = require("./studentGroups");
const { BUCKETS } = require("./cityClean");
const { dayKey } = require("../../utils/karachiTime");

const TTL = 60 * 1000;
const cache = new Map();
const clearCache = () => cache.clear();

const COLUMNS = [
  { key: "students", label: "students", definition: "student accounts now (not suspended, banned or deactivated; test accounts left out), the same count as the overview's students card." },
  { key: "signups", label: "new sign-ups", definition: "student accounts created in the range (Karachi days), as on the metrics page." },
  { key: "active30", label: "active (30 days)", definition: "students active in the last 30 days, as of now (as on the metrics page)." },
  { key: "offers_claimed", label: "offers claimed", feature: true, since: "30 Nov", definition: "offers students claimed (added to My Discounts) in the range. Claims have a date since 30 Nov 2026; earlier claims aren't counted." },
  { key: "redemptions", label: "discounts redeemed", feature: true, definition: "brand-confirmed redemptions in the range (the metrics page's redemptions)." },
  { key: "loyalty_visits", label: "loyalty visits", feature: true, definition: "loyalty visits counted in the range minus reversals (the metrics page's visits)." },
  { key: "box_orders", label: "surprise box orders", feature: true, definition: "Surprise Box orders placed in the range (the metrics page's orders)." },
  { key: "job_applications", label: "job applications", feature: true, definition: "job applications sent in the range (the metrics page's applications)." },
  { key: "resume_studio", label: "Resume Studio", feature: true, days: true, definition: "students who used Resume Studio, and on how many days (as on the app growth page)." },
  { key: "confessions_posts", label: "confessions and posts", feature: true, definition: "confessions and posts written in the range (the metrics page's posts + confessions). Counted over the whole range only, never per day." },
  { key: "ai_chat", label: "AI chat", feature: true, days: true, since: "30 Nov", definition: "students who got an AI chat reply, and on how many days. Recorded since 30 Nov 2026 (app update)." },
  { key: "events", label: "events", feature: true, definition: "event registrations made in the range (as on the app growth page)." },
];

// ---------- the rows of each feature: { who, n?, day? } (the metrics / app growth pages' records and filters) ----------
async function featureRows(r, rule) {
  const within = { $gte: r.from, $lte: r.to };
  const k = { from: dayKey(r.from), to: dayKey(r.to) };
  const M = (n) => mongoose.models[n] || require(`../../models/${n}`);
  const live = async (rows, field) => { const s = await liveIds(rows.map((x) => x[field]), rule); return rows.filter((x) => s.has(String(x[field]))); };
  const out = {};
  out.offers_claimed = (await M("DomainEvent").find({ type: "offer.claimed", at: within }).select("actor").lean()).map((e) => ({ who: e.actor }));
  // metrics: salesRows (test accounts left out; deleted students' redemptions kept: they can't be placed)
  out.redemptions = (await require("../brandSales").salesRows({ from: r.from, to: r.to, includeArchived: true, rule })).map((x) => ({ who: x.studentId }));
  const ledger = await live(await M("LoyaltyLedger").find({ effectiveAt: within }).select("student type visitsDelta").lean(), "student");
  out.loyalty_visits = ledger.filter((x) => (x.type === "CREDIT" && x.visitsDelta > 0) || (x.type === "REVERSAL" && x.visitsDelta < 0)).map((x) => ({ who: x.student, n: x.type === "CREDIT" ? 1 : -1 }));
  out.box_orders = (await live(await M("SurplusOrder").find({ createdAt: within }).select("student").lean(), "student")).map((x) => ({ who: x.student }));
  out.job_applications = (await live(await M("JobApplication").find({ appliedAt: within }).select("userId").lean(), "userId")).map((x) => ({ who: x.userId }));
  const EV = M("EngagementEvent");
  out.resume_studio = (await EV.find({ dayKey: { $gte: k.from, $lte: k.to }, name: { $regex: "^(resume_|cv_completed$|template_)" } }).select("user dayKey").lean()).map((e) => ({ who: e.user, day: e.dayKey }));
  const posts = await M("Post").find({ createdAt: within }).select("user").lean();
  const confessions = await M("Confession").find({ createdAt: within }).select("user").lean();
  out.confessions_posts = (await live([...posts, ...confessions], "user")).map((x) => ({ who: x.user }));
  out.ai_chat = (await EV.find({ name: "ai_chat_used", dayKey: { $gte: k.from, $lte: k.to } }).select("user dayKey").lean()).map((e) => ({ who: e.user, day: e.dayKey }));
  const { Registration } = require("../../models/Event");
  out.events = (await Registration.find({ createdAt: within }).select("userId").lean()).map((x) => ({ who: x.userId }));
  return out;
}

const keyOf = { university: (s) => s.university, city: (s) => s.city, campus_city: (s) => s.campusCity };
const BUCKET_KEYS = new Set(["none", "unmatched", "not_set", "other", "karachi_old_default"]);

async function compute(q, now) {
  const by = ["university", "city", "campus_city"].includes(q.by) ? q.by : "university";
  const r = rangeOf(q, now);
  const rule = testRule();
  const index = await studentIndex(rule);
  const sc = scopeOf(q, index);
  const inScope = (id) => !sc || sc.ids.has(String(id));
  const groupOf = keyOf[by];

  // the groups, with their students
  const groups = new Map();
  const group = (s) => {
    const g = groupOf(s);
    if (!groups.has(g.key)) groups.set(g.key, { key: g.key, label: g.label, name: g.name || g.label, bucket: BUCKET_KEYS.has(g.key), students: 0, signups: 0, active30: 0, features: {} });
    return groups.get(g.key);
  };
  for (const s of index.byId.values()) if (inScope(s.id)) { const g = group(s); if (s.active) g.students += 1; if (s.createdAt >= r.from && s.createdAt <= r.to) g.signups += 1; }
  const { activeStudents } = require("./activity");
  for (const p of await activeStudents({ since: new Date(now.getTime() - 30 * 864e5), rule })) {
    const s = index.byId.get(String(p.user));
    if (s && inScope(s.id)) group(s).active30 += 1;
  }

  // features: each row placed under its student's group, or "can't be placed"
  const rows = await featureRows(r, rule);
  const unplaced = {};
  const isTest = new Set((await require("./accountRules").testIds(rule)).map(String));
  for (const col of COLUMNS.filter((c) => c.feature)) {
    const per = new Map(); // group key → { students: Set, times }
    for (const row of rows[col.key]) {
      const id = String(row.who?._id || row.who || "");
      if (isTest.has(id)) continue;
      const s = index.byId.get(id);
      if (!s) { if (!sc) unplaced[col.key] = (unplaced[col.key] || 0) + (col.days ? 0 : row.n ?? 1); continue; }
      if (!inScope(id)) continue;
      const g = group(s);
      const p = per.get(g.key) || { students: new Set(), times: 0, days: new Set() };
      p.students.add(id);
      if (col.days) p.days.add(`${id}|${row.day}`); else p.times += row.n ?? 1;
      per.set(g.key, p);
    }
    for (const g of groups.values()) {
      const p = per.get(g.key);
      g.features[col.key] = { students: p ? p.students.size : 0, times: p ? (col.days ? p.days.size : Math.max(0, p.times)) : 0 };
    }
  }

  // totals (before hiding small rows: the same as the overview's figures)
  const sum = (f) => [...groups.values()].reduce((a, g) => a + f(g), 0);
  const totals = { students: sum((g) => g.students), signups: sum((g) => g.signups), active30: sum((g) => g.active30), features: {} };
  for (const col of COLUMNS.filter((c) => c.feature)) totals.features[col.key] = { students: sum((g) => g.features[col.key].students), times: sum((g) => g.features[col.key].times) + (unplaced[col.key] || 0) };

  // fewer than MIN_COHORT students: no numbers for the row
  const list = [...groups.values()].map((g) => (g.students < MIN_COHORT
    ? { key: g.key, label: g.label, name: g.name, bucket: g.bucket, suppressed: true, students: null, signups: null, active30: null, features: Object.fromEntries(Object.keys(g.features).map((k) => [k, null])) }
    : { ...g, suppressed: false }));
  list.sort((a, b) => (a.bucket - b.bucket) || ((b.students ?? -1) - (a.students ?? -1)) || a.label.localeCompare(b.label));

  // data quality: how big each problem bucket is (the whole list, never filtered)
  const all = [...index.byId.values()].filter((s) => s.active);
  const otherRaw = new Map();
  for (const s of all) if (s.city.key === "other" && s.city.raw) otherRaw.set(s.city.raw, (otherRaw.get(s.city.raw) || 0) + 1);
  const quality = {
    students: all.length,
    universityNone: all.filter((s) => s.university.key === "none").length,
    universityUnmatched: all.filter((s) => s.university.key === "unmatched").length,
    cityNotSet: all.filter((s) => s.city.key === "not_set").length,
    cityOther: all.filter((s) => s.city.key === "other").length,
    cityOldDefault: all.filter((s) => s.city.key === "karachi_old_default").length,
    // the unrecognised city values seen by at least MIN_COHORT students (a single student's typing isn't shown)
    otherCities: [...otherRaw.entries()].filter(([, n]) => n >= MIN_COHORT).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([raw, count]) => ({ raw, count })),
    definitions: {
      universityNone: "students with no university on their account.",
      universityUnmatched: "students on an old typed university name not matched yet (admin → universities → unmatched names).",
      cityNotSet: "students with no city.",
      cityOther: "students whose city isn't one on the app's list (after trimming, case, \", Pakistan\" and short forms like KHI).",
      cityOldDefault: `"Karachi" set automatically on accounts made before 24 Nov 2026 and never confirmed: may not be where the student is.`,
    },
  };

  return {
    by,
    range: { preset: r.preset, from: dayKey(r.from), to: dayKey(r.to), days: r.days },
    filter: sc ? { university: sc.university, city: sc.city, label: sc.label, students: sc.ids.size } : null,
    minCohort: MIN_COHORT,
    columns: COLUMNS.map(({ key, label, definition, since, days }) => ({ key, label, definition, source: "tdc", ...(since ? { since } : {}), ...(days ? { times: "days" } : { times: "times" }) })),
    groupLabel: by === "university" ? "university" : by === "city" ? "student's city" : "campus city",
    rows: list,
    unplaced: sc ? null : { label: "can't be placed (account deleted since, or not a student)", features: Object.fromEntries(COLUMNS.filter((c) => c.feature).map((c) => [c.key, unplaced[c.key] || 0])) },
    totals,
    quality,
    links: { unmatched: "universities → unmatched names" },
    buckets: { ...UNI_BUCKETS, ...BUCKETS },
    generatedAt: now.toISOString(),
  };
}

/** cached 60 s per range + grouping + filter */
async function breakdown(q = {}, { now = new Date() } = {}) {
  const key = JSON.stringify([q.by || "university", q.preset || "", q.from || "", q.to || "", q.university || "", q.city || ""]);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return { ...hit.data, cached: true };
  const data = await compute(q, now);
  if (cache.size > 200) cache.clear();
  cache.set(key, { at: Date.now(), data });
  return { ...data, cached: false };
}

module.exports = { breakdown, clearCache, COLUMNS, featureRows, NOT_ACTIVE };
