// services/universityAdmin.js — the admin's university writes, shared by the portal's routes
// (routes/adminUniversities.routes.js) and scripts (scripts/university-map-apply.js), so both run the same code:
//   mergeAndLog(who, fromId, toId, action, reason)   every student / offer / confession moves, the old name becomes an
//                                                    alias (services/universities.merge), one AdminActionLog row
//   matchUnmatched(who, id, toId, { action, reason }) an unmatched typed name → an approved university (= merge)
//   addUnmatched(who, id, body)                       an unmatched typed name becomes an approved university as it is
// who: { admin: <admin user id>, requestId } from a route, or { actor: "script" } from a script (logged as "script").
// Errors carry { status, code } (the routes turn them into replies).
const University = require("../models/University");
// every model this path uses (services/universities looks User up by name; merge moves Offer / Confession; the log
// writes AdminActionLog): registered here, because a script runs without the server's startup that loads them all
require("../models/User");
require("../models/Offer");
require("../models/Confession");
require("../models/AdminActionLog");
const unis = require("./universities");
const log = require("./adminActionLog");

const err = (status, code, message) => Object.assign(new Error(message), { status, code });
const clean = (s, max = 150) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const cleanAliases = (a) => (Array.isArray(a) ? a : String(a || "").split(",")).map((x) => clean(x, 150)).filter(Boolean).slice(0, 60);
const FIELDS = ["name", "shortName", "city", "aliases", "status", "rejectReason", "mergedInto", "country", "officialDomains", "type"];
// feat/university-type: blank = not set
const TYPES = ["university", "college", "school"];
// "https://www.Unibo.it/admissions" → "unibo.it"; "www." dropped; anything that isn't a domain → refused
const cleanDomain = (d) => String(d || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "").replace(/\.$/, "");
function cleanDomains(list) {
  const out = [];
  for (const raw of (Array.isArray(list) ? list : String(list || "").split(/[\s,;]+/)).filter((x) => String(x).trim())) {
    const d = cleanDomain(raw);
    if (!/^([a-z0-9-]+\.)+[a-z]{2,}$/.test(d)) throw err(400, "DOMAIN_INVALID", `"${String(raw).slice(0, 60)}" isn't a web domain (e.g. unibo.it)`);
    if (!out.includes(d)) out.push(d);
  }
  return out.slice(0, 20);
}
const snap = (u) => (u ? log.pick(u.toObject ? u.toObject() : u, FIELDS) : null);
const isId = (v) => require("mongoose").Types.ObjectId.isValid(String(v || ""));

const audit = (who, action, u, before, after, reason = "") => log.record({
  ...(who.actor === "script" ? { actor: "script" } : { admin: who.admin }),
  action, targetType: "University", targetId: String(u._id), before, after, reason, requestId: who.requestId,
});

function applyFields(u, body) {
  if (body.name !== undefined) { const n = clean(body.name); if (n.length < 3) throw err(400, "NAME_REQUIRED", "Name is too short"); u.name = n; u.key = unis.keyOf(n); }
  if (body.shortName !== undefined) u.shortName = clean(body.shortName, 30);
  if (body.city !== undefined) u.city = clean(body.city, 80);
  if (body.aliases !== undefined) u.aliases = cleanAliases(body.aliases);
  if (body.country !== undefined) {
    const c = clean(body.country, 60).toUpperCase();
    if (c && !/^[A-Z]{2}$/.test(c)) throw err(400, "COUNTRY_INVALID", "Country must be a 2-letter code like IT (blank = Pakistan)");
    u.country = c === "PK" ? "" : c;
  }
  if (body.officialDomains !== undefined) u.officialDomains = cleanDomains(body.officialDomains);
  if (body.type !== undefined && body.type !== null) {
    const t = clean(body.type, 20).toLowerCase();
    if (t && !TYPES.includes(t)) throw err(400, "TYPE_INVALID", "Type must be university, college or school (blank = not set)");
    u.type = t;
  }
}
async function load(id) {
  if (!isId(id)) throw err(404, "NOT_FOUND", "University not found");
  const u = await University.findById(id);
  if (!u) throw err(404, "NOT_FOUND", "University not found");
  return u;
}

async function mergeAndLog(who, fromId, toId, action, reason = "") {
  const from = await load(fromId);
  const to = await load(toId);
  const before = { from: snap(from), to: snap(to) };
  const r = await unis.merge(from._id, to._id);
  await audit(who, action, from, before, { from: snap(await load(from._id)), to: snap(await load(to._id)), moved: r.moved }, reason);
  return r;
}

// the portal's "match to…": only an unmatched name, only into a university on the list
async function matchUnmatched(who, id, toId, { action = "university.match", reason = "" } = {}) {
  const u = await load(id);
  if (u.status) throw err(409, "NOT_UNMATCHED", "This name is already on the list");
  const to = await load(toId);
  if (to.status !== "approved") throw err(400, "TARGET_NOT_LISTED", "Match to a university that is on the list");
  return mergeAndLog(who, u._id, to._id, action, reason);
}

// the portal's "add as new": the unmatched name becomes an approved university (name / city as given)
async function addUnmatched(who, id, body = {}, { reason = "" } = {}) {
  const User = require("../models/User");
  const u = await load(id);
  if (u.status) throw err(409, "NOT_UNMATCHED", "This name is already on the list");
  const before = snap(u);
  applyFields(u, body || {});
  if (!u.city) throw err(400, "CITY_REQUIRED", "Add the city");
  u.status = "approved";
  u.source = u.source || "signup";
  if (!u.key) u.key = unis.keyOf(u.name);
  await u.save();
  await User.updateMany({ university: u._id }, { $set: { universityName: u.name } });
  await audit(who, "university.add_unmatched", u, before, snap(u), reason);
  unis.bust();
  return u;
}

module.exports = { FIELDS, TYPES, snap, applyFields, load, audit, mergeAndLog, matchUnmatched, addUnmatched, clean };
