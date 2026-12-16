// feat/redeem-methods: a brand voucher and a reward campaign can each redeem by QR at counter, promo code, or both.
//   - every method for each kind; a typed code goes through the same review, confirm and every voucher rule as a scan
//     (branch, branch stock, minimum bill, days, cashback); a scan only for rewards with QR, a typed code only with code
//   - both: one claim, one use, whichever way (a scan and a typed code at once: the second confirm is refused)
//   - methods are add-only while students hold codes; a held code keeps the methods it was claimed with
//   - a gifted voucher that redeems by code gets a new code; the old one stops working
//   - wallet campaigns: only the methods every voucher shares
//   - existing rewards and codes (no methods stored) work exactly as before and are not rewritten
//   - brands see first name + university only
//   node tests/redeem-methods/run.js [serverDir]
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
for (const m of ["User", "Reward", "RewardRedemption", "EngagementProfile", "PointsLedger", "RedemptionGuard", "Notification", "VoucherCampaign", "VoucherCounter", "University", "Branch"]) reqS(`./models/${m}`);
const voucherQr = reqS("./services/engagement/voucherQr");

const app = express();
app.set("io", { to: () => ({ emit() {} }), emit() {} });
app.use(express.json());
app.use("/api/admin/engagement", reqS("./routes/adminEngagement.routes"));
app.use("/api/engagement", reqS("./routes/engagement.routes"));

const oid = () => new mongoose.Types.ObjectId();
const ids = {};
for (const k of ["A", "B", "S1", "S2", "S3", "S4", "S5", "admin", "uni", "b1", "b2", "bB", "RLegacyQr", "RLegacyCode", "hLegacyQr", "hLegacyCode"]) ids[k] = oid();
const now = Date.now();
const DAY = 864e5;
const SECRET = { email: "sana.private@student.test", roll: "21K-SECRET", last: "Qureshi" };
const user = (id, role, name, extra = {}) => ({ _id: id, name, email: `${String(name).split(" ")[0].toLowerCase()}@test.local`, emailVerified: true, password: "$2a$04$seedhashseedhashseedhashseedhashseedhashseedhashseedha", role, status: "Verified", accountStatus: "active", brandApprovalStatus: role === "brand" ? "approved" : undefined, createdAt: new Date(now - 90 * DAY), updatedAt: new Date(now - 90 * DAY), ...extra });
fake.seed(coll("University"), [{ _id: ids.uni, name: "SZABIST", status: "approved" }]);
fake.seed(coll("User"), [
  user(ids.A, "brand", "brandA", { brandName: "Alpha Cafe" }), user(ids.B, "brand", "brandB", { brandName: "Beta" }),
  user(ids.S1, "student", `Sana ${SECRET.last}`, { email: SECRET.email, rollNo: SECRET.roll, university: ids.uni, gender: "Female", city: "Karachi" }),
  ...["S2", "S3", "S4", "S5"].map((k, i) => user(ids[k], "student", `Student${i + 2} Lastname`, { university: ids.uni, gender: "Male", city: "Karachi" })),
  user(ids.admin, "admin", "admin"),
]);
fake.seed("branches", [{ _id: ids.b1, brand: ids.A, name: "Main counter" }, { _id: ids.b2, brand: ids.A, name: "Mall counter" }, { _id: ids.bB, brand: ids.B, name: "Beta counter" }]);
fake.seed(coll("EngagementProfile"), ["S1", "S2", "S3", "S4", "S5"].map((k) => ({ _id: oid(), user: ids[k], points: { balance: 1000, lifetime: 1000 } })));
// today's data (no methods stored): a QR voucher and a code campaign, each with a code a student holds
fake.seed(coll("Reward"), [
  { _id: ids.RLegacyQr, title: "legacy QR voucher", costPoints: 0, claimMode: "free", active: true, perUserLimit: 1, stock: null, brand: null, brands: [ids.A], kind: "promo_code", validDays: 7,
    benefit: { kind: "percent", value: 20, maxDiscountAmount: 500 }, voucher: { version: 2, totalStock: 20 }, createdAt: new Date(now - 10 * DAY) },
  { _id: ids.RLegacyCode, title: "legacy code reward", costPoints: 40, claimMode: "points", active: true, perUserLimit: 0, stock: null, brand: null, brands: [ids.A], kind: "promo_code", validDays: 30, createdAt: new Date(now - 10 * DAY) },
]);
fake.seed(coll("RewardRedemption"), [
  { _id: ids.hLegacyQr, user: ids.S5, reward: ids.RLegacyQr, rewardBrand: ids.A, code: "TDC-LGQR-0001", costPoints: 0, status: "active", expiresAt: new Date(now + 5 * DAY),
    snapshot: { title: "legacy QR voucher", brands: [ids.A], benefit: { kind: "percent", value: 20, maxDiscountAmount: 500 }, voucher: { version: 2 } }, createdAt: new Date(now - DAY) },
  { _id: ids.hLegacyCode, user: ids.S5, reward: ids.RLegacyCode, rewardBrand: ids.A, code: "TDC-LGCD-0002", costPoints: 40, status: "active", expiresAt: new Date(now + 20 * DAY),
    snapshot: { title: "legacy code reward", brands: [ids.A] }, createdAt: new Date(now - DAY) },
]);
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
const brief = (r) => `${r.status} ${(r.json?.message || r.json?.reason || "").toString().slice(0, 90)}`;
const statuses = (rs) => rs.map((r) => r.status).join(",");
const leaks = (text) => [SECRET.email, SECRET.roll, SECRET.last, "Lastname", "@test.local"].filter((x) => String(text).includes(x));
const ADMIN = "/api/admin/engagement";
const karachiDay = new Date(Date.now() + 5 * 3600e3).getUTCDay();

