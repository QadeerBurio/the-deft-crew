// routes/brandStore.routes.js: a brand connects its own online store (one store per brand, one platform at a time).
// WooCommerce (since before Store Connect; STORE_CONNECT_ENABLED + STORE_CREDENTIALS_KEY):
//   GET    /api/brand/store                     status (always answers; enabled: false while switched off)
//   POST   /api/brand/store/woocommerce/start   { storeUrl } -> { authorizeUrl } (WooCommerce's app authorisation)
//   POST   /api/brand/store/woocommerce/callback  WooCommerce posts the new keys here (no login; one-time state)
//   POST   /api/brand/store/woocommerce/manual  { storeUrl, consumerKey, consumerSecret } (fallback)
//   POST   /api/brand/store/test                check WooCommerce keys and the order webhook again
//   DELETE /api/brand/store                     disconnect (any platform)
// Store Connect (feat/store-connect; the switch above AND flag storeConnectV1 for this brand, 404 otherwise):
//   POST   /api/brand/store/shopify/start       -> { installUrl } and a pending Shopify connection ("waiting for install")
//   POST   /api/brand/store/custom/start        { siteUrl? } -> { apiKey, secret } (the secret is shown once)
//   POST   /api/brand/store/custom/rotate       -> { secret } (custom website or the WooCommerce plugin; shown once)
//   POST   /api/brand/store/woocommerce/plugin  { storeUrl } -> { connectKey } (shown once) for the WordPress plugin
//   GET    /api/brand/store/woocommerce/plugin.zip   the plugin
//   POST   /api/brand/store/test-event          a test order through the pipeline (marked test, never counted)
//   GET    /api/brand/store/events              the last 20 order events and refused requests
//   GET    /api/brand/store/codes               the code sync table; POST /codes/:id/retry
// No response ever holds a stored key or secret (only a new secret, once, to the brand that made it).
const express = require("express");
const crypto = require("crypto");
const { rateLimit } = require("express-rate-limit");
const auth = require("../middleware/auth.middleware");
const BrandStoreConnection = require("../models/BrandStoreConnection");
const StoreOrderEvent = require("../models/StoreOrderEvent");
const PromoCode = require("../models/PromoCode");
const Offer = require("../models/Offer");
const box = require("../utils/secretBox");
const { normalizeStoreUrl } = require("../utils/safeHttp");
const woo = require("../services/wooStore");
const sc = require("../services/storeConnect");
const storeCodes = require("../services/storeCodes");
const { record } = require("../services/storeOrders");

const router = express.Router();
const STATE_TTL_MS = 15 * 60 * 1000;
const sha256 = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const clientIp = (req) => String(req.headers["x-forwarded-for"] || "").split(",").pop().trim() || req.ip || "unknown";
const isId = (v) => /^[a-f0-9]{24}$/i.test(String(v || ""));

const brandLimit = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: () => Number(process.env.STORE_CONNECT_RATE_LIMIT) || 20,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: (req) => `brand:${req.userId || clientIp(req)}`,
  message: { success: false, message: "Too many attempts. Try again in a few minutes." },
});
const callbackLimit = rateLimit({
  windowMs: 60 * 1000,
  limit: () => Number(process.env.STORE_CALLBACK_RATE_LIMIT) || 30,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: clientIp,
  message: { success: false, message: "Too many requests" },
});

