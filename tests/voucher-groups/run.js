// feat/rewards-forms (server part): voucher groups get a member count, edit and delete. The hard rule: groups that
// live campaigns use today keep working exactly as before; an edit changes who can claim from the next claim on, a
// group in use can't be deleted, and nothing else stored changes. Seeded in production's shapes.
//   node tests/voucher-groups/run.js [serverDir]
// Real routes, models and services; MongoDB is tests/hide-user-secrets/fake-mongo.js. No database, no network, no .env.
const path = require("path");
const fs = require("fs");
const http = require("http");
const Module = require("module");

const SERVER = path.resolve(process.argv[2] || path.join(__dirname, "..", ".."));
const reqS = Module.createRequire(path.join(SERVER, "server.js"));
process.env.JWT_SECRET = "test-only";
process.env.DISABLE_NOTIFICATION_PUSH = "true";
process.env.JOB_REWARD_ANNOUNCEMENTS = "off";
for (const k of ["MONGO_URI", "MONGODB_URI", "REDIS_URL"]) delete process.env[k];

// ---------- stubs (before any server file loads) ----------
class Expo {
  constructor() {}
  static isExpoPushToken() { return false; }
  chunkPushNotifications(m) { return [m]; }
  async sendPushNotificationsAsync(ms) { return ms.map(() => ({ status: "ok", id: "ticket" })); }
  chunkPushNotificationReceiptIds(ids) { return [ids]; }
  async getPushNotificationReceiptsAsync() { return {}; }
}
const passThrough = () => (req, res, next) => next();
const multerLike = { single: passThrough, array: passThrough, fields: passThrough, any: passThrough, none: passThrough };
const cloudConfig = new Proxy(
  { cloudinary: { config: () => ({ cloud_name: "testcloud" }), uploader: { destroy: async () => ({ result: "ok" }) }, url: () => "" }, hasCloudinary: true, deleteFromCloudinary: async () => ({}), getCloudinaryUrl: () => "", storage: {} },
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
for (const m of ["User", "Reward", "RewardRedemption", "EngagementProfile", "RedemptionGuard", "Notification", "VoucherCampaign", "VoucherGroup", "University"]) reqS(`./models/${m}`);

const app = express();
app.set("io", { to: () => ({ emit() {} }), emit() {} });
app.use(express.json());
app.use("/api/admin/engagement", reqS("./routes/adminEngagement.routes"));
app.use("/api/engagement", reqS("./routes/engagement.routes"));

const oid = () => new mongoose.Types.ObjectId();
const ids = {};
for (const k of ["A", "S1", "S2", "S3", "S4", "admin", "uni", "uni2", "RPool", "VC", "VC2", "gRule", "gManual", "gUpload", "gSpare"]) ids[k] = oid();
const now = Date.now();
const DAY = 864e5;
const user = (id, role, name, extra = {}) => ({ _id: id, name, email: `${name}@test.local`, emailVerified: true, password: "$2a$04$seedhashseedhashseedhashseedhashseedhashseedhashseedha", role, status: "Verified", accountStatus: "active", brandApprovalStatus: role === "brand" ? "approved" : undefined, createdAt: new Date(now - 90 * DAY), updatedAt: new Date(now - 90 * DAY), ...extra });
fake.seed(coll("University"), [{ _id: ids.uni, name: "SZABIST", status: "approved" }, { _id: ids.uni2, name: "NED", status: "approved" }]);
fake.seed(coll("User"), [
  user(ids.A, "brand", "brandA", { brandName: "Alpha Cafe" }),
  user(ids.S1, "student", "sana", { university: ids.uni, gender: "Female", city: "Karachi" }),
  user(ids.S2, "student", "taha", { university: ids.uni, gender: "Male", city: "Karachi" }),
  user(ids.S3, "student", "umar", { university: ids.uni2, gender: "Male", city: "Karachi" }),
  user(ids.S4, "student", "zara", { university: ids.uni2, gender: "Female", city: "Karachi", emailVerified: false }),
  user(ids.admin, "admin", "admin"),
]);
fake.seed(coll("Reward"), [{ _id: ids.RPool, title: "campaign voucher", costPoints: 0, claimMode: "free", active: true, perUserLimit: 1, stock: null, brand: null, brands: [ids.A], kind: "promo_code", validDays: 7,
  benefit: { kind: "percent", value: 15 }, voucher: { version: 2, poolOnly: true, totalStock: 50 }, createdAt: new Date(now - 10 * DAY) }]);
// today's groups: a rule (SZABIST), a picked list, and an e-mail list (zara's e-mail isn't verified)
fake.seed(coll("VoucherGroup"), [
  { _id: ids.gRule, name: "SZABIST students", kind: "rule", audience: { students: [], universities: [ids.uni], genders: [], cities: [] }, emails: [], createdAt: new Date(now - 20 * DAY) },
  { _id: ids.gManual, name: "Picked", kind: "manual", audience: { students: [ids.S3], universities: [], genders: [], cities: [] }, emails: [], createdAt: new Date(now - 20 * DAY) },
  { _id: ids.gUpload, name: "Invite list", kind: "upload", audience: { students: [], universities: [], genders: [], cities: [] }, emails: ["umar@test.local", "zara@test.local", "nobody@test.local"], createdAt: new Date(now - 20 * DAY) },
  { _id: ids.gSpare, name: "Unused", kind: "manual", audience: { students: [ids.S1], universities: [], genders: [], cities: [] }, emails: [], createdAt: new Date(now - 20 * DAY) },
]);
fake.seed(coll("VoucherCampaign"), [
  { _id: ids.VC, title: "SZABIST welcome", description: "", active: true, distribution: "open", scope: "single", strategy: "fixed", pool: [{ reward: ids.RPool, weight: 1 }], issueLimit: 100, groups: [ids.gRule], createdAt: new Date(now - 10 * DAY) },
  { _id: ids.VC2, title: "Invite only", description: "", active: true, distribution: "open", scope: "single", strategy: "fixed", pool: [{ reward: ids.RPool, weight: 1, group: ids.gUpload }], excludedGroups: [ids.gManual], issueLimit: 100, createdAt: new Date(now - 10 * DAY) },
]);
fake.seed(coll("EngagementProfile"), ["S1", "S2", "S3", "S4"].map((k) => ({ _id: oid(), user: ids[k], points: { balance: 0, lifetime: 0 } })));
const token = (who, role) => jwt.sign({ id: String(ids[who]), role }, "test-only", { expiresIn: "1h" });

let PORT;
function call(method, url, { body, tok } = {}) {
  return new Promise((resolve) => {
    const data = body != null ? JSON.stringify(body) : null;
    const h = {};
    if (data != null) { h["content-type"] = "application/json"; h["content-length"] = Buffer.byteLength(data); }
    if (tok) h.authorization = `Bearer ${tok}`;
    const q = http.request({ host: "127.0.0.1", port: PORT, method, path: url, headers: h }, (res) => {
      let t = ""; res.on("data", (c) => (t += c)); res.on("end", () => { let j = null; try { j = JSON.parse(t); } catch {} resolve({ status: res.statusCode, json: j, text: t }); });
    });
    q.on("error", (e) => resolve({ status: 0, json: null, text: String(e) }));
    if (data != null) q.write(data);
    q.end();
  });
}
const results = [];
const check = (name, ok, detail = "") => { results.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`); };
const rows = (model, pred = () => true) => (fake.STORE.get(coll(model)) || []).filter(pred);
const same = (a, b) => String(a) === String(b);
const brief = (r) => `${r.status} ${(r.json?.message || "").toString().slice(0, 90)}`;
const base = "/api/admin/engagement/voucher-groups";

(async () => {
  const server = app.listen(0); PORT = server.address().port;
  const T = Object.fromEntries([["A", "brand"], ["S1", "student"], ["S2", "student"], ["S3", "student"], ["S4", "student"], ["admin", "admin"]].map(([k, r]) => [k, token(k, r)]));
  const campaignsBefore = JSON.stringify(rows("VoucherCampaign"));
  let r;

  console.log("── the list: member counts and where each group is used");
  r = await call("GET", base, { tok: T.admin });
  const g = (id) => (r.json || []).find((x) => same(x._id, id));
  check("rule group: 2 SZABIST students", g(ids.gRule)?.members === 2, JSON.stringify(g(ids.gRule)));
  check("picked list: 1 member", g(ids.gManual)?.members === 1);
  check("e-mail list: 1 of 3 joined (zara's e-mail isn't verified, one has no account)", g(ids.gUpload)?.members === 1 && g(ids.gUpload)?.listed === 3);
  check("each group lists the campaigns using it (audience, exclusion, pool tier)", g(ids.gRule)?.usedBy?.length === 1 && g(ids.gManual)?.usedBy?.length === 1 && g(ids.gUpload)?.usedBy?.length === 1 && g(ids.gSpare)?.usedBy?.length === 0);
  check("the list carries no e-mails", !(r.text || "").includes("@test.local"));
  r = await call("GET", base, { tok: T.S1 });
  check("a student can't list groups", r.status === 401 || r.status === 403, `${r.status}`);

  console.log("── live campaigns work exactly as before");
  r = await call("POST", `/api/engagement/voucher-campaigns/${ids.VC}/claim`, { tok: T.S1, body: {} });
  check("a SZABIST student claims from the campaign using the rule group", r.status === 201, brief(r));
  r = await call("POST", `/api/engagement/voucher-campaigns/${ids.VC}/claim`, { tok: T.S3, body: {} });
  check("a NED student can't", r.status === 409, brief(r));

  console.log("── edit");
  r = await call("PUT", `${base}/${ids.gRule}`, { tok: T.admin, body: { name: "SZABIST + NED", kind: "rule", audience: { universities: [String(ids.uni), String(ids.uni2)] } } });
  check("widen the rule group to SZABIST + NED → saved, 4 members", r.status === 200 && r.json?.name === "SZABIST + NED" && r.json?.members === 4, `${brief(r)} ${r.json?.members}`);
  r = await call("POST", `/api/engagement/voucher-campaigns/${ids.VC}/claim`, { tok: T.S3, body: {} });
  check("…the NED student can claim at the next claim", r.status === 201, brief(r));
  r = await call("PUT", `${base}/${ids.gRule}`, { tok: T.admin, body: { name: "x", kind: "manual", audience: { students: [String(ids.S1)] } } });
  check("changing a group's type → 400", r.status === 400 && /set when the group is created/.test(r.json?.message || ""), brief(r));
  r = await call("PUT", `${base}/${ids.gUpload}`, { tok: T.admin, body: { name: "Invite list (renamed)", kind: "upload", audience: {} } });
  check("renaming an e-mail list without a new list keeps its e-mails", r.status === 200 && rows("VoucherGroup", (x) => same(x._id, ids.gUpload))[0].emails.length === 3, brief(r));
  r = await call("PUT", `${base}/${ids.gUpload}`, { tok: T.admin, body: { name: "Invite list", kind: "upload", csv: "email\nsana@test.local" } });
  check("a new e-mail list replaces the old one", r.status === 200 && JSON.stringify(rows("VoucherGroup", (x) => same(x._id, ids.gUpload))[0].emails) === JSON.stringify(["sana@test.local"]), brief(r));
  r = await call("PUT", `${base}/${ids.gManual}`, { tok: T.admin, body: { name: "", kind: "manual", audience: { students: [String(ids.S3)] } } });
  check("an empty name → 400 with a plain message", r.status === 400 && /group name/.test(r.json?.message || ""), brief(r));
  r = await call("PUT", `${base}/${oid()}`, { tok: T.admin, body: { name: "x", kind: "manual" } });
  check("an unknown group → 404", r.status === 404);
  r = await call("PUT", `${base}/not-an-id`, { tok: T.admin, body: { name: "x", kind: "manual" } });
  check("a bad id → 404", r.status === 404);

  console.log("── delete");
  r = await call("DELETE", `${base}/${ids.gManual}`, { tok: T.admin });
  check("a group a campaign uses (as an exclusion) → 409 naming the campaign", r.status === 409 && r.json?.code === "GROUP_IN_USE" && r.json?.usedBy?.[0]?.title === "Invite only" && /Remove it from that campaign first/.test(r.json?.message || ""), brief(r));
  check("…and it is still there", rows("VoucherGroup", (x) => same(x._id, ids.gManual)).length === 1);
  r = await call("DELETE", `${base}/${ids.gSpare}`, { tok: T.admin });
  check("an unused group → 204, gone", r.status === 204 && rows("VoucherGroup", (x) => same(x._id, ids.gSpare)).length === 0, `${r.status}`);
  r = await call("DELETE", `${base}/${ids.gSpare}`, { tok: T.admin });
  check("deleting it again → 404", r.status === 404);

  console.log("── nothing else changed");
  check("campaigns are untouched by group edits and deletes", JSON.stringify(rows("VoucherCampaign")) === campaignsBefore);

  server.close();
  const failed = results.filter((x) => !x).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error("FATAL", e); process.exit(2); });
