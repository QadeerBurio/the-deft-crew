// services/accountStatus.js
// Plan P0-6: is this account locked out? Used by middleware/auth.middleware.js (every signed-in request) and by
// routes/auth.routes.js (/login, /signup/verify-otp). Only while the server-only flag accountStatusEnforce is on
// (FLAG_ACCOUNT_STATUS_ENFORCE); off = accountStatus is ignored, exactly as before.
//   - "banned": locked out (shown as "permanently suspended"; new suspensions never write it)
//   - "suspended": locked out until suspensionExpiry; with no expiry, permanently (until an admin lifts it)
//   - "active", "deactivated", missing: not locked out ("deactivated" is not acted on here)
//   - admins are never locked out
// feat/account-suspension:
//   - dates in the message are Karachi time ("until 18 Dec 2026, 3:05 pm (Karachi time)")
//   - a client that sends `X-TDC-Suspension: 1` (the new app, portal and jobs site) gets 403 ACCOUNT_SUSPENDED with
//     until / untilText / permanent / reasonCode / reason, signs in to a "suspended" screen and may use only the
//     allowed routes (see ALLOWED). Every other client gets exactly the old answers (401 on requests, 403 on login),
//     so an older app still signs out and shows its sign-in alert.
//   - lockOfId keeps each account's status for 30 s (bust(id) clears it when an admin changes it)
// Keep lockOf / lockBody compatible: chat-service requires this file.
const flags = require("../config/featureFlags");

const KARACHI = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Karachi", day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", hourCycle: "h12" });
/** "18 Dec 2026, 3:05 pm" in Karachi time */
const karachiText = (d) => KARACHI.format(new Date(d)).replace(/\s?(am|pm|AM|PM)$/, (m) => m.toLowerCase()).replace(" at ", ", ");

// the reason codes an admin picks, in plain words for the account itself
const REASONS = Object.freeze({
  spam: "sending spam",
  fake_account: "a fake or duplicate account",
  code_misuse: "misusing discount codes",
  abuse: "abusive behaviour towards others",
  other: "breaking tdc's community rules",
});

/** { locked: false } or { locked: true, code, status, message, until, permanent, untilText, reasonCode, reason } */
function lockOf(user, now = new Date()) {
  if (!user) return { locked: false };
  if (!flags.isEnabled("accountStatusEnforce", { id: String(user._id || user.id || ""), role: user.role })) return { locked: false };
  if (require("./adminAccess").isAdminAccount(user)) return { locked: false }; // an admin account is never locked out (its admin access can be paused instead)
  const reasonCode = user.suspension?.code || null;
  const reason = String((reasonCode && REASONS[reasonCode]) || user.suspensionReason || "").slice(0, 200);
  if (user.accountStatus === "banned") {
    const message = "This account has been closed for breaking tdc's community rules.";
    return { locked: true, code: "ACCOUNT_BANNED", status: "banned", message, until: null, permanent: true, untilText: null, reasonCode, reason: reason || REASONS.other };
  }
  if (user.accountStatus === "suspended") {
    const until = user.suspensionExpiry ? new Date(user.suspensionExpiry) : null;
    if (until && !Number.isNaN(until.getTime()) && until <= now) return { locked: false }; // the suspension has ended
    const ok = until && !Number.isNaN(until.getTime());
    const untilText = ok ? `${karachiText(until)} (Karachi time)` : null;
    const message = `Your account is paused${ok ? ` until ${untilText}` : ""}${reason ? ` because: ${reason}` : ""}.`;
    return { locked: true, code: "ACCOUNT_SUSPENDED", status: "suspended", message, until: ok ? until : null, permanent: !ok, untilText, reasonCode, reason };
  }
  return { locked: false };
}

/** Where a student appeals (Railway SAFETY_APPEAL_EMAIL), or null when unset. */
const appealEmail = () => {
  const v = String(process.env.SAFETY_APPEAL_EMAIL || "").trim();
  return /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(v) ? v : null;
};

/** Does this request come from a client with the suspended screen (new app, portal, jobs site)? */
const wantsScreen = (req) => String(req?.get?.("x-tdc-suspension") || req?.headers?.["x-tdc-suspension"] || "").trim() === "1";

/**
 * The JSON body for a locked account. `message` and `error` both carry the sentence (older apps read either).
 * With `req` from a new client (wantsScreen): code ACCOUNT_SUSPENDED for a ban too, plus the screen's fields.
 */
function lockBody(lock, req = null) {
  const appeal = appealEmail();
  const base = { code: lock.code, accountStatus: lock.status, until: lock.until, message: lock.message, error: lock.message, ...(appeal ? { appealEmail: appeal } : {}) };
  if (!wantsScreen(req)) return base;
  return {
    ...base,
    code: "ACCOUNT_SUSPENDED",
    suspended: true,
    permanent: !!lock.permanent,
    untilText: lock.untilText || null,
    reasonCode: lock.reasonCode || null,
    reason: lock.reason || "",
  };
}

/** The status for a locked request: 403 for a new client, `legacy` (the old answer) for anyone else */
const lockStatus = (req, legacy) => (wantsScreen(req) ? 403 : legacy);

// ---- a short cache for lockOfId (route files' own sign-in, sockets) ----
const TTL_MS = 30_000;
const cache = new Map(); // id → { at, user }
const bust = (id) => { if (id == null) cache.clear(); else cache.delete(String(id)); };

/** For a route file's own sign-in that has only the token: the account is read only while the flag is configured */
async function lockOfId(userId, now = new Date()) {
  if (!flags.pilotConfigured("accountStatusEnforce")) return { locked: false };
  if (!/^[0-9a-f]{24}$/i.test(String(userId || ""))) return { locked: false };
  const key = String(userId);
  const hit = cache.get(key);
  let u;
  if (hit && Date.now() - hit.at < TTL_MS) u = hit.user;
  else {
    u = await require("../models/User").findById(userId).select("role accountStatus suspensionExpiry suspensionReason adminAccess +suspension").lean();
    if (u) delete u.suspension?.note;
    if (cache.size > 5000) cache.clear();
    cache.set(key, { at: Date.now(), user: u });
  }
  return lockOf(u, now);
}

module.exports = { lockOf, lockOfId, lockBody, lockStatus, wantsScreen, appealEmail, bust, karachiText, REASONS };
