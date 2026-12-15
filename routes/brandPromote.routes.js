// routes/brandPromote.routes.js — /api/brand/promote: "promote my offer" for brand accounts (push targeting phase 3,
// flag brandPromoteV1, per brand; off: 404 as if absent). Only the brand's own requests; counts only, never a student.
//   GET  /options       cities and universities to pick from, whether the brand may ask now (approved, active
//                       offers, the next date it may ask)
//   POST /count         { cities, universityIds } → { reachable | null, under: 50 | null }   (30 a minute)
//   POST /              { offerId, cities, universityIds, date: "YYYY-MM-DD" } → the request (one per 14 days)
//   GET  /              the brand's requests: status, decline reason, results (sent, opened, claims in 72 h)
//   POST /:id/cancel    a request still waiting
const express = require("express");
const auth = require("../middleware/auth.middleware");
const flags = require("../config/featureFlags");
const promote = require("../services/push/brandPromote");

const router = express.Router();
const notFound = (res) => res.status(404).json({ message: "Not found" });
const fail = (res, err) => {
  const s = err?.status;
  if (err instanceof TypeError || [400, 403, 404, 409, 429].includes(s)) return res.status(s || 400).json({ error: err.message, message: err.message });
  console.error(`[brand promote] (${err?.name || "Error"})`);
  return res.status(500).json({ error: "Something went wrong", message: "Something went wrong" });
};

router.use(auth, (req, res, next) => {
  if (req.isGuest || !req.userId) return notFound(res);
  if ((req.userRole || req.user?.role) !== "brand") return notFound(res);
  if (!flags.isEnabled("brandPromoteV1", { id: String(req.userId), role: "brand" })) return notFound(res);
  next();
});

router.get("/options", async (req, res) => {
  try {
    const [o, e] = await Promise.all([promote.options(), promote.eligibility(req.userId)]);
    res.set("Cache-Control", "no-store").json({ ...o, ...e, floor: promote.FLOOR });
  } catch (err) { fail(res, err); }
});

const countLimit = require("express-rate-limit").rateLimit({
  windowMs: 60_000, limit: 30, keyGenerator: (req) => String(req.userId),
  standardHeaders: true, legacyHeaders: false,
  message: { message: "Too many counts. Try again in a minute." },
});
router.post("/count", countLimit, async (req, res) => {
  try { res.set("Cache-Control", "no-store").json(await promote.count(req.body || {})); } catch (err) { fail(res, err); }
});

router.post("/", async (req, res) => {
  try { res.status(201).json(await promote.create(req.userId, req.body || {})); } catch (err) { fail(res, err); }
});

router.get("/", async (req, res) => {
  try { res.set("Cache-Control", "no-store").json({ items: await promote.listForBrand(req.userId) }); } catch (err) { fail(res, err); }
});

router.post("/:id/cancel", async (req, res) => {
  try { res.json(await promote.cancel(req.userId, req.params.id)); } catch (err) { fail(res, err); }
});

module.exports = router;
