// fix/server-batch2: the e-mail quota. Codes first, a clear reply on a quota 429, one admin alert a day, and the
// admissions daily line.
//   1. utils/mailer.js (real): critical mail (codes, resets) always tries; other mail stops once today's count
//      reaches MAIL_DAILY_LIMIT - MAIL_CRITICAL_RESERVE, and for an hour after a quota 429; a quota 429 logs
//      "[email] quota_exceeded", throws code EMAIL_QUOTA and alerts the admins once per UTC day; a per-second
//      rate limit is tried once more; priority / kind never reach the provider; no database = this server's count
//   2. routes/auth.routes.js (real, mailer stubbed): sign-up, resumed sign-up, login (unconfirmed), sign-up resend
//      and forgot-password answer code "EMAIL_QUOTA" with "We couldn't send your code right now, try again in a few
//      minutes"; other mail failures keep their replies; codes are sent as critical, the welcome mail is not
//   3. services/admissions/job.js: one line per run ("[admissions] daily ok: X estimates, Y reminders")
//   node tests/email-quota/run.js [serverDir]
// No database, no network, no .env (in-memory MongoDB: tests/hide-user-secrets/fake-mongo.js).
const path = require("path");
const http = require("http");
const Module = require("module");

const SERVER = path.resolve(process.argv[2] || path.join(__dirname, "..", ".."));
const reqS = Module.createRequire(path.join(SERVER, "server.js"));
process.env.JWT_SECRET = "test-only";
for (const k of ["MONGO_URI", "MONGODB_URI", "BREVO_API_KEY", "EMAIL_HOST", "EMAIL_USER", "MAIL_DAILY_LIMIT", "MAIL_CRITICAL_RESERVE"]) delete process.env[k];
process.env.RESEND_API_KEY = "test-key";
process.env.EMAIL_FROM = "noreply@test.local";

// ---------- stubs (before any server file loads) ----------
// the auth routes get a stub mailer; this file loads the real one (part 1)
const authMail = { mode: "ok", sent: [] };
const quotaErr = () => Object.assign(new Error('Email send failed (resend): {"name":"daily_quota_exceeded"}'), { code: "EMAIL_QUOTA", status: 429 });
const failErr = () => Object.assign(new Error("Email send failed (resend): timeout"), { code: "EMAIL_FAILED" });
class Expo {
  static isExpoPushToken() { return false; }
  chunkPushNotifications(m) { return [m]; }
  async sendPushNotificationsAsync(ms) { return ms.map(() => ({ status: "ok", id: "ticket" })); }
  chunkPushNotificationReceiptIds(ids) { return [ids]; }
  async getPushNotificationReceiptsAsync() { return {}; }
}
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "dotenv") return { config: () => ({ parsed: {} }) };
  if (request === "expo-server-sdk") return { Expo };
  const resolved = (() => { try { return Module._resolveFilename(request, parent, isMain); } catch { return ""; } })();
  if (resolved.endsWith(path.join("utils", "mailer.js")) && parent && parent.filename !== __filename) {
    return {
      sendMail: async (m) => {
        authMail.sent.push(m);
        if (authMail.mode === "quota") throw quotaErr();
        if (authMail.mode === "fail") throw failErr();
        return { ok: true, id: "x", provider: "test" };
      },
      logMailerStatus: () => {},
      mailProvider: () => "test",
    };
  }
  return origLoad.apply(this, arguments);
};
const axios = reqS("axios");
const blocked = (method) => async (url) => { throw new Error(`network blocked in test: ${method.toUpperCase()} ${url}`); };
for (const m of ["get", "put", "patch", "delete"]) axios[m] = blocked(m);
axios.request = async (cfg) => blocked((cfg.method || "get").toLowerCase())(cfg.url);
// the provider: answers what the test says
const provider = { calls: [], answers: [] };
axios.post = async (url, body) => {
  if (!/api\.resend\.com/.test(url)) return blocked("post")(url);
  provider.calls.push(body);
  const a = provider.answers.shift() || "ok";
  if (a === "ok") return { data: { id: `re_${provider.calls.length}` } };
  const err = new Error("Request failed with status code 429");
  err.response = { status: 429, data: { statusCode: 429, name: a, message: a } };
  throw err;
};

