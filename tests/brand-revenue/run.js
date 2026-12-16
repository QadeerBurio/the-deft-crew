// feat/brand-revenue: one revenue answer for the brand portal and the admin portal, from all four sources.
//   - offers (in-store and promo / store orders once, reversed orders out, a loyalty reward on the bill inside it),
//     loyalty rewards used on their own, Surprise Boxes paid at pickup, rewards and vouchers used (a wallet's parent
//     row skipped, each wallet use counted), rows without a bill counted as transactions with no money
//   - combined: one bill paid two ways (different sources, same student and brand, within PKR 1 and 30 min) counts
//     once; the same source twice, or more than 30 min apart, does not combine
//   - Karachi days: 18:59 UTC is still the day before, 19:00 UTC the next day
//   - a brand sees only its own; brand and admin numbers are equal; students as first name + university only
//   - the 60 s cache is cleared by a write; nothing stored is changed by reading
//   node tests/brand-revenue/run.js [serverDir]
// Real routes, models and services; MongoDB is tests/hide-user-secrets/fake-mongo.js. No database, no network, no .env.
process.env.METRICS_TEST_EMAIL_DOMAINS = "testco.invalid"; // test accounts are recognised by this domain (this process only)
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
for (const m of ["User", "Offer", "PromoCode", "LoyaltyReward", "SurplusOrder", "RewardRedemption", "RedemptionArchive", "Branch", "University", "Notification"]) reqS(`./models/${m}`);

const app = express();
app.use(express.json());
app.use("/api/brand-revenue", reqS("./routes/brandRevenue.routes"));
app.use("/api/offers", reqS("./routes/offer.routes"));
app.use("/api/promo-codes", reqS("./routes/promoCode.routes"));

