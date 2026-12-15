// Push flag role defaults (owner, 15 Dec 2026): every push flag has a role switch on the portal Features page.
//   admin:   pushTargeting (no row = ON: the admin tools)
//   student: pushTargeting, pushReachV1, placePushDrops, placePushJobs, placePushSocial, placePushEvents (no row = off)
//   brand:   newOfferPushV2, brandPromoteV1 (no row = off)
// The order stays: Railway "off" kill switch > the account's row > the role default > Railway rules > built-in. A push
// switch only turns a role ON: switched off it is "not set" and the Railway rules decide exactly as before, so
// FLAG_PUSH_TARGETING=roles:admin and the ids lists keep working. Checks: the deploy state, the default on / off per
// flag, the kill switch and the account row beat the default, the admin route (reason, admin log, who / when / why in the
// overview), the older defaults unchanged (an "off" row still beats Railway). The flag-off golden is tests/push-flag-off.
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

  console.log("── 1. after deploy (no rows, no FLAG_*): exactly as before, admins keep push targeting");
  check("the push flags have the role defaults asked for (admin pushTargeting; 6 student; 2 brand)",
    JSON.stringify(flags.PUSH_DEFAULTS) === JSON.stringify({ admin: ["pushTargeting"], student: ["pushTargeting", "pushReachV1", "placePushDrops", "placePushJobs", "placePushSocial", "placePushEvents"], brand: ["newOfferPushV2", "brandPromoteV1"] })
    && PUSH.every((p) => flags.defaultable(p.flag, p.role)) && flags.defaultable("pushTargeting", "admin"));
  for (const p of PUSH) {
    check(`${p.flag}: ${p.role} default off at deploy (off for every ${p.role}, not set up)`,
      !on(p.flag, p.a, p.role) && !on(p.flag, p.b, p.role) && flags.roleDefaultOf(p.flag, p.role) === null
      && (p.flag === "pushTargeting" || !flags.pilotConfigured(p.flag)));
  }
  check("pushTargeting: admin default ON at deploy (both admins), the source says 'default'",
    on("pushTargeting", "A", "admin") && on("pushTargeting", "A2", "admin") && flags.flagState("pushTargeting", { id: String(ids.A), role: "admin" }).source === "default");
  check("…an admin's default never reaches a student or a brand asked about as admin", !on("pushTargeting", "S", "admin") && !on("pushTargeting", "B", "admin"));
  check("FLAG_PUSH_TARGETING=roles:admin still works (admins on, students off)",
    withEnv({ FLAG_PUSH_TARGETING: "roles:admin" }, () => on("pushTargeting", "A", "admin") && !on("pushTargeting", "S", "student")));
  check("Railway ids lists still work with the switches off (FLAG_PLACE_PUSH_DROPS=ids:<one student>)",
    withEnv({ FLAG_PLACE_PUSH_DROPS: `ids:${ids.S}` }, () => on("placePushDrops", "S", "student") && !on("placePushDrops", "S2", "student") && flags.pilotConfigured("placePushDrops")));

  console.log("── 2. the admin route: reason required, admins only, the row and the admin log");
  let r = await putDefault(T.A, "placePushDrops", "student", true);
  check("no reason → 400 REASON", r.status === 400 && r.json?.error?.code === "REASON");
  r = await putDefault(T.S, "placePushDrops", "student", true, "me");
  check("…admins only", r.status === 401 || r.status === 403, r.status);
  r = await putDefault(T.A, "newOfferPushV2", "student", true, "wrong role");
  check("a push flag for the wrong role → 400 BAD_FLAG", r.status === 400 && r.json?.error?.code === "BAD_FLAG");
  r = await putDefault(T.A, "loyaltyV2", "admin", true, "admins have only push targeting");
  check("admins have no other default → 400 BAD_FLAG", r.status === 400 && r.json?.error?.code === "BAD_FLAG");
  check("nothing written by the refused calls", rows("FeatureDefault").length === 0 && rows("AdminActionLog").length === 0);

  console.log("── 3. each default switched ON: on for every account of its role only");
  for (const p of PUSH) {
    const before = rows("AdminActionLog").length;
    r = await putDefault(T.A, p.flag, p.role, true, `test: ${p.flag} on for ${p.role}s`);
    const log = rows("AdminActionLog").slice(before);
    check(`${p.flag}: on for every ${p.role} (200, one row, one admin log entry with the reason)`,
      r.status === 200 && on(p.flag, p.a, p.role) && on(p.flag, p.b, p.role)
      && rows("FeatureDefault", (x) => x.flag === p.flag && x.role === p.role && x.enabled === true).length === 1
      && log.length === 1 && log[0].action === "feature.default" && log[0].reason === `test: ${p.flag} on for ${p.role}s` && String(log[0].admin) === String(ids.A),
      `${r.status} ${JSON.stringify(r.json?.error || "")}`);
    check(`…${p.flag}: not for another role (${p.other[1]})`, !on(p.flag, p.other[0], p.other[1]));
    if (p.flag !== "pushTargeting") check(`…${p.flag}: set up (the push path reads it)`, flags.pilotConfigured(p.flag));
  }

  console.log("── 4. the kill switch beats the default");
  for (const p of PUSH) {
    check(`${p.flag}: ${env(p.flag)}=off → off for every ${p.role} (source kill)`,
      withEnv({ [env(p.flag)]: "off" }, () => !on(p.flag, p.a, p.role) && !on(p.flag, p.b, p.role) && flags.flagState(p.flag, { id: String(ids[p.a]), role: p.role }).source === "kill" && !flags.pilotConfigured(p.flag)));
  }
  check("pushTargeting: the kill switch beats the admin default too", withEnv({ FLAG_PUSH_TARGETING: "off" }, () => !on("pushTargeting", "A", "admin")));

  console.log("── 5. the account's row beats the default");
  for (const p of PUSH) {
    r = await call("PUT", `/api/admin/features/account/${ids[p.a]}/${p.flag}`, { t: T.A, body: { state: "off", reason: `test: one ${p.role} off` } });
    check(`${p.flag}: one ${p.role} forced off stays off under the default on; the other keeps it`,
      r.status === 200 && !on(p.flag, p.a, p.role) && on(p.flag, p.b, p.role) && flags.flagState(p.flag, { id: String(ids[p.a]), role: p.role }).source === "account", r.status);
    await call("PUT", `/api/admin/features/account/${ids[p.a]}/${p.flag}`, { t: T.A, body: { state: "default", reason: "test: back" } });
  }
  r = await call("PUT", `/api/admin/features/account/${ids.A2}/pushTargeting`, { t: T.A, body: { state: "off", reason: "test: one admin off" } });
  check("pushTargeting: one admin forced off beats the admin default", r.status === 200 && !on("pushTargeting", "A2", "admin") && on("pushTargeting", "A", "admin"), r.status);

  console.log("── 6. the overview: switch state, who, when, why");
  r = await call("GET", "/api/admin/features/flags", { t: T.A });
  const ov = new Map((r.json?.data || []).map((f) => [f.flag, f]));
  check("every push flag is on the Features page with its role switch (push: true, on, set by the admin, when, why)",
    PUSH.every((p) => { const d = ov.get(p.flag)?.defaults?.[p.role]; return d && d.push === true && d.enabled === true && d.set === true && d.setBy?.name === "Ayesha Admin" && d.reason === `test: ${p.flag} on for ${p.role}s` && !!d.setAt; }),
    JSON.stringify(ov.get("placePushDrops")?.defaults));
  check("…pushTargeting shows the admin switch too (on by default, no row yet)", (() => { const d = ov.get("pushTargeting")?.defaults?.admin; return d && d.push === true && d.enabled === true && d.set === false; })());
  check("…the older defaults are not push switches", ov.get("loyaltyV2")?.defaults?.student?.push === false);

  console.log("── 7. switched OFF again: 'not set', the Railway rules decide as before");
  for (const p of PUSH) {
    r = await putDefault(T.A, p.flag, p.role, false, `test: ${p.flag} off for ${p.role}s`);
    check(`${p.flag}: off for every ${p.role} again, logged; never a forced off for the role (Railway ids still work)`,
      r.status === 200 && !on(p.flag, p.a, p.role) && !on(p.flag, p.b, p.role) && flags.roleDefaultOf(p.flag, p.role) === null
      && withEnv({ [env(p.flag)]: `ids:${ids[p.a]}` }, () => on(p.flag, p.a, p.role) && !on(p.flag, p.b, p.role))
      && (p.flag === "pushTargeting" || !flags.pilotConfigured(p.flag)), r.status);
  }
  r = await putDefault(T.A, "pushTargeting", "admin", false, "test: admin tools by Railway only");
  check("pushTargeting: admin default off → admins off with no Railway value…", r.status === 200 && !on("pushTargeting", "A", "admin") && flags.roleDefaultOf("pushTargeting", "admin") === null, r.status);
  check("…and FLAG_PUSH_TARGETING=roles:admin still turns it on for admins", withEnv({ FLAG_PUSH_TARGETING: "roles:admin" }, () => on("pushTargeting", "A", "admin") && !on("pushTargeting", "S", "student")));
  check("…the admin log has every change with before / after", rows("AdminActionLog", (l) => l.action === "feature.default").length === PUSH.length * 2 + 1);
  await putDefault(T.A, "pushTargeting", "admin", true, "test: admin tools back");
  check("pushTargeting: admin default back on", on("pushTargeting", "A", "admin"));

  console.log("── 8. after a refresh from the database (another server process): the same");
  await access.load();
  check("the rows reload: student / brand push defaults off ('not set'), admin pushTargeting on",
    PUSH.every((p) => !on(p.flag, p.b, p.role) && flags.roleDefaultOf(p.flag, p.role) === null) && on("pushTargeting", "A", "admin"));

  console.log("── 9. the older defaults unchanged: an 'off' row still beats Railway");
  r = await putDefault(T.A, "loyaltyV2", "student", false, "test: loyalty off for students");
  check("loyaltyV2 student default off → off even on the Railway ids list (as before)",
    r.status === 200 && withEnv({ FLAG_LOYALTY_V2: `ids:${ids.S}` }, () => !on("loyaltyV2", "S", "student")));

  server.close();
  const pass = results.filter(Boolean).length;
  console.log(`${pass}/${results.length} passed`);
  process.exit(pass === results.length ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
