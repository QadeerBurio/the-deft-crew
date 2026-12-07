// services/storeConnect.js — Store Connect (feat/store-connect): one BrandStoreConnection per brand, on Shopify,
// WooCommerce or a custom website.
//   killSwitchOn()            STORE_CONNECT_ENABLED=true (the emergency switch: off = Store Connect, WooCommerce and
//                             the signed order API are off, whatever the flag says) and STORE_CREDENTIALS_KEY set
//   pageOn(user)              the Store Connect page and its routes: the switch + flag storeConnectV1 for this brand
//   view(conn)                what a brand or admin sees (never a key, secret or sealed value)
//   health(conn, now)         ok | warning (connected, no order event for 7 days) | error | pending | disconnected
//   linkShopify / unlinkShopify / shopifyConnFor   the Shopify link (User.shopifyStoreUrl kept in sync)
//   newApiCredentials / connectKeyFor / sign / verifySigned   the signed order API (custom website, WP plugin)
//   disconnect(conn, by)      any platform
const crypto = require("crypto");
const BrandStoreConnection = require("../models/BrandStoreConnection");
const User = require("../models/User");
const flags = require("../config/featureFlags");
const box = require("../utils/secretBox");
const woo = require("./wooStore");

const FLAG = "storeConnectV1";
const HEALTH_DAYS = 7;
const REPLAY_WINDOW_S = 5 * 60;
const API_KEY_RE = /^tdc_pk_[a-f0-9]{32}$/;
const ACTIVE = ["pending", "connected", "error"];

// The kill switch does NOT cover the tdc Shopify app's server-to-server routes (/api/shopify-app/*: link, orders,
// discounts, uninstall, compliance): the Shopify app review (149610) depends on them working at all times.
const killSwitchOn = () => woo.enabled() && box.hasKey();
const flagOn = (user) => !!user && flags.isEnabled(FLAG, { id: String(user._id || user.id), role: user.role });
const pageOn = (user) => killSwitchOn() && flagOn(user);
const PLUGIN_FLAG = "storeConnectWooPlugin";
const pluginOn = (user) => pageOn(user) && flags.isEnabled(PLUGIN_FLAG, { id: String(user._id || user.id), role: user.role });
const installUrl = () => {
  const raw = String(process.env.SHOPIFY_INSTALL_URL || "").trim();
  try {
    return raw && new URL(raw).protocol === "https:" ? raw : "";
  } catch {
    return "";
  }
};

/** the fields that belong to one platform; cleared when a connection changes platform (and on disconnect) */
const CLEAR_PLATFORM = {
  keyEnc: "", secretEnc: "", wcKeyId: null, keyPermissions: "", webhookId: null, webhookSecretEnc: "", webhookStatus: "none",
  stateHash: "", stateExpiresAt: null, apiSecretEnc: "", apiSecretSetAt: null, shopDomain: "", lastError: "",
};

function health(conn, now = new Date()) {
  if (!conn) return "none";
  if (conn.status !== "connected") return conn.status;
  const since = conn.lastEventAt || conn.connectedAt || conn.createdAt;
  return since && now - new Date(since) > HEALTH_DAYS * 86400000 ? "warning" : "ok";
}

function view(conn, now = new Date()) {
  if (!conn) return null;
  const signed = conn.connectMethod === "plugin" || conn.platform === "custom";
  return {
    id: conn.legacy ? "legacy" : String(conn._id),
    legacy: !!conn.legacy, // linked to Shopify before Store Connect (no connection record yet)
    platform: conn.platform,
    storeUrl: conn.storeUrl || "",
    shopDomain: conn.shopDomain || "",
    status: conn.status,
    connectMethod: conn.connectMethod,
    webhookStatus: conn.webhookStatus,
    apiKey: signed && conn.apiKey ? conn.apiKey : "", // the public key (not a secret)
    secretSetAt: signed ? conn.apiSecretSetAt || null : null,
    lastCheckAt: conn.lastCheckAt || null,
    lastEventAt: conn.lastEventAt || null,
    lastSyncAt: conn.lastSyncAt || null,
    lastError: conn.lastError || "",
    connectedAt: conn.connectedAt || null,
    health: health(conn, now),
  };
}

const active = (brandId) => BrandStoreConnection.findOne({ brand: brandId, status: { $in: ACTIVE } });

/** a connection blocks a new one on another platform (or another shop) unless it is only pending */
function blocks(conn, platform, shop = "") {
  if (!conn || conn.status === "disconnected" || conn.status === "pending") return false;
  return !(conn.platform === platform && (!shop || conn.shopDomain === shop));
}
const PLATFORM_NAME = { woocommerce: "WooCommerce", shopify: "Shopify", custom: "custom website" };
const switchMessage = (conn) => `Your ${PLATFORM_NAME[conn.platform] || "store"} connection is active. Disconnect it first to switch platform.`;

