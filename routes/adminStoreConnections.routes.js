// routes/adminStoreConnections.routes.js — every brand's store connection (feat/store-connect). Admins only, logged.
//   GET  /api/admin/store-connections?platform=&status=&health=   the list (health: warning = connected, no order
//                                                                  event for 7 days)                 brands.view
//   GET  /api/admin/store-connections/:id/events                   the last 50 order events + refusals brands.view
//   POST /api/admin/store-connections/:id/disconnect               force disconnect                    brands.approve
// Never a key, secret or sealed value (services/storeConnect view()).
const express = require("express");
const auth = require("../middleware/auth.middleware");
const User = require("../models/User");
const BrandStoreConnection = require("../models/BrandStoreConnection");
const StoreOrderEvent = require("../models/StoreOrderEvent");
const sc = require("../services/storeConnect");

const router = express.Router();
const isId = (v) => /^[a-f0-9]{24}$/i.test(String(v || ""));
const fail = (res, status, message) => res.status(status).json({ success: false, message });

async function requireAdmin(req, res, next) {
  try {
    const u = await User.findById(req.userId).select("role").lean();
    if (!require("../services/adminAccess").isAdminAccount(u)) return fail(res, 403, "Admins only");
    next();
  } catch (err) {
    console.error("[admin-store]", err?.message);
    fail(res, 500, "Something went wrong");
  }
}
router.use(auth, requireAdmin);

router.get("/", async (req, res) => {
  try {
    const q = { status: { $ne: "disconnected" } };
    if (sc.PLATFORM_NAME[req.query.platform]) q.platform = req.query.platform;
    if (["pending", "connected", "error", "disconnected"].includes(req.query.status)) q.status = req.query.status;
    const conns = await BrandStoreConnection.find(q).sort({ updatedAt: -1 }).limit(500).lean();
    const brands = new Map((await User.find({ _id: { $in: conns.map((c) => c.brand) } }).select("brandName name email").lean()).map((b) => [String(b._id), b]));
    const now = new Date();
    let rows = conns.map((c) => {
      const b = brands.get(String(c.brand));
      return { ...sc.view(c, now), brand: { id: String(c.brand), name: b?.brandName || b?.name || "(deleted brand)" }, rejections: (c.rejections || []).length, disconnectedAt: c.disconnectedAt || null, disconnectedBy: c.disconnectedBy || "" };
    });
    if (["ok", "warning"].includes(req.query.health)) rows = rows.filter((r) => r.health === req.query.health);
    const counts = { total: rows.length, warning: rows.filter((r) => r.health === "warning").length, error: rows.filter((r) => r.status === "error").length };
    res.json({ success: true, connections: rows, counts });
  } catch (err) {
    console.error("[admin-store] list:", err.message);
    fail(res, 500, "Something went wrong");
  }
});

router.get("/:id/events", async (req, res) => {
  try {
    if (!isId(req.params.id)) return fail(res, 404, "Not found");
    const conn = await BrandStoreConnection.findById(req.params.id).lean();
    if (!conn) return fail(res, 404, "Not found");
    const events = await StoreOrderEvent.find({ connection: conn._id }).sort({ updatedAt: -1 }).limit(50).lean();
    res.json({
      success: true,
      connection: sc.view(conn),
      events: events.map((e) => ({ id: String(e._id), at: e.updatedAt || e.createdAt, orderId: String(e.externalOrderId).replace(/^test:/, ""), test: !!e.test, outcome: e.outcome, codes: e.codes || [], countedCodes: e.countedCodes || [], total: e.total, currency: e.currency || "", paymentStatus: e.paymentStatus || "", updates: e.updates || 1 })),
      rejections: (conn.rejections || []).slice().reverse(),
    });
  } catch (err) {
    console.error("[admin-store] events:", err.message);
    fail(res, 500, "Something went wrong");
  }
});

router.post("/:id/disconnect", async (req, res) => {
  try {
    if (!isId(req.params.id)) return fail(res, 404, "Not found");
    const conn = await BrandStoreConnection.findOne({ _id: req.params.id, status: { $ne: "disconnected" } });
    if (!conn) return fail(res, 404, "Not connected");
    const out = await sc.disconnect(conn, { by: "admin" });
    require("../services/adminActionLog").recordSafe({ admin: req.userId, action: "store.disconnect", targetType: "BrandStoreConnection", targetId: String(conn._id), before: { platform: conn.platform, status: conn.status, brand: String(conn.brand) }, after: { status: "disconnected" }, requestId: req.id });
    console.log(`[admin-store] ${req.userId} disconnected ${conn.platform} store of brand ${conn.brand}`);
    res.json({ success: true, ...out, message: "Disconnected. The brand can connect again from Store Connect." });
  } catch (err) {
    console.error("[admin-store] disconnect:", err.message);
    fail(res, 500, "Something went wrong");
  }
});

require("../middleware/adminAccess").applyPermissions(router, {
  "GET /": "brands.view",
  "GET /:id/events": "brands.view",
  "POST /:id/disconnect": "brands.approve",
}, "adminStoreConnections.routes.js");

module.exports = router;
