// feat/brand-privacy, the hard rule: brands see a student's FIRST NAME and UNIVERSITY only (never e-mail, roll number,
// phone, photo or full name) in every brand reply, while everything live keeps working: claims, scans, codes, rewards,
// and rewards saved for "All brands" before that option was removed. Seeded in production's shapes, including an old
// pending scan that stores a roll number and e-mail (it stays stored; it is just not shown).
//   node tests/brand-privacy/run.js [serverDir]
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
for (const m of ["User", "Offer", "PromoCode", "Reward", "RewardRedemption", "EngagementProfile", "PointsLedger", "RedemptionGuard", "Notification", "PendingScan", "University"]) reqS(`./models/${m}`);

const app = express();
app.set("io", { to: () => ({ emit() {} }), emit() {} });
app.use(express.json());
app.use("/api/offers", reqS("./routes/offer.routes"));
app.use("/api/brands", reqS("./routes/brands.routes"));
app.use("/api/promo-codes", reqS("./routes/promoCode.routes"));
app.use("/api/admin/engagement", reqS("./routes/adminEngagement.routes"));
app.use("/api/engagement", reqS("./routes/engagement.routes"));

// ---------- today's data ----------
const oid = () => new mongoose.Types.ObjectId();
const ids = {};
for (const k of ["A", "B", "S1", "S2", "S3", "admin", "uni", "oA", "oB", "RAll", "RScoped", "hAll", "hScoped", "scanOld"]) ids[k] = oid();
const now = Date.now();
const DAY = 864e5;
// private details that must never reach a brand
const SECRET = { email: "sana.private@student.test", roll: "21K-SECRET-7", last: "Qureshi", photo: "https://img.test/sana-face.jpg", phone: "03001234567" };
const user = (id, role, name, extra = {}) => ({ _id: id, name, email: `${String(name).split(" ")[0].toLowerCase()}@test.local`, password: "$2a$04$seedhashseedhashseedhashseedhashseedhashseedhashseedha", role, status: "Verified", accountStatus: "active", brandApprovalStatus: role === "brand" ? "approved" : undefined, createdAt: new Date(now - 90 * DAY), updatedAt: new Date(now - 90 * DAY), ...extra });
fake.seed(coll("University"), [{ _id: ids.uni, name: "SZABIST", status: "approved" }]);
fake.seed(coll("User"), [
  user(ids.A, "brand", "brandA", { brandName: "Alpha Cafe" }), user(ids.B, "brand", "brandB", { brandName: "Beta" }),
  user(ids.S1, "student", `Sana ${SECRET.last}`, { email: SECRET.email, rollNo: SECRET.roll, university: ids.uni, profileImage: SECRET.photo, phone: SECRET.phone, gender: "Female", city: "Karachi" }),
  // an older account: free-text university, no university id
  user(ids.S2, "student", "Taha Ahmed Khan", { rollNo: "22F-0002", universityName: "NED University", phone: "03119876543", gender: "Male", city: "Karachi" }),
  user(ids.S3, "student", "Umar Farooq", { rollNo: "23S-0003", university: ids.uni, gender: "Male", city: "Karachi" }),
  user(ids.admin, "admin", "admin"),
]);
const red = (student, at, extra = {}) => ({ _id: oid(), student, billAmount: 1000, savedAmount: 200, redeemedAt: at, ...extra });
const offer = (id, brand, title, extra) => ({ _id: id, brand, title, discountPercentage: 20, category: "Cafe & Coffee", isInStore: true, isOnline: true, status: "active", claimedBy: [ids.S1, ids.S2, ids.S3], redemptions: [], promoCodesGenerated: [], createdAt: new Date(now - 30 * DAY), updatedAt: new Date(now - 30 * DAY), ...extra });
fake.seed(coll("Offer"), [
  offer(ids.oA, ids.A, "Alpha 20%", { redemptions: [red(ids.S1, new Date(now - 5 * DAY)), red(ids.S2, new Date(now - 4 * DAY))] }),
  offer(ids.oB, ids.B, "Beta deal", { claimedBy: [ids.S1] }),
]);
const promo = (code, student, extra = {}) => ({ _id: oid(), code, offer: ids.oA, student, brand: ids.A, discountPercentage: 20, offerTitle: "Alpha 20%", brandName: "Alpha Cafe", status: "active", externalProvider: "none", expiresAt: new Date(now + 5 * DAY), maxUses: 1, usedCount: 0, generatedAt: new Date(now - DAY), createdAt: new Date(now - DAY), ...extra });
fake.seed(coll("PromoCode"), [promo("ALPSANA01", ids.S1), promo("ALPTAHA02", ids.S2)]);
fake.seed(coll("Reward"), [
  // saved for "All brands" before that option was removed: no brand, no brands
  { _id: ids.RAll, title: "all brands 10%", costPoints: 40, claimMode: "points", active: true, perUserLimit: 0, stock: null, brand: null, kind: "tdc_card_discount", validDays: 30, createdAt: new Date(now - 60 * DAY), updatedAt: new Date(now - 60 * DAY) },
  { _id: ids.RScoped, title: "alpha coffee", costPoints: 40, claimMode: "points", active: true, perUserLimit: 0, stock: null, brand: null, brands: [ids.A], kind: "promo_code", validDays: 30, createdAt: new Date(now - 60 * DAY), updatedAt: new Date(now - 60 * DAY) },
]);
fake.seed(coll("EngagementProfile"), ["S1", "S2", "S3"].map((k) => ({ _id: oid(), user: ids[k], points: { balance: 500, lifetime: 500 } })));
fake.seed(coll("RewardRedemption"), [
  { _id: ids.hAll, user: ids.S1, reward: ids.RAll, rewardBrand: null, code: "TDC-ALLB-0001", costPoints: 40, status: "active", expiresAt: new Date(now + 20 * DAY), snapshot: { title: "all brands 10%", kind: "tdc_card_discount", brand: null }, createdAt: new Date(now - 2 * DAY) },
  { _id: ids.hScoped, user: ids.S1, reward: ids.RScoped, rewardBrand: ids.A, code: "TDC-ALPH-0002", costPoints: 40, status: "used", usedAt: new Date(now - DAY), usedBy: ids.A, expiresAt: new Date(now + 20 * DAY), snapshot: { title: "alpha coffee", brands: [ids.A] }, createdAt: new Date(now - 3 * DAY) },
]);
// a pending scan stored before this change: it keeps the roll number and e-mail it was saved with
fake.seed(coll("PendingScan"), [{ _id: ids.scanOld, student: ids.S1, brand: ids.A, offer: ids.oA, name: `Sana ${SECRET.last}`, rollNo: SECRET.roll, universityName: "SZABIST", email: SECRET.email, offerTitle: "Alpha 20%", discountPercentage: 20, brandName: "Alpha Cafe", status: "pending", redemptionsUsed: 0, maxRedemptions: 2, scannedAt: new Date(now - 60000), expiresAt: new Date(now + 10 * 60000) }]);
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
// anything private in a reply: e-mails, roll numbers, last names, photos, phone numbers
const leaks = (text) => [SECRET.email, SECRET.roll, SECRET.last, SECRET.photo, SECRET.phone, "22F-0002", "Ahmed", "03119876543", "taha@test.local", "Farooq", "23S-0003"].filter((s) => String(text).includes(s));
const clean = (label, r) => { const l = leaks(r.text); check(`${label}: no e-mail, roll number, last name, phone or photo`, r.status < 300 && l.length === 0, `${r.status} ${l.join(",")}`); };

