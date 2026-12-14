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
// Never overwrites (owner): a student with a university id stored keeps it, with one exception (owner, 14 Dec 2026): an
// id whose row was merged into an approved university is repointed to that university. A stored id with no approved
// target (pending, hidden, an old build's unmatched name, missing) is never touched: it goes to the review list.
// A city is filled only when the account has none, from the matched university's city.
// "Approved" means status "approved": a row with no status is an old build's unmatched name, never a match.
const mongoose = require("mongoose");
const { matchUniversity } = require("../events/audience");
const { projectOf, D14 } = require("./audience");
const DAY = 24 * 60 * 60 * 1000;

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
  const approved = rows.filter((r) => r.status === "approved");
  return { byId, approved, get: (id) => byId.get(String(id)) || null };
}

/** What a stored university id points at: approved; merged (the chain followed, up to 10 hops) into an approved one or
 *  not; no merge target: pending (a student's request), hidden (rejected), unmatched (no status: an old build's typed
 *  name), other; or missing (no such row). */
function storedKind(id, dir) {
  const row = dir.get(id);
  if (!row) return { kind: "missing", row: null };
  if (!row.mergedInto) {
    if (row.status === "approved") return { kind: "approved", row, final: row };
    const kind = row.status === "pending" ? "pending" : row.status === "hidden" ? "hiddenNoTarget" : row.status == null ? "unmatchedEntry" : "other";
    return { kind, row };
  }
  const seen = new Set([String(row._id)]);
  let cur = row;
  while (cur && cur.mergedInto && !seen.has(String(cur.mergedInto)) && seen.size <= 10) { seen.add(String(cur.mergedInto)); cur = dir.get(cur.mergedInto); }
  if (cur && !cur.mergedInto && cur.status === "approved") return { kind: "mergedIntoApproved", row, final: cur };
  return { kind: "mergedIntoNotApproved", row };
}
const STORED_KINDS = ["mergedIntoApproved", "mergedIntoNotApproved", "unmatchedEntry", "pending", "hiddenNoTarget", "missing", "other"];
const STORED_LABEL = {
  mergedIntoNotApproved: "stored: merged into a university that isn't approved",
  unmatchedEntry: "stored: an old build's unmatched name (no status)",
  pending: "stored: pending (a student's request)",
  hiddenNoTarget: "stored: hidden / rejected, no merge target",
  missing: "stored: the university row no longer exists",
  other: "stored: other",
};

const bucketOf = (d, now) => {
  if (!d) return "never";
  const age = +now - +new Date(d);
  return age <= 7 * DAY ? "d7" : age <= 30 * DAY ? "d30" : age <= 90 * DAY ? "d90" : "older";
};
const inc = (o, k, by = 1) => { o[k] = (o[k] || 0) + by; };

/** students with no push token: why (counts only) */
async function noTokenDetail(users, acc, now) {
  if (!users.length) return;
  const ids = users.map((u) => u._id);
  const EngagementProfile = model("EngagementProfile", "EngagementProfile");
  const EngagementEvent = model("EngagementEvent", "EngagementEvent");
  const PushTokenRemoval = model("PushTokenRemoval", "PushTokenRemoval");
  const PushLog = model("PushLog", "PushLog");
  const PushTokenProblem = model("PushTokenProblem", "PushTokenProblem");
  const [profiles, clientUsers, removals, sentUsers, opens, problems] = await Promise.all([
    EngagementProfile.find({ user: { $in: ids } }).select("user stats osPushPermission pushPermissionAskedAt").lean(),
    EngagementEvent.distinct("user", { user: { $in: ids }, source: "client" }),
    PushTokenRemoval.find({ user: { $in: ids } }).select("user platform reason at").sort({ at: -1 }).lean(),
    PushLog.distinct("user", { user: { $in: ids }, status: "sent" }),
    EngagementEvent.find({ user: { $in: ids }, name: "app_open", "meta.appVersion": { $exists: true } }).select("user meta createdAt").sort({ createdAt: -1 }).lean(),
    PushTokenProblem.find({ user: { $in: ids } }).select("user errorType at").sort({ at: -1 }).lean(),
  ]);
  const lastProblem = new Map(); for (const p of problems) if (!lastProblem.has(String(p.user))) lastProblem.set(String(p.user), p);
  const prof = new Map(profiles.map((p) => [String(p.user), p]));
  const client = new Set(clientUsers.map(String));
  const sent = new Set(sentUsers.map(String));
  const removed = new Map(); for (const r of removals) if (!removed.has(String(r.user))) removed.set(String(r.user), r);
  const lastOpen = new Map(); for (const e of opens) if (!lastOpen.has(String(e.user))) lastOpen.set(String(e.user), e);
  for (const u of users) {
    const id = String(u._id); const p = prof.get(id); const open = lastOpen.get(id); const rem = removed.get(id);
    acc.total += 1;
    if (u.emailVerified === false) acc.signupNotFinished += 1;
    if (u.accountStatus && u.accountStatus !== "active") acc.accountNotActive += 1;
    inc(acc.signedUp, bucketOf(u.createdAt, now) === "never" ? "unknown" : ["d7", "d30"].includes(bucketOf(u.createdAt, now)) ? "d30" : bucketOf(u.createdAt, now));
    inc(acc.seenInApp, client.has(id) ? "yes" : "no");
    inc(acc.lastActive, bucketOf(p?.stats?.lastActiveAt, now));
    inc(acc.appVersion, open?.meta?.appVersion ? String(open.meta.appVersion) : "notReported");
    const why = rem ? ({ logout: "removedLogout", other_account: "removedOtherAccount" }[rem.reason] || "removedDeviceGone") : sent.has(id) ? "hadOneNoRecord" : "noEvidence";
    inc(acc.tokenHistory, why);
    const prob = lastProblem.get(id);
    if (prob) { acc.fetchFailed.students += 1; inc(acc.fetchFailed.byErrorType, String(prob.errorType || "unknown")); }
    const platform = rem?.platform && rem.platform !== "unknown" ? rem.platform : open?.meta?.platform || "unknown";
    inc(acc.platform, ["android", "ios"].includes(platform) ? platform : "unknown");
    inc(acc.permissionReported, p?.osPushPermission && p.osPushPermission !== "undetermined" ? p.osPushPermission : p ? "neverReported" : "noProfile");
  }
}

