// services/analytics/appGrowth.js: the admin "app growth" page (feat/app-growth): downloads, uninstalls, the funnel,
// accounts, active students and retention, feature usage and the uninstall signal, for a range and the previous period
// of the same length. Read only. Every figure carries its definition and source (Google Play | App Store | tdc).
// Range and who counts are the metrics page's (adminMetrics.rangeOf, accountRules): Karachi whole days; test accounts
// (METRICS_TEST_* variables) and deleted accounts are never counted; student figures are role student.
//   appGrowth(query, { now, env }) → { range, stores, downloads, uninstalls, funnel, accounts, active, features, uninstallSignal }
const mongoose = require("mongoose");
const User = require("../../models/User");
const Offer = require("../../models/Offer");
const StoreStat = require("../../models/StoreStat");
const AppInstall = require("../../models/AppInstall");
const EngagementEvent = require("../../models/EngagementEvent");
const PushTokenRemoval = require("../../models/PushTokenRemoval");
const PushLog = require("../../models/PushLog");
const DomainEvent = require("../../models/DomainEvent");
const LoyaltyLedger = require("../../models/LoyaltyLedger");
const SurplusOrder = require("../../models/SurplusOrder");
const JobApplication = require("../../models/JobApplication");
const Post = require("../../models/Post");
const Confession = require("../../models/Confession");
const { rangeOf, MIN_COHORT } = require("./adminMetrics");
const { testRule, realUserFilter, NOT_ACTIVE } = require("./accountRules");
const { dayKey, addDays } = require("../../utils/karachiTime");

const SRC = { play: "Google Play", ios: "App Store", stores: "Google Play + App Store", tdc: "tdc" };
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);
const change = (value, previous) => (previous == null ? null : { delta: value - previous, pct: previous ? Math.round(((value - previous) / previous) * 1000) / 10 : null });
const metric = (value, previous, definition, source, extra = {}) => ({ value, previous: previous ?? null, change: change(value, previous ?? null), definition, source, ...extra });
const keysOf = (r) => ({ from: dayKey(r.from), to: dayKey(r.to) });
const daysBetween = (from, to) => { const out = []; for (let d = from; d <= to; d = addDays(d, 1)) out.push(d); return out; };
const idStr = (v) => String(v?._id || v || "");
const isId = (v) => mongoose.Types.ObjectId.isValid(String(v || "")) && /^[0-9a-f]{24}$/i.test(String(v));

/** of these ids, the existing, non-test student accounts */
async function realStudents(ids, rule) {
  const uniq = [...new Set(ids.map(idStr).filter(isId))];
  if (!uniq.length) return new Set();
  const rows = await User.find({ _id: { $in: uniq }, role: "student", ...realUserFilter(rule) }).select("_id").lean();
  return new Set(rows.map((u) => String(u._id)));
}

// ---------- 1, 2: the stores ----------
async function storeFigures(k) {
  const rows = await StoreStat.find({ day: { $gte: k.from, $lte: k.to } }).lean();
  const sum = (platform, f) => rows.filter((r) => !platform || r.platform === platform).reduce((s, r) => s + (r[f] || 0), 0);
  return {
    rows,
    android: sum("android", "downloads"), ios: sum("ios", "downloads"), total: sum(null, "downloads"),
    iosFirstTime: sum("ios", "firstTime"), iosRedownloads: sum("ios", "redownloads"),
    androidUninstalls: sum("android", "uninstalls"), iosDeletions: sum("ios", "uninstalls"), uninstalls: sum(null, "uninstalls"),
    hasAndroid: rows.some((r) => r.platform === "android"), hasIos: rows.some((r) => r.platform === "ios"),
  };
}

// ---------- 3, 4: sign-ups and the funnel ----------
async function signupFigures(r, rule) {
  const students = await User.find({ role: "student", createdAt: { $gte: r.from, $lte: r.to }, ...realUserFilter(rule) })
    .select("_id createdAt status verifiedAt universityName city").lean();
  const ids = students.map((s) => s._id);
  // a first action, any time so far: claimed an offer, applied to a job, ordered a Surprise Box
  const acted = new Set();
  if (ids.length) {
    (await Offer.find({ claimedBy: { $in: ids } }).select("claimedBy").lean()).forEach((o) => (o.claimedBy || []).forEach((u) => acted.add(String(u))));
    (await JobApplication.find({ userId: { $in: ids } }).select("userId").lean()).forEach((a) => acted.add(String(a.userId)));
    (await SurplusOrder.find({ student: { $in: ids } }).select("student").lean()).forEach((o) => acted.add(String(o.student)));
  }
  const firstOpens = await AppInstall.find({ day: { $gte: dayKey(r.from), $lte: dayKey(r.to) } }).select("platform").lean();
  return {
    students,
    signups: students.length,
    verified: students.filter((s) => s.status === "Verified").length,
    firstAction: students.filter((s) => acted.has(String(s._id))).length,
    firstOpens: firstOpens.length,
    firstOpensAndroid: firstOpens.filter((x) => x.platform === "android").length,
    firstOpensIos: firstOpens.filter((x) => x.platform === "ios").length,
  };
}