class ConnectError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ---------- Shopify ----------
/**
 * The tdc Shopify app linked `shop` to this brand (ticket flow, routes/shopifyLink.js) or a migration found the link.
 * Runs in the caller's session (the link transaction). Throws ConnectError 409 if the brand has another store.
 */
async function linkShopify({ brandId, shop, by = null, method = "shopify-app", session = null, now = new Date() }) {
  const existing = await BrandStoreConnection.findOne({ brand: brandId }).session(session);
  if (blocks(existing, "shopify", shop)) throw new ConnectError(409, `${switchMessage(existing)} (in the tdc brand portal)`);
  const conn = await BrandStoreConnection.findOneAndUpdate(
    { brand: brandId },
    {
      $set: { ...CLEAR_PLATFORM, platform: "shopify", shopDomain: shop, storeUrl: `https://${shop}`, status: "connected", connectMethod: method, connectedAt: now, connectedBy: by, disconnectedAt: null, disconnectedBy: "" },
      $unset: { apiKey: "" },
      $setOnInsert: { brand: brandId },
    },
    { upsert: true, returnDocument: 'after', session }
  );
  await User.updateOne({ _id: brandId }, { $set: { platform: "shopify" } }, { session });
  return conn;
}

/** the Shopify app was uninstalled (or the brand / an admin disconnected): no more codes for that shop */
async function unlinkShopify(shop, { by = "shopify-uninstall", now = new Date() } = {}) {
  const conns = await BrandStoreConnection.find({ platform: "shopify", shopDomain: shop, status: { $in: ACTIVE } });
  for (const c of conns) {
    c.status = "disconnected";
    c.disconnectedAt = now;
    c.disconnectedBy = by;
    c.lastError = "";
    await c.save();
  }
  const users = await User.find({ role: "brand", shopifyStoreUrl: shop }).select("_id").lean();
  if (users.length) await User.updateMany({ _id: { $in: users.map((u) => u._id) } }, { $set: { shopifyStoreUrl: "", platform: "none" } });
  return { connections: conns.length, brands: users.length };
}

/**
 * The Shopify connection for a shop, for orders: the connection (connected / error), or, for a brand linked before
 * Store Connect (only User.shopifyStoreUrl), one created now if the brand has no other store. null otherwise.
 */
async function shopifyConnFor(shop) {
  const conn = await BrandStoreConnection.findOne({ platform: "shopify", shopDomain: shop, status: { $in: ["connected", "error"] } });
  if (conn) return conn;
  const brand = await User.findOne({ role: "brand", shopifyStoreUrl: shop }).select("_id").lean();
  if (!brand) return null;
  try {
    return await linkShopify({ brandId: brand._id, shop, method: "migrated" });
  } catch (err) {
    if (err instanceof ConnectError) {
      console.warn(`[store connect] ${shop}: linked on the brand but the brand has another store connected`);
      return null;
    }
    throw err;
  }
}

/** a brand's shop for creating codes: its connected Shopify connection, or the older User.shopifyStoreUrl link */
async function shopForBrand(brandId) {
  const conn = await BrandStoreConnection.findOne({ brand: brandId, status: { $in: ACTIVE } }).lean();
  if (conn) return conn.platform === "shopify" && conn.status === "connected" ? conn.shopDomain : "";
  const u = await User.findById(brandId).select("shopifyStoreUrl").lean();
  return String(u?.shopifyStoreUrl || "").replace(/^https?:\/\//, "").replace(/\/$/, "").toLowerCase();
}

/**
 * The brand's store as the brand portal and the connect routes see it: its active connection, or, for a brand linked
 * to Shopify before Store Connect (only User.shopifyStoreUrl, no connection yet, migrate-store-platform not run), a
 * read-only stand-in treated as a connected Shopify store (legacy: true; nothing is written).
 */
async function effectiveConn(brandId) {
  const conn = await BrandStoreConnection.findOne({ brand: brandId, status: { $in: ACTIVE } });
  if (conn) return conn;
  const u = await User.findById(brandId).select("shopifyStoreUrl").lean();
  const shop = String(u?.shopifyStoreUrl || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/+$/, "");
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/.test(shop)) return null;
  return { _id: null, legacy: true, brand: brandId, platform: "shopify", status: "connected", connectMethod: "migrated", shopDomain: shop, storeUrl: `https://${shop}`, webhookStatus: "none", lastEventAt: null, lastSyncAt: null, lastError: "", connectedAt: null, createdAt: null };
}

