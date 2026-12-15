// Push targeting (FLAG_PUSH_TARGETING) phase 1: with the flag off, every existing push path sends exactly what it sent
// before the feature. The golden file (golden.json) was recorded on clean main (before any push-targeting code), and
// this suite replays the same scenarios and compares the Expo messages and the database writes byte for byte.
//   paths: the bell auto-push (Notification.create), sendToUser, the engagement gateway (caps, daily cap, quiet hours,
//   priority), the admin test push (route), socialPush, chat push, the surplus and career outboxes, dead-token cleanup,
//   receipts, push open tracking, the push budget
//   push reach (pushReachV1, added later): registration and permission paths: save-token (plain, and a phone that
//   moves to another account), remove-token at logout, the app's permission report, the token-problem route (none
//   before: 404), the uninstall count on the app growth page, the audit's token history
//   push campaigns (pushTargeting phase 2, added later): notification-prefs GET / PUT (the new category keys are
//   ignored with the flag off: same answer, same writes), every /api/admin/push/campaigns route (404 before)
//   place pushes (push targeting phase 3, added later; recorded on clean main before any place code): the daily drop
//   (the 19:00 cron and the admin "publish now", for an offer, an event, a job and a poll drop), a social post and a
//   skillshare listing (enqueue → flush), a job alert (careerMatching pilot), the admin custom broadcast (all, students).
//   Students in several cities: their own city, only their university's city, no city, a short spelling ("Isb").
//   modes: "launch" = the production defaults (launchV2 on for students);
//          "legacy" = launchV2 off for students (the gateway's own caps and quiet hours);
//          "pilots" = the push pilots switched on by name (push budget, notification modes, open tracking, chat push)
// Fake Expo, fake Mongo, a frozen clock; no network. Fake people only (nothing personal in the golden file).
//   node tests/push-flag-off/run.js            compare with golden.json
//   node tests/push-flag-off/run.js --record   (re)write golden.json (only on clean main, or when a change is intended)
const path = require("path");
const fs = require("fs");
const { spawnSync } = require("child_process");

const SERVER = path.resolve(path.join(__dirname, "..", ".."));
const GOLDEN = path.join(__dirname, "golden.json");
const MODES = ["launch", "legacy", "pilots"];
const mode = (process.argv.find((a) => a.startsWith("--mode=")) || "").slice(7);