// ---------- 6: feature usage ----------
// each: { key, label, students, times, timesKind: "times" | "days", definition, source, since? }
async function featureFigures(r, rule) {
  const within = { $gte: r.from, $lte: r.to };
  const k = keysOf(r);
  const out = [];
  const add = async (key, label, rows, definition, extra = {}) => {
    const live = await realStudents(rows.map((x) => x.who), rule);
    const kept = rows.filter((x) => live.has(idStr(x.who)));
    const times = extra.timesKind === "days" ? new Set(kept.map((x) => `${idStr(x.who)}|${x.day}`)).size : kept.reduce((s, x) => s + (x.n ?? 1), 0);
    out.push({ key, label, students: new Set(kept.map((x) => idStr(x.who))).size, times: Math.max(0, times), timesKind: extra.timesKind || "times", definition, source: SRC.tdc, ...(extra.since ? { since: extra.since } : {}) });
  };
  const events = async (names) => (await EngagementEvent.find({ name: { $in: names }, dayKey: { $gte: k.from, $lte: k.to } }).select("user dayKey").lean()).map((e) => ({ who: e.user, day: e.dayKey }));

  await add("offers_claimed", "offers claimed", (await DomainEvent.find({ type: "offer.claimed", at: within }).select("actor").lean()).map((e) => ({ who: e.actor })),
    "students who claimed an offer (added it to My Discounts) in the range, and how many offers. Claims are dated from the app growth release; earlier claims have no date.", { since: "app growth release" });
  const sales = await require("../brandSales").salesRows({ from: r.from, to: r.to, includeArchived: true, rule });
  await add("redemptions", "discounts redeemed", sales.map((x) => ({ who: x.studentId })),
    "brand-confirmed redemptions in the range (the same list as the metrics page and brand revenue).");
  const ledger = await LoyaltyLedger.find({ effectiveAt: within }).select("student type visitsDelta").lean();
  await add("loyalty_visits", "loyalty visits", ledger.filter((x) => (x.type === "CREDIT" && x.visitsDelta > 0) || (x.type === "REVERSAL" && x.visitsDelta < 0)).map((x) => ({ who: x.student, n: x.type === "CREDIT" ? 1 : -1 })),
    "loyalty visits credited in the range, minus reversals (the loyalty ledger, as on the metrics page).");
  await add("box_orders", "surprise box orders", (await SurplusOrder.find({ createdAt: within }).select("student").lean()).map((x) => ({ who: x.student })),
    "Surprise Box orders placed in the range (as on the metrics page).");
  await add("job_applications", "job applications", (await JobApplication.find({ appliedAt: within }).select("userId").lean()).map((x) => ({ who: x.userId })),
    "job applications sent in the range (as on the metrics page).");
  const resumeEvents = (await EngagementEvent.find({ dayKey: { $gte: k.from, $lte: k.to }, name: { $regex: "^(resume_|cv_completed$|template_)" } }).select("user dayKey").lean()).map((e) => ({ who: e.user, day: e.dayKey }));
  await add("resume_studio", "Resume Studio", resumeEvents, "students who used Resume Studio (created, edited, finished or downloaded a resume) and on how many days.", { timesKind: "days" });
  const posts = (await Post.find({ createdAt: within }).select("user").lean()).map((x) => ({ who: x.user }));
  const confessions = (await Confession.find({ createdAt: within }).select("user").lean()).map((x) => ({ who: x.user }));
  await add("confessions_posts", "confessions and posts", [...posts, ...confessions], "confessions and campus feed posts written in the range (as on the metrics page).");
  await add("ai_chat", "AI chat", await events(["ai_chat_used"]), "students who got an AI chat reply, and on how many days (the app reports it once a day, from the app growth app update).", { timesKind: "days", since: "app growth app update" });
  await add("travel", "travel", await events(["travel_prompt", "trip_booked"]), "students who used the travel assistant or booked a trip, and on how many days.", { timesKind: "days" });
  await add("skillshare", "skillshare", await events(["skill_posted", "skill_swapped"]), "students who posted or swapped a skill, and on how many days.", { timesKind: "days" });
  const { Registration } = require("../../models/Event");
  await add("events", "events", (await Registration.find({ createdAt: within }).select("userId").lean()).map((x) => ({ who: x.userId })), "event registrations made in the range.");
  return out;
}

