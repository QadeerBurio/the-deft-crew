// routes/invites.routes.js
// P1-2: the invite page (go.gettdc.pk/i/<CODE>, a static page in the portal) reports each open here. No sign-in.
//   POST /api/invites/:code/open { channel? }   channel: wa | ig | tt | copy | image | direct (anything else: unknown)
//   → { valid: true, firstName } when the code belongs to a student, else { valid: false }
//   GET  /api/invites/:code/qr.svg              the QR code of the invite link (the page shows it on a computer)
// A valid open is written to ReferralClick (code, referrer, channel, platform from the user agent, the user agent,
// and a salted hash of the address, never the address itself); clicks are kept 90 days (models/ReferralClick.js).
// For Android the portal reports the open itself before redirecting to the Play Store (edu-boost middleware.js): it
// proves itself with PORTAL_PROXY_SECRET and passes the visitor's address (services/clientAddress.js), so the limit
// and the hash are the visitor's, not Vercel's. At most 60 opens per address per 10 minutes (429), so the log can't be
// flooded and codes can't be tried in bulk. Nothing about the visitor is returned except whether the code is real.
const express = require("express");
const crypto = require("crypto");
const { rateLimit } = require("express-rate-limit");
const User = require("../models/User");
const ReferralClick = require("../models/ReferralClick");
const { visitorAddress } = require("../services/clientAddress");

const router = express.Router();
const CHANNELS = new Set(["wa", "ig", "tt", "copy", "image", "direct"]);
const CODE = /^[A-Z0-9]{4,12}$/;
const INVITE_ORIGIN = "https://go.gettdc.pk";
const firstName = (name) => String(name || "").trim().split(/\s+/)[0] || "";
// a salted, shortened hash: counts repeat opens from one address without keeping the address
const ipHash = (ip) => crypto.createHash("sha256").update(`${process.env.INVITE_IP_SALT || process.env.JWT_SECRET || "tdc-invites"}:${ip}`).digest("hex").slice(0, 32);

const limit = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: () => Math.max(1, Number(process.env.RATE_LIMIT_INVITE_OPEN_MAX) || 60),
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: (req) => `invite-open:${visitorAddress(req)}`,
  validate: false,
  handler: (req, res) => res.status(429).json({ valid: false, code: "RATE_LIMITED" }),
});

// GET /api/invites/config → { enabled }: may a signed-out phone show the invite features (the "paste invite code"
// button at signup)? growthV2 as for nobody in particular: on only when FLAG_GROWTH_V2 is "on" for everyone (per-account
// rules can't apply before sign-in). Kept apart from GET /api/app/flags, whose reply stays exactly as before.
// (iPhones show "paste invite code" without asking since fix/invite-links.)
router.get("/config", require("../middleware/publicLimit")("invites-config", "RATE_LIMIT_PUBLIC_CONFIG_MAX", 120), (req, res) => { // r8: public, per address
  res.set("Cache-Control", "public, max-age=60");
  res.json({ enabled: require("../config/featureFlags").isEnabled("growthV2", null) });
});

// GET /api/invites/:code/qr.svg: the invite link as a QR code, for a visitor on a computer (scan it with the phone).
// Only the link for a code-shaped CODE (nothing is looked up, nothing stored); cached a day.
router.get("/:code/qr.svg", require("../middleware/publicLimit")("invites-qr", "RATE_LIMIT_INVITE_QR_MAX", 120), async (req, res) => {
  const code = String(req.params.code || "").trim().toUpperCase();
  if (!CODE.test(code)) return res.status(404).type("text/plain").send("not an invite code");
  try {
    const svg = await require("qrcode").toString(`${INVITE_ORIGIN}/i/${code}?c=copy`, { type: "svg", margin: 1, errorCorrectionLevel: "M", color: { dark: "#111111", light: "#FFFFFF" } });
    res.set("Cache-Control", "public, max-age=86400");
    res.type("image/svg+xml").send(svg);
  } catch (e) {
    console.error(`[invites] qr failed (${e.name})`);
    res.status(500).type("text/plain").send("qr failed");
  }
});

router.post("/:code/open", limit, async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const code = String(req.params.code || "").trim().toUpperCase();
    if (!CODE.test(code)) return res.json({ valid: false });
    const u = await User.findOne({ referralCode: code }).select("_id name role").lean();
    if (!u || (u.role && u.role !== "student")) return res.json({ valid: false });
    const raw = String(req.body?.channel || "").trim().toLowerCase();
    const userAgent = String(req.headers["user-agent"] || "").slice(0, 200);
    await ReferralClick.create({
      code,
      referrer: u._id,
      channel: CHANNELS.has(raw) ? raw : "unknown",
      platform: ReferralClick.platformOf(userAgent),
      userAgent,
      ip: ipHash(visitorAddress(req)),
      at: new Date(),
    });
    res.json({ valid: true, firstName: firstName(u.name) });
  } catch (e) {
    console.error(`[invites] open failed (${e.name})`);
    res.status(500).json({ valid: false });
  }
});

module.exports = router;
