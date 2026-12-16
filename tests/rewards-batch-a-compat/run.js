// fix/rewards-batch-a, the hard rule: everything that is live today keeps claiming and redeeming exactly as before.
// Seeded straight into the store in the shape production holds today (no validUntil field, legacy perUserLimit 0,
// "kind", an "All brands" reward, offers saved before a redeem method was required, promo codes and reward codes
// made by the old Math.random generator, a v2 brand voucher, a voucher campaign), then run through the real routes.
//   node tests/rewards-batch-a-compat/run.js [serverDir]
// Real routes, models and services; MongoDB is tests/hide-user-secrets/fake-mongo.js (unique indexes enforced,
// requests interleaved at every await), Cloudinary, e-mail, Expo and outgoing HTTP are stubbed. No database, no
// network, no .env.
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
for (const m of ["User", "Offer", "PromoCode", "Reward", "RewardRedemption", "EngagementProfile", "PointsLedger", "RedemptionGuard", "Notification", "PendingScan", "VoucherCampaign", "University"]) reqS(`./models/${m}`);
const Offer = reqS("./models/Offer");
const PromoCode = reqS("./models/PromoCode");
const Reward = reqS("./models/Reward");
const offerExpiry = (() => { try { return reqS("./services/offerExpiry"); } catch { return null; } })(); // null only when run against the code before batch A

const app = express();
app.set("io", { to: () => ({ emit() {} }), emit() {} });
app.use(express.json());
app.use("/api/offers", reqS("./routes/offer.routes"));
app.use("/api/promo-codes", reqS("./routes/promoCode.routes"));
app.use("/api/admin/engagement", reqS("./routes/adminEngagement.routes"));
app.use("/api/engagement", reqS("./routes/engagement.routes"));

// ---------- today's data, as production holds it ----------
const oid = () => new mongoose.Types.ObjectId();
const ids = {};
for (const k of ["A", "B", "C", "S1", "S2", "S3", "S4", "admin", "uni", "branch", "oBoth", "oOnline", "oNoMethod", "RLegacy", "RAll", "RCard", "RVoucher", "RPool", "VC", "codeHeld", "qrHeld"]) ids[k] = oid();
const now = Date.now();
const DAY = 864e5;
const user = (id, role, name, extra = {}) => ({ _id: id, name, email: `${name}@test.local`, password: "$2a$04$seedhashseedhashseedhashseedhashseedhashseedhashseedha", role, status: "Verified", accountStatus: "active", brandApprovalStatus: role === "brand" ? "approved" : undefined, createdAt: new Date(now - 90 * DAY), updatedAt: new Date(now - 90 * DAY), ...extra });
fake.seed(coll("University"), [{ _id: ids.uni, name: "SZABIST", status: "approved" }]);
fake.seed(coll("User"), [
  user(ids.A, "brand", "brandA", { brandName: "Alpha Cafe" }), user(ids.B, "brand", "brandB", { brandName: "Beta" }), user(ids.C, "brand", "brandC", { brandName: "Cosmo" }),
  ...["S1", "S2", "S3", "S4"].map((k, i) => user(ids[k], "student", `student${i + 1}`, { university: ids.uni, rollNo: `21K-${i}`, gender: "Female", city: "Karachi" })),
  user(ids.admin, "admin", "admin"),
]);
fake.seed("branches", [{ _id: ids.branch, brand: ids.A, name: "Main counter" }]);
// offers saved before batch A: no validUntil key at all; one saved with neither in-store nor online
const offer = (id, brand, title, extra = {}) => ({ _id: id, brand, title, discountPercentage: 20, category: "Cafe & Coffee", isOnline: true, isInStore: true, status: "active", claimedBy: [], redemptions: [], promoCodesGenerated: [], createdAt: new Date(now - 30 * DAY), updatedAt: new Date(now - 30 * DAY), ...extra });
fake.seed(coll("Offer"), [
  offer(ids.oBoth, ids.A, "Alpha 20%"),
  offer(ids.oOnline, ids.B, "Beta online", { isInStore: false, claimedBy: [ids.S1] }),
  offer(ids.oNoMethod, ids.C, "Cosmo legacy", { isInStore: false, isOnline: false }),
]);
// an active promo code from the old generator (0, O, 1 and I are not in the new alphabet)
fake.seed(coll("PromoCode"), [{ _id: oid(), code: "BET0O1I", offer: ids.oOnline, student: ids.S1, brand: ids.B, discountPercentage: 20, offerTitle: "Beta online", brandName: "Beta", status: "active", externalProvider: "none", expiresAt: new Date(now + 5 * DAY), maxUses: 1, usedCount: 0, generatedAt: new Date(now - 2 * DAY), createdAt: new Date(now - 2 * DAY) }]);
fake.seed(coll("Reward"), [
  // perUserLimit 0 = no limit (the old meaning), kind still set
  { _id: ids.RLegacy, title: "legacy coffee", costPoints: 50, claimMode: "points", active: true, perUserLimit: 0, stock: null, brand: ids.A, kind: "promo_code", validDays: 30, createdAt: new Date(now - 60 * DAY) },
  // "All brands": no brand, no brands
  { _id: ids.RAll, title: "all brands 10%", costPoints: 40, claimMode: "points", active: true, perUserLimit: 1, stock: 100, brand: null, kind: "tdc_card_discount", validDays: 30, createdAt: new Date(now - 60 * DAY) },
  { _id: ids.RCard, title: "brand perk", costPoints: 30, claimMode: "points", active: true, perUserLimit: 2, stock: 10, brand: ids.B, kind: "brand_perk", validDays: 30, createdAt: new Date(now - 60 * DAY) },
  // a v2 brand voucher (QR at counter)
  { _id: ids.RVoucher, title: "QR campus drop", costPoints: 0, claimMode: "free", active: true, perUserLimit: 1, stock: null, brand: null, brands: [ids.A], kind: "promo_code", validDays: 7,
    benefit: { kind: "percent", value: 20, maxDiscountAmount: 500 }, voucher: { version: 2, totalStock: 20 }, createdAt: new Date(now - 10 * DAY) },
  // the voucher a campaign hands out
  { _id: ids.RPool, title: "campaign voucher", costPoints: 0, claimMode: "free", active: true, perUserLimit: 1, stock: null, brand: null, brands: [ids.B], kind: "promo_code", validDays: 7,
    benefit: { kind: "percent", value: 15 }, voucher: { version: 2, poolOnly: true, totalStock: 10 }, createdAt: new Date(now - 10 * DAY) },
]);
fake.seed(coll("VoucherCampaign"), [{ _id: ids.VC, title: "Welcome campaign", description: "", active: true, distribution: "open", scope: "single", strategy: "fixed",
  pool: [{ reward: ids.RPool, weight: 1 }], issueLimit: 10, audience: { universities: [ids.uni] }, createdAt: new Date(now - 10 * DAY) }]);
