// fix/rewards-batch-a: offer end dates (Karachi), a redeem method on every offer, the new offer saved before the old
// one is archived, Karachi-day caps, expired promo codes, one promo code at a time, crypto codes, per-user limit
// (min 1 or unlimited), reward delete blocked while codes are active, brand lookup rate limit, generic 500s, and the
// removed /api/rewards copy + student-shown voucher QR.
//   node tests/rewards-batch-a/run.js [serverDir]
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
for (const m of ["User", "Offer", "PromoCode", "Reward", "RewardRedemption", "EngagementProfile", "PointsLedger", "RedemptionGuard", "Notification", "PendingScan"]) reqS(`./models/${m}`);
const Offer = reqS("./models/Offer");
const PromoCode = reqS("./models/PromoCode");
const Reward = reqS("./models/Reward");
const offerDates = reqS("./utils/offerDates");
const { archiveEndedOffers } = reqS("./services/offerExpiry");
const voucherQr = reqS("./services/engagement/voucherQr");

// ---------- app (500 bodies recorded: they must never carry internal error text) ----------
const responses = [];
const app = express();
app.set("io", { to: () => ({ emit() {} }), emit() {} });
app.use(express.json());
app.use((req, res, next) => {
  const send = res.send.bind(res);
  res.send = (body) => {
    responses.push({ url: req.originalUrl, status: res.statusCode, text: Buffer.isBuffer(body) ? body.toString() : typeof body === "string" ? body : JSON.stringify(body) });
    return send(body);
  };
  next();
});
app.use("/api/offers", reqS("./routes/offer.routes"));
app.use("/api/promo-codes", reqS("./routes/promoCode.routes"));
app.use("/api/admin/engagement", reqS("./routes/adminEngagement.routes"));
app.use("/api/engagement", reqS("./routes/engagement.routes"));

