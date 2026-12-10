// services/jobsWeb/session.js — signing in on the jobs site (jobs-portal: jobs.gettdc.pk, flag jobsSiteV1).
//
// The jobs site is a React app on Vercel. Its vercel.json / middleware forwards /api/* to this server, so the browser
// only ever talks to the jobs site's own address and the cookie below is first-party there (works on iPhone / Safari,
// on the Vercel preview and on jobs.gettdc.pk). Owner decision 10 Dec 2026 (option A).
//
//   cookie      tdc_jobs: httpOnly, Secure, SameSite=Lax, Path=/api/jobs-web, 30 days; no Domain (the jobs site's
//               own host only). Set by POST /api/jobs-web/login, cleared by POST /api/jobs-web/logout.
//   token       a JWT signed with a key derived from JWT_SECRET for this purpose only (HMAC "tdc-jobs-web"), so it is
//               never accepted as an app token: every other jwt.verify(…, JWT_SECRET) in the server refuses it, and
//               this module refuses app tokens. Students only; 30 days.
//   the forwarder  the site's middleware proves itself with JOBS_PROXY_SECRET (x-tdc-jobs-proxy; the same value in
//               Vercel and Railway, never in the repo) and passes the visitor's address (x-tdc-visitor-ip):
//               services/clientAddress.js. Every /api/jobs-web write needs it.
//   writes      also need an Origin of the jobs site (jobsOrigin) and the header x-tdc-jobs: 1, so another site can't
//               use the student's cookie (with SameSite=Lax it isn't even sent from elsewhere: a second lock).
//   the guard   middleware/rejectGuestWrites.js treats a request to /api/jobs-web with a valid cookie as signed in.
const crypto = require("crypto");
const jwt = require("jsonwebtoken");

const COOKIE = "tdc_jobs";
const COOKIE_PATH = "/api/jobs-web";
const DAYS = 30;
const AUDIENCE = "tdc-jobs-web";

// the jobs site's addresses: jobs.gettdc.pk, the Vercel project (jobs-portal) and its previews, and JOBS_SITE_ORIGINS
// (comma-separated, e.g. a staging site); localhost only outside Railway's production environment
const JOBS_BASE = ["https://jobs.gettdc.pk", "https://jobs-portal.vercel.app"];
const JOBS_PREVIEW = /^https:\/\/jobs-portal-[a-z0-9-]+-abdul-qadeers-projects-04dc2951\.vercel\.app$/;
const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d{2,5})?$/;
const extraOrigins = () => String(process.env.JOBS_SITE_ORIGINS || "").split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);
const isProduction = () => String(process.env.RAILWAY_ENVIRONMENT_NAME || "").trim().toLowerCase() === "production" || String(process.env.NODE_ENV || "").trim().toLowerCase() === "production";

function jobsOrigin(origin) {
  const o = String(origin || "").trim().replace(/\/+$/, "");
  if (!o) return false;
  if (JOBS_BASE.includes(o) || JOBS_PREVIEW.test(o) || extraOrigins().includes(o)) return true;
  return LOCAL.test(o) && !isProduction();
}

const key = () => {
  const s = String(process.env.JWT_SECRET || "");
  if (!s) throw new Error("JWT_SECRET is not set");
  return crypto.createHmac("sha256", s).update("tdc-jobs-web").digest("hex");
};

/** a 30-day jobs-site token for a student */
function sign(user) {
  return jwt.sign({ id: String(user._id || user.id), role: "student" }, key(), { expiresIn: `${DAYS}d`, audience: AUDIENCE });
}

/** { id } from a jobs-site token, or null (expired, wrong key, an app token, anything else) */
function verify(token) {
  if (!token) return null;
  try {
    const d = jwt.verify(String(token), key(), { audience: AUDIENCE });
    return d && d.id && d.role === "student" ? { id: String(d.id) } : null;
  } catch {
    return null;
  }
}

/** the tdc_jobs cookie's value from the Cookie header (no cookie-parser in this server) */
function cookieToken(req) {
  const raw = String(req.headers?.cookie || "");
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() === COOKIE) {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return ""; }
    }
  }
  return "";
}

/** { id } of the student the cookie belongs to (signature and expiry only; the account is checked by the route) */
const fromCookie = (req) => verify(cookieToken(req));

const cookieAttrs = (maxAge) => [`Path=${COOKIE_PATH}`, "HttpOnly", "Secure", "SameSite=Lax", `Max-Age=${maxAge}`];
function setCookie(res, token) {
  res.setHeader("Set-Cookie", [`${COOKIE}=${encodeURIComponent(token)}`, ...cookieAttrs(DAYS * 86400)].join("; "));
}
function clearCookie(res) {
  res.setHeader("Set-Cookie", [`${COOKIE}=`, ...cookieAttrs(0)].join("; "));
}

module.exports = { COOKIE, COOKIE_PATH, DAYS, AUDIENCE, sign, verify, cookieToken, fromCookie, setCookie, clearCookie, jobsOrigin, JOBS_BASE, JOBS_PREVIEW };
