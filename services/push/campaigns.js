// services/push/campaigns.js — push targeting phase 2 (flag pushTargeting): what a campaign says and where it opens.
//   DEEP_LINKS                  the screens a campaign may open (the app's navigation/routes.js has each; a cross-repo
//                               app test checks it) and the one id each may carry
//   deepLink(raw)               → { route, params } checked against DEEP_LINKS (400 otherwise)
//   checkText(title, body)      title up to 65, body up to 178 characters (placeholders as typed), known placeholders only
//   render(text, student)       {first_name} {university} {city}; {first_name|friend} gives its own fallback; the
//                               default fallbacks: "there", "your campus", "your city"
//   preview(title, body, who)   rendered for a sample student plus how Android / iOS cut it when collapsed
//   karachi(date) / fromKarachi("2026-12-15T18:30")   scheduleAt is stored UTC, shown and picked in Karachi time (UTC+5)
//   results(campaign)           counts: targeted, sent, skipped by reason, failed, delivered, opened, 48 h actions, by
//                               university and by city (groups under 5 students in "other"); csv(results) the same
// Counts only ever leave this file: no student is listed.
const mongoose = require("mongoose");

const TITLE_MAX = 65;
const BODY_MAX = 178;
const PLACEHOLDERS = { first_name: "there", university: "your campus", city: "your city" };
const MIN_GROUP = 5;
const ACTION_WINDOW_MS = 48 * 60 * 60 * 1000;
const PKT_MS = 5 * 60 * 60 * 1000;

const bad = (m) => Object.assign(new TypeError(m), { status: 400 });
const isId = (v) => mongoose.isObjectIdOrHexString(v) && /^[a-f0-9]{24}$/i.test(String(v));

// route → { label, param (the one id an admin may give), params(id) (what the app reads). "OfferScreen" is one brand:
// the app reads params.brand and fetches it from its _id (routes/adminPush checks the id is a brand account).
const DEEP_LINKS = [
  { route: "Home", label: "home" },
  { route: "Explore", label: "explore" },
  { route: "Brands", label: "brands" },
  { route: "OfferScreen", label: "one brand", param: "brandId", params: (v) => ({ brand: { _id: v } }) },
  { route: "SurpriseBoxes", label: "surprise boxes" },
  { route: "Events", label: "events (or one event)", param: "eventId", optional: true, params: (v) => ({ openEventId: v, eventId: v }) },
  { route: "Rewards", label: "rewards (or one reward)", param: "rewardId", optional: true, params: (v) => ({ rewardId: v }) },
  { route: "Points", label: "crew and points" },
  { route: "Career", label: "jobs (or one job)", param: "jobId", optional: true, params: (v) => ({ openJobId: v, jobId: v }) },
  { route: "Exchange", label: "scholarships and exchange" },
  { route: "Social", label: "social" },
  { route: "NotificationSettings", label: "notification settings" },
];

function deepLink(raw) {
  const route = String(raw?.route || "Home");
  const d = DEEP_LINKS.find((x) => x.route === route);
  if (!d) throw bad(`deepLink.route must be one of: ${DEEP_LINKS.map((x) => x.route).join(", ")}.`);
  const given = raw?.params && typeof raw.params === "object" ? raw.params : {};
  const extra = Object.keys(given).filter((k) => k !== d.param);
  if (extra.length) throw bad(`deepLink.params: ${route} takes ${d.param ? d.param : "nothing"}.`);
  const v = d.param ? given[d.param] : undefined;
  if (d.param && (v == null || v === "")) {
    if (!d.optional) throw bad(`deepLink.params.${d.param} is needed for ${route}.`);
    return { route, params: {} };
  }
  if (d.param && !isId(v)) throw bad(`deepLink.params.${d.param} must be an id.`);
  return { route, params: d.param ? { [d.param]: String(v) } : {} };
}
/** what the push data carries (the app's params for the route) */
const appParams = (link) => {
  const d = DEEP_LINKS.find((x) => x.route === link?.route);
  const v = d?.param ? link?.params?.[d.param] : null;
  return d && v ? d.params(String(v)) : {};
};

const TOKEN = /\{([a-z_]+)(?:\|([^{}]{0,30}))?\}/g;
function checkText(title, body) {
  const t = String(title ?? "").trim();
  const b = String(body ?? "").trim();
  if (!t) throw bad("Give the push a title.");
  if (!b) throw bad("Give the push a message.");
  if (t.length > TITLE_MAX) throw bad(`The title is ${t.length} characters; at most ${TITLE_MAX}.`);
  if (b.length > BODY_MAX) throw bad(`The message is ${b.length} characters; at most ${BODY_MAX}.`);
  for (const s of [t, b]) {
    for (const m of s.matchAll(TOKEN)) if (!(m[1] in PLACEHOLDERS)) throw bad(`Unknown placeholder {${m[1]}}: use {first_name}, {university} or {city}.`);
    if (/[{}]/.test(s.replace(TOKEN, ""))) throw bad("A placeholder is written {first_name}, {university} or {city}, with a fallback as {first_name|friend}.");
  }
  return { title: t, body: b };
}

