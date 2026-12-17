// routes/campusRules.routes.js (feat/university-rules, phase 2): for an audience picker that names universities (a brand
// promoting an offer, an admin push campaign, an organizer's campus event): "N students here won't get this" when a
// university rule switches that feature off for them. Brands, employers, organizers and admins only; counts and
// university names only, never a student.
//   GET /api/campus-rules/excluded?group=discounts&universityIds=a,b → { group, label, students, universities: [{ id, name, students }] }
const express = require("express");
const auth = require("../middleware/auth.middleware");
const rules = require("../services/universityRules");

const router = express.Router();
const ROLES = ["brand", "employee", "organizer", "admin"];

router.get("/excluded", auth, async (req, res) => {
  try {
    if (req.isGuest || !ROLES.includes(req.userRole)) return res.status(403).json({ success: false, error: { code: "FORBIDDEN", message: "Not available for this account" } });
    res.set("Cache-Control", "private, no-store").json({ success: true, data: await rules.excluded({ group: String(req.query.group || ""), universityIds: req.query.universityIds }) });
  } catch (err) {
    if (err instanceof rules.RuleError) return res.status(err.status).json({ success: false, error: { code: err.code, message: err.message } });
    console.error(`[campus-rules] excluded (${err?.name})`);
    res.status(500).json({ success: false, error: { code: "SERVER_ERROR", message: "Something went wrong" } });
  }
});

// Phase A: the admin permission map (middleware/adminAccess.js). Counts only, and brands / employers / organizers use it
// too: the route checks access itself (inline), an admin needs no extra permission to see "N students won't get this"
require("../middleware/adminAccess").applyPermissions(router, {
  "GET /excluded": { inline: "features.manage" },
}, "campusRules.routes.js");

module.exports = router;
