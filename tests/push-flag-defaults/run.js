// Push flag role defaults (owner, 15 Dec 2026): every push flag has a role switch on the portal Features page, ON at deploy.
//   admin:   pushTargeting
//   student: pushTargeting, pushReachV1, placePushDrops, placePushJobs, placePushSocial, placePushEvents
//   brand:   newOfferPushV2, brandPromoteV1
//   (and resumeCoachV3: a student default, on; an ordinary one: its "off" beats Railway like the older defaults)
// The order stays: Railway "off" kill switch > the account's row > the role default > Railway rules > built-in. A push
// switch turned off is "not set": the Railway rules decide exactly as before, so FLAG_PUSH_TARGETING=roles:admin and the
// ids lists keep working. Checks: the deploy state (each default on), the kill switch and an account row "off" beat the
// default, switching off (reason, admin log, back to Railway), who / when / why in the overview, a refresh, switching
// back on, the older defaults unchanged. The flag-off golden with every switch off is tests/push-flag-off.
//   node tests/push-flag-defaults/run.js [serverDir]
// Same harness as tests/feature-defaults: real routes, models and services; fake MongoDB; no database, network or .env.
const path = require("path");
const http = require("http");
const Module = require("module");

const SERVER = path.resolve(process.argv[2] || path.join(__dirname, "..", ".."));
const reqS = Module.createRequire(path.join(SERVER, "server.js"));
process.env.JWT_SECRET = "test-only";
process.env.DISABLE_NOTIFICATION_PUSH = "true";
for (const k of ["MONGO_URI", "MONGODB_URI", "REDIS_URL", "APP_ENV", "RAILWAY_ENVIRONMENT_NAME", "META_EVENTS_ENABLED"]) delete process.env[k];
for (const k of Object.keys(process.env)) if (/^(FLAG|JOB)_/.test(k)) delete process.env[k];

class Expo {
  static isExpoPushToken() { return false; }
  chunkPushNotifications(m) { return [m]; }
  async sendPushNotificationsAsync(ms) { return ms.map(() => ({ status: "ok", id: "ticket" })); }
  chunkPushNotificationReceiptIds(ids) { return [ids]; }
  async getPushNotificationReceiptsAsync() { return {}; }
}
const passThrough = () => (req, res, next) => next();
const multerLike = { single: passThrough, array: passThrough, fields: passThrough, any: passThrough, none: passThrough };
const cloudConfig = new Proxy(
  { cloudinary: { config: () => ({ cloud_name: "testcloud" }), uploader: { destroy: async () => ({ result: "ok" }) }, url: () => "", api: { delete_resources: async () => ({}) } }, hasCloudinary: true, deleteFromCloudinary: async () => ({}), getCloudinaryUrl: () => "", storage: {} },
  { get: (t, k) => (k in t ? t[k] : multerLike) }
);
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "dotenv") return { config: () => ({ parsed: {} }) };
  if (request === "expo-server-sdk") return { Expo };
  const resolved = (() => { try { return Module._resolveFilename(request, parent, isMain); } catch { return ""; } })();
  if (resolved.endsWith(path.join("utils", "mailer.js"))) return { sendMail: async () => ({ sent: true }), logMailerStatus: () => {}, mailProvider: "test" };
  if (resolved.endsWith(path.join("config", "cloudinary.js"))) return cloudConfig;
  return origLoad.apply(this, arguments);
};
const axios = reqS("axios");
const blocked = (method) => async (url) => { throw new Error(`network blocked in test: ${method.toUpperCase()} ${url}`); };
for (const m of ["get", "post", "put", "patch", "delete"]) axios[m] = blocked(m);
axios.request = async (cfg) => blocked((cfg.method || "get").toLowerCase())(cfg.url);

const mongoose = reqS("mongoose");
const fake = require(path.join(SERVER, "tests", "hide-user-secrets", "fake-mongo"));
fake.install(mongoose, mongoose.Types.ObjectId, { unique: true, interleave: true });

const express = reqS("express");
const jwt = reqS("jsonwebtoken");
const coll = (name) => reqS(`./models/${name}`).collection.collectionName;
for (const m of ["User", "University", "FeatureAccess", "FeatureDefault", "AdminActionLog", "LoyaltyLedger", "SurplusOrder"]) reqS(`./models/${m}`);
const flags = reqS("./config/featureFlags");
const access = reqS("./services/featureAccess");
flags.setBuiltInDefaults(true); // production: no row = the built-in default

const app = express();
app.use(reqS("./utils/logSafety").requestId());
app.use(express.json());
app.use("/api", access.waitReady);
app.use("/api/admin/features", reqS("./routes/adminFeatures.routes"));
app.use("/api/app", reqS("./routes/appFlags.routes"));