function brandOnly(req, res, next) {
  if (req.isGuest || req.user?.role !== "brand") return res.status(403).json({ success: false, message: "Only brand accounts can connect a store" });
  next();
}
function switchedOn(req, res, next) {
  if (!woo.enabled()) return res.status(503).json({ success: false, message: "Online store connections aren't switched on yet" });
  if (!box.hasKey()) return res.status(503).json({ success: false, message: "Online store connections aren't set up on the server yet" });
  next();
}
// Store Connect routes: the kill switch and the flag; otherwise they don't exist
function pageOn(req, res, next) {
  if (!sc.pageOn(req.user)) return res.status(404).json({ success: false, message: "Not found" });
  next();
}
// the WordPress plugin path: its own flag (storeConnectWooPlugin) on top of Store Connect
function pluginOn(req, res, next) {
  if (!sc.pluginOn(req.user)) return res.status(404).json({ success: false, message: "Not found" });
  next();
}
const PLUGIN_HINT = " If your store can't be reached this way, use the tdc for WooCommerce plugin instead.";
const fail = (req, res, err) => {
  if (err instanceof woo.StoreError) {
    const hint = sc.pluginOn(req.user) && [woo.MSG.unreachable, woo.MSG.notWoo].includes(err.message);
    return res.status(err.status).json({ success: false, message: err.message + (hint ? PLUGIN_HINT : ""), ...(hint ? { fallback: "plugin" } : {}) });
  }
  if (err instanceof sc.ConnectError || err instanceof storeCodes.CodeError) return res.status(err.status).json({ success: false, message: err.message });
  console.error("[brand store] error:", err.message);
  return res.status(500).json({ success: false, message: "Something went wrong. Try again." });
};

async function statusPayload(req, conn) {
  const brandId = req.userId;
  const onlineOffers = await Offer.countDocuments({ brand: brandId, isOnline: true });
  const out = { success: true, enabled: woo.enabled() && box.hasKey(), connection: conn ? sc.view(conn) : null, onlineOffers };
  if (sc.pageOn(req.user)) {
    out.storeConnect = true;
    out.wooPlugin = sc.pluginOn(req.user); // the WordPress plugin path is offered
    out.shopifyInstallUrl = sc.installUrl(); // empty: the Shopify app is pending approval
    out.failedCodes = await PromoCode.countDocuments({ brand: brandId, "storeSync.status": "failed", status: "cancelled" });
  }
  return out;
}
// the brand's store: its connection, or the read-only stand-in for a brand linked to Shopify before Store Connect
const activeConn = (brandId) => sc.effectiveConn(brandId);
// a brand linked to Shopify only through User.shopifyStoreUrl counts as a connected Shopify store everywhere here
async function existingFor(brandId) {
  const doc = await BrandStoreConnection.findOne({ brand: brandId });
  if (doc && doc.status !== "disconnected") return doc;
  return (await sc.effectiveConn(brandId)) || doc;
}
function blockedBy(existing, platform) {
  return sc.blocks(existing, platform) ? sc.switchMessage(existing) : null;
}

router.get("/", auth, brandOnly, async (req, res) => {
  try {
    res.json(await statusPayload(req, await activeConn(req.userId)));
  } catch (err) {
    fail(req, res, err);
  }
});

// step 1: check the address, then send the brand to WooCommerce to approve the keys
router.post("/woocommerce/start", auth, brandOnly, switchedOn, brandLimit, async (req, res) => {
  try {
    const n = normalizeStoreUrl(req.body?.storeUrl);
    if (n.error) return res.status(400).json({ success: false, message: n.error });
    const existing = await existingFor(req.userId);
    if (existing && (existing.status === "connected" || existing.status === "error")) {
      return res.status(409).json({ success: false, message: existing.platform === "woocommerce" ? "A store is already connected. Disconnect it first." : sc.switchMessage(existing) });
    }
    await woo.detectWoo(n.url);

    const state = crypto.randomBytes(24).toString("hex");
    const conn = await BrandStoreConnection.findOneAndUpdate(
      { brand: req.userId },
      {
        $set: { ...sc.CLEAR_PLATFORM, platform: "woocommerce", storeUrl: n.url, status: "pending", connectMethod: "wc-auth", stateHash: sha256(state), stateExpiresAt: new Date(Date.now() + STATE_TTL_MS), connectedBy: req.userId },
        $unset: { apiKey: "" },
        $setOnInsert: { brand: req.userId },
      },
      { upsert: true, returnDocument: 'after' }
    );
    const params = new URLSearchParams({
      app_name: "tdc",
      scope: "read_write",
      user_id: `${conn._id}.${state}`,
      return_url: `${woo.portalBase()}/settings?store=woocommerce`,
      callback_url: `${woo.publicBase()}/api/brand/store/woocommerce/callback`,
    });
    res.json({ success: true, authorizeUrl: `${n.url}/wc-auth/v1/authorize?${params}` });
  } catch (err) {
    fail(req, res, err);
  }
});

