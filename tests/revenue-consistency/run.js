// fix/revenue-consistency: every money number a brand or an admin sees is the same answer (services/brandRevenue).
//   1. the case: the dashboard's "revenue from tdc" (Revenue page, all time) was Rs 350 less than the Redemptions page:
//      the Redemptions page read the offer redemptions alone, so a reward used on the same bill (Rs 350 off) was not
//      taken off what the student paid. Reproduced with the old reader (brandSales) next to the new one.
//   2. the same brand + period give identical totals on: the dashboard tile, the Revenue page, the Redemptions page
//      (savings history), the verify screens' stats, the admin brand view, the admin all-brands row, the admin brand
//      profile and the older admin brands-revenue list. Seeded across all four sources with a test account, a
//      reversed store order, a store order with its promo code (once), an older code with no redemption, a combined
//      bill, a reward with no bill, and paisa amounts (rounded once, to the paisa).
//   node tests/revenue-consistency/run.js [serverDir]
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
for (const k of ["R", "Q", "S1", "S2", "S3", "T", "admin", "uni", "OR", "OQ", "P1", "P2", "Q1"]) ids[k] = oid();
const at = (iso) => new Date(iso);
const user = (id, role, name, extra = {}) => ({ _id: id, name, email: `${String(name).split(" ")[0].toLowerCase()}@student.test`, password: "$2a$04$seedhashseedhashseedhashseedhashseedhashseedhashseedha", role, status: "Verified", accountStatus: "active", brandApprovalStatus: role === "brand" ? "approved" : undefined, createdAt: at("2026-01-01T00:00:00Z"), ...extra });
fake.seed(coll("University"), [{ _id: ids.uni, name: "SZABIST", status: "approved" }]);
fake.seed(coll("User"), [
  user(ids.R, "brand", "repro", { brandName: "Repro Cafe" }), user(ids.Q, "brand", "quick", { brandName: "Quick Bites", platform: "woocommerce" }),
  user(ids.S1, "student", "Sana Q", { university: ids.uni }), user(ids.S2, "student", "Taha A", { universityName: "NED University" }), user(ids.S3, "student", "Umar F", { university: ids.uni }),
  user(ids.T, "student", "Tester Account", { email: "qa@testco.invalid" }), user(ids.admin, "admin", "admin"),
]);
fake.seed("branches", [{ _id: ids.Q1, brand: ids.Q, name: "Main counter" }]);
const red = (student, bill, saved, when, extra = {}) => ({ _id: oid(), student, billAmount: bill, savedAmount: saved, redeemedAt: at(when), ...extra });
fake.seed(coll("Offer"), [
  // the case: offers only, plus a Rs 350 reward used on one of the same bills
  { _id: ids.OR, brand: ids.R, title: "Repro 10%", discountPercentage: 10, status: "active", claimedBy: [], promoCodesGenerated: [], createdAt: at("2026-11-01T00:00:00Z"), redemptions: [
    red(ids.S1, 3500, 350, "2026-12-01T06:00:00Z"), red(ids.S2, 1999.99, 199.999, "2026-12-02T06:00:00Z"), red(ids.S3, 4200.5, 420.05, "2026-12-03T06:00:00Z"),
  ] },
  { _id: ids.OQ, brand: ids.Q, title: "Quick 15%", discountPercentage: 15, status: "active", claimedBy: [], promoCodesGenerated: [], createdAt: at("2026-11-01T00:00:00Z"), redemptions: [
    red(ids.S1, 1234.5, 185.175, "2026-12-05T05:00:00Z"),                                                         // paisa
    red(ids.S2, 999.99, 149.9985, "2026-12-05T06:00:00Z"),                                                         // paisa
    red(ids.S3, 2000, 300, "2026-12-06T05:00:00Z"),                                                                // + a reward on the same bill
    red(ids.T, 5000, 750, "2026-12-06T06:00:00Z"),                                                                 // a test account: out
    red(ids.S2, 1500, 225, "2026-12-07T05:00:00Z", { externalOrderId: "woo-9", reversedAt: at("2026-12-08T05:00:00Z") }), // reversed: out
    red(ids.S2, 1800, 270, "2026-12-08T05:00:00Z", { promoCode: "QKSTORE1", promoCodeId: ids.P1, externalOrderId: "woo-10" }), // store order + its code: once
  ] },
]);
fake.seed(coll("PromoCode"), [
  { _id: ids.P1, code: "QKSTORE1", offer: ids.OQ, student: ids.S2, brand: ids.Q, discountPercentage: 15, status: "used", usedAt: at("2026-12-08T05:00:00Z"), externalAmount: 1800, externalProvider: "woocommerce", offerTitle: "Quick 15%" },
  { _id: ids.P2, code: "QKOLD2", offer: ids.OQ, student: ids.S3, brand: ids.Q, discountPercentage: 15, status: "used", usedAt: at("2026-12-09T05:00:00Z"), externalAmount: 640, externalProvider: "none", offerTitle: "Quick 15%" }, // older code, no redemption
]);
fake.seed(coll("LoyaltyReward"), [{ _id: oid(), program: oid(), programVersion: 1, brand: ids.Q, student: ids.S1, cycleKey: "1", status: "used", kind: "item", value: 1, label: "free drink", usedAt: at("2026-12-10T05:00:00Z"), billAmount: null, savedAmount: null, redemptionId: null }]);
fake.seed(coll("SurplusOrder"), [{ _id: oid(), listing: oid(), brand: ids.Q, branch: ids.Q1, student: ids.S3, hold: oid(), idempotencyKey: "k1", ref: "SB-QQQQQ", qty: 1,
  priceSnapshot: { unitPrice: 400, listPrice: 600, total: 400, currency: "PKR" }, paymentMode: "pay_at_pickup", paymentState: "paid_at_pickup", paidMarkedAt: at("2026-12-11T08:00:00Z"), state: "COMPLETED", pickupStart: at("2026-12-11T07:00:00Z"), pickupEnd: at("2026-12-11T09:00:00Z"), pickupCodeHash: "x", pickupCodeNonce: "y", disclosures: {} }]);