const oid = () => new mongoose.Types.ObjectId();
const ids = {};
for (const k of ["A", "B", "S1", "S2", "S3", "T", "admin", "uni", "A1", "A2", "B1", "OA", "OB", "P1", "P2", "W"]) ids[k] = oid();
const at = (iso) => new Date(iso);
const SECRET = { email: "sana.private@student.test", last: "Qureshi", roll: "21K-SECRET" };
const user = (id, role, name, extra = {}) => ({ _id: id, name, email: `${String(name).split(" ")[0].toLowerCase()}@student.test`, password: "$2a$04$seedhashseedhashseedhashseedhashseedhashseedhashseedha", role, status: "Verified", accountStatus: "active", brandApprovalStatus: role === "brand" ? "approved" : undefined, createdAt: at("2026-01-01T00:00:00Z"), ...extra });
fake.seed(coll("University"), [{ _id: ids.uni, name: "SZABIST", status: "approved" }]);
fake.seed(coll("User"), [
  user(ids.A, "brand", "brandA", { brandName: "Alpha Cafe", platform: "none" }), user(ids.B, "brand", "brandB", { brandName: "Beta" }),
  user(ids.S1, "student", `Sana ${SECRET.last}`, { email: SECRET.email, rollNo: SECRET.roll, university: ids.uni }),
  user(ids.S2, "student", "Taha Ahmed", { universityName: "NED University" }), user(ids.S3, "student", "Umar Farooq", { university: ids.uni }),
  user(ids.T, "student", "Tester Account", { email: "qa@testco.invalid" }),
  user(ids.admin, "admin", "admin"),
]);
fake.seed("branches", [{ _id: ids.A1, brand: ids.A, name: "Main counter" }, { _id: ids.A2, brand: ids.A, name: "Mall counter" }, { _id: ids.B1, brand: ids.B, name: "Beta counter" }]);
const red = (id, student, bill, saved, when, extra = {}) => ({ _id: id || oid(), student, billAmount: bill, savedAmount: saved, redeemedAt: at(when), ...extra });
const R = { r4: oid(), r8: oid() };
fake.seed(coll("Offer"), [
  { _id: ids.OA, brand: ids.A, title: "Alpha 20%", discountPercentage: 20, status: "active", claimedBy: [], promoCodesGenerated: [], createdAt: at("2026-11-01T00:00:00Z"), redemptions: [
    red(null, ids.S1, 1000, 200, "2026-12-05T05:00:00Z"),                                                  // r1 in-store
    red(null, ids.S2, 2000, 400, "2026-12-06T05:00:00Z", { promoCode: "ALPSTORE1", promoCodeId: ids.P1, externalOrderId: "woo-1" }), // r2 store order (+ its promo code: once)
    red(null, ids.S2, 500, 50, "2026-12-06T06:00:00Z", { reversedAt: at("2026-12-06T09:00:00Z") }),        // r3 reversed: out
    red(R.r4, ids.S1, 1500, 150, "2026-12-07T07:00:00Z", { loyaltyRewardId: oid() }),                      // r4 with a loyalty reward inside
    red(null, ids.T, 9999, 0, "2026-12-07T08:00:00Z"),                                                     // r5 a test account: out
    red(null, ids.S3, 300, 30, "2026-12-09T18:59:00Z"),                                                    // r6 23:59 Karachi, 9 Dec
    red(null, ids.S3, 400, 40, "2026-12-09T19:00:00Z"),                                                    // r7 00:00 Karachi, 10 Dec
    red(R.r8, ids.S1, 2500, 250, "2026-12-12T05:00:00Z"),                                                  // r8 + a reward on the same bill (combined)
    red(null, ids.S1, 700, 70, "2026-12-13T05:00:00Z"),                                                    // r9 a reward 60 min later: separate
    red(null, ids.S2, 600, 60, "2026-12-14T05:00:00Z"), red(null, ids.S2, 600, 60, "2026-12-14T05:05:00Z"), // r10, r11 the same source twice: separate
  ] },
  { _id: ids.OB, brand: ids.B, title: "Beta deal", discountPercentage: 10, status: "active", claimedBy: [], promoCodesGenerated: [], createdAt: at("2026-11-01T00:00:00Z"), redemptions: [red(null, ids.S1, 5000, 500, "2026-12-05T05:00:00Z")] },
]);
fake.seed(coll("PromoCode"), [
  { _id: ids.P1, code: "ALPSTORE1", offer: ids.OA, student: ids.S2, brand: ids.A, discountPercentage: 20, status: "used", usedAt: at("2026-12-06T05:00:00Z"), externalAmount: 2000, externalProvider: "woocommerce", offerTitle: "Alpha 20%" },
  { _id: ids.P2, code: "ALPOLD2", offer: ids.OA, student: ids.S3, brand: ids.A, discountPercentage: 10, status: "used", usedAt: at("2026-12-08T05:00:00Z"), externalAmount: 800, externalProvider: "none", offerTitle: "Alpha 20%" }, // older, no redemption: a sale
]);
const lr = (status, extra) => ({ _id: oid(), program: oid(), programVersion: 1, brand: ids.A, student: ids.S2, cycleKey: String(Math.random()), status, kind: "percent", value: 10, label: "10% off", ...extra });
fake.seed(coll("LoyaltyReward"), [
  lr("used", { student: ids.S1, usedAt: at("2026-12-07T07:00:00Z"), billAmount: 1500, savedAmount: 100, redemptionId: R.r4 }), // on r4's bill: inside r4
  lr("used", { usedAt: at("2026-12-08T06:00:00Z"), billAmount: 1200, savedAmount: 120, redemptionId: null }),                  // standalone: counted
  lr("used", { usedAt: at("2026-12-08T07:00:00Z"), billAmount: null, savedAmount: null, redemptionId: null, kind: "item", label: "free cookie" }), // no bill
  lr("void", { usedAt: at("2026-12-08T08:00:00Z"), billAmount: 999, savedAmount: 99 }), lr("available", {}),
]);
const box = (state, paid, extra) => ({ _id: oid(), listing: oid(), brand: ids.A, branch: ids.A1, student: ids.S3, hold: oid(), idempotencyKey: String(Math.random()), ref: `SB-${Math.random().toString(36).slice(2, 7).toUpperCase()}`, qty: 1,
  priceSnapshot: { unitPrice: 400, listPrice: 500, total: 400, currency: "PKR" }, paymentMode: "pay_at_pickup", paymentState: paid ? "paid_at_pickup" : "unpaid", paidMarkedAt: null, state, pickupStart: at("2026-12-09T08:00:00Z"), pickupEnd: at("2026-12-09T10:00:00Z"), pickupCodeHash: "x", pickupCodeNonce: "y", disclosures: {}, ...extra });