const firstName = (name) => String(name || "").trim().split(/\s+/)[0] || "";
/** student: { name, universityName, city } */
function render(text, student = {}) {
  const value = { first_name: firstName(student.name), university: String(student.universityName || "").trim(), city: String(student.city || "").trim() };
  return String(text || "").replace(TOKEN, (_, key, fallback) => (value[key] ? value[key] : (fallback != null && fallback.trim() ? fallback.trim() : PLACEHOLDERS[key])));
}
const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
// collapsed notification, about what a mid-size phone shows (one line of title; Android one line of body, iOS up to 4)
const SHOWN = { android: { title: 40, body: 48 }, ios: { title: 45, body: 110 } };
function preview(title, body, student) {
  const sample = student || { name: "Ayesha Khan", universityName: "LUMS", city: "Lahore" };
  const t = render(title, sample).slice(0, TITLE_MAX);
  const b = render(body, sample).slice(0, BODY_MAX);
  const noData = { title: render(title, {}).slice(0, TITLE_MAX), body: render(body, {}).slice(0, BODY_MAX) };
  return {
    title: t, body: b, withFallbacks: noData,
    android: { title: cut(t, SHOWN.android.title), body: cut(b, SHOWN.android.body) },
    ios: { title: cut(t, SHOWN.ios.title), body: cut(b, SHOWN.ios.body) },
    length: { title: String(title || "").length, body: String(body || "").length, titleMax: TITLE_MAX, bodyMax: BODY_MAX },
  };
}

// ── Karachi time (UTC+5, no daylight saving) ──
const pad = (n) => String(n).padStart(2, "0");
function karachi(date) {
  if (!date) return null;
  const d = new Date(+new Date(date) + PKT_MS);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}
/** "2026-12-15T18:30" or "2026-12-15 18:30" in Karachi → Date (UTC); an ISO time with a zone is taken as is */
function fromKarachi(raw) {
  const s = String(raw ?? "").trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})$/.exec(s);
  if (m) {
    const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) - PKT_MS);
    if (Number.isNaN(+d) || karachi(d) !== `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}`) throw bad("scheduleAt is not a real date and time.");
    return d;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(s)) {
    const d = new Date(s);
    if (!Number.isNaN(+d)) return d;
  }
  throw bad("scheduleAt must be a Karachi date and time like 2026-12-15T18:30.");
}
/** the next time the job may send after quiet hours: resumeHour (PUSH_CAMPAIGN_RESUME_HOUR, default 9) Karachi */
function resumeHour() {
  const n = Number(process.env.PUSH_CAMPAIGN_RESUME_HOUR);
  return Number.isInteger(n) && n >= 0 && n <= 23 ? n : 9;
}
function nextResume(now = new Date()) {
  const h = resumeHour();
  const k = new Date(+now + PKT_MS);
  const at = Date.UTC(k.getUTCFullYear(), k.getUTCMonth(), k.getUTCDate(), h, 0) - PKT_MS;
  if (k.getUTCHours() < h) return new Date(at); // tonight / this morning: today at the resume hour
  // still quiet after the resume hour (quiet hours end later than it): look again in 10 minutes; evening: tomorrow
  if (k.getUTCHours() < 12) return new Date(+now + 10 * 60 * 1000);
  return new Date(at + 24 * 60 * 60 * 1000);
}

// ── results ──
const model = (name, file) => mongoose.models[name] || require(`../../models/${file}`);
const fold = (map) => {
  const out = {}; const other = { students: 0, sent: 0, opened: 0 };
  for (const [k, v] of map) {
    if (v.students < MIN_GROUP) { other.students += v.students; other.sent += v.sent; other.opened += v.opened; } else out[k] = v;
  }
  const rows = Object.entries(out).map(([name, v]) => ({ name, ...v })).sort((a, b) => b.students - a.students || a.name.localeCompare(b.name));
  if (other.students) rows.push({ name: "other", ...other });
  return rows;
};

