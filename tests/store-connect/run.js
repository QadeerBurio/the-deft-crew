// Store Connect (feat/store-connect): one connection per brand on Shopify, WooCommerce or a custom website, one order
// pipeline (StoreOrderEvent, counted once, only when paid), codes created on the store (retry once, else not issued),
// the signed order API, the WordPress plugin, the admin list, the storeConnectV1 flag and the kill switch.
//   node tests/store-connect/run.js [serverDir]
// Real routes, models and services; MongoDB is tests/hide-user-secrets/fake-mongo.js (unique indexes on), DNS and
// HTTPS are fake WooCommerce stores answered in-process, the tdc Shopify app (create-discount) is a stub, e-mail and
// Expo are stubbed. No database, no network, no .env.
const path = require("path");
const http = require("http");
const crypto = require("crypto");
const Module = require("module");

const SERVER = path.resolve(process.argv[2] || path.join(__dirname, "..", ".."));
const reqS = Module.createRequire(path.join(SERVER, "server.js"));
process.env.JWT_SECRET = "test-only";
process.env.DISABLE_NOTIFICATION_PUSH = "true";
for (const k of ["MONGO_URI", "MONGODB_URI", "REDIS_URL", "STORE_CONNECT_RATE_LIMIT", "STORE_CALLBACK_RATE_LIMIT", "STORE_WEBHOOK_RATE_LIMIT", "STORE_API_RATE_LIMIT", "FLAG_STORE_CONNECT_V1", "FLAG_STORE_CONNECT_WOO_PLUGIN"]) delete process.env[k];
process.env.STORE_CONNECT_ENABLED = "true";
process.env.STORE_CREDENTIALS_KEY = crypto.randomBytes(32).toString("base64");
process.env.PUBLIC_BASE_URL = "https://api.test";
process.env.BRAND_PORTAL_URL = "https://portal.test";
process.env.SHOPIFY_APP_API_KEY = "app-shared-key-test";
process.env.SHOPIFY_APP_REMIX_URL = "https://remix.test";
process.env.SHOPIFY_INSTALL_URL = "https://apps.shopify.com/tdc-test";

// ---------- stubs (before any server file loads) ----------
class Expo {
  static isExpoPushToken() { return false; }
  chunkPushNotifications(m) { return [m]; }
  async sendPushNotificationsAsync(ms) { return ms.map(() => ({ status: "ok", id: "ticket" })); }
  chunkPushNotificationReceiptIds(ids) { return [ids]; }
  async getPushNotificationReceiptsAsync() { return {}; }
}
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "dotenv") return { config: () => ({ parsed: {} }) };
  if (request === "expo-server-sdk") return { Expo };
  const resolved = (() => { try { return Module._resolveFilename(request, parent, isMain); } catch { return ""; } })();
  if (resolved.endsWith(path.join("utils", "mailer.js"))) return { sendMail: async () => ({ sent: true }), logMailerStatus: () => {}, mailProvider: "test" };
  return origLoad.apply(this, arguments);
};

const dns = require("dns");
const HOSTS = { "woo.example": "93.184.216.34", "notwoo.example": "93.184.216.35" };
dns.promises.lookup = async (host) => {
  const v = HOSTS[host];
  if (!v) { const e = new Error("ENOTFOUND"); e.code = "ENOTFOUND"; throw e; }
  return [{ address: v, family: 4 }];
};

// fake WooCommerce store
const st = { keys: new Map(), coupons: new Map(), webhooks: new Map(), orders: new Map(), nextId: 100, couponPosts: 0, failCoupons: false };
const KEY = "ck_" + "a".repeat(40), SEC = "cs_" + "a".repeat(40);
st.keys.set(KEY, SEC);
const axios = reqS("axios");
for (const m of ["get", "put", "patch", "delete"]) axios[m] = async (url) => { throw new Error(`network blocked in test: ${m} ${url}`); };
// the tdc Shopify app's create-discount (server → app)
const remix = { mode: "ok", calls: [] };
axios.post = async (url, body, cfg) => {
  if (url !== "https://remix.test/api/internal/create-discount") throw new Error(`network blocked in test: post ${url}`);
  remix.calls.push({ body, key: cfg?.headers?.["X-API-KEY"] });
  if (remix.mode === "fail") { const e = new Error("Request failed with status code 502"); e.response = { status: 502, data: {} }; throw e; }
  return { status: 200, data: { success: true, shopifyDiscountId: `gid://shopify/DiscountCodeNode/${900 + remix.calls.length}` } };
};
axios.request = async (cfg) => {
  const u = new URL(cfg.url);
  if (u.hostname === "notwoo.example") return { status: 200, data: { namespaces: ["wp/v2"] } };
  if (u.hostname !== "woo.example") throw new Error("connect ECONNREFUSED");
  const method = String(cfg.method || "GET").toUpperCase();
  if (u.pathname === "/wp-json/" || u.pathname === "/wp-json") return { status: 200, data: { namespaces: ["wp/v2", "wc/v3"] } };
  if (!(cfg.auth && st.keys.get(cfg.auth.username) === cfg.auth.password)) return { status: 401, data: {} };
  const p = u.pathname.replace("/wp-json/wc/v3", "");
  let m;
  if (p === "/coupons" && method === "GET") return { status: 200, data: [] };
  if (p === "/coupons" && method === "POST") { st.couponPosts++; if (st.failCoupons) return { status: 500, data: {} }; const id = st.nextId++; st.coupons.set(String(id), { id, ...cfg.data }); return { status: 201, data: { id } }; }
  if ((m = p.match(/^\/coupons\/(\d+)$/)) && method === "DELETE") { st.coupons.delete(m[1]); return { status: 200, data: {} }; }
  if (p === "/webhooks" && method === "POST") { const id = st.nextId++; st.webhooks.set(String(id), { id, status: "active", ...cfg.data }); return { status: 201, data: { id } }; }
  if ((m = p.match(/^\/webhooks\/(\d+)$/)) && method === "DELETE") { const had = st.webhooks.delete(m[1]); return { status: had ? 200 : 404, data: {} }; }
  if ((m = p.match(/^\/orders\/(\d+)$/)) && method === "GET") { const o = st.orders.get(m[1]); return o ? { status: 200, data: o } : { status: 404, data: {} }; }
  return { status: 404, data: {} };
};

