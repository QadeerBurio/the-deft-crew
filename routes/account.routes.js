// routes/account.routes.js (feat/account-suspension)
// What a suspended account may still do from the suspended screen (app, brand portal, employer portal). Signed-in;
// a suspended account gets through here (middleware/auth.middleware.js allowLocked), every other route answers it
// 403 ACCOUNT_SUSPENDED. Deleting the account is DELETE /api/auth/delete-account (already allowed).
//   GET  /api/account/suspension   { suspended: false } or { suspended: true, until, untilText (Karachi), permanent,
//                                  reasonCode, reason, message, appeal: { status, text, reply, at, reviewedAt } | null }
//   POST /api/account/appeal       { text } (10–1000 characters) → the appeal; one open appeal at a time (409)
// Never the admin's note or id.
const express = require("express");
const auth = require("../middleware/auth.middleware");
const AccountAppeal = require("../models/AccountAppeal");
const User = require("../models/User");
const accountStatus = require("../services/accountStatus");

const router = express.Router();
const SCREEN = { headers: { "x-tdc-suspension": "1" } }; // the screen's fields, whatever the client sent
const fail = (res, status, code, message) => res.status(status).json({ code, message, error: message });
const handle = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (err) {
    console.error("[account]", err?.message || err);
    fail(res, 500, "SERVER_ERROR", "Something went wrong. Please try again.");
  }
};
const signedIn = (req, res, next) => (req.isGuest || !req.user?._id ? fail(res, 401, "SIGNED_OUT", "Sign in to continue.") : next());

const appealOut = (a) => (a ? { id: String(a._id), status: a.status, text: a.text, reply: a.status === "open" ? "" : a.reply || "", at: a.createdAt, reviewedAt: a.reviewedAt || null } : null);

router.get("/suspension", auth.allowLocked, signedIn, handle(async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!req.suspension) return res.json({ suspended: false });
  const latest = await AccountAppeal.findOne({ user: req.user._id }).sort({ createdAt: -1 }).lean();
  // only an appeal about this suspension counts (one about an earlier one is history)
  const me = await User.findById(req.user._id).select("+suspension").lean();
  const at = me?.suspension?.at ? new Date(me.suspension.at) : null;
  const current = latest && (!at || !latest.suspensionAt || +new Date(latest.suspensionAt) === +at) ? latest : null;
  const body = accountStatus.lockBody(req.suspension, SCREEN);
  res.json({ ...body, appeal: appealOut(current), canAppeal: !current || current.status !== "open" && current.status !== "kept" });
}));

router.post("/appeal", auth.allowLocked, signedIn, handle(async (req, res) => {
  if (!req.suspension) return fail(res, 409, "NOT_SUSPENDED", "Your account isn't suspended.");
  const text = String(req.body?.text || "").trim();
  if (text.length < 10) return fail(res, 400, "TEXT_REQUIRED", "Tell us why in at least 10 characters.");
  if (text.length > 1000) return fail(res, 400, "TEXT_TOO_LONG", "Keep it under 1000 characters.");
  const me = await User.findById(req.user._id).select("role +suspension").lean();
  const suspensionAt = me?.suspension?.at || null;
  if (await AccountAppeal.exists({ user: req.user._id, status: "open" })) return fail(res, 409, "APPEAL_OPEN", "Your appeal is waiting for review. We'll reply soon.");
  // one appeal per suspension: after a "keep" the answer stands until the suspension changes
  if (suspensionAt && await AccountAppeal.exists({ user: req.user._id, status: "kept", suspensionAt })) return fail(res, 409, "APPEAL_DECIDED", "Your appeal was already reviewed.");
  let row;
  try {
    row = await AccountAppeal.create({ user: req.user._id, role: me?.role || "", suspensionAt, text });
  } catch (err) {
    if (err?.code === 11000) return fail(res, 409, "APPEAL_OPEN", "Your appeal is waiting for review. We'll reply soon.");
    throw err;
  }
  res.status(201).json({ appeal: appealOut(row.toObject ? row.toObject() : row) });
}));

module.exports = router;
