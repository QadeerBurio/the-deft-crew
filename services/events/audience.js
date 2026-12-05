// services/events/audience.js — who may see an event (Phase 2: event audience + My Campus).
//
// An event is "public" (every student and guest, All Events) or "university" (My Campus: only students whose saved
// university resolves to the event's university). Events without the field — every older, admin and imported event —
// are public.
//
// A student's university is resolved on the server, against the university directory (models/University.js), and
// only by:
//   1. the stored id (User.university) of an APPROVED directory row (a row an admin merged into another is followed to
//      the row it was merged into), or
//   2. an EXACT name: the saved name (User.universityName, or the name of an unapproved row the id points to) equal to
//      exactly one approved university's name or one of its aliases, ignoring only case and repeated spaces.
// Never a partial / fuzzy match: "IBA" or "Karachi University" typed by a student does not open another university's
// events. Anything else = no matched university (the app asks the student to update their profile).
//
// Kept access (whatever the audience): the event's managers (an admin with events.manage, its creator, the organizer
// workspace that owns it) and a student who already has a registration for it (their ticket stays reachable).
const mongoose = require("mongoose");

const AUDIENCES = ["public", "university"];
/** the public part of the feed: public and older events (no audience field) */
const PUBLIC = { audience: { $ne: "university" } };
const isCampusEvent = (ev) => !!ev && ev.audience === "university";
const campusOf = (universityId) => ({ audience: "university", audienceUniversity: new mongoose.Types.ObjectId(String(universityId)) });

// exact, but not fussy about how it's written (fix/university-match-contact): case, spaces, "&" / "and", accents and
// punctuation don't matter ("Mehran University of Engineering and Technology" = "… Engineering & Technology",
// "Quaid-i-Azam" = "Quaid i Azam"); a shorter or different name still never matches
const norm = (s) => String(s || "").toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();
const isId = (v) => /^[a-f0-9]{24}$/i.test(String(v || ""));

/**
 * The matching rule itself, without the database (the server and the dry-run script share it):
 *   user      { university, universityName }
 *   byId(id)  → the directory row { _id, name, status, mergedInto } or null
 *   approved  [{ _id, name, aliases }] every approved row
 * → { id, name, how: "id" | "name" } or { id: null, typed } (typed: the name the student saved, for the report)
 */
function matchUniversity(user, byId, approved) {
  let typed = user?.universityName || "";
  if (user?.university && isId(user.university)) {
    let row = byId(String(user.university));
    for (let hops = 0; row && row.mergedInto && hops < 3; hops++) row = byId(String(row.mergedInto));
    if (row && row.status === "approved") return { id: String(row._id), name: row.name, how: "id" };
    if (row && !typed) typed = row.name || "";
  }
  const want = norm(typed);
  if (!want) return { id: null, typed: "" };
  const hits = approved.filter((u) => norm(u.name) === want || (u.aliases || []).some((a) => norm(a) === want));
  return hits.length === 1 ? { id: String(hits[0]._id), name: hits[0].name, how: "name" } : { id: null, typed: typed.trim() };
}

/** { id, name } of the approved directory university this student belongs to, or null */
async function resolveStudentUniversity(userId) {
  if (!isId(userId)) return null;
  const User = mongoose.models.User || require("../../models/User");
  const University = mongoose.models.University || require("../../models/University");
  const user = await User.findById(userId).select("role university universityName").lean();
  if (!user || (user.role && user.role !== "student")) return null;
  const rows = new Map();
  const load = async (id) => { if (!rows.has(id)) rows.set(id, await University.findById(id).select("name status mergedInto").lean()); };
  // the id and up to three merges, loaded first (matchUniversity reads them synchronously)
  let next = user.university && isId(user.university) ? String(user.university) : null;
  for (let hops = 0; next && hops < 4; hops++) { await load(next); next = rows.get(next)?.mergedInto ? String(rows.get(next).mergedInto) : null; }
  const viaId = matchUniversity(user, (id) => rows.get(id) || null, []);
  if (viaId.id) return { id: viaId.id, name: viaId.name };
  if (!norm(viaId.typed || user.universityName)) return null;
  const approved = await University.find({ status: "approved" }).select("name aliases").lean();
  const m = matchUniversity(user, (id) => rows.get(id) || null, approved);
  return m.id ? { id: m.id, name: m.name } : null;
}

