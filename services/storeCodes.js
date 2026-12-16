// services/storeCodes.js — a student's tdc code on the brand's connected store (feat/store-connect).
// Codes stay per student and single use. Same rule on every platform:
//   createInStore(promo)   the code is created on the store; one retry; if the store still refuses it the code is NOT
//                          issued (status cancelled, storeSync failed, a loyalty reward it held is released), the
//                          brand sees a warning in Store Connect, and the caller tells the student to try again
//     shopify       the tdc Shopify app creates it (POST <SHOPIFY_APP_REMIX_URL>/api/internal/create-discount); the
//                   Shopify token stays in the app
//     woocommerce   REST keys: a single-use coupon through the store's API (services/wooStore)
//     custom / WooCommerce plugin   nothing to create: the site asks tdc (GET /api/v1/store/codes/validate)
//     no store      a plain tdc code the brand checks by hand (unchanged)
//   retry(brandId, promoId) the brand's Retry for a failed code: issued again if it can still be used
//   list(brandId)           the code sync table: recent codes with created / failed / used / not synced
const axios = require("axios");
const PromoCode = require("../models/PromoCode");
const Offer = require("../models/Offer");
const Notification = require("../models/Notification");
const BrandStoreConnection = require("../models/BrandStoreConnection");
const woo = require("./wooStore");
const sc = require("./storeConnect");
const { offerEnded } = require("../utils/offerDates"); // an offer past its valid-until day counts as ended (fix/rewards-batch-a)

const FAILED_MESSAGE = "A student's code couldn't be created on your store. Check the connection, then retry it in Store Connect.";

/** what the code is created on: { platform, conn, shop } or null (no store: a plain tdc code) */
async function targetFor(brandId) {
  const conn = await BrandStoreConnection.findOne({ brand: brandId, status: "connected" }).select("+keyEnc +secretEnc");
  if (conn?.platform === "woocommerce" && conn.connectMethod === "plugin") return sc.killSwitchOn() ? { platform: "woocommerce", conn, signed: true } : null;
  if (conn?.platform === "woocommerce") return woo.configured() ? { platform: "woocommerce", conn } : null;
  if (conn?.platform === "custom") return sc.killSwitchOn() ? { platform: "custom", conn, signed: true } : null;
  const shop = conn?.platform === "shopify" ? conn.shopDomain : conn ? "" : await sc.shopForBrand(brandId);
  return shop ? { platform: "shopify", conn: conn || null, shop } : null;
}

async function createShopify(shop, promo) {
  const base = String(process.env.SHOPIFY_APP_REMIX_URL || "").replace(/\/$/, "");
  if (!base) return { success: false, reason: "shopify_app_url_not_set" };
  try {
    const response = await axios.post(
      `${base}/api/internal/create-discount`,
      { shop, code: promo.code, discountType: "percentage", discountValue: promo.discountPercentage, expiresAt: new Date(promo.expiresAt).toISOString() },
      { headers: { "Content-Type": "application/json", "X-API-KEY": process.env.SHOPIFY_APP_API_KEY }, timeout: 15000 }
    );
    if (!response.data?.success) return { success: false, reason: String(response.data?.error || "shopify_error").slice(0, 80) };
    return { success: true, id: String(response.data.shopifyDiscountId || "") };
  } catch (err) {
    return { success: false, reason: err.response ? `shopify_app_status_${err.response.status}` : "shopify_app_unreachable" };
  }
}

async function attempt(target, promo, description) {
  if (target.signed) return { success: true, id: "" };
  if (target.platform === "shopify") return createShopify(target.shop, promo);
  const r = await woo.createCoupon(target.conn, { code: promo.code, percent: promo.discountPercentage, expiresAt: promo.expiresAt, description });
  return r.success ? { success: true, id: r.couponId } : { success: false, reason: r.reason };
}

/**
 * → { ok: true, platform | null } (created, or no store) or { ok: false, reason } (not issued: the promo is cancelled)
 * promo: a PromoCode document (saved). description: the WooCommerce coupon's note.
 */