// step 2: WooCommerce posts { key_id, user_id, consumer_key, consumer_secret, key_permissions }.
// Answer fast (WooCommerce waits for it before sending the brand back); test + webhook run after.
const NOT_ACCEPTED = { success: false, message: "Not accepted" };
router.post("/woocommerce/callback", callbackLimit, switchedOn, async (req, res) => {
  try {
    const b = req.body && typeof req.body === "object" ? req.body : {};
    const [connId, state] = String(b.user_id || "").split(".");
    if (!/^[a-f0-9]{24}$/.test(connId || "") || !/^[a-f0-9]{48}$/.test(state || "")) return res.status(400).json(NOT_ACCEPTED);
    if (!woo.KEY_RE.test(String(b.consumer_key || "")) || !woo.SECRET_RE.test(String(b.consumer_secret || "")) || b.key_permissions !== "read_write") {
      return res.status(400).json(NOT_ACCEPTED);
    }
    // one-time: the state is cleared in the same update that stores the keys
    const conn = await BrandStoreConnection.findOneAndUpdate(
      { _id: connId, platform: "woocommerce", status: "pending", stateHash: sha256(state), stateExpiresAt: { $gt: new Date() } },
      {
        $set: {
          keyEnc: box.seal(b.consumer_key),
          secretEnc: box.seal(b.consumer_secret),
          wcKeyId: Number.isFinite(Number(b.key_id)) ? Number(b.key_id) : null,
          keyPermissions: "read_write",
          stateHash: "",
          stateExpiresAt: null,
        },
      },
      { returnDocument: 'after' }
    );
    if (!conn) return res.status(400).json(NOT_ACCEPTED);
    res.json({ success: true });
    setImmediate(() => woo.finalize(conn._id).catch((e) => console.error("[brand store] finalize failed:", e.message)));
  } catch (err) {
    console.error("[brand store] callback error:", err.message);
    res.status(400).json(NOT_ACCEPTED);
  }
});

// fallback: keys made by hand in WooCommerce > Settings > Advanced > REST API (Read/Write)
router.post("/woocommerce/manual", auth, brandOnly, switchedOn, brandLimit, async (req, res) => {
  try {
    const n = normalizeStoreUrl(req.body?.storeUrl);
    if (n.error) return res.status(400).json({ success: false, message: n.error });
    const key = String(req.body?.consumerKey || "").trim();
    const secret = String(req.body?.consumerSecret || "").trim();
    if (!woo.KEY_RE.test(key) || !woo.SECRET_RE.test(secret)) {
      return res.status(400).json({ success: false, message: "The key starts with ck_ and the secret with cs_, each followed by 40 characters" });
    }
    const existing = await existingFor(req.userId);
    if (existing && (existing.status === "connected" || existing.status === "error")) {
      return res.status(409).json({ success: false, message: existing.platform === "woocommerce" ? "A store is already connected. Disconnect it first." : sc.switchMessage(existing) });
    }
    await woo.detectWoo(n.url);
    await woo.testKeys(n.url, { key, secret }); // nothing is stored if the keys don't work
    const conn = await BrandStoreConnection.findOneAndUpdate(
      { brand: req.userId },
      {
        $set: { ...sc.CLEAR_PLATFORM, platform: "woocommerce", storeUrl: n.url, status: "pending", connectMethod: "manual", keyEnc: box.seal(key), secretEnc: box.seal(secret), connectedBy: req.userId },
        $unset: { apiKey: "" },
        $setOnInsert: { brand: req.userId },
      },
      { upsert: true, returnDocument: 'after' }
    );
    const done = await woo.finalize(conn._id);
    res.status(done.status === "connected" ? 200 : 502).json({ ...(await statusPayload(req, done)), success: done.status === "connected", message: done.status === "connected" ? "Store connected" : done.lastError });
  } catch (err) {
    fail(req, res, err);
  }
});