const logLines = [];
for (const k of ["log", "warn", "error", "info"]) {
  const orig = console[k];
  console[k] = (...a) => { logLines.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")); if (process.env.SHOW_LOGS) orig(...a); };
}

const mongoose = reqS("mongoose");
const fake = require(path.join(SERVER, "tests", "hide-user-secrets", "fake-mongo"));
fake.install(mongoose, mongoose.Types.ObjectId, { unique: true });
const express = reqS("express");
const jwt = reqS("jsonwebtoken");
const box = reqS("./utils/secretBox");
const sc = reqS("./services/storeConnect");
const orders = reqS("./services/storeOrders");
const brandSales = reqS("./services/brandSales");
const wpPlugin = reqS("./services/wpPlugin");

const responses = [];
const app = express();
app.set("io", { to: () => ({ emit() {} }), emit() {} });
app.use(express.json({ limit: "5mb", verify: (req, res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: true }));
app.use((req, res, next) => {
  const send = res.send.bind(res);
  res.send = (body) => { responses.push({ url: req.originalUrl, status: res.statusCode, text: Buffer.isBuffer(body) ? "<binary>" : typeof body === "string" ? body : JSON.stringify(body) }); return send(body); };
  next();
});
app.use("/api/brand/store", reqS("./routes/brandStore.routes"));
app.use("/api/webhooks/woocommerce", reqS("./routes/storeWebhook.routes"));
app.use("/api/v1/store", reqS("./routes/storeApi.routes"));
app.use("/api/promo-codes", reqS("./routes/promoCode.routes"));
app.use("/api/offers", reqS("./routes/offer.routes")); // fix/store-reversals: the student's lists and caps
app.use("/api/shopify-app", reqS("./routes/shopifyApp.routes"));
app.use("/api/admin/store-connections", reqS("./routes/adminStoreConnections.routes"));

// ---------- seed ----------
const oid = () => new mongoose.Types.ObjectId();
const ids = {};
for (const k of ["SH", "WO", "CU", "PL", "LG", "X", "S", "S2", "S3", "S4", "admin", "L2", "L3", "oL2", "oSH", "oWO", "oCU", "oPL", "oLG", "oX"]) ids[k] = oid();
const user = (id, role, name, extra = {}) => ({ _id: id, name, email: `${name}@test.local`, password: "$2a$04$seedhashseedhashseedhashseedhashseedhashseedhashseedha", role, status: "Verified", accountStatus: "active", brandApprovalStatus: role === "brand" ? "approved" : undefined, createdAt: new Date(), updatedAt: new Date(), ...extra });
fake.seed("users", [
  user(ids.SH, "brand", "shopbrand", { brandName: "Shoply" }),
  user(ids.WO, "brand", "woobrand", { brandName: "Woody" }),
  user(ids.CU, "brand", "custombrand", { brandName: "Customa" }),
  user(ids.PL, "brand", "pluginbrand", { brandName: "Plugo" }),
  user(ids.LG, "brand", "legacybrand", { brandName: "Legacy", shopifyStoreUrl: "legacy.myshopify.com", platform: "shopify" }),
  user(ids.X, "brand", "otherbrand", { brandName: "Other" }),
  user(ids.L2, "brand", "oldlink2", { brandName: "Old Link Two", shopifyStoreUrl: "old-two.myshopify.com", platform: "shopify" }), // linked before Store Connect
  user(ids.L3, "brand", "oldlink3", { brandName: "Old Link Three", shopifyStoreUrl: "old-three.myshopify.com", platform: "shopify" }),
  user(ids.S, "student", "sana"),
  user(ids.S2, "student", "sara"),
  user(ids.S3, "student", "sadia"),
  user(ids.S4, "student", "sobia"),
  user(ids.admin, "admin", "admin"),
]);
const offer = (id, brand, extra = {}) => ({ _id: id, brand, title: `deal ${String(brand).slice(-4)}`, discountPercentage: 20, category: "Cafe & Coffee", isOnline: true, isInStore: false, claimedBy: [ids.S, ids.S2, ids.S3, ids.S4], redemptions: [], promoCodesGenerated: [], createdAt: new Date(), updatedAt: new Date(), ...extra });
fake.seed("offers", [offer(ids.oSH, ids.SH), offer(ids.oWO, ids.WO), offer(ids.oCU, ids.CU), offer(ids.oPL, ids.PL), offer(ids.oLG, ids.LG), offer(ids.oX, ids.X), offer(ids.oL2, ids.L2)]);
process.env.FLAG_STORE_CONNECT_V1 = `ids:${[ids.SH, ids.WO, ids.CU, ids.PL, ids.L2, ids.L3].join(",")}`;
process.env.FLAG_STORE_CONNECT_WOO_PLUGIN = `ids:${ids.PL}`; // the plugin path has its own flag
const token = (who, role) => jwt.sign({ id: String(ids[who]), role }, "test-only", { expiresIn: "1h" });

let PORT;
function call(method, url, { body, tok, headers = {}, raw } = {}) {
  return new Promise((resolve) => {
    const data = raw != null ? raw : body != null ? JSON.stringify(body) : null;
    const h = { ...headers };
    if (data != null) { h["content-type"] = h["content-type"] || "application/json"; h["content-length"] = Buffer.byteLength(data); }
    if (tok) h.authorization = `Bearer ${tok}`;
    const q = http.request({ host: "127.0.0.1", port: PORT, method, path: url, headers: h }, (res) => {
      const chunks = []; res.on("data", (c) => chunks.push(c)); res.on("end", () => { const buf = Buffer.concat(chunks); const t = buf.toString(); let j = null; try { j = JSON.parse(t); } catch {} resolve({ status: res.statusCode, json: j, text: t, buf, headers: res.headers }); });
    });
    q.on("error", (e) => resolve({ status: 0, text: String(e) }));
    if (data != null) q.write(data);
    q.end();
  });
}
// a signed call to the store API, as a custom website / the plugin makes it
function signed(method, url, { key, secret, body, ts = Math.floor(Date.now() / 1000), signPath = url } = {}) {
  const raw = body == null ? "" : JSON.stringify(body);
  const sig = sc.sign(secret, ts, method, signPath, raw);
  return call(method, url, { raw: body == null ? null : raw, headers: { "X-TDC-Key": key, "X-TDC-Timestamp": String(ts), "X-TDC-Signature": sig } });
}
const appCall = (url, body, key = process.env.SHOPIFY_APP_API_KEY) => call("POST", url, { body, headers: { "x-api-key": key } });

const results = [];
const out = [];
const check = (name, ok, detail = "") => { results.push(!!ok); out.push(`${ok ? "PASS" : "FAIL"}  ${name}${detail && !ok ? "  (" + String(detail).slice(0, 300) + ")" : ""}`); };
const rows = (coll, f = () => true) => (fake.STORE.get(coll) || []).filter(f);
const same = (a, b) => String(a) === String(b);
const conn = (brand) => rows("brandstoreconnections", (c) => same(c.brand, brand))[0];
const userDoc = (id) => rows("users", (u) => same(u._id, id))[0];
const promoByCode = (code) => rows("promocodes", (p) => p.code === code)[0];
const offerDoc = (id) => rows("offers", (o) => same(o._id, id))[0];
const events = (c) => rows("storeorderevents", (e) => same(e.connection, c._id));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DAY = 86400000;
const ageClaim = (code, days) => { const p = promoByCode(code); p.storeClaim.at = new Date(Date.now() - days * DAY); };
const b64 = (secret, rawBody) => crypto.createHmac("sha256", secret).update(rawBody).digest("base64");
const ONE_TIME = /\/(custom\/start|custom\/rotate|woocommerce\/plugin)$/;

(async () => {
  const server = app.listen(0); PORT = server.address().port;
  const T = { SH: token("SH", "brand"), WO: token("WO", "brand"), CU: token("CU", "brand"), PL: token("PL", "brand"), X: token("X", "brand"), S: token("S", "student"), S2: token("S2", "student"), S3: token("S3", "student"), S4: token("S4", "student"), A: token("admin", "admin") };
  const genCode = async (tok, offerId) => call("POST", "/api/promo-codes/generate", { tok, body: { offerId: String(offerId) } });

  console.log("── units");
  check("crc32('123456789') = CBF43926 (the zip's checksum)", wpPlugin.crc32(Buffer.from("123456789")) === 0xcbf43926);
  check("sign(): hex HMAC-SHA256 over '<ts>.<METHOD>.<path>.<body>'", sc.sign("s", 1, "post", "/p", "{}") === crypto.createHmac("sha256", "s").update("1.POST./p.{}").digest("hex"));
  const nShop = orders.normalizeShopify({ id: 1, financial_status: "partially_paid", total_price: "10", discount_codes: [{ code: "ab", amount: "2" }] });
  check("Shopify: only financial_status 'paid' counts (partially_paid does not); codes upper case", nShop.paid === false && nShop.codes[0].code === "AB" && orders.normalizeShopify({ id: 2, financial_status: "paid" }).paid === true && orders.normalizeShopify({ id: 3, financial_status: "paid", cancelled_at: "2026-01-01" }).paid === false);
  check("WooCommerce: processing / completed count", orders.normalizeWoo({ id: 1, status: "processing" }).paid && !orders.normalizeWoo({ id: 1, status: "on-hold" }).paid);
  const bad = [{}, { orderId: "x y", total: 1 }, { orderId: "1" }, { orderId: "1", total: -1 }, { orderId: "1", total: 1, status: "maybe" }, { orderId: "1", total: 1, codes: ["bad code!"] }, { orderId: "1", total: 1, currency: "rupees" }, { orderId: "1", total: 1, test: "yes" }];
  check("custom order body: every bad shape is refused with a reason", bad.every((b) => orders.normalizeCustom(b).error), JSON.stringify(bad.map((b) => orders.normalizeCustom(b).error)));
  const good = orders.normalizeCustom({ orderId: "A-1", code: "x1", total: 900, status: "paid", test: true });
  check("custom order body: a good one (code → codes, test flag)", good.order?.codes[0].code === "X1" && good.order.paid && good.test === true);

  console.log("── flag and kill switch");
  let r = await call("GET", "/api/brand/store", { tok: T.CU });
  check("status with the flag: storeConnect, the Shopify install URL", r.json?.storeConnect === true && r.json.shopifyInstallUrl === "https://apps.shopify.com/tdc-test" && r.json.failedCodes === 0, r.text);
  r = await call("GET", "/api/brand/store", { tok: T.X });
  check("status without the flag: no Store Connect fields", r.status === 200 && r.json.storeConnect === undefined && r.json.shopifyInstallUrl === undefined);
  r = await call("POST", "/api/brand/store/custom/start", { tok: T.X, body: {} });
  check("Store Connect route without the flag → 404", r.status === 404);
  process.env.STORE_CONNECT_ENABLED = "false";
  r = await call("POST", "/api/brand/store/custom/start", { tok: T.CU, body: {} });
  const killedApi = await signed("POST", "/api/v1/store/orders", { key: "tdc_pk_" + "0".repeat(32), secret: "x", body: { orderId: "1", total: 1 } });
  check("kill switch off: Store Connect routes 404 even with the flag, the store API 503", r.status === 404 && killedApi.status === 503, `${r.status} ${killedApi.status}`);
  process.env.STORE_CONNECT_ENABLED = "true";
  r = await call("POST", "/api/brand/store/custom/start", { tok: T.S, body: {} });
  check("a student → 403", r.status === 403);

  console.log("── custom website");
  r = await call("POST", "/api/brand/store/custom/start", { tok: T.CU, body: { siteUrl: "https://shop.customa.example/" } });
  const cuKey = r.json?.apiKey, cuSecret = r.json?.secret;
  check("start: a public key and a secret (shown once), pending", /^tdc_pk_[a-f0-9]{32}$/.test(cuKey || "") && /^tdc_sk_[a-f0-9]{64}$/.test(cuSecret || "") && r.json.connection?.status === "pending" && r.json.connection.platform === "custom" && r.headers["cache-control"] === "no-store", r.text);
  check("the secret is stored sealed (AES-256-GCM), nowhere in plain text", conn(ids.CU).apiSecretEnc.startsWith("v1:") && box.open(conn(ids.CU).apiSecretEnc) === cuSecret && !JSON.stringify([...fake.STORE]).includes(cuSecret));
  r = await call("GET", "/api/brand/store", { tok: T.CU });
  check("status never shows the secret (only the public key)", r.json.connection.apiKey === cuKey && !r.text.includes(cuSecret) && !/apiSecretEnc|v1:/.test(r.text));
  r = await call("POST", "/api/brand/store/custom/start", { tok: T.CU, body: {} });
  // still pending (nothing signed arrived): starting again gives new credentials and the old key stops existing
  check("start again while pending → new key and secret, the old key gone", r.status === 200 && r.json.apiKey !== cuKey && r.json.secret !== cuSecret && conn(ids.CU).apiKey === r.json.apiKey, r.text);
  const cuK = r.json.apiKey, cuS = r.json.secret;

  const orderBody = (id, extra = {}) => ({ orderId: id, codes: [{ code: "NOPE", discount: 0 }], total: 1000, currency: "PKR", status: "paid", ...extra });
  r = await call("POST", "/api/v1/store/orders", { body: orderBody("o1") });
  check("unsigned order → 401", r.status === 401);
  r = await signed("POST", "/api/v1/store/orders", { key: cuK, secret: "tdc_sk_" + "f".repeat(64), body: orderBody("o1") });
  check("wrong secret → 401 (signature does not match)", r.status === 401 && /does not match/.test(r.json?.message), r.text);
  r = await signed("POST", "/api/v1/store/orders", { key: cuK, secret: cuS, body: orderBody("o1"), ts: Math.floor(Date.now() / 1000) - 400 });
  check("timestamp 400 s old → 401 (replay window 5 minutes)", r.status === 401 && /5 minutes/.test(r.json?.message), r.text);
  r = await signed("POST", "/api/v1/store/orders", { key: cuK, secret: cuS, body: orderBody("o1"), signPath: "/api/v1/store/other" });
  check("signed for another path → 401", r.status === 401);
  r = await signed("POST", "/api/v1/store/orders", { key: "tdc_pk_" + "1".repeat(32), secret: cuS, body: orderBody("o1") });
  check("unknown key → 401", r.status === 401 && /unknown key/.test(r.json?.message));
  check("refusals are noted on the connection (for the event log)", (conn(ids.CU).rejections || []).length >= 3);
  check("still pending: nothing valid arrived yet", conn(ids.CU).status === "pending");

  r = await signed("POST", "/api/v1/store/orders", { key: cuK, secret: cuS, body: orderBody("t1", { test: true, codes: ["TDCTEST"] }) });
  check("a valid signed test order → 200 test, and the connection turns Connected", r.status === 200 && r.json.outcome === "test" && r.json.test === true && conn(ids.CU).status === "connected", r.text);

  r = await genCode(T.S, ids.oCU);
  const cuCode = r.json?.promoCode?.code;
  check("a student's code at a custom-website brand: created (the site checks it with tdc), no remote call", r.status === 200 && promoByCode(cuCode)?.externalProvider === "custom" && promoByCode(cuCode).storeSync?.status === "created" && r.json.promoCode.onlineStore.connected === true, r.text);
  r = await signed("GET", `/api/v1/store/codes/validate?code=${cuCode.toLowerCase()}`, { key: cuK, secret: cuS });
  check("validate: the brand's code → valid, 20%, single use", r.json?.valid === true && r.json.discountPercent === 20 && r.json.singleUse === true, r.text);
  const xCode = (await genCode(T.S, ids.oX)).json?.promoCode?.code;
  r = await signed("GET", `/api/v1/store/codes/validate?code=${xCode}`, { key: cuK, secret: cuS });
  check("validate: another brand's code → not_found (never leaks other brands' codes)", r.json?.valid === false && r.json.reason === "not_found", r.text);

  r = await signed("POST", "/api/v1/store/orders", { key: cuK, secret: cuS, body: orderBody("o2", { codes: [{ code: cuCode, discount: 250 }], total: 1000, status: "pending" }) });
  check("an order with the code, not paid yet → waiting, the code stays active", r.json?.outcome === "waiting" && promoByCode(cuCode).status === "active", r.text);
  r = await signed("POST", "/api/v1/store/orders", { key: cuK, secret: cuS, body: orderBody("o2", { codes: [{ code: cuCode, discount: 250 }], total: 1000, status: "paid" }) });
  const cuOffer = offerDoc(ids.oCU);
  check("the same order, now paid → counted: code used, one redemption (bill 1000 + 250 = 1250, saved 20% = 250)", r.json?.outcome === "counted" && r.json.counted === 1 && promoByCode(cuCode).status === "used" && cuOffer.redemptions.length === 1 && cuOffer.redemptions[0].billAmount === 1250 && cuOffer.redemptions[0].savedAmount === 250 && cuOffer.redemptions[0].externalOrderId === "o2", r.text);
  r = await signed("POST", "/api/v1/store/orders", { key: cuK, secret: cuS, body: orderBody("o2", { codes: [{ code: cuCode, discount: 250 }], total: 1000, status: "paid" }) });
  check("the same order again → duplicate, still one redemption, one event (updates counted)", r.json?.duplicate === true && offerDoc(ids.oCU).redemptions.length === 1 && events(conn(ids.CU)).filter((e) => e.externalOrderId === "o2").length === 1 && events(conn(ids.CU)).find((e) => e.externalOrderId === "o2").updates === 3, r.text);
  r = await signed("POST", "/api/v1/store/orders", { key: cuK, secret: cuS, body: orderBody("o3", { codes: [{ code: xCode, discount: 100 }] }) });
  check("another brand's code on this brand's order → no_code, that code untouched", r.json?.outcome === "no_code" && promoByCode(xCode).status === "active");
  check("events keep no customer data (ids, totals, codes only)", events(conn(ids.CU)).every((e) => !/email|name|address|phone|customer|billing/i.test(JSON.stringify(e.raw || {}))));

  const cuSales = await brandSales.salesRows({ brandIds: [ids.CU] });
  check("brandSales (the one revenue source): one sale from the store order; the test order is not in it", cuSales.length === 1 && cuSales[0].externalOrderId === "o2" && cuSales[0].bill === 1250 && cuSales[0].saved === 250, JSON.stringify(cuSales));
  r = await call("GET", "/api/brand/store/analytics", { tok: T.CU });
  check("analytics: 1 order, revenue 1000 (paid), AOV 1000, 1 redemption, the code listed; orders seen 2 (o2, o3: refused and test orders are not orders)", r.json?.orders === 1 && r.json.revenue === 1000 && r.json.aov === 1000 && r.json.redemptions === 1 && r.json.codes[0].code === cuCode && r.json.ordersSeen === 2, r.text);
  r = await call("GET", "/api/brand/store/events", { tok: T.CU });
  const ev = r.json?.events || [];
  check("event log: accepted orders (with the test one marked) and the refused requests with a reason, max 20", ev.some((e) => e.test && e.outcome === "test") && ev.some((e) => e.outcome === "counted") && ev.some((e) => e.status === "rejected" && e.reason) && ev.length <= 20, r.text);
  r = await call("POST", "/api/brand/store/test-event", { tok: T.CU, body: { code: cuCode } });
  check("portal 'send test event' → a test event that never counts", r.json?.event?.test === true && r.json.event.outcome === "test" && offerDoc(ids.oCU).redemptions.length === 1, r.text);

  r = await call("POST", "/api/brand/store/custom/rotate", { tok: T.CU });
  const cuS2 = r.json?.secret;
  const oldSecret = await signed("POST", "/api/v1/store/orders", { key: cuK, secret: cuS, body: orderBody("o4") });
  const newSecret = await signed("POST", "/api/v1/store/orders", { key: cuK, secret: cuS2, body: orderBody("o4") });
  check("rotate: a new secret (once); the old one stops working, the new one works", /^tdc_sk_/.test(cuS2 || "") && cuS2 !== cuS && oldSecret.status === 401 && newSecret.status === 200, `${oldSecret.status} ${newSecret.status}`);
  // custom API, cash on delivery: "paid" isn't enough, "completed" counts
  const cuCod = (await genCode(T.S2, ids.oCU)).json?.promoCode?.code;
  r = await signed("POST", "/api/v1/store/orders", { key: cuK, secret: cuS2, body: { orderId: "cod-1", codes: [{ code: cuCod, discount: 200 }], total: 800, subtotal: 1000, paymentMethod: "cod", status: "paid" } });
  check("custom COD: status paid → not counted yet (waiting), the code held for 7 days", r.json?.outcome === "waiting" && promoByCode(cuCod).status === "active" && promoByCode(cuCod).storeClaim?.cod === true, r.text);
  r = await signed("POST", "/api/v1/store/orders", { key: cuK, secret: cuS2, body: { orderId: "cod-1", codes: [{ code: cuCod, discount: 200 }], total: 800, subtotal: 1000, paymentMethod: "cod", status: "completed" } });
  check("custom COD: status completed → counted (bill 1000, saved 200)", r.json?.outcome === "counted" && offerDoc(ids.oCU).redemptions.some((x) => x.promoCode === cuCod && x.billAmount === 1000 && x.savedAmount === 200), r.text);

  console.log("── fix/store-reversals: a refunded order frees the cap, leaves the student's lists and the brand's stats");
  const s4a = (await genCode(T.S4, ids.oCU)).json?.promoCode?.code;
  await signed("POST", "/api/v1/store/orders", { key: cuK, secret: cuS2, body: { orderId: "rv-1", codes: [{ code: s4a, discount: 100 }], total: 400, subtotal: 500, status: "paid" } });
  const s4b = (await genCode(T.S4, ids.oCU)).json?.promoCode?.code;
  await signed("POST", "/api/v1/store/orders", { key: cuK, secret: cuS2, body: { orderId: "rv-2", codes: [{ code: s4b, discount: 100 }], total: 400, subtotal: 500, status: "paid" } });
  r = await genCode(T.S4, ids.oCU);
  check("two counted orders today → a third code is refused (the 2-a-day / 2-in-total cap)", r.status === 400 && /2 times/.test(r.json?.message), r.text);
  // a loyalty visit the first order earned (as services/loyalty.js credits it), to see the reversal's source
  const rv1 = offerDoc(ids.oCU).redemptions.find((x) => x.externalOrderId === "rv-1");
  fake.seed("loyaltyledgers", [{ _id: oid(), program: oid(), programVersion: 1, brand: ids.CU, student: ids.S4, type: "CREDIT", visitsDelta: 1, redemptionId: rv1._id, offer: ids.oCU, source: "store-api", idempotencyKey: `credit:${rv1._id}`, effectiveAt: new Date(), createdAt: new Date() }]);
  let mine = await call("GET", "/api/offers/my-redemptions", { tok: T.S4 });
  const mineBefore = (mine.json?.redemptions || []).length;
  let stats = await call("GET", "/api/promo-codes/brand-stats", { tok: T.CU });
  const statsBefore = stats.json?.stats?.totalRedemptions;
  r = await signed("POST", "/api/v1/store/orders", { key: cuK, secret: cuS2, body: { orderId: "rv-1", codes: [{ code: s4a, discount: 100 }], total: 400, subtotal: 500, status: "refunded" } });
  check("the first order refunded → reversed", r.json?.outcome === "reversed", r.text);
  const rev = rows("loyaltyledgers", (x) => x.type === "REVERSAL" && same(x.redemptionId, rv1._id))[0];
  check("its loyalty visit is reversed with source 'store' (not 'admin')", rev?.source === "store" && rev.visitsDelta === -1, JSON.stringify(rev));
  r = await genCode(T.S4, ids.oCU);
  check("…which frees the student's cap: a new code is issued", r.status === 200 && r.json?.promoCode?.code, r.text);
  mine = await call("GET", "/api/offers/my-redemptions", { tok: T.S4 });
  check("the student's redemption list leaves the refunded one out", (mine.json?.redemptions || []).length === mineBefore - 1 && !(mine.json.redemptions || []).some((x) => x.redemptionId === String(rv1._id)), `${mineBefore} → ${mine.text}`);
  const claimed = await call("GET", "/api/offers/claimed", { tok: T.S4 });
  const cuOfferView = (claimed.json?.offers || claimed.json || []).find?.((o) => String(o._id) === String(ids.oCU));
  check("…and so does the claimed-offer view (its redemptions and today's count)", cuOfferView && cuOfferView.redemptions.length === 1 && cuOfferView.redemptionsToday === 1, JSON.stringify(cuOfferView && { n: cuOfferView.redemptions.length, today: cuOfferView.redemptionsToday }));
  stats = await call("GET", "/api/promo-codes/brand-stats", { tok: T.CU });

  check("brand stats: one redemption fewer", stats.json?.stats?.totalRedemptions === statsBefore - 1, `${statsBefore} → ${stats.json?.stats?.totalRedemptions}`);
  const dash = await call("GET", `/api/offers/brand/${ids.CU}/redemptions`, { tok: T.CU });
  const bs = stats.json?.stats || {}, ds = dash.json?.stats || {};
  check("brand-stats totals = the dashboard's (brandSales) for the same brand: redemptions, savings, revenue, bill", dash.status === 200 && bs.totalRedemptions === ds.totalRedemptions && bs.totalSavings === ds.totalSaved && bs.totalRevenue === ds.totalRevenue && bs.totalBill === ds.totalBill && bs.totalRedemptions > 0, JSON.stringify({ bs, ds }));
  const fromIso = new Date(Date.now() - 60000).toISOString(), toIso = new Date(Date.now() + 60000).toISOString();
  const ranged = await call("GET", `/api/promo-codes/brand-stats?from=${fromIso}&to=${toIso}`, { tok: T.CU });
  const fig = brandSales.figures(await brandSales.salesRows({ brandIds: [ids.CU], from: new Date(fromIso), to: new Date(toIso) }));
  check("…and for a date range (= brandSales for that range)", ranged.json?.stats?.totalRedemptions === fig.totalRedemptions && ranged.json.stats.totalSavings === fig.totalSaved && ranged.json.stats.totalRevenue === fig.totalRevenue, JSON.stringify({ r: ranged.json?.stats, fig }));
  check("the reversed redemption itself is kept (history)", offerDoc(ids.oCU).redemptions.some((x) => x.externalOrderId === "rv-1" && x.reversedAt));

  console.log("── WooCommerce (REST keys): code creation, retry, pipeline");
  r = await call("POST", "/api/brand/store/woocommerce/manual", { tok: T.WO, body: { storeUrl: "https://woo.example", consumerKey: KEY, consumerSecret: SEC } });
  check("WooCommerce connected (manual keys)", r.status === 200 && conn(ids.WO)?.status === "connected", r.text);
  r = await call("POST", "/api/brand/store/woocommerce/start", { tok: T.PL, body: { storeUrl: "https://notwoo.example" } });
  check("WooCommerce not detected (flag on) → the message names the plugin as the other path", r.status === 400 && /tdc for WooCommerce plugin/.test(r.json?.message) && r.json.fallback === "plugin", r.text);
  st.failCoupons = true;
  const before = st.couponPosts;
  r = await genCode(T.S, ids.oWO);
  const failed = rows("promocodes", (p) => same(p.brand, ids.WO) && p.storeSync?.status === "failed")[0];
  check("the store refuses the coupon twice → 502 'try again', the code is NOT issued (cancelled, storeSync failed, 2 attempts)", r.status === 502 && r.json?.code === "STORE_CODE_FAILED" && /try again/.test(r.json.message) && st.couponPosts - before === 2 && failed?.status === "cancelled" && failed.storeSync.attempts === 2, r.text);
  check("…not in the offer's generated codes; the brand sees a warning", !offerDoc(ids.oWO).promoCodesGenerated.some((x) => same(x, failed._id)) && /couldn't be created on your store/.test(conn(ids.WO).lastError));
  r = await call("GET", "/api/brand/store", { tok: T.WO });
  check("status: failedCodes 1, the warning in lastError", r.json?.failedCodes === 1 && /Store Connect/.test(r.json.connection.lastError), r.text);
  r = await call("GET", "/api/brand/store/codes", { tok: T.WO });
  check("code sync table: the failed code with Retry", r.json?.codes?.[0]?.status === "failed" && r.json.codes[0].canRetry === true && r.json.codes[0].code === failed.code, r.text);
  st.failCoupons = false;
  r = await call("POST", `/api/brand/store/codes/${failed._id}/retry`, { tok: T.WO });
  const retried = promoByCode(failed.code);
  check("Retry → created on the store, active again, the student told, the warning cleared", r.status === 200 && retried.status === "active" && retried.storeSync.status === "created" && [...st.coupons.values()].some((c) => c.code === failed.code) && rows("notifications", (n) => same(n.recipient, ids.S) && /is ready/.test(n.title)).length === 1 && conn(ids.WO).lastError === "", r.text);
  r = await call("POST", `/api/brand/store/codes/${failed._id}/retry`, { tok: T.WO });
  check("Retry on a code that isn't failed → 404", r.status === 404);
  const woCode = retried.code;
  r = await call("GET", "/api/brand/store/codes", { tok: T.WO });
  check("code sync table: now created", r.json.codes[0].status === "created");

  const hook = [...st.webhooks.values()].find((w) => w.delivery_url.endsWith(String(conn(ids.WO)._id)));
  st.orders.set("777", { id: 777, status: "processing", total: "850.00", currency: "PKR", discount_total: "200.00", line_items: [{ subtotal: "600.00" }, { subtotal: "400.00" }], shipping_total: "50.00", coupon_lines: [{ code: woCode, discount: "200.00" }], billing: { email: "buyer@example.com", first_name: "Ali" } });
  const wb = JSON.stringify({ id: 777, status: "processing", coupon_lines: [{ code: woCode }] });
  r = await call("POST", `/api/webhooks/woocommerce/${conn(ids.WO)._id}`, { raw: wb, headers: { "x-wc-webhook-topic": "order.updated", "x-wc-webhook-signature": b64("wrong", wb) } });
  check("WooCommerce webhook with a wrong X-WC-Webhook-Signature → 401", r.status === 401);
  r = await call("POST", `/api/webhooks/woocommerce/${conn(ids.WO)._id}`, { raw: wb, headers: { "x-wc-webhook-topic": "order.updated", "x-wc-webhook-signature": b64(hook.secret, wb) } });
  const woEvent = events(conn(ids.WO)).find((e) => e.externalOrderId === "777");
  check("signed WooCommerce order → through the pipeline: counted, one event, no customer data kept", r.json?.counted === 1 && r.json.outcome === "counted" && woEvent?.outcome === "counted" && !JSON.stringify(woEvent).includes("buyer@example.com"), r.text);
  r = await call("POST", `/api/webhooks/woocommerce/${conn(ids.WO)._id}`, { raw: wb, headers: { "x-wc-webhook-topic": "order.updated", "x-wc-webhook-signature": b64(hook.secret, wb) } });
  check("…delivered again → counted 0 (already counted)", r.json?.counted === 0 && offerDoc(ids.oWO).redemptions.length === 1);
  const woSales = await brandSales.salesRows({ brandIds: [ids.WO] });
  check("brandSales: the WooCommerce sale (bill = line items before discount 1000, saved = the coupon's 200)", woSales.length === 1 && woSales[0].bill === 1000 && woSales[0].saved === 200 && woSales[0].provider === "woocommerce", JSON.stringify(woSales));

  console.log("── WooCommerce cash on delivery, holds, refunds");
  const woHook = (id) => { const body = JSON.stringify({ id, status: "x", coupon_lines: [{ code: "X" }] }); return call("POST", `/api/webhooks/woocommerce/${conn(ids.WO)._id}`, { raw: body, headers: { "x-wc-webhook-topic": "order.updated", "x-wc-webhook-signature": b64(hook.secret, body) } }); };
  const wooOrder = (id, code, status, extra = {}) => st.orders.set(String(id), { id, status, payment_method: "cod", total: "900.00", currency: "PKR", discount_total: "100.00", line_items: [{ subtotal: "1000.00" }], coupon_lines: [{ code, discount: "100.00" }], ...extra });
  const codA = (await genCode(T.S2, ids.oWO)).json?.promoCode?.code;
  wooOrder(801, codA, "processing");
  r = await woHook(801);
  check("Woo COD at processing → not counted, the code held (COD, 7 days)", r.json?.outcome === "waiting" && promoByCode(codA).status === "active" && promoByCode(codA).storeClaim?.orderId === "801" && promoByCode(codA).storeClaim.cod === true, r.text);
  ageClaim(codA, 6);
  wooOrder(801, codA, "completed");
  r = await woHook(801);
  check("Woo COD completed on day 6 → counted once (bill 1000, saved 100)", r.json?.counted === 1 && promoByCode(codA).status === "used" && offerDoc(ids.oWO).redemptions.some((x) => x.promoCode === codA && x.billAmount === 1000 && x.savedAmount === 100), r.text);
  r = await woHook(801);
  check("…delivered again → not counted twice", r.json?.counted === 0 && offerDoc(ids.oWO).redemptions.filter((x) => x.promoCode === codA).length === 1);
  // a hold that ran out: the same order still counts later if nobody else used the code
  const codB = (await genCode(T.S3, ids.oWO)).json?.promoCode?.code;
  wooOrder(802, codB, "processing");
  await woHook(802);
  ageClaim(codB, 9);
  wooOrder(802, codB, "completed");
  r = await woHook(802);
  check("COD hold ran out (day 9), no other order used the code → the original order still counts", r.json?.counted === 1 && promoByCode(codB).status === "used", r.text);
  // only a DIFFERENT order is blocked by a hold (and allowed once it ran out); the holding order then can't count
  const codC = (await genCode(T.S3, ids.oWO)).json?.promoCode?.code;
  wooOrder(803, codC, "processing");
  await woHook(803);
  wooOrder(804, codC, "processing", { payment_method: "card" });
  r = await woHook(804);
  check("within the COD hold (day 0), another order (card, processing = paid) with the same code → not counted", r.json?.outcome === "no_code" && promoByCode(codC).status === "active", r.text);
  ageClaim(codC, 8);
  wooOrder(805, codC, "processing", { payment_method: "card" });
  r = await woHook(805);
  check("after the COD hold ran out (day 8), a different order with the same code → counted", r.json?.counted === 1 && promoByCode(codC).externalOrderId === "805", r.text);
  wooOrder(803, codC, "completed");
  r = await woHook(803);
  check("…the original COD order completing later → not counted (the code was used by 805)", r.json?.outcome === "no_code" && offerDoc(ids.oWO).redemptions.filter((x) => x.promoCode === codC).length === 1, r.text);
  // refund after counting: kept, marked reversed, out of revenue
  const before777 = (await brandSales.salesRows({ brandIds: [ids.WO] })).length;
  st.orders.set("777", { ...st.orders.get("777"), status: "refunded" });
  r = await woHook(777);
  const ev777 = events(conn(ids.WO)).find((e) => e.externalOrderId === "777");
  const after777 = await brandSales.salesRows({ brandIds: [ids.WO] });
  check("a refund after counting → the event is kept, marked reversed; brandSales drops the sale", r.json?.outcome === "reversed" && ev777.outcome === "reversed" && !!ev777.reversedAt && after777.length === before777 - 1 && !after777.some((x) => x.externalOrderId === "777"), `${r.text} ${before777} → ${after777.length}`);
  check("…the redemption is kept with reversedAt (history), the code stays used", offerDoc(ids.oWO).redemptions.some((x) => x.externalOrderId === "777" && x.reversedAt) && promoByCode(woCode).status === "used");
  r = await woHook(777);
  check("…the refund delivered again → nothing more", offerDoc(ids.oWO).redemptions.filter((x) => x.externalOrderId === "777" && x.reversedAt).length === 1 && r.json?.counted === 0);
  // cancelled before it counted → never counted
  await mongoose.model("PromoCode").updateMany({ brand: ids.WO, student: ids.S, status: "active" }, { $set: { status: "cancelled" } });
  const codD = (await genCode(T.S, ids.oWO)).json?.promoCode?.code;
  wooOrder(806, codD, "processing");
  await woHook(806);
  wooOrder(806, codD, "cancelled");
  r = await woHook(806);
  check("Woo COD cancelled before it counted → cancelled, the hold released, the code active", r.json?.outcome === "cancelled" && !promoByCode(codD).storeClaim?.orderId && promoByCode(codD).status === "active" && !offerDoc(ids.oWO).redemptions.some((x) => x.promoCode === codD), r.text);

  console.log("── Shopify");
  r = await call("POST", "/api/brand/store/shopify/start", { tok: T.SH });
  check("Shopify from the portal: the install link and a pending connection ('waiting for install')", r.json?.installUrl === "https://apps.shopify.com/tdc-test" && conn(ids.SH)?.status === "pending" && conn(ids.SH).platform === "shopify", r.text);
  const savedUrl = process.env.SHOPIFY_INSTALL_URL;
  process.env.SHOPIFY_INSTALL_URL = "";
  r = await call("POST", "/api/brand/store/shopify/start", { tok: T.CU });
  const st2 = await call("GET", "/api/brand/store", { tok: T.SH });
  check("no SHOPIFY_INSTALL_URL → 503 'pending approval', status shows no install link", r.status === 503 && /pending approval/.test(r.json?.message) && st2.json.shopifyInstallUrl === "", r.text);
  process.env.SHOPIFY_INSTALL_URL = savedUrl;
  r = await call("POST", "/api/brand/store/shopify/start", { tok: T.WO });
  check("a brand with WooCommerce connected → 409 'disconnect it first to switch'", r.status === 409 && /Disconnect it first to switch/.test(r.json?.message), r.text);
  // the ticket flow's confirm (routes/shopifyLink.js) runs this in its transaction, after setting User.shopifyStoreUrl
  let blocked = null;
  try { await sc.linkShopify({ brandId: ids.WO, shop: "woody.myshopify.com" }); } catch (e) { blocked = e; }
  check("linking a shop to a brand with WooCommerce connected → refused (409)", blocked instanceof sc.ConnectError && blocked.status === 409);
  await mongoose.model("User").updateOne({ _id: ids.SH }, { $set: { shopifyStoreUrl: "shoply.myshopify.com" } });
  await sc.linkShopify({ brandId: ids.SH, shop: "shoply.myshopify.com", by: ids.SH });
  r = await call("GET", "/api/brand/store", { tok: T.SH });
  check("after the app links the shop: the portal's poll shows Connected with the shop domain", r.json?.connection?.status === "connected" && r.json.connection.shopDomain === "shoply.myshopify.com" && userDoc(ids.SH).platform === "shopify", r.text);

  remix.calls.length = 0;
  r = await genCode(T.S, ids.oSH);
  const shCode = r.json?.promoCode?.code;
  check("a code at a Shopify brand: the tdc Shopify app creates it (shop, %, X-API-KEY); the server holds no Shopify token", r.status === 200 && remix.calls.length === 1 && remix.calls[0].body.shop === "shoply.myshopify.com" && remix.calls[0].body.discountValue === 20 && remix.calls[0].key === "app-shared-key-test" && promoByCode(shCode).externalProvider === "shopify" && /DiscountCodeNode/.test(promoByCode(shCode).externalDiscountId), r.text);
  remix.mode = "fail";
  remix.calls.length = 0;
  r = await genCode(T.S2, ids.oSH);
  const shFailed = rows("promocodes", (p) => same(p.brand, ids.SH) && p.storeSync?.status === "failed")[0];
  check("Shopify refuses twice → the same rule: 502, not issued, retryable", r.status === 502 && remix.calls.length === 2 && shFailed?.status === "cancelled", r.text);
  remix.mode = "ok";
  r = await call("POST", `/api/brand/store/codes/${shFailed._id}/retry`, { tok: T.SH });
  check("…Retry once Shopify works → created", r.status === 200 && promoByCode(shFailed.code).status === "active" && promoByCode(shFailed.code).externalProvider === "shopify", r.text);

  const shopOrder = (id, fin, extra = {}) => ({ shop: "shoply.myshopify.com", topic: "ORDERS_UPDATED", order: { id, financial_status: fin, total_price: "1600.00", total_line_items_price: "2000.00", subtotal_price: "1600.00", total_discounts: "400.00", currency: "PKR", discount_codes: [{ code: shCode, amount: "400.00", type: "percentage" }], customer: { email: "c@example.com" }, ...extra } });
  r = await appCall("/api/shopify-app/order-webhook", shopOrder(5001, "paid"), "wrong-key");
  check("order webhook without the app's X-API-KEY → 401", r.status === 401);
  r = await appCall("/api/shopify-app/order-webhook", shopOrder(5001, "pending"));
  check("orders/create, not paid → waiting, the code stays active", r.json?.outcome === "waiting" && promoByCode(shCode).status === "active", r.text);
  r = await appCall("/api/shopify-app/order-webhook", shopOrder(5001, "partially_paid"));
  check("partially_paid → still waiting (only 'paid' counts)", r.json?.outcome === "waiting" && promoByCode(shCode).status === "active", r.text);
  r = await appCall("/api/shopify-app/order-webhook", shopOrder(5001, "paid"));
  const shOffer = offerDoc(ids.oSH);
  check("orders/updated, paid → counted once: bill = subtotal before discount 2000, saved = the order's discount 400", r.json?.outcome === "counted" && r.json.processed === 1 && shOffer.redemptions.length === 1 && shOffer.redemptions[0].billAmount === 2000 && shOffer.redemptions[0].savedAmount === 400, r.text);
  r = await appCall("/api/shopify-app/order-webhook", shopOrder(5001, "paid"));
  const shCode2 = promoByCode(shFailed.code).code;
  r = await appCall("/api/shopify-app/order-webhook", { shop: "shoply.myshopify.com", order: { id: 5002, financial_status: "paid", total_price: "1700.00", total_line_items_price: "2000.00", total_discounts: "300.00", currency: "PKR", discount_codes: [{ code: shCode2, amount: "300.00" }] } });
  const shR2 = offerDoc(ids.oSH).redemptions.find((x) => x.promoCode === shCode2);
  check("Shopify: the store's actual discount (300) is the saving, not the code's 20% (400)", r.json?.outcome === "counted" && shR2?.billAmount === 2000 && shR2.savedAmount === 300, JSON.stringify(shR2));
  r = await appCall("/api/shopify-app/order-webhook", shopOrder(5001, "paid"));
  check("Shopify retries the same order → duplicate, still one redemption", r.json?.duplicate === true && offerDoc(ids.oSH).redemptions.length === 2, r.text);
  check("the Shopify event keeps no customer e-mail", !JSON.stringify(events(conn(ids.SH))).includes("c@example.com"));

  r = await appCall("/api/shopify-app/order-webhook", { shop: "legacy.myshopify.com", order: { id: 6001, financial_status: "paid", total_price: "100", discount_codes: [{ code: "NOTATDC", amount: "1" }] } });
  check("a brand linked before Store Connect (only User.shopifyStoreUrl): its first order creates its connection", r.status === 200 && conn(ids.LG)?.platform === "shopify" && conn(ids.LG).connectMethod === "migrated" && r.json.outcome === "no_code", r.text);
  r = await appCall("/api/shopify-app/order-webhook", { shop: "unknown.myshopify.com", order: { id: 1, financial_status: "paid", discount_codes: [{ code: "A", amount: "1" }] } });
  check("a shop with no brand → 200 ignored (Shopify must not retry)", r.status === 200 && r.json.reason === "no_brand");

  r = await appCall("/api/shopify-app/uninstalled", { shop: "shoply.myshopify.com" });
  check("app/uninstalled (forwarded by the app) → disconnected, the brand's Shopify link removed", r.json?.success === true && conn(ids.SH).status === "disconnected" && conn(ids.SH).disconnectedBy === "shopify-uninstall" && userDoc(ids.SH).shopifyStoreUrl === "" && userDoc(ids.SH).platform === "none", r.text);
  remix.calls.length = 0;
  await mongoose.model("PromoCode").updateMany({ brand: ids.SH, student: ids.S2 }, { $set: { status: "cancelled" } });
  r = await genCode(T.S2, ids.oSH);
  check("after uninstall: no more codes are created on that shop (a plain tdc code)", r.status === 200 && remix.calls.length === 0 && r.json.promoCode.externalProvider === "none", r.text);
  r = await appCall("/api/shopify-app/compliance", { shop: "shoply.myshopify.com", topic: "shop/redact", payload: { shop_domain: "shoply.myshopify.com" } });
  check("compliance shop/redact → 200, the shop's order copies dropped", r.status === 200 && events(conn(ids.SH)).every((e) => e.raw === null), r.text);
  r = await appCall("/api/shopify-app/compliance", { shop: "shoply.myshopify.com", topic: "customers/data_request", payload: {} });
  check("compliance customers/data_request → 200 (no customer data kept)", r.status === 200 && r.json.customerData === "none");

  console.log("── Shopify cash on delivery");
  remix.mode = "ok";
  const lgCode = (await genCode(T.S, ids.oLG)).json?.promoCode?.code;
  const lgOrder = (id, code, extra = {}) => ({ shop: "legacy.myshopify.com", topic: "ORDERS_UPDATED", order: { id, financial_status: "pending", fulfillment_status: null, payment_gateway_names: ["Cash on Delivery (COD)"], total_price: "1500.00", total_line_items_price: "1800.00", total_discounts: "300.00", currency: "PKR", discount_codes: [{ code, amount: "300.00" }], ...extra } });
  r = await appCall("/api/shopify-app/order-webhook", lgOrder(7001, lgCode));
  check("Shopify COD, pending and unfulfilled → waiting, the code held 7 days", r.json?.outcome === "waiting" && promoByCode(lgCode).storeClaim?.cod === true, r.text);
  r = await appCall("/api/shopify-app/order-webhook", lgOrder(7001, lgCode, { fulfillment_status: "fulfilled" }));
  check("…fulfilled (still pending payment) → counted once: bill 1800, saved 300", r.json?.outcome === "counted" && offerDoc(ids.oLG).redemptions.filter((x) => x.promoCode === lgCode).length === 1 && offerDoc(ids.oLG).redemptions.find((x) => x.promoCode === lgCode).savedAmount === 300 && offerDoc(ids.oLG).redemptions.find((x) => x.promoCode === lgCode).billAmount === 1800, r.text);
  r = await appCall("/api/shopify-app/order-webhook", lgOrder(7001, lgCode, { fulfillment_status: "fulfilled", financial_status: "paid" }));
  check("…then marked paid → still counted once", r.json?.duplicate === true && offerDoc(ids.oLG).redemptions.filter((x) => x.promoCode === lgCode).length === 1, r.text);
  r = await appCall("/api/shopify-app/order-webhook", lgOrder(7001, lgCode, { fulfillment_status: "fulfilled", financial_status: "refunded" }));
  const lgSales = await brandSales.salesRows({ brandIds: [ids.LG] });
  check("Shopify refund after counting → reversed, out of brandSales", r.json?.outcome === "reversed" && !lgSales.some((x) => x.externalOrderId === "7001"), r.text);
  const lgCode2 = (await genCode(T.S2, ids.oLG)).json?.promoCode?.code;
  r = await appCall("/api/shopify-app/order-webhook", lgOrder(7002, lgCode2));
  const cancelledAt = "2026-12-01T10:00:00Z";
  r = await appCall("/api/shopify-app/order-webhook", lgOrder(7002, lgCode2, { cancelled_at: cancelledAt }));
  const r2 = await appCall("/api/shopify-app/order-webhook", lgOrder(7002, lgCode2, { cancelled_at: cancelledAt, fulfillment_status: "fulfilled" }));
  check("Shopify COD pending then cancelled → never counted (also if marked fulfilled afterwards)", r.json?.outcome === "cancelled" && r2.json?.outcome === "cancelled" && promoByCode(lgCode2).status === "active" && !offerDoc(ids.oLG).redemptions.some((x) => x.promoCode === lgCode2), `${r.text} ${r2.text}`);
  r = await appCall("/api/shopify-app/order-webhook", lgOrder(7003, lgCode2, { payment_gateway_names: ["manual"], fulfillment_status: "fulfilled" }));
  check("Shopify 'manual' gateway counts as COD: fulfilled → counted", r.json?.outcome === "counted", r.text);
  r = await appCall("/api/shopify-app/order-webhook", { shop: "legacy.myshopify.com", order: { id: 7004, financial_status: "partially_paid", payment_gateway_names: ["shopify_payments"], fulfillment_status: "fulfilled", total_price: "10", discount_codes: [{ code: "ZZZ", amount: "1" }] } });
  check("a card order fulfilled but only partially paid → not counted", r.json?.outcome === "waiting", r.text);

  console.log("── brands linked to Shopify before Store Connect (no connection record, no migration run)");
  const L2 = token("L2", "brand"), L3 = token("L3", "brand");
  check("(setup) no connection record for them", !conn(ids.L2) && !conn(ids.L3));
  r = await call("GET", "/api/brand/store", { tok: L2 });
  check("status: shown as a connected Shopify store (legacy), shop domain from User.shopifyStoreUrl; nothing written", r.json?.connection?.platform === "shopify" && r.json.connection.status === "connected" && r.json.connection.legacy === true && r.json.connection.shopDomain === "old-two.myshopify.com" && !conn(ids.L2), r.text);
  const legacyStatus = (await reqS("./services/storeStatus").onlineStoresFor([ids.L2])).get(String(ids.L2));
  check("store status (admin and brand lists): Shopify, connected", legacyStatus.platform === "shopify" && legacyStatus.status === "connected" && legacyStatus.storeUrl === "https://old-two.myshopify.com", JSON.stringify(legacyStatus));
  r = await call("POST", "/api/brand/store/woocommerce/start", { tok: L2, body: { storeUrl: "https://woo.example" } });
  const rc = await call("POST", "/api/brand/store/custom/start", { tok: L2, body: {} });
  const rs = await call("POST", "/api/brand/store/shopify/start", { tok: L2 });
  check("another platform can't be started on top of it (409 'disconnect it first'), nor Shopify again", r.status === 409 && /Disconnect it first/.test(r.json?.message) && rc.status === 409 && rs.status === 409 && !conn(ids.L2), `${r.status} ${rc.status} ${rs.status}`);
  remix.mode = "ok";
  remix.calls.length = 0;
  r = await genCode(T.S, ids.oL2);
  const l2Code = r.json?.promoCode?.code;
  check("a student's code: created on the shop through the tdc Shopify app", r.status === 200 && remix.calls.length === 1 && remix.calls[0].body.shop === "old-two.myshopify.com" && promoByCode(l2Code).externalProvider === "shopify" && r.json.promoCode.onlineStore.connected === true, r.text);
  r = await appCall("/api/shopify-app/order-webhook", { shop: "old-two.myshopify.com", order: { id: 9101, financial_status: "paid", total_price: "800.00", total_line_items_price: "1000.00", total_discounts: "200.00", currency: "PKR", discount_codes: [{ code: l2Code, amount: "200.00" }] } });
  const l2Sales = await brandSales.salesRows({ brandIds: [ids.L2] });
  check("its paid order counts (bill 1000, saved 200) and is in brandSales", r.json?.outcome === "counted" && l2Sales.length === 1 && l2Sales[0].bill === 1000 && l2Sales[0].saved === 200, r.text);
  r = await call("GET", "/api/brand/store", { tok: L2 });
  check("…its first order made its connection record (connected Shopify, migrated)", conn(ids.L2)?.platform === "shopify" && conn(ids.L2).connectMethod === "migrated" && r.json.connection.legacy === false, r.text);
  r = await call("DELETE", "/api/brand/store", { tok: L3 });
  const l3After = await call("GET", "/api/brand/store", { tok: L3 });
  check("disconnect (no connection record): the old link is removed", r.status === 200 && userDoc(ids.L3).shopifyStoreUrl === "" && userDoc(ids.L3).platform === "none" && l3After.json.connection === null && !conn(ids.L3), r.text);

  console.log("── WooCommerce plugin");
  r = await call("POST", "/api/brand/store/woocommerce/plugin", { tok: T.CU, body: { storeUrl: "https://x.example" } });
  const cuStatus = await call("GET", "/api/brand/store", { tok: T.CU });
  check("plugin path without storeConnectWooPlugin → 404, status says wooPlugin false", r.status === 404 && cuStatus.json.wooPlugin === false, r.text);
  r = await call("GET", "/api/brand/store", { tok: T.PL });
  check("…with it: status says wooPlugin true", r.json?.wooPlugin === true);
  r = await call("POST", "/api/brand/store/woocommerce/plugin", { tok: T.PL, body: { storeUrl: "http://plain-permalinks.example" } });
  const ck = r.json?.connectKey || "";
  const [v, plKey, plSecret, apiB64] = ck.split(".");
  check("plugin: a one-time Connect Key with the key, secret and API address", v === "tdc1" && /^tdc_pk_/.test(plKey) && /^tdc_sk_/.test(plSecret) && Buffer.from(apiB64, "base64url").toString() === "https://api.test/api/v1/store" && conn(ids.PL).connectMethod === "plugin" && conn(ids.PL).platform === "woocommerce", r.text);
  r = await signed("POST", "/api/v1/store/orders", { key: plKey, secret: plSecret, body: { orderId: "wp-test-1", codes: ["TDCTEST"], total: 1000, status: "paid", test: true } });
  check("the plugin's test order → accepted, Connected", r.json?.outcome === "test" && conn(ids.PL).status === "connected", r.text);
  const before2 = st.couponPosts;
  r = await genCode(T.S, ids.oPL);
  const plCode = r.json?.promoCode?.code;
  check("a code at a plugin brand: no REST call (the plugin checks it with tdc), created", r.status === 200 && st.couponPosts === before2 && promoByCode(plCode).storeSync?.status === "created" && promoByCode(plCode).externalProvider === "woocommerce", r.text);
  // the plugin reports the order at checkout (pending): the code is held for it at once
  r = await signed("POST", "/api/v1/store/orders", { key: plKey, secret: plSecret, body: { orderId: "321", codes: [{ code: plCode, discount: 100 }], total: 400, subtotal: 500, status: "pending" } });
  check("checkout (pending) → the order holds the code (claimed), the code stays active", r.json?.outcome === "waiting" && JSON.stringify(r.json.claimed) === JSON.stringify([plCode]) && promoByCode(plCode).status === "active" && promoByCode(plCode).storeClaim?.orderId === "321", r.text);
  r = await signed("GET", `/api/v1/store/codes/validate?code=${plCode}`, { key: plKey, secret: plSecret });
  check("…the checkout check now says in_use for any other order", r.json?.valid === false && r.json.reason === "in_use", r.text);
  r = await signed("GET", `/api/v1/store/codes/validate?code=${plCode}&orderId=321`, { key: plKey, secret: plSecret });
  check("…but still valid for its own order", r.json?.valid === true, r.text);
  r = await signed("POST", "/api/v1/store/orders", { key: plKey, secret: plSecret, body: { orderId: "322", codes: [{ code: plCode, discount: 100 }], total: 400, status: "paid" } });
  check("a second order with the same code, paid → not counted (no_code), the code still held by 321", r.json?.outcome === "no_code" && promoByCode(plCode).status === "active" && offerDoc(ids.oPL).redemptions.length === 0, r.text);
  r = await signed("POST", "/api/v1/store/orders", { key: plKey, secret: plSecret, body: { orderId: "321", codes: [{ code: plCode, discount: 100 }], total: 400, subtotal: 500, status: "paid" } });
  const plR = offerDoc(ids.oPL).redemptions[0];
  check("the first order, now paid → counted: bill = subtotal 500, saved = its discount 100, hold cleared", r.json?.outcome === "counted" && promoByCode(plCode).status === "used" && !promoByCode(plCode).storeClaim?.orderId && plR?.billAmount === 500 && plR.savedAmount === 100, r.text);
  // a cancelled order lets the code go
  const plCode2 = (await genCode(T.S2, ids.oPL)).json?.promoCode?.code;
  await signed("POST", "/api/v1/store/orders", { key: plKey, secret: plSecret, body: { orderId: "400", codes: [plCode2], total: 900, status: "pending" } });
  r = await signed("POST", "/api/v1/store/orders", { key: plKey, secret: plSecret, body: { orderId: "400", codes: [plCode2], total: 900, status: "cancelled" } });
  const v2 = await signed("GET", `/api/v1/store/codes/validate?code=${plCode2}`, { key: plKey, secret: plSecret });
  check("cancelled → the hold is released, the code is valid again", r.json?.outcome === "cancelled" && !promoByCode(plCode2).storeClaim?.orderId && v2.json?.valid === true, v2.text);
  // no discount data on the order: the code's % (fallback)
  r = await signed("POST", "/api/v1/store/orders", { key: plKey, secret: plSecret, body: { orderId: "401", codes: [plCode2], total: 1000, status: "paid" } });
  const plR2 = offerDoc(ids.oPL).redemptions.find((x) => x.promoCode === plCode2);
  check("no discount data on the order → saved = the code's 20% of the bill (fallback)", r.json?.outcome === "counted" && plR2?.billAmount === 1000 && plR2.savedAmount === 200, JSON.stringify(plR2));
  r = await call("GET", "/api/brand/store/woocommerce/plugin.zip", { tok: T.PL });
  const zipOk = r.status === 200 && r.headers["content-type"] === "application/zip" && r.buf.slice(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])) && r.buf.includes(Buffer.from("tdc-for-woocommerce/tdc-for-woocommerce.php")) && r.buf.includes(Buffer.from("tdc-for-woocommerce/readme.txt"));
  let unzipped = "";
  try { const JSZip = reqS("jszip"); const z = await JSZip.loadAsync(r.buf); unzipped = await z.file("tdc-for-woocommerce/tdc-for-woocommerce.php").async("string"); } catch (e) { unzipped = `unzip failed: ${e.message}`; }
  check("plugin.zip: a valid zip (opens with a zip reader) with the plugin and its readme, no secret inside", zipOk && /Plugin Name: tdc for WooCommerce/.test(unzipped) && !r.buf.includes(Buffer.from(plSecret)), unzipped.slice(0, 80));
  r = await call("GET", "/api/brand/store/woocommerce/plugin.zip", { tok: T.X });
  check("plugin.zip without the flag → 404", r.status === 404);
  r = await call("GET", "/api/brand/store/woocommerce/plugin.zip", { tok: T.CU });
  check("plugin.zip with Store Connect but without the plugin flag → 404", r.status === 404);

  console.log("── admin");
  await mongoose.model("BrandStoreConnection").updateOne({ brand: ids.CU }, { $set: { lastEventAt: new Date(Date.now() - 8 * 86400000) } });
  r = await call("GET", "/api/admin/store-connections", { tok: T.A });
  const list = r.json?.connections || [];
  check("admin list: every active connection with brand, platform, status; no secrets", list.length >= 4 && list.every((c) => c.brand?.name && c.platform && c.status) && !/apiSecretEnc|keyEnc|v1:|tdc_sk_/.test(r.text), r.text);
  check("health: no order event for 7 days → warning", list.find((c) => c.brand.id === String(ids.CU))?.health === "warning");
  r = await call("GET", "/api/admin/store-connections?platform=woocommerce", { tok: T.A });
  check("filter by platform", (r.json?.connections || []).length >= 2 && r.json.connections.every((c) => c.platform === "woocommerce"));
  r = await call("GET", "/api/admin/store-connections?health=warning", { tok: T.A });
  check("filter by health", r.json.connections.length === 1 && r.json.connections[0].brand.id === String(ids.CU));
  r = await call("GET", `/api/admin/store-connections/${conn(ids.CU)._id}/events`, { tok: T.A });
  check("admin events: orders and refusals", r.json?.events?.length >= 3 && r.json.rejections.length >= 3);
  r = await call("GET", "/api/admin/store-connections", { tok: T.WO });
  check("a brand → 403", r.status === 403);
  r = await call("POST", `/api/admin/store-connections/${conn(ids.WO)._id}/disconnect`, { tok: T.A });
  check("force disconnect (WooCommerce): disconnected, webhook removed from the store, keys forgotten, logged", r.status === 200 && conn(ids.WO).status === "disconnected" && conn(ids.WO).disconnectedBy === "admin" && !conn(ids.WO).keyEnc && st.webhooks.size === 0, r.text);

  console.log("── brand disconnect (custom)");
  r = await call("DELETE", "/api/brand/store", { tok: T.CU });
  const afterDc = await signed("POST", "/api/v1/store/orders", { key: cuK, secret: cuS2, body: orderBody("o9") });
  check("disconnect: the key and secret stop working at once", r.status === 200 && /stopped working/.test(r.json?.message) && afterDc.status === 401 && !conn(ids.CU).apiKey && !conn(ids.CU).apiSecretEnc, `${r.text} ${afterDc.status}`);
  r = await call("POST", "/api/brand/store/shopify/start", { tok: T.CU });
  check("after disconnecting, the brand can switch platform", r.status === 200 && conn(ids.CU).platform === "shopify" && conn(ids.CU).status === "pending", r.text);

  console.log("── rate limit");
  r = await call("POST", "/api/brand/store/custom/start", { tok: T.X, body: {} }); // (no flag: 404, not counted)
  process.env.STORE_API_RATE_LIMIT = "2";
  const codes = [];
  for (let i = 0; i < 4; i++) codes.push((await signed("POST", "/api/v1/store/orders", { key: plKey, secret: plSecret, body: { orderId: `rl${i}`, total: 1, status: "pending" } })).status);
  check("the store API is rate limited per key", codes.includes(429), codes.join(","));
  delete process.env.STORE_API_RATE_LIMIT;

  console.log("── leaks");
  const leaky = responses.filter((x) => !ONE_TIME.test(x.url) && /tdc_sk_[a-f0-9]{64}|"v1:|apiSecretEnc|keyEnc|secretEnc|webhookSecretEnc|stateHash|ck_[a-f0-9]{40}|cs_[a-f0-9]{40}/.test(x.text));
  check(`leak scan: ${responses.length} responses; secrets only in the one-time replies`, leaky.length === 0, leaky.map((x) => x.url).join());
  check("no key or secret in any log line", !/tdc_sk_[a-f0-9]{64}|c[ks]_[a-f0-9]{40}/.test(logLines.join("\n")));
  check("no plain secret stored anywhere (only sealed)", ![...fake.STORE].some(([, docs]) => /tdc_sk_[a-f0-9]{64}/.test(JSON.stringify(docs))));

  server.close();
  process.stdout.write(out.join("\n") + "\n");
  const failedN = results.filter((x) => !x).length;
  process.stdout.write(`\n${results.length - failedN}/${results.length} passed\n`);
  process.exit(failedN ? 1 : 0);
})().catch((e) => { process.stdout.write("FATAL " + (e.stack || e) + "\n" + out.join("\n") + "\n"); process.exit(2); });
