// services/featureGates.js (feat/university-rules): the server side of feature groups (utils/featureGroups.js): which
// request paths each group covers, and what a student whose group is switched off by a university rule gets back.
//   newer apps (they send X-TDC-Features: uni-rules)  403 { code: "FEATURE_OFF", group, message } (a friendly screen)
//   older apps (no header): a read gets an empty answer in the exact shape its screen reads (an empty list, or the
//   route's own 404 for one item), so the screen just looks empty; a write gets the same 403 (its error alert)
// Never gated (owner, 17 Dec 2026): reporting, blocking, admin pages, editing your own profile, deleting your own
// posts / comments / stories / confessions / listings / conversations / messages, uploads, the professional profile.
// The gate reads the sign-in token itself (no database read): the routers apply auth route by route, after it.
//   mount(prefix)                 express middleware for a router mounted at prefix (server.js)
//   classify(prefix, method, path) → { group, read } | null   (tests: every row below)
//   socketSendAllowed(...)        the chat socket's send_message: the sender's group (messages, or skillshare for a
//                                 match / inquiry chat) and, in a direct chat, whether the other student can get messages
const jwt = require("jsonwebtoken");
const rules = require("./universityRules");

const MESSAGE = "this isn't available for your campus yet";
const TARGET_OFF = "this student can't get messages right now";
const NOT_FOUND = "__404__";
// the { success, data, requestId } envelope some routers answer with (loyalty, Surprise Box, career)
const env = (data) => (req) => ({ success: true, data, requestId: req.id || null });
const JOBS_PAGE = { recommendations: [], total: 0, page: 1, totalPages: 0 };