(async () => {
  const server = app.listen(0); PORT = server.address().port;
  const T = Object.fromEntries([["A", "brand"], ["B", "brand"], ["S1", "student"], ["S2", "student"], ["S3", "student"], ["admin", "admin"]].map(([k, r]) => [k, token(k, r)]));
  const usersBefore = JSON.stringify(rows("User"));
  let r;

  console.log("── the helper");
  const bs = reqS("./utils/brandStudent");
  check("first name + university (from the university or the free-text name)", JSON.stringify(bs.brandStudent({ name: "Sana Q", email: "x", rollNo: "y", university: { name: "SZABIST" } })) === JSON.stringify({ name: "Sana", university: "SZABIST" }) && bs.brandStudent({ name: " Taha  Ahmed ", universityName: "NED" }).name === "Taha" && bs.brandStudent(null) === null);

  console.log("── every brand reply: first name + university only");
  r = await call("GET", "/api/offers/claimed-users", { tok: T.A });
  clean("claimed-users", r);
  const sana = (r.json || []).find((u) => same(u._id, ids.S1));
  check("claimed-users: Sana is \"Sana\" at SZABIST; Taha's free-text university is kept", sana?.name === "Sana" && sana?.universityName === "SZABIST" && (r.json || []).find((u) => same(u._id, ids.S2))?.universityName === "NED University", JSON.stringify(sana));
  check("claimed-users: counts are as before (Sana 1 redemption, PKR 200 saved)", sana?.redemptionsCount === 1 && sana?.totalSaved === 200);
  r = await call("GET", "/api/offers/pending-scans", { tok: T.A });
  clean("pending-scans (a scan stored with a roll number and e-mail)", r);
  check("pending-scans: the old scan still shows, as Sana / SZABIST", (r.json || []).some((s) => s.name === "Sana" && s.universityName === "SZABIST"), r.text.slice(0, 160));
  check("…and the stored scan is untouched (its details stay stored, just not shown)", rows("PendingScan", (p) => same(p._id, ids.scanOld))[0]?.rollNo === SECRET.roll);
  r = await call("GET", "/api/offers/savings-report", { tok: T.A });
  clean("savings-report", r);
  r = await call("GET", `/api/offers/brand/${ids.A}/redemptions`, { tok: T.A });
  clean("the brand's own redemptions", r);
  check("…with the first name", r.status === 200 && (r.json?.redemptions || r.json?.list || r.json?.data || []).length >= 0 && r.text.includes("\"Sana\""), r.text.slice(0, 120));
  r = await call("GET", `/api/brands/${ids.A}/offers/details`, { tok: T.A });
  clean("brand offer details (who claimed)", r);
  check("…claimers listed as first name + university", r.status === 200 && r.json.offers.find((o) => same(o._id, ids.oA))?.claimedBy?.some((c) => c.name === "Sana" && c.university === "SZABIST"), r.text.slice(0, 160));
  r = await call("GET", "/api/promo-codes/brand-codes", { tok: T.A });
  clean("brand-codes", r);
  r = await call("GET", "/api/promo-codes/brand/code/ALPSANA01", { tok: T.A });
  clean("brand code check", r);
  r = await call("POST", "/api/promo-codes/brand-verify", { tok: T.A, body: { promoCode: "ALPSANA01", offerId: String(ids.oA), billAmount: 1000 } });
  clean("brand-verify", r);
  check("…the student is Sana at SZABIST", r.json?.data?.student?.name === "Sana" && r.json?.data?.student?.university === "SZABIST", JSON.stringify(r.json?.data?.student));
  r = await call("POST", "/api/promo-codes/confirm-redemption", { tok: T.A, body: { promoCode: "ALPSANA01", offerId: String(ids.oA), billAmount: 1000 } });
  clean("confirm-redemption (the code is used as before)", r);
  check("…used as before", r.status === 200 && rows("PromoCode", (c) => c.code === "ALPSANA01")[0]?.status === "used", brief(r));
  const brandNotes = rows("Notification", (n) => same(n.recipient, ids.A));
  check("the brand's notification names the student by first name only", brandNotes.length > 0 && brandNotes.every((n) => leaks(`${n.title} ${n.description}`).length === 0) && brandNotes.some((n) => /Sana used promo code/.test(n.description)), brandNotes.map((n) => n.description).join(" | ").slice(0, 160));
  r = await call("POST", "/api/engagement/brand/redemptions/lookup", { tok: T.A, body: { code: "TDC-ALLB-0001" } });
  clean("reward code lookup", r);
  check("…the student is Sana at SZABIST, no photo", r.json?.redemption?.user?.name === "Sana" && r.json.redemption.user.university === "SZABIST" && !("image" in r.json.redemption.user), JSON.stringify(r.json?.redemption?.user));
  r = await call("GET", "/api/engagement/brand/redemptions", { tok: T.A });
  clean("the brand's reward code list", r);

  console.log("── the manual check (typed from the student's card)");
  const match = (body, tok = T.A) => call("POST", "/api/offers/claimed-users/match", { tok, body });
  r = await match({ name: `sana ${SECRET.last.toLowerCase()}`, rollNo: ` ${SECRET.roll.toLowerCase()} `, university: "szabist" });
  clean("a correct match", r);
  check("…finds Sana's claim (case and spaces don't matter)", r.status === 200 && r.json.length === 1 && r.json[0].name === "Sana" && same(r.json[0]._id, ids.S1) && same(r.json[0].offerId, ids.oA), r.text.slice(0, 160));
  r = await match({ name: `Sana ${SECRET.last}`, rollNo: "21K-WRONG", university: "SZABIST" });
  check("a wrong roll number → no match", r.status === 200 && r.json.length === 0);
  r = await match({ name: "Taha Ahmed Khan", rollNo: "22F-0002", university: "NED University" });
  check("a free-text university matches too", r.status === 200 && r.json.length === 1 && r.json[0].name === "Taha");
  r = await match({ name: `Sana ${SECRET.last}`, rollNo: SECRET.roll, university: "SZABIST" }, T.B);
  check("another brand finds only its own claims (Sana claimed Beta's offer too)", r.status === 200 && r.json.length === 1 && same(r.json[0].offerId, ids.oB));
  r = await match({ name: "Sana", rollNo: "", university: "SZABIST" });
  check("a missing field → 400", r.status === 400);
  r = await call("POST", "/api/offers/claimed-users/match", { tok: T.S1, body: { name: "a", rollNo: "b", university: "c" } });
  check("a student → 403", r.status === 403);
  const burst = [];
  // brand A made 4 checks above (the 400 counts too); 16 more reach the limit of 20
  for (let i = 0; i < 16; i++) burst.push(await match({ name: "x", rollNo: String(i), university: "y" }));
  r = await match({ name: "x", rollNo: "last", university: "y" });
  check("20 checks a minute per brand, then 429 with a plain message", burst.every((x) => x.status === 200) && r.status === 429 && /Too many checks/.test(r.json?.message || ""), `${r.status}`);

  console.log("── admins keep the full view");
  r = await call("GET", `/api/offers/brand/${ids.A}/redemptions`, { tok: T.admin });
  check("admin brand redemptions still include e-mail and roll number", r.status === 200 && r.text.includes(SECRET.roll) && r.text.includes(SECRET.email), `${r.status}`);
  r = await call("GET", `/api/brands/${ids.A}/offers/details`, { tok: T.admin });
  check("admin offer details still include e-mail and roll number", r.status === 200 && r.text.includes(SECRET.roll), `${r.status}`);

  console.log("── \"All brands\": gone for new rewards, existing ones keep working");
  r = await call("POST", `/api/engagement/rewards/${ids.RAll}/redeem`, { tok: T.S2 });
  check("the existing platform-wide reward still claims", r.status === 201, brief(r));
  const allCode = r.json?.redemption?.code;
  r = await call("POST", "/api/engagement/brand/redemptions/lookup", { tok: T.B, body: { code: allCode } });
  check("…any brand accepts it, and the lookup says platform-wide", r.status === 200 && r.json?.valid === true && r.json?.redemption?.reward?.platformWide === true, brief(r));
  r = await call("POST", `/api/engagement/brand/redemptions/${r.json?.redemption?._id}/use`, { tok: T.B, body: { billAmount: 1000 } });
  check("…and uses it", r.status === 200, brief(r));
  r = await call("POST", "/api/engagement/brand/redemptions/lookup", { tok: T.A, body: { code: "TDC-ALPH-0002" } });
  check("a scoped reward's lookup is not platform-wide", r.json?.redemption?.reward?.platformWide === false, brief(r));
  r = await call("PUT", `/api/admin/engagement/rewards/${ids.RAll}`, { tok: T.admin, body: { title: "all brands 10% (edited)" } });
  check("editing the platform-wide reward works and keeps it platform-wide", r.status === 200 && !(rows("Reward", (x) => same(x._id, ids.RAll))[0].brands || []).length, brief(r));
  r = await call("PUT", `/api/admin/engagement/rewards/${ids.RAll}`, { tok: T.admin, body: { brands: [] } });
  check("…saving it with no brands (as the form does) is still allowed", r.status === 200, brief(r));
  const base = { title: "new", costPoints: 30, claimMode: "points", active: false, validDays: 30, perUserLimit: 1, redeemMethod: "code" };
  r = await call("POST", "/api/admin/engagement/rewards", { tok: T.admin, body: base });
  check("a new reward with no brands → 400 BRANDS_REQUIRED", r.status === 400 && r.json?.code === "BRANDS_REQUIRED", brief(r));
  r = await call("POST", "/api/admin/engagement/rewards", { tok: T.admin, body: { ...base, brands: [] } });
  check("a new reward with brands: [] → 400", r.status === 400 && r.json?.code === "BRANDS_REQUIRED", brief(r));
  r = await call("POST", "/api/admin/engagement/rewards", { tok: T.admin, body: { ...base, brands: [String(ids.A)] } });
  check("a new reward with a brand → 201", r.status === 201, brief(r));
  r = await call("PUT", `/api/admin/engagement/rewards/${ids.RScoped}`, { tok: T.admin, body: { brands: [] } });
  check("a reward with brands can't be widened to all brands", r.status === 400 && r.json?.code === "BRANDS_REQUIRED", brief(r));
  r = await call("POST", `/api/engagement/rewards/${ids.RScoped}/redeem`, { tok: T.S3 });
  check("the scoped reward still claims as before", r.status === 201, brief(r));

  console.log("── nothing stored was rewritten");
  check("student accounts are unchanged", JSON.stringify(rows("User")) === usersBefore);

  server.close();
  const failed = results.filter((x) => !x).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error("FATAL", e); process.exit(2); });