/** the signed-in student's university, once per request (null for guests, non-students and unmatched students) */
async function studentUniversity(req) {
  if (req._campusUniversity !== undefined) return req._campusUniversity;
  const uid = req.user?.id || req.user?._id || req.userId;
  req._campusUniversity = req.isGuest || !req.user || !isId(uid) ? null : await resolveStudentUniversity(String(uid)).catch(() => null);
  return req._campusUniversity;
}

/** filter for lists a signed-in student may read: public events, plus their own university's (search) */
async function visibleFilter(req) {
  const uni = await studentUniversity(req);
  return uni ? { $or: [PUBLIC, campusOf(uni.id)] } : PUBLIC;
}

/**
 * May this request see this (published or otherwise visible) event as far as its audience goes?
 * opts.manages(req, event) → the caller's own "manages the event" check (admin / creator).
 */
async function canSeeAudience(req, event, { manages } = {}) {
  if (!isCampusEvent(event)) return true;
  if (req.isGuest || !req.user) return false;
  if (manages && manages(req, event)) return true;
  const uid = String(req.user?.id || req.user?._id || req.userId || "");
  if (!isId(uid)) return false;
  const { Event, Registration } = require("../../models/Event");
  if (await Registration.exists({ eventId: event._id, userId: uid })) return true;
  // the organizer workspace that owns it
  const owner = await Event.findById(event._id).select("+ownerMeta").lean();
  const wid = owner?.ownerMeta?.workspaceId;
  if (wid) {
    const OrganizerMembership = mongoose.models.OrganizerMembership || require("../../models/OrganizerMembership");
    if (await OrganizerMembership.exists({ workspaceId: wid, userId: uid })) return true;
  }
  const uni = await studentUniversity(req);
  return !!uni && String(event.audienceUniversity || "") === uni.id;
}

/**
 * Validate an audience from a form: { audience, universityId } → { audience, audienceUniversity, audienceUniversityName }
 * or throws { status: 400, message, field }. The university must be an approved directory row.
 */
async function cleanAudience(input = {}) {
  const audience = input.audience == null || input.audience === "" ? "public" : String(input.audience);
  if (!AUDIENCES.includes(audience)) throw Object.assign(new Error("Audience: public or university"), { status: 400, field: "audience" });
  if (audience === "public") return { audience: "public", audienceUniversity: null, audienceUniversityName: "" };
  const id = input.universityId || input.audienceUniversity;
  if (!isId(id)) throw Object.assign(new Error("Choose the university from the list"), { status: 400, field: "universityId" });
  const University = mongoose.models.University || require("../../models/University");
  const row = await University.findOne({ _id: id, status: "approved" }).select("name").lean();
  if (!row) throw Object.assign(new Error("Choose the university from the list"), { status: 400, field: "universityId" });
  return { audience: "university", audienceUniversity: row._id, audienceUniversityName: row.name };
}

/** did the audience change? (old / new: anything with audience + audienceUniversity) */
const audienceChanged = (a = {}, b = {}) =>
  (a.audience || "public") !== (b.audience || "public") ||
  ((b.audience || "public") === "university" && String(a.audienceUniversity || "") !== String(b.audienceUniversity || ""));

const LOCKED = "The audience can't change once students have registered.";

module.exports = { AUDIENCES, PUBLIC, isCampusEvent, campusOf, matchUniversity, resolveStudentUniversity, studentUniversity, visibleFilter, canSeeAudience, cleanAudience, audienceChanged, LOCKED, norm };