if (!mode) {
  // parent: one child per mode (a clean module cache and flag state each), then compare or record
  const out = {};
  for (const m of MODES) {
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (/^(FLAG|JOB)_|^MONGO|^SOCIAL_PUSH|^EXPO_ACCESS|^DISABLE_NOTIFICATION_PUSH$|^PUSH_BUDGET|^CHAT_PUSH/.test(k)) delete env[k];
    if (m === "pilots") Object.assign(env, { FLAG_PUSH_BUDGET_V1: "on", FLAG_NOTIF_SETTINGS_V2: "on", FLAG_PUSH_OPEN_TRACKING: "on", FLAG_CHAT_PUSH_V1: "on" });
    const r = spawnSync(process.execPath, [__filename, `--mode=${m}`], { env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 120000 });
    if (r.status !== 0) { console.log(`FAIL  mode ${m} crashed (exit ${r.status})\n${(r.stderr || "").slice(-2000)}`); console.log("0/1 passed"); process.exit(1); }
    const line = (r.stdout || "").split("\n").find((l) => l.startsWith("SNAPSHOT "));
    if (!line) { console.log(`FAIL  mode ${m}: no snapshot\n${(r.stdout || "").slice(-2000)}`); console.log("0/1 passed"); process.exit(1); }
    out[m] = JSON.parse(line.slice(9));
  }
  if (process.argv.includes("--record")) {
    fs.writeFileSync(GOLDEN, `${JSON.stringify(out, null, 1)}\n`);
    console.log(`recorded ${GOLDEN}: ${Object.keys(out.launch).length} scenarios × ${MODES.length} modes`);
    process.exit(0);
  }
  const golden = JSON.parse(fs.readFileSync(GOLDEN, "utf8"));
  let pass = 0; let total = 0;
  const check = (name, ok, detail = "") => { total += 1; if (ok) pass += 1; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${!ok && detail ? `\n      ${detail}` : ""}`); };
    for (const m of MODES) {
    const names = Object.keys(golden[m] || {});
    check(`${m}: the same scenarios as the golden file`, JSON.stringify(Object.keys(out[m])) === JSON.stringify(names), `${Object.keys(out[m]).join(",")} vs ${names.join(",")}`);
    for (const s of names) {
      const a = JSON.stringify(out[m][s]); const b = JSON.stringify(golden[m][s]);
      let at = 0; while (at < a.length && a[at] === b[at]) at += 1;
      check(`${m} / ${s}: Expo messages and database writes byte for byte as before`, a === b, a === b ? "" : `first difference at ${at}: now …${a.slice(Math.max(0, at - 80), at + 120)}… was …${b.slice(Math.max(0, at - 80), at + 120)}…`);
    }
  }
  const leaks = JSON.stringify(out).match(/@(?!test\.local)[a-z0-9-]+\.[a-z]{2,}|\+92\d{6,}|03\d{2}[ -]?\d{7}/gi) || [];
  check("no real e-mail or phone in what is compared", leaks.length === 0, leaks.slice(0, 3).join(", "));
  console.log(`${pass}/${total} passed`);
  process.exit(pass === total ? 0 : 1);
}

// ---------------------------------------------------------------------------------------------------------------
// child: one mode
const http = require("http");
const Module = require("module");
const reqS = Module.createRequire(path.join(SERVER, "server.js"));

// a frozen clock: Thursday 10 Dec 2026, 13:00 Karachi (08:00 UTC); a scenario moves it on purpose
const RealDate = Date;
let NOW = RealDate.parse("2026-12-10T08:00:00.000Z");
// named "Date": mongoose maps schema types by name
const FrozenDate = class Date extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(NOW); }
  static now() { return NOW; }
};
global.Date = FrozenDate;
// a seeded Math.random: the copy picks one of several wordings at random
let seed = 20261210;
Math.random = () => { seed = (seed + 0x6D2B79F5) | 0; let r = Math.imul(seed ^ (seed >>> 15), 1 | seed); r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r; return ((r ^ (r >>> 14)) >>> 0) / 4294967296; };
const at = (iso) => { NOW = RealDate.parse(iso); };

process.env.JWT_SECRET = "test-only";
process.env.SURPLUS_CODE_SECRET = "test-only-surplus-secret-0123456789abcdef";
if (mode === "legacy") reqS("./config/featureFlags").applyDefault("launchV2", "student", false);
// every push switch off (owner, 15 Dec 2026: on at deploy, each can be switched off on the Features page): off = the
// Railway rules decide, exactly as before the switches existed, so the golden file stays as recorded
{ const F = reqS("./config/featureFlags"); for (const [role, list] of Object.entries(F.PUSH_DEFAULTS)) for (const flag of list) F.applyDefault(flag, role, false); }

const expo = { requests: [], dead: new Set() };
class Expo {
  constructor() {}
  static isExpoPushToken(t) { return typeof t === "string" && t.startsWith("ExponentPushToken["); }
  chunkPushNotifications(ms) { const out = []; for (let i = 0; i < ms.length; i += 100) out.push(ms.slice(i, i + 100)); return out; }
  async sendPushNotificationsAsync(ms) {
    expo.requests.push(ms.map((m) => JSON.parse(JSON.stringify(m))));
    return ms.map((m, i) => (expo.dead.has(m.to) ? { status: "error", message: "dead", details: { error: "DeviceNotRegistered" } } : { status: "ok", id: `t${expo.requests.length}-${i}` }));
  }
  chunkPushNotificationReceiptIds(ids) { return [ids]; }
  async getPushNotificationReceiptsAsync(ids) { return Object.fromEntries(ids.map((id) => [id, { status: "ok" }])); }
}
const crons = [];
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "dotenv") return { config: () => ({ parsed: {} }) };
  if (request === "expo-server-sdk") return { Expo };
  // the engagement scheduler's jobs are collected and called by hand (place_drop_cron_offer)
  if (request === "node-cron") return { schedule: (expr, fn) => { crons.push({ expr, fn }); return { stop() {} }; } };
  const resolved = (() => { try { return Module._resolveFilename(request, parent, isMain); } catch { return ""; } })();
  if (resolved.endsWith(path.join("utils", "mailer.js"))) return { sendMail: async () => ({ sent: true }), logMailerStatus: () => {}, mailProvider: "test" };
  return origLoad.apply(this, arguments);
};
const axios = reqS("axios");
for (const m of ["get", "post", "put", "patch", "delete"]) axios[m] = async (url) => { throw new Error(`network blocked in test: ${url}`); };

const mongoose = reqS("mongoose");
const fake = require(path.join(SERVER, "tests", "hide-user-secrets", "fake-mongo"));
fake.install(mongoose, mongoose.Types.ObjectId);
const express = reqS("express");
const jwt = reqS("jsonwebtoken");
const real = { log: console.log };
console.log = () => {}; console.warn = () => {}; console.error = () => {};

const User = reqS("./models/User");
const Notification = reqS("./models/Notification");
const EngagementProfile = reqS("./models/EngagementProfile");
const { Conversation } = reqS("./models/Chat");
const { sendToUser } = reqS("./utils/pushNotification");
const socialPush = reqS("./services/socialPush");
const gateway = reqS("./services/engagement/pushGateway");
const chatPush = reqS("./services/chatPush");
const surplusNotes = reqS("./services/surplus/notifications");
const careerNotes = reqS("./services/career/careerNotificationService");

const app = express();
app.use(express.json());
app.use("/api/notification", reqS("./routes/notification.routes"));
app.use("/api/admin/engagement", reqS("./routes/adminEngagement.routes"));
app.use("/api/engagement", reqS("./routes/engagement.routes"));
app.use("/api/admin/push", reqS("./routes/adminPush.routes"));

// fixed ids (fake people)
const id = (n) => new mongoose.Types.ObjectId(`64${String(n).padStart(22, "0")}`);
const [A, B, C, D, ADMIN, BRAND, EMP, E] = [1, 2, 3, 4, 5, 6, 7, 8].map(id);
const UNI = id(50);
const tok = (k) => `ExponentPushToken[${k}]`;
const D14 = "d14cdf3a-2494-4d4f-bee0-90f862bf3389";
const person = (_id, k, role = "student", extra = {}) => ({ _id, name: `${k} Test`, email: `${k}@test.local`, role, status: "Verified", accountStatus: "active",
  university: UNI, universityName: "Sample University", city: "Karachi", pushTokens: [{ token: tok(k), channels: "snd_v2", platform: "android", projectId: D14 }], createdAt: new Date(), ...extra });
fake.seed(User.collection.collectionName, [person(A, "a"), person(B, "b"), person(C, "c"), person(D, "d"), person(ADMIN, "admin", "admin"), person(BRAND, "brand", "brand", { brandName: "Sample Cafe" }), person(EMP, "emp", "employee"), person(E, "e")]);
fake.seed(EngagementProfile.collection.collectionName, [A, B, C, D, ADMIN, E].map((u, i) => ({ _id: id(100 + i), user: u, notifPrefs: {}, push: {} })));
fake.seed(Conversation.collection.collectionName, [{ _id: id(60), participants: [A, B], createdAt: new Date() }]);
const T = { A: jwt.sign({ id: String(A), role: "student" }, "test-only"), B: jwt.sign({ id: String(B), role: "student" }, "test-only"), ADMIN: jwt.sign({ id: String(ADMIN), role: "admin" }, "test-only") };

const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms));
let server; let base;
const call = async (method, url, body, token) => {
  const r = await fetch(`${base}${url}`, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let json = null; try { json = await r.json(); } catch { /* none */ }
  return { status: r.status, json };
};

// what changed since the last mark: the new Expo requests and every collection's new / changed rows
const COLLS = () => [...fake.STORE.keys()].sort();
let mark = { req: 0, store: new Map() };
const snapStore = () => new Map(COLLS().map((c) => [c, (fake.STORE.get(c) || []).map((d) => JSON.stringify(d))]));
const resetMark = () => { mark = { req: expo.requests.length, store: snapStore() }; };
function delta() {
  const reqs = expo.requests.slice(mark.req);
  const now = snapStore();
  const writes = {};
  for (const [c, rows] of now) {
    if (c === "users" || /sessions|domainevents/i.test(c)) {
      // users: only the push tokens matter here (dead-token cleanup)
      if (c === "users") {
        const before = new Set(mark.store.get(c) || []);
        const changed = rows.filter((r) => !before.has(r)).map((r) => { const u = JSON.parse(r); return { _id: u._id, pushTokens: (u.pushTokens || []).map((t) => t.token) }; });
        if (changed.length) writes[c] = changed;
      }
      continue;
    }
    const before = new Set(mark.store.get(c) || []);
    const changed = rows.filter((r) => !before.has(r)).map((r) => JSON.parse(r));
    if (changed.length) writes[c] = changed;
  }
  resetMark();
  return normalize({ expo: reqs, writes });
}
// ObjectIds created during a run (not the fixed ones) become stable labels in the order first seen
function normalize(x) {
  const labels = new Map();
  const s = JSON.stringify(x).replace(/\b[0-9a-f]{24}\b/g, (h) => {
    if (h.startsWith("64000000000000")) return h; // the fixed fake ids
    if (!labels.has(h)) labels.set(h, `oid${labels.size + 1}`);
    return labels.get(h);
  });
  return JSON.parse(s);
}

(async () => {
  server = http.createServer(app).listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
  const out = {};
  const run = async (name, fn) => { resetMark(); try { await fn(); } catch (e) { out[name] = { crashed: `${e.name}: ${e.message}` }; return; } await settle(); out[name] = delta(); };

  await run("bell_auto_push", async () => {
    await Notification.create({ recipient: A, type: "Promotion", title: "New reward", description: "A voucher is waiting in My rewards.", metadata: { route: "Rewards" } });
    await settle(120);
  });
  await run("bell_skip_push", async () => {
    await Notification.create({ recipient: A, type: "Offer", title: "In-app only", description: "x", metadata: { skipPush: true } });
    await settle(120);
  });
  await run("send_to_user", async () => {
    out.send_to_user_result = await sendToUser(B, "Hello", "A personal push", { type: "System", route: "Home", params: {} });
  });
  await run("gateway_marketing_day", async () => {
    out.gw1 = await gateway.send(String(C), { type: "daily_drop", title: "Daily drop", body: "Today's drop is live", data: { route: "Home" } });
    out.gw2 = await gateway.send(String(C), { type: "daily_drop", title: "Daily drop", body: "Again", data: { route: "Home" } });
    out.gw3 = await gateway.sendFromCopy(String(C), "new_offer", "deals", { brand: "Sample Cafe" }, { route: "Home" });
  });
  await run("gateway_quiet_hours", async () => {
    at("2026-12-10T20:30:00.000Z"); // 01:30 Karachi
    out.gwq = await gateway.send(String(D), { type: "daily_drop", title: "Night", body: "Quiet hours", data: {} });
    out.gwq_admin = await gateway.sendPushToUser(String(D), { title: "Admin test", body: "At night", data: { route: "Home" } });
    at("2026-12-10T08:00:00.000Z");
  });
  await run("admin_test_push_route", async () => {
    const r = await call("POST", "/api/admin/engagement/test-push", { audience: "single", userId: String(B), copyKey: "app_update" }, T.ADMIN);
    out.admin_test_push_status = r.status; out.admin_test_push_sent = r.json && r.json.sent;
    const all = await call("POST", "/api/admin/engagement/test-push", { audience: "student", copyKey: "transactional", title: "To students", body: "hi" }, T.ADMIN);
    out.admin_test_push_students = all.json && { sent: all.json.sent, skipped: all.json.skipped, failed: all.json.failed };
  });
  await run("social_push", async () => {
    const students = await socialPush.findRecipients("post", { excludeUserIds: [A] });
    out.social_recipients = students.length;
    out.social_result = await socialPush.sendToStudents("post", [{ _id: id(70), author: A, text: "A new post", createdAt: new Date() }], students);
  });
  await run("chat_push", async () => {
    chatPush._resetThrottle();
    out.chat = await chatPush.pushChatMessage(null, id(60), A, "hey, are you coming?");
  });
  await run("surplus_outbox", async () => {
    const order = { _id: id(80), ref: "SB-0001", student: A, brand: BRAND, qty: 1, disclosures: { title: "Bakery box" },
      priceSnapshot: { currency: "PKR", total: 400 }, pickupStart: new Date("2026-12-10T12:00:00Z"), pickupEnd: new Date("2026-12-10T13:00:00Z") };
    out.surplus_queued = await surplusNotes.onOrderEvent(order, "ORDER_PLACED");
    await settle(120);
  });
  await run("career_outbox", async () => {
    const ev = { _id: id(90), type: "SHORTLISTED", application: id(91), job: id(92), candidate: A, employer: EMP, metadata: {} };
    out.career_queued = await careerNotes.enqueue(ev, { job: { title: "Marketing intern", companyName: "Sample Co" } });
    out.career_drained = await careerNotes.drain({});
    await settle(120);
  });
  await run("dead_token_cleanup", async () => {
    expo.dead.add(tok("d"));
    out.dead = await sendToUser(D, "Dead", "The app was removed", { type: "System" });
    await settle(120);
    expo.dead.clear();
  });
  await run("receipts_job", async () => {
    out.receipts = await gateway.checkReceipts();
  });
  await run("open_tracking", async () => {
    const PushLog = reqS("./models/PushLog");
    const rows = (fake.STORE.get(PushLog.collection.collectionName) || []).filter((r) => r.tracked);
    const first = rows[0];
    out.open_status = first ? (await call("POST", `/api/notification/push-opened/${first._id}`, {}, first.user && String(first.user) === String(A) ? T.A : T.ADMIN)).status : "no tracked row";
  });
  await run("budget_broadcast_cap", async () => {
    const r = [];
    for (let i = 0; i < 4; i += 1) r.push(await gateway.send(String(E), { type: "new_event", title: `Event ${i}`, body: "Campus event", data: {} }));
    out.budget = r.map((x) => (x && (x.sent ? "sent" : x.reason)) || "none");
  });

  // ── registration and permission paths (push reach) ──
  await run("save_token_plain", async () => {
    const r = await call("PUT", "/api/notification/save-token", { token: tok("a2"), platform: "android", channels: "snd_v2", projectId: D14 }, T.A);
    out.save_plain_status = r.status;
  });
  await run("save_token_other_account", async () => {
    // the phone that was A's ("a2") signs in as B: A loses it
    const r = await call("PUT", "/api/notification/save-token", { token: tok("a2"), platform: "android", channels: "snd_v2", projectId: D14 }, T.B);
    out.save_other_status = r.status;
  });
  await run("remove_token_logout", async () => {
    const r = await call("DELETE", "/api/notification/remove-token", { token: tok("b") }, T.B);
    out.logout_status = r.status; out.logout_removed = r.json && r.json.removed;
  });
  await run("push_permission_report", async () => {
    const r1 = await call("POST", "/api/engagement/push-permission", { status: "granted" }, T.A);
    const r2 = await call("POST", "/api/engagement/push-permission", { status: "denied" }, T.A);
    const r3 = await call("POST", "/api/engagement/push-permission", { status: "maybe" }, T.A);
    out.permission_status = [r1.status, r2.status, r3.status];
  });
  await run("token_problem_route", async () => {
    const r = await call("POST", "/api/notification/token-problem", { kind: "fetch_failed", errorType: "E_REGISTRATION_FAILED", platform: "android" }, T.A);
    out.token_problem_status = r.status;
  });
  await run("uninstall_count", async () => {
    const g = await reqS("./services/analytics/appGrowth").appGrowth({ from: "2026-12-01", to: "2026-12-12" }, { now: new Date(), env: {} });
    const u = (g && g.uninstallSignal) || {};
    out.uninstall = { students: u.students, removals: u.removals, android: u.android, ios: u.ios };
  });
  await run("audit_token_history", async () => {
    const a = await reqS("./services/push/audienceData").audit({ now: new Date() });
    out.audit_history = { noToken: a.noToken.total, tokenHistory: a.noToken.tokenHistory, reach: a.reach };
  });

  // ── push campaigns (phase 2) ──
  await run("notif_prefs_get_put", async () => {
    const g1 = await call("GET", "/api/engagement/notification-prefs", null, T.A);
    const p = await call("PUT", "/api/engagement/notification-prefs", { deals: false, dealsNearMe: false, myCampus: false, events: false, rewards: false, tdcNews: false }, T.A);
    const g2 = await call("GET", "/api/engagement/notification-prefs", null, T.A);
    out.prefs = { get1: [g1.status, g1.json], put: [p.status, p.json], get2: [g2.status, g2.json] };
  });
  await run("campaign_routes", async () => {
    const r = [];
    for (const [m, u, b] of [["GET", "/api/admin/push/campaigns"], ["POST", "/api/admin/push/campaigns", { name: "x" }], ["GET", "/api/admin/push/campaigns/deep-links"],
      ["GET", `/api/admin/push/campaigns/${id(99)}`], ["POST", `/api/admin/push/campaigns/${id(99)}/send`, {}], ["GET", `/api/admin/push/campaigns/${id(99)}/results`]]) {
      r.push(`${m} ${u.replace(/64\d+/, ":id")} ${(await call(m, u, b, T.ADMIN)).status}`);
    }
    out.camp_routes = r;
  });

  // ── place pushes (phase 3): recorded on clean main; each on its own day, so the daily caps never hide a student ──
  const University = reqS("./models/University");
  const Offer = reqS("./models/Offer");
  const { Event } = reqS("./models/Event");
  const Job = reqS("./models/Job");
  const DailyDrop = reqS("./models/DailyDrop");
  const Resume = reqS("./models/Resume");
  const Post = reqS("./models/Post");
  const Listing = reqS("./models/Listing");
  const col = (M) => M.collection.collectionName;
  const [UNI_LHR, UNI_NONE] = [51, 52].map(id);
  fake.seed(col(University), [{ _id: UNI_LHR, name: "Lahore Sample University", city: "Lahore" }, { _id: UNI_NONE, name: "Cityless Sample University", city: "" }]);
  const P = {}; // place students: own city, university city only, none, short spellings, another city
  for (const [n, k, city, uni] of [[20, "lhr", "Lahore", UNI_LHR], [21, "unicity", "", UNI_LHR], [22, "nocity", "", UNI_NONE], [23, "isb", "Isb", UNI_NONE],
    [24, "islamabad", "Islamabad", UNI_NONE], [25, "pindi", "rawalpindi ", UNI_NONE], [26, "khi", "karachi", UNI], [27, "author", "Lahore", UNI_LHR]]) {
    P[k] = id(n);
    fake.seed(col(User), [person(id(n), k, "student", { city, university: uni, universityName: "" })]);
    fake.seed(col(EngagementProfile), [{ _id: id(n + 100), user: id(n), notifPrefs: {}, push: {} }]);
  }
  const [OFFER, EVENT, JOB_ONSITE, JOB_REMOTE] = [30, 31, 32, 33].map(id);
  fake.seed(col(User), [person(id(34), "brand2", "brand", { brandName: "Lahore Cafe", city: "Lahore", brandApprovalStatus: "approved", isInStore: true })]);
  fake.seed(col(Offer), [{ _id: OFFER, brand: id(34), title: "20% off", discountPercentage: 20, status: "active", category: "Food", createdAt: new Date() }]);
  fake.seed(col(Event), [{ _id: EVENT, title: "Campus fest", city: "Lahore", university: "Lahore Sample University", location: "Main hall", status: "approved", createdAt: new Date() }]);
  const job = (_id, extra) => ({ _id, title: "React intern", companyName: "Sample Co", location: "Lahore", locationType: "On-site", type: "Internship", skills: ["JavaScript", "React", "Node.js"],
    requirements: [], minExperience: 0, active: true, isExternal: false, postedBy: ADMIN, createdAt: new Date(), ...extra });
  fake.seed(col(Job), [job(JOB_ONSITE, {}), job(JOB_REMOTE, { title: "Remote React intern", location: "Remote", locationType: "Remote" })]);
  const cv = (user) => ({ _id: id(user.toString().slice(-2) * 1 + 200), user, isPrimary: true, updatedAt: new Date(), personalInfo: { location: "" }, professionalSummary: { summary: "" }, workExperience: [], education: [],
    projects: [{ name: "Project", description: "Built with JavaScript, React, Node.js.", technologies: ["JavaScript", "React", "Node.js"] }],
    skills: ["JavaScript", "React", "Node.js"].map((n) => ({ name: n, category: "" })), certifications: [], languages: [] });
  fake.seed(col(Resume), [cv(P.lhr), cv(P.unicity), cv(P.nocity), cv(P.isb), cv(P.khi)]);
  const scheduler = reqS("./services/engagement/schedular");
  scheduler.start();
  const cronAt = (expr) => crons.find((c) => c.expr === expr).fn;
  const drop = (dayKey, type, contentRef) => fake.seed(col(DailyDrop), [{ _id: id(Number(dayKey.slice(-2)) + 300), dayKey, type, title: `${type} drop`, body: "", status: "scheduled", contentRef, action: { kind: "react", options: [] }, createdAt: new Date() }]);

  // a fresh week for everyone before each place scenario (outside what is recorded): who is reached, not the caps
  const fresh = () => {
    for (const p of fake.STORE.get(col(EngagementProfile)) || []) p.push = {};
    for (const c of ["pushlogs", "pushbudgets", "socialpushdailies"]) fake.STORE.set(c, []);
  };
  const placeRun = async (name, fn) => { fresh(); await run(name, fn); };

  await placeRun("place_drop_cron_offer", async () => {
    at("2026-12-11T14:00:00.000Z"); // 19:00 Karachi
    drop("2026-12-11", "brand", { kind: "offer", id: OFFER, label: "" });
    await cronAt("0 19 * * *")();
  });
  await placeRun("place_drop_publish_now_event", async () => {
    at("2026-12-12T08:00:00.000Z");
    drop("2026-12-12", "event", { kind: "event", id: EVENT, label: "" });
    const r = await call("POST", "/api/admin/engagement/drops/2026-12-12/publish-now", {}, T.ADMIN);
    out.place_drop_event_status = r.status;
  });
  await placeRun("place_drop_publish_now_job", async () => {
    at("2026-12-13T08:00:00.000Z");
    drop("2026-12-13", "internship", { kind: "job", id: JOB_ONSITE, label: "" });
    out.place_drop_job_status = (await call("POST", "/api/admin/engagement/drops/2026-12-13/publish-now", {}, T.ADMIN)).status;
  });
  await placeRun("place_drop_publish_now_poll", async () => {
    at("2026-12-14T08:00:00.000Z");
    drop("2026-12-14", "poll", { kind: null, id: null, label: "" });
    out.place_drop_poll_status = (await call("POST", "/api/admin/engagement/drops/2026-12-14/publish-now", {}, T.ADMIN)).status;
  });
  await placeRun("place_social_post", async () => {
    at("2026-12-15T08:00:00.000Z");
    process.env.SOCIAL_PUSH_POSTS = "true";
    socialPush._test.setClock(() => new Date());
    fake.seed(col(Post), [{ _id: id(40), author: P.author, text: "Anyone at the library?", createdAt: new Date() }]);
    out.place_post = await socialPush.enqueue("post", { id: id(40), authorId: P.author, authorName: "author Test", text: "Anyone at the library?" });
    delete process.env.SOCIAL_PUSH_POSTS;
  });
  await placeRun("place_social_listing", async () => {
    at("2026-12-16T08:00:00.000Z");
    process.env.SOCIAL_PUSH_SKILLSHARE = "true";
    fake.seed(col(Listing), [{ _id: id(41), user: P.author, owner: P.author, title: "Guitar lessons", status: "open", createdAt: new Date() }]);
    out.place_listing = await socialPush.enqueue("listing", { id: id(41), authorId: P.author, title: "Guitar lessons" });
    delete process.env.SOCIAL_PUSH_SKILLSHARE;
  });
  await placeRun("place_job_alert_onsite", async () => {
    at("2026-12-17T08:00:00.000Z");
    process.env.FLAG_CAREER_MATCHING = "on";
    const alerts = reqS("./services/career/jobAlerts");
    out.place_job_onsite = await alerts.onJobLive(await Job.findById(JOB_ONSITE).lean(), { drainNow: false });
    out.place_job_onsite_drain = await alerts.drain({ limit: 500 });
    delete process.env.FLAG_CAREER_MATCHING;
  });
  await placeRun("place_job_alert_remote", async () => {
    at("2026-12-18T08:00:00.000Z");
    process.env.FLAG_CAREER_MATCHING = "on";
    const alerts = reqS("./services/career/jobAlerts");
    out.place_job_remote = await alerts.onJobLive(await Job.findById(JOB_REMOTE).lean(), { drainNow: false });
    out.place_job_remote_drain = await alerts.drain({ limit: 500 });
    delete process.env.FLAG_CAREER_MATCHING;
  });
  await placeRun("place_admin_custom_students", async () => {
    at("2026-12-19T08:00:00.000Z");
    const r = await call("POST", "/api/admin/engagement/broadcast/custom", { audience: "student", title: "Exams week", body: "Good luck", data: { route: "Home" } }, T.ADMIN);
    out.place_custom_students = [r.status, r.json && { sent: r.json.sent, total: r.json.total }];
  });
  await placeRun("place_admin_custom_all", async () => {
    at("2026-12-20T08:00:00.000Z");
    const r = await call("POST", "/api/admin/engagement/broadcast/custom", { audience: "all", title: "tdc news", body: "Something new", data: { route: "Home" } }, T.ADMIN);
    out.place_custom_all = [r.status, r.json && { sent: r.json.sent, total: r.json.total }];
  });

  // results of the calls (sent / reasons) belong to the snapshot too
  const results = {};
  for (const k of Object.keys(out)) if (!out[k] || !out[k].expo) { results[k] = out[k]; delete out[k]; }
  out.results = normalize(results);
  real.log(`SNAPSHOT ${JSON.stringify(out)}`);
  server.close();
  process.exit(0);
})().catch((e) => { real.log(`CRASH ${e.stack}`); process.exit(1); });
