// routes/brandRevenue.routes.js (feat/brand-revenue)
// A brand's revenue through tdc, for the brand portal (its own) and the admin portal (every brand, or one brand as the
// brand sees it). One service (services/brandRevenue.js), so the two always show the same numbers. Read only.
//   GET /api/brand-revenue/me                       the brand's own: totals, each source, branches, trend, transactions
//   GET /api/brand-revenue/me/export.csv            its transactions as CSV
//   GET /api/brand-revenue/admin/brands             admin (revenue.view): every brand, each source, 30-day trend
//   GET /api/brand-revenue/admin/brands/export.csv  that table as CSV
//   GET /api/brand-revenue/admin/brands/:brandId    admin: one brand, exactly the brand's view (?separate=1: combined
//                                                   bills shown as their separate records)
//   GET /api/brand-revenue/admin/brands/:brandId/export.csv
// Query: period=today|7d|30d|month|custom|all (Karachi days), from / to (YYYY-MM-DD, custom), branch (an id or "none"),
// source (offer|loyalty|surprise_box|reward: the table only), page, pageSize.
const express = require("express");
const mongoose = require("mongoose");
const auth = require("../middleware/auth.middleware");
const User = require("../models/User");
const revenue = require("../services/brandRevenue");

const router = express.Router();
const GENERIC_500 = "Something went wrong. Please try again.";

async function requireBrand(req, res, next) {
  if (req.isGuest) return res.status(401).json({ message: "Authentication required" });
  const user = await User.findById(req.userId).select("role").lean();
  if (!user || user.role !== "brand") return res.status(403).json({ message: "Brand access required" });
  next();
}
const requireRevenueAdmin = (label) => async (req, res, next) => {
  if (!(await require("../services/adminAccess").allowedFor(req.userId, "revenue.view", label))) return res.status(403).json({ message: "Only admins with revenue access" });
  next();
};
// a wrong period is the user's to fix (400), anything else is ours (500, never the error text)
const handle = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (err) {
    if (err instanceof TypeError) return res.status(400).json({ message: err.message });
    console.error("[brand-revenue]", err?.message || err);
    res.status(500).json({ message: GENERIC_500 });
  }
};
const csv = (res, name, text) => {
  res.set("Content-Type", "text/csv; charset=utf-8");
  res.set("Content-Disposition", `attachment; filename="${name}"`);
  res.set("Cache-Control", "no-store");
  res.send(`﻿${text}`);
};
const brandExists = async (id) => mongoose.isObjectIdOrHexString(id) && !!(await User.exists({ _id: id, role: "brand" }));

router.get("/me", auth, requireBrand, handle(async (req, res) => {
  res.json(await revenue.brandRevenue(req.userId, req.query));
}));
router.get("/me/export.csv", auth, requireBrand, handle(async (req, res) => {
  csv(res, "tdc-revenue.csv", revenue.toCsv(await revenue.brandRevenueRows(req.userId, req.query)));
}));

router.get("/admin/brands", auth, requireRevenueAdmin("GET /api/brand-revenue/admin/brands"), handle(async (req, res) => {
  res.json(await revenue.allBrandsRevenue(req.query));
}));
router.get("/admin/brands/export.csv", auth, requireRevenueAdmin("GET /api/brand-revenue/admin/brands/export.csv"), handle(async (req, res) => {
  const out = await revenue.allBrandsRevenue(req.query);
  const head = ["brand", "revenue (paid)", "sales before discount", "discount given", "transactions", "unique students", "without a bill", ...revenue.SOURCES.map((s) => `${s} revenue`)];
  const cell = (v) => { const t = v == null ? "" : String(v); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  const lines = out.brands.map((b) => [b.name, b.revenue, b.sales, b.discount, b.transactions, b.uniqueStudents, b.withoutBill, ...revenue.SOURCES.map((s) => b.bySource[s].revenue)]);
  lines.push(["all brands", out.totals.revenue, out.totals.sales, out.totals.discount, out.totals.transactions, out.totals.uniqueStudents, out.totals.withoutBill, ...revenue.SOURCES.map((s) => out.bySource[s].revenue)]);
  csv(res, "tdc-brands-revenue.csv", [head, ...lines].map((l) => l.map(cell).join(",")).join("\n"));
}));
router.get("/admin/brands/:brandId", auth, requireRevenueAdmin("GET /api/brand-revenue/admin/brands/:brandId"), handle(async (req, res) => {
  if (!(await brandExists(req.params.brandId))) return res.status(404).json({ message: "Brand not found" });
  res.json(await revenue.brandRevenue(req.params.brandId, req.query));
}));
router.get("/admin/brands/:brandId/export.csv", auth, requireRevenueAdmin("GET /api/brand-revenue/admin/brands/:brandId/export.csv"), handle(async (req, res) => {
  if (!(await brandExists(req.params.brandId))) return res.status(404).json({ message: "Brand not found" });
  csv(res, "tdc-brand-revenue.csv", revenue.toCsv(await revenue.brandRevenueRows(req.params.brandId, req.query)));
}));

// the admin routes' permission, registered like every admin route (middleware/adminAccess): the admin-route coverage
// check and FLAG_ADMIN_RBAC_ENFORCE both read it; requireRevenueAdmin above already checks the same permission
require("../middleware/adminAccess").applyPermissions(router, {
  "GET /admin/brands": "revenue.view",
  "GET /admin/brands/export.csv": "revenue.view",
  "GET /admin/brands/:brandId": "revenue.view",
  "GET /admin/brands/:brandId/export.csv": "revenue.view",
}, "brandRevenue.routes");

module.exports = router;