async function createInStore(promo, { description = "", now = new Date() } = {}) {
  const target = await targetFor(promo.brand);
  if (!target) return { ok: true, platform: null };
  let r = await attempt(target, promo, description);
  let attempts = 1;
  if (!r.success) {
    attempts = 2;
    r = await attempt(target, promo, description);
  }
  if (r.success) {
    promo.externalProvider = target.platform;
    promo.externalDiscountId = r.id || "";
    promo.storeSync = { status: "created", platform: target.platform, attempts, lastError: "", at: now };
    await promo.save();
    if (target.conn) await BrandStoreConnection.updateOne({ _id: target.conn._id }, { $set: { lastSyncAt: now } });
    return { ok: true, platform: target.platform };
  }
  console.warn(`[store codes] ${target.platform} refused a code twice: ${r.reason}`);
  promo.status = "cancelled";
  promo.storeSync = { status: "failed", platform: target.platform, attempts, lastError: String(r.reason || "store_error").slice(0, 80), at: now };
  await promo.save();
  if (promo.offer) await Offer.updateOne({ _id: promo.offer }, { $pull: { promoCodesGenerated: promo._id } });
  try {
    const LoyaltyReward = require("../models/LoyaltyReward");
    await LoyaltyReward.updateMany({ promoCodeId: promo._id, status: "available" }, { $unset: { promoCodeId: "", reservedOfferPct: "" } });
  } catch (e) {
    console.error("[store codes] releasing a loyalty reward failed:", e.message);
  }
  if (target.conn) await BrandStoreConnection.updateOne({ _id: target.conn._id }, { $set: { lastError: FAILED_MESSAGE, lastCheckAt: now } });
  return { ok: false, platform: target.platform, reason: promo.storeSync.lastError };
}

class CodeError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** the brand's Retry: a failed code is issued again (at the offer's own %, no loyalty reward) if it can still be used */
async function retry(brandId, promoId, { now = new Date() } = {}) {
  const promo = await PromoCode.findOne({ _id: promoId, brand: brandId });
  if (!promo || promo.storeSync?.status !== "failed" || promo.status !== "cancelled") throw new CodeError(404, "No failed code to retry");
  if (promo.expiresAt && new Date(promo.expiresAt) <= now) throw new CodeError(409, "This code has expired. The student can get a new one in the app.");
  const offer = promo.offer ? await Offer.findById(promo.offer).select("title discountPercentage status isOnline validUntil").lean() : null;
  if (promo.offer && (!offer || offer.status === "archived" || offerEnded(offer))) throw new CodeError(409, "The offer has ended");
  if (promo.student && (await PromoCode.exists({ offer: promo.offer, student: promo.student, status: "active", expiresAt: { $gt: now }, _id: { $ne: promo._id } }))) {
    throw new CodeError(409, "The student already has a new code for this offer");
  }
  promo.status = "active";
  if (offer) promo.discountPercentage = offer.discountPercentage;
  await promo.save();
  const r = await createInStore(promo, { description: `tdc student discount: ${offer?.title || promo.offerTitle}`.slice(0, 200), now });
  if (!r.ok) throw new CodeError(502, "Your store refused the code again. Check the connection and try again.");
  if (promo.offer) await Offer.updateOne({ _id: promo.offer }, { $addToSet: { promoCodesGenerated: promo._id } });
  // the warning goes once nothing else failed
  const stillFailed = await PromoCode.countDocuments({ brand: brandId, "storeSync.status": "failed", status: "cancelled" });
  if (!stillFailed) await BrandStoreConnection.updateOne({ brand: brandId, lastError: FAILED_MESSAGE }, { $set: { lastError: "" } });
  if (promo.student) {
    try {
      await Notification.create({ recipient: promo.student, title: "🎟️ Your code is ready", description: `Your promo code ${promo.code} for ${promo.offerTitle} works now.`, type: "System", icon: "ticket-outline", data: { promoCodeId: promo._id } });
    } catch (e) {
      console.error("[store codes] notification error:", e.message);
    }
  }
  return promo;
}

function syncStatus(p) {
  if (p.status === "used") return "used";
  if (p.storeSync?.status === "failed" && p.status === "cancelled") return "failed";
  if (p.storeSync?.status === "created" || ["shopify", "woocommerce", "custom"].includes(p.externalProvider)) return "created";
  return "not_synced";
}

/** the code sync table: the brand's recent student codes (newest first) */
async function list(brandId, { limit = 50, now = new Date() } = {}) {
  const rows = await PromoCode.find({ brand: brandId, offer: { $exists: true, $ne: null } })
    .sort({ createdAt: -1 })
    .limit(Math.min(Math.max(Number(limit) || 50, 1), 100))
    .select("code offerTitle status externalProvider storeSync expiresAt createdAt usedAt")
    .lean();
  return rows.map((p) => {
    const s = syncStatus(p);
    return {
      id: String(p._id),
      code: p.code,
      offerTitle: p.offerTitle,
      createdAt: p.createdAt || null,
      expiresAt: p.expiresAt || null,
      usedAt: p.usedAt || null,
      status: s,
      platform: p.storeSync?.platform || (p.externalProvider !== "none" ? p.externalProvider : ""),
      error: s === "failed" ? p.storeSync?.lastError || "" : "",
      canRetry: s === "failed" && (!p.expiresAt || new Date(p.expiresAt) > now),
    };
  });
}

module.exports = { createInStore, retry, list, syncStatus, targetFor, CodeError, FAILED_MESSAGE };