async function results(c, { now = new Date() } = {}) {
  const PushLog = model("PushLog", "PushLog");
  const logs = await PushLog.find({ campaign: c._id }).select("user status sentAt deliveredAt receiptStatus openedAt").lean();
  const sentLogs = logs.filter((l) => l.status === "sent");
  const users = [...new Set(sentLogs.map((l) => String(l.user)))];
  const firstSent = new Map();
  for (const l of sentLogs) { const k = String(l.user); const t = +new Date(l.sentAt || c.startedAt || now); if (!firstSent.has(k) || t < firstSent.get(k)) firstSent.set(k, t); }

  // 48 h actions: a student counts once per kind when it happened within 48 h after their push
  const actions = { appOpen: 0, dealClaim: 0, rewardClaim: 0, eventRegistration: 0, jobApplication: 0, any: 0 };
  if (users.length) {
    const oids = users.map((u) => new mongoose.Types.ObjectId(u));
    const from = new Date(Math.min(...firstSent.values()));
    const to = new Date(Math.max(...firstSent.values()) + ACTION_WINDOW_MS);
    const within = (u, at) => { const s = firstSent.get(String(u)); const t = +new Date(at); return s != null && t >= s && t <= s + ACTION_WINDOW_MS; };
    const { Registration } = require("../../models/Event");
    const kinds = [
      ["appOpen", () => model("EngagementEvent", "EngagementEvent").find({ user: { $in: oids }, name: "app_open", createdAt: { $gte: from, $lte: to } }).select("user createdAt").lean(), "user", "createdAt"],
      ["dealClaim", () => model("PromoCode", "PromoCode").find({ student: { $in: oids }, createdAt: { $gte: from, $lte: to } }).select("student createdAt").lean(), "student", "createdAt"],
      ["rewardClaim", () => model("RewardRedemption", "RewardRedemption").find({ user: { $in: oids }, createdAt: { $gte: from, $lte: to } }).select("user createdAt").lean(), "user", "createdAt"],
      ["eventRegistration", () => Registration.find({ userId: { $in: oids }, createdAt: { $gte: from, $lte: to } }).select("userId createdAt").lean(), "userId", "createdAt"],
      ["jobApplication", () => model("JobApplication", "JobApplication").find({ userId: { $in: oids }, appliedAt: { $gte: from, $lte: to } }).select("userId appliedAt").lean(), "userId", "appliedAt"],
    ];
    const anyone = new Set();
    for (const [key, q, who, at] of kinds) {
      const got = new Set();
      for (const r of await q()) if (within(r[who], r[at])) got.add(String(r[who]));
      actions[key] = got.size;
      got.forEach((u) => anyone.add(u));
    }
    actions.any = anyone.size;
  }

  // by university and by city: the students the job sent to (groups under 5 in "other")
  const byUni = new Map(); const byCity = new Map();
  if (users.length) {
    const User = model("User", "User");
    const rows = await User.find({ _id: { $in: users.map((u) => new mongoose.Types.ObjectId(u)) } }).select("universityName city").lean();
    const opened = new Set(sentLogs.filter((l) => l.openedAt).map((l) => String(l.user)));
    for (const u of rows) {
      const add = (map, key) => { const v = map.get(key) || { students: 0, sent: 0, opened: 0 }; v.students += 1; v.sent += 1; if (opened.has(String(u._id))) v.opened += 1; map.set(key, v); };
      add(byUni, String(u.universityName || "").trim() || "no university");
      const city = String(u.city || "").trim();
      add(byCity, city ? city[0].toUpperCase() + city.slice(1).toLowerCase() : "no city");
    }
  }

  const counts = c.counts || {};
  return {
    campaignId: String(c._id), name: c.name, status: c.status,
    startedAt: c.startedAt || null, finishedAt: c.finishedAt || null,
    targeted: counts.targeted || 0, sent: counts.sent || 0, failed: counts.failed || 0, inbox: counts.inbox || 0,
    skipped: { ...(counts.skipped || {}) },
    delivered: sentLogs.filter((l) => l.deliveredAt || l.receiptStatus === "ok").length,
    opened: sentLogs.filter((l) => l.openedAt).length,
    actions48h: actions,
    byUniversity: fold(byUni), byCity: fold(byCity),
  };
}

const csvCell = (v) => { const s = String(v ?? ""); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
function csv(r) {
  const lines = [["section", "name", "students", "sent", "opened"].join(",")];
  const row = (section, name, students, sent = "", opened = "") => lines.push([section, name, students, sent, opened].map(csvCell).join(","));
  row("total", "targeted", r.targeted); row("total", "sent", r.sent); row("total", "failed", r.failed);
  row("total", "delivered", r.delivered); row("total", "opened", r.opened); row("total", "inbox", r.inbox);
  for (const [k, v] of Object.entries(r.skipped || {})) row("skipped", k, v);
  for (const [k, v] of Object.entries(r.actions48h || {})) row("actions_48h", k, v);
  for (const g of r.byUniversity || []) row("university", g.name, g.students, g.sent, g.opened);
  for (const g of r.byCity || []) row("city", g.name, g.students, g.sent, g.opened);
  return lines.join("\n") + "\n";
}

module.exports = { TITLE_MAX, BODY_MAX, PLACEHOLDERS, DEEP_LINKS, MIN_GROUP, deepLink, appParams, checkText, render, preview, karachi, fromKarachi, resumeHour, nextResume, results, csv };
