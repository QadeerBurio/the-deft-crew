// routes/shopifyApp.routes.js
// Outside STORE_CONNECT_ENABLED (the Store Connect kill switch) on purpose: the Shopify app review depends on these.
const express = require("express");
const { timingSafeEqual } = require("node:crypto");
const { registerShopifyLink, digest, shopPattern } = require("./shopifyLink");
const router = express.Router();
const User = require("../models/User");
const PromoCode = require("../models/PromoCode");
const Offer = require("../models/Offer");
const BrandStoreConnection = require("../models/BrandStoreConnection");
const StoreOrderEvent = require("../models/StoreOrderEvent");
const storeConnect = require("../services/storeConnect");
const { record, normalizeShopify } = require("../services/storeOrders");

// ============================================================
// API KEY MIDDLEWARE
// ============================================================
const verifyApiKey = (req, res, next) => {
  const apiKey = req.headers["x-api-key"];
  const expected = process.env.SHOPIFY_APP_API_KEY;
  if (!expected || typeof apiKey !== "string" ||
      !timingSafeEqual(Buffer.from(digest(apiKey), "hex"), Buffer.from(digest(expected), "hex"))) {
    console.warn("[shopify-app] Unauthorized request, bad x-api-key");
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
};

// ============================================================
// HELPER: normalize shop domain to "xxx.myshopify.com"
// ============================================================
const normalizeShop = (raw) =>
  String(raw || "")
    .replace(/^https?:\/\//i, "")
    .replace(/\/$/, "")
    .toLowerCase()
    .trim();

// ============================================================
// GET /api/shopify-app/brand?shop=xxx.myshopify.com
// Called by the Remix dashboard to fetch ROI + discounts.
// ============================================================
router.get("/brand", verifyApiKey, async (req, res) => {
  try {
    const shop = normalizeShop(req.query.shop);
    if (!shop) return res.status(400).json({ error: "shop required" });

    const brand = await User.findOne({
      shopifyStoreUrl: shop,
      role: "brand",
    }).lean();

    if (!brand) {
      return res.status(404).json({ error: "Brand not found" });
    }

    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const now = new Date();

    const codes = await PromoCode.find({ brand: brand._id }).lean();
    const offers = await Offer.find({ brand: brand._id }).lean();

    const redemptions = offers.flatMap((o) => o.redemptions || []).filter((r) => !r.reversedAt); // reversed store orders aren't sales
    const recent = redemptions.filter((r) => {
      const t = new Date(r.redeemedAt).getTime();
      return t >= thirtyDaysAgo.getTime() && t <= now.getTime();
    });

    const totalRevenue = recent.reduce((s, r) => s + (r.billAmount || 0), 0);
    const totalDiscount = recent.reduce((s, r) => s + (r.savedAmount || 0), 0);
    const uniqueCustomers = new Set(
      recent.map((r) => String(r.student))
    ).size;

    res.json({
      id: brand._id,
      brandName: brand.brandName || brand.name,
      shopifyStoreUrl: brand.shopifyStoreUrl,
      contactEmail: brand.email,
      roi: {
        totalOrders: recent.length,
        totalRevenue,
        totalDiscount,
        netRevenue: totalRevenue - totalDiscount,
        uniqueCustomers,
        avgOrderValue: recent.length ? totalRevenue / recent.length : 0,
        periodStart: thirtyDaysAgo.toISOString(),
        periodEnd: now.toISOString(),
      },
      discounts: codes.map((c) => ({
        code: c.code,
        discountType: c.shopifyDiscountType || "percentage",
        discountValue: c.discountPercentage,
        isActive: c.status === "active",
      })),
    });
  } catch (err) {
    console.error("[shopify-app] /brand error:", err);
    res.status(500).json({ error: require("../utils/safeError")(err) });
  }
});

registerShopifyLink(router, verifyApiKey);

// Persist the result under the stable shop/discount key. Shopify rules share
// the existing global code namespace; a conflicting code is never overwritten.
router.post("/discount", verifyApiKey, async (req, res) => {
  try {
    const { shop, brandId, code, discountType, discountValue, shopifyDiscountId, startsAt, endsAt } = req.body || {};
    const start = typeof startsAt === "string" ? new Date(startsAt) : null;
    const end = typeof endsAt === "string" ? new Date(endsAt) : null;
    if (typeof shop !== "string" || !shopPattern.test(shop) ||
        typeof brandId !== "string" || !/^[a-f0-9]{24}$/i.test(brandId) ||
        typeof code !== "string" || !/^[A-Z0-9_-]{3,32}$/.test(code) ||
        !["percentage", "fixed_amount"].includes(discountType) ||
        !Number.isFinite(discountValue) || discountValue <= 0 ||
        (discountType === "percentage" && discountValue > 100) ||
        typeof shopifyDiscountId !== "string" || !/^gid:\/\/shopify\/DiscountCodeNode\/\d+$/.test(shopifyDiscountId) ||
        !start || !Number.isFinite(start.getTime()) ||
        (endsAt != null && (!end || !Number.isFinite(end.getTime()) || end <= start))) {
      return res.status(400).json({ error: "Invalid Shopify discount payload" });
    }
    const key = digest(JSON.stringify([shop, shopifyDiscountId]));
    if (req.get("Idempotency-Key") !== key) {
      return res.status(400).json({ error: "Invalid Idempotency-Key" });
    }

    const brand = await User.findOne({ _id: brandId, shopifyStoreUrl: shop, role: "brand" }).lean();
    if (!brand) return res.status(409).json({ error: "The store is not connected to that TDC brand" });

    const fingerprint = digest(JSON.stringify([
      String(brand._id), code, discountType, discountValue, start.toISOString(), end?.toISOString() ?? null,
    ]));
    const filters = { shopifySaveKey: key };
    let result;
    try {
      result = await PromoCode.findOneAndUpdate(filters, {
        $setOnInsert: {
          code,
          brand: brand._id,
          discountPercentage: discountValue,
          brandName: brand.brandName || brand.name,
          offerTitle: `Manual rule (${shop})`,
          externalProvider: "shopify",
          externalDiscountId: shopifyDiscountId,
          expiresAt: end,
          shopifySaveFingerprint: fingerprint,
          shopifyDiscountType: discountType,
          shopifyStartsAt: start,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      }, { upsert: true, returnDocument: "after", timestamps: false }).select("_id shopifySaveFingerprint").lean();
    } catch (error) {
      if (error.code !== 11000) throw error;
      result = await PromoCode.findOne(filters).select("_id shopifySaveFingerprint").lean();
    }
    if (!result || result.shopifySaveFingerprint !== fingerprint) {
      return res.status(409).json({ error: "The discount ID or code is already in use for a different rule" });
    }
    res.json({ success: true, discountId: String(result._id) });
  } catch (error) {
    console.error("[shopify-app] discount save failed", error.name);
    res.status(503).json({ error: "TDC could not save the discount. Try again." });
  }
});

// ============================================================
// POST /api/shopify-app/order-webhook   Body: { shop, order, topic }
// The tdc Shopify app forwards Shopify's orders/create and orders/updated (it checked Shopify's HMAC). Everything goes
// through the one order pipeline (services/storeOrders.record): one event per shop + order id, counted once, and only
// when financial_status is "paid" (an order that is paid later counts on its orders/updated). Amounts: bill = total +
// the code's discount, saved = the code's own %. A shop with no tdc brand → 200 ignored (Shopify must not retry).
// ============================================================
router.post("/order-webhook", verifyApiKey, async (req, res) => {
  try {
    const order = req.body?.order;
    if (!order || typeof order !== "object") return res.status(400).json({ error: "order required" });
    const shop = normalizeShop(req.body?.shop);
    if (!shopPattern.test(shop)) return res.status(400).json({ error: "shop required" });
    const n = normalizeShopify(order);
    if (!n.externalOrderId) return res.status(400).json({ error: "order id required" });
    console.log(`[order-webhook] shop=${shop} order=${n.externalOrderId} topic=${req.body?.topic || "unknown"} financial=${n.paymentStatus || "-"} codes=${n.codes.length}`);
    if (!n.codes.length) return res.json({ success: true, processed: 0, reason: "no_discounts" });

    const conn = await storeConnect.shopifyConnFor(shop);
    if (!conn) {
      console.warn(`[order-webhook] No brand for shop ${shop}`);
      return res.json({ success: true, ignored: true, reason: "no_brand" });
    }
    const out = await record(conn, n);
    return res.json({ success: true, processed: out.counted, outcome: out.outcome, duplicate: !!out.duplicate, countedRevenue: out.outcome === "counted", orderId: n.externalOrderId });
  } catch (err) {
    console.error("[shopify-app] /order-webhook error:", err.message);
    return res.status(500).json({ error: "Order processing failed" }); // Shopify retries through the app
  }
});

// ============================================================
// POST /api/shopify-app/uninstalled   Body: { shop }
// The tdc Shopify app was uninstalled from a shop (the app checked Shopify's HMAC, then calls this with X-API-KEY).
// The brand's connection is marked disconnected and no more codes are created for that shop.
// ============================================================
router.post("/uninstalled", verifyApiKey, async (req, res) => {
  try {
    const shop = normalizeShop(req.body?.shop);
    if (!shopPattern.test(shop)) return res.status(400).json({ error: "shop required" });
    const out = await storeConnect.unlinkShopify(shop, { by: "shopify-uninstall" });
    console.log(`[shopify-app] uninstalled: ${shop} (${out.connections} connection, ${out.brands} brand link removed)`);
    res.json({ success: true, ...out });
  } catch (err) {
    console.error("[shopify-app] /uninstalled error:", err.message);
    res.status(500).json({ error: "Could not record the uninstall" });
  }
});

// ============================================================
// POST /api/shopify-app/compliance   Body: { shop, topic, payload }
// Shopify's mandatory GDPR webhooks, forwarded by the tdc Shopify app. tdc keeps no Shopify customer data: order
// events hold ids, totals and codes only. customers/data_request and customers/redact: nothing to export or erase.
// shop/redact: the shop's link is removed and the trimmed order copies of that shop are dropped (the counted
// sales on the offers stay: they are tdc's own records of a student's discount).
// ============================================================
router.post("/compliance", verifyApiKey, async (req, res) => {
  try {
    const shop = normalizeShop(req.body?.shop);
    const topic = String(req.body?.topic || "").toUpperCase().replace("/", "_");
    if (!shopPattern.test(shop)) return res.status(400).json({ error: "shop required" });
    if (topic === "SHOP_REDACT") {
      const conns = await BrandStoreConnection.find({ platform: "shopify", shopDomain: shop }).select("_id").lean();
      await StoreOrderEvent.updateMany({ connection: { $in: conns.map((c) => c._id) } }, { $set: { raw: null } });
      await storeConnect.unlinkShopify(shop, { by: "shopify-uninstall" });
      await BrandStoreConnection.updateMany({ _id: { $in: conns.map((c) => c._id) } }, { $set: { shopDomain: "", storeUrl: "" } });
    }
    console.log(`[shopify-app] compliance ${topic || "?"} for ${shop}: tdc stores no Shopify customer data`);
    res.json({ success: true, customerData: "none" });
  } catch (err) {
    console.error("[shopify-app] /compliance error:", err.message);
    res.status(500).json({ error: "Compliance request failed" });
  }
});

module.exports = router;