// ---------- the signed order API ----------
/** a new public key + secret (the secret is returned once and stored sealed) */
function newApiCredentials() {
  return { apiKey: `tdc_pk_${crypto.randomBytes(16).toString("hex")}`, secret: `tdc_sk_${crypto.randomBytes(32).toString("hex")}` };
}
/** what the WordPress plugin is given: key, secret and the API base in one paste ("tdc1.<key>.<secret>.<base64url api>") */
function connectKeyFor({ apiKey, secret }) {
  return `tdc1.${apiKey}.${secret}.${Buffer.from(`${woo.publicBase()}/api/v1/store`).toString("base64url")}`;
}
/** hex HMAC-SHA256 over "<timestamp>.<METHOD>.<path with query>.<raw body>" */
function sign(secret, timestamp, method, pathWithQuery, rawBody = "") {
  return crypto.createHmac("sha256", secret).update(`${timestamp}.${String(method).toUpperCase()}.${pathWithQuery}.${rawBody}`).digest("hex");
}

async function noteRejection(connId, reason, now = new Date()) {
  try {
    await BrandStoreConnection.updateOne({ _id: connId }, { $push: { rejections: { $each: [{ at: now, reason: String(reason).slice(0, 120) }], $slice: -20 } } });
  } catch (e) {
    console.error("[store api] could not note a rejection:", e.message);
  }
}

/**
 * Check a signed request: X-TDC-Key, X-TDC-Timestamp (unix seconds, within 5 minutes), X-TDC-Signature.
 * → { conn } or { status, reason } (a known key's refusals are noted on the connection for the event log)
 */
async function verifySigned(req, { now = Date.now() } = {}) {
  const key = String(req.get("X-TDC-Key") || "");
  const ts = String(req.get("X-TDC-Timestamp") || "");
  const given = String(req.get("X-TDC-Signature") || "").toLowerCase();
  if (!key || !ts || !given) return { status: 401, reason: "missing X-TDC-Key, X-TDC-Timestamp or X-TDC-Signature" };
  if (!API_KEY_RE.test(key)) return { status: 401, reason: "unknown key" };
  const conn = await BrandStoreConnection.findOne({ apiKey: key, status: { $in: ACTIVE } }).select("+apiSecretEnc");
  if (!conn || !conn.apiSecretEnc) return { status: 401, reason: "unknown key" };
  const refuse = async (reason) => {
    await noteRejection(conn._id, reason);
    return { status: 401, reason };
  };
  if (!/^\d{9,11}$/.test(ts) || Math.abs(now / 1000 - Number(ts)) > REPLAY_WINDOW_S) return refuse("timestamp is more than 5 minutes off (check the server clock)");
  if (!/^[a-f0-9]{64}$/.test(given)) return refuse("signature is not a hex HMAC-SHA256");
  const raw = Buffer.isBuffer(req.rawBody) ? req.rawBody.toString("utf8") : "";
  const expected = sign(box.open(conn.apiSecretEnc), ts, req.method, req.originalUrl, raw);
  const ok = crypto.timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(given, "hex"));
  if (!ok) return refuse("signature does not match (sign the exact body, method and path with your secret)");
  return { conn };
}

// ---------- disconnect (any platform) ----------
async function disconnect(conn, { by = "brand", now = new Date() } = {}) {
  if (conn.legacy) {
    // only the older link on the brand: remove it (there is no connection record)
    await User.updateOne({ _id: conn.brand, shopifyStoreUrl: conn.shopDomain }, { $set: { shopifyStoreUrl: "", platform: "none" } });
    return { webhookRemoved: false, platform: "shopify" };
  }
  if (conn.platform === "woocommerce" && conn.connectMethod !== "plugin") {
    const out = await woo.disconnect(conn);
    await BrandStoreConnection.updateOne({ _id: conn._id }, { $set: { disconnectedBy: by } });
    return { webhookRemoved: out.webhookRemoved, platform: "woocommerce" };
  }
  await BrandStoreConnection.updateOne(
    { _id: conn._id },
    { $set: { ...CLEAR_PLATFORM, shopDomain: conn.shopDomain || "", status: "disconnected", disconnectedAt: now, disconnectedBy: by }, $unset: { apiKey: "" } }
  );
  if (conn.platform === "shopify" && conn.shopDomain) {
    await User.updateMany({ _id: conn.brand, shopifyStoreUrl: conn.shopDomain }, { $set: { shopifyStoreUrl: "" } });
  }
  await User.updateOne({ _id: conn.brand }, { $set: { platform: "none" } });
  return { webhookRemoved: false, platform: conn.platform };
}

module.exports = {
  FLAG, HEALTH_DAYS, REPLAY_WINDOW_S, API_KEY_RE, ACTIVE, CLEAR_PLATFORM, PLATFORM_NAME, ConnectError,
  killSwitchOn, flagOn, pageOn, pluginOn, PLUGIN_FLAG, installUrl, health, view, active, blocks, switchMessage,
  linkShopify, unlinkShopify, shopifyConnFor, shopForBrand, effectiveConn,
  newApiCredentials, connectKeyFor, sign, verifySigned, noteRejection, disconnect,
};