fake.seed(coll("SurplusOrder"), [
  box("COMPLETED", true, { qty: 2, priceSnapshot: { unitPrice: 400, listPrice: 1000, total: 800, currency: "PKR" }, paidMarkedAt: at("2026-12-09T08:00:00Z") }),
  box("DISPUTED", true, { paidMarkedAt: at("2026-12-09T09:00:00Z"), stateBeforeDispute: "COMPLETED" }),
  box("NO_SHOW", false), box("CUSTOMER_CANCELLED", false),
]);
const rr = (status, extra) => ({ _id: oid(), user: ids.S1, reward: oid(), code: `TDC-${Math.random().toString(36).slice(2, 6).toUpperCase()}-SEED`, costPoints: 0, status, expiresAt: at("2026-12-30T00:00:00Z"), snapshot: { title: "Alpha voucher" }, ...extra });
fake.seed(coll("RewardRedemption"), [
  rr("used", { usedBy: ids.A, usedBranch: ids.A2, usedAt: at("2026-12-11T05:00:00Z"), bill: { billAmount: 3000, discountAmount: 600, amountDue: 2400 } }), // RW1
  rr("used", { user: ids.S2, usedBy: ids.A, usedAt: at("2026-12-11T06:00:00Z") }),                                                                    // RW2 no bill
  rr("active", { _id: ids.W, user: ids.S2, voucherOwner: ids.S2, wallet: { mode: "pass", entries: [] }, snapshot: { title: "Pass", voucher: { version: 2 } } }), // wallet parent: skipped
  rr("used", { user: ids.S2, walletId: ids.W, usedBy: ids.A, usedAt: at("2026-12-11T07:00:00Z"), bill: { billAmount: 1000, discountAmount: 100, amountDue: 900 } }), // a wallet use
  rr("expired", { usedBy: null }),
  rr("used", { usedBy: ids.A, usedAt: at("2026-12-12T05:10:00Z"), bill: { billAmount: 2500, discountAmount: 500, amountDue: 2000 } }),               // RW4: with r8 (combined)
  rr("used", { usedBy: ids.A, usedAt: at("2026-12-13T06:00:00Z"), bill: { billAmount: 700, discountAmount: 140, amountDue: 560 } }),                 // RW5: 60 min after r9
]);
fake.seed(coll("RedemptionArchive"), [{ _id: oid(), kind: "redemption", deletionId: oid(), offerId: oid(), student: ids.S2, billAmount: 999, savedAmount: 99, redeemedAt: at("2026-12-05T05:00:00Z") }]);
const token = (who, role) => jwt.sign({ id: String(ids[who]), role }, "test-only", { expiresIn: "1h" });