const oid = () => new mongoose.Types.ObjectId();
const ids = {};
for (const k of ["B", "B2", "S", "S2", "E", "A", "A2"]) ids[k] = oid();
const user = (id, role, name, extra = {}) => ({ _id: id, name, email: `${name}@test.local`, phone: "03001234567", role, status: "Verified", accountStatus: "active", createdAt: new Date(), updatedAt: new Date(), ...extra });
fake.seed(coll("User"), [
  user(ids.B, "brand", "alpha", { brandName: "Alpha Cafe", brandApprovalStatus: "approved" }), user(ids.B2, "brand", "beta", { brandName: "Beta" }),
  user(ids.S, "student", "sana"), user(ids.S2, "student", "taha"), user(ids.E, "employee", "hireco"),
  user(ids.A, "admin", "Ayesha Admin"), user(ids.A2, "admin", "Bilal Admin"),
]);
const tok = (who, role) => jwt.sign({ id: String(ids[who]), role }, "test-only", { expiresIn: "1h" });

let PORT;
function call(method, url, { body, t } = {}) {
  return new Promise((resolve) => {
    const data = body != null ? JSON.stringify(body) : null;
    const h = {};
    if (data != null) { h["content-type"] = "application/json"; h["content-length"] = Buffer.byteLength(data); }
    if (t) h.authorization = `Bearer ${t}`;
    const q = http.request({ host: "127.0.0.1", port: PORT, method, path: url, headers: h }, (res) => {
      let s = ""; res.on("data", (c) => (s += c)); res.on("end", () => { let j = null; try { j = JSON.parse(s); } catch {} resolve({ status: res.statusCode, json: j, text: s }); });
    });
    q.on("error", (e) => resolve({ status: 0, json: null, text: String(e) }));
    if (data != null) q.write(data);
    q.end();
  });
}
const results = [];
const check = (name, ok, detail = "") => { results.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${!ok && detail ? "  (" + detail + ")" : ""}`); };
const rows = (Model, f = () => true) => (fake.STORE.get(coll(Model)) || []).filter(f);
const withEnv = (vars, fn) => {
  const old = {};
  for (const [k, v] of Object.entries(vars)) { old[k] = process.env[k]; if (v == null) delete process.env[k]; else process.env[k] = v; }
  try { return fn(); } finally { for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
};
const on = (flag, who, role) => flags.isEnabled(flag, { id: String(ids[who]), role });
const env = (flag) => flags.envName("FLAG", flag);

// the flag, the role whose default it is, an account of that role and a second one, an account of another role
const PUSH = [
  { flag: "pushTargeting", role: "student", a: "S", b: "S2", other: ["B", "brand"] },
  { flag: "pushReachV1", role: "student", a: "S", b: "S2", other: ["B", "brand"] },
  { flag: "placePushDrops", role: "student", a: "S", b: "S2", other: ["B", "brand"] },
  { flag: "placePushJobs", role: "student", a: "S", b: "S2", other: ["B", "brand"] },
  { flag: "placePushSocial", role: "student", a: "S", b: "S2", other: ["B", "brand"] },
  { flag: "placePushEvents", role: "student", a: "S", b: "S2", other: ["B", "brand"] },
  { flag: "newOfferPushV2", role: "brand", a: "B", b: "B2", other: ["S", "student"] },
  { flag: "brandPromoteV1", role: "brand", a: "B", b: "B2", other: ["S", "student"] },
];
const putDefault = (T, flag, role, enabled, reason) => call("PUT", `/api/admin/features/defaults/${flag}`, { t: T, body: { role, enabled, reason } });

(async () => {
  const server = app.listen(0); PORT = server.address().port;
  const T = { A: tok("A", "admin"), S: tok("S", "student") };
  await access.load();
  const st = (flag, who, role) => flags.flagState(flag, { id: String(ids[who]), role });

  console.log("── 1. after deploy (no rows, no FLAG_*): every push default ON for its role");
  check("the push flags have the role defaults asked for (admin pushTargeting; 6 student; 2 brand)",
    JSON.stringify(flags.PUSH_DEFAULTS) === JSON.stringify({ admin: ["pushTargeting"], student: ["pushTargeting", "pushReachV1", "placePushDrops", "placePushJobs", "placePushSocial", "placePushEvents"], brand: ["newOfferPushV2", "brandPromoteV1"] })
    && PUSH.every((p) => flags.defaultable(p.flag, p.role)) && flags.defaultable("pushTargeting", "admin"));
  for (const p of PUSH) {
    check(`${p.flag}: on for every ${p.role} (source 'default'), set up`,
      on(p.flag, p.a, p.role) && on(p.flag, p.b, p.role) && st(p.flag, p.a, p.role).source === "default" && flags.roleDefaultOf(p.flag, p.role) === true && flags.pilotConfigured(p.flag));
    check(`…${p.flag}: not for another role (${p.other[1]})`, !on(p.flag, p.other[0], p.other[1]));
  }
  check("pushTargeting: on for both admins (source 'default')", on("pushTargeting", "A", "admin") && on("pushTargeting", "A2", "admin") && st("pushTargeting", "A", "admin").source === "default");
  check("…a caller can't borrow a role: a student or a brand asked about as admin gets nothing", !on("pushTargeting", "S", "admin") && !on("pushTargeting", "B", "admin"));
  check("…an employer gets no push default", ["pushTargeting", "pushReachV1", "placePushDrops", "newOfferPushV2", "brandPromoteV1"].every((f) => !on(f, "E", "employee") && !on(f, "E", "student") && !on(f, "E", "brand")));
  check("resumeCoachV3: a student default, on at deploy", flags.defaultable("resumeCoachV3", "student") && on("resumeCoachV3", "S", "student") && !flags.isPushDefault("resumeCoachV3", "student"));

  console.log("── 2. the kill switch beats the default");
  for (const p of PUSH) {
    check(`${p.flag}: ${env(p.flag)}=off → off for every ${p.role} (source kill), not set up`,
      withEnv({ [env(p.flag)]: "off" }, () => !on(p.flag, p.a, p.role) && !on(p.flag, p.b, p.role) && st(p.flag, p.a, p.role).source === "kill" && !flags.pilotConfigured(p.flag)));
  }
  check("pushTargeting: the kill switch beats the admin default too", withEnv({ FLAG_PUSH_TARGETING: "off" }, () => !on("pushTargeting", "A", "admin")));
  check("resumeCoachV3: the kill switch beats its default", withEnv({ FLAG_RESUME_COACH_V3: "off" }, () => !on("resumeCoachV3", "S", "student")));

  console.log("── 3. the account's row 'off' beats the default");
  for (const p of PUSH) {
    let r = await call("PUT", `/api/admin/features/account/${ids[p.a]}/${p.flag}`, { t: T.A, body: { state: "off", reason: `test: one ${p.role} off` } });
    check(`${p.flag}: one ${p.role} forced off stays off under the default; the other keeps it`,
      r.status === 200 && !on(p.flag, p.a, p.role) && on(p.flag, p.b, p.role) && st(p.flag, p.a, p.role).source === "account", r.status);
    await call("PUT", `/api/admin/features/account/${ids[p.a]}/${p.flag}`, { t: T.A, body: { state: "default", reason: "test: back" } });
  }
  let r = await call("PUT", `/api/admin/features/account/${ids.A2}/pushTargeting`, { t: T.A, body: { state: "off", reason: "test: one admin off" } });
  check("pushTargeting: one admin forced off beats the admin default", r.status === 200 && !on("pushTargeting", "A2", "admin") && on("pushTargeting", "A", "admin"), r.status);
  await call("PUT", `/api/admin/features/account/${ids.A2}/pushTargeting`, { t: T.A, body: { state: "default", reason: "test: back" } });

  console.log("── 4. the admin route: reason required, admins only, the right role");
  r = await putDefault(T.A, "placePushDrops", "student", false);
  check("no reason → 400 REASON", r.status === 400 && r.json?.error?.code === "REASON");
  r = await putDefault(T.S, "placePushDrops", "student", false, "me");
  check("…admins only", r.status === 401 || r.status === 403, r.status);
  r = await putDefault(T.A, "newOfferPushV2", "student", false, "wrong role");
  check("a push flag for the wrong role → 400 BAD_FLAG", r.status === 400 && r.json?.error?.code === "BAD_FLAG");
  r = await putDefault(T.A, "loyaltyV2", "admin", false, "admins have only push targeting");
  check("admins have no other default → 400 BAD_FLAG", r.status === 400 && r.json?.error?.code === "BAD_FLAG");
  check("nothing written by the refused calls", rows("FeatureDefault").length === 0);
  r = await call("GET", "/api/admin/features/flags", { t: T.A });
  let ov = new Map((r.json?.data || []).map((f) => [f.flag, f]));
  check("the Features page: every push switch on by default (push: true, on, no row yet), the admins one too",
    PUSH.every((p) => { const d = ov.get(p.flag)?.defaults?.[p.role]; return d && d.push === true && d.enabled === true && d.set === false; })
    && ov.get("pushTargeting")?.defaults?.admin?.enabled === true && ov.get("resumeCoachV3")?.defaults?.student?.enabled === true && ov.get("resumeCoachV3")?.defaults?.student?.push === false);

  console.log("── 5. switched OFF with a reason: logged, back to the Railway rules");
  for (const p of PUSH) {
    const before = rows("AdminActionLog", (l) => l.action === "feature.default").length;
    r = await putDefault(T.A, p.flag, p.role, false, `test: ${p.flag} off for ${p.role}s`);
    const log = rows("AdminActionLog", (l) => l.action === "feature.default").slice(before);
    check(`${p.flag}: off for every ${p.role} (200, one row, one admin log entry with the reason, before on / after off)`,
      r.status === 200 && !on(p.flag, p.a, p.role) && !on(p.flag, p.b, p.role) && flags.roleDefaultOf(p.flag, p.role) === null
      && rows("FeatureDefault", (x) => x.flag === p.flag && x.role === p.role && x.enabled === false).length === 1
      && log.length === 1 && log[0].reason === `test: ${p.flag} off for ${p.role}s` && String(log[0].admin) === String(ids.A) && log[0].before?.enabled === true && log[0].after?.enabled === false,
      `${r.status} ${JSON.stringify(r.json?.error || "")}`);
    check(`…${p.flag}: the Railway rules decide again (ids:<one ${p.role}> → only that one; nothing set → nobody)`,
      withEnv({ [env(p.flag)]: `ids:${ids[p.a]}` }, () => on(p.flag, p.a, p.role) && !on(p.flag, p.b, p.role))
      && (p.flag === "pushTargeting" || !flags.pilotConfigured(p.flag)));
  }
  r = await putDefault(T.A, "pushTargeting", "admin", false, "test: admin tools by Railway only");
  check("pushTargeting: admin default off → admins off with no Railway value…", r.status === 200 && !on("pushTargeting", "A", "admin") && !flags.pilotConfigured("pushTargeting"), r.status);
  check("…and FLAG_PUSH_TARGETING=roles:admin still turns it on for admins only", withEnv({ FLAG_PUSH_TARGETING: "roles:admin" }, () => on("pushTargeting", "A", "admin") && !on("pushTargeting", "S", "student")));

  console.log("── 6. the overview: who, when, why");
  r = await call("GET", "/api/admin/features/flags", { t: T.A });
  ov = new Map((r.json?.data || []).map((f) => [f.flag, f]));
  check("every push switch shows off ('not set': Railway decides), set by the admin, when and why",
    PUSH.every((p) => { const d = ov.get(p.flag)?.defaults?.[p.role]; return d && d.push === true && d.enabled === null && d.set === true && d.setBy?.name === "Ayesha Admin" && d.reason === `test: ${p.flag} off for ${p.role}s` && !!d.setAt; })
    && ov.get("pushTargeting")?.defaults?.admin?.reason === "test: admin tools by Railway only",
    JSON.stringify(ov.get("placePushDrops")?.defaults));

  console.log("── 7. after a refresh from the database (another server process): the same");
  await access.load();
  check("the rows reload: every push default off ('not set')", PUSH.every((p) => !on(p.flag, p.b, p.role) && flags.roleDefaultOf(p.flag, p.role) === null) && !on("pushTargeting", "A", "admin"));

  console.log("── 8. switched back ON: on again, logged");
  for (const p of PUSH) {
    r = await putDefault(T.A, p.flag, p.role, true, `test: ${p.flag} back on`);
    check(`${p.flag}: on again for every ${p.role}`, r.status === 200 && on(p.flag, p.a, p.role) && on(p.flag, p.b, p.role) && flags.pilotConfigured(p.flag), r.status);
  }
  r = await putDefault(T.A, "pushTargeting", "admin", true, "test: admin tools back");
  check("pushTargeting: admins on again", r.status === 200 && on("pushTargeting", "A", "admin"));
  check("the admin log has every change (off and on again for each)", rows("AdminActionLog", (l) => l.action === "feature.default").length === (PUSH.length + 1) * 2);

  console.log("── 9. the older defaults unchanged: an 'off' row still beats Railway");
  r = await putDefault(T.A, "loyaltyV2", "student", false, "test: loyalty off for students");
  check("loyaltyV2 student default off → off even on the Railway ids list (as before)",
    r.status === 200 && withEnv({ FLAG_LOYALTY_V2: `ids:${ids.S}` }, () => !on("loyaltyV2", "S", "student")));
  r = await putDefault(T.A, "resumeCoachV3", "student", false, "test: coach v3 off");
  check("resumeCoachV3 student default off → off, also on the Railway ids list (an ordinary default)",
    r.status === 200 && !on("resumeCoachV3", "S", "student") && withEnv({ FLAG_RESUME_COACH_V3: `ids:${ids.S}` }, () => !on("resumeCoachV3", "S", "student")));

  server.close();
  const pass = results.filter(Boolean).length;
  console.log(`${pass}/${results.length} passed`);
  process.exit(pass === results.length ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