(async () => {
  const server = app.listen(0); PORT = server.address().port;
  const T = Object.fromEntries([["A", "brand"], ["B", "brand"], ["S1", "student"], ["S2", "student"], ["S3", "student"], ["S4", "student"], ["S5", "student"], ["admin", "admin"]].map(([k, r]) => [k, token(k, r)]));
  const legacyBefore = JSON.stringify(rows("Reward", (r) => [ids.RLegacyQr, ids.RLegacyCode].some((x) => same(x, r._id))).concat(rows("RewardRedemption", (r) => [ids.hLegacyQr, ids.hLegacyCode].some((x) => same(x, r._id)))));
  let r;

  // ---- helpers ----
  const voucher = (title, methods, voucherExtra = {}, extra = {}) => call("POST", `${ADMIN}/rewards`, { tok: T.admin, body: {
    title, active: true, brands: [String(ids.A)], claimMode: "free", costPoints: 0, validDays: 7, perUserLimit: 1, redeemMethods: methods,
    benefit: { kind: "percent", value: 50, minBillAmount: 1000, maxDiscountAmount: 400 }, voucher: { version: 2, totalStock: 10, ...voucherExtra }, ...extra } });
  const campaign = (title, methods, extra = {}) => call("POST", `${ADMIN}/rewards`, { tok: T.admin, body: {
    title, active: true, brands: [String(ids.A)], claimMode: "points", costPoints: 20, validDays: 30, perUserLimit: 1, redeemMethods: methods,
    benefit: { kind: "percent", value: 10 }, ...extra } });
  const claim = (rewardId, tok) => call("POST", `/api/engagement/rewards/${rewardId}/redeem`, { tok });
  const codeOf = (id) => rows("RewardRedemption", (x) => same(x._id, id))[0]?.code;
  const lookupCode = (code, tok = T.A) => call("POST", "/api/engagement/brand/redemptions/lookup", { tok, body: { code } });
  const scanAt = async (claimId, studentTok, brandTok = T.A) => {
    const counter = await call("POST", "/api/engagement/brand/voucher-counter", { tok: brandTok });
    const presented = await call("POST", `/api/engagement/rewards/redemptions/${claimId}/counter`, { tok: studentTok, body: { qr: counter.json?.qr } });
    const ready = await call("GET", `/api/engagement/brand/voucher-counter/${counter.json?.id}`, { tok: brandTok });
    const scanned = ready.json?.qr ? await call("POST", "/api/engagement/brand/redemptions/lookup", { tok: brandTok, body: { qr: ready.json.qr } }) : null;
    return { presented, scanned };
  };
  const use = (claimId, body, tok = T.A) => call("POST", `/api/engagement/brand/redemptions/${claimId}/use`, { tok, body });

  console.log("── methods are stored; an older form's single method still works");
  const vCode = await voucher("voucher by code", ["code"], { branchIds: [String(ids.b1), String(ids.b2)], branchStock: [{ branch: String(ids.b1), stock: 1 }, { branch: String(ids.b2), stock: 9 }] });
  const vQr = await voucher("voucher by QR", ["qr"]);
  const vBoth = await voucher("voucher by both", ["qr", "code"]);
  const vDays = await voucher("voucher on another day", ["code"], { weekdays: [(karachiDay + 1) % 7] });
  const vCash = await call("POST", `${ADMIN}/rewards`, { tok: T.admin, body: { title: "cashback by code", active: true, brands: [String(ids.A)], claimMode: "free", costPoints: 0, validDays: 7, perUserLimit: 1,
    redeemMethods: ["code"], benefit: { kind: "cashback", value: 25 }, voucher: { version: 2, totalStock: 5 } } });
  const cQr = await campaign("campaign by QR", ["qr"]);
  const cBoth = await campaign("campaign by both", ["qr", "code"]);
  const cCode = await campaign("campaign by code", ["code"]);
  const cOld = await call("POST", `${ADMIN}/rewards`, { tok: T.admin, body: { title: "older form", active: true, brands: [String(ids.A)], claimMode: "points", costPoints: 20, validDays: 30, perUserLimit: 1, redeemMethod: "code" } });
  check("every new reward saved with its methods", [vCode, vQr, vBoth, vDays, vCash, cQr, cBoth, cCode, cOld].every((x) => x.status === 201), statuses([vCode, vQr, vBoth, vDays, vCash, cQr, cBoth, cCode, cOld]));
  check("…stored as given ([\"qr\",\"code\"] in that order)", JSON.stringify(rows("Reward", (x) => same(x._id, vBoth.json?._id))[0]?.redeemMethods) === '["qr","code"]' && JSON.stringify(rows("Reward", (x) => same(x._id, cOld.json?._id))[0]?.redeemMethods) === '["code"]');
  r = await call("POST", `${ADMIN}/rewards`, { tok: T.admin, body: { title: "x", active: false, brands: [String(ids.A)], claimMode: "points", costPoints: 20, validDays: 30, perUserLimit: 1, redeemMethods: ["qr", "sms"] } });
  check("an unknown method → 400", r.status === 400, brief(r));
  r = await call("GET", `${ADMIN}/rewards`, { tok: T.admin });
  const listed = (id) => (r.json || []).find((x) => same(x._id, id));
  check("the admin list: stored methods, and today's for older rewards (QR voucher [qr], campaign [code])", JSON.stringify(listed(vBoth.json._id)?.redeemMethods) === '["qr","code"]' && JSON.stringify(listed(ids.RLegacyQr)?.redeemMethods) === '["qr"]' && JSON.stringify(listed(ids.RLegacyCode)?.redeemMethods) === '["code"]');

  console.log("── brand voucher by promo code: a typed code through the same review, confirm and rules");
  const c1 = await claim(vCode.json._id, T.S1); const c2 = await claim(vCode.json._id, T.S2); const c3 = await claim(vCode.json._id, T.S3);
  check("three students claim it", [c1, c2, c3].every((x) => x.status === 201), statuses([c1, c2, c3]));
  check("…each claim copies the methods at claim", rows("RewardRedemption", (x) => same(x._id, c1.json.redemption._id))[0]?.snapshot?.redeemMethods?.join() === "code");
  check("…codes are TDC-XXXX-XXXX from the safe alphabet", [c1, c2, c3].every((x) => /^TDC-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/.test(codeOf(x.json.redemption._id))));
  let l1 = await lookupCode(codeOf(c1.json.redemption._id));
  check("typed code → the review, with a confirmation token for this brand", l1.status === 200 && l1.json?.valid === true && !!l1.json?.confirmation, brief(l1));
  check("…the student is first name + university only", l1.json?.redemption?.user?.name === "Sana" && l1.json.redemption.user.university === "SZABIST" && leaks(l1.text).length === 0, JSON.stringify(l1.json?.redemption?.user));
  r = await use(c1.json.redemption._id, { billAmount: 2000, branchId: String(ids.b1) });
  check("confirming without the review's token → refused", r.status === 403, brief(r));
  r = await use(c1.json.redemption._id, { billAmount: 2000, branchId: String(ids.bB), confirmation: l1.json.confirmation });
  check("…another brand's branch → refused", r.status === 400, brief(r));
  r = await use(c1.json.redemption._id, { billAmount: 500, branchId: String(ids.b1), confirmation: l1.json.confirmation });
  check("…a bill under the minimum → refused", r.status === 400, brief(r));
  r = await use(c1.json.redemption._id, { billAmount: 2000, branchId: String(ids.b1), confirmation: l1.json.confirmation });
  check("…a valid bill at an eligible branch → used, capped at PKR 400", r.status === 200 && r.json?.redemption?.bill?.discountAmount === 400, brief(r));
  r = await use(c1.json.redemption._id, { billAmount: 2000, branchId: String(ids.b1), confirmation: l1.json.confirmation });
  check("…the same code again → refused (one use)", r.status === 400, brief(r));
  const l2 = await lookupCode(codeOf(c2.json.redemption._id));
  r = await use(c2.json.redemption._id, { billAmount: 2000, branchId: String(ids.b1), confirmation: l2.json?.confirmation });
  check("branch stock: the Main counter's 1 is used → the next code there is refused", r.status === 400 && /branch/i.test(r.json?.message || ""), brief(r));
  r = await use(c2.json.redemption._id, { billAmount: 2000, branchId: String(ids.b2), confirmation: l2.json?.confirmation });
  check("…and goes through at the Mall counter", r.status === 200, brief(r));
  const d1 = await claim(vDays.json._id, T.S1);
  const ld = await lookupCode(codeOf(d1.json?.redemption?._id));
  r = await use(d1.json?.redemption?._id, { billAmount: 2000, confirmation: ld.json?.confirmation });
  check("days: a voucher for another weekday → refused today (Pakistan time)", r.status === 400 && /redemption hours/.test(r.json?.message || ""), brief(r));
  const k1 = await claim(vCash.json._id, T.S4);
  const bal0 = rows("EngagementProfile", (p) => same(p.user, ids.S4))[0].points.balance;
  const lk = await lookupCode(codeOf(k1.json?.redemption?._id));
  r = await use(k1.json?.redemption?._id, { billAmount: 1000, confirmation: lk.json?.confirmation });
  const bal1 = rows("EngagementProfile", (p) => same(p.user, ids.S4))[0].points.balance;
  check("cashback: used by code → the student gets the 25 points", r.status === 200 && bal1 - bal0 === 25, `${brief(r)} ${bal0}→${bal1}`);
  r = await scanAt(c3.json.redemption._id, T.S3);
  check("a code-only voucher can't be scanned at the counter (409)", r.presented.status === 409, brief(r.presented));
  r = await lookupCode("TDC-NOPE-NOPE");
  check("an unknown code → 404", r.status === 404);

  console.log("── brand voucher by QR (as before): a typed code is refused");
  const q1 = await claim(vQr.json._id, T.S1);
  r = await lookupCode(codeOf(q1.json.redemption._id));
  check("typing a QR-only voucher's code → refused", r.status === 400 && /Scan this voucher/.test(r.json?.reason || ""), brief(r));
  r = await scanAt(q1.json.redemption._id, T.S1);
  check("…scanned at the counter → the review (no student shown, as before)", r.scanned?.status === 200 && r.scanned.json?.valid && r.scanned.json.redemption.user === null && !r.scanned.json.redemption.code, brief(r.scanned || r.presented));
  r = await use(q1.json.redemption._id, { billAmount: 2000, confirmation: r.scanned?.json?.confirmation });
  check("…and confirmed", r.status === 200, brief(r));

  console.log("── reward campaign by QR at counter");
  const p1 = await claim(cQr.json._id, T.S1);
  check("claimed with points", p1.status === 201, brief(p1));
  r = await lookupCode(codeOf(p1.json.redemption._id));
  check("typing its code → refused (QR only)", r.status === 400, brief(r));
  r = await scanAt(p1.json.redemption._id, T.S1, T.B);
  check("another brand's counter QR → refused (only the reward's own brands)", r.presented.status === 403, brief(r.presented));
  r = await scanAt(p1.json.redemption._id, T.S1);
  check("its own brand's counter → the review, first name + university", r.scanned?.status === 200 && r.scanned.json?.valid && r.scanned.json.redemption.user?.name === "Sana" && leaks(r.scanned.text).length === 0, brief(r.scanned || r.presented));
  const confirmQr = r.scanned?.json?.confirmation;
  r = await use(p1.json.redemption._id, { billAmount: 1000 });
  check("…confirming without the scan's token → refused", r.status === 403, brief(r));
  r = await use(p1.json.redemption._id, { billAmount: 1000, confirmation: confirmQr });
  check("…with it → used (10% of PKR 1,000)", r.status === 200 && r.json?.redemption?.bill?.discountAmount === 100, brief(r));

  console.log("── both: one claim, one use");
  const b1 = await claim(cBoth.json._id, T.S2);
  const viaScan = await scanAt(b1.json.redemption._id, T.S2);
  const viaCode = await lookupCode(codeOf(b1.json.redemption._id));
  check("the campaign by both: a scan and the typed code both reach the review", viaScan.scanned?.json?.valid === true && viaCode.json?.valid === true, `${brief(viaScan.scanned || viaScan.presented)} / ${brief(viaCode)}`);
  const race = await Promise.all([use(b1.json.redemption._id, { billAmount: 1000, confirmation: viaScan.scanned?.json?.confirmation }), use(b1.json.redemption._id, { billAmount: 1000, confirmation: viaCode.json?.confirmation })]);
  check("…confirmed both ways at once → exactly one use, the second refused", race.filter((x) => x.status === 200).length === 1 && race.filter((x) => x.status === 400).length === 1, statuses(race));
  const vb = await claim(vBoth.json._id, T.S3);
  const vbScan = await scanAt(vb.json.redemption._id, T.S3);
  const vbCode = await lookupCode(codeOf(vb.json.redemption._id));
  const vbRace = await Promise.all([use(vb.json.redemption._id, { billAmount: 2000, confirmation: vbCode.json?.confirmation }), use(vb.json.redemption._id, { billAmount: 2000, confirmation: vbScan.scanned?.json?.confirmation })]);
  check("the voucher by both: the same, one use only", vbScan.scanned?.json?.valid === true && vbCode.json?.valid === true && vbRace.filter((x) => x.status === 200).length === 1, statuses(vbRace));
  r = await call("GET", "/api/engagement/rewards/my-redemptions", { tok: T.S3 });
  check("my codes list the methods of each code", JSON.stringify((r.json || []).find((x) => same(x._id, vb.json.redemption._id))?.redeemMethods) === '["qr","code"]', brief(r));

  console.log("── reward campaign by code (as before)");
  const o1 = await claim(cCode.json._id, T.S4);
  r = await lookupCode(codeOf(o1.json.redemption._id));
  check("typed code → valid", r.status === 200 && r.json?.valid === true, brief(r));
  r = await use(o1.json.redemption._id, { billAmount: 1000 });
  check("…used as before, without a token (a code-only reward)", r.status === 200, brief(r));

  console.log("── add-only while codes are out");
  const held = await claim(cCode.json._id, T.S1);
  r = await call("PUT", `${ADMIN}/rewards/${cCode.json._id}`, { tok: T.admin, body: { redeemMethods: ["qr"] } });
  check("dropping Promo code while a student holds a code → 409 with the count", r.status === 409 && r.json?.code === "REDEEM_METHOD_IN_USE" && r.json?.heldCodes === 1, brief(r));
  r = await call("PUT", `${ADMIN}/rewards/${cCode.json._id}`, { tok: T.admin, body: { redeemMethods: ["qr", "code"] } });
  check("adding QR at counter → saved", r.status === 200 && JSON.stringify(rows("Reward", (x) => same(x._id, cCode.json._id))[0].redeemMethods) === '["qr","code"]', brief(r));
  r = await scanAt(held.json.redemption._id, T.S1);
  check("…the code held before keeps its own methods (code only: not scannable)", r.presented.status === 409, brief(r.presented));
  r = await call("PUT", `${ADMIN}/rewards/${cCode.json._id}`, { tok: T.admin, body: { redeemMethod: "qr" } });
  check("an older form's single method on edit changes nothing", r.status === 200 && JSON.stringify(rows("Reward", (x) => same(x._id, cCode.json._id))[0].redeemMethods) === '["qr","code"]', brief(r));
  r = await call("PUT", `${ADMIN}/rewards/${vQr.json._id}`, { tok: T.admin, body: { redeemMethods: ["code"] } });
  check("dropping a method with no active codes (QR voucher's only code is used) → allowed", r.status === 200, brief(r));

  console.log("── gifts: a code-redeemable voucher gets a new code");
  const poolV = await voucher("gift voucher by both", ["qr", "code"], { poolOnly: true });
  const giftCampaign = await call("POST", `${ADMIN}/voucher-campaigns`, { tok: T.admin, body: { title: "Giftable", description: "", active: true, strategy: "fixed", giftable: true, pool: [{ reward: poolV.json._id, weight: 1 }] } });
  const g = await call("POST", `/api/engagement/voucher-campaigns/${giftCampaign.json?._id}/claim`, { tok: T.S2, body: {} });
  const giftId = g.json?.redemption?._id;
  check("a campaign voucher copies the voucher's methods", rows("RewardRedemption", (x) => same(x._id, giftId))[0]?.snapshot?.redeemMethods?.join() === "qr,code", `${giftCampaign.status} ${g.status}`);
  const oldCode = codeOf(giftId);
  const invite = await call("POST", `/api/engagement/rewards/redemptions/${giftId}/gift`, { tok: T.S2, body: { email: "student4@test.local" } });
  const accepted = await call("POST", "/api/engagement/rewards/gifts/accept", { tok: T.S4, body: { token: invite.json?.token } });
  const newCode = codeOf(giftId);
  check("gift accepted → the voucher has a new code", invite.status === 201 && accepted.status === 200 && newCode && newCode !== oldCode, `${invite.status} ${accepted.status}`);
  r = await lookupCode(oldCode);
  check("…the giver's old code → not found", r.status === 404, brief(r));
  r = await lookupCode(newCode);
  check("…the new code → valid", r.status === 200 && r.json?.valid === true, brief(r));

  console.log("── wallet campaigns: only the methods every voucher shares");
  const wA = await call("POST", `${ADMIN}/rewards`, { tok: T.admin, body: { title: "wallet A", active: true, brands: [String(ids.A)], claimMode: "free", costPoints: 0, validDays: 7, perUserLimit: 1, redeemMethods: ["qr", "code"], benefit: { kind: "percent", value: 10 }, voucher: { version: 2, totalStock: 5, poolOnly: true } } });
  const wB = await call("POST", `${ADMIN}/rewards`, { tok: T.admin, body: { title: "wallet B", active: true, brands: [String(ids.B)], claimMode: "free", costPoints: 0, validDays: 7, perUserLimit: 1, redeemMethods: ["code"], benefit: { kind: "percent", value: 10 }, voucher: { version: 2, totalStock: 5, poolOnly: true } } });
  const wC = await call("POST", `${ADMIN}/rewards`, { tok: T.admin, body: { title: "wallet C", active: true, brands: [String(ids.A)], claimMode: "free", costPoints: 0, validDays: 7, perUserLimit: 1, redeemMethods: ["qr"], benefit: { kind: "percent", value: 10 }, voucher: { version: 2, totalStock: 5, poolOnly: true } } });
  const pass = await call("POST", `${ADMIN}/voucher-campaigns`, { tok: T.admin, body: { title: "Pass", description: "", active: true, scope: "pass", strategy: "equal", pool: [{ reward: wA.json._id, weight: 1 }, { reward: wB.json._id, weight: 1 }] } });
  const wallet = await call("POST", `/api/engagement/voucher-campaigns/${pass.json?._id}/claim`, { tok: T.S5, body: {} });
  check("a wallet of [qr, code] + [code] redeems by code only", wallet.status === 201 && rows("RewardRedemption", (x) => same(x._id, wallet.json?.redemption?._id))[0]?.snapshot?.redeemMethods?.join() === "code", `${pass.status} ${wallet.status}`);
  r = await call("POST", `${ADMIN}/voucher-campaigns`, { tok: T.admin, body: { title: "No shared way", description: "", active: true, scope: "pass", strategy: "equal", pool: [{ reward: wB.json._id, weight: 1 }, { reward: wC.json._id, weight: 1 }] } }); // B: code only, A: QR only
  check("a wallet whose vouchers share no method → 400 with a plain message", r.status === 400 && /share a way to redeem/.test(r.json?.message || ""), brief(r));

  console.log("── today's data: unchanged and working as before");
  r = await lookupCode("TDC-LGQR-0001");
  check("an older QR voucher's code typed → refused, as before", r.status === 400, brief(r));
  r = await scanAt(ids.hLegacyQr, T.S5);
  check("…scanned → valid, as before", r.scanned?.status === 200 && r.scanned.json?.valid === true, brief(r.scanned || r.presented));
  r = await scanAt(ids.hLegacyCode, T.S5);
  check("an older code reward can't be scanned, as before", r.presented.status === 409, brief(r.presented));
  r = await lookupCode("TDC-LGCD-0002");
  check("…its code typed → valid", r.status === 200 && r.json?.valid === true && r.json?.redemption?.reward?.redeemMethods?.join() === "code", brief(r));
  r = await use(ids.hLegacyCode, { billAmount: 1000 });
  check("…and used without a token, as before", r.status === 200, brief(r));
  const legacyAfter = rows("Reward", (x) => [ids.RLegacyQr, ids.RLegacyCode].some((y) => same(y, x._id)));
  check("the older rewards gained no stored methods (nothing rewritten)", legacyAfter.every((x) => !("redeemMethods" in x)) && rows("RewardRedemption", (x) => [ids.hLegacyQr, ids.hLegacyCode].some((y) => same(y, x._id))).every((x) => !x.snapshot?.redeemMethods));
  check("…and the older rewards are otherwise untouched", JSON.stringify(rows("Reward", (x) => [ids.RLegacyQr, ids.RLegacyCode].some((y) => same(y, x._id)))) === JSON.stringify(JSON.parse(legacyBefore).filter((x) => [ids.RLegacyQr, ids.RLegacyCode].some((y) => same(y, x._id)))));

  server.close();
  const failed = results.filter((x) => !x).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error("FATAL", e); process.exit(2); });