const mongoose = reqS("mongoose");
const fake = require(path.join(SERVER, "tests", "hide-user-secrets", "fake-mongo"));
fake.install(mongoose, mongoose.Types.ObjectId);

// console capture
const logs = [];
for (const k of ["log", "warn", "error"]) { const orig = console[k].bind(console); console[k] = (...a) => { logs.push(a.join(" ")); if (process.env.VERBOSE) orig(...a); }; }
const logged = (re) => logs.some((l) => re.test(l));

const results = [];
const check = (name, ok, detail = "") => { results.push(!!ok); process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${!ok && detail ? "  (" + detail + ")" : ""}\n`); };
const MESSAGE = "We couldn't send your code right now, try again in a few minutes";

(async () => {
  // ================= 1. the mailer =================
  const mailer = require(path.join(SERVER, "utils", "mailer.js"));
  const MailDay = reqS("./models/MailDay");
  const User = reqS("./models/User");
  const T = mailer._forTests;
  const today = () => new Date().toISOString().slice(0, 10);
  const day = async () => (await MailDay.findById(today()).lean()) || {};
  const alerts = [];
  let dbOn = true;
  const setReady = (on) => { dbOn = on; };
  const reset = () => { T.reset(); T.setDbReady(() => dbOn); alerts.length = 0; T.setNotifyAdmins(async (a) => { alerts.push(a); return 1; }); T.setWait(async () => {}); provider.calls.length = 0; provider.answers.length = 0; logs.length = 0; };
  const send = (extra = {}) => mailer.sendMail({ to: "s@test.local", subject: "s", html: "<p>x</p>", ...extra }).then((r) => ({ ok: true, r }), (e) => ({ ok: false, e }));
  setReady(true);
  process.env.MAIL_DAILY_LIMIT = "10";
  process.env.MAIL_CRITICAL_RESERVE = "3";
  reset();

  let r = await send({ priority: "critical", kind: "signup_code" });
  check("a critical mail is sent and counted for today (UTC)", r.ok && (await day()).sent === 1 && (await day()).critical === 1, JSON.stringify(await day()));
  check("priority and kind never reach the provider", provider.calls.length === 1 && !("priority" in provider.calls[0]) && !("kind" in provider.calls[0]));
  check("the sent line names the kind", logged(/\[mail:resend\] sent signup_code "s"/));
  for (let i = 0; i < 6; i++) await send({ kind: "welcome" });
  const d1 = await day();
  check("normal mail is sent while under the limit minus the reserve (7 of 10, 3 kept)", d1.sent === 7 && d1.normal === 6, JSON.stringify(d1));
  r = await send({ kind: "welcome" });
  check("normal mail stops at limit - reserve: EMAIL_DEFERRED, not sent to the provider", !r.ok && r.e.code === "EMAIL_DEFERRED" && provider.calls.length === 7, r.e?.code);
  check("…logged as [email] deferred and counted", logged(/\[email\] deferred welcome "s": 7 sent today, the last 3 of 10 are kept for codes/) && (await day()).deferred === 1);
  r = await send({ priority: "critical", kind: "password_reset_code" });
  check("a critical mail still goes out inside the reserve", r.ok && (await day()).sent === 8);

  // the quota 429
  provider.answers.push("daily_quota_exceeded");
  r = await send({ priority: "critical", kind: "signup_code" });
  check("a quota 429 throws code EMAIL_QUOTA (status 429)", !r.ok && r.e.code === "EMAIL_QUOTA" && r.e.status === 429, r.e?.code);
  check("…logs [email] quota_exceeded (with the reason and kind)", logged(/\[email\] quota_exceeded \(daily_quota_exceeded\) critical signup_code/));
  await new Promise((res) => setImmediate(res));
  for (let i = 0; i < 20 && !alerts.length; i++) await new Promise((res) => setImmediate(res));
  check("…counted (quotaHits) and not counted as sent", (await day()).quotaHits === 1 && (await day()).sent === 8);
  check("the admins get one alert (in the app) for the first quota 429 of the day", alerts.length === 1 && alerts[0].metadata.kind === "email_quota" && alerts[0].metadata.sentToday === 8 && /codes can't be sent/.test(alerts[0].description), JSON.stringify(alerts[0] || {}).slice(0, 200));
  check("…and the day remembers it (alertedAt)", !!(await day()).alertedAt);
  provider.answers.push("daily_quota_exceeded");
  r = await send({ priority: "critical", kind: "signup_code" });
  for (let i = 0; i < 20; i++) await new Promise((res) => setImmediate(res));
  check("a second quota 429 the same day: EMAIL_QUOTA again, no second alert", !r.ok && r.e.code === "EMAIL_QUOTA" && alerts.length === 1, `alerts ${alerts.length}`);
  check("alertAdminsOnce is once per day (direct call: false)", (await T.alertAdminsOnce(new Date(), "daily_quota_exceeded")) === false);
  const tomorrow = new Date(Date.now() + 864e5);
  check("…and a new UTC day alerts again", (await T.alertAdminsOnce(tomorrow, "daily_quota_exceeded")) === true && alerts.length === 2);
  const before = provider.calls.length;
  r = await send({ kind: "event_ticket" });
  check("after a quota 429, normal mail waits (an hour) without calling the provider", !r.ok && r.e.code === "EMAIL_DEFERRED" && provider.calls.length === before && logged(/deferred event_ticket "s": the quota was used up less than an hour ago/));
  r = await send({ priority: "critical", kind: "signup_code" });
  check("…critical mail still tries (the quota may have reset)", r.ok && provider.calls.length === before + 1);

  // the per-second rate limit is not the quota
  reset();
  await MailDay.deleteMany({});
  provider.answers.push("rate_limit_exceeded");
  r = await send({ priority: "critical", kind: "signup_code" });
  check("a per-second rate limit (rate_limit_exceeded) is tried once more and sent", r.ok && provider.calls.length === 2 && !logged(/quota_exceeded/));
  provider.answers.push("rate_limit_exceeded", "rate_limit_exceeded");
  r = await send({ priority: "critical", kind: "signup_code" });
  check("…twice in a row: EMAIL_FAILED, not a quota error, no alert", !r.ok && r.e.code === "EMAIL_FAILED" && alerts.length === 0);

  // other failures and the defaults
  reset();
  process.env.MAIL_DAILY_LIMIT = "";
  process.env.MAIL_CRITICAL_RESERVE = "";
  await MailDay.deleteMany({});
  await MailDay.create({ _id: today(), sent: 69, createdAt: new Date() });
  r = await send({});
  check("defaults: 100 a day, 30 kept for codes (the 70th normal mail goes)", r.ok && (await day()).sent === 70);
  r = await send({});
  check("…the 71st waits", !r.ok && r.e.code === "EMAIL_DEFERRED");
  check("a mail with no kind is logged as 'other'", logged(/deferred other "s"/));

  // no database: this server's own count
  reset();
  setReady(false);
  process.env.MAIL_DAILY_LIMIT = "3";
  process.env.MAIL_CRITICAL_RESERVE = "1";
  const n0 = (await day()).sent;
  r = await send({}); const r2 = await send({}); const r3 = await send({});
  check("without the database the limit uses this server's count (2 sent, the 3rd waits)", r.ok && r2.ok && !r3.ok && r3.e.code === "EMAIL_DEFERRED" && (await day()).sent === n0);
  provider.answers.push("daily_quota_exceeded");
  r = await send({ priority: "critical" });
  await new Promise((res) => setImmediate(res));
  check("…a quota 429 still answers EMAIL_QUOTA; the alert is skipped and says why", !r.ok && r.e.code === "EMAIL_QUOTA" && alerts.length === 0 && logged(/admins not alerted \(database not connected\)/));
  setReady(true);
  delete process.env.MAIL_DAILY_LIMIT;
  delete process.env.MAIL_CRITICAL_RESERVE;

  // the real admin alert: an in-app notification to each admin
  reset();
  T.setNotifyAdmins(null);
  T.setDbReady(() => true);
  await MailDay.deleteMany({});
  const Notification = reqS("./models/Notification");
  const a1 = await User.create({ name: "Admin One", email: "a1@test.local", password: "x", role: "admin" });
  const a2 = await User.create({ name: "Admin Two", email: "a2@test.local", password: "x", role: "admin" });
  await User.create({ name: "Student", email: "st@test.local", password: "x", role: "student" });
  provider.answers.push("daily_quota_exceeded");
  await send({ priority: "critical", kind: "signup_code" });
  for (let i = 0; i < 40; i++) await new Promise((res) => setImmediate(res));
  const notes = await Notification.find({ "metadata.kind": "email_quota" }).lean();
  check("the alert is a notification (type Alert) for every admin and nobody else", notes.length === 2 && notes.every((n) => n.type === "Alert") && new Set(notes.map((n) => String(n.recipient))).size === 2 && notes.every((n) => [String(a1._id), String(a2._id)].includes(String(n.recipient))), `${notes.length}`);
  await User.deleteMany({});
  await Notification.deleteMany({});

  // ================= 2. the auth routes =================
  logs.length = 0;
  const express = reqS("express");
  const app = express();
  app.set("io", { to: () => ({ emit() {} }), emit() {} });
  app.use(express.json());
  app.use("/api/auth", reqS("./routes/auth.routes"));
  const server = http.createServer(app).listen(0);
  const port = server.address().port;
  const post = async (p, body) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/auth${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    let json = null;
    try { json = await res.json(); } catch {}
    return { status: res.status, json };
  };
  const pw = "Strong#Pass9";
  const OtpCode = reqS("./models/OtpCode");
  const age = async (email) => { const u = await User.findOne({ email }).lean(); await OtpCode.updateMany({ user: u._id }, { $set: { createdAt: new Date(Date.now() - 5 * 60e3) } }); return u; };

  authMail.mode = "quota";
  let s = await post("/signup", { role: "student", email: "q1@test.local", password: pw, fullName: "Quota One", phone: "03001234567", city: "Karachi", universityName: "SZABIST", rollNo: "1" });
  check("sign-up during a quota 429: account made (201), emailSent false", s.status === 201 && s.json?.emailSent === false && s.json?.requiresVerification === true, `${s.status} ${JSON.stringify(s.json).slice(0, 160)}`);
  check("…code EMAIL_QUOTA and the message for the student", s.json?.code === "EMAIL_QUOTA" && s.json?.message === MESSAGE, s.json?.message);
  check("the sign-up code is sent as critical (kind signup_code)", authMail.sent.at(-1)?.priority === "critical" && authMail.sent.at(-1)?.kind === "signup_code");
  await age("q1@test.local");
  s = await post("/signup", { role: "student", email: "q1@test.local", password: pw, fullName: "Quota One", phone: "03001234567", city: "Karachi", universityName: "SZABIST", rollNo: "1" });
  check("resumed sign-up during a quota 429: code EMAIL_QUOTA and the message", s.status === 200 && s.json?.resumed === true && s.json?.emailSent === false && s.json?.code === "EMAIL_QUOTA" && s.json?.message === MESSAGE, `${s.status} ${s.json?.message}`);
  await age("q1@test.local");
  s = await post("/login", { email: "q1@test.local", password: pw });
  check("login (email not confirmed) during a quota 429: 403 needsVerification, code EMAIL_QUOTA, emailNotice", s.status === 403 && s.json?.needsVerification === true && s.json?.emailSent === false && s.json?.code === "EMAIL_QUOTA" && s.json?.emailNotice === MESSAGE, `${s.status} ${JSON.stringify(s.json).slice(0, 160)}`);
  await age("q1@test.local");
  const q1 = await User.findOne({ email: "q1@test.local" }).lean();
  s = await post("/signup/resend-otp", { userId: String(q1._id) });
  check("sign-up resend during a quota 429: 503, code EMAIL_QUOTA and the message", s.status === 503 && s.json?.code === "EMAIL_QUOTA" && s.json?.message === MESSAGE, `${s.status} ${s.json?.message}`);
  s = await post("/forgot-password", { emailOrPhone: "q1@test.local" });
  check("forgot password during a quota 429: 503, code EMAIL_QUOTA and the message", s.status === 503 && s.json?.code === "EMAIL_QUOTA" && s.json?.message === MESSAGE && s.json?.success === false, `${s.status} ${s.json?.message}`);
  check("the password reset code is sent as critical (kind password_reset_code)", authMail.sent.at(-1)?.priority === "critical" && authMail.sent.at(-1)?.kind === "password_reset_code");
  check("no code is left behind for a mail that wasn't sent", (await OtpCode.countDocuments({ user: q1._id })) === 0);

  // other failures keep their replies
  authMail.mode = "fail";
  await age("q1@test.local").catch(() => {});
  s = await post("/signup/resend-otp", { userId: String(q1._id) });
  check("another mail failure: the old reply, no EMAIL_QUOTA", s.status === 503 && !s.json?.code && /Please try again in a minute/.test(s.json?.message || ""), `${s.status} ${s.json?.message}`);
  s = await post("/signup", { role: "student", email: "f1@test.local", password: pw, fullName: "Fail One", phone: "03001234568", city: "Karachi", universityName: "SZABIST", rollNo: "2" });
  check("…sign-up: 'Tap resend to get your code', no code field", s.status === 201 && !s.json?.code && /Tap resend/.test(s.json?.message || ""), s.json?.message);
  s = await post("/forgot-password", { emailOrPhone: "q1@test.local" });
  check("…forgot password: the old 503 message", s.status === 503 && !s.json?.code && /Please try again in a minute/.test(s.json?.message || ""));

  // sent: no code fields; the welcome mail is normal
  authMail.mode = "ok";
  await age("q1@test.local").catch(() => {});
  s = await post("/signup/resend-otp", { userId: String(q1._id) });
  check("when the mail goes: 200 and no EMAIL_QUOTA", s.status === 200 && !s.json?.code);
  const codeMail = authMail.sent.at(-1);
  const otp = (/\b(\d{6})\b/.exec(String(codeMail?.html || "")) || [])[1];
  s = await post("/signup/verify-otp", { userId: String(q1._id), otp });
  for (let i = 0; i < 20; i++) await new Promise((res) => setImmediate(res));
  const welcome = authMail.sent.find((m) => /Welcome to the Crew/.test(m.subject));
  check("the welcome mail is normal priority (kind welcome): it can wait for the codes", s.status === 200 && welcome && welcome.kind === "welcome" && welcome.priority !== "critical", `${s.status} ${welcome ? welcome.kind : "no welcome mail"}`);
  server.close();

  // ================= 3. the admissions daily line =================
  const job = reqS("./services/admissions/job");
  check("daily line: ok with counts", job.dailyLine({ estimates: { created: 2 }, reminders: { students: 3, reminders: 5, pushes: 4 } }) === "[admissions] daily ok: 2 estimates, 5 reminders (3 students, 4 pushes)");
  check("daily line: reminders skipped in quiet hours", job.dailyLine({ estimates: { created: 0 }, reminders: { skipped: "quiet_hours", reminders: 0 } }) === "[admissions] daily ok: 0 estimates, 0 reminders (reminders skipped: quiet_hours)");
  check("daily line: a failed step says so", job.dailyLine({ reminders: { reminders: 1, students: 1, pushes: 0 } }) === "[admissions] daily finished with errors: estimates failed, 1 reminders (1 students, 0 pushes)");
  logs.length = 0;
  const out = await job.runDaily({ now: new Date("2026-12-03T05:00:00Z") }); // 10:00 Karachi
  check("runDaily logs exactly one daily line", logs.filter((l) => /^\[admissions\] daily /.test(l)).length === 1 && out.estimates && out.reminders, logs.join(" | ").slice(0, 200));

  const failed = results.filter((x) => !x).length;
  process.stdout.write(`\n${results.length - failed}/${results.length} passed\n`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error("FATAL", e); process.stdout.write(`FATAL ${e.stack}\n`); process.exit(2); });
