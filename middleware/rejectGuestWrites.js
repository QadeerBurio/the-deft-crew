// middleware/rejectGuestWrites.js
// A signed-out caller can't change anything: every POST / PUT / PATCH / DELETE under /api from a guest gets 401
// SIGN_IN_REQUIRED, unless the route is public on purpose (ALLOW below). Reads (GET / HEAD / OPTIONS) are untouched.
// A guest is what middleware/auth.middleware.js lets through as one: no Authorization header, "Bearer" with an empty,
// "undefined" or "null" token, or the app's guest token. A request with a real token goes on to the route's own checks
// (a bad token is still answered there).
// Before this, 129 of the server's 293 write routes answered signed-out callers past their sign-in middleware (most
// then failed on the guest id; a few, like sending a notification, didn't). tests/reject-guest-writes checks every
// write route the server mounts.
// GUEST_WRITES_GUARD=off switches it off (emergency only; a Railway variable, applies after the restart).
const ALLOW = [
  // signing up and in, codes and password reset
  ["POST", /^\/auth\/(signup|login|signup\/verify-otp|signup\/resend-otp|forgot-password|resend-otp|verify-otp|reset-password)\/?$/i],
  // deleting an account from gettdc.pk/delete-account, signed out (feat/delete-account, Google Play's account deletion
  // link): a code by e-mail, then the code + "delete my account" (5 an hour per address and per e-mail; the e-mailed code
  // is the permission): routes/auth.routes.js
  ["POST", /^\/auth\/delete-account\/(request-code|confirm)\/?$/i],
  // an admin's sign-in code (Phase A, adminSessionsV1) and accepting an admin invitation
  ["POST", /^\/auth\/admin\/(verify-code|accept-invite)\/?$/i],
  // store webhooks: each checks its own signature or secret
  ["POST", /^\/webhooks\/woocommerce\/[^/]+\/?$/i],
  ["POST", /^\/webhooks\/confirm\/?$/i],
  ["POST", /^\/webhooks\/shopify\/confirm\/?$/i],
  ["POST", /^\/brand\/store\/woocommerce\/callback\/?$/i], // WooCommerce sends the store's keys here after the brand approves
  // the tdc Shopify app, server to server: each checks X-API-KEY (routes/shopifyApp.routes.js verifyApiKey)
  ["POST", /^\/shopify-app\/(link-shop|link-shop\/start|discount|order-webhook|uninstalled|compliance)\/?$/i], // (feat/store-connect: uninstalled and compliance, forwarded by the app)
  // feat/store-connect: the signed order API (a custom website, the WooCommerce plugin): HMAC with the connection's secret
  ["POST", /^\/v1\/store\/orders\/?$/i],
  // the app at launch, before sign-in: which build it is (no user data), and app-open style events (a no-op for guests)
  ["POST", /^\/app\/meta-build\/?$/i],
  // feat/app-growth: the first open of an install (anonymous: random install id, platform, app version; rate limited)
  ["POST", /^\/app\/first-open\/?$/i],
  // an invite link was opened (the invite page, from the visitor's browser; rate limited per address, a salted hash
  // stored, never the address): routes/invites.routes.js. Refused here until fix/referral-count, so no click was logged.
  ["POST", /^\/invites\/[A-Za-z0-9]{1,32}\/open\/?$/i],
  ["POST", /^\/analytics\/public-chat\/?$/i],
  ["POST", /^\/engagement\/events\/?$/i],
  // fix/organizer-apply-guest: the Events portal sign-up (gettdc.pk/signup, portal type Events) creates the account
  // and the application signed out (5 a minute per address, routes/organizer.routes.js applyLimit); an invited
  // manager / check-in staff member without an account makes one from the invitation link (same limit, the invite
  // token is the permission). Refused here until this fix: "Sign in to do this."
  ["POST", /^\/organizer\/apply\/?$/i],
  ["POST", /^\/organizer\/invites\/[A-Za-z0-9_-]{1,128}\/signup\/?$/i],
  // the one-time links in the safety e-mail: the page's button posts back with no sign-in (the link's secret is the
  // permission; once, 7 days; logged; rate limited): routes/safetyActions.routes.js
  ["POST", /^\/safety\/action\/[A-Za-z0-9_-]{1,128}\/?$/i],
  // the daily streak warnings: a scheduled job with CRON_SECRET (or an admin)
  ["POST", /^\/engagement\/streak\/expiry-warnings\/send\/?$/i],
  // the chat service's knowledge search (read-only)
  ["POST", /^\/v1\/knowledge\/search\/?$/i],
  // feat/jobs-public-api: the jobs site (jobs.gettdc.pk, routes/jobsWeb.routes.js; flag jobsSiteV1): a student logs in
  // (loginGuard: per e-mail and per visitor address), logs out (clears the cookie), and anyone can report a job (5 an
  // hour per visitor, one per person per job). Each needs the jobs site's forwarder secret and Origin.
  ["POST", /^\/jobs-web\/(login|logout)\/?$/i],
  ["POST", /^\/jobs-web\/jobs\/[A-Za-z0-9]{1,32}\/report\/?$/i], // (the route checks the id)
  // the campus ambassador form on the website (gettdc.pk/ambassador): anyone, no account (5 an hour per address, a
  // hidden bot field, the form's rules; nothing about anyone in the answer): routes/crew.routes.js, kept for the admin
  // Crew Inbox and e-mailed to HR. Refused here until fix/web-application-guest, so the form fell back to the mail app.
  ["POST", /^\/crew\/web-applications\/?$/i],
];
const GUEST_TOKENS = new Set(["", "undefined", "null", "guest-token-2024"]);

function isGuest(req) {
  const h = req.headers?.authorization;
  if (!h) return true;
  const parts = String(h).split(" ");
  if (parts.length !== 2 || parts[0] !== "Bearer") return false; // a malformed header: the route's own 401
  return GUEST_TOKENS.has(parts[1].trim());
}

const allowed = (method, path) => ALLOW.some(([m, re]) => m === method && re.test(path));

// the jobs site signs students in with its own cookie (services/jobsWeb/session.js), only on /api/jobs-web: a valid one
// counts as signed in there (the route still checks the account)
const jobsWebCookie = (req) => /^\/jobs-web\//i.test(req.path) && !!require("../services/jobsWeb/session").fromCookie(req);

function rejectGuestWrites(req, res, next) {
  if (String(process.env.GUEST_WRITES_GUARD || "").toLowerCase() === "off") return next();
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  if (!isGuest(req)) return next();
  if (jobsWebCookie(req)) return next();
  if (allowed(req.method, req.path)) return next();
  return res.status(401).json({ code: "SIGN_IN_REQUIRED", message: "Sign in to do this." });
}

module.exports = rejectGuestWrites;
module.exports.ALLOW = ALLOW;
module.exports.isGuest = isGuest;
module.exports.allowed = allowed;
