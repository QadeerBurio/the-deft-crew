// middleware/adminAccount.js
// The admin gate for routers that look the account up (use after auth.middleware):
//   signed out / guest (no real account id) → 401 SIGN_IN_REQUIRED, before any database lookup
//   an account that isn't an admin           → 403
//   a lookup that fails                      → 500 with a generic message (the error goes to the log only)
// The route's own permission (applyPermissions) still applies after this.
const { isObjectIdOrHexString } = require("mongoose");
const User = require("../models/User");

const GENERIC_500 = "Something went wrong. Please try again.";

async function adminAccount(req, res, next) {
  const id = String(req.userId || "");
  if (req.isGuest || !isObjectIdOrHexString(id) || id.length !== 24) {
    return res.status(401).json({ code: "SIGN_IN_REQUIRED", message: "Sign in to do this." });
  }
  try {
    const user = await User.findById(id).select("role adminAccess").lean();
    if (!require("../services/adminAccess").isAdminAccount(user)) {
      return res.status(403).json({ message: "Access denied. Admins only." });
    }
    return next();
  } catch (err) {
    console.error("[adminAccount]", err?.message || err);
    return res.status(500).json({ message: GENERIC_500 });
  }
}

module.exports = adminAccount;
module.exports.GENERIC_500 = GENERIC_500;
