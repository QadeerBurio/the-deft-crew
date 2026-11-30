// routes/appInstall.routes.js (feat/app-growth), mounted at /api/app:
//   POST /api/app/first-open  { installId, platform: ios|android, appVersion: "x.y.z" }
//        public (the app sends it at its very first open, before anyone signs in), once per install. Anonymous: a random
//        id the app made for itself, the platform and the app version; the server adds the Karachi day. No user, no
//        advertising ID, no device name, and the address isn't stored. 204 (a repeat for the same id changes nothing).
//        At most RATE_LIMIT_FIRST_OPEN_MAX (default 120) per address per hour: a campus network shares one address.
const express = require("express");
const { rateLimit } = require("express-rate-limit");
const AppInstall = require("../models/AppInstall");
const { clientIp } = require("../services/loginGuard");
const { dayKey } = require("../utils/karachiTime");

const router = express.Router();
const firstOpenLimit = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: () => Math.max(1, Number(process.env.RATE_LIMIT_FIRST_OPEN_MAX) || 120),
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: (req) => `first-open:${clientIp(req)}`,
  validate: false, // the key is our own (last X-Forwarded-For entry), not req.ip
  handler: (req, res) => res.status(429).json({ code: "RATE_LIMITED", message: "Too many reports" }),
});

const INSTALL_ID = /^[A-Za-z0-9-]{16,64}$/;
const VERSION = /^\d{1,3}\.\d{1,3}\.\d{1,3}$/;

router.post("/first-open", firstOpenLimit, async (req, res) => {
  try {
    const b = req.body || {};
    const installId = String(b.installId || "");
    const platform = String(b.platform || "");
    const appVersion = String(b.appVersion || "");
    if (!INSTALL_ID.test(installId) || !["ios", "android"].includes(platform) || (appVersion && !VERSION.test(appVersion))) {
      return res.status(400).json({ code: "INVALID_REPORT", message: "installId (16-64 letters, digits or -), platform (ios / android), appVersion (x.y.z)" });
    }
    const now = new Date();
    await AppInstall.updateOne(
      { installId },
      { $setOnInsert: { installId, platform, appVersion, day: dayKey(now), at: now } },
      { upsert: true }
    );
    res.status(204).end();
  } catch (err) {
    if (err?.code === 11000) return res.status(204).end(); // two first reports at once: the other one counted
    console.error("[first-open] report failed:", err.message);
    res.status(500).json({ code: "SERVER_ERROR", message: "Something went wrong" });
  }
});

module.exports = router;