router.post("/test", auth, brandOnly, switchedOn, brandLimit, async (req, res) => {
  try {
    const conn = await BrandStoreConnection.findOne({ brand: req.userId, status: { $in: ["connected", "error"] } });
    if (!conn) return res.status(404).json({ success: false, message: "No store is connected" });
    if (conn.platform !== "woocommerce" || conn.connectMethod === "plugin") return res.status(400).json({ success: false, message: "Use \"send test event\" for this store" });
    const done = await woo.recheck(conn);
    res.json({ ...(await statusPayload(req, done)), success: done.status === "connected", message: done.status === "connected" ? "Connection works" : done.lastError });
  } catch (err) {
    fail(req, res, err);
  }
});

// ---------- Store Connect: Shopify (the portal starts it; the brand then installs the app and links in Shopify) ----------
router.post("/shopify/start", auth, brandOnly, pageOn, brandLimit, async (req, res) => {
  try {
    const url = sc.installUrl();
    if (!url) return res.status(503).json({ success: false, message: "The tdc Shopify app is pending approval. Try again later." });
    const existing = await existingFor(req.userId);
    if (existing?.platform === "shopify" && ["connected", "error"].includes(existing.status)) return res.status(409).json({ success: false, message: "Your Shopify store is already connected" });
    const blocked = blockedBy(existing, "shopify");
    if (blocked) return res.status(409).json({ success: false, message: blocked });
    const conn = await BrandStoreConnection.findOneAndUpdate(
      { brand: req.userId },
      { $set: { ...sc.CLEAR_PLATFORM, platform: "shopify", storeUrl: "", status: "pending", connectMethod: "shopify-app", connectedBy: req.userId }, $unset: { apiKey: "" }, $setOnInsert: { brand: req.userId } },
      { upsert: true, returnDocument: 'after' }
    );
    res.json({ ...(await statusPayload(req, conn)), installUrl: url });
  } catch (err) {
    fail(req, res, err);
  }
});

// ---------- Store Connect: custom website (signed order API) ----------
function siteUrlOf(raw) {
  if (raw == null || raw === "") return { url: "" };
  try {
    const u = new URL(String(raw).trim());
    if (u.protocol !== "https:" && u.protocol !== "http:") return { error: "Enter the full address, starting with https://" };
    if (u.username || u.password) return { error: "Remove the user name and password from the address" };
    return { url: `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, "")}` };
  } catch {
    return { error: "Enter the full address, starting with https://" };
  }
}

async function startSigned(req, res, { platform, method }) {
  const site = siteUrlOf(req.body?.siteUrl ?? req.body?.storeUrl);
  if (site.error) { res.status(400).json({ success: false, message: site.error }); return null; } // (answered: the caller stops)
  if (platform === "woocommerce" && !site.url) { res.status(400).json({ success: false, message: "Enter your store's address" }); return null; }
  const existing = await existingFor(req.userId);
  if (existing && existing.status !== "disconnected" && existing.status !== "pending") {
    res.status(409).json({ success: false, message: existing.platform === platform && existing.apiKey ? "Already set up. Use \"new secret\" to replace the secret." : sc.switchMessage(existing) });
    return null;
  }
  const creds = sc.newApiCredentials();
  const conn = await BrandStoreConnection.findOneAndUpdate(
    { brand: req.userId },
    {
      $set: { ...sc.CLEAR_PLATFORM, platform, storeUrl: site.url, status: "pending", connectMethod: method, apiKey: creds.apiKey, apiSecretEnc: box.seal(creds.secret), apiSecretSetAt: new Date(), connectedBy: req.userId },
      $setOnInsert: { brand: req.userId },
    },
    { upsert: true, returnDocument: 'after' }
  );
  return { conn, creds };
}

router.post("/custom/start", auth, brandOnly, pageOn, brandLimit, async (req, res) => {
  try {
    const out = await startSigned(req, res, { platform: "custom", method: "api-key" });
    if (!out) return;
    res.set("Cache-Control", "no-store");
    res.json({ ...(await statusPayload(req, out.conn)), apiKey: out.creds.apiKey, secret: out.creds.secret, message: "Copy the secret now. It won't be shown again." });
  } catch (err) {
    fail(req, res, err);
  }
});

