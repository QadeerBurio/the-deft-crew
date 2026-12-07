// services/storeOrders.js — the one order pipeline for every connected store (feat/store-connect).
// WooCommerce (its webhook, the order read back from the store), Shopify (the tdc Shopify app forwards Shopify's
// signed webhook) and a custom website / the WooCommerce plugin (the signed order API) all end here:
//   normalizeWoo / normalizeShopify / normalizeCustom   → one order shape (no customer data)
//   record(conn, order, { test })                          → a StoreOrderEvent (unique per connection + order id),
//                                                            counted once, only when the order is paid
//   countCodes(brandId, order, { platform })               → the brand's tdc codes on the order: marked used, one
//                                                            redemption each on the offer (bill, saving), loyalty,
//                                                            notifications. services/brandSales.js reads the
//                                                            redemptions, so it stays the one revenue source.
// A sale (same on every platform):
//   bill  = the order subtotal before any discount (WooCommerce: the line items' subtotals; Shopify:
//           total_line_items_price; custom: "subtotal"), or, when the order has none, total + this code's discount
//   saved = the actual discount the store gave for this code (WooCommerce coupon line, Shopify discount code amount,
//           custom "discount"); the code's own % of the bill only when the order has no discount data for it
// When an order counts (cash on delivery, COD, is the main way to pay in Pakistan):
//   Shopify      financial_status "paid" (partially_paid stays out), or a COD order (payment_gateway_names: cash on
//                delivery / cod / manual) once fulfillment_status is "fulfilled" (orders/updated brings it)
//   WooCommerce  processing or completed; a COD order (payment_method "cod") only at completed
//   custom API   status "paid" or "completed"; with paymentMethod "cod", only "completed"
// Cancelled / refunded before it counted: never counted. Cancelled / refunded after: the event is kept and marked
// reversed, and its redemptions are marked reversed (brandSales leaves them out of revenue). Test (sandbox) orders
// are kept as events marked test and never touch codes, offers or analytics.
const mongoose = require("mongoose");
const PromoCode = require("../models/PromoCode");
const Offer = require("../models/Offer");
const Notification = require("../models/Notification");
const StoreOrderEvent = require("../models/StoreOrderEvent");
const BrandStoreConnection = require("../models/BrandStoreConnection");
const { creditSafe } = require("./loyalty");

const WOO_PAID = new Set(["processing", "completed"]);
const WOO_CANCELLED = new Set(["cancelled", "refunded", "failed", "trash"]);
const SHOPIFY_CANCELLED = new Set(["voided", "refunded"]);
const PAID = WOO_PAID; // (older name, kept for callers)
const MAX_AMOUNT = 10000000;
const LOYALTY_SOURCE = { woocommerce: "woo-webhook", shopify: "shopify-app", custom: "store-api" };
// how long an unpaid order holds its codes: COD orders wait for delivery, so longer
const CLAIM_MS = 48 * 60 * 60 * 1000;
const COD_CLAIM_MS = 7 * 24 * 60 * 60 * 1000;
const claimMs = (c) => (c?.cod ? COD_CLAIM_MS : CLAIM_MS);
const COD_RE = /cash[\s_-]*on[\s_-]*delivery|^cod$|\bcod\b|^manual$/i;

/**
 * is this code held by ANOTHER order (an unpaid order whose hold hasn't run out: 48 hours, COD 7 days)? The order
 * that holds it is never blocked by its own hold, also after the hold ran out (it still counts later if no other
 * order used the code in between).
 */
function heldByOther(promo, orderId, connId, now = new Date()) {
  const c = promo?.storeClaim;
  if (!c || !c.orderId || !c.at || now - new Date(c.at) > claimMs(c)) return false;
  return !(String(c.orderId) === String(orderId) && (!connId || String(c.connection) === String(connId)));
}

const num = (v) => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const upper = (s) => String(s || "").toUpperCase().trim();
const day = (v) => {
  const d = v ? new Date(v) : null;
  return d && Number.isFinite(d.getTime()) ? d : null;
};