// ---------- 5: active students and retention ----------
async function activeFigures(r, prev, rule, now) {
  const k = keysOf(r);
  const pk = keysOf(prev);
  const start = [pk.from, addDays(k.to, -29)].sort()[0];
  const ev = await EngagementEvent.find({ dayKey: { $gte: start, $lte: k.to } }).select("user dayKey").lean();
  const live = await realStudents(ev.map((e) => e.user), rule);
  const byDay = new Map();
  for (const e of ev) {
    if (!live.has(idStr(e.user))) continue;
    if (!byDay.has(e.dayKey)) byDay.set(e.dayKey, new Set());
    byDay.get(e.dayKey).add(idStr(e.user));
  }
  const distinct = (from, to) => { const s = new Set(); for (const d of daysBetween(from, to)) for (const u of byDay.get(d) || []) s.add(u); return s.size; };
  const series = daysBetween(k.from, k.to).map((d) => ({ day: d, students: (byDay.get(d) || new Set()).size }));
  const avg = (days) => (days.length ? Math.round((days.reduce((s, d) => s + (byDay.get(d)?.size || 0), 0) / days.length) * 10) / 10 : 0);
  return {
    dau: avg(daysBetween(k.from, k.to)), dauPrev: avg(daysBetween(pk.from, pk.to)),
    wau: distinct(addDays(k.to, -6), k.to), mau: distinct(addDays(k.to, -29), k.to),
    series,
  };
}

async function retention(students, r, now) {
  const today = dayKey(now);
  const ids = students.map((s) => s._id);
  if (!ids.length) return [];
  const end = [addDays(dayKey(r.to), 30), today].sort()[0];
  const ev = await EngagementEvent.find({ user: { $in: ids }, dayKey: { $gte: dayKey(r.from), $lte: end } }).select("user dayKey").lean();
  const days = new Map();
  for (const e of ev) { const u = idStr(e.user); if (!days.has(u)) days.set(u, new Set()); days.get(u).add(e.dayKey); }
  // the Monday (Karachi) of each sign-up week
  const monday = (d) => { const wd = new Date(`${d}T12:00:00Z`).getUTCDay(); return addDays(d, -((wd + 6) % 7)); };
  const weeks = new Map();
  for (const s of students) { const d = dayKey(s.createdAt); const w = monday(d); if (!weeks.has(w)) weeks.set(w, []); weeks.get(w).push({ id: idStr(s._id), day: d }); }
  return [...weeks.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([week, list]) => {
    const rate = (n) => {
      const due = list.filter((x) => addDays(x.day, n) <= today); // day N has happened (and ended or is today)
      if (!due.length) return { pct: null, cohort: 0, note: "not yet" };
      const back = due.filter((x) => days.get(x.id)?.has(addDays(x.day, n))).length;
      if (due.length < MIN_COHORT) return { pct: null, cohort: due.length, retained: back, note: `fewer than ${MIN_COHORT} students` };
      return { pct: pct(back, due.length), cohort: due.length, retained: back };
    };
    return { week, students: list.length, d1: rate(1), d7: rate(7), d30: rate(30) };
  });
}

// ---------- 4: accounts ----------
async function accountFigures(sign, r, rule) {
  const real = realUserFilter(rule);
  const total = await User.countDocuments({ role: "student", accountStatus: { $nin: NOT_ACTIVE }, ...real });
  const k = keysOf(r);
  const byDayMap = new Map(daysBetween(k.from, k.to).map((d) => [d, 0]));
  sign.students.forEach((s) => { const d = dayKey(s.createdAt); byDayMap.set(d, (byDayMap.get(d) || 0) + 1); });
  const tally = (f) => { const m = new Map(); sign.students.forEach((s) => { const v = String(f(s) || "").trim() || "not set"; m.set(v, (m.get(v) || 0) + 1); }); return [...m.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)); };
  return { total, byDay: [...byDayMap.entries()].map(([day, signups]) => ({ day, signups })), byUniversity: tally((s) => s.universityName), byCity: tally((s) => s.city) };
}