/** students whose only tokens are of another EAS project (the old 112506b0 build) */
async function oldProjectDetail(users, acc, now) {
  if (!users.length) return;
  const ids = users.map((u) => u._id);
  const EngagementProfile = model("EngagementProfile", "EngagementProfile");
  const EngagementEvent = model("EngagementEvent", "EngagementEvent");
  const PushLog = model("PushLog", "PushLog");
  const since = new Date(+now - 30 * DAY);
  const [active, delivered, opens] = await Promise.all([
    EngagementProfile.distinct("user", { user: { $in: ids }, "stats.lastActiveAt": { $gte: since } }),
    PushLog.distinct("user", { user: { $in: ids }, receiptStatus: "ok", sentAt: { $gte: since } }),
    EngagementEvent.find({ user: { $in: ids }, name: "app_open", "meta.appVersion": { $exists: true } }).select("user meta createdAt").sort({ createdAt: -1 }).lean(),
  ]);
  const lastOpen = new Map(); for (const e of opens) if (!lastOpen.has(String(e.user))) lastOpen.set(String(e.user), e);
  acc.total += users.length;
  acc.active30 += active.length;
  acc.deliveredOk30 += delivered.length;
  for (const u of users) {
    const projects = new Set((u.pushTokens || []).map((t) => String(t.projectId || "").slice(0, 8).toLowerCase()).filter(Boolean));
    inc(acc.byProject, projects.has("112506b0") ? "112506b0" : "other");
    const open = lastOpen.get(String(u._id));
    inc(acc.appVersion, open?.meta?.appVersion ? String(open.meta.appVersion) : "notReported");
  }
}

/** which Railway variable would send to each project (its NAME only; never the value) */
function sendConfig() {
  const { tokenSource } = require("../../utils/expoProjects");
  return { "112506b0": tokenSource("112506b0-7553-4a1b-afeb-6a37019cc15f"), d14cdf3a: tokenSource(D14) };
}

/** for the review list: the approved university this name matches, else the close ones */
function candidatesFor(name, dir) {
  const m = matchOne({ universityName: name }, dir);
  return m.id ? [dir.get(m.id)?.name].filter(Boolean) : m.candidates || [];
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
    storedNotApprovedBy: Object.fromEntries(STORED_KINDS.map((k) => [k, 0])),
    storedNotApprovedNameMatches: 0,
    city: { with: 0, without: 0, fillableFromUniversity: 0 },
    reach: { d14cdf3a: 0, noProject: 0, otherProject: 0, noToken: 0, pushRefused: 0 },
  };
  const typed = new Map();
  const noToken = { total: 0, fetchFailed: { students: 0, byErrorType: {} }, signupNotFinished: 0, accountNotActive: 0, signedUp: {}, seenInApp: {}, lastActive: {}, appVersion: {}, tokenHistory: {}, platform: {}, permissionReported: {} };
  const oldProject = { total: 0, active30: 0, deliveredOk30: 0, byProject: {}, appVersion: {} };
  await eachStudentPage("_id university universityName city createdAt emailVerified accountStatus +pushTokens", async (page) => {
    const noTokenUsers = []; const oldUsers = [];
    const refused = new Set((await EngagementProfile.distinct("user", { user: { $in: page.map((u) => u._id) }, osPushPermission: "denied" })).map(String));
    for (const u of page) {
      n.students += 1;
      const stored = u.university ? dir.get(u.university) : null;
      const m = matchOne(u, dir);
      if (stored && m.how === "id") n.university.storedApproved += 1;
      else if (u.university) {
        n.university.storedNotApproved += 1;
        const k = storedKind(u.university, dir).kind;
        n.storedNotApprovedBy[STORED_KINDS.includes(k) ? k : "other"] += 1;
        if (m.id && m.how !== "id") n.storedNotApprovedNameMatches += 1;
      }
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
      if (!p) { n.reach.noToken += 1; noTokenUsers.push(u); }
      else if (refused.has(String(u._id))) n.reach.pushRefused += 1;
      else { n.reach[p] += 1; if (p === "otherProject") oldUsers.push(u); }
    }
    await noTokenDetail(noTokenUsers, noToken, now);
    await oldProjectDetail(oldUsers, oldProject, now);
  });
  const g = groupTyped(typed);
  return { ...n, noToken, oldProject: { ...oldProject, sendConfig: sendConfig() }, unmatchedNames: g.shown.map(({ name, count }) => ({ name, count })), unmatchedSingletons: g.singletons, unmatchedPersonalLooking: g.personal, at: now.toISOString() };
}