fake.seed(coll("EngagementProfile"), ["S1", "S2", "S3", "S4"].map((k) => ({ _id: oid(), user: ids[k], points: { balance: 500, lifetime: 500 } })));
// codes students hold right now (old TDC-XXXX-XXXX format)
fake.seed(coll("RewardRedemption"), [
  { _id: ids.codeHeld, user: ids.S4, reward: ids.RLegacy, rewardBrand: ids.A, code: "TDC-0O1I-AB12", costPoints: 50, status: "active", expiresAt: new Date(now + 20 * DAY), snapshot: { title: "legacy coffee", brand: ids.A }, createdAt: new Date(now - 3 * DAY) },
  { _id: ids.qrHeld, user: ids.S4, reward: ids.RVoucher, rewardBrand: ids.A, code: "TDC-QRHE-LD01", costPoints: 0, status: "active", expiresAt: new Date(now + 5 * DAY),
    snapshot: { title: "QR campus drop", brands: [ids.A], benefit: { kind: "percent", value: 20, maxDiscountAmount: 500 }, voucher: { version: 2 } }, createdAt: new Date(now - 1 * DAY) },
]);
const token = (who, role) => jwt.sign({ id: String(ids[who]), role }, "test-only", { expiresIn: "1h" });

// ---------- HTTP ----------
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
const sts = (rs) => rs.map((r) => r.status).join(",");
const brief = (r) => `${r.status} ${(r.json?.message || r.json?.reason || r.json?.code || "").toString().slice(0, 80)}`;
const offerRow = (id) => rows("Offer", (o) => same(o._id, id))[0];