// ---------- 7: the uninstall signal ----------
async function uninstallSignal(r, rule) {
  const within = { $gte: r.from, $lte: r.to };
  // only "device gone" counts as an uninstall (pushReachV1 also records logouts and phones moved to another account)
  const notUninstall = { reason: { $nin: require("../pushTokenRemovals").NOT_UNINSTALL } };
  const rows = await PushTokenRemoval.find({ at: within, ...notUninstall }).select("user platform at").lean();
  const live = await realStudents(rows.map((x) => x.user), rule);
  const kept = rows.filter((x) => live.has(idStr(x.user)));
  const first = await PushTokenRemoval.findOne(notUninstall).sort({ at: 1 }).select("at").lean();
  // before tracking started: the engagement pushes whose receipt said DeviceNotRegistered (partial: only those pushes)
  const older = await PushLog.find({ sentAt: within, receiptError: { $regex: "^DeviceNotRegistered" } }).select("user").lean();
  const olderLive = await realStudents(older.map((x) => x.user), rule);
  const byDay = new Map();
  kept.forEach((x) => { const d = dayKey(x.at); byDay.set(d, (byDay.get(d) || 0) + 1); });
  return {
    students: new Set(kept.map((x) => idStr(x.user))).size,
    removals: kept.length,
    android: kept.filter((x) => x.platform === "android").length,
    ios: kept.filter((x) => x.platform === "ios").length,
    byDay: [...byDay.entries()].sort().map(([day, removals]) => ({ day, removals })),
    trackingSince: first?.at || null,
    pushLogStudents: new Set(older.filter((x) => olderLive.has(idStr(x.user))).map((x) => idStr(x.user))).size,
  };
}

