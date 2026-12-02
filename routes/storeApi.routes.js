// routes/storeApi.routes.js — the signed order API for a brand's own website and the "tdc for WooCommerce" plugin
// (feat/store-connect). Mounted at /api/v1/store; no login: every request is signed with the connection's secret.
//   POST /api/v1/store/orders                 an order (idempotent on orderId); counted once, when paid
//   GET  /api/v1/store/codes/validate?code=[&orderId=]   is this one of the brand's usable tdc codes? (checkout)
//        A code an unpaid order holds (reported at checkout) is "in_use" for every other order.
// Headers: X-TDC-Key (public key), X-TDC-Timestamp (unix seconds; refused if more than 5 minutes off),
//          X-TDC-Signature = hex HMAC-SHA256(secret, "<timestamp>.<METHOD>.<path with query>.<raw body>")
// The first valid signed request turns a pending connection Connected. Test orders ("test": true) are kept, marked
// test, and never count. Rate limited per key (STORE_API_RATE_LIMIT a minute, default 120). STORE_CONNECT_ENABLED
// off (the kill switch) → 503.
const express = require("express");
const { rateLimit } = require("express-rate-limit");
const PromoCode = require("../models/PromoCode");
const BrandStoreConnection = require("../models/BrandStoreConnection");
const sc = require("../services/storeConnect");
const { record, normalizeCustom, heldByOther } = require("../services/storeOrders");

const router = express.Router();
const clientIp = (req) => String(req.headers["x-forwarded-for"] || "").split(",").pop().trim() || req.ip || "unknown";

const keyLimit = rateLimit({
  windowMs: 60 * 1000,
  limit: () => Math.max(1, Number(process.env.STORE_API_RATE_LIMIT) || 120),
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: (req) => `store-api:${/^tdc_pk_[a-f0-9]{32}$/.test(String(req.get("X-TDC-Key") || "")) ? req.get("X-TDC-Key") : clientIp(req)}`,
  validate: false,
  message: { success: false, message: "Too many requests for this key. Slow down and retry in a minute." },
});

function switchedOn(req, res, next) {
  if (!sc.killSwitchOn()) return res.status(503).json({ success: false, message: "The tdc store API is switched off right now" });
  next();
}

async function signed(req, res, next) {
  try {
    const v = await sc.verifySigned(req);
    if (!v.conn) return res.status(v.status).json({ success: false, message: `Not accepted: ${v.reason}` });
    req.storeConn = v.conn;
    next();
  } catch (err) {
    console.error("[store api] signature check failed:", err.message);
    res.status(500).json({ success: false, message: "Something went wrong. Try again." });
  }
}

async function markConnected(conn, now = new Date()) {
  if (conn.status === "pending") await BrandStoreConnection.updateOne({ _id: conn._id, status: "pending" }, { $set: { status: "connected", connectedAt: now, lastError: "" } });
}

router.post("/orders", keyLimit, switchedOn, signed, async (req, res) => {
  try {
    const conn = req.storeConn;
    const n = normalizeCustom(req.body);
    if (n.error) {
      await sc.noteRejection(conn._id, `invalid order: ${n.error}`);
      return res.status(400).json({ success: false, message: n.error });
    }
    await markConnected(conn);
    const out = await record(conn, n.order, { test: n.test });
    res.json({
      success: true,
      orderId: n.order.externalOrderId,
      test: n.test,
      outcome: out.outcome, // counted | waiting | no_code | cancelled | test
      counted: out.counted,
      codes: out.codes,
      claimed: out.claimed || [], // codes this unpaid order now holds
      duplicate: !!out.duplicate,
      ...(n.test ? { wouldMatch: out.wouldMatch } : {}),
    });
  } catch (err) {
    console.error("[store api] order failed:", err.message);
    res.status(500).json({ success: false, message: "The order couldn't be saved. Retry with the same orderId." });
  }
});

router.get("/codes/validate", keyLimit, switchedOn, signed, async (req, res) => {
  try {
    const conn = req.storeConn;
    const code = String(req.query.code || "").toUpperCase().trim();
    if (!/^[A-Z0-9_-]{1,40}$/.test(code)) return res.status(400).json({ success: false, message: "code is 1-40 letters, digits, _ or -" });
    await markConnected(conn);
    const p = await PromoCode.findOne({ code, brand: conn.brand }).select("code status discountPercentage expiresAt offer storeClaim").lean();
    const orderId = String(req.query.orderId || "");
    const now = new Date();
    let reason = "";
    if (!p || !p.offer) reason = "not_found";
    else if (p.status === "used") reason = "used";
    else if (p.status !== "active") reason = "not_active";
    else if (p.expiresAt && new Date(p.expiresAt) <= now) reason = "expired";
    else if (heldByOther(p, orderId, conn._id, now)) reason = "in_use";
    if (reason) return res.json({ success: true, valid: false, code, reason });
    res.json({ success: true, valid: true, code, discountPercent: p.discountPercentage, expiresAt: p.expiresAt || null, singleUse: true });
  } catch (err) {
    console.error("[store api] validate failed:", err.message);
    res.status(500).json({ success: false, message: "Something went wrong. Try again." });
  }
});

module.exports = router;