/** a WooCommerce order (REST JSON, read back from the store) → the one order shape */
function normalizeWoo(o) {
  const status = String(o?.status || "").toLowerCase();
  const method = String(o?.payment_method || "").toLowerCase();
  const cod = method === "cod";
  const codes = (o?.coupon_lines || []).map((l) => ({ code: upper(l.code), discount: num(l.discount) || 0 })).filter((c) => c.code);
  const items = Array.isArray(o?.line_items) ? o.line_items.map((i) => num(i.subtotal)).filter((v) => v != null) : [];
  const discountTotal = num(o?.discount_total);
  const total = num(o?.total);
  return {
    externalOrderId: String(o?.id ?? ""),
    codes,
    // before any discount: the line items' subtotals (WooCommerce's line_items[].subtotal is before coupons)
    subtotal: items.length ? items.reduce((t, v) => t + v, 0) : total != null && discountTotal != null ? total + discountTotal : null,
    total: num(o?.total),
    discountTotal: num(o?.discount_total),
    currency: String(o?.currency || "").toUpperCase().slice(0, 3),
    paymentStatus: status,
    paymentMethod: method,
    cod,
    // COD: processing only means "accepted"; the money comes at delivery (completed)
    paid: cod ? status === "completed" : WOO_PAID.has(status),
    cancelled: WOO_CANCELLED.has(status),
    createdAt: day(o?.date_created_gmt ? `${o.date_created_gmt}Z` : o?.date_created),
  };
}

/** a Shopify order (webhook JSON) → the one order shape. Counted when paid, or COD and fulfilled. */
function normalizeShopify(o) {
  const fin = String(o?.financial_status || "").toLowerCase();
  const gateways = (Array.isArray(o?.payment_gateway_names) ? o.payment_gateway_names : []).map((g) => String(g || ""));
  const cod = gateways.some((g) => COD_RE.test(g.trim()));
  const fulfilled = String(o?.fulfillment_status || "").toLowerCase() === "fulfilled";
  const cancelled = !!o?.cancelled_at || SHOPIFY_CANCELLED.has(fin);
  const codes = (Array.isArray(o?.discount_codes) ? o.discount_codes : []).map((d) => ({ code: upper(d.code), discount: num(d.amount) || 0 })).filter((c) => c.code);
  return {
    externalOrderId: String(o?.id ?? o?.order_number ?? ""),
    codes,
    // before any discount: total_line_items_price (Shopify's subtotal_price is after discounts)
    subtotal: num(o?.total_line_items_price) ?? (num(o?.subtotal_price) != null && num(o?.total_discounts) != null ? num(o.subtotal_price) + num(o.total_discounts) : null),
    total: num(o?.total_price),
    discountTotal: num(o?.total_discounts),
    currency: String(o?.currency || "").toUpperCase().slice(0, 3),
    paymentStatus: fin + (cod ? ` (COD${fulfilled ? ", fulfilled" : ""})` : ""),
    paymentMethod: gateways.join(", ").slice(0, 80),
    cod,
    paid: !cancelled && (fin === "paid" || (cod && fulfilled)),
    cancelled,
    createdAt: day(o?.created_at),
  };
}