async function appGrowth(query = {}, { now = new Date(), env = process.env } = {}) {
  const r = rangeOf(query, now);
  const rule = testRule();
  const k = keysOf(r);
  const pkeys = keysOf(r.previous);
  const stores = await require("../storeStats/importer").status(env);
  const [cur, prev] = [await storeFigures(k), await storeFigures(pkeys)];
  const [sign, signPrev] = [await signupFigures(r, rule), await signupFigures(r.previous, rule)];
  const act = await activeFigures(r, r.previous, rule, now);
  const featuresNow = await featureFigures(r, rule);
  const featuresPrev = await featureFigures(r.previous, rule);
  const acc = await accountFigures(sign, r, rule);
  const sig = await uninstallSignal(r, rule);
  const sigPrev = await uninstallSignal(r.previous, rule);

  // by day and by country
  const byDay = daysBetween(k.from, k.to).map((d) => ({ day: d, android: 0, ios: 0, uninstalls: 0 }));
  const dayIdx = new Map(byDay.map((x, i) => [x.day, i]));
  const countries = new Map();
  for (const row of cur.rows) {
    const i = dayIdx.get(row.day);
    if (i != null) { byDay[i][row.platform] += row.downloads || 0; byDay[i].uninstalls += row.uninstalls || 0; }
    const c = countries.get(row.country) || { country: row.country, android: 0, ios: 0, total: 0, uninstalls: 0 };
    c[row.platform] += row.downloads || 0; c.total += row.downloads || 0; c.uninstalls += row.uninstalls || 0;
    countries.set(row.country, c);
  }
  const net = cur.total - cur.uninstalls;
  const netPrev = prev.total - prev.uninstalls;
  const steps = (s, store) => [
    { key: "downloads", label: "downloads", value: store.total, source: SRC.stores, kind: "count", definition: "first-time downloads and redownloads (App Store) plus device installs (Google Play) in the range." },
    { key: "first_open", label: "app opened", value: s.firstOpens, source: SRC.tdc, kind: "count", definition: "installs that opened the app for the first time in the range (anonymous: a random id per install). Counted from the app growth app update." },
    { key: "account", label: "account created", value: s.signups, source: SRC.tdc, kind: "count", definition: "student accounts created in the range (test and deleted accounts left out)." },
    { key: "verified", label: "verified", value: s.verified, source: SRC.tdc, kind: "cohort", definition: "of the students who signed up in the range, those verified now." },
    { key: "first_action", label: "first action", value: s.firstAction, source: SRC.tdc, kind: "cohort", definition: "of the students who signed up in the range, those who have claimed an offer, applied to a job or ordered a Surprise Box (so far)." },
  ];
  const funnelNow = steps(sign, cur);
  const funnelPrev = steps(signPrev, prev);
  const funnel = funnelNow.map((s, i) => ({
    ...s,
    previous: funnelPrev[i].value,
    change: change(s.value, funnelPrev[i].value),
    conversion: i === 0 ? null : pct(s.value, funnelNow[i - 1].value),
    conversionKind: i === 0 ? null : i <= 2 ? "ratio" : "people",
  }));

  return {
    range: { preset: r.preset, from: k.from, to: k.to, days: r.days, previous: pkeys, timeZone: "Asia/Karachi" },
    stores,
    downloads: {
      total: metric(cur.total, prev.total, "Google Play device installs plus App Store first-time downloads and redownloads in the range.", SRC.stores),
      android: metric(cur.android, prev.android, "Google Play: Daily Device Installs (devices the app was installed on), summed over the range.", SRC.play),
      ios: metric(cur.ios, prev.ios, "App Store: first-time downloads plus redownloads (App Store Downloads report), summed over the range.", SRC.ios, { firstTime: cur.iosFirstTime, redownloads: cur.iosRedownloads }),
      byDay: byDay.map(({ day, android, ios }) => ({ day, android, ios, total: android + ios })),
      byCountry: [...countries.values()].sort((a, b) => b.total - a.total || a.country.localeCompare(b.country)),
      connected: { android: stores.play.connected, ios: stores.appstore.connected },
    },
    uninstalls: {
      total: metric(cur.uninstalls, prev.uninstalls, "Google Play device uninstalls plus App Store deletions in the range.", SRC.stores),
      android: metric(cur.androidUninstalls, prev.androidUninstalls, "Google Play: Daily Device Uninstalls, summed over the range.", SRC.play),
      ios: metric(cur.iosDeletions, prev.iosDeletions, "App Store: deletions (Installations and Deletions report). Apple counts only users who share analytics with developers, and only when 5 or more, so this is lower than the real number.", SRC.ios),
      net: metric(net, netPrev, "downloads minus uninstalls / deletions in the range.", SRC.stores),
      rate: metric(pct(cur.uninstalls, cur.total) ?? 0, pct(prev.uninstalls, prev.total), "uninstalls / deletions as a % of downloads in the same range (not the same people: store totals).", SRC.stores, { unit: "%" }),
      byDay: byDay.map(({ day, uninstalls }) => ({ day, uninstalls })),
    },
    funnel,
    accounts: {
      totalStudents: { value: acc.total, previous: null, change: null, snapshot: true, source: SRC.tdc, definition: "student accounts now (test, deleted, suspended, banned and deactivated accounts left out)." },
      signups: metric(sign.signups, signPrev.signups, "student accounts created in the range.", SRC.tdc),
      byDay: acc.byDay,
      byUniversity: acc.byUniversity,
      byCity: acc.byCity,
    },
    active: {
      dau: metric(act.dau, act.dauPrev, "average daily active students over the range: students who did something tracked in the app that day (from the app growth app update, opening the app counts too).", SRC.tdc),
      wau: { value: act.wau, previous: null, change: null, snapshot: true, source: SRC.tdc, definition: "students active on any day in the 7 days ending on the range's last day." },
      mau: { value: act.mau, previous: null, change: null, snapshot: true, source: SRC.tdc, definition: "students active on any day in the 30 days ending on the range's last day." },
      byDay: act.series,
      retention: await retention(sign.students, r, now),
      retentionDefinition: `students who signed up in a week (Monday to Sunday, Karachi) and were active exactly 1, 7 or 30 days after their sign-up day. Shown only for 5 or more students whose day N has come.`,
    },
    features: featuresNow.map((f) => {
      const p = featuresPrev.find((x) => x.key === f.key);
      return { ...f, previousStudents: p?.students ?? null, change: change(f.students, p?.students ?? null) };
    }),
    uninstallSignal: {
      ...sig,
      previous: sigPrev.students,
      change: change(sig.students, sigPrev.students),
      estimate: true,
      source: SRC.tdc,
      definition: "an estimate from our side: students whose phone stopped accepting our pushes (Expo said DeviceNotRegistered) in the range. An uninstall, a reinstall or notifications switched off at the system level can all cause it. Counted from the app growth release; before that only engagement pushes were checked (pushLogStudents).",
    },
  };
}

module.exports = { appGrowth, retention, featureFigures };