let PORT;
function call(method, url, { body, tok } = {}) {
  return new Promise((resolve) => {
    const data = body != null ? JSON.stringify(body) : null;
    const h = {};
    if (data != null) { h["content-type"] = "application/json"; h["content-length"] = Buffer.byteLength(data); }
    if (tok) h.authorization = `Bearer ${tok}`;
    const q = http.request({ host: "127.0.0.1", port: PORT, method, path: url, headers: h }, (res) => {
      let t = ""; res.on("data", (c) => (t += c)); res.on("end", () => { let j = null; try { j = JSON.parse(t); } catch {} resolve({ status: res.statusCode, json: j, text: t, type: res.headers["content-type"] }); });
    });
    q.on("error", (e) => resolve({ status: 0, json: null, text: String(e) }));
    if (data != null) q.write(data);
    q.end();
  });
}
const results = [];
const check = (name, ok, detail = "") => { results.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`); };
const rows = (model) => fake.STORE.get(coll(model)) || [];
const leaks = (text) => [SECRET.email, SECRET.last, SECRET.roll, "Ahmed", "Farooq", "@student.test", "testco"].filter((x) => String(text).includes(x));
const P = "period=custom&from=2026-12-01&to=2026-12-15";
const pick = (t) => ({ revenue: t.revenue, sales: t.sales, discount: t.discount, transactions: t.transactions, uniqueStudents: t.uniqueStudents, withoutBill: t.withoutBill, combined: t.combined });

(async () => {
  const server = app.listen(0); PORT = server.address().port;
  const T = { A: token("A", "brand"), B: token("B", "brand"), admin: token("admin", "admin"), S1: token("S1", "student") };
  const before = JSON.stringify(["Offer", "PromoCode", "LoyaltyReward", "SurplusOrder", "RewardRedemption", "RedemptionArchive", "User"].map(rows));
  let r;

  console.log("── the brand's revenue, 1-15 Dec (Karachi)");
  r = await call("GET", `/api/brand-revenue/me?${P}`, { tok: T.A });
  const me = r.json;
  check("200", r.status === 200, r.text.slice(0, 160));
  check("totals: revenue 14,700 paid, sales 18,800, discount 4,100, 18 transactions, 3 students, 2 without a bill, 1 combined",
    JSON.stringify(pick(me.totals)) === JSON.stringify({ revenue: 14700, sales: 18800, discount: 4100, transactions: 18, uniqueStudents: 3, withoutBill: 2, combined: 1 }), JSON.stringify(pick(me.totals)));
  check("offers: 10 (a store order once, reversed out, a test account out, an older promo code in, r8 combined once): 8,560 paid",
    me.bySource.offer.transactions === 10 && me.bySource.offer.revenue === 8560 && me.bySource.offer.sales === 10400 && me.bySource.offer.discount === 1840, JSON.stringify(me.bySource.offer));
  check("loyalty: the standalone reward and one with no bill (the reward on r4's bill is inside r4; void and available out)",
    me.bySource.loyalty.transactions === 2 && me.bySource.loyalty.revenue === 1080 && me.bySource.loyalty.withoutBill === 1, JSON.stringify(me.bySource.loyalty));
  check("Surprise Box: the two paid (one disputed); unpaid no-show and cancelled out; bill = list price x qty",
    me.bySource.surprise_box.transactions === 2 && me.bySource.surprise_box.revenue === 1200 && me.bySource.surprise_box.sales === 2500 && me.bySource.surprise_box.discount === 1300, JSON.stringify(me.bySource.surprise_box));
  check("rewards: a voucher, one with no bill, a wallet use (its parent skipped), the one 60 min after r9 (RW4 is inside r8)",
    me.bySource.reward.transactions === 4 && me.bySource.reward.revenue === 3860 && me.bySource.reward.withoutBill === 1, JSON.stringify(me.bySource.reward));
  const combined = me.transactions.rows.find((x) => x.combined);
  check("the combined row: bill 2,500 once, discounts 250 + 500, paid 1,750, from offer + reward",
    combined && combined.bill === 2500 && combined.discount === 750 && combined.paid === 1750 && combined.sources.join() === "offer,reward", JSON.stringify(combined));
  check("the same source twice 5 minutes apart is two transactions (600 each)", me.transactions.rows.filter((x) => x.bill === 600 && x.source === "offer").length === 2);
  check("Karachi trend: 9 Dec has 3 (23:59 offer + 2 boxes), 10 Dec has 1 (00:00 offer, PKR 360)",
    me.trend.find((d) => d.day === "2026-12-09")?.transactions === 3 && me.trend.find((d) => d.day === "2026-12-10")?.transactions === 1 && me.trend.find((d) => d.day === "2026-12-10")?.revenue === 360 && me.trend.length === 15, JSON.stringify(me.trend.slice(8, 10)));
  r = await call("GET", "/api/brand-revenue/me?period=custom&from=2026-12-10&to=2026-12-10", { tok: T.A });
  check("one Karachi day (10 Dec): only the 19:00 UTC offer, not the 18:59 one", r.json?.totals?.transactions === 1 && r.json.totals.revenue === 360, JSON.stringify(r.json?.totals));
  check("students: first name + university only, everywhere in the reply", leaks(JSON.stringify(me)).length === 0 && me.transactions.rows.some((x) => x.student.name === "Sana" && x.student.university === "SZABIST") && me.transactions.rows.some((x) => x.student.name === "Taha" && x.student.university === "NED University"), leaks(JSON.stringify(me)).join(","));

  console.log("── branches, sources, paging, CSV");
  check("branches: Main counter 2 (boxes), Mall counter 1 (RW1), not recorded 15", me.byBranch.find((b) => b.branch === String(ids.A1))?.transactions === 2 && me.byBranch.find((b) => b.branch === String(ids.A2))?.transactions === 1 && me.byBranch.find((b) => b.branch === "none")?.transactions === 15, JSON.stringify(me.byBranch.map((b) => [b.branch, b.transactions])));
  check("the branch filter's choices name the branches", me.branches.map((b) => b.name).sort().join() === "Main counter,Mall counter".split(",").sort().join(), JSON.stringify(me.branches));
  r = await call("GET", `/api/brand-revenue/me?${P}&branch=${ids.A1}`, { tok: T.A });
  check("filter Main counter: 2 transactions, PKR 1,200", r.json?.totals?.transactions === 2 && r.json.totals.revenue === 1200, JSON.stringify(r.json?.totals));
  r = await call("GET", `/api/brand-revenue/me?${P}&branch=none`, { tok: T.A });
  check("filter not recorded: 15", r.json?.totals?.transactions === 15);
  r = await call("GET", `/api/brand-revenue/me?${P}&source=reward`, { tok: T.A });
  check("the table filtered to rewards also lists the combined bill (5 rows); the cards stay whole", r.json?.transactions?.total === 5 && r.json.totals.transactions === 18, `${r.json?.transactions?.total}`);
  r = await call("GET", `/api/brand-revenue/me?${P}&pageSize=5&page=4`, { tok: T.A });
  check("paging: 5 a page, page 4 of 4 has 3, newest first overall", r.json?.transactions?.pages === 4 && r.json.transactions.rows.length === 3 && r.json.transactions.page === 4, JSON.stringify({ p: r.json?.transactions?.pages, n: r.json?.transactions?.rows?.length }));
  r = await call("GET", `/api/brand-revenue/me/export.csv?${P}`, { tok: T.A });
  const lines = r.text.replace(/^\uFEFF/, "").split("\n");
  check("CSV: a header and 18 rows, no private details", r.status === 200 && /text\/csv/.test(r.type || "") && lines.length === 19 && lines[0].startsWith("date (Karachi),source") && leaks(r.text).length === 0, `${r.status} ${lines.length}`);
  r = await call("GET", "/api/brand-revenue/me?period=custom&from=2026-12-15&to=2026-12-01", { tok: T.A });
  check("a backwards range → 400 with a plain message", r.status === 400 && /start first/.test(r.json?.message || ""), r.text.slice(0, 100));

  console.log("── only its own; brand and admin equal");
  r = await call("GET", `/api/brand-revenue/me?${P}`, { tok: T.B });
  check("brand B sees only its own (1 sale, PKR 4,500)", r.json?.totals?.transactions === 1 && r.json.totals.revenue === 4500, JSON.stringify(r.json?.totals));
  r = await call("GET", `/api/brand-revenue/admin/brands?${P}`, { tok: T.B });
  check("a brand can't open the admin view (403)", r.status === 403);
  r = await call("GET", `/api/brand-revenue/me?${P}`, { tok: T.S1 });
  check("a student can't open it (403)", r.status === 403);
  r = await call("GET", `/api/brand-revenue/admin/brands?${P}`, { tok: T.admin });
  const adminA = r.json?.brands?.find((b) => b.brandId === String(ids.A));
  check("admin list: brand A's totals equal the brand's own", adminA && JSON.stringify(pick(adminA)) === JSON.stringify(pick(me.totals)), JSON.stringify(adminA && pick(adminA)));
  check("…and each source equals", adminA && ["offer", "loyalty", "surprise_box", "reward"].every((s) => JSON.stringify(adminA.bySource[s]) === JSON.stringify(me.bySource[s])));
  check("admin totals: A + B, and the deleted brand kept apart (PKR 900)", r.json?.totals?.revenue === 14700 + 4500 + 900 && r.json.deletedBrands?.revenue === 900, JSON.stringify(r.json?.totals));
  check("each brand has a 30-day trend", r.json?.brands?.every((b) => Array.isArray(b.trend30) && b.trend30.length === 30));
  check("the test account's sale is in no total", !r.text.includes("9999"));
  r = await call("GET", `/api/brand-revenue/admin/brands/${ids.A}?${P}`, { tok: T.admin });
  check("admin opening brand A: exactly the brand's view", r.status === 200 && JSON.stringify({ ...r.json }) === JSON.stringify(me), r.status);
  r = await call("GET", `/api/brand-revenue/admin/brands/${ids.A}?${P}&separate=1`, { tok: T.admin });
  check("…show separately: 19 rows, none combined", r.json?.totals?.transactions === 19 && r.json.totals.combined === 0, JSON.stringify(r.json?.totals && pick(r.json.totals)));
  r = await call("GET", `/api/brand-revenue/admin/brands/${oid()}?${P}`, { tok: T.admin });
  check("an unknown brand → 404", r.status === 404);
  r = await call("GET", `/api/brand-revenue/admin/brands/export.csv?${P}`, { tok: T.admin });
  check("admin CSV: a header, each brand and the totals row (deleted brand included: 20,100)", r.status === 200 && /all brands,20100/.test(r.text.replace(/\r/g, "")), r.text.slice(0, 160));

  console.log("── the brand's older screens, now in Karachi days");
  r = await call("GET", "/api/offers/savings-report?from=2026-12-10&to=2026-12-10", { tok: T.A });
  check("savings history, 10 Dec: the 00:00 Karachi sale only", Array.isArray(r.json) && r.json.length === 1 && r.json[0].bill === 400, JSON.stringify(r.json?.map?.((x) => x.bill)));
  // fix/revenue-consistency: the Redemptions page (savings history) is the Revenue page's rows: all four sources, a bill
  // paid two ways once. Its totals equal the Revenue page's, all time and for a day.
  const revAll = (await call("GET", "/api/brand-revenue/me?period=all&pageSize=200", { tok: T.A })).json;
  r = await call("GET", "/api/offers/savings-report?page=1&pageSize=3", { tok: T.A });
  check("savings history paged: 3 of all, its totals = the Revenue page's (revenue, sales, discount, transactions, students)",
    r.json?.items?.length === 3 && r.json.total === revAll.totals.transactions && r.json.totals.revenue === revAll.totals.revenue && r.json.totals.paid === revAll.totals.revenue
      && r.json.totals.sales === revAll.totals.sales && r.json.totals.discount === revAll.totals.discount && r.json.totals.transactions === revAll.totals.transactions && r.json.totals.students === revAll.totals.uniqueStudents,
    JSON.stringify({ n: r.json?.items?.length, total: r.json?.total, totals: r.json?.totals, rev: revAll?.totals }));
  r = await call("GET", "/api/offers/savings-report", { tok: T.A });
  check("…without a page: every row (an array), as many as the Revenue page's transactions", Array.isArray(r.json) && r.json.length === revAll.totals.transactions, String(r.json?.length));
  r = await call("GET", "/api/offers/savings-report?page=1&pageSize=50&type=promo", { tok: T.A });
  check("savings history filtered on the server: promo only (the store order + the older code)", r.json?.total === 2 && r.json.items.every((x) => x.redemptionType === "promo"), JSON.stringify({ t: r.json?.total }));
  r = await call("GET", "/api/offers/savings-report?page=1&pageSize=50&q=sana", { tok: T.A });
  check("…searched by first name on the server (Sana: as many as on the Revenue page)", r.json?.total === revAll.transactions.rows.filter((x) => x.student?.name === "Sana").length && r.json.total > 0, String(r.json?.total));
  r = await call("GET", "/api/offers/savings-report?page=1&pageSize=50&sort=bill&dir=asc", { tok: T.A });
  const minBill = Math.min(...revAll.transactions.rows.filter((x) => x.bill != null).map((x) => x.bill));
  check("…sorted on the server (smallest bill first; rows without a bill last)", r.json?.items?.[0]?.bill === minBill && r.json.items[r.json.items.length - 1].bill == null === revAll.transactions.rows.some((x) => x.bill == null), String(r.json?.items?.[0]?.bill));
  r = await call("GET", "/api/offers/savings-report?page=1&pageSize=50&from=2026-12-09&to=2026-12-09", { tok: T.A });
  const rev9 = (await call("GET", "/api/brand-revenue/me?period=custom&from=2026-12-09&to=2026-12-09", { tok: T.A })).json;
  check("…a Karachi day with paging: 9 Dec = the Revenue page's 9 Dec (the 23:59 sale)", r.json?.total === rev9.totals.transactions && r.json.totals.revenue === rev9.totals.revenue && r.json.items.some((x) => x.bill === 300), String(r.json?.total));
  r = await call("GET", "/api/promo-codes/brand-stats?from=2026-12-10&to=2026-12-10", { tok: T.A });
  check("brand stats with plain days: Karachi days (10 Dec: 1 sale)", r.status === 200 && (r.json?.stats?.totalRedemptions ?? r.json?.totalRedemptions ?? r.json?.data?.totalRedemptions) === 1, r.text.slice(0, 200));

  console.log("── cache and stored data");
  check("reading changed nothing stored (every source collection and the users)", before === JSON.stringify(["Offer", "PromoCode", "LoyaltyReward", "SurplusOrder", "RewardRedemption", "RedemptionArchive", "User"].map(rows)));
  await call("GET", "/api/brand-revenue/me?period=all", { tok: T.A });
  await reqS("./models/Offer").updateOne({ _id: ids.OA }, { $push: { redemptions: red(null, ids.S3, 100, 10, new Date().toISOString()) } });
  r = await call("GET", "/api/brand-revenue/me?period=all", { tok: T.A });
  const fresh = r.json?.totals?.transactions;
  check("a new sale shows at once (the write cleared the 60 s cache)", fresh === 19, String(fresh));

  server.close();
  const failed = results.filter((x) => !x).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error("FATAL", e); process.exit(2); });