const ORDER_ID_RE = /^[A-Za-z0-9._:#-]{1,64}$/;
const CUSTOM_STATUS = new Set(["paid", "completed", "pending", "cancelled", "refunded"]);
/**
 * the signed order API body (custom website, WooCommerce plugin) → { order } or { error }
 * { orderId, codes: ["X"] | [{ code, discount }] (or code: "X"), total, subtotal? (before discount), discount?, currency?,
 *   status? (paid | completed | pending | cancelled | refunded), paymentMethod? ("cod" counts only at completed), createdAt?, test? }
 */
function normalizeCustom(b) {
  if (!b || typeof b !== "object" || Array.isArray(b)) return { error: "the body must be a JSON object" };
  const orderId = String(b.orderId ?? "").trim();
  if (!ORDER_ID_RE.test(orderId)) return { error: "orderId is required (1-64 letters, digits, . _ : # -)" };
  const rawCodes = Array.isArray(b.codes) ? b.codes : b.code != null ? [b.code] : [];
  if (rawCodes.length > 20) return { error: "at most 20 codes per order" };
  const codes = [];
  for (const c of rawCodes) {
    const code = upper(typeof c === "object" && c ? c.code : c);
    if (!/^[A-Z0-9_-]{1,40}$/.test(code)) return { error: "each code is 1-40 letters, digits, _ or -" };
    const discount = typeof c === "object" && c ? num(c.discount) : null;
    if (discount != null && (discount < 0 || discount > MAX_AMOUNT)) return { error: "a code's discount must be 0 or more" };
    codes.push({ code, discount: discount || 0 });
  }
  const total = num(b.total);
  if (total == null || total < 0 || total > MAX_AMOUNT) return { error: "total is required (a number, 0 or more)" };
  const status = String(b.status || "paid").toLowerCase();
  if (!CUSTOM_STATUS.has(status)) return { error: "status is paid, completed, pending, cancelled or refunded" };
  if (b.paymentMethod != null && (typeof b.paymentMethod !== "string" || b.paymentMethod.length > 40)) return { error: "paymentMethod is a short text (cod, card ...)" };
  const method = String(b.paymentMethod || "").toLowerCase().trim();
  const cod = COD_RE.test(method);
  const currency = String(b.currency || "").toUpperCase();
  if (currency && !/^[A-Z]{3}$/.test(currency)) return { error: "currency is a 3-letter code (PKR)" };
  if (b.test != null && typeof b.test !== "boolean") return { error: "test is true or false" };
  return {
    order: {
      externalOrderId: orderId,
      codes,
      subtotal: num(b.subtotal),
      total,
      discountTotal: num(b.discount),
      currency,
      paymentStatus: status,
      paymentMethod: method,
      cod,
      // COD counts when the site says the order is completed (delivered and paid)
      paid: cod ? status === "completed" : status === "paid" || status === "completed",
      cancelled: status === "cancelled" || status === "refunded",
      createdAt: day(b.createdAt),
    },
    test: b.test === true,
  };
}

/** what is stored of an order: ids, status, totals, codes. Never a customer field. */
const trimmed = (o) => ({ id: o.externalOrderId, status: o.paymentStatus, method: o.paymentMethod || "", cod: !!o.cod, total: o.total, subtotal: o.subtotal, discount: o.discountTotal, currency: o.currency, codes: o.codes.map((c) => ({ code: c.code, discount: c.discount })) });

/**
 * The brand's active tdc codes on a paid order: each marked used (once: only an active code changes), a
 * redemption on its offer, loyalty, notifications. → { counted, codes: [code] }
 */
async function countCodes(brandId, order, { platform = "woocommerce", connId = null, now = new Date() } = {}) {
  const result = { counted: 0, codes: [] };
  const orderId = String(order.externalOrderId);
  for (const line of order.codes) {
    const promo = await PromoCode.findOne({ code: line.code, brand: brandId });
    if (!promo || promo.status !== "active") continue;
    if (heldByOther(promo, orderId, connId, now)) continue; // another unpaid order has it
    const lineDiscount = Number(line.discount) || 0;
    const before = Number(order.subtotal) > 0 ? Number(order.subtotal) : (Number(order.total) || 0) + lineDiscount;
    const billAmount = Math.round(before); // the subtotal before any discount
    if (!Number.isFinite(billAmount) || billAmount <= 0 || billAmount > MAX_AMOUNT) continue;
    const pct = Number(promo.discountPercentage) || 0;
    // the actual discount for this code; the code's % only when the order carries no discount for it
    const savedAmount = Math.min(billAmount, lineDiscount > 0 ? Math.round(lineDiscount) : Math.round((billAmount * pct) / 100));
    const marked = await PromoCode.findOneAndUpdate(
      { _id: promo._id, status: "active" },
      { $set: { status: "used", usedAt: new Date(), usedBy: promo.student || null, redeemedVia: "webhook", externalOrderId: orderId, externalAmount: billAmount }, $unset: { storeClaim: "" }, $inc: { usedCount: 1 } },
      { returnDocument: 'after' }
    );
    if (!marked) continue;
    if (promo.offer) {
      const redemptionId = new mongoose.Types.ObjectId();
      await Offer.updateOne(
        { _id: promo.offer },
        { $push: { redemptions: { _id: redemptionId, student: promo.student, billAmount, savedAmount, redeemedAt: new Date(), promoCode: promo.code, promoCodeId: promo._id, externalOrderId: orderId } } }
      );
      await require("./loyalty").useCarriedReward({ promoCodeId: promo._id, redemptionId, bill: billAmount, saved: savedAmount }); // a reward the code carries (feat/loyalty-control)
      await creditSafe(redemptionId, { source: LOYALTY_SOURCE[platform] || "store-api" }); // a loyalty visit (FLAG_LOYALTY_V2)
    }
    try {
      if (promo.student) await Notification.create({ recipient: promo.student, title: "✅ Promo Code Used!", description: `Your promo code ${promo.code} was confirmed at ${promo.brandName}! You saved Rs. ${savedAmount}.`, type: "System", icon: "checkmark-circle" });
      await Notification.create({ recipient: brandId, title: "💰 Online order confirmed", description: `Order #${orderId} used promo code ${promo.code}. Savings: Rs. ${savedAmount}`, type: "System", icon: "cash-outline" });
    } catch (e) {
      console.error("[store orders] notification error:", e.message);
    }
    if (promo.student) {
      try {
        const { track } = require("./engagement");
        await track(promo.student, "deal_redeemed", { meta: { offerId: promo.offer?.toString(), savedAmount }, dedupeKey: `deal:${promo.student}:${promo._id}:${orderId}` });
      } catch (e) {
        console.error("[engagement] store order hook failed:", e.message);
      }
    }
    result.counted += 1;
    result.codes.push(promo.code);
  }
  return result;
}

/**
 * One order from a connected store. → { outcome, counted, codes, duplicate, event }
 *   test: kept as a test event (its own id space: "test:<id>"), the codes are only looked up (wouldMatch)
 *   not paid: kept (waiting / cancelled); a later update of the same order can count it
 *   paid: counted once per connection + order id (the event is claimed first, so two deliveries can't both count)
 */
async function record(conn, order, { test = false, now = new Date() } = {}) {
  if (!conn?._id || !order?.externalOrderId) throw new Error("record: a connection and an order id are needed");
  const brandId = conn.brand;
  const codes = order.codes.map((c) => c.code);
  await BrandStoreConnection.updateOne({ _id: conn._id }, { $set: { lastEventAt: now } });

  if (test) {
    const known = codes.length ? await PromoCode.find({ code: { $in: codes }, brand: brandId }).select("code status").lean() : [];
    const event = await StoreOrderEvent.findOneAndUpdate(
      { connection: conn._id, externalOrderId: `test:${order.externalOrderId}` },
      { $setOnInsert: { brand: brandId, platform: conn.platform }, $set: { test: true, outcome: "test", codes, subtotal: order.subtotal, total: order.total, discountTotal: order.discountTotal, currency: order.currency, paymentStatus: order.paymentStatus, orderCreatedAt: order.createdAt, raw: trimmed(order) }, $inc: { updates: 1 } },
      { upsert: true, returnDocument: 'after' }
    ).lean();
    return { outcome: "test", counted: 0, codes: [], wouldMatch: known.map((k) => ({ code: k.code, status: k.status })), duplicate: false, event };
  }

  const event = await StoreOrderEvent.findOneAndUpdate(
    { connection: conn._id, externalOrderId: order.externalOrderId },
    { $setOnInsert: { brand: brandId, platform: conn.platform, test: false }, $set: { codes, subtotal: order.subtotal, total: order.total, discountTotal: order.discountTotal, currency: order.currency, paymentStatus: order.paymentStatus, orderCreatedAt: order.createdAt, raw: trimmed(order) }, $inc: { updates: 1 } },
    { upsert: true, returnDocument: 'after' }
  ).lean();
  if (event.countedAt) {
    // cancelled / refunded after it counted: the sale is reversed (kept, marked, out of revenue)
    if (order.cancelled && !event.reversedAt) {
      const rev = await reverseOrder(conn, event, now);
      return { outcome: rev.reversed ? "reversed" : event.outcome, counted: 0, codes: [], reversed: rev.codes, duplicate: !rev.reversed, event: { ...event, outcome: rev.reversed ? "reversed" : event.outcome } };
    }
    return { outcome: event.outcome, counted: 0, codes: [], duplicate: true, event };
  }

  if (!order.paid) {
    const outcome = order.cancelled ? "cancelled" : "waiting";
    await StoreOrderEvent.updateOne({ _id: event._id, countedAt: null }, { $set: { outcome } });
    const held = order.cancelled ? await releaseCodes(conn, order) : await claimCodes(conn, order, now, { cod: !!order.cod });
    return { outcome, counted: 0, codes: [], claimed: held, duplicate: false, event: { ...event, outcome } };
  }

  const claimed = await StoreOrderEvent.findOneAndUpdate({ _id: event._id, countedAt: null }, { $set: { countedAt: now } }, { returnDocument: 'after' }).lean();
  if (!claimed) return { outcome: event.outcome, counted: 0, codes: [], duplicate: true, event };
  let out;
  try {
    out = await countCodes(brandId, order, { platform: conn.platform, connId: conn._id, now });
  } catch (err) {
    await StoreOrderEvent.updateOne({ _id: event._id }, { $set: { countedAt: null } }); // a later delivery tries again
    throw err;
  }
  const outcome = out.counted ? "counted" : "no_code";
  await StoreOrderEvent.updateOne({ _id: event._id }, { $set: { outcome, countedCodes: out.codes } });
  return { outcome, counted: out.counted, codes: out.codes, duplicate: false, event: { ...claimed, outcome, countedCodes: out.codes } };
}

/**
 * A counted order was cancelled or refunded: the event is marked reversed, each of its redemptions is marked
 * reversed (services/brandSales.js leaves reversed redemptions out of revenue), a loyalty visit it earned is reversed.
 * The code stays used (it was spent on that order). Once only (reversedAt). → { reversed, codes }
 */
async function reverseOrder(conn, event, now = new Date()) {
  const ev = await StoreOrderEvent.findOneAndUpdate({ _id: event._id, countedAt: { $ne: null }, reversedAt: null }, { $set: { reversedAt: now, outcome: "reversed" } }, { returnDocument: 'after' }).lean();
  if (!ev) return { reversed: false, codes: [] };
  const orderId = String(event.externalOrderId);
  const codes = [];
  for (const code of event.countedCodes || []) {
    const promo = await PromoCode.findOne({ code, brand: conn.brand }).select("_id offer code").lean();
    if (!promo?.offer) continue;
    const offer = await Offer.findById(promo.offer);
    const red = (offer?.redemptions || []).find((r) => String(r.promoCodeId) === String(promo._id) && String(r.externalOrderId || "") === orderId && !r.reversedAt);
    if (!red) continue;
    red.reversedAt = now;
    red.reversedReason = "store order cancelled or refunded";
    await offer.save();
    codes.push(promo.code);
    try {
      await require("./loyalty").reverseRedemption({ redemptionId: String(red._id), reason: "store order cancelled or refunded", actor: null, source: "store" });
    } catch (e) {
      if (!["NOT_CREDITED", "NOT_COUNTED"].includes(e?.code)) console.error(`[store orders] loyalty reversal failed: ${e.message}`);
    }
  }
  console.log(`[store orders] order ${orderId} reversed (${codes.length} redemption${codes.length === 1 ? "" : "s"})`);
  return { reversed: true, codes };
}

/**
 * an unpaid order holds its codes (so the same code can't be used on another order before this one is paid):
 * 48 hours, a COD order 7 days
 */
async function claimCodes(conn, order, now = new Date(), { cod = false } = {}) {
  const held = [];
  const orderId = String(order.externalOrderId);
  for (const line of order.codes) {
    const r = await PromoCode.updateOne(
      {
        code: line.code, brand: conn.brand, status: "active",
        $or: [
          { "storeClaim.orderId": { $exists: false } },
          { "storeClaim.orderId": null },
          { "storeClaim.orderId": orderId, "storeClaim.connection": conn._id },
          { "storeClaim.cod": { $ne: true }, "storeClaim.at": { $lt: new Date(now.getTime() - CLAIM_MS) } },
          { "storeClaim.at": { $lt: new Date(now.getTime() - COD_CLAIM_MS) } },
        ],
      },
      { $set: { storeClaim: { orderId, connection: conn._id, at: now, cod } } }
    );
    if (r.matchedCount || r.n) held.push(line.code);
  }
  return held;
}
/** a cancelled / refunded order lets its codes go again */
async function releaseCodes(conn, order) {
  await PromoCode.updateMany({ brand: conn.brand, status: "active", "storeClaim.orderId": String(order.externalOrderId), "storeClaim.connection": conn._id }, { $unset: { storeClaim: "" } });
  return [];
}

/**
 * (older entry point, kept) a WooCommerce order for a brand. With the brand's connection the order goes through
 * record(); without one (older callers) the codes are counted directly (a used code is never counted twice).
 */
async function recordWooOrder(brandId, wooOrder, { conn = null } = {}) {
  const order = normalizeWoo(wooOrder);
  if (!order.paid) return { counted: 0, codes: [], ignored: "not paid" };
  const c = conn || (await BrandStoreConnection.findOne({ brand: brandId, platform: "woocommerce", status: { $in: ["connected", "error"] } }).select("_id brand platform").lean());
  if (c) {
    const r = await record(c, order);
    return { counted: r.counted, codes: r.codes, ...(r.duplicate ? { ignored: "already counted" } : {}) };
  }
  return countCodes(brandId, order, { platform: "woocommerce" });
}

module.exports = { record, countCodes, recordWooOrder, reverseOrder, normalizeWoo, normalizeShopify, normalizeCustom, trimmed, heldByOther, claimCodes, PAID, MAX_AMOUNT, CLAIM_MS, COD_CLAIM_MS };