router.post("/woocommerce/plugin", auth, brandOnly, pluginOn, brandLimit, async (req, res) => {
  try {
    const out = await startSigned(req, res, { platform: "woocommerce", method: "plugin" });
    if (!out) return;
    res.set("Cache-Control", "no-store");
    res.json({ ...(await statusPayload(req, out.conn)), connectKey: sc.connectKeyFor(out.creds), message: "Copy the Connect Key now. It won't be shown again." });
  } catch (err) {
    fail(req, res, err);
  }
});

router.post("/custom/rotate", auth, brandOnly, pageOn, brandLimit, async (req, res) => {
  try {
    const conn = await BrandStoreConnection.findOne({ brand: req.userId, status: { $in: sc.ACTIVE }, apiKey: { $type: "string" } });
    if (!conn) return res.status(404).json({ success: false, message: "No custom website or plugin connection" });
    const creds = sc.newApiCredentials();
    conn.apiSecretEnc = box.seal(creds.secret);
    conn.apiSecretSetAt = new Date();
    await conn.save();
    res.set("Cache-Control", "no-store");
    const body = { ...(await statusPayload(req, conn)), message: "The old secret stopped working. Copy the new one now: it won't be shown again." };
    if (conn.connectMethod === "plugin") body.connectKey = sc.connectKeyFor({ apiKey: conn.apiKey, secret: creds.secret });
    else body.secret = creds.secret;
    res.json(body);
  } catch (err) {
    fail(req, res, err);
  }
});

router.get("/woocommerce/plugin.zip", auth, brandOnly, pluginOn, (req, res) => {
  try {
    const buf = require("../services/wpPlugin").pluginZip();
    res.set("Content-Type", "application/zip");
    res.set("Content-Disposition", 'attachment; filename="tdc-for-woocommerce.zip"');
    res.send(buf);
  } catch (err) {
    fail(req, res, err);
  }
});

// ---------- Store Connect: test event, event log, code sync ----------
router.post("/test-event", auth, brandOnly, pageOn, brandLimit, async (req, res) => {
  try {
    let conn = await activeConn(req.userId);
    if (conn?.legacy) conn = await sc.shopifyConnFor(conn.shopDomain); // its connection record, made now
    if (!conn) return res.status(404).json({ success: false, message: "Connect a store first" });
    const code = String(req.body?.code || "TDCTEST").toUpperCase().trim().slice(0, 40);
    const order = { externalOrderId: `portal-${Date.now()}`, codes: [{ code, discount: 100 }], subtotal: 1000, total: 900, discountTotal: 100, currency: "PKR", paymentStatus: "paid", paid: true, cancelled: false, createdAt: new Date() };
    const out = await record(conn, order, { test: true });
    res.json({ success: true, message: "Test order received (marked test: it never counts in your numbers)", event: eventView(out.event), wouldMatch: out.wouldMatch });
  } catch (err) {
    fail(req, res, err);
  }
});

function eventView(e) {
  return {
    id: String(e._id),
    kind: "order",
    at: e.updatedAt || e.createdAt,
    orderId: String(e.externalOrderId || "").replace(/^test:/, ""),
    test: !!e.test,
    outcome: e.outcome,
    status: "accepted",
    codes: e.codes || [],
    countedCodes: e.countedCodes || [],
    total: e.total,
    currency: e.currency || "",
    paymentStatus: e.paymentStatus || "",
  };
}

router.get("/events", auth, brandOnly, pageOn, async (req, res) => {
  try {
    const conn = await BrandStoreConnection.findOne({ brand: req.userId }).lean();
    if (!conn) return res.json({ success: true, events: [] });
    const events = (await StoreOrderEvent.find({ connection: conn._id }).sort({ updatedAt: -1 }).limit(20).lean()).map(eventView);
    const refused = (conn.rejections || []).map((r, i) => ({ id: `r${i}-${new Date(r.at).getTime()}`, kind: "refused", at: r.at, status: "rejected", reason: r.reason }));
    const all = [...events, ...refused].sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 20);
    res.json({ success: true, events: all });
  } catch (err) {
    fail(req, res, err);
  }
});