async function backfill({ apply = false, batch = 500, now = new Date() } = {}) {
  const dir = await directory();
  const User = model("User", "User");
  // university id → [user ids]; "old>new" → [user ids]; city → [user ids]
  const plan = { setUniversity: new Map(), repoint: new Map(), setCity: new Map() };
  const n = { students: 0, university: { exact: 0, compact: 0, short: 0, kept: 0, repoint: 0, storedReview: 0, review: 0, nothingTyped: 0 }, city: { fill: 0, keptSet: 0, noCityKnown: 0 } };
  const review = new Map();
  await eachStudentPage("_id university universityName city", async (page) => {
    for (const u of page) {
      n.students += 1;
      let uniId = null;
      if (u.university) { // a stored id: kept, repointed (merged into an approved one) or reviewed; never relinked by name
        const sk = storedKind(u.university, dir);
        if (sk.kind === "approved") { n.university.kept += 1; uniId = String(sk.row._id); }
        else if (sk.kind === "mergedIntoApproved") {
          n.university.repoint += 1; uniId = String(sk.final._id);
          const key = `${u.university}>${uniId}`;
          if (!plan.repoint.has(key)) plan.repoint.set(key, []);
          plan.repoint.get(key).push(u._id);
        } else {
          n.university.storedReview += 1;
          const name = String(sk.row?.name || u.universityName || "").trim();
          const k = `${sk.kind}|${norm(name)}`;
          const row = review.get(k) || { name: name.slice(0, 80) || "(no name)", count: 0, personal: personalLooking(name), candidates: name ? candidatesFor(name, dir) : [], status: STORED_LABEL[sk.kind] || STORED_LABEL.other };
          row.count += 1; review.set(k, row);
        }
      } else {
        const m = matchOne(u, dir);
        if (m.id) {
          n.university[m.how] += 1; uniId = m.id;
          if (!plan.setUniversity.has(m.id)) plan.setUniversity.set(m.id, []);
          plan.setUniversity.get(m.id).push(u._id);
        } else if (m.typed) {
          n.university.review += 1;
          const k = norm(m.typed);
          const row = review.get(k) || { name: m.typed.slice(0, 80), count: 0, personal: personalLooking(m.typed), candidates: m.candidates || [], status: "typed, not linked" };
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
  const written = { university: 0, repointed: 0, city: 0, batches: 0 };
  if (apply) {
    for (const [key, ids] of plan.repoint) { // only rows that still hold the merged id
      const [from, to] = key.split(">");
      for (let i = 0; i < ids.length; i += batch) {
        const r = await User.updateMany({ _id: { $in: ids.slice(i, i + batch) }, role: "student", university: new mongoose.Types.ObjectId(from) }, { $set: { university: new mongoose.Types.ObjectId(to) } });
        written.repointed += r.modifiedCount || 0; written.batches += 1;
      }
    }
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
    plan: { universities: plan.setUniversity.size, students: [...plan.setUniversity.values()].reduce((s, a) => s + a.length, 0), repointStudents: [...plan.repoint.values()].reduce((s, a) => s + a.length, 0), cities: plan.setCity.size, cityStudents: [...plan.setCity.values()].reduce((s, a) => s + a.length, 0) },
    review: g.shown.map(({ name, count, candidates, status }) => ({ name, count, candidates, status })), reviewSingletons: g.singletons, reviewPersonalLooking: g.personal,
    written, at: now.toISOString(),
  };
}

module.exports = { audit, backfill, matchOne, norm, storedKind, _test: { personalLooking, words, bucketOf } };