// ---------- seed ----------
const oid = () => new mongoose.Types.ObjectId();
const ids = {};
for (const k of ["A", "B", "C", "D", "S1", "S2", "S3", "S4", "admin", "oA", "oEnded", "oFuture", "oC", "oD", "RX", "RY", "RZ"]) ids[k] = oid();
const user = (id, role, name, extra = {}) => ({ _id: id, name, email: `${name}@test.local`, password: "$2a$04$seedhashseedhashseedhashseedhashseedhashseedhashseedha", role, status: "Verified", accountStatus: "active", createdAt: new Date(), updatedAt: new Date(), ...extra });
fake.seed(coll("User"), [
  user(ids.A, "brand", "brandA", { brandName: "Alpha Cafe" }), user(ids.B, "brand", "brandB", { brandName: "Beta" }),
  user(ids.C, "brand", "brandC", { brandName: "Cosmo" }), user(ids.D, "brand", "brandD", { brandName: "Delta" }),
  user(ids.S1, "student", "sana"), user(ids.S2, "student", "taha"), user(ids.S3, "student", "umar"), user(ids.S4, "student", "zara"),
  user(ids.admin, "admin", "admin"),
]);
const now = Date.now();
const DAY = 864e5;
const offer = (id, brand, title, extra = {}) => ({ _id: id, brand, title, discountPercentage: 20, category: "Cafe & Coffee", isOnline: true, isInStore: true, status: "active", claimedBy: [ids.S1, ids.S2, ids.S3, ids.S4], redemptions: [], promoCodesGenerated: [], createdAt: new Date(now - DAY), updatedAt: new Date(), ...extra });
const KARACHI_MS = 5 * 3600 * 1000;
const karachiMidnight = now - ((now + KARACHI_MS) % DAY);
const earlierToday = new Date(Math.floor((karachiMidnight + now) / 2));
const lateYesterday = new Date(karachiMidnight - 30 * 60000);
const red = (student, at) => ({ _id: oid(), student, billAmount: 1000, savedAmount: 200, redeemedAt: at });
fake.seed(coll("Offer"), [
  offer(ids.oA, ids.A, "Alpha 20%"),
  offer(ids.oEnded, ids.B, "Beta ended", { validUntil: new Date(now - 60000) }),
  offer(ids.oFuture, ids.D, "Delta future", { validUntil: new Date(now + 3 * DAY) }),
  offer(ids.oC, ids.C, "Cosmo online", { isInStore: false }),
  offer(ids.oD, ids.D, "Delta in-store", { isOnline: false, createdAt: new Date(now - 2 * DAY),
    redemptions: [red(ids.S3, earlierToday), red(ids.S3, earlierToday), red(ids.S4, lateYesterday), red(ids.S4, lateYesterday)] }),
]);
fake.seed(coll("PromoCode"), [
  { _id: oid(), code: "COSOLD111", offer: ids.oC, student: ids.S1, brand: ids.C, discountPercentage: 20, offerTitle: "Cosmo online", brandName: "Cosmo", status: "active", externalProvider: "none", expiresAt: new Date(now - DAY), generatedAt: new Date(now - 8 * DAY) },
]);
fake.seed(coll("Reward"), [
  { _id: ids.RX, title: "held reward", costPoints: 100, claimMode: "points", active: true, perUserLimit: 1, stock: 5, brand: ids.A, kind: "promo_code", validDays: 30 },
  { _id: ids.RY, title: "spent reward", costPoints: 100, claimMode: "points", active: true, perUserLimit: 1, stock: 5, brand: ids.A, kind: "promo_code", validDays: 30 },
]);
const claim = (extra) => ({ _id: oid(), user: ids.S1, code: `TDC-${Math.random().toString(36).slice(2, 6).toUpperCase()}-SEED`, costPoints: 100, status: "active", expiresAt: new Date(now + DAY), snapshot: { title: "seed" }, ...extra });
const v2Claim = claim({ reward: ids.RZ, rewardBrand: ids.A, costPoints: 0, snapshot: { title: "qr", brands: [ids.A], voucher: { version: 2 } } });
fake.seed(coll("RewardRedemption"), [
  claim({ reward: ids.RX }),
  claim({ reward: ids.RY, status: "used" }), claim({ reward: ids.RY, status: "active", expiresAt: new Date(now - DAY) }),
  v2Claim,
]);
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
const check = (name, ok, detail = "") => { results.push({ ok: !!ok }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`); };
const statuses = (rs) => rs.map((r) => r.status).join(",");
const rows = (model, pred = () => true) => (fake.STORE.get(coll(model)) || []).filter(pred);
const same = (a, b) => String(a) === String(b);
const GENERIC = "Something went wrong. Please try again.";

(async () => {
  const server = app.listen(0); PORT = server.address().port;
  const T = Object.fromEntries(["A", "B", "C", "D"].map((k) => [k, token(k, "brand")]).concat(["S1", "S2", "S3", "S4"].map((k) => [k, token(k, "student")]), [["admin", token("admin", "admin")]]));

  console.log("── Karachi dates (utils/offerDates)");
  check("19:30 UTC is already the next day in Karachi", offerDates.karachiDay(new Date("2026-12-16T19:30:00Z")) === "2026-12-17");
  check("18:59 UTC is still the same day in Karachi", offerDates.karachiDay(new Date("2026-12-16T18:59:59Z")) === "2026-12-16");
  const ref = new Date("2026-12-16T10:00:00Z");
  check("valid until 2026-12-20 = the end of that day in Karachi (18:59:59.999 UTC)", offerDates.parseValidUntil("2026-12-20", ref).toISOString() === "2026-12-20T18:59:59.999Z");
  check("valid until today is allowed (the day hasn't ended in Karachi)", offerDates.parseValidUntil("2026-12-16", ref).toISOString() === "2026-12-16T18:59:59.999Z");
  check("empty / null valid until = no end date", offerDates.parseValidUntil("", ref) === null && offerDates.parseValidUntil(null, ref) === null && offerDates.parseValidUntil(undefined, ref) === null);
  const throwsMsg = (v) => { try { offerDates.parseValidUntil(v, ref); return null; } catch (e) { return e instanceof TypeError ? e.message : `other ${e}`; } };
  check("yesterday → refused with a plain message", /already passed/.test(throwsMsg("2026-12-15") || ""), throwsMsg("2026-12-15"));
  check("31 Feb / text → refused", /valid end date/.test(throwsMsg("2027-02-31") || "") && /valid end date/.test(throwsMsg("next week") || ""));
  check("offerEnded: past → true, future / none → false", offerDates.offerEnded({ validUntil: new Date(now - 1) }) && !offerDates.offerEnded({ validUntil: new Date(now + 1e6) }) && !offerDates.offerEnded({}));

  console.log("── creating an offer");
  const base = { title: "Alpha new", description: "20% off", discountPercentage: 25, category: "Cafe & Coffee", redeemInstructions: "show the QR", location: "Karachi" };
  let res = await call("POST", "/api/offers", { tok: T.A, body: { ...base, isOnline: "false", isInStore: "false" } });
  check("no redeem method (neither in-store nor online) → 400 with a plain message", res.status === 400 && /how students redeem/i.test(res.json?.message || ""), `${res.status} ${res.json?.message}`);
  res = await call("POST", "/api/offers", { tok: T.A, body: { ...base, isInStore: "true", validUntil: "2020-01-01" } });
  check("a past valid-until day → 400", res.status === 400 && /already passed/.test(res.json?.message || ""), `${res.status} ${res.json?.message}`);
  res = await call("POST", "/api/offers", { tok: T.A, body: { ...base, category: "Not a category", isInStore: "true" } });
  check("a save that fails → 500 with the generic message, no internal error text", res.status === 500 && res.json?.message === GENERIC && !/validat|enum|category/i.test(res.text), res.text.slice(0, 120));
  check("…and the brand's live offer was NOT archived (the old one is archived only after the new one is saved)", rows("Offer", (o) => same(o._id, ids.oA))[0]?.status === "active");
  const tomorrow = offerDates.karachiDay(new Date(now + DAY));
  res = await call("POST", "/api/offers", { tok: T.A, body: { ...base, isInStore: "true", isOnline: "false", validUntil: tomorrow } });
  const created = res.json?.offer;
  check("in-store only, valid until tomorrow → saved", res.status === 200 && created?.isInStore === true && created?.isOnline === false, `${res.status} ${res.text.slice(0, 120)}`);
  check("…valid until stored as the end of that Karachi day", created && new Date(created.validUntil).toISOString() === `${tomorrow}T18:59:59.999Z`, created?.validUntil);
  check("…and the previous offer is archived", rows("Offer", (o) => same(o._id, ids.oA))[0]?.status === "archived" && rows("Offer", (o) => same(o._id, created?._id))[0]?.status === "active");
  res = await call("PUT", `/api/offers/${created?._id}`, { tok: T.A, body: { isOnline: "false", isInStore: "false" } });
  check("editing an offer to have no redeem method → 400", res.status === 400 && /how students redeem/i.test(res.json?.message || ""), `${res.status}`);
  res = await call("PUT", `/api/offers/${created?._id}`, { tok: T.A, body: { validUntil: "" } });
  check("clearing valid until on edit → no end date", res.status === 200 && res.json?.offer?.validUntil == null, `${res.status} ${res.json?.offer?.validUntil}`);
  res = await call("PUT", `/api/offers/${created?._id}`, { tok: T.A, body: { validUntil: "yesterday" } });
  check("an unreadable valid until on edit → 400", res.status === 400, `${res.status}`);

  console.log("── an offer past its valid-until day");
  res = await call("GET", `/api/offers/brand/${ids.B}?fresh=1`, { tok: T.S1 });
  check("hidden from students at once (before the minute job runs)", res.status === 200 && !(res.json || []).some((o) => same(o._id, ids.oEnded)), `${res.status} ${(res.json || []).length}`);
  res = await call("GET", `/api/offers/brand/${ids.D}?fresh=1`, { tok: T.S1 });
  check("an offer with a future end date is still listed", (res.json || []).some((o) => same(o._id, ids.oFuture)));
  res = await call("POST", `/api/offers/claim/${ids.oEnded}`, { tok: T.S2 });
  check("claiming it → 410 \"This offer has ended\"", res.status === 410, `${res.status}`);
  res = await call("GET", `/api/offers/can-scan/${ids.oEnded}`, { tok: T.S1 });
  check("scanning it → not allowed", res.status === 200 && res.json?.canScan === false, JSON.stringify(res.json));
  res = await call("GET", "/api/offers/claimed?fresh=1", { tok: T.S1 });
  check("it leaves the student's saved discounts", res.status === 200 && !JSON.stringify(res.json).includes(String(ids.oEnded)), `${res.status}`);
  const archivedNow = await archiveEndedOffers(new Date());
  check("the job archives it (and only it)", archivedNow === 1 && rows("Offer", (o) => same(o._id, ids.oEnded))[0]?.status === "archived" && rows("Offer", (o) => same(o._id, ids.oFuture))[0]?.status === "active", String(archivedNow));
  check("…a second pass changes nothing", (await archiveEndedOffers(new Date())) === 0);
  check("the job is registered (JOB_OFFER_EXPIRY)", !!reqS("./config/featureFlags").JOBS.offerExpiry && /offerExpiry/.test(fs.readFileSync(path.join(SERVER, "server.js"), "utf8")));

  console.log("── daily cap by Karachi day");
  res = await call("GET", `/api/offers/can-scan/${ids.oD}`, { tok: T.S3 });
  check("2 uses earlier today (Karachi) → no third today", res.json?.canScan === false, JSON.stringify(res.json));
  res = await call("GET", `/api/offers/can-scan/${ids.oD}`, { tok: T.S4 });
  check("2 uses at 23:30 yesterday (Karachi) → allowed today", res.json?.canScan === true, JSON.stringify(res.json));

  console.log("── promo codes");
  res = await call("GET", "/api/promo-codes/my-codes", { tok: T.S1 });
  const old = res.json?.promoCodes?.find((c) => c.code === "COSOLD111");
  check("my-codes: a code past its expiry shows as expired (even though it was never used)", old?.status === "expired", old?.status);
  res = await call("POST", "/api/promo-codes/generate", { tok: T.S1, body: { offerId: String(ids.oC) } });
  check("an expired code no longer blocks a new one", res.status === 200 && res.json?.promoCode?.code, `${res.status} ${res.json?.message}`);
  check("…the old one is now stored as expired", rows("PromoCode", (c) => c.code === "COSOLD111")[0]?.status === "expired");
  check("…the new code: brand prefix + 6 easy-to-read random characters", /^COS[A-HJ-NP-Z2-9]{6}$/.test(res.json?.promoCode?.code || ""), res.json?.promoCode?.code);
  res = await call("POST", "/api/promo-codes/generate", { tok: T.S1, body: { offerId: String(ids.oC) } });
  check("a second code while one is active → refused", res.status === 400 && /already have an active/.test(res.json?.message || ""), `${res.status}`);
  const race = await Promise.all([1, 2, 3].map(() => call("POST", "/api/promo-codes/generate", { tok: T.S2, body: { offerId: String(ids.oC) } })));
  const activeS2 = rows("PromoCode", (c) => same(c.student, ids.S2) && same(c.offer, ids.oC) && c.status === "active");
  check("3 taps at once → exactly one code", race.filter((r) => r.status === 200).length === 1 && activeS2.length === 1, `${statuses(race)} active=${activeS2.length}`);
  check("…the others get a plain answer, not an error", race.filter((r) => r.status !== 200).every((r) => [400, 409].includes(r.status) && r.json?.message), statuses(race));
  await new Promise((ok) => setTimeout(ok, 100)); // the lock is released right after the answer is sent
  const lock = rows("RedemptionGuard", (g) => g.key === `promo-gen:${ids.oC}:${ids.S2}`)[0];
  check("…and the lock is released afterwards", lock && lock.count === 0, JSON.stringify(lock));
  check("crypto codes: 200 generated codes, all from the safe alphabet", Array.from({ length: 200 }, () => PromoCode.generateFormattedCode("Cosmo")).every((c) => /^COS[A-HJ-NP-Z2-9]{4}$/.test(c)));
  check("no Math.random left in the code generator", !/Math\.random/.test(fs.readFileSync(path.join(SERVER, "models", "PromoCode.js"), "utf8")));

  console.log("── rewards: per-user limit, delete");
  const rewardBody = { title: "limit test", costPoints: 50, claimMode: "points", active: false, brands: [String(ids.A)], kind: "promo_code", validDays: 30 };
  res = await call("POST", "/api/admin/engagement/rewards", { tok: T.admin, body: { ...rewardBody, perUserLimit: 0 } });
  check("per-user limit 0 → 400 (choose unlimited instead)", res.status === 400 && /at least 1/.test(res.json?.message || ""), `${res.status} ${res.json?.message}`);
  res = await call("POST", "/api/admin/engagement/rewards", { tok: T.admin, body: { ...rewardBody, perUserLimit: null } });
  check("unlimited (null) → saved as 0, which every claim path reads as no limit", res.status === 201 && res.json?.perUserLimit === 0, `${res.status} ${res.json?.perUserLimit}`);
  res = await call("POST", "/api/admin/engagement/rewards", { tok: T.admin, body: { ...rewardBody, perUserLimit: 3 } });
  check("per-user limit 3 → saved", res.status === 201 && res.json?.perUserLimit === 3, `${res.status}`);
  res = await call("POST", "/api/admin/engagement/rewards", { tok: T.admin, body: { ...rewardBody, perUserLimit: -1 } });
  check("a negative limit → 400", res.status === 400);
  res = await call("DELETE", `/api/admin/engagement/rewards/${ids.RX}`, { tok: T.admin });
  check("deleting a reward a student still holds an active code for → 409 with a pause hint", res.status === 409 && res.json?.code === "REWARD_HAS_ACTIVE_CODES" && res.json?.activeCodes === 1 && /Pause it instead/.test(res.json?.message || ""), `${res.status} ${res.json?.message}`);
  check("…the reward is still there", rows("Reward", (r) => same(r._id, ids.RX)).length === 1);
  res = await call("PUT", `/api/admin/engagement/rewards/${ids.RX}`, { tok: T.admin, body: { active: false } });
  check("…pausing it works", res.status === 200 && res.json?.active === false, `${res.status}`);
  res = await call("DELETE", `/api/admin/engagement/rewards/${ids.RY}`, { tok: T.admin });
  check("a reward with only used / expired codes can be deleted", res.status === 204 && rows("Reward", (r) => same(r._id, ids.RY)).length === 0, `${res.status}`);
  res = await call("DELETE", "/api/admin/engagement/rewards/not-an-id", { tok: T.admin });
  check("a bad id → 404, no error", res.status === 404);

  console.log("── brand code checks");
  const brandless = voucherQr.sign(v2Claim._id, "voucher-scan", undefined, 0);
  res = await call("POST", "/api/engagement/brand/redemptions/lookup", { tok: T.A, body: { qr: brandless } });
  check("a scan token without a brand (the old student-shown QR) → refused", res.status === 400 && res.json?.valid === false, `${res.status}`);
  const bound = voucherQr.sign(v2Claim._id, "voucher-scan", String(ids.A), 0);
  res = await call("POST", "/api/engagement/brand/redemptions/lookup", { tok: T.B, body: { qr: bound } });
  check("another brand's scan token → refused", res.status === 400);
  const burst = [];
  for (let i = 0; i < 31; i++) burst.push(await call("POST", "/api/engagement/brand/redemptions/lookup", { tok: T.C, body: { code: `TDC-NOPE-${String(i).padStart(4, "0")}` } }));
  check("30 code checks a minute per brand are answered", burst.slice(0, 30).every((r) => r.status === 404), statuses(burst.slice(0, 30)));
  check("…the 31st → 429 with a plain message", burst[30].status === 429 && /Too many code checks/.test(burst[30].json?.reason || ""), `${burst[30].status} ${burst[30].text}`);
  res = await call("POST", "/api/engagement/brand/redemptions/lookup", { tok: T.D, body: { code: "TDC-NOPE-0000" } });
  check("…another brand is not affected", res.status === 404, `${res.status}`);

  console.log("── removed routes");
  res = await call("GET", `/api/engagement/rewards/redemptions/${v2Claim._id}/qr`, { tok: T.S1 });
  check("the student-shown voucher QR endpoint is gone (404)", res.status === 404 && !res.json?.qr, `${res.status}`);
  check("routes/rewards.routes.js (the unused /api/rewards copy) is removed and not mounted", !fs.existsSync(path.join(SERVER, "routes", "rewards.routes.js")) && !/routes\/rewards\.routes/.test(fs.readFileSync(path.join(SERVER, "server.js"), "utf8")));
  check("the counter flow is still there (students scan the brand's counter QR)", /\/rewards\/redemptions\/:id\/counter/.test(fs.readFileSync(path.join(SERVER, "routes", "engagement.routes.js"), "utf8")));

  console.log("── generic 500s");
  const fiveHundreds = responses.filter((r) => r.status === 500);
  check(`every 500 in this run (${fiveHundreds.length}) sends only the generic message`, fiveHundreds.length > 0 && fiveHundreds.every((r) => JSON.parse(r.text).message === GENERIC || JSON.parse(r.text).reason === GENERIC), fiveHundreds.map((r) => r.text).join(" | ").slice(0, 200));
  for (const file of ["offer.routes.js", "promoCode.routes.js", "engagement.routes.js", "adminEngagement.routes.js"]) {
    const src = fs.readFileSync(path.join(SERVER, "routes", file), "utf8");
    check(`${file}: no 500 response sends err.message`, !/status\(500\)\.json\(\{[^}]*\b(message|reason): (err|error|e)\.message/.test(src));
  }

  server.close();
  const failed = results.filter((x) => !x.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error("FATAL", e); process.exit(2); });