(async () => {
  const server = app.listen(0); PORT = server.address().port;
  const T = Object.fromEntries([["A", "brand"], ["B", "brand"], ["C", "brand"], ["S1", "student"], ["S2", "student"], ["S3", "student"], ["S4", "student"], ["admin", "admin"]].map(([k, r]) => [k, token(k, r)]));
  let r;

  console.log("── offers saved before batch A (no end date)");
  r = await call("GET", `/api/offers/brand/${ids.A}?fresh=1`, { tok: T.S2 });
  check("listed for students", r.status === 200 && (r.json || []).some((o) => same(o._id, ids.oBoth)), brief(r));
  r = await call("POST", `/api/offers/claim/${ids.oBoth}`, { tok: T.S2 });
  check("a student claims it", r.status === 200 && offerRow(ids.oBoth).claimedBy.some((s) => same(s, ids.S2)), brief(r));
  r = await call("GET", `/api/offers/can-scan/${ids.oBoth}`, { tok: T.S2 });
  check("…can scan it in store", r.status === 200 && r.json?.canScan === true, JSON.stringify(r.json));
  r = await call("POST", "/api/offers/scan-verify", { tok: T.S2, body: { offerId: String(ids.oBoth) } });
  check("…the in-store scan goes through", r.status === 200 && same(r.json?.student?.brandId, ids.A), brief(r));
  r = await call("GET", "/api/offers/claimed?fresh=1", { tok: T.S2 });
  check("…it is in the student's saved discounts", r.status === 200 && JSON.stringify(r.json).includes(String(ids.oBoth)), brief(r));
  r = await call("POST", `/api/offers/claim/${ids.oNoMethod}`, { tok: T.S3 });
  check("an offer saved with neither in-store nor online still claims as before", r.status === 200, brief(r));
  r = await call("GET", `/api/offers/brand/${ids.C}?fresh=1`, { tok: T.S3 });
  check("…and is still listed", r.status === 200 && (r.json || []).some((o) => same(o._id, ids.oNoMethod)), brief(r));
  r = await call("PUT", `/api/offers/${ids.oBoth}`, { tok: T.A, body: { title: "Alpha 20% (edited)" } });
  check("the brand edits a live offer without touching dates or method → saved, still active, no end date", r.status === 200 && offerRow(ids.oBoth).status === "active" && offerRow(ids.oBoth).validUntil == null, brief(r));

  console.log("── the end-date job on today's data");
  const writes = [];
  const origUpdate = Offer.updateOne;
  Offer.updateOne = function (...a) { writes.push(a[0]); return origUpdate.apply(this, a); };
  const logs = [];
  const origLog = console.log;
  console.log = (...a) => { logs.push(a.join(" ")); };
  const archived = offerExpiry ? await offerExpiry.archiveEndedOffers(new Date()) : -1;
  console.log = origLog;
  Offer.updateOne = origUpdate;
  check("nothing has ended → archives 0, writes nothing, logs nothing", archived === 0 && writes.length === 0 && logs.length === 0, `${archived} writes=${writes.length} logs=${logs.length}`);
  check("…all three offers still active", [ids.oBoth, ids.oOnline, ids.oNoMethod].every((id) => offerRow(id).status === "active"));
  check("the job is on by default (production, no JOB_ variable)", (() => {
    const flags = reqS("./config/featureFlags");
    const saved = { j: process.env.JOB_OFFER_EXPIRY, b: process.env.BACKGROUND_JOBS, a: process.env.APP_ENV, r: process.env.RAILWAY_ENVIRONMENT_NAME };
    delete process.env.JOB_OFFER_EXPIRY; delete process.env.BACKGROUND_JOBS; delete process.env.APP_ENV; delete process.env.RAILWAY_ENVIRONMENT_NAME;
    if (!flags.JOBS.offerExpiry) return false;
    const on = flags.jobEnabled("offerExpiry");
    process.env.BACKGROUND_JOBS = "off";
    const offWhenAllOff = !flags.jobEnabled("offerExpiry");
    delete process.env.BACKGROUND_JOBS;
    for (const [k, v] of [["JOB_OFFER_EXPIRY", saved.j], ["BACKGROUND_JOBS", saved.b], ["APP_ENV", saved.a], ["RAILWAY_ENVIRONMENT_NAME", saved.r]]) if (v !== undefined) process.env[k] = v;
    return on && offWhenAllOff;
  })());

  console.log("── an active promo code from the old generator");
  r = await call("GET", "/api/promo-codes/my-codes", { tok: T.S1 });
  check("shows as active in my codes", r.json?.promoCodes?.find((c) => c.code === "BET0O1I")?.status === "active", brief(r));
  r = await call("POST", "/api/promo-codes/generate", { tok: T.S1, body: { offerId: String(ids.oOnline) } });
  check("…still counts as the student's one active code (no second one)", r.status === 400 && /already have an active/.test(r.json?.message || ""), brief(r));
  r = await call("POST", "/api/promo-codes/brand-verify", { tok: T.B, body: { promoCode: "BET0O1I", offerId: String(ids.oOnline), billAmount: 1000 } });
  check("the brand verifies it", r.status === 200, brief(r));
  r = await call("POST", "/api/promo-codes/confirm-redemption", { tok: T.B, body: { promoCode: "BET0O1I", offerId: String(ids.oOnline), billAmount: 1000 } });
  check("…and redeems it", r.status === 200 && rows("PromoCode", (c) => c.code === "BET0O1I")[0]?.status === "used", brief(r));

  console.log("── rewards as they are today");
  const legacy = await Promise.all([1, 2, 3].map(() => call("POST", `/api/engagement/rewards/${ids.RLegacy}/redeem`, { tok: T.S1 })));
  check("perUserLimit 0 (no limit): three claims all go through", legacy.every((x) => x.status === 201), sts(legacy));
  r = await call("POST", `/api/engagement/rewards/${ids.RAll}/redeem`, { tok: T.S2 });
  check("an \"All brands\" reward still claims", r.status === 201 && r.json?.redemption?.code, brief(r));
  const allCode = r.json?.redemption?.code;
  r = await call("POST", `/api/engagement/rewards/${ids.RAll}/redeem`, { tok: T.S2 });
  check("…its limit of 1 still holds", r.status === 409, brief(r));
  r = await call("POST", "/api/engagement/brand/redemptions/lookup", { tok: T.C, body: { code: allCode } });
  check("…any brand can still look up its code (platform-wide)", r.status === 200 && r.json?.valid === true, brief(r));
  r = await call("POST", `/api/engagement/rewards/${ids.RCard}/redeem`, { tok: T.S2 });
  check("a brand_perk reward still claims", r.status === 201, brief(r));
  r = await call("PUT", `/api/admin/engagement/rewards/${ids.RLegacy}`, { tok: T.admin, body: { title: "legacy coffee (edited)" } });
  check("an admin edits a legacy reward without touching the limit → saved, still no limit", r.status === 200 && rows("Reward", (x) => same(x._id, ids.RLegacy))[0]?.perUserLimit === 0, brief(r));

  console.log("── codes students hold right now");
  r = await call("POST", "/api/engagement/brand/redemptions/lookup", { tok: T.A, body: { code: "TDC-0O1I-AB12" } });
  check("an old-format reward code is found by its brand", r.status === 200 && r.json?.valid === true, brief(r));
  r = await call("POST", `/api/engagement/brand/redemptions/${ids.codeHeld}/use`, { tok: T.A, body: { billAmount: 1000 } });
  check("…and used", r.status === 200 && rows("RewardRedemption", (x) => same(x._id, ids.codeHeld))[0]?.status === "used", brief(r));
  r = await call("DELETE", `/api/admin/engagement/rewards/${ids.RVoucher}`, { tok: T.admin });
  check("a reward with a code still held can't be deleted (pause instead)", r.status === 409 && r.json?.code === "REWARD_HAS_ACTIVE_CODES", brief(r));

  console.log("── a v2 brand voucher held today (QR at counter)");
  const counter = await call("POST", "/api/engagement/brand/voucher-counter", { tok: T.A });
  const presented = await call("POST", `/api/engagement/rewards/redemptions/${ids.qrHeld}/counter`, { tok: T.S4, body: { qr: counter.json?.qr } });
  const ready = await call("GET", `/api/engagement/brand/voucher-counter/${counter.json?.id}`, { tok: T.A });
  const scanned = await call("POST", "/api/engagement/brand/redemptions/lookup", { tok: T.A, body: { qr: ready.json?.qr } });
  check("the student scans the brand's counter QR and the brand sees it", counter.status === 201 || counter.status === 200 ? presented.status < 300 && scanned.status === 200 && scanned.json?.valid === true : false, sts([counter, presented, ready, scanned]));
  r = await call("POST", `/api/engagement/brand/redemptions/${ids.qrHeld}/use`, { tok: T.A, body: { confirmation: scanned.json?.confirmation, billAmount: 2000, branchId: String(ids.branch) } });
  check("…and applies it", r.status === 200 && rows("RewardRedemption", (x) => same(x._id, ids.qrHeld))[0]?.status === "used", brief(r));
  r = await call("POST", `/api/engagement/rewards/${ids.RVoucher}/redeem`, { tok: T.S3 });
  check("a new student still claims the same voucher", r.status === 201, brief(r));

  console.log("── a voucher campaign live today");
  r = await call("POST", `/api/engagement/voucher-campaigns/${ids.VC}/claim`, { tok: T.S1, body: {} });
  check("an eligible student claims from it", r.status === 201 && r.json?.redemption?._id, brief(r));

  server.close();
  const failed = results.filter((x) => !x).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error("FATAL", e); process.exit(2); });
