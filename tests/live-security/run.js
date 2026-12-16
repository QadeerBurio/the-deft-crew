// Live security fixes: ownership checks, atomic redemptions and rewards (simultaneous requests),
// offers archived instead of deleted, jobs archived instead of deleted.
//   node tests/live-security/run.js [serverDir]
// Real routes, models and services; MongoDB is tests/hide-user-secrets/fake-mongo.js with unique
// indexes enforced (as MongoDB does), plus the aggregate interpreter from tests/perf-server; Cloudinary,
// e-mail, Expo and outgoing HTTP are stubbed. No database, no network, no .env (dotenv is stubbed; run
// it from a folder without one). "Simultaneous" = several requests sent at once with Promise.all: they
// interleave at every await, exactly where a check-then-write race happens.
const path = require("path");
const http = require("http");
const Module = require("module");

const SERVER = path.resolve(process.argv[2] || path.join(__dirname, "..", ".."));
const reqS = Module.createRequire(path.join(SERVER, "server.js"));
process.env.JWT_SECRET = "test-only";
process.env.DISABLE_NOTIFICATION_PUSH = "true";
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
const destroyed = [];
const passThrough = () => (req, res, next) => next();
const multerLike = { single: passThrough, array: passThrough, fields: passThrough, any: passThrough, none: passThrough };
const cloudConfig = new Proxy(
  { cloudinary: { config: () => ({ cloud_name: "testcloud" }), uploader: { destroy: async (id) => { destroyed.push(id); return { result: "ok" }; } }, url: () => "" }, hasCloudinary: true, deleteFromCloudinary: async (id) => { destroyed.push(id); return {}; }, getCloudinaryUrl: () => "", storage: {} },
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
// ---------- aggregate interpreter (copied from tests/perf-server) ----------
// ---------- aggregate interpreter: $match, $unwind, $group ($push, $sum incl. $cond) ----------
const isOid = (v) => v != null && typeof v === "object" && v._bsontype === "ObjectId";
const norm = (v) => (isOid(v) ? String(v) : v instanceof Date ? v.getTime() : v);
const at = (doc, p) => p.split(".").reduce((o, k) => (o == null ? undefined : Array.isArray(o) ? o.map((x) => x?.[k]) : o[k]), doc);
const condOk = (val, cond) => {
  const vals = (Array.isArray(val) ? val.flat() : [val]).map(norm);
  if (cond && typeof cond === "object" && !isOid(cond) && !(cond instanceof Date)) {
    return Object.entries(cond).every(([op, arg]) => {
      if (op === "$gt") return vals.some((v) => v > norm(arg));
      // an offer's end date (fix/rewards-batch-a): { validUntil: { $not: { $lte: now } } }; null never compares, as in MongoDB
      if (op === "$lte") return vals.some((v) => v != null && v <= norm(arg));
      if (op === "$not") return !condOk(val, arg);
      if (op === "$ne") return !vals.includes(norm(arg));
      if (op === "$regex") return vals.some((v) => new RegExp(arg).test(v));
      throw new Error(`aggregate test: unsupported ${op}`);
    });
  }
  return vals.includes(norm(cond));
};
const evalExpr = (e, doc) => {
  if (typeof e === "string" && e.startsWith("$")) return at(doc, e.slice(1));
  if (e == null || typeof e !== "object" || isOid(e)) return e;
  if ("$cond" in e) return evalExpr(e.$cond[0], doc) ? evalExpr(e.$cond[1], doc) : evalExpr(e.$cond[2], doc);
  if ("$eq" in e) return norm(evalExpr(e.$eq[0], doc)) === norm(evalExpr(e.$eq[1], doc));
  if ("$ifNull" in e) { const v = evalExpr(e.$ifNull[0], doc); return v == null ? evalExpr(e.$ifNull[1], doc) : v; }
  if ("$substrCP" in e) { const [s, i, n] = e.$substrCP.map((x) => evalExpr(x, doc)); return String(s ?? "").substr(i, n); }
  const out = {}; for (const [k, v] of Object.entries(e)) out[k] = evalExpr(v, doc); return out;
};
const P = Object.getPrototypeOf(mongoose.connection.collection("__agg_probe"));
const aggCalls = [];
P.aggregate = function (pipeline) {
  aggCalls.push({ coll: this.collectionName || this.name, pipeline });
  let docs = (fake.STORE.get(this.collectionName || this.name) || []).map((d) => d);
  for (const stage of pipeline) {
    const [[op, arg]] = Object.entries(stage);
    if (op === "$match") docs = docs.filter((d) => Object.entries(arg).every(([k, c]) => condOk(at(d, k), c)));
    else if (op === "$unwind") { const f = arg.slice(1); docs = docs.flatMap((d) => (d[f] || []).map((x) => ({ ...d, [f]: x }))); }
    else if (op === "$group") {
      const groups = new Map();
      for (const d of docs) {
        const key = arg._id == null ? null : evalExpr(arg._id, d);
        const k = String(norm(key));
        if (!groups.has(k)) groups.set(k, { _id: key, _docs: [] });
        groups.get(k)._docs.push(d);
      }
      docs = [...groups.values()].map(({ _id, _docs }) => {
        const g = { _id };
        for (const [field, acc] of Object.entries(arg)) {
          if (field === "_id") continue;
          if (acc.$push) g[field] = _docs.map((d) => evalExpr(acc.$push, d));
          else if ("$sum" in acc) g[field] = _docs.reduce((s, d) => s + (Number(evalExpr(acc.$sum, d)) || 0), 0);
          else throw new Error("aggregate test: unsupported accumulator");
        }
        return g;
      });
    } else throw new Error(`aggregate test: unsupported stage ${op}`);
  }
  const c = { toArray: async () => docs, async *[Symbol.asyncIterator]() { for (const d of docs) yield d; }, close: async () => {} };
  for (const m of ["sort", "limit", "skip", "project", "batchSize", "maxTimeMS", "collation", "hint", "comment", "allowDiskUse"]) c[m] = () => c;
  return c;
};

const express = reqS("express");
const jwt = reqS("jsonwebtoken");
const coll = (name) => reqS(`./models/${name}`).collection.collectionName;
// models whose unique indexes the fake must know (loaded before seeding)
for (const m of ["User", "Offer", "PromoCode", "Reward", "RewardRedemption", "EngagementProfile", "PointsLedger", "RedemptionGuard", "Job", "JobApplication", "Notification", "University", "PendingScan", "DomainEvent"]) reqS(`./models/${m}`);

// ---------- app + leak scanner ----------
const HIDDEN = ["password", "webhookSecret", "wooConsumerKey", "wooConsumerSecret", "shopifyAccessToken", "pushTokens", "idCardFront", "idCardBack", "livePicture"];
const responses = [];
const keysIn = (v, out = new Set()) => { if (Array.isArray(v)) v.forEach((x) => keysIn(x, out)); else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) { out.add(k); keysIn(x, out); } return out; };
const app = express();
app.set("io", { to: () => ({ emit() {} }), emit() {} });
app.use(express.json());
app.use((req, res, next) => {
  const send = res.send.bind(res);
  res.send = (body) => {
    const text = Buffer.isBuffer(body) ? body.toString() : typeof body === "string" ? body : JSON.stringify(body);
    let keys = new Set();
    try { keys = keysIn(JSON.parse(text)); } catch {}
    const leaks = HIDDEN.filter((k) => keys.has(k));
    if (/\$2[ab]\$|ExponentPushToken\[/.test(text)) leaks.push("secret value");
    responses.push({ url: req.originalUrl, status: res.statusCode, leaks });
    return send(body);
  };
  next();
});
app.use("/api/offers", reqS("./routes/offer.routes"));
app.use("/api/brands", reqS("./routes/brands.routes"));
app.use("/api/promo-codes", reqS("./routes/promoCode.routes"));
app.use("/api/notification", reqS("./routes/notification.routes"));
process.env.JOB_REWARD_ANNOUNCEMENTS = "off"; // Drive notification batches directly below.
app.use("/api/admin/engagement", reqS("./routes/adminEngagement.routes"));
app.use("/api/engagement", reqS("./routes/engagement.routes"));
app.use("/api/jobs", reqS("./routes/jobs.routes"));

// ---------- seed ----------
const oid = () => new mongoose.Types.ObjectId();
const ids = {};
for (const k of ["A", "B", "S1", "S2", "S3", "S4", "admin", "E", "oA", "oB", "uni", "R1", "R2", "R3", "RC", "J1", "J2", "J3", "app1"]) ids[k] = oid();
const user = (id, role, name, extra = {}) => ({ _id: id, name, email: `${name}@test.local`, password: "$2a$04$seedhashseedhashseedhashseedhashseedhashseedhashseedha", role, status: "Verified", accountStatus: "active", brandApprovalStatus: role === "brand" ? "approved" : undefined, createdAt: new Date(), updatedAt: new Date(), ...extra });
fake.seed("universities", [{ _id: ids.uni, name: "SZABIST" }]);
fake.seed(coll("User"), [
  user(ids.A, "brand", "brandA", { brandName: "Alpha Cafe" }), user(ids.B, "brand", "brandB", { brandName: "Beta" }),
  user(ids.S1, "student", "sana", { rollNo: "21K-1", university: ids.uni, gender: "Female" }), user(ids.S2, "student", "taha", { rollNo: "21K-2", gender: "Male" }),
  user(ids.S3, "student", "umar"), user(ids.S4, "student", "zara"),
  user(ids.admin, "admin", "admin"), user(ids.E, "employee", "employer", { companyName: "Hire Co" }),
]);
const offer = (id, brand, title, extra = {}) => ({ _id: id, brand, title, discountPercentage: 20, category: "Cafe & Coffee", isOnline: true, isInStore: true, claimedBy: [ids.S1, ids.S2, ids.S3, ids.S4], redemptions: [], promoCodesGenerated: [], createdAt: new Date(), updatedAt: new Date(), ...extra });
const oldRedemption = { _id: oid(), student: ids.S2, billAmount: 1000, savedAmount: 200, redeemedAt: new Date(Date.now() - 40 * 864e5) };
fake.seed(coll("Offer"), [offer(ids.oA, ids.A, "Alpha 20%", { redemptions: [oldRedemption], image: "uploads/retired-alpha.jpg" }), offer(ids.oB, ids.B, "Beta deal", { image: "uploads/beta-offer.jpg" })]);
const promo = (code, extra = {}) => ({ _id: oid(), code, offer: ids.oA, student: ids.S1, brand: ids.A, discountPercentage: 20, offerTitle: "Alpha 20%", brandName: "Alpha Cafe", status: "active", externalProvider: "none", expiresAt: new Date(Date.now() + 864e5), maxUses: 1, usedCount: 0, createdAt: new Date(), ...extra });
fake.seed(coll("PromoCode"), [promo("ALPVERIFY1"), promo("ALPCONFIRM", { student: ids.S2 })]);
fake.seed(coll("Reward"), [
  { _id: ids.R1, title: "free coffee", costPoints: 100, active: true, perUserLimit: 1, stock: 5, brand: ids.A, kind: "voucher" },
  { _id: ids.R2, title: "free cake", costPoints: 100, active: true, perUserLimit: 1, stock: 10, brand: ids.A, kind: "voucher" },
  { _id: ids.R3, title: "big prize", costPoints: 200, active: true, perUserLimit: 0, stock: null, brand: ids.A, kind: "voucher" },
]);
fake.seed(coll("EngagementProfile"), [
  { _id: oid(), user: ids.S1, points: { balance: 150, lifetime: 500 } },
  { _id: oid(), user: ids.S2, points: { balance: 300, lifetime: 300 } },
  { _id: oid(), user: ids.S3, points: { balance: 300, lifetime: 300 } },
]);
fake.seed(coll("RewardRedemption"), [{ _id: ids.RC, user: ids.S4, reward: ids.R1, rewardBrand: ids.A, code: "TDC-USE-ONCE", costPoints: 100, status: "active", expiresAt: new Date(Date.now() + 864e5), snapshot: { title: "free coffee", brand: ids.A } }]);
fake.seed(coll("Job"), [
  { _id: ids.J1, title: "Remote designer", companyName: "Hire Co", location: "Remote", postedBy: ids.E, isExternal: false, source: "manual", active: true, type: "Full-time", createdAt: new Date() },
  { _id: ids.J2, title: "Berlin dev", companyName: "Imported GmbH", location: "Berlin, Germany", isExternal: true, source: "arbeitnow", active: true, type: "Full-time", createdAt: new Date() },
  { _id: ids.J3, title: "Karachi dev", companyName: "Imported PK", location: "Karachi", isExternal: true, source: "adzuna", active: true, type: "Full-time", createdAt: new Date() },
  { _id: oid(), title: "No location import", companyName: "Imported X", isExternal: true, source: "remotive", active: true, type: "Full-time", createdAt: new Date() },
  { _id: oid(), title: "Employer job, no location", companyName: "Hire Co", postedBy: ids.E, isExternal: false, source: "manual", active: true, type: "Full-time", createdAt: new Date() },
]);
fake.seed(coll("JobApplication"), [{ _id: ids.app1, jobId: ids.J1, userId: ids.S1, status: "pending", coverLetter: "hi", resumePublicId: "TDC_Job_Resumes/sana.pdf", appliedAt: new Date() }]);
const token = (who, role) => jwt.sign({ id: String(ids[who]), role }, "test-only", { expiresIn: "1h" });

// ---------- HTTP ----------
let PORT;
// a new reward needs its redeem method (feat/redeem-method): the one that matches its voucher type, unless a check sets it
const withRedeemMethod = (method, url, body) => (method === "POST" && /\/admin\/engagement\/rewards$/.test(url) && body && !("redeemMethod" in body)
  ? { ...body, redeemMethod: Number(body.voucher?.version) === 2 ? "qr" : "code" } : body);
function call(method, url, { body, tok } = {}) {
  body = withRedeemMethod(method, url, body);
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
const rows = (Model, f = () => true) => (fake.STORE.get(coll(Model)) || []).filter(f);
const same = (a, b) => String(a) === String(b);
const statuses = (rs) => rs.map((r) => r.status).sort().join(",");
const offerDoc = (id) => rows("Offer", (o) => same(o._id, id))[0];
// spends and awards (redeeming can complete a mission, which awards points)
const ledger = (who) => rows("PointsLedger", (l) => same(l.user, ids[who]));
const spends = (who, cost) => ledger(who).filter((l) => l.delta === -cost).length;
const ledgerSum = (who) => ledger(who).reduce((t, l) => t + l.delta, 0);
const balance = (who) => rows("EngagementProfile", (p) => same(p.user, ids[who]))[0].points.balance;

(async () => {
  const server = app.listen(0); PORT = server.address().port;
  const T = Object.fromEntries(["A", "B", "S1", "S2", "S3", "S4", "admin", "E"].map((k) => [k, token(k, k === "admin" ? "admin" : k === "E" ? "employee" : /^S/.test(k) ? "student" : "brand")]));

  console.log("── 1. ownership");
  let r = await call("POST", "/api/offers/redeem-payment", { tok: T.B, body: { offerId: String(ids.oA), userId: String(ids.S1), billAmount: 500 } });
  check("redeem-payment: another brand → 403", r.status === 403, `${r.status} ${r.json?.message}`);
  r = await call("POST", "/api/offers/redeem-payment", { tok: T.E, body: { offerId: String(ids.oA), userId: String(ids.S1), billAmount: 500 } });
  check("redeem-payment: an employer → 403", r.status === 403, r.status);
  r = await call("POST", "/api/offers/redeem-payment", { tok: T.S1, body: { offerId: String(ids.oA), userId: String(ids.S1), billAmount: 500 } });
  check("redeem-payment: a student → 403", r.status === 403, r.status);
  check("…nothing recorded", offerDoc(ids.oA).redemptions.length === 1);
  r = await call("POST", "/api/offers/scan-verify", { tok: T.S1, body: { offerId: String(ids.oA), studentId: String(ids.S2), name: "Somebody Else", email: "x@evil.test", brandId: String(ids.B), brandName: "Beta" } });
  check("scan-verify: the student and brand come from the login and the offer, not the body", r.status === 200 && r.json?.student?.studentId === String(ids.S1) && r.json.student.name === "sana" && r.json.student.email === "sana@test.local" && r.json.student.brandId === String(ids.A) && r.json.student.universityName === "SZABIST", JSON.stringify(r.json?.student || r.json));
  r = await call("POST", "/api/offers/scan-verify", { tok: T.A, body: { offerId: String(ids.oA) } });
  check("scan-verify: a brand account → 403", r.status === 403, r.status);
  r = await call("POST", "/api/offers/scan-verify", { body: { offerId: String(ids.oA) } });
  check("scan-verify: no login → refused", r.status === 401 || r.status === 403, r.status);
  r = await call("GET", "/api/offers/pending-scans", { tok: T.B });
  check("brand B doesn't see the scan made for brand A", r.status === 200 && JSON.stringify(r.json).indexOf(String(ids.S1)) === -1, r.text.slice(0, 120));
  r = await call("POST", "/api/offers/scan-processed", { tok: T.S2, body: { studentId: String(ids.S1) } });
  check("scan-processed: a student → 403", r.status === 403, r.status);
  r = await call("POST", "/api/offers/scan-processed", { tok: T.B, body: { studentId: String(ids.S1) } });
  check("scan-processed: another brand → not found, the scan stays pending", r.status === 404, r.status);
  r = await call("POST", "/api/offers/scan-processed", { tok: T.A, body: { studentId: String(ids.S1) } });
  check("scan-processed: the brand it was made for → 200", r.status === 200, r.status);
  r = await call("GET", `/api/offers/student/${ids.S2}`, { tok: T.S1 });
  check("student details: someone else's → 403", r.status === 403, r.status);
  r = await call("GET", `/api/offers/student/${ids.S1}`, { tok: T.S1 });
  check("student details: own → 200", r.status === 200 && r.json?.email === "sana@test.local", r.status);
  r = await call("GET", `/api/offers/student/${ids.S2}`, { tok: T.admin });
  check("student details: admin → 200", r.status === 200, r.status);
  r = await call("GET", `/api/brands/${ids.A}/offers/details`, { tok: T.S1 });
  check("brand offer details (who claimed, e-mails): a student → 403", r.status === 403, r.status);
  r = await call("GET", `/api/brands/${ids.A}/offers/details`, { tok: T.B });
  check("brand offer details: another brand → 403", r.status === 403, r.status);
  r = await call("GET", `/api/brands/${ids.A}/offers/details`, { tok: T.A });
  check("brand offer details: the brand itself → 200", r.status === 200, `${r.status} ${r.text.slice(0, 80)}`);
  r = await call("POST", "/api/notification/send", { tok: T.S1, body: { recipientId: String(ids.S2), title: "free money", description: "click" } });
  check("notification/send: a student → 403, nothing created", r.status === 403 && rows("Notification", (n) => String(n.title).includes("free money")).length === 0, r.status);
  r = await call("POST", "/api/notification/send", { tok: T.admin, body: { recipientId: String(ids.S2), title: "hello", description: "from tdc" } });
  check("notification/send: an admin → sent", (r.status === 200 || r.status === 201) && rows("Notification", (n) => String(n.title).includes("hello")).length === 1, r.status);

  console.log("── 2. promo codes: simultaneous verifications");
  let rs = await Promise.all([1, 2, 3].map(() => call("POST", "/api/promo-codes/verify", { tok: T.A, body: { promoCode: "ALPVERIFY1", offerId: String(ids.oA), billAmount: 1000 } })));
  check("3 simultaneous /verify of one code → one 200, the others refused", rs.filter((x) => x.status === 200).length === 1 && rs.filter((x) => x.status === 409 || x.status === 400).length === 2, statuses(rs));
  check("…exactly one redemption written for it", offerDoc(ids.oA).redemptions.filter((x) => x.promoCode === "ALPVERIFY1").length === 1);
  rs = await Promise.all([1, 2].map(() => call("POST", "/api/promo-codes/confirm-redemption", { tok: T.A, body: { promoCode: "ALPCONFIRM", offerId: String(ids.oA), billAmount: 800 } })));
  check("2 simultaneous /confirm-redemption → one 200, one refused", rs.filter((x) => x.status === 200).length === 1 && rs.filter((x) => x.status === 409 || x.status === 400).length === 1, statuses(rs));
  check("…exactly one redemption written for it", offerDoc(ids.oA).redemptions.filter((x) => x.promoCode === "ALPCONFIRM").length === 1);

  console.log("── 3. redeem-payment: the 2-a-day cap under simultaneous scans");
  const before = offerDoc(ids.oA).redemptions.length;
  rs = await Promise.all([1, 2, 3, 4].map(() => call("POST", "/api/offers/redeem-payment", { tok: T.A, body: { offerId: String(ids.oA), userId: String(ids.S3), billAmount: 500 } })));
  check("4 simultaneous scans for one student → 2 accepted, 2 refused", rs.filter((x) => x.status === 200).length === 2 && rs.filter((x) => x.status === 400).length === 2, statuses(rs));
  check("…2 redemptions recorded for that student today", offerDoc(ids.oA).redemptions.filter((x) => same(x.student, ids.S3)).length === 2);
  rs = await Promise.all([call("POST", "/api/offers/redeem-payment", { tok: T.A, body: { offerId: String(ids.oA), userId: String(ids.S4), billAmount: 300 } }), call("POST", "/api/offers/redeem-payment", { tok: T.admin, body: { offerId: String(ids.oA), userId: String(ids.S2), billAmount: 400 } })]);
  check("two students at the same moment (brand and admin) → both recorded, none lost", rs.every((x) => x.status === 200) && offerDoc(ids.oA).redemptions.length === before + 4, `${statuses(rs)} ${offerDoc(ids.oA).redemptions.length - before}`);
  check("S3 used it twice → their claim is removed", !offerDoc(ids.oA).claimedBy.some((x) => same(x, ids.S3)));

  console.log("── 4. rewards: points spent once");
  rs = await Promise.all([1, 2].map(() => call("POST", `/api/engagement/rewards/${ids.R1}/redeem`, { tok: T.S1 })));
  check("/rewards: 2 simultaneous redeems, 150 points, cost 100 → one code", rs.filter((x) => x.status === 201).length === 1 && rows("RewardRedemption", (x) => same(x.user, ids.S1)).length === 1, statuses(rs));
  check("…100 spent once (balance = 150 + ledger)", spends("S1", 100) === 1 && balance("S1") === 150 + ledgerSum("S1"), String(balance("S1")));
  rs = await Promise.all([1, 2, 3].map(() => call("POST", `/api/engagement/rewards/${ids.R2}/redeem`, { tok: T.S2 })));
  check("/engagement: per-user limit 1 under 3 simultaneous redeems → one code", rs.filter((x) => x.status === 201).length === 1 && rows("RewardRedemption", (x) => same(x.user, ids.S2) && same(x.reward, ids.R2)).length === 1, statuses(rs));
  check("…100 points spent once (balance = 300 + ledger), stock 10 → 9", spends("S2", 100) === 1 && balance("S2") === 300 + ledgerSum("S2") && rows("Reward", (x) => same(x._id, ids.R2))[0].stock === 9, `${balance("S2")} ${rows("Reward", (x) => same(x._id, ids.R2))[0].stock}`);
  rs = await Promise.all([1, 2].map(() => call("POST", `/api/engagement/rewards/${ids.R3}/redeem`, { tok: T.S3 })));
  check("/engagement: 300 points, cost 200, 2 simultaneous → one code, 200 spent once", rs.filter((x) => x.status === 201).length === 1 && spends("S3", 200) === 1 && balance("S3") === 300 + ledgerSum("S3") && rows("RewardRedemption", (x) => same(x.user, ids.S3)).length === 1, `${statuses(rs)} ${balance("S3")}`);
  rs = await Promise.all([1, 2].map(() => call("POST", `/api/engagement/brand/redemptions/${ids.RC}/use`, { tok: T.A })));
  check("brand 'use' tapped twice at once → one ok, one refused", rs.filter((x) => x.status === 200).length === 1 && rs.filter((x) => x.status === 400).length === 1 && rows("RewardRedemption", (x) => same(x._id, ids.RC))[0].status === "used", statuses(rs));

  const usedNotices = rows("Notification", note =>
    note.metadata?.event === "points_reward_used" && same(note.metadata.params?.usedRedemptionId, ids.RC));
  check("using a reward twice sends one confirmation to the student who owns the code",
    usedNotices.length === 1 && same(usedNotices[0].recipient, ids.S4) &&
    usedNotices[0].metadata.route === "Rewards" &&
    /Alpha Cafe/.test(usedNotices[0].description) && !usedNotices[0].description.includes("TDC-USE-ONCE"));

  const rewardAdmin = "/api/admin/engagement";
  const students = await call("GET", `${rewardAdmin}/reward-students?q=sana`, { tok: T.admin });
  const forbiddenPicker = await call("GET", `${rewardAdmin}/reward-students?q=sana`, { tok: T.S1 });
  check("student picker is admin-only and returns just the matching student labels",
    students.status === 200 && students.json?.some?.(u => same(u._id, ids.S1) && !u.email) &&
    forbiddenPicker.status === 403, statuses([students, forbiddenPicker]));
  const rewardDetails = { title: "Personal reward", costPoints: 10, active: true, stock: 3, perUserLimit: 1 };
  const invalidCost = await call("POST", `${rewardAdmin}/rewards`, { tok: T.admin, body: { ...rewardDetails, costPoints: 0 } });
  const invalidRecipient = await call("POST", `${rewardAdmin}/rewards`, {
    tok: T.admin, body: { ...rewardDetails, recipientStudent: String(ids.A) },
  });
  const created = await call("POST", `${rewardAdmin}/rewards`, {
    tok: T.admin, body: { ...rewardDetails, recipientStudent: String(ids.S4), brand: String(ids.A) },
  });
  check("admin creates a brand reward for a student, rejects zero points and a non-student recipient",
    created.status === 201 && invalidCost.status === 400 && invalidRecipient.status === 400, statuses([created, invalidCost, invalidRecipient]));
  const personalReward = created.json?._id;
  const generalReward = oid();
  const unusableReward = oid();
  fake.seed(coll("Reward"), [
    { _id: generalReward, title: "General reward", costPoints: 10, active: true, stock: null },
    { _id: unusableReward, title: "Invalid points reward", costPoints: 0, active: true, stock: 2 },
  ]);
  for (const base of ["/api/engagement/rewards"]) { // /api/rewards (the unused copy) was removed in fix/rewards-batch-a
    const other = await call("GET", base, { tok: T.S1 });
    const target = await call("GET", base, { tok: T.S4 });
    const byId = (result, id) => result.json?.find?.(item => same(item._id, id));
    const personal = byId(target, personalReward);
    check(`${base}: only the selected student sees the personal reward, both see general`,
      other.status === 200 && target.status === 200 && !byId(other, personalReward) &&
      byId(other, generalReward) && byId(target, generalReward) && personal?.personal === true &&
      !Object.hasOwn(personal, "recipientStudent") && !byId(target, unusableReward), statuses([other, target]));
    const denied = await call("POST", `${base}/${personalReward}/redeem`, { tok: T.S1 });
    check(`${base}: a different student cannot redeem a personal reward`, denied.status === 404, denied.text);
  }
  const claimed = await call("POST", `/api/engagement/rewards/${personalReward}/redeem`, { tok: T.S4 });
  const after = await call("GET", "/api/engagement/rewards", { tok: T.S4 });
  const listed = after.json?.find?.(item => same(item._id, personalReward));
  check("personal reward shows remaining stock and disables redemption at the limit",
    claimed.status === 201 && listed?.stockLeft === 2 && listed?.canRedeem === false && listed?.userRedeemed === 1, claimed.text);

  const issuedCode = claimed.json?.redemption?.code;
  const edit = await call("PUT", `${rewardAdmin}/rewards/${personalReward}`, { tok: T.admin, body: { brand: String(ids.B) } });
  const originalBrand = await call("POST", "/api/engagement/brand/redemptions/lookup", { tok: T.A, body: { code: issuedCode } });
  const otherBrand = await call("POST", "/api/engagement/brand/redemptions/lookup", { tok: T.B, body: { code: issuedCode } });
  check("the issued reward code stays assigned to the original brand after editing the reward",
    edit.status === 200 && originalBrand.status === 200 && originalBrand.json?.valid && otherBrand.status === 403, statuses([edit, originalBrand, otherBrand]));

  const rewardAnnouncements = reqS("./services/engagement/rewardAnnouncements");
  const inboxFor = (id) => rows("Notification", note =>
    note.metadata?.event === "reward_available" && same(note.metadata.params?.rewardId, id));
  await rewardAnnouncements.processBatch();
  const personalNotices = inboxFor(personalReward);
  check("personal reward announcement goes only to the selected student",
    personalNotices.length === 1 && same(personalNotices[0].recipient, ids.S4) &&
    personalNotices[0].metadata.route === "Rewards");

  const draft = await call("POST", `${rewardAdmin}/rewards`, {
    tok: T.admin, body: { ...rewardDetails, title: "General campus reward", active: false, brands: [String(ids.A)] }, // new rewards name their brands (feat/brand-privacy)
  });
  const draftId = draft.json?._id;
  check("a draft reward sends no announcement", draft.status === 201 &&
    !(await rewardAnnouncements.processBatch()) && inboxFor(draftId).length === 0);
  const published = await call("PUT", `${rewardAdmin}/rewards/${draftId}`, { tok: T.admin, body: { active: true } });
  await rewardAnnouncements.processBatch();
  const audience = inboxFor(draftId).map(note => String(note.recipient)).sort();
  check("publishing a general reward announces to all students and excludes other roles",
    published.status === 200 && audience.join(",") === [ids.S1, ids.S2, ids.S3, ids.S4].map(String).sort().join(","));
  await reqS("./models/Reward").updateOne({ _id: draftId }, { $set: { "announcement.status": "queued", "announcement.afterStudent": null } });
  await rewardAnnouncements.processBatch();
  check("restarting a reward announcement batch does not duplicate inbox messages", inboxFor(draftId).length === 4);

  const approvedUni = oid();
  const secondUni = oid();
  fake.seed("universities", [
    { _id: approvedUni, name: "City University", status: "approved" },
    { _id: secondUni, name: "Second University", status: "approved" },
  ]);
  const Student = reqS("./models/User");
  await Student.updateOne({ _id: ids.S1 }, { $set: { university: approvedUni, city: " Karachi " } });
  await Student.updateOne({ _id: ids.S2 }, { $set: { university: secondUni, city: "KARACHI" } });
  await Student.updateOne({ _id: ids.S3 }, { $set: { university: approvedUni, city: "Lahore" } });
  await Student.updateOne({ _id: ids.S4 }, { $set: { city: "Karachi" } });
  const campusAudience = { students: [ids.S1, ids.S2, ids.S3, ids.S4].map(String), universities: [approvedUni, secondUni].map(String), cities: ["karachi"] };
  const campaign = {
    title: "Free campus discount", brand: String(ids.A), audience: campusAudience,
    claimMode: "free", costPoints: 0, benefit: { kind: "percent", value: 25 }, stock: 2, perUserLimit: 1,
  };
  const preview = await call("POST", `${rewardAdmin}/reward-audience/preview`, { tok: T.admin, body: { audience: campusAudience } });
  const invalidBenefit = await call("POST", `${rewardAdmin}/rewards`, { tok: T.admin, body: { ...campaign, benefit: { kind: "percent", value: 101 } } });
  const campusReward = await call("POST", `${rewardAdmin}/rewards`, { tok: T.admin, body: campaign });
  const campusId = campusReward.json?._id;
  check("admin can preview and create a free percentage reward for the intersection of students, universities and city",
    preview.status === 200 && preview.json.count === 2 && campusReward.status === 201 && invalidBenefit.status === 400,
    statuses([preview, campusReward, invalidBenefit]) + " " + JSON.stringify(preview.json));
  await rewardAnnouncements.processBatch();
  const campusRecipients = inboxFor(campusId).map(note => String(note.recipient)).sort();
  check("the reward announcement reaches the same two eligible students",
    campusRecipients.join(",") === [ids.S1, ids.S2].map(String).sort().join(","));
  const eligibleList = await call("GET", "/api/engagement/rewards", { tok: T.S2 });
  const ineligibleList = await call("GET", "/api/engagement/rewards", { tok: T.S4 });
  const wrongCity = await call("POST", `/api/engagement/rewards/${campusId}/redeem`, { tok: T.S3 });
  const wrongUniversity = await call("POST", `/api/engagement/rewards/${campusId}/redeem`, { tok: T.S4 });
  check("catalog and both claim endpoints apply university and city eligibility",
    eligibleList.json.some(item => item._id === campusId && item.claimMode === "free" && item.benefit.value === 25 && !item.audience) &&
    !ineligibleList.json.some(item => item._id === campusId) && wrongCity.status === 404 && wrongUniversity.status === 404);
  const pointsBefore = balance("S1");
  const free = await call("POST", `/api/engagement/rewards/${campusId}/redeem`, { tok: T.S1 });
  const freeAgain = await call("POST", `/api/engagement/rewards/${campusId}/redeem`, { tok: T.S1 });
  const freeLegacy = await call("POST", `/api/engagement/rewards/${campusId}/redeem`, { tok: T.S2 });
  check("free claims issue real codes, decrement stock once, enforce per-student limits and leave points alone",
    free.status === 201 && freeAgain.status === 409 && freeLegacy.status === 201 && balance("S1") === pointsBefore &&
    rows("Reward", item => same(item._id, campusId))[0]?.stock === 0, statuses([free, freeAgain, freeLegacy]));
  await call("PUT", `${rewardAdmin}/rewards/${campusId}`, { tok: T.admin, body: { benefit: { kind: "percent", value: 10 } } });
  const freeCode = free.json?.redemption;
  const venueCode = await call("POST", "/api/engagement/brand/redemptions/lookup", { tok: T.A, body: { code: freeCode?.code } });
  const noBill = await call("POST", `/api/engagement/brand/redemptions/${freeCode?._id}/use`, { tok: T.A, body: {} });
  const bill = await call("POST", `/api/engagement/brand/redemptions/${freeCode?._id}/use`, { tok: T.A, body: { billAmount: 101.11 } });
  check("brand uses the percentage printed on the issued code and stores the rounded PKR bill",
    venueCode.json?.redemption?.reward?.benefit?.value === 25 && noBill.status === 400 && bill.status === 200 &&
    bill.json?.redemption?.bill?.discountAmount === 25.28 && bill.json?.redemption?.bill?.amountDue === 75.83,
    statuses([venueCode, noBill, bill]) + " " + JSON.stringify(bill.json));
  const { billDiscount } = reqS("./services/engagement/rewardRules");
  check("fixed discount is capped at the bill and a free item needs no bill",
    billDiscount({ kind: "amount", value: 200 }, 150.5).amountDue === 0 && billDiscount({ kind: "item", item: "Coffee" }) === null);
  await Student.updateOne({ _id: ids.S1 }, { $set: { university: ids.uni }, $unset: { city: 1 } });
  await Student.updateMany({ _id: { $in: [ids.S2, ids.S3, ids.S4] } }, { $unset: { city: 1, university: 1 } });

  console.log("── 5. a new offer archives the old one");
  const revBefore = (await call("GET", "/api/offers/admin/brands-revenue", { tok: T.admin })).json?.summary;
  const savBefore = (await call("GET", "/api/offers/my-total-savings", { tok: T.S3 })).json;
  r = await call("POST", "/api/offers", { tok: T.A, body: { title: "Alpha 30%", description: "new", discountPercentage: 30, category: "Cafe & Coffee", isOnline: "true", isInStore: "true" } });
  const newOffer = rows("Offer", (o) => same(o.brand, ids.A) && o.title === "Alpha 30%")[0];
  check("POST /offers → 200/201, new offer active", (r.status === 200 || r.status === 201) && newOffer && newOffer.status !== "archived", `${r.status} ${r.text.slice(0, 80)}`);
  const old = offerDoc(ids.oA);
  check("old offer kept, archived, with all its redemptions", old && old.status === "archived" && old.archivedAt && old.redemptions.length >= 7, `${old?.status} ${old?.redemptions?.length}`);
  r = await call("GET", "/api/offers/summary", { tok: T.S1 });
  const summaryIds = Object.values(r.json || {}).flat().map((o) => String(o._id));
  check("students' summary: archived offer gone, new one there", r.status === 200 && !summaryIds.includes(String(ids.oA)) && summaryIds.includes(String(newOffer._id)), summaryIds.join(","));
  r = await call("GET", `/api/offers/brand/${ids.A}`, { tok: T.S1 });
  check("a brand's offers for students: only the active one", r.status === 200 && JSON.stringify(r.json).includes(String(newOffer._id)) && !JSON.stringify(r.json).includes(String(ids.oA)), r.status);
  r = await call("GET", "/api/offers/claimed", { tok: T.S1 });
  check("student's claimed list: archived offer gone", r.status === 200 && !JSON.stringify(r.json).includes(String(ids.oA)), r.status);
  r = await call("POST", `/api/offers/claim/${ids.oA}`, { tok: T.S2 });
  check("claim an archived offer → 410", r.status === 410, r.status);
  r = await call("POST", "/api/promo-codes/generate", { tok: T.S2, body: { offerId: String(ids.oA) } });
  check("promo code for an archived offer → 410", r.status === 410, r.status);
  r = await call("POST", "/api/offers/redeem-payment", { tok: T.A, body: { offerId: String(ids.oA), userId: String(ids.S2), billAmount: 100 } });
  check("redeem-payment on an archived offer → 410", r.status === 410, r.status);
  r = await call("GET", "/api/offers/my-offers", { tok: T.A });
  check("brand's my-offers: only the active one (what it scans with)", r.status === 200 && JSON.stringify(r.json).includes(String(newOffer._id)) && !JSON.stringify(r.json).includes(String(ids.oA)), r.status);
  const revAfter = (await call("GET", "/api/offers/admin/brands-revenue", { tok: T.admin })).json?.summary;
  check("revenue page totals unchanged (archived offer still counted)", ["totalRevenue", "totalBill", "totalSaved", "totalRedemptions", "uniqueStudents"].every((k) => revAfter?.[k] === revBefore?.[k]), `${JSON.stringify(revBefore)} → ${JSON.stringify(revAfter)}`);
  const savAfter = (await call("GET", "/api/offers/my-total-savings", { tok: T.S3 })).json;
  check("student's total savings unchanged", JSON.stringify(savAfter) === JSON.stringify(savBefore) && savAfter.redemptionCount === 2, `${JSON.stringify(savBefore)} → ${JSON.stringify(savAfter)}`);
  r = await call("GET", `/api/offers/brand/${ids.A}/redemptions`, { tok: T.A });
  check("brand's redemption history still includes the archived offer's", r.status === 200 && (r.json?.data?.qrRedemptions?.length || r.json?.qrRedemptions?.length || JSON.stringify(r.json).split("studentName").length - 1) >= 7, r.text.slice(0, 120));

  console.log("── 6. startup clean-up: imported jobs only, archived");
  const jobsBefore = rows("Job").length;
  const { archiveForeignImportedJobs } = reqS("./services/jobArchive");
  const out = await archiveForeignImportedJobs();
  const job = (id) => rows("Job", (j) => same(j._id, id))[0];
  check("nothing deleted", rows("Job").length === jobsBefore, `${jobsBefore} → ${rows("Job").length}`);
  check("imported Berlin job archived (active false, reason outside-pakistan)", job(ids.J2).active === false && job(ids.J2).archivedAt && job(ids.J2).archivedReason === "outside-pakistan");
  check("imported Karachi job untouched", job(ids.J3).active === true && !job(ids.J3).archivedAt);
  check("employer's 'Remote' job and employer job without location untouched", job(ids.J1).active === true && !job(ids.J1).archivedAt && rows("Job", (j) => j.title === "Employer job, no location")[0].active === true);
  check("imported job without a location archived (imported only)", rows("Job", (j) => j.title === "No location import")[0].archivedAt != null);
  check("counts reported", out.archived === 2 && out.checked === 3, JSON.stringify(out));
  check("running it again changes nothing", (await archiveForeignImportedJobs()).archived === 0);

  console.log("── 7. deleting a job archives it");
  r = await call("DELETE", `/api/jobs/delete/${ids.J1}`, { tok: T.E });
  check("employer deletes their job → 200, same reply", r.status === 200 && r.json?.message === "Job deleted successfully", r.status);
  check("job kept, archived (reason deleted, by the employer)", job(ids.J1) && job(ids.J1).active === false && job(ids.J1).archivedReason === "deleted" && same(job(ids.J1).archivedBy, ids.E));
  check("its application kept, resume file not deleted", rows("JobApplication", (a) => same(a._id, ids.app1)).length === 1 && destroyed.length === 0, destroyed.join());
  r = await call("GET", "/api/jobs/my-jobs", { tok: T.E });
  check("employer's job list leaves it out", r.status === 200 && !JSON.stringify(r.json).includes(String(ids.J1)), r.status);
  r = await call("GET", `/api/jobs/public/job/${ids.J1}`);
  check("public job page → 404", r.status === 404, r.status);
  r = await call("PUT", `/api/jobs/update/${ids.J1}`, { tok: T.E, body: { title: "x" } });
  check("editing it → 410", r.status === 410, r.status);
  r = await call("DELETE", `/api/jobs/delete/${ids.J3}`, { tok: T.E });
  check("another employer's / imported job → 403", r.status === 403, r.status);

  const thirdBrand = oid();
  const excludedBrand = oid();
  fake.seed(coll("User"), [user(thirdBrand, "brand", "thirdbrand"), user(excludedBrand, "brand", "excludedbrand")]);
  ids.thirdBrand = thirdBrand;
  ids.excludedBrand = excludedBrand;
  const thirdToken = token("thirdBrand", "brand");
  const excludedToken = token("excludedBrand", "brand");
  const multi = {
    title: "Three-brand minimum-spend reward", active: true, claimMode: "free", costPoints: 0, stock: 4,
    brands: [ids.A, ids.B, thirdBrand].map(String),
    benefit: { kind: "percent", value: 20, minBillAmount: 1000, maxDiscountAmount: 500 },
  };
  const limited = await call("POST", `${rewardAdmin}/rewards`, { tok: T.admin, body: multi });
  const badCap = await call("POST", `${rewardAdmin}/rewards`, {
    tok: T.admin, body: { ...multi, benefit: { ...multi.benefit, minBillAmount: -1 } },
  });
  const wrongRole = await call("POST", `${rewardAdmin}/rewards`, {
    tok: T.admin, body: { ...multi, brands: [String(ids.S2)] },
  });
  check("admin can select three brands and a positive minimum bill, and invalid values are rejected",
    limited.status === 201 && limited.json.brands.length === 3 && badCap.status === 400 && wrongRole.status === 400,
    statuses([limited, badCap, wrongRole]));
  const limitedId = limited.json?._id;
  const limitedClaim = await call("POST", `/api/engagement/rewards/${limitedId}/redeem`, { tok: T.S2 });
  const limitedCode = limitedClaim.json?.redemption?.code;
  const lookupAt = t => call("POST", "/api/engagement/brand/redemptions/lookup", { tok: t, body: { code: limitedCode } });
  const limitedLookups = await Promise.all([T.A, T.B, thirdToken, excludedToken].map(lookupAt));
  check("all three selected brands can verify the issued code, other brands cannot",
    limitedLookups.slice(0, 3).every(out => out.status === 200 && out.json.valid &&
      out.json.redemption.reward.benefit.minBillAmount === 1000) && limitedLookups[3].status === 403, statuses(limitedLookups));
  const widen = await call("PUT", `${rewardAdmin}/rewards/${limitedId}`, {
    tok: T.admin, body: { brands: [], benefit: { ...multi.benefit, minBillAmount: 4000, maxDiscountAmount: 900 } },
  });
  check("a reward with brands can no longer be widened to all brands (feat/brand-privacy)",
    widen.status === 400 && widen.json?.code === "BRANDS_REQUIRED", `${widen.status} ${widen.json?.message}`);
  // a reward saved for all brands before that rule (still live) keeps the old behaviour: make this one platform-wide in
  // the store, as such a reward is, and check the old rules still hold for it
  await reqS("./models/Reward").updateOne({ _id: limitedId }, { $set: { brands: [], benefit: { ...multi.benefit, minBillAmount: 4000, maxDiscountAmount: 900 } } });
  const outsideHistory = await call("GET", "/api/engagement/brand/redemptions", { tok: excludedToken });
  check("changing the offer to all brands cannot expose the earlier restricted code in history",
    outsideHistory.status === 200 && !outsideHistory.json.items.some(item => item.code === limitedCode));
  const belowMinimum = await call("POST", `/api/engagement/brand/redemptions/${limitedClaim.json.redemption._id}/use`, {
    tok: T.B, body: { billAmount: 999.99 },
  });
  check("a bill below the issued minimum leaves the reward code usable",
    belowMinimum.status === 400 && belowMinimum.json.code === "BELOW_MINIMUM_BILL", belowMinimum.text);
  const useLimited = await call("POST", `/api/engagement/brand/redemptions/${limitedClaim.json.redemption._id}/use`, {
    tok: T.B, body: { billAmount: 4000 },
  });
  check("20% with a PKR 1,000 minimum caps savings at PKR 500 on a PKR 4,000 bill, even after editing the reward",
    useLimited.status === 200 && useLimited.json.redemption.bill.discountAmount === 500 &&
    useLimited.json.redemption.bill.amountDue === 3500, useLimited.text);
  const useAgain = await call("POST", `/api/engagement/brand/redemptions/${limitedClaim.json.redemption._id}/use`, {
    tok: T.A, body: { billAmount: 4000 },
  });
  check("using the code at one selected brand prevents reuse at another", useAgain.status === 400);
  const generalClaim = await call("POST", `/api/engagement/rewards/${limitedId}/redeem`, { tok: T.S3 });
  const generalLookup = await call("POST", "/api/engagement/brand/redemptions/lookup", {
    tok: excludedToken, body: { code: generalClaim.json?.redemption?.code },
  });
  check("a newly issued all-brand code is accepted by a brand outside the old selection",
    generalClaim.status === 201 && generalLookup.status === 200 && generalLookup.json.valid &&
    generalLookup.json.redemption.reward.benefit.minBillAmount === 4000, statuses([generalClaim, generalLookup]));

  const perBrand = await call("POST", `${rewardAdmin}/rewards`, {
    tok: T.admin, body: { ...multi, redemptionMode: "per_brand", audience: { genders: ["Female"] } },
  });
  const perBrandId = perBrand.json?._id;
  const claimAt = (student, brand, legacy = false) => call("POST", `/api/${legacy ? "" : "engagement/"}rewards/${perBrandId}/redeem`,
    { tok: student, body: { brandId: String(brand) } });
  const eligibleGender = await call("POST", `${rewardAdmin}/reward-audience/preview`, { tok: T.admin, body: { audience: { genders: ["Female"] } } });
  const blockedGender = await claimAt(T.S2, ids.A);
  const blockedBrand = await claimAt(T.S1, excludedBrand);
  check("gender targeting applies to audience preview and claim, and an unselected brand is refused",
    perBrand.status === 201 && eligibleGender.json.count === 1 && blockedGender.status === 404 && blockedBrand.status === 400,
    statuses([perBrand, eligibleGender, blockedGender, blockedBrand]));
  const sameBrand = await Promise.all([claimAt(T.S1, ids.A), claimAt(T.S1, ids.A, true)]);
  const successfulClaims = sameBrand.filter(item => item.json?.ok);
  const firstCode = successfulClaims[0]?.json.redemption;
  check("only one brand-specific claim succeeds across both claim routes", successfulClaims.length === 1, statuses(sameBrand));
  const crossBrand = await call("POST", "/api/engagement/brand/redemptions/lookup", { tok: T.B, body: { code: firstCode?.code } });
  const firstUse = await call("POST", `/api/engagement/brand/redemptions/${firstCode?._id}/use`, { tok: T.A, body: { billAmount: 1000 } });
  const nextBrand = await claimAt(T.S1, ids.B);
  const listing = await call("GET", "/api/engagement/rewards", { tok: T.S1 });
  const remaining = listing.json?.find?.(item => same(item._id, perBrandId));
  check("the brand picker receives active offer images and ignores archived artwork",
    remaining?.brands.find((brand) => same(brand._id, ids.B))?.offerImage === "uploads/beta-offer.jpg"
    && !remaining?.brands.find((brand) => same(brand._id, ids.A))?.offerImage);
  check("using the first code leaves the other selected brands available and returns their claim status",
    crossBrand.status === 403 && firstUse.status === 200 && nextBrand.status === 201 && nextBrand.json.redemption.code !== firstCode.code &&
    remaining?.canRedeem && remaining.brands.filter(brand => brand.claimed).length === 2,
    statuses([crossBrand, firstUse, nextBrand, listing]));

  const custom = await call("POST", `${rewardAdmin}/rewards`, {
    tok: T.admin, body: { ...multi, redemptionMode: "per_brand", brandTerms: [
      { brand: String(ids.A), stock: 1, perUserLimit: 2, terms: "Dine-in only",
        benefit: { kind: "percent", value: 50, minBillAmount: 1000, maxDiscountAmount: 350 } },
      { brand: String(ids.B), stock: 2, benefit: { kind: "percent", value: 10 } },
    ] },
  });
  const customId = custom.json?._id;
  const claimCustom = (student, brand) => call("POST", `/api/engagement/rewards/${customId}/redeem`, { tok: student, body: { brandId: String(brand) } });
  const competitors = await Promise.all([claimCustom(T.S1, ids.A), claimCustom(T.S2, ids.A)]);
  const win = competitors.findIndex(item => item.status === 201);
  check("per-brand stock admits only one concurrent claim and another brand remains available",
    custom.status === 201 && competitors.filter(item => item.status === 201).length === 1 &&
    competitors.some(item => item.json.code === "BRAND_STOCK_UNAVAILABLE") && (await claimCustom(T.S3, ids.B)).status === 201,
    statuses([custom, ...competitors]));
  if (win >= 0) {
    const issued = competitors[win].json.redemption;
    const customLookup = await call("POST", "/api/engagement/brand/redemptions/lookup", { tok: T.A, body: { code: issued.code } });
    check("the issued code snapshots that brand's discount, minimum, cap and additional terms",
      customLookup.json.redemption?.reward?.terms === "Dine-in only" &&
      customLookup.json.redemption?.reward?.benefit?.maxDiscountAmount === 350 &&
      customLookup.json.redemption?.reward?.benefit?.minBillAmount === 1000);
    await reqS("./models/RewardRedemption").updateOne({ _id: issued._id }, { $set: { expiresAt: new Date(0) } });
    const reused = await claimCustom(win === 0 ? T.S2 : T.S1, ids.A);
    const applied = await call("POST", `/api/engagement/brand/redemptions/${reused.json?.redemption?._id}/use`, { tok: T.A, body: { billAmount: 2000 } });
    check("expiry returns brand stock and the next redemption applies the brand cap",
      reused.status === 201 && applied.json.redemption?.bill?.discountAmount === 350, statuses([reused, applied]));
  }

  const branch = oid();
  fake.seed("branches", [{ _id: branch, brand: ids.A, name: "Main counter" }]);
  await reqS("./models/User").updateMany({ _id: { $in: [ids.S1, ids.S3] } }, { $set: { university: approvedUni } });
  const voucherPayload = { title: "Single-brand voucher", active: true, brands: [String(ids.A)], claimMode: "free", costPoints: 0,
    benefit: { kind: "percent", value: 50, minBillAmount: 1000 }, validDays: 7,
    voucher: { totalStock: 2, dailyCap: 1, universityStock: [{ university: String(approvedUni), stock: 2 }], branchIds: [String(branch)], dineInOnly: true } };
  const voucher = await call("POST", `${rewardAdmin}/rewards`, { tok: T.admin, body: voucherPayload });
  const voucherId = voucher.json?._id;
  const voucherClaim = tok => call("POST", `/api/engagement/rewards/${voucherId}/redeem`, { tok });
  const noAllocation = await voucherClaim(T.S2);
  const winner = await voucherClaim(T.S1);
  const daily = await voucherClaim(T.S3);
  check("brand voucher uses the default cap and enforces university allocation and daily claims",
    voucher.status === 201 && voucher.json.benefit.maxDiscountAmount === 1000 &&
    noAllocation.status === 403 && winner.status === 201 && daily.json.code === "BRAND_STOCK_UNAVAILABLE",
    statuses([voucher, noAllocation, winner, daily]));
  if (winner.json.redemption) {
    const { _id, code } = winner.json.redemption;
    const voucherLookup = await call("POST", "/api/engagement/brand/redemptions/lookup", { tok: T.A, body: { code } });
    const useVoucher = body => call("POST", `/api/engagement/brand/redemptions/${_id}/use`, { tok: T.A, body });
    const bill = { billAmount: 4000, branchId: String(branch), dineIn: true };
    const badBranch = await useVoucher({ ...bill, branchId: String(oid()) });
    const takeout = await useVoucher({ ...bill, dineIn: false });
    await call("PUT", `${rewardAdmin}/rewards/${voucherId}`, { tok: T.admin, body: { active: false } });
    const paused = await useVoucher(bill);
    await call("PUT", `${rewardAdmin}/rewards/${voucherId}`, { tok: T.admin, body: { active: true } });
    const applied = await useVoucher(bill);
    check("voucher verification checks branch, dine-in and live pause before applying its capped discount",
      voucherLookup.json.redemption?.reward?.voucher?.branches?.[0]?.name === "Main counter" &&
      badBranch.status === 400 && takeout.status === 400 && /paused/.test(paused.json.message) &&
      applied.json.redemption?.bill?.discountAmount === 1000, statuses([voucherLookup, badBranch, takeout, paused, applied]));
  }
  const { canRedeemVoucher } = reqS("./services/engagement/brandVoucher");
  const hours = { weekdays: [4], startTime: "12:00", endTime: "15:00" };
  check("redemption days and hours use Pakistan time and exclude the closing minute",
    canRedeemVoucher(hours, true, {}, new Date("2026-12-10T07:00:00Z")) === null &&
    !!canRedeemVoucher(hours, true, {}, new Date("2026-12-10T10:00:00Z")) &&
    !!canRedeemVoucher(hours, true, {}, new Date("2026-12-11T07:30:00Z")));

  const qrVoucher = await call("POST", `${rewardAdmin}/rewards`, { tok: T.admin, body: {
    ...voucherPayload, title: "QR campus drop", claimMode: "points", costPoints: 5,
    voucher: { ...voucherPayload.voucher, version: 2, dailyCap: null, dineInOnly: false },
  } });
  const qrRewardId = qrVoucher.json?._id;
  const claimQr = tok => call("POST", `/api/engagement/rewards/${qrRewardId}/redeem`, { tok });
  await reqS("./models/User").updateOne({ _id: ids.S3 }, { $set: { status: "Pending" } });
  const unverified = await claimQr(T.S3);
  await reqS("./models/User").updateOne({ _id: ids.S1 }, { $set: { status: "Verified" } });
  const qrClaim = await claimQr(T.S1);
  check("v2 campus vouchers enforce verified status and are free to claim", qrVoucher.status === 201 &&
    qrVoucher.json.costPoints === 0 && unverified.status === 403 && qrClaim.status === 201,
    statuses([qrVoucher, unverified, qrClaim]));
  // the only way to a scan token: the student scans the brand's counter QR, the brand portal then reads it
  // (fix/rewards-batch-a removed the student-shown QR endpoint, which no client used any more)
  async function counterQr(claimId, studentTok, brandTok) {
    const counter = await call("POST", "/api/engagement/brand/voucher-counter", { tok: brandTok });
    const presented = await call("POST", `/api/engagement/rewards/redemptions/${claimId}/counter`, { tok: studentTok, body: { qr: counter.json.qr } });
    const ready = await call("GET", `/api/engagement/brand/voucher-counter/${counter.json.id}`, { tok: brandTok });
    return { presented, qr: ready.json?.qr };
  }
  if (qrClaim.json.redemption) {
    const { _id, code } = qrClaim.json.redemption;
    const otherUser = (await counterQr(_id, T.S3, T.A)).presented;
    const qr = (await counterQr(_id, T.S1, T.A)).qr;
    const lookup = tok => call("POST", "/api/engagement/brand/redemptions/lookup", { tok, body: { qr } });
    const manual = await call("POST", "/api/engagement/brand/redemptions/lookup", { tok: T.A, body: { code } });
    const wrongBrand = (await counterQr(_id, T.S1, T.B)).presented;
    const wrongBrandScan = await lookup(T.B);
    const scanned = await lookup(T.A);
    const use = confirmation => call("POST", `/api/engagement/brand/redemptions/${_id}/use`, { tok: T.A, body: {
      confirmation, branchId: String(branch), billAmount: 4000,
    } });
    await call("PUT", `${rewardAdmin}/rewards/${qrRewardId}`, { tok: T.admin, body: { active: false } });
    const direct = await use(undefined);
    const applied = await use(scanned.json.confirmation);
    const replay = await use(scanned.json.confirmation);
    check("v2 uses owner-bound QR issuance and private brand confirmation; pause preserves issued vouchers",
      otherUser.status === 404 && manual.status === 400 && wrongBrand.status === 403 && wrongBrandScan.status === 400 && scanned.json.valid &&
      !scanned.json.redemption?.user && !scanned.json.redemption?.code && direct.status === 403 &&
      applied.status === 200 && replay.status === 400, statuses([otherUser, manual, wrongBrand, wrongBrandScan, scanned, direct, applied, replay]));
  }

  const { voucherClaimOpen, voucherExpiry } = reqS("./services/engagement/brandVoucher");
  const opens = new Date("2026-12-10T07:00:00Z");
  const closes = new Date("2026-12-10T09:00:00Z");
  const hardEnd = new Date("2026-12-12T09:00:00Z");
  const schedule = { claimStartsAt: opens, claimEndsAt: closes, hardEndsAt: hardEnd };
  check("claim windows and hard expiry bound new vouchers, and blackout dates prevent redemption",
    !voucherClaimOpen(schedule, new Date(opens.getTime() - 1)) && voucherClaimOpen(schedule, opens) &&
    !voucherClaimOpen(schedule, closes) && +voucherExpiry({ validDays: 7, voucher: schedule }, +opens) === +hardEnd &&
    !!canRedeemVoucher({ blackoutDates: ["2026-12-10"] }, true, {}, opens));

  const makePoolVoucher = brand => call("POST", `${rewardAdmin}/rewards`, { tok: T.admin, body: {
    ...voucherPayload, title: "Pooled QR voucher", brands: [String(brand)],
    voucher: { version: 2, poolOnly: true, totalStock: 3 },
  } });
  const [poolA, poolB] = await Promise.all([makePoolVoucher(ids.A), makePoolVoucher(ids.B)]);
  const pool = [poolA.json._id, poolB.json._id].map(reward => ({ reward, weight: 1 }));
  const openPool = strategy => call("POST", `${rewardAdmin}/voucher-campaigns`, { tok: T.admin, body: {
    title: "University voucher pool", description: "", active: true, pool, strategy, issueLimit: 1,
    audience: { universities: [String(approvedUni)] },
  } });
  const choiceCampaign = await openPool("choose");
  const takePool = (id, tok, voucherId) => call("POST", `/api/engagement/voucher-campaigns/${id}/claim`, { tok, body: { voucherId } });
  const directPool = await call("POST", `/api/engagement/rewards/${poolA.json._id}/redeem`, { tok: T.S1 });
  const blockedPool = await takePool(choiceCampaign.json._id, T.S3, poolA.json._id);
  const listedPool = await call("GET", "/api/engagement/rewards", { tok: T.S1 });
  const entry = listedPool.json.find(item => same(item._id, choiceCampaign.json._id));
  const chosenPool = await takePool(choiceCampaign.json._id, T.S1, poolB.json._id);
  check("verified students see eligible campaign choices; pool vouchers cannot be claimed directly",
    choiceCampaign.status === 201 && directPool.status === 404 && blockedPool.status === 409 && entry?.brands.length === 2 &&
    chosenPool.status === 201 && same(chosenPool.json.redemption.snapshot.brands[0], ids.B) &&
    !chosenPool.json.redemption.code, statuses([choiceCampaign, directPool, blockedPool, chosenPool]));
  const randomPool = await openPool("stock");
  await reqS("./models/User").updateOne({ _id: ids.S3 }, { $set: { status: "Verified" } });
  const poolRace = await Promise.all([takePool(randomPool.json._id, T.S1), takePool(randomPool.json._id, T.S3)]);
  check("stock-weighted campaign enforces its issue limit across brands and simultaneous claims",
    randomPool.status === 201 && poolRace.filter(item => item.status === 201).length === 1 &&
    poolRace.some(item => item.status === 409), statuses(poolRace));

  const emailGroup = await call("POST", `${rewardAdmin}/voucher-groups`, { tok: T.admin, body: {
    name: "Campus invite list", kind: "upload", csv: "email\nsana@test.local",
  } });
  const inviteVoucher = await makePoolVoucher(ids.A);
  const grouped = await call("POST", `${rewardAdmin}/voucher-campaigns`, { tok: T.admin, body: {
    title: "Invite list campaign", description: "", active: true, pool: [{ reward: inviteVoucher.json._id, weight: 1 }], strategy: "fixed",
    groups: [emailGroup.json._id],
  } });
  await reqS("./models/User").updateOne({ _id: ids.S1 }, { $set: { emailVerified: false } });
  const pending = await takePool(grouped.json._id, T.S1);
  await reqS("./models/User").updateOne({ _id: ids.S1 }, { $set: { emailVerified: true } });
  const allowedGroup = await takePool(grouped.json._id, T.S1);
  const wrongGroup = await takePool(grouped.json._id, T.S3);
  check("CSV email groups allow claims only after that email is verified without returning the address list",
    emailGroup.status === 201 && grouped.status === 201 && pending.status === 409 && allowedGroup.status === 201 &&
    wrongGroup.status === 409 && !emailGroup.json.emails, statuses([emailGroup, grouped, pending, allowedGroup, wrongGroup]));

  const [walletA, walletB] = await Promise.all([makePoolVoucher(ids.A), makePoolVoucher(ids.B)]);
  const walletPool = [walletA.json._id, walletB.json._id].map(reward => ({ reward, weight: 1 }));
  const openWallet = scope => call("POST", `${rewardAdmin}/voucher-campaigns`, { tok: T.admin, body: {
    title: "Wallet campaign", description: "", active: true, pool: walletPool, strategy: "fixed", scope, completionPoints: scope === "pass" ? 50 : 0,
  } });
  async function walletScan(id, student, brand) {
    const { qr } = await counterQr(id, student, brand);
    return call("POST", "/api/engagement/brand/redemptions/lookup", { tok: brand, body: { qr } });
  }
  const useWallet = (id, scan, brand) => call("POST", `/api/engagement/brand/redemptions/${id}/use`, {
    tok: brand, body: { confirmation: scan.json.confirmation, billAmount: 4000 },
  });
  const pickCampaign = await openWallet("pick_one");
  const pickClaim = await takePool(pickCampaign.json._id, T.S1);
  const pickId = pickClaim.json?.redemption?._id;
  const pickA = await walletScan(pickId, T.S1, T.A);
  const pickB = await walletScan(pickId, T.S1, T.B);
  const pickRace = await Promise.all([useWallet(pickId, pickA, T.A), useWallet(pickId, pickB, T.B)]);
  const pickSaved = await call("GET", "/api/engagement/rewards/my-redemptions", { tok: T.S1 });
  check("pick-one wallet offers both brands at scan but concurrent confirmations consume exactly one",
    pickClaim.status === 201 && pickA.json.valid && pickB.json.valid &&
    pickRace.filter(item => item.status === 200).length === 1 &&
    pickSaved.json.find(item => same(item._id, pickId))?.wallet?.entries.some(row => row.state === "locked"),
    statuses([pickClaim, pickA, pickB, ...pickRace]));
  const passCampaign = await openWallet("pass");
  const pass = await takePool(passCampaign.json._id, T.S3);
  const passId = pass.json?.redemption?._id;
  const passA = await walletScan(passId, T.S3, T.A);
  const usedA = await useWallet(passId, passA, T.A);
  const usedAgain = await useWallet(passId, passA, T.A);
  const passB = await walletScan(passId, T.S3, T.B);
  const usedB = await useWallet(passId, passB, T.B);
  const passSaved = await call("GET", "/api/engagement/rewards/my-redemptions", { tok: T.S3 });
  check("a pass keeps the same wallet QR for remaining brands and blocks reuse at a redeemed brand",
    usedA.status === 200 && usedAgain.status === 400 && usedB.status === 200 &&
    passSaved.json.find(item => same(item._id, passId))?.status === "used", statuses([pass, usedA, usedAgain, usedB]));

  const completionCredit = rows("PointsLedger", item => item.reason === "voucher_pass_completed" && same(item.user, ids.S3));
  check("completing a pass awards its configured Crew Points once", completionCredit.length === 1 && completionCredit[0].delta === 50);
  const gateVoucher = await makePoolVoucher(ids.A);
  const makeGated = distribution => call("POST", `${rewardAdmin}/voucher-campaigns`, { tok: T.admin, body: {
    title: "Activation voucher", description: "", active: true, strategy: "fixed", distribution, unlockCode: "INDUS26",
    pool: [{ reward: gateVoucher.json._id, weight: 1 }],
  } });
  const [promoGate, eventGate] = await Promise.all([makeGated("promo"), makeGated("event_qr")]);
  const gatedClaim = (gate, tok, unlockCode) => call("POST", `/api/engagement/voucher-campaigns/${gate.json._id}/claim`, { tok, body: { unlockCode } });
  const wrongPromo = await gatedClaim(promoGate, T.S2, "WRONG26");
  const plainEvent = await gatedClaim(eventGate, T.S4, "INDUS26");
  const promoClaim = await gatedClaim(promoGate, T.S2, "indus26");
  const wrongEvent = await gatedClaim(eventGate, T.S4, `tdc-voucher-event:${promoGate.json._id}:INDUS26`);
  const eventClaim = await gatedClaim(eventGate, T.S4, `tdc-voucher-event:${eventGate.json._id}:INDUS26`);
  check("promo and event campaigns require the matching code format without exposing secrets",
    promoGate.status === 201 && eventGate.status === 201 && !promoGate.json.unlockDigest && !eventGate.json.unlockDigest &&
    wrongPromo.status === 409 && plainEvent.status === 409 && wrongEvent.status === 409 && promoClaim.status === 201 && eventClaim.status === 201,
    statuses([promoGate, eventGate, wrongPromo, plainEvent, promoClaim, eventClaim]));

  const reviewerId = oid();
  fake.seed(coll("User"), [user(reviewerId, "admin", "voucher-reviewer")]);
  ids.voucherReviewer = reviewerId;
  const reviewer = token("voucherReviewer", "admin");
  const approvedVoucher = await makePoolVoucher(ids.A);
  const controlled = await call("POST", `${rewardAdmin}/voucher-campaigns`, { tok: T.admin, body: {
    title: "Approval and funding campaign", description: "", strategy: "fixed", active: true,
    pool: [{ reward: approvedVoucher.json._id, weight: 1 }],
    approval: { brandRequired: true, internalRequired: true },
    funding: { payer: "split", brandPercent: 60, costPerRedemption: 250 },
  } });
  const controlledId = controlled.json._id;
  const activate = () => call("PATCH", `${rewardAdmin}/voucher-campaigns/${controlledId}`, { tok: T.admin, body: { active: true } });
  const review = (tok, action) => call("POST", `${rewardAdmin}/voucher-campaigns/${controlledId}/review`, { tok, body: { action } });
  const brandApproval = tok => call("POST", `/api/engagement/brand/voucher-approvals/${controlledId}`, { tok });
  const missingApprovals = await activate();
  const submitted = await review(T.admin, "submit");
  const selfApproved = await review(T.admin, "approve");
  const unrelatedApprover = await brandApproval(T.B);
  const internallyApproved = await review(reviewer, "approve");
  const needsBrand = await activate();
  const partnerApproved = await brandApproval(T.A);
  const activeCampaign = await activate();
  check("campaigns wait for a second admin and the participating brand before activation",
    controlled.status === 201 && controlled.json.active === false && missingApprovals.status === 409 &&
    submitted.status === 200 && selfApproved.status === 403 && unrelatedApprover.status === 404 &&
    internallyApproved.status === 200 && needsBrand.status === 409 && partnerApproved.status === 200 && activeCampaign.status === 200,
    statuses([controlled, missingApprovals, submitted, selfApproved, unrelatedApprover, internallyApproved, needsBrand, partnerApproved, activeCampaign]));
  const fundedClaim = await takePool(controlledId, T.S1);
  if (fundedClaim.json?.redemption?._id) {
    const fundedId = fundedClaim.json.redemption._id;
    const fundedScan = await walletScan(fundedId, T.S1, T.A);
    const redeemedFunding = await useWallet(fundedId, fundedScan, T.A);
    const report = await call("GET", `${rewardAdmin}/voucher-campaigns/${controlledId}/report`, { tok: T.admin });
    const brandReport = await call("GET", "/api/engagement/brand/voucher-report", { tok: T.A });
    check("funding reports show the configured split and brand reports expose aggregate rows only",
      redeemedFunding.status === 200 && report.status === 200 && report.json.funding?.brandShare === 150 &&
      report.json.funding?.tdcShare === 100 && brandReport.status === 200 && brandReport.json.redeemed > 0 &&
      !JSON.stringify(brandReport.json).includes("sana@test.local"), statuses([redeemedFunding, report, brandReport]));
  } else check("approved funding campaign can be claimed", false, fundedClaim.text);

  const rulesVoucher = await makePoolVoucher(ids.A);
  fake.seed(coll("EngagementEvent"), [
    { _id: oid(), user: ids.S3, name: "app_open", createdAt: new Date(Date.now() - 86400000), dayKey: "day-a" },
    { _id: oid(), user: ids.S3, name: "app_open", createdAt: new Date(Date.now() - 2 * 86400000), dayKey: "day-b" },
    { _id: oid(), user: ids.S4, name: "app_open", createdAt: new Date(Date.now() - 86400000), dayKey: "day-a" },
    { _id: oid(), user: ids.S4, name: "app_open", createdAt: new Date(Date.now() - 2 * 86400000), dayKey: "day-b" },
  ]);
  const advanced = await call("POST", `${rewardAdmin}/voucher-campaigns`, { tok: T.admin, body: {
    title: "Engaged students", description: "", strategy: "fixed", active: true,
    pool: [{ reward: rulesVoucher.json._id, weight: 1 }],
    eligibility: { match: "any", excludedStudents: [String(ids.S4)],
      rules: [{ metric: "active_days", minimum: 2, days: 7 }, { metric: "badge", value: "rare_badge" }] },
  } });
  const excluded = await takePool(advanced.json._id, T.S4);
  const qualifies = await takePool(advanced.json._id, T.S3);
  const qualification = rows("RewardRedemption", item => same(item.voucherCampaign, advanced.json._id))[0]?.voucherEligibility;
  check("advanced rules combine activity and badges, override eligibility for exclusions, and snapshot observations at claim",
    advanced.status === 201 && excluded.status === 409 && qualifies.status === 201 &&
    qualification?.some(row => row.metric === "active_days" && row.observed === 2 && row.matched) &&
    qualification?.some(row => row.metric === "badge" && !row.matched), statuses([advanced, excluded, qualifies]));

  const [autoVoucher, drawVoucher] = await Promise.all([makePoolVoucher(ids.A), makePoolVoucher(ids.B)]);
  const autoCampaign = await call("POST", `${rewardAdmin}/voucher-campaigns`, { tok: T.admin, body: {
    title: "Automatic welcome voucher", description: "", active: true, distribution: "auto", trigger: { kind: "live" },
    strategy: "fixed", pool: [{ reward: autoVoucher.json._id, weight: 1 }], audience: { students: [String(ids.S4)] },
  } });
  const { issueBatch, runDraw, maintainWallet } = reqS("./services/engagement/voucherAutomation");
  const automaticDirect = await takePool(autoCampaign.json._id, T.S4);
  await issueBatch();
  const automatic = rows("RewardRedemption", item => same(item.voucherCampaign, autoCampaign.json._id))[0];
  await maintainWallet();
  await maintainWallet();
  const autoNotes = rows("Notification", item => same(item.recipient, ids.S4) && same(item.metadata?.params?.usedRedemptionId, automatic?._id));
  check("automatic issue runs through the wallet claim path and sends one inbox notification",
    autoCampaign.status === 201 && automaticDirect.status === 409 && same(automatic?.user, ids.S4) &&
    automatic?.voucherIssueSource === "live" && autoNotes.length === 1, statuses([autoCampaign, automaticDirect]));

  const drawBase = Date.now();
  const drawCampaign = await call("POST", `${rewardAdmin}/voucher-campaigns`, { tok: T.admin, body: {
    title: "Activation draw", description: "", active: true, distribution: "draw", strategy: "fixed",
    endsAt: new Date(drawBase + 20000), drawAt: new Date(drawBase + 20000), issueLimit: 1,
    pool: [{ reward: drawVoucher.json._id, weight: 1 }],
  } });
  const drawId = drawCampaign.json._id;
  const enter = tok => call("POST", `/api/engagement/voucher-campaigns/${drawId}/claim`, { tok, body: { enterDraw: true } });
  const [entryA, entryB] = await Promise.all([enter(T.S2), enter(T.S3)]);
  const againEntry = await enter(T.S2);
  const nextDraw = await runDraw(new Date(drawBase));
  await reqS("./models/VoucherCampaign").updateOne({ _id: drawId }, { $set: { drawAt: new Date(drawBase - 1000), endsAt: new Date(drawBase - 1000) } });
  await runDraw();
  await runDraw();
  const drawn = rows("RewardRedemption", item => same(item.voucherCampaign, drawId));
  check("draw entries are idempotent and scheduled selection issues at most the configured winners",
    drawCampaign.status === 201 && entryA.status === 201 && entryB.status === 201 && againEntry.status === 201 && nextDraw === false &&
    drawn.length === 1 && drawn[0].voucherIssueSource === "draw", statuses([drawCampaign, entryA, entryB, againEntry]));

  if (automatic) {
    await reqS("./models/RewardRedemption").updateOne({ _id: automatic._id }, { $set: { expiresAt: new Date(Date.now() + 86400000) } });
    await maintainWallet();
    await maintainWallet();
    const reminders = rows("Notification", note => note.metadata?.event === "voucher_expiring" && same(note.metadata?.params?.usedRedemptionId, automatic._id));
    await maintainWallet(new Date(Date.now() + 2 * 86400000));
    const state = rows("RewardRedemption", item => same(item._id, automatic._id))[0];
    check("expiry job reminds once and returns an unused stock reservation", reminders.length === 1 && state?.status === "expired" && state.brandStockSlot == null);
  }

  const weeklyVoucher = await makePoolVoucher(ids.A);
  const weekly = await call("POST", `${rewardAdmin}/voucher-campaigns`, { tok: T.admin, body: {
    title: "Weekly coffee", description: "", active: true, strategy: "fixed",
    pool: [{ reward: weeklyVoucher.json._id, weight: 1 }], usage: { uses: 2, frequency: "week", cooldownDays: 0 },
  } });
  const weeklyClaim = await takePool(weekly.json._id, T.S4);
  const weeklyId = weeklyClaim.json?.redemption?._id;
  if (weeklyId) {
    const weeklyScan = await walletScan(weeklyId, T.S4, T.A);
    const firstCoffee = await useWallet(weeklyId, weeklyScan, T.A);
    const sameWeek = await useWallet(weeklyId, weeklyScan, T.A);
    await reqS("./models/RewardRedemption").updateOne({ walletId: weeklyId }, {
      $set: { walletUseKey: "period:2000-01-03", usedAt: new Date(Date.now() - 8 * 86400000) },
    });
    const nextScan = await walletScan(weeklyId, T.S4, T.A);
    const secondCoffee = await useWallet(weeklyId, nextScan, T.A);
    const coffeeWallet = await call("GET", "/api/engagement/rewards/my-redemptions", { tok: T.S4 });
    check("repeat voucher blocks a second use in the same PKT week and completes after its last use",
      firstCoffee.status === 200 && sameWeek.status === 400 && secondCoffee.status === 200 &&
      coffeeWallet.json.find(item => same(item._id, weeklyId))?.wallet?.usesLeft === 0,
      statuses([weekly, weeklyClaim, firstCoffee, sameWeek, secondCoffee]));
  } else check("weekly voucher can be claimed", false, weeklyClaim.text);

  const giftVoucher = await makePoolVoucher(ids.A);
  const giftCampaign = await call("POST", `${rewardAdmin}/voucher-campaigns`, { tok: T.admin, body: {
    title: "Giftable coffee", description: "", active: true, strategy: "fixed", giftable: true,
    pool: [{ reward: giftVoucher.json._id, weight: 1 }],
  } });
  const senderClaim = await takePool(giftCampaign.json._id, T.S2);
  const giftId = senderClaim.json?.redemption?._id;
  if (giftId) {
    const oldScan = await walletScan(giftId, T.S2, T.A);
    await reqS("./models/User").updateOne({ _id: ids.S3 }, { $set: { emailVerified: false } });
    const abandoned = await call("POST", `/api/engagement/rewards/redemptions/${giftId}/gift`, {
      tok: T.S2, body: { email: "umar@test.local" },
    });
    const unrelatedCancel = await call("DELETE", `/api/engagement/rewards/redemptions/${giftId}/gift`, { tok: T.S1 });
    const cancelledInvite = await call("DELETE", `/api/engagement/rewards/redemptions/${giftId}/gift`, { tok: T.S2 });
    const gift = await call("POST", `/api/engagement/rewards/redemptions/${giftId}/gift`, {
      tok: T.S2, body: { email: "umar@test.local" },
    });
    const acceptGift = tok => call("POST", "/api/engagement/rewards/gifts/accept", { tok, body: { token: gift.json.token } });
    const unsigned = await acceptGift(T.S3);
    await reqS("./models/User").updateOne({ _id: ids.S3 }, { $set: { emailVerified: true } });
    const cancelledAttempt = await call("POST", "/api/engagement/rewards/gifts/accept", { tok: T.S3, body: { token: abandoned.json.token } });
    check("only the sender can cancel a gift invitation and a cancelled code cannot be accepted",
      unrelatedCancel.status === 409 && cancelledInvite.status === 200 && cancelledAttempt.status === 409);
    const accepted = await acceptGift(T.S3);
    const replayGift = await acceptGift(T.S3);
    const stale = await useWallet(giftId, oldScan, T.A);
    const oldQr = (await counterQr(giftId, T.S2, T.A)).presented;
    const newScan = await walletScan(giftId, T.S3, T.A);
    const usedGift = await useWallet(giftId, newScan, T.A);
    check("gifting requires the invited verified account, transfers once, and revokes the previous owner's QR confirmation",
      gift.status === 201 && unsigned.status === 409 && accepted.status === 200 && replayGift.status === 409 &&
      stale.status === 403 && oldQr.status === 404 && newScan.json.valid && usedGift.status === 200,
      statuses([gift, unsigned, accepted, replayGift, stale, oldQr, newScan, usedGift]));
  } else check("giftable campaign can be claimed", false, senderClaim.text);

  const { calculate: calculateVoucherOffer } = reqS("./services/engagement/voucherOffer");
  const bogoOffer = { kind: "bogo", item: "Coffee", buyQty: 2, getQty: 1, maxDiscountAmount: 500 };
  const bogo = calculateVoucherOffer(bogoOffer, { version: 2, eligibleItems: ["Coffee"] },
    { billAmount: 2600, eligibleSubtotal: 1800, itemsConfirmed: true, itemQuantity: 3, freeItemsTotal: 600 });
  const combo = calculateVoucherOffer({ kind: "combo", item: "Lunch", value: 900, maxDiscountAmount: 1000 }, { version: 2 },
    { billAmount: 2100, eligibleSubtotal: 1600, itemsConfirmed: true });
  let rejectedBasket = false;
  try { calculateVoucherOffer(bogoOffer, { version: 2 }, { billAmount: 2600, eligibleSubtotal: 1800, itemQuantity: 2, itemsConfirmed: true, freeItemsTotal: 600 }); } catch { rejectedBasket = true; }
  check("voucher calculator applies basket scope, BOGO quantities and caps, and combo pricing",
    bogo.discountAmount === 500 && bogo.amountDue === 2100 && combo.discountAmount === 700 && rejectedBasket);
  const cashbackVoucher = await call("POST", `${rewardAdmin}/rewards`, { tok: T.admin, body: {
    title: "Counter cashback", active: true, brands: [String(ids.A)], claimMode: "free", costPoints: 0,
    benefit: { kind: "cashback", value: 75 }, voucher: { version: 2, totalStock: 2 },
  } });
  const cashbackClaim = await call("POST", `/api/engagement/rewards/${cashbackVoucher.json._id}/redeem`, { tok: T.S2 });
  const cashbackId = cashbackClaim.json?.redemption?._id;
  if (cashbackId) {
    const scan = await walletScan(cashbackId, T.S2, T.A);
    const redeemed = await useWallet(cashbackId, scan, T.A);
    const triedAgain = await useWallet(cashbackId, scan, T.A);
    const credits = rows("PointsLedger", row => row.idemKey === `voucher-cashback:${cashbackId}`);
    check("QR cashback awards the configured points exactly once on redemption",
      redeemed.status === 200 && triedAgain.status === 400 && credits.length === 1 && credits[0].delta === 75,
      statuses([cashbackVoucher, cashbackClaim, redeemed, triedAgain]));
  } else check("cashback voucher can be claimed", false, cashbackClaim.text);

  const [lowerVoucher, higherVoucher] = await Promise.all([makePoolVoucher(ids.A), makePoolVoucher(ids.B)]);
  const exclusive = (reward, priority) => call("POST", `${rewardAdmin}/voucher-campaigns`, { tok: T.admin, body: {
    title: "Campus welcome choice", description: "", active: true, strategy: "fixed", exclusiveGroup: "campus-welcome", priority,
    pool: [{ reward, weight: 1 }],
  } });
  const lowCampaign = await exclusive(lowerVoucher.json._id, 1);
  const highCampaign = await exclusive(higherVoucher.json._id, 2);
  const lowerBlocked = await takePool(lowCampaign.json._id, T.S3);
  const higherClaimed = await takePool(highCampaign.json._id, T.S3);
  await call("PATCH", `${rewardAdmin}/voucher-campaigns/${highCampaign.json._id}`, { tok: T.admin, body: { active: false } });
  const lowerStillBlocked = await takePool(lowCampaign.json._id, T.S3);
  check("higher eligible campaigns take priority and an exclusive group cannot be claimed again after a pause",
    lowerBlocked.status === 409 && higherClaimed.status === 201 && lowerStillBlocked.status === 409,
    statuses([lowCampaign, highCampaign, lowerBlocked, higherClaimed, lowerStillBlocked]));
  check("order type restrictions allow eligible takeaway orders and reject other order types",
    canRedeemVoucher({ orderModes: ["takeaway"] }, true, { orderMode: "takeaway" }) === null &&
    !!canRedeemVoucher({ orderModes: ["takeaway"] }, true, { orderMode: "delivery" }));

  const secondBranch = oid();
  fake.seed("branches", [{ _id: secondBranch, brand: ids.A, name: "Second counter" }]);
  await reqS("./models/User").updateOne({ _id: ids.S3 }, { $set: { gender: "Female" } });
  const quotaVoucher = async settings => call("POST", `${rewardAdmin}/rewards`, { tok: T.admin, body: {
    ...voucherPayload, voucher: { version: 2, totalStock: 2, ...settings },
  } });
  const takeQuota = (result, tok) => call("POST", `/api/engagement/rewards/${result.json._id}/redeem`, { tok });
  const genderQuota = await quotaVoucher({ genderStock: [{ gender: "Female", stock: 1 }, { gender: "Male", stock: 1 }] });
  const women = await Promise.all([takeQuota(genderQuota, T.S1), takeQuota(genderQuota, T.S3)]);
  const maleClaim = await takeQuota(genderQuota, T.S2);
  const weeklyQuota = await quotaVoucher({ weeklyCap: 1 });
  const weekClaims = await Promise.all([takeQuota(weeklyQuota, T.S1), takeQuota(weeklyQuota, T.S2)]);
  check("gender split and PKT weekly cap hold under concurrent claims",
    women.filter(row => row.status === 201).length === 1 && maleClaim.status === 201 &&
    weekClaims.filter(row => row.status === 201).length === 1, statuses([...women, maleClaim, ...weekClaims]));
  const branchQuota = await quotaVoucher({ branchIds: [String(branch), String(secondBranch)],
    branchStock: [{ branch: String(branch), stock: 1 }, { branch: String(secondBranch), stock: 1 }] });
  const branchClaims = await Promise.all([takeQuota(branchQuota, T.S1), takeQuota(branchQuota, T.S2)]);
  const confirmations = await Promise.all(branchClaims.map((row, index) =>
    walletScan(row.json.redemption?._id, index ? T.S2 : T.S1, T.A)));
  const useAt = (index, branchId) => call("POST", `/api/engagement/brand/redemptions/${branchClaims[index].json.redemption?._id}/use`, {
    tok: T.A, body: { billAmount: 4000, confirmation: confirmations[index].json.confirmation, branchId: String(branchId) },
  });
  const branchRace = await Promise.all([useAt(0, branch), useAt(1, branch)]);
  const retryAtOtherBranch = await useAt(branchRace[0].status === 200 ? 1 : 0, secondBranch);
  check("branch stock is consumed at confirmation and a sold-out branch leaves the code usable at another branch",
    branchRace.filter(row => row.status === 200).length === 1 && retryAtOtherBranch.status === 200,
    statuses([...branchRace, retryAtOtherBranch]));

  const [tierVoucher, generalVoucher] = await Promise.all([makePoolVoucher(ids.A), makePoolVoucher(ids.B)]);
  const tiered = await call("POST", `${rewardAdmin}/voucher-campaigns`, { tok: T.admin, body: {
    title: "Tiered pool", description: "", active: true, strategy: "choose",
    pool: [{ reward: tierVoucher.json._id, weight: 1, group: emailGroup.json._id },
      { reward: generalVoucher.json._id, weight: 1 }],
  } });
  const deniedTier = await takePool(tiered.json._id, T.S2, tierVoucher.json._id);
  const acceptedTier = await takePool(tiered.json._id, T.S1, tierVoucher.json._id);
  const exclusionCampaign = await call("POST", `${rewardAdmin}/voucher-campaigns`, { tok: T.admin, body: {
    title: "Group exclusion", description: "", active: true, strategy: "fixed",
    excludedGroups: [emailGroup.json._id], pool: [{ reward: generalVoucher.json._id, weight: 1 }],
  } });
  const blockedMember = await takePool(exclusionCampaign.json._id, T.S1);
  const eligibleNonmember = await takePool(exclusionCampaign.json._id, T.S2);
  check("voucher pool tiers restrict individual options, and excluded groups override campaign eligibility",
    deniedTier.status === 409 && acceptedTier.status === 201 &&
    blockedMember.status === 409 && eligibleNonmember.status === 201,
    statuses([deniedTier, acceptedTier, blockedMember, eligibleNonmember]));

  const paidEventId = oid();
  const nowForTicket = new Date();
  const eventModels = reqS("./models/Event");
  fake.seed(eventModels.Event.collection.name, [{ _id: paidEventId, status: "approved" }]);
  fake.seed(eventModels.Registration.collection.name, [
    { _id: oid(), eventId: paidEventId, userId: ids.S1, payment: { status: "verified", reviewedAt: nowForTicket }, tickets: [{ status: "valid" }] },
    { _id: oid(), eventId: paidEventId, userId: ids.S2, payment: { status: "verified", reviewedAt: nowForTicket }, refund: { status: "refunded" }, tickets: [{ status: "valid" }] },
    { _id: oid(), eventId: paidEventId, userId: ids.S3, payment: { status: "pending", reviewedAt: nowForTicket }, tickets: [{ status: "valid" }] },
  ]);
  const { validateTrigger, triggered } = reqS("./services/engagement/voucherTriggers");
  const paidTrigger = { startsAt: new Date(+nowForTicket - 1000), trigger: validateTrigger({ kind: "event_ticket", value: String(paidEventId) }) };
  const ticketEligibility = await Promise.all([ids.S1, ids.S2, ids.S3].map(_id => triggered(paidTrigger, { _id }, nowForTicket)));
  check("event ticket trigger accepts verified paid tickets and rejects pending payments and refunds",
    JSON.stringify(ticketEligibility) === "[true,false,false]", JSON.stringify(ticketEligibility));
  const attribution = await call("GET", `${rewardAdmin}/voucher-campaigns/${controlledId}/report`, { tok: T.admin });
  check("campaign reporting records first QR presentation and issuance source",
    attribution.status === 200 && attribution.json.shown === 1 &&
    attribution.json.issueSources?.some(row => row.label === "open" && row.count === 1), attribution.text);

  const reportIssuedAt = Date.now() - 40 * 86400000;
  const reportClaim = rows("RewardRedemption", row => same(row.voucherCampaign, controlledId))[0];
  await reqS("./models/RewardRedemption").updateOne({ _id: reportClaim._id }, { $set: { createdAt: new Date(reportIssuedAt) } }, { timestamps: false, strict: false });
  fake.seed(coll("EngagementEvent"), [
    { _id: oid(), user: ids.S1, name: "app_open", createdAt: new Date(reportIssuedAt - 86400000) },
    { _id: oid(), user: ids.S1, name: "app_open", createdAt: new Date(reportIssuedAt + 86400000) },
  ]);
  fake.seed(coll("UserBadge"), [{ _id: oid(), user: ids.S1, badgeId: "report-badge", earnedAt: new Date(reportIssuedAt + 86400000) }]);
  const reportFrom = new Date(reportIssuedAt - 86400000).toISOString().slice(0, 10);
  const followup = await call("GET", `${rewardAdmin}/voucher-campaigns/${controlledId}/report?from=${reportFrom}`, { tok: T.admin });
  check("campaign comparisons use complete 30-day recipient windows and return aggregate activity",
    followup.status === 200 && followup.json.context?.cohortSize === 1 &&
    followup.json.context?.before.appOpens === 1 && followup.json.context?.after.badgesEarned === 1,
    JSON.stringify(followup.json.context));

  const birthdayPath = "/api/engagement/rewards/birthday";
  const setBirthday = birthday => call("PUT", birthdayPath, { tok: T.S1, body: { birthday } });
  const badBirthday = await setBirthday("02-30");
  const savedBirthday = await setBirthday("02-29");
  const leapTrigger = { trigger: { kind: "birthday" } };
  const localBirthday = await triggered(leapTrigger, { _id: ids.S1 }, new Date("2027-02-27T19:00:00Z"));
  const dayBefore = await triggered(leapTrigger, { _id: ids.S1 }, new Date("2027-02-27T18:59:00Z"));
  const otherBirthday = await call("GET", birthdayPath, { tok: T.S2 });
  const removedBirthday = await setBirthday(null);
  const optedOut = await triggered(leapTrigger, { _id: ids.S1 }, new Date("2027-02-27T19:00:00Z"));
  check("birthday rewards use a private opt-in month/day, Pakistan time and removal",
    badBirthday.status === 400 && savedBirthday.status === 200 && localBirthday && !dayBefore &&
    otherBirthday.json.birthday === null && removedBirthday.status === 200 && !optedOut);

  const stacked = calculateVoucherOffer({ kind: "percent", value: 20, maxDiscountAmount: 500 },
    { version: 2, regularDiscountPercent: 10 }, { billAmount: 4000, applyRegularDiscount: true });
  let rejectedStack = false;
  try { calculateVoucherOffer({ kind: "amount", value: 50 }, { version: 2 }, { billAmount: 100, applyRegularDiscount: true }); }
  catch { rejectedStack = true; }
  check("counter stacking respects voucher cap, uses the configured rate and rejects unconfigured stacking",
    stacked.discountAmount === 900 && stacked.regularDiscountAmount === 400 && stacked.voucherDiscountAmount === 500 &&
    stacked.amountDue === 3100 && rejectedStack);

  const counterReward = await quotaVoucher({});
  const counterClaim = await takeQuota(counterReward, T.S1);
  const counterClaimId = counterClaim.json.redemption?._id;
  const counter = await call("POST", "/api/engagement/brand/voucher-counter", { tok: T.A });
  const counterPath = `/api/engagement/brand/voucher-counter/${counter.json.id}`;
  const presentAtCounter = tok => call("POST", `/api/engagement/rewards/redemptions/${counterClaimId}/counter`,
    { tok, body: { qr: counter.json.qr } });
  const waitingCounter = await call("GET", counterPath, { tok: T.A });
  const rejectedPresenter = await presentAtCounter(T.S2);
  const presentedCounter = await presentAtCounter(T.S1);
  const unrelatedCounter = await call("GET", counterPath, { tok: T.B });
  const readyCounter = await call("GET", counterPath, { tok: T.A });
  const counterLookup = await call("POST", "/api/engagement/brand/redemptions/lookup", { tok: T.A, body: { qr: readyCounter.json.qr } });
  const counterUse = await useWallet(counterClaimId, counterLookup, T.A);
  check("student scans a brand counter QR and only that brand can review and confirm the owned voucher",
    counter.status === 201 && waitingCounter.json.qr === null && rejectedPresenter.status === 404 &&
    presentedCounter.status === 200 && unrelatedCounter.status === 404 && counterLookup.json.valid && counterUse.status === 200,
    statuses([counter, waitingCounter, rejectedPresenter, presentedCounter, unrelatedCounter, counterLookup, counterUse]));

  const birthdayVoucher = await makePoolVoucher(ids.A);
  await setBirthday(reqS("./services/engagement/brandVoucher").localTime().date.slice(5));
  const birthdayCampaign = await call("POST", `${rewardAdmin}/voucher-campaigns`, { tok: T.admin, body: {
    title: "Birthday opt-in test", description: "", active: true, distribution: "auto",
    trigger: { kind: "birthday" }, strategy: "fixed", audience: { students: [String(ids.S1), String(ids.S2)] },
    pool: [{ reward: birthdayVoucher.json._id, weight: 1 }],
  } });
  await issueBatch();
  const birthdayIssued = rows("RewardRedemption", item => same(item.voucherCampaign, birthdayCampaign.json._id));
  check("birthday automation selects opted-in students and issues in the wallet only on the local birthday",
    birthdayCampaign.status === 201 && birthdayIssued.length === 1 && same(birthdayIssued[0].user, ids.S1), birthdayCampaign.text);
  await setBirthday(null);

  const hourlyVoucher = await quotaVoucher({ validHours: 6 });
  const hourlyStart = Date.now();
  const hourlyClaim = await takeQuota(hourlyVoucher, T.S2);
  const hourlyExpiry = Date.parse(hourlyClaim.json.redemption?.expiresAt);
  check("QR vouchers can expire six hours after claim even when the default day validity is set",
    hourlyVoucher.status === 201 && hourlyClaim.status === 201 &&
    hourlyExpiry >= hourlyStart + 6 * 3600000 && hourlyExpiry <= Date.now() + 6 * 3600000);

  // ---------- leak scan ----------
  const leaky = responses.filter((x) => x.leaks.length);
  check(`leak scan: ${responses.length} responses, none expose hidden user fields`, leaky.length === 0, leaky.map((x) => `${x.url} ${x.leaks.join(",")}`).join(" | "));

  server.close();
  const failed = results.filter((x) => !x).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error("FATAL", e); process.exit(2); });
