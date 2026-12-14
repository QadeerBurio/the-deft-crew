// routes/adminPush.routes.js — push targeting (flag pushTargeting, on for the admin account; off: 404 as if absent).
// Mounted at /api/admin/push. Every route needs an admin and the push.send permission (Phase A map below).
//   POST   /audience/count { filters, category? } → { total, reachable, reachableByProject, notReachable }
//                                                   (services/push/audience; at most 30 a minute per admin)
//   GET    /audiences                 saved audiences, newest first
//   POST   /audiences { name, filters }
//   GET    /audiences/:id
//   PUT    /audiences/:id { name?, filters? }
//   DELETE /audiences/:id
// Every change is recorded (domain events push.audience.created / .updated / .deleted: who, which, when). Counts only
// ever leave this file: no student is listed.
const express = require("express");
const mongoose = require("mongoose");
const { randomUUID } = require("node:crypto");
const auth = require("../middleware/auth.middleware");
const User = require("../models/User");
const PushAudience = require("../models/PushAudience");
const flags = require("../config/featureFlags");
const audience = require("../services/push/audience");
const { recordSafe } = require("../services/domainEvents");

const router = express.Router();
const isId = (v) => mongoose.isObjectIdOrHexString(v) && /^[a-f0-9]{24}$/i.test(String(v));
const notFound = (res) => res.status(404).json({ error: "Not found", message: "Not found" });
const fail = (res, err) => {
  if (err instanceof TypeError || err?.status === 400) return res.status(400).json({ error: err.message, message: err.message });
  console.error(`[admin push] (${err?.name})`);
  return res.status(500).json({ error: "Something went wrong", message: "Something went wrong" });
};

router.use(auth, async (req, res, next) => {
  try {
    const id = String(req.userId || "");
    if (!isId(id)) return res.status(403).json({ message: "Access denied. Admins only." });
    const user = await User.findById(id).select("role adminAccess");
    if (!require("../services/adminAccess").isAdminAccount(user)) return res.status(403).json({ message: "Access denied. Admins only." });
    next();
  } catch (err) { fail(res, err); }
});
// the flag, per route: after the admin check and the route's permission (Phase A), so a member without push.send gets
// the permission answer whether or not the flag is on
const flagOn = (req, res, next) => (flags.isEnabled("pushTargeting", { id: String(req.userId), role: "admin" }) ? next() : notFound(res));

const countLimit = require("express-rate-limit").rateLimit({
  windowMs: 60_000, limit: 30, keyGenerator: (req) => String(req.userId),
  standardHeaders: true, legacyHeaders: false,
  message: { message: "Too many audience counts. Try again in a minute." },
});

router.post("/audience/count", countLimit, flagOn, async (req, res) => {
  try {
    const filters = audience.clean(req.body?.filters || {});
    const category = req.body?.category ?? null;
    res.set("Cache-Control", "no-store").json(await audience.count(filters, { category }));
  } catch (err) { fail(res, err); }
});

const view = (a) => ({ _id: a._id, name: a.name, filters: a.filters || {}, createdBy: a.createdBy, updatedBy: a.updatedBy || null, createdAt: a.createdAt, updatedAt: a.updatedAt });
const nameOf = (raw) => {
  const name = String(raw ?? "").trim().replace(/\s+/g, " ");
  if (!name || name.length > 80) throw Object.assign(new TypeError("Give the audience a name (up to 80 characters)."), { status: 400 });
  return name;
};

router.get("/audiences", flagOn, async (req, res) => {
  try {
    const rows = await PushAudience.find({}).sort({ createdAt: -1 }).limit(200).lean();
    res.json({ items: rows.map(view) });
  } catch (err) { fail(res, err); }
});

router.post("/audiences", flagOn, async (req, res) => {
  try {
    const doc = await PushAudience.create({ name: nameOf(req.body?.name), filters: audience.clean(req.body?.filters || {}), createdBy: req.userId });
    await recordSafe("push.audience.created", String(doc._id), { actor: req.userId, subject: { kind: "PushAudience", id: doc._id } });
    res.status(201).json(view(doc.toObject()));
  } catch (err) { fail(res, err); }
});

router.get("/audiences/:id", flagOn, async (req, res) => {
  try {
    if (!isId(req.params.id)) return notFound(res);
    const a = await PushAudience.findById(req.params.id).lean();
    if (!a) return notFound(res);
    res.json(view(a));
  } catch (err) { fail(res, err); }
});

router.put("/audiences/:id", flagOn, async (req, res) => {
  try {
    if (!isId(req.params.id)) return notFound(res);
    const set = { updatedBy: req.userId };
    if (req.body?.name !== undefined) set.name = nameOf(req.body.name);
    if (req.body?.filters !== undefined) set.filters = audience.clean(req.body.filters);
    const a = await PushAudience.findOneAndUpdate({ _id: req.params.id }, { $set: set }, { returnDocument: "after" }).lean();
    if (!a) return notFound(res);
    await recordSafe("push.audience.updated", randomUUID(), { actor: req.userId, subject: { kind: "PushAudience", id: a._id } });
    res.json(view(a));
  } catch (err) { fail(res, err); }
});

router.delete("/audiences/:id", flagOn, async (req, res) => {
  try {
    if (!isId(req.params.id)) return notFound(res);
    const r = await PushAudience.deleteOne({ _id: req.params.id });
    if (!r.deletedCount) return notFound(res);
    await recordSafe("push.audience.deleted", String(req.params.id), { actor: req.userId, subject: { kind: "PushAudience", id: req.params.id } });
    res.json({ ok: true });
  } catch (err) { fail(res, err); }
});

// Phase A: the permission each admin route needs (middleware/adminAccess.js; shadow mode until adminRbacEnforce)
require("../middleware/adminAccess").applyPermissions(router, {
  "POST /audience/count": "push.send",
  "GET /audiences": "push.send",
  "POST /audiences": "push.send",
  "GET /audiences/:id": "push.send",
  "PUT /audiences/:id": "push.send",
  "DELETE /audiences/:id": "push.send",
}, "adminPush.routes.js");

module.exports = router;