const rr = (extra) => ({ _id: oid(), user: ids.S3, reward: oid(), code: `TDC-${Math.random().toString(36).slice(2, 6).toUpperCase()}-S`, costPoints: 0, status: "used", expiresAt: at("2026-12-30T00:00:00Z"), snapshot: { title: "voucher" }, ...extra });
fake.seed(coll("RewardRedemption"), [
  rr({ usedBy: ids.R, user: ids.S1, usedAt: at("2026-12-01T06:10:00Z"), bill: { billAmount: 3500, discountAmount: 350, amountDue: 2800 } }), // the case: on S1's 3,500 bill
  rr({ usedBy: ids.Q, usedAt: at("2026-12-06T05:10:00Z"), bill: { billAmount: 2000, discountAmount: 200, amountDue: 1500 } }),              // on S3's 2,000 bill: combined
  rr({ usedBy: null, usedAt: at("2026-12-06T07:00:00Z"), bill: { billAmount: 900, discountAmount: 90, amountDue: 810 } }),                 // not at a brand: not a sale
]);
const token = (who, role) => jwt.sign({ id: String(ids[who]), role }, "test-only", { expiresIn: "1h" });

let PORT;
function call(method, url, { tok } = {}) {
  return new Promise((resolve) => {
    const q = http.request({ host: "127.0.0.1", port: PORT, method, path: url, headers: tok ? { authorization: `Bearer ${tok}` } : {} }, (res) => {
      let t = ""; res.on("data", (c) => (t += c)); res.on("end", () => { let j = null; try { j = JSON.parse(t); } catch {} resolve({ status: res.statusCode, json: j, text: t }); });
    });
    q.on("error", (e) => resolve({ status: 0, json: null, text: String(e) }));
    q.end();
  });
}
const results = [];
const check = (name, ok, detail = "") => { results.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${!ok && detail ? "  (" + String(detail).slice(0, 400) + ")" : ""}`); };
const money = (n) => Math.round(n * 100) / 100;

(async () => {
  process.env.METRICS_TEST_EMAIL_DOMAINS = "testco.invalid";
  const server = app.listen(0); PORT = server.address().port;
  const T = { R: token("R", "brand"), Q: token("Q", "brand"), admin: token("admin", "admin") };

  console.log("-- 1. the case: Rs 350 between the dashboard and the Redemptions page");
  const old = require(path.join(SERVER, "services", "brandSales"));
  const before = old.figures(await old.salesRows({ brandIds: [String(ids.R)] }));
  const dash = (await call("GET", "/api/brand-revenue/me?period=all&pageSize=1", { tok: T.R })).json.totals;
  check("the old Redemptions reader (offers alone): paid = 8,730.441, never rounded", Math.abs(before.totalRevenue - 8730.441) < 1e-6, before.totalRevenue);
  check("the dashboard / Revenue page: 8,380.44 (the reward's Rs 350 is off the same bill), to the paisa", dash.revenue === 8380.44 && dash.transactions === 3 && dash.combined === 1, JSON.stringify(dash));
  check("the gap was the reward on the shared bill: Rs 350.00 (plus the paisa the old one never rounded)", money(before.totalRevenue - dash.revenue) === 350, before.totalRevenue - dash.revenue);
  const red3 = (await call("GET", "/api/offers/savings-report?page=1&pageSize=50", { tok: T.R })).json;
  check("now the Redemptions page = the dashboard: 8,380.44, 3 transactions, the combined bill once", red3.totals.revenue === dash.revenue && red3.totals.transactions === 3 && red3.items.filter((x) => x.combined).length === 1, JSON.stringify(red3.totals));

  console.log("-- 2. one brand, every page, the same totals");
  // each row rounded to the paisa first (as the server), then added
  const want = { revenue: money(money(1234.5 - money(185.175)) + money(999.99 - money(149.9985)) + (2000 - 500) + (1800 - 270) + (640 - 96) + 400), sales: money(1234.5 + 999.99 + 2000 + 1800 + 640 + 600), transactions: 7, students: 3 };
  const rev = (await call("GET", "/api/brand-revenue/me?period=all&pageSize=200", { tok: T.Q })).json;
  check(`the Revenue page (all time): revenue ${want.revenue}, sales ${want.sales}, 7 transactions (a reward without a bill counts, the test account / reversed order / no-brand reward don't), 3 students`,
    rev.totals.revenue === want.revenue && rev.totals.sales === want.sales && rev.totals.transactions === want.transactions && rev.totals.uniqueStudents === want.students, JSON.stringify(rev.totals));
  check("revenue + discount = sales exactly (paid is the bill minus the rounded discount, never a paisa off)", money(rev.totals.revenue + rev.totals.discount) === rev.totals.sales, JSON.stringify(rev.totals));
  check("money to the paisa (two decimals at most)", [rev.totals.revenue, rev.totals.sales, rev.totals.discount].every((v) => Math.round(v * 100) === v * 100 || Math.abs(Math.round(v * 100) - v * 100) < 1e-6));
  const T0 = rev.totals;
  const same = (label, t) => check(`${label} = the Revenue page`, t && t.revenue === T0.revenue && t.sales === T0.sales && t.discount === T0.discount && t.transactions === T0.transactions && t.students === T0.uniqueStudents, JSON.stringify(t));
  const dashQ = (await call("GET", "/api/brand-revenue/me?period=all&pageSize=1", { tok: T.Q })).json.totals;
  same("the dashboard tile (revenue from tdc, transactions)", { revenue: dashQ.revenue, sales: dashQ.sales, discount: dashQ.discount, transactions: dashQ.transactions, students: dashQ.uniqueStudents });
  const sav = (await call("GET", "/api/offers/savings-report?page=1&pageSize=50", { tok: T.Q })).json;
  same("the Redemptions page totals row", { revenue: sav.totals.revenue, sales: sav.totals.sales, discount: sav.totals.discount, transactions: sav.totals.transactions, students: sav.totals.students });
  check("…and its rows add up to it (paid), the same rows as the Revenue page", money(sav.items.reduce((s, x) => s + (x.bill == null ? 0 : x.paid), 0)) === T0.revenue && sav.total === rev.transactions.total);
  const list = (await call("GET", "/api/offers/savings-report", { tok: T.Q })).json;
  check("…without a page (older readers): as many rows as transactions", Array.isArray(list) && list.length === T0.transactions);
  const stats = (await call("GET", "/api/promo-codes/brand-stats", { tok: T.Q })).json.stats;
  same("the verify screens' stats", { revenue: stats.totalRevenue, sales: stats.totalBill, discount: stats.totalSavings, transactions: stats.totalRedemptions, students: stats.uniqueStudents });
  const adminView = (await call("GET", `/api/brand-revenue/admin/brands/${ids.Q}?period=all&pageSize=1`, { tok: T.admin })).json.totals;
  same("the admin's view of the brand", { revenue: adminView.revenue, sales: adminView.sales, discount: adminView.discount, transactions: adminView.transactions, students: adminView.uniqueStudents });
  const allRow = (await call("GET", "/api/brand-revenue/admin/brands?period=all", { tok: T.admin })).json.brands.find((b) => b.brandId === String(ids.Q));
  same("the admin all-brands row", { revenue: allRow.revenue, sales: allRow.sales, discount: allRow.discount, transactions: allRow.transactions, students: allRow.uniqueStudents });
  const prof = (await call("GET", `/api/offers/brand/${ids.Q}/redemptions`, { tok: T.admin })).json.stats;
  same("the admin brand profile", { revenue: prof.totalRevenue, sales: prof.totalBill, discount: prof.totalSaved, transactions: prof.totalRedemptions, students: prof.uniqueStudents });
  const own = (await call("GET", `/api/offers/brand/${ids.Q}/redemptions`, { tok: T.Q })).json;
  check("…a brand reading its own: first names only, no e-mail or roll no", own.redemptions.every((x) => !("email" in x) && !("rollNo" in x)) && own.stats.totalRevenue === T0.revenue);
  const older = (await call("GET", "/api/offers/admin/brands-revenue", { tok: T.admin })).json.brands.find((b) => String(b._id) === String(ids.Q));
  same("the older admin brands-revenue list", { revenue: older.totalRevenue, sales: older.totalBill, discount: older.totalSaved, transactions: older.totalRedemptions, students: older.uniqueStudents });

  console.log("-- a period: Karachi days");
  const p = "period=custom&from=2026-12-05&to=2026-12-08";
  const revP = (await call("GET", `/api/brand-revenue/me?${p}&pageSize=1`, { tok: T.Q })).json.totals;
  const savP = (await call("GET", "/api/offers/savings-report?page=1&pageSize=50&from=2026-12-05&to=2026-12-08", { tok: T.Q })).json.totals;
  const statP = (await call("GET", "/api/promo-codes/brand-stats?from=2026-12-05&to=2026-12-08", { tok: T.Q })).json.stats;
  check("5–8 Dec: Revenue page = Redemptions page = verify stats (4 transactions)", revP.transactions === 4 && savP.revenue === revP.revenue && savP.transactions === revP.transactions && statP.totalRevenue === revP.revenue && statP.totalRedemptions === revP.transactions, JSON.stringify({ revP, savP, statP }));

  server.close();
  const failed = results.filter((x) => !x).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