// ROI from the store: the brand's sales that came through a connected store (services/brandSales.js, the one revenue
// source: a sale with a store order id), last `days` days (default 30). Test events never count.
router.get("/analytics", auth, brandOnly, pageOn, async (req, res) => {
  try {
    const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 365);
    const from = new Date(Date.now() - days * 86400000);
    // fix/revenue-consistency: the Revenue page's rows (services/brandRevenue), the store orders among them
    const { salesView, legacyFigures } = require("../services/brandRevenue");
    const view = await salesView(req.userId, { fromDate: from, toDate: new Date() });
    const raw = view.raw.filter((r) => r.externalOrderId);
    const rows = view.rows.filter((r) => r.externalOrderId).map((r) => ({ ...r, saved: r.discount }));
    const f = legacyFigures(raw);
    const orders = new Set(rows.map((r) => r.externalOrderId)).size;
    const perCode = rows
      .slice()
      .sort((a, b) => new Date(b.at) - new Date(a.at))
      .slice(0, 50)
      .map((r) => ({ code: r.promoCode, offerTitle: r.offerTitle, orderId: r.externalOrderId, bill: r.bill, saved: r.saved, paid: r.paid, at: r.at, platform: r.provider || "" }));
    const byOffer = {};
    for (const r of rows) {
      const o = (byOffer[r.offerTitle] = byOffer[r.offerTitle] || { offerTitle: r.offerTitle, redemptions: 0, revenue: 0, saved: 0 });
      o.redemptions += 1;
      o.revenue += r.paid;
      o.saved += r.saved;
    }
    const conn = await BrandStoreConnection.findOne({ brand: req.userId }).select("_id").lean();
    const seen = conn ? await StoreOrderEvent.countDocuments({ connection: conn._id, test: false, createdAt: { $gte: from } }) : 0;
    res.json({
      success: true,
      days,
      orders,
      revenue: f.totalRevenue, // what students paid (after the tdc discount)
      billed: f.totalBill,
      saved: f.totalSaved,
      aov: orders ? Math.round(f.totalRevenue / orders) : 0,
      redemptions: rows.length,
      ordersSeen: seen, // every order the store sent us (counted or not, no tests)
      byOffer: Object.values(byOffer).sort((a, b) => b.redemptions - a.redemptions),
      codes: perCode,
    });
  } catch (err) {
    fail(req, res, err);
  }
});

router.get("/codes", auth, brandOnly, pageOn, async (req, res) => {
  try {
    res.json({ success: true, codes: await storeCodes.list(req.userId, { limit: req.query.limit }) });
  } catch (err) {
    fail(req, res, err);
  }
});

router.post("/codes/:id/retry", auth, brandOnly, pageOn, brandLimit, async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(404).json({ success: false, message: "No failed code to retry" });
    const promo = await storeCodes.retry(req.userId, req.params.id);
    res.json({ success: true, message: `Code ${promo.code} is on your store now. The student was told.` });
  } catch (err) {
    fail(req, res, err);
  }
});

// always allowed (also while switched off), so a brand can always remove its keys
router.delete("/", auth, brandOnly, async (req, res) => {
  try {
    const conn = await activeConn(req.userId);
    if (!conn) return res.status(404).json({ success: false, message: "No store is connected" });
    const { webhookRemoved, platform } = await sc.disconnect(conn, { by: "brand" });
    const message = {
      woocommerce: conn.connectMethod === "plugin" ? "Disconnected. The plugin's key stopped working; you can deactivate the plugin in WordPress." : "Disconnected. Also delete the tdc key in WooCommerce > Settings > Advanced > REST API.",
      shopify: "Disconnected. Also uninstall the tdc app in Shopify Admin > Apps.",
      custom: "Disconnected. Your key and secret stopped working.",
    }[platform];
    res.json({ ...(await statusPayload(req, null)), webhookRemoved, message });
  } catch (err) {
    fail(req, res, err);
  }
});

module.exports = router;