// [method, path pattern (relative to the mount), group | null (never gated), empty answer for an older app's read]
const ROUTES = {
  "/api/social": [
    // never gated: safety, admin, your own profile, deleting your own content
    ["POST", /^\/posts\/report\/[^/]+$/, null], ["POST", /^\/posts\/comment\/[^/]+\/[^/]+\/report$/, null], ["POST", /^\/user\/report\/[^/]+$/, null],
    ["POST", /^\/user\/block\/[^/]+$/, null], ["POST", /^\/user\/unblock\/[^/]+$/, null], ["GET", /^\/user\/blocked$/, null],
    ["*", /^\/admin\//, null], ["PUT", /^\/profile\/update$/, null],
    ["DELETE", /^\/posts\/[^/]+$/, null], ["DELETE", /^\/posts\/comment\/[^/]+\/[^/]+$/, null], ["DELETE", /^\/confessions\/[^/]+$/, null],
    ["DELETE", /^\/confessions\/comment\/[^/]+\/[^/]+$/, null], ["DELETE", /^\/stories\/[^/]+$/, null],
    ["DELETE", /^\/conversations\/[^/]+$/, null], ["DELETE", /^\/messages\/[^/]+$/, null],
    ["POST", /^\/confessions\/[^/]+\/report$/, null], ["POST", /^\/confessions\/comment\/[^/]+\/[^/]+\/report$/, null],
    // messages (direct chats)
    ["GET", /^\/inbox$/, "messages", []], ["GET", /^\/messages\/[^/]+$/, "messages", []], ["GET", /^\/unread-count$/, "messages", { unreadCount: 0 }],
    ["POST", /^\/conversations\/get-or-create$/, "messages"], ["POST", /^\/conversations\/[^/]+\/(mute|archive)$/, "messages"],
    ["POST", /^\/messages\/mark-read\/[^/]+$/, "messages"], ["POST", /^\/notifications\/create-message-notif$/, "messages"],
    // social: reads
    ["GET", /^\/feed$/, "social", { posts: [], hasMore: false }], ["GET", /^\/profile\/[^/]+$/, "social", NOT_FOUND],
    ["GET", /^\/posts\/likes\/[^/]+$/, "social", { likes: [] }], ["GET", /^\/users\/mention-search$/, "social", { users: [] }],
    ["GET", /^\/posts\/[^/]+$/, "social", NOT_FOUND], ["GET", /^\/confessions\/my-confessions$/, "social", []],
    ["GET", /^\/confessions\/likes\/[^/]+$/, "social", { likes: [], count: 0 }], ["GET", /^\/confessions\/feed$/, "social", []],
    ["GET", /^\/confessions\/v2\/config$/, "social", NOT_FOUND], ["GET", /^\/confessions\/safety\/me$/, "social", NOT_FOUND],
    ["GET", /^\/stories$/, "social", []], ["GET", /^\/stories\/views\/[^/]+$/, "social", NOT_FOUND],
    ["GET", /^\/stories\/visibility-status\/[^/]+$/, "social", { canViewStories: false, relationshipStatus: "none", message: "" }],
    ["GET", /^\/users\/search$/, "social", { users: [], hasMore: false, total: 0, page: 1, limit: 20 }],
    ["GET", /^\/notifications$/, "social", []], ["GET", /^\/notifications\/unread-count$/, "social", { unreadCount: 0 }],
    ["GET", /^\/user\/connections\/[^/]+$/, "social", { connections: [], count: 0 }],
    // social: everything else under /api/social (posting, liking, comments, stories, confessions, connections, its notifications)
    ["*", /^\//, "social"],
  ],
  "/api/listings": [
    ["PATCH", /^\/[^/]+\/close$/, null], ["DELETE", /^\/[^/]+$/, null],
    ["GET", /^\/$/, "skillshare", []], ["GET", /^\/mine$/, "skillshare", { listings: [], pagination: { total: 0, page: 1, limit: 20, pages: 0 } }],
    ["GET", /^\/[^/]+\/suggested-matches$/, "skillshare", []], ["GET", /^\/[^/]+$/, "skillshare", NOT_FOUND],
    ["*", /^\//, "skillshare"],
  ],
  "/api/skill-offers": [
    ["PATCH", /^\/[^/]+\/withdraw$/, null],
    ["GET", /^\/listing\/[^/]+$/, "skillshare", { success: true, offers: [] }], ["GET", /^\/my-offers$/, "skillshare", { success: true, offers: [] }],
    ["*", /^\//, "skillshare"],
  ],
  "/api/inquiries": [
    ["GET", /^\/my-inquiries$/, "skillshare", { inquiries: [] }], ["GET", /^\/listing\/[^/]+\/user\/[^/]+$/, "skillshare", NOT_FOUND],
    ["*", /^\//, "skillshare"],
  ],
  "/api/chat": [
    ["*", /^\/upload(\/|$)/, null], // uploads: shared by every chat; sending is gated
    ["GET", /^\/my-matches$/, "skillshare", { success: true, matches: [] }], ["GET", /^\/match\/[^/]+$/, "skillshare", NOT_FOUND],
    ["GET", /^\/messages\/[^/]+$/, "skillshare", { success: true, messages: [], pagination: { page: 1, limit: 50, total: 0 } }],
    ["*", /^\//, "skillshare"],
  ],
  // ---------- phase 2 (owner, 17 Dec 2026) ----------
  "/api/offers": [
    ["GET", /^\/claimed$/, "discounts", []], ["GET", /^\/brand\/[^/]+$/, "discounts", []], ["GET", /^\/summary$/, "discounts", {}],
    ["GET", /^\/my-total-savings$/, "discounts", { totalSaved: 0, redemptionCount: 0 }], ["GET", /^\/my-redemptions$/, "discounts", { redemptions: [] }],
    ["GET", /^\/images\/all$/, "discounts", { success: true, count: 0, approvedBrandOffers: 0, offers: [] }], ["GET", /^\/brandss$/, "discounts", { success: true, count: 0, brands: [] }],
    ["GET", /^\/can-scan\/[^/]+$/, "discounts", { canScan: false, message: MESSAGE }],
    ["*", /^\//, "discounts"],
  ],
  "/api/brands": [
    ["GET", /^\/$/, "discounts", []], ["GET", /^\/cities$/, "discounts", { success: true, default: "All", total: 0, cities: [] }], ["GET", /^\/nearby$/, "discounts", []],
    ["GET", /^\/[^/]+\/offers$/, "discounts", []], ["GET", /^\/[^/]+\/offers\/details$/, "discounts", { success: true, offers: [], stats: {} }],
    ["GET", /^\/brand\/[^/]+$/, "discounts", { success: true, count: 0, branches: [] }],
    ["*", /^\//, "discounts"],
  ],
  "/api/branches": [["GET", /^\/brand\/[^/]+$/, "discounts", { success: true, count: 0, branches: [] }], ["*", /^\//, "discounts"]],
  "/api/promo-codes": [["GET", /^\/my-codes$/, "discounts", { success: true, count: 0, promoCodes: [] }], ["*", /^\//, "discounts"]],
  "/api/engagement": [ // only the rewards part: points, streaks and the daily drop are phase 3
    ["GET", /^\/rewards$/, "rewards", []], ["GET", /^\/rewards\/birthday$/, "rewards", { birthday: null }], ["GET", /^\/rewards\/my-redemptions$/, "rewards", []],
    ["PUT", /^\/rewards\/birthday$/, "rewards"], ["POST", /^\/rewards\/[^/]+\/redeem$/, "rewards"], ["POST", /^\/voucher-campaigns\/[^/]+\/claim$/, "rewards"],
    ["POST", /^\/rewards\/redemptions\/[^/]+\/(counter|gift)$/, "rewards"], ["POST", /^\/rewards\/gifts\/accept$/, "rewards"],
  ],
  "/api/loyalty": [
    ["GET", /^\/me\/credits$/, "loyalty", env({ enabled: false, credits: [] })], ["GET", /^\/me\/cards$/, "loyalty", env({ enabled: false, cards: [] })],
    ["GET", /^\/programs\/active$/, "loyalty", env({ enabled: false, programs: [] })],
    ["*", /^\//, "loyalty"],
  ],
  "/api/surplus": [
    ["GET", /^\/listings$/, "surpriseBox", env({ listings: [], city: null, scope: "all" })], ["GET", /^\/orders\/me$/, "surpriseBox", env([])],
    ["GET", /^\/support-cases\/me$/, "surpriseBox", env([])],
    ["*", /^\//, "surpriseBox"],
  ],
  "/api/events": [
    // never: a ticket a student already has, its dispute (money)
    ["GET", /^\/ticket\/[^/]+$/, null], ["GET", /^\/registrations\/[^/]+\/ticket$/, null], ["*", /^\/registrations\/[^/]+\/dispute$/, null],
    ["GET", /^\/feed$/, "events", { events: [], pagination: { total: 0, page: 1, pages: 0 } }], ["GET", /^\/latest$/, "events", []], ["GET", /^\/search$/, "events", []],
    ["GET", /^\/category\/[^/]+$/, "events", []], ["GET", /^\/provider\/[^/]+$/, "events", []], ["GET", /^\/my-registrations$/, "events", []],
    ["GET", /^\/my-registrations\/details$/, "events", []], ["GET", /^\/notifications$/, "events", []], ["GET", /^\/notifications\/unread\/count$/, "events", { count: 0 }],
    ["GET", /^\/categories$/, "events", { categories: [] }], ["GET", /^\/cities$/, "events", { cities: [] }],
    ["*", /^\//, "events"],
  ],
  "/api/jobs": [
    ["GET", /^\/all$/, "jobs", []], ["GET", /^\/my-applications$/, "jobs", []], ["GET", /^\/recommendations$/, "jobs", JOBS_PAGE],
    ["GET", /^\/recommendations\/top$/, "jobs", { recommendations: [], total: 0, hasResume: false }], ["GET", /^\/recommendations\/[^/]+$/, "jobs", JOBS_PAGE],
    ["GET", /^\/feed$/, "jobs", { jobs: [], total: 0, page: 1, totalPages: 0, hasResume: false }], ["GET", /^\/similar\/[^/]+$/, "jobs", { success: true, jobs: [], total: 0 }],
    ["GET", /^\/bookmarks$/, "jobs", { success: true, bookmarks: [], total: 0 }], ["GET", /^\/interviews\/upcoming$/, "jobs", []],
    ["GET", /^\/public\/all$/, "jobs", { jobs: [], total: 0, page: 1, totalPages: 0 }], ["GET", /^\/public\/tdc$/, "jobs", { jobs: [], total: 0, page: 1, totalPages: 0 }],
    ["GET", /^\/public\/cities$/, "jobs", { cities: [] }],
    ["GET", /^\/public\/filters$/, "jobs", { departments: [], categories: [], types: [], locations: [], locationTypes: [], experienceLevels: [] }],
    ["*", /^\//, "jobs"],
  ],
  "/api/career": [
    ["GET", /^\/applications\/me$/, "jobs", env({ enabled: false, applications: [] })], ["GET", /^\/outcomes\/me$/, "jobs", env({ enabled: false, outcomes: [] })],
    ["GET", /^\/resume\/versions$/, "jobs", env([])],
    ["*", /^\//, "jobs"],
  ],
  "/api/resume": [
    ["GET", /^\/$/, "resume", { success: true, data: [], creationsUsed: 0, maxCreations: 2 }], ["GET", /^\/primary$/, "resume", { success: true, data: null }],
    ["GET", /^\/templates\/hidden$/, "resume", { ok: true, data: { hidden: [] } }],
    ["*", /^\//, "resume"],
  ],
  "/api/admissions": [
    ["GET", /^\/$/, "scholarships", { success: true, items: [], total: 0, facets: { countries: [], levels: [] } }], ["GET", /^\/saved\/mine$/, "scholarships", { success: true, items: [] }],
    ["*", /^\//, "scholarships"],
  ],
  // path-level inside routers that must never be gated as a whole (owner, 17 Dec 2026): the scholarship list lives in the
  // admin router, applying in the auth router; every other path of both: never gated
  "/api/admin": [["GET", /^\/exchange\/all$/, "scholarships", []]],
  "/api/auth": [["POST", /^\/exchange\/(apply|track-external)$/, "scholarships"]],
  // ---------- phase 3 (owner, 17 Dec 2026) ----------
  "/api/traveler": [
    // never: a booking a student already has (view, cancel)
    ["GET", /^\/bookings$/, null], ["PUT", /^\/bookings\/[^/]+\/cancel$/, null],
    ["GET", /^\/packages$/, "travel", []], ["GET", /^\/savings$/, "travel", []], ["GET", /^\/history$/, "travel", []],
    ["POST", /^\/travel-prompt$/, "aiTravel"],
    ["*", /^\//, "travel"],
  ],
  "/api/bookings": [
    ["GET", /^\/my-bookings$/, null], ["PUT", /^\/cancel\/[^/]+$/, null], ["GET", /^\/[^/]+$/, null],
    ["POST", /^\/$/, "travel"],
  ],
  "/api/v1/travel": [["*", /^\//, "aiTravel"]],
  "/api/crew": [
    // never: anyone checking a credential, the student's own credential document
    ["GET", /^\/verify\/[^/]+$/, null], ["GET", /^\/credentials\/[^/]+\/pdf$/, null],
    ["GET", /^\/config$/, "crew", { applyInApp: false }], ["GET", /^\/daily-card$/, "crew", { success: true, data: { card: null } }],
    ["*", /^\//, "crew"], // other reads: 404, as these routes already answer while the ambassador programme is off
  ],
  "/api/membership": [["POST", /^\/request-upgrade$/, "membership"]],
  // points, streaks, the daily drop: no route is gated (display only; nothing stops counting): the app hides that UI
  "/api/v1/chat": [
    ["GET", /^\/sessions$/, "ai", { success: true, count: 0, data: [] }], ["GET", /^\/history\/[^/]+$/, "ai", { success: true, count: 0, data: [] }],
    ["GET", /^\/suggestions$/, "ai", { success: true, data: [] }],
    ["*", /^\//, "ai"],
  ],
};
const PREFIXES = Object.keys(ROUTES);

function classify(prefix, method, path) {
  const table = ROUTES[prefix];
  if (!table) return null;
  const m = String(method || "GET").toUpperCase();
  const p = path && path !== "" ? path : "/";
  for (const [meth, re, group, empty] of table) {
    // a read with no listed answer: the route's own "not found" (older screens already handle it)
    if ((meth === "*" || meth === m) && re.test(p)) return group ? { group, read: m === "GET", empty: m === "GET" ? (empty === undefined ? NOT_FOUND : empty) : undefined } : null;
  }
  return null;
}

/** the signed-in account id from the bearer token, without a database read (null: guest / bad token: the route decides) */
function tokenUserId(req) {
  const h = req.headers?.authorization || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : "";
  if (!token || !process.env.JWT_SECRET) return null;
  try { const d = jwt.verify(token, process.env.JWT_SECRET); return d && d.id ? String(d.id) : null; } catch { return null; }
}
const newClient = (req) => /\buni-rules\b/.test(String(req.headers?.["x-tdc-features"] || ""));
const offBody = (group) => ({ success: false, code: "FEATURE_OFF", group, message: MESSAGE, error: MESSAGE });

function mount(prefix) {
  return function featureGate(req, res, next) {
    if (!rules.anyRules()) return next();
    const hit = classify(prefix, req.method, req.path);
    if (!hit) return next();
    const userId = tokenUserId(req);
    if (!userId) return next();
    if (!rules.groupOff(hit.group, userId)) return targetCheck(prefix, req, res, next);
    if (!newClient(req) && hit.read && hit.empty !== undefined) {
      if (hit.empty === NOT_FOUND) return res.status(404).json({ message: "Not found", error: "Not found" });
      return res.status(200).json(typeof hit.empty === "function" ? hit.empty(req) : hit.empty);
    }
    return res.status(403).json(offBody(hit.group));
  };
}

// starting a direct chat with a student whose messages are off: refused (nothing to read on their side)
function targetCheck(prefix, req, res, next) {
  if (prefix === "/api/social" && req.method === "POST" && req.path === "/conversations/get-or-create") {
    const to = req.body?.recipientId;
    if (to && rules.groupOff("messages", String(to))) return res.status(403).json({ success: false, code: "TARGET_OFF", message: TARGET_OFF, error: TARGET_OFF });
  }
  return next();
}

// ---------- the chat socket ----------
const kindCache = new Map(); // conversation id → "skillshare" | "messages" (a conversation never changes kind)
async function conversationGroup(conversationId) {
  const id = String(conversationId || "");
  if (kindCache.has(id)) return kindCache.get(id);
  const mongoose = require("mongoose");
  const Match = mongoose.models.Match || require("../models/Match");
  const Inquiry = mongoose.models.Inquiry || require("../models/Inquiry");
  let kind = "messages";
  if (/^[a-f0-9]{24}$/i.test(id) && ((await Match.exists({ conversationId: id })) || (await Inquiry.exists({ conversationId: id })))) kind = "skillshare";
  if (kindCache.size > 5000) kindCache.clear();
  kindCache.set(id, kind);
  return kind;
}
/** { ok } or { ok: false, code, message } for a socket send_message */
async function socketSendAllowed({ senderId, conversationId, participants = [] }) {
  if (!rules.anyRules()) return { ok: true };
  const sender = String(senderId || "");
  const others = participants.map(String).filter((p) => p && p !== sender);
  const needsCheck = ["messages", "skillshare"].some((g) => rules.groupOff(g, sender)) || others.some((o) => rules.groupOff("messages", o));
  if (!needsCheck) return { ok: true };
  const group = await conversationGroup(conversationId);
  if (rules.groupOff(group, sender)) return { ok: false, code: "FEATURE_OFF", group, message: MESSAGE };
  if (group === "messages" && others.some((o) => rules.groupOff("messages", o))) return { ok: false, code: "TARGET_OFF", message: TARGET_OFF };
  return { ok: true };
}

module.exports = { ROUTES, PREFIXES, MESSAGE, TARGET_OFF, NOT_FOUND, env, classify, mount, tokenUserId, newClient, socketSendAllowed, conversationGroup, _test: { kindCache } };
