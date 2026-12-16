// feat/redeem-method, the hard rule: every reward, held code and offer that is live today keeps claiming and redeeming
// exactly as before, and now says how it is redeemed. Seeded straight into the store in production's shapes (each old
// "kind", a legacy voucher without a version, a QR brand voucher, a campaign voucher, held codes, every offer mix).
// The redeem method is derived (utils/redeemMethod), so the stored documents must not change at all.
//   node tests/redeem-method/run.js [serverDir]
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
for (const m of ["User", "Offer", "PromoCode", "Reward", "RewardRedemption", "EngagementProfile", "PointsLedger", "RedemptionGuard", "Notification", "PendingScan", "VoucherCampaign", "University"]) reqS(`./models/${m}`);
const Offer = reqS("./models/Offer");
const PromoCode = reqS("./models/PromoCode");
const redeem = reqS("./utils/redeemMethod");

const app = express();
app.set("io", { to: () => ({ emit() {} }), emit() {} });
app.use(express.json());
app.use("/api/offers", reqS("./routes/offer.routes"));
app.use("/api/admin/engagement", reqS("./routes/adminEngagement.routes"));
app.use("/api/engagement", reqS("./routes/engagement.routes"));

// ---------- today's data ----------
const oid = () => new mongoose.Types.ObjectId();
const ids = {};
for (const k of ["A", "B", "S1", "S2", "S3", "S4", "admin", "uni", "branch", "RPromo", "RPerk", "RCard", "RV1", "RQr", "RPool", "VC", "hCode", "hPerk", "hQr", "oStore", "oOnline", "oBoth", "oNone"]) ids[k] = oid();
const now = Date.now();
const DAY = 864e5;
const user = (id, role, name, extra = {}) => ({ _id: id, name, email: `${name}@test.local`, password: "$2a$04$seedhashseedhashseedhashseedhashseedhashseedhashseedha", role, status: "Verified", accountStatus: "active", brandApprovalStatus: role === "brand" ? "approved" : undefined, createdAt: new Date(now - 90 * DAY), updatedAt: new Date(now - 90 * DAY), ...extra });
fake.seed(coll("University"), [{ _id: ids.uni, name: "SZABIST", status: "approved" }]);
fake.seed(coll("User"), [
  user(ids.A, "brand", "brandA", { brandName: "Alpha Cafe" }), user(ids.B, "brand", "brandB", { brandName: "Beta" }),
  ...["S1", "S2", "S3", "S4"].map((k, i) => user(ids[k], "student", `student${i + 1}`, { university: ids.uni, rollNo: `21K-${i}`, gender: "Female", city: "Karachi" })),
  user(ids.admin, "admin", "admin"),
]);
fake.seed("branches", [{ _id: ids.branch, brand: ids.A, name: "Main counter" }]);
const reward = (id, title, extra) => ({ _id: id, title, description: "", costPoints: 40, claimMode: "points", active: true, perUserLimit: 1, stock: 50, brand: ids.A, validDays: 30, createdAt: new Date(now - 60 * DAY), updatedAt: new Date(now - 60 * DAY), ...extra });
fake.seed(coll("Reward"), [
  reward(ids.RPromo, "promo kind", { kind: "promo_code" }),
  reward(ids.RPerk, "perk kind", { kind: "brand_perk" }),
  reward(ids.RCard, "tdc card kind", { kind: "tdc_card_discount", brand: null }),
  // a legacy brand voucher from before QR vouchers (no version): codes are typed at the counter
  reward(ids.RV1, "legacy voucher", { kind: "promo_code", brand: null, brands: [ids.A], stock: null, claimMode: "free", costPoints: 0, benefit: { kind: "percent", value: 10, maxDiscountAmount: 1000 }, voucher: { totalStock: 20 } }),
  reward(ids.RQr, "QR voucher", { kind: "promo_code", brand: null, brands: [ids.A], stock: null, claimMode: "free", costPoints: 0, benefit: { kind: "percent", value: 20, maxDiscountAmount: 500 }, voucher: { version: 2, totalStock: 20 } }),
  reward(ids.RPool, "campaign voucher", { kind: "promo_code", brand: null, brands: [ids.B], stock: null, claimMode: "free", costPoints: 0, benefit: { kind: "percent", value: 15 }, voucher: { version: 2, poolOnly: true, totalStock: 10 } }),
]);
fake.seed(coll("VoucherCampaign"), [{ _id: ids.VC, title: "Welcome campaign", description: "", active: true, distribution: "open", scope: "single", strategy: "fixed", pool: [{ reward: ids.RPool, weight: 1 }], issueLimit: 10, audience: { universities: [ids.uni] }, createdAt: new Date(now - 10 * DAY) }]);
fake.seed(coll("EngagementProfile"), ["S1", "S2", "S3", "S4"].map((k) => ({ _id: oid(), user: ids[k], points: { balance: 500, lifetime: 500 } })));
fake.seed(coll("RewardRedemption"), [
  { _id: ids.hCode, user: ids.S4, reward: ids.RPromo, rewardBrand: ids.A, code: "TDC-HELD-0001", costPoints: 40, status: "active", promoCode: "TDC-HELD-0001", expiresAt: new Date(now + 20 * DAY), snapshot: { title: "promo kind", kind: "promo_code", brand: ids.A }, createdAt: new Date(now - 3 * DAY) },
  { _id: ids.hPerk, user: ids.S4, reward: ids.RPerk, rewardBrand: ids.A, code: "TDC-HELD-0002", costPoints: 40, status: "active", promoCode: null, expiresAt: new Date(now + 20 * DAY), snapshot: { title: "perk kind", kind: "brand_perk", brand: ids.A }, createdAt: new Date(now - 3 * DAY) },
  { _id: ids.hQr, user: ids.S4, reward: ids.RQr, rewardBrand: ids.A, code: "TDC-HELD-0003", costPoints: 0, status: "active", expiresAt: new Date(now + 5 * DAY),
    snapshot: { title: "QR voucher", kind: "promo_code", brands: [ids.A], benefit: { kind: "percent", value: 20, maxDiscountAmount: 500 }, voucher: { version: 2 } }, createdAt: new Date(now - 1 * DAY) },
]);
const offer = (id, title, extra) => ({ _id: id, brand: ids.B, title, discountPercentage: 20, category: "Cafe & Coffee", status: "active", claimedBy: [], redemptions: [], promoCodesGenerated: [], createdAt: new Date(now - 30 * DAY), updatedAt: new Date(now - 30 * DAY), ...extra });
fake.seed(coll("Offer"), [
  offer(ids.oStore, "in-store", { isInStore: true, isOnline: false }), offer(ids.oOnline, "online", { isInStore: false, isOnline: true }),
  offer(ids.oBoth, "both", { isInStore: true, isOnline: true }), offer(ids.oNone, "legacy none", { isInStore: false, isOnline: false }),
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
const brief = (r) => `${r.status} ${(r.json?.message || r.json?.reason || "").toString().slice(0, 90)}`;
const snap = (model) => JSON.stringify(rows(model).map((d) => ({ ...d, updatedAt: undefined })).sort((a, b) => String(a._id).localeCompare(String(b._id))));

(async () => {
  const server = app.listen(0); PORT = server.address().port;
  const T = Object.fromEntries([["A", "brand"], ["B", "brand"], ["S1", "student"], ["S2", "student"], ["S3", "student"], ["S4", "student"], ["admin", "admin"]].map(([k, r]) => [k, token(k, r)]));
  const before = { Reward: snap("Reward"), RewardRedemption: snap("RewardRedemption"), Offer: snap("Offer") };
  let r;

  console.log("── the method of each live reward (derived, nothing stored)");
  check("utils: QR voucher → qr; legacy voucher, no voucher → code", redeem.rewardRedeemMethod({ voucher: { version: 2 } }) === "qr" && redeem.rewardRedeemMethod({ voucher: { totalStock: 1 } }) === "code" && redeem.rewardRedeemMethod({}) === "code");
  check("utils: offers → in-store qr, online code, both, none", JSON.stringify([ids.oStore, ids.oOnline, ids.oBoth, ids.oNone].map((id) => redeem.offerRedeemMethods(rows("Offer", (o) => same(o._id, id))[0]))) === JSON.stringify([["qr"], ["code"], ["qr", "code"], []]));
  check("labels: QR at counter / Promo code", redeem.redeemLabel("qr") === "QR at counter" && redeem.redeemLabel("code") === "Promo code");
  r = await call("GET", "/api/admin/engagement/rewards", { tok: T.admin });
  const method = (id) => (r.json || []).find((x) => same(x._id, id))?.redeemMethod;
  check("admin list: promo / perk / tdc-card kinds and the legacy voucher → Promo code", ["RPromo", "RPerk", "RCard", "RV1"].every((k) => method(ids[k]) === "code"), ["RPromo", "RPerk", "RCard", "RV1"].map((k) => method(ids[k])).join(","));
  check("admin list: the QR voucher and the campaign voucher → QR at counter", method(ids.RQr) === "qr" && method(ids.RPool) === "qr");
  r = await call("GET", "/api/engagement/rewards", { tok: T.S1 });
  const listed = (id) => (r.json || []).find((x) => same(x._id, id));
  check("student catalog: each reward carries its method", listed(ids.RPromo)?.redeemMethod === "code" && listed(ids.RQr)?.redeemMethod === "qr", `${r.status} ${listed(ids.RPromo)?.redeemMethod} ${listed(ids.RQr)?.redeemMethod}`);
  check("student catalog: the live voucher campaign → QR at counter", listed(ids.VC)?.voucherCampaign === true && listed(ids.VC)?.redeemMethod === "qr", JSON.stringify(listed(ids.VC)?.redeemMethod));
  r = await call("GET", "/api/engagement/rewards/my-redemptions", { tok: T.S4 });
  const held = (id) => (r.json || []).find((x) => same(x._id, id))?.redeemMethod;
  check("held codes: promo and perk codes → Promo code, the held QR voucher → QR at counter", held(ids.hCode) === "code" && held(ids.hPerk) === "code" && held(ids.hQr) === "qr", `${held(ids.hCode)} ${held(ids.hPerk)} ${held(ids.hQr)}`);

  console.log("── claiming and redeeming exactly as before");
  r = await call("POST", `/api/engagement/rewards/${ids.RPromo}/redeem`, { tok: T.S1 });
  check("a promo-kind reward claims → 201, Promo code", r.status === 201 && r.json?.redemption?.redeemMethod === "code", brief(r));
  check("…and still stores the promo code as before", rows("RewardRedemption", (x) => same(x._id, r.json?.redemption?._id))[0]?.promoCode === r.json?.redemption?.code);
  r = await call("POST", `/api/engagement/rewards/${ids.RPerk}/redeem`, { tok: T.S1 });
  check("a brand-perk reward claims → 201, and (as before) stores no promo code", r.status === 201 && rows("RewardRedemption", (x) => same(x._id, r.json?.redemption?._id))[0]?.promoCode === null, brief(r));
  r = await call("POST", `/api/engagement/rewards/${ids.RCard}/redeem`, { tok: T.S1 });
  check("a tdc-card reward claims → 201", r.status === 201, brief(r));
  r = await call("POST", "/api/engagement/brand/redemptions/lookup", { tok: T.A, body: { code: "TDC-HELD-0001" } });
  check("the brand looks up a held code → valid, Promo code", r.status === 200 && r.json?.valid === true && r.json?.redemption?.reward?.redeemMethod === "code", brief(r));
  r = await call("POST", `/api/engagement/brand/redemptions/${ids.hCode}/use`, { tok: T.A, body: { billAmount: 1000 } });
  check("…and uses it", r.status === 200, brief(r));
  r = await call("POST", "/api/engagement/brand/redemptions/lookup", { tok: T.A, body: { code: "TDC-HELD-0003" } });
  check("a held QR voucher still can't be typed in (scan only, as before)", r.status === 400 && r.json?.valid === false, brief(r));
  const counter = await call("POST", "/api/engagement/brand/voucher-counter", { tok: T.A });
  const presented = await call("POST", `/api/engagement/rewards/redemptions/${ids.hQr}/counter`, { tok: T.S4, body: { qr: counter.json?.qr } });
  const ready = await call("GET", `/api/engagement/brand/voucher-counter/${counter.json?.id}`, { tok: T.A });
  const scanned = await call("POST", "/api/engagement/brand/redemptions/lookup", { tok: T.A, body: { qr: ready.json?.qr } });
  check("…scanned at the counter it is valid, QR at counter", presented.status < 300 && scanned.status === 200 && scanned.json?.valid === true && scanned.json?.redemption?.reward?.redeemMethod === "qr", `${presented.status} ${brief(scanned)}`);
  r = await call("POST", `/api/engagement/brand/redemptions/${ids.hQr}/use`, { tok: T.A, body: { confirmation: scanned.json?.confirmation, billAmount: 2000, branchId: String(ids.branch) } });
  check("…and is applied", r.status === 200, brief(r));
  r = await call("POST", `/api/engagement/voucher-campaigns/${ids.VC}/claim`, { tok: T.S2, body: {} });
  check("the live campaign still hands out its voucher", r.status === 201, brief(r));
  r = await call("GET", "/api/engagement/brand/redemptions", { tok: T.A });
  check("the brand's code list says Promo code", r.status === 200 && (r.json?.items || []).length > 0 && r.json.items.every((x) => x.redeemMethod === "code"), brief(r));

  console.log("── editing live rewards");
  const rewardRow = (id) => rows("Reward", (x) => same(x._id, id))[0];
  r = await call("PUT", `/api/admin/engagement/rewards/${ids.RPerk}`, { tok: T.admin, body: { title: "perk kind (edited)" } });
  check("an edit without a method (as the old form sends) → saved; its kind is left alone", r.status === 200 && rewardRow(ids.RPerk).kind === "brand_perk" && rewardRow(ids.RPerk).title === "perk kind (edited)", brief(r));
  r = await call("PUT", `/api/admin/engagement/rewards/${ids.RPerk}`, { tok: T.admin, body: { kind: "tdc_card_discount" } });
  check("…sending a kind changes nothing (no longer accepted)", r.status === 200 && rewardRow(ids.RPerk).kind === "brand_perk", brief(r));
  r = await call("PUT", `/api/admin/engagement/rewards/${ids.RPerk}`, { tok: T.admin, body: { redeemMethod: "code", title: "perk kind" } });
  check("…its own method → saved", r.status === 200, brief(r));
  // feat/redeem-methods: methods are add-only while students hold codes; an older form's single field changes nothing on edit
  r = await call("PUT", `/api/admin/engagement/rewards/${ids.RPerk}`, { tok: T.admin, body: { redeemMethod: "qr" } });
  check("…an older form's single method on edit changes nothing", r.status === 200 && !rewardRow(ids.RPerk).redeemMethods, brief(r));
  r = await call("PUT", `/api/admin/engagement/rewards/${ids.RPerk}`, { tok: T.admin, body: { redeemMethods: ["qr"] } });
  check("…dropping Promo code while students hold its codes → 409", r.status === 409 && r.json?.code === "REDEEM_METHOD_IN_USE", brief(r));
  r = await call("PUT", `/api/admin/engagement/rewards/${ids.RPerk}`, { tok: T.admin, body: { redeemMethods: ["qr", "code"] } });
  check("…adding QR at counter → saved (both)", r.status === 200 && JSON.stringify(rewardRow(ids.RPerk).redeemMethods) === '["qr","code"]', brief(r));

  console.log("── new rewards: one required choice");
  const campaign = { title: "new campaign", costPoints: 30, claimMode: "points", active: false, brands: [String(ids.A)], validDays: 30, perUserLimit: 1 };
  r = await call("POST", "/api/admin/engagement/rewards", { tok: T.admin, body: campaign });
  check("no method → 400 with a plain message", r.status === 400 && /QR at counter, promo code or both/.test(r.json?.message || ""), brief(r));
  r = await call("POST", "/api/admin/engagement/rewards", { tok: T.admin, body: { ...campaign, redeemMethod: "tdc_card" } });
  check("an unknown method (\"tdc card\") → 400", r.status === 400, brief(r));
  r = await call("POST", "/api/admin/engagement/rewards", { tok: T.admin, body: { ...campaign, redeemMethod: "qr" } });
  check("a reward campaign by QR at counter → 201 (any type can use any method since feat/redeem-methods)", r.status === 201 && JSON.stringify(r.json?.redeemMethods) === '["qr"]', brief(r));
  r = await call("POST", "/api/admin/engagement/rewards", { tok: T.admin, body: { ...campaign, redeemMethod: "code", kind: "brand_perk" } });
  check("Promo code → 201, Promo code; a sent kind is ignored", r.status === 201 && r.json?.kind !== "brand_perk", `${brief(r)} kind=${r.json?.kind}`);
  const qrBody = { title: "new QR voucher", active: false, brands: [String(ids.A)], claimMode: "free", costPoints: 0, validDays: 7, benefit: { kind: "percent", value: 10 }, voucher: { version: 2, totalStock: 5 } };
  r = await call("POST", "/api/admin/engagement/rewards", { tok: T.admin, body: { ...qrBody, redeemMethod: "code" } });
  check("a QR brand voucher by promo code → 201", r.status === 201 && JSON.stringify(r.json?.redeemMethods) === '["code"]', brief(r));
  r = await call("POST", "/api/admin/engagement/rewards", { tok: T.admin, body: { ...qrBody, redeemMethod: "qr" } });
  check("QR at counter with a QR brand voucher → 201", r.status === 201 && redeem.rewardRedeemMethod(r.json) === "qr", brief(r));

  console.log("── nothing live was rewritten");
  const seededIds = new Set(["RPromo", "RCard", "RV1", "RQr", "RPool"].map((k) => String(ids[k])));
  const noStock = (list) => JSON.stringify(JSON.parse(list).filter((d) => seededIds.has(String(d._id))).map((d) => ({ ...d, stock: undefined })));
  check("the seeded rewards nobody edited are unchanged apart from stock", noStock(before.Reward) === noStock(snap("Reward")));
  check("…and stock moved only by the one claim each (as before)", ["RPromo", "RCard"].every((k) => rows("Reward", (d) => same(d._id, ids[k]))[0].stock === 49) && rows("Reward", (d) => same(d._id, ids.RQr))[0].stock === null);
  check("the seeded offers are byte-for-byte the same", before.Offer === snap("Offer"));
  check("no reward or held code gained a stored redeemMethod field", rows("Reward").every((d) => !("redeemMethod" in d)) && rows("RewardRedemption").every((d) => !("redeemMethod" in d)));

  server.close();
  const failed = results.filter((x) => !x).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error("FATAL", e); process.exit(2); });
