// services/universityRules.js (feat/university-rules): features switched off for the students of some universities.
// Rules are made on the portal Features page (routes/adminFeatures.routes.js) and kept in models/UniversityRule.js.
// Everything a request needs is in memory, so checks stay synchronous: the active rules and, per rule, the ids of the
// students it covers. Rebuilt with the per-account feature rows (their loader calls load(): every 30 s, and at once on the
// server that saved a change).
//
// Who a rule covers: students only (a missing role is a student), matched the way events match them
// (services/events/audience.js matchUniversity): the stored university id (rows merged into a listed university
// count), or, for a student whose row isn't approved, an exact name / alias of a listed university. A student with no
// university, or one that doesn't match exactly, is never covered (owner, 17 Dec 2026).
//
//   load()                         rebuild the in-memory set (counts only in the log)
//   groupOff(group, userId)        is this group switched off for this student by a rule?
//   flagOff(flag, userId)          ... this flag (a rule on the flag, or on a group the flag belongs to)?
//   groupsFor(userId)              { social: true, messages: false, ... } true = available (for /api/app/flags/me)
//   hiddenAuthors(group)           ids whose existing content is hidden from others (rules with hideExisting)
//   pushAllowed(userId, type, data) false when the push's group is off for the student (never for NEVER_PUSH_TYPES)
//   coversUniversity(id)           does an active rule list this university (or a row merged into it)? (change lock)
//   list() / create() / remove() / preview()   the admin side: counts only, never a student's id or name
// Never logs an account id.
const mongoose = require("mongoose");
const UniversityRule = require("../models/UniversityRule");
const groups = require("../utils/featureGroups");
const { matchUniversity, norm } = require("./events/audience");

// phase 2 (owner, 17 Dec 2026): "allow": the feature is on ONLY for the students of the listed universities (a pilot);
// every other student (another university, or none) has it off. A "restrict" rule on the same feature still wins.
const EFFECTS = ["restrict", "allow"];
const isId = (v) => /^[a-f0-9]{24}$/i.test(String(v || ""));
const STUDENT_QUERY = { $or: [{ role: "student" }, { role: { $exists: false } }, { role: null }, { role: "" }] };

class RuleError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

// ---------- the in-memory set ----------
let rules = []; // [{ id, kind, key, universities: [id], hideExisting, students: Set }]
let byTarget = new Map(); // "group:social" | "flag:x" → Set of student ids (restrict)
let allowTarget = new Map(); // "group:x" | "flag:x" → Set of student ids allowed (allow rules; everyone else off)
let hidden = new Map(); // group → Set of student ids whose existing content is hidden
let hiddenOids = new Map(); // group → [ObjectId] (built once per refresh: a query never rebuilds 5,000 ids)
let ruleUniversities = new Set(); // every listed university (+ rows merged into one)

const models = () => ({
  User: mongoose.models.User || require("../models/User"),
  University: mongoose.models.University || require("../models/University"),
});

/** every directory row, once per build: { byId: Map, approved: [], chainEnd(id) } */
async function directory() {
  const { University } = models();
  const rows = await University.find({}).select("name status mergedInto aliases key").lean();
  const byId = new Map(rows.map((r) => [String(r._id), r]));
  const approved = rows.filter((r) => r.status === "approved");
  // where a row ends after its merges (at most 3 hops, as the event resolver)
  const chainEnd = (id) => {
    let row = byId.get(String(id));
    for (let hops = 0; row && row.mergedInto && hops < 3; hops++) row = byId.get(String(row.mergedInto));
    return row ? String(row._id) : null;
  };
  return { rows, byId, approved, chainEnd };
}

/** student id → approved university id, for every student a rule could reach (only when there are rules) */
async function resolveStudents(dir, wanted) {
  const { User } = models();
  const want = new Set(wanted);
  // rows whose merge chain ends at a listed university: their students match by id
  const viaId = dir.rows.filter((r) => want.has(dir.chainEnd(r._id)) && dir.byId.get(dir.chainEnd(r._id))?.status === "approved").map((r) => r._id);
  const out = new Map();
  if (viaId.length) {
    const found = await User.find({ ...STUDENT_QUERY, university: { $in: viaId } }).select("_id university").lean();
    for (const u of found) out.set(String(u._id), dir.chainEnd(u.university));
  }
  // students without an approved row: an exact name / alias of a listed university (the event resolver's second rule)
  const names = new Set();
  for (const id of want) { const r = dir.byId.get(id); if (r) { names.add(norm(r.name)); (r.aliases || []).forEach((a) => names.add(norm(a))); } }
  const notApproved = dir.rows.filter((r) => { const end = dir.byId.get(dir.chainEnd(r._id)); return !end || end.status !== "approved"; }).map((r) => r._id);
  const loose = await User.find({ ...STUDENT_QUERY, $and: [{ $or: [{ university: { $in: notApproved } }, { university: null }, { university: { $exists: false } }] }] })
    .select("_id university universityName").lean();
  for (const u of loose) {
    const typed = norm(u.universityName || dir.byId.get(String(u.university))?.name || "");
    if (!typed || !names.has(typed)) continue; // cheap pre-check; the resolver decides
    const m = matchUniversity(u, (id) => dir.byId.get(String(id)) || null, dir.approved);
    if (m.id && want.has(m.id)) out.set(String(u._id), m.id);
  }
  return out;
}

const targetKey = (kind, key) => `${kind}:${key}`;

function apply(built) {
  rules = built;
  byTarget = new Map();
  allowTarget = new Map();
  hidden = new Map();
  hiddenOids = new Map();
  ruleUniversities = new Set();
  for (const r of built) {
    const k = targetKey(r.kind, r.key);
    const into = r.effect === "allow" ? allowTarget : byTarget;
    if (!into.has(k)) into.set(k, new Set());
    for (const s of r.students) into.get(k).add(s);
    if (r.effect !== "allow" && r.kind === "group" && r.hideExisting && groups.GROUPS[r.key]?.content) {
      if (!hidden.has(r.key)) hidden.set(r.key, new Set());
      for (const s of r.students) hidden.get(r.key).add(s);
    }
    for (const u of r.coveredRows || r.universities) ruleUniversities.add(String(u));
  }
}

async function build() {
  const active = await UniversityRule.find({ active: true }).select("target universities hideExisting effect").lean();
  if (!active.length) return [];
  const dir = await directory();
  const all = new Set(active.flatMap((r) => (r.universities || []).map(String)));
  const resolved = await resolveStudents(dir, all);
  return active.map((r) => {
    const unis = new Set((r.universities || []).map(String));
    const students = new Set();
    for (const [sid, uid] of resolved) if (unis.has(uid)) students.add(sid);
    const coveredRows = dir.rows.filter((row) => unis.has(dir.chainEnd(row._id))).map((row) => String(row._id));
    return { id: String(r._id), kind: r.target.kind, key: r.target.key, effect: r.effect === "allow" ? "allow" : "restrict", universities: [...unis], coveredRows, hideExisting: r.effect !== "allow" && r.hideExisting !== false, students };
  });
}

let lastCounts = null;
async function load() {
  const built = await build();
  apply(built);
  const counts = `${built.length} rule(s), ${new Set(built.flatMap((r) => [...r.students])).size} student(s)`;
  if (counts !== lastCounts) { console.log(`[university-rules] ${counts}`); lastCounts = counts; }
  return { rules: built.length };
}

// ---------- the checks (synchronous) ----------
const has = (k, userId) => !!userId && !!byTarget.get(k)?.has(String(userId));
// an allow rule: off for a student outside its universities (never for brands, employers, admins: accountRoleOf)
const isStudent = (userId) => require("../config/featureFlags").accountRoleOf(String(userId)) === "student";
const outsideAllow = (k, userId) => !!userId && allowTarget.has(k) && !allowTarget.get(k).has(String(userId)) && isStudent(userId);
const groupOff = (group, userId) => has(targetKey("group", group), userId) || outsideAllow(targetKey("group", group), userId);
function flagOff(flag, userId) {
  if (!userId || groups.NEVER_FLAGS.includes(flag)) return false;
  if (has(targetKey("flag", flag), userId) || outsideAllow(targetKey("flag", flag), userId)) return true;
  return groups.groupsOfFlag(flag).some((g) => groupOff(g, userId));
}
const groupsFor = (userId) => Object.fromEntries(groups.GROUP_KEYS.map((g) => [g, !groupOff(g, userId)]));
const hiddenAuthors = (group) => [...(hidden.get(group) || [])];
const isHidden = (group, userId) => !!userId && !!hidden.get(group)?.has(String(userId));
function pushAllowed(userId, type, data) {
  // phase 3: "campaigns" switches off receiving every admin campaign, whatever its category
  if (String(type || "") === "campaign" && groups.isGroup("campaigns") && groupOff("campaigns", userId)) return false;
  const g = groups.groupOfPush(type, data);
  return !g || !groupOff(g, userId);
}
/** a query part keeping out the content of students whose campus hides it ({} when nobody: queries as before); never me */
function nin(group, field, meId) {
  const set = hidden.get(group);
  if (!set || !set.size) return {};
  if (!hiddenOids.has(group)) hiddenOids.set(group, [...set].map((id) => new mongoose.Types.ObjectId(id)));
  const all = hiddenOids.get(group);
  const me = String(meId || "");
  // my own content is never hidden from me (only then a filtered copy)
  const list = me && set.has(me) ? all.filter((o) => String(o) !== me) : all;
  return list.length ? { [field]: { $nin: list } } : {};
}
/** is this owner's content hidden from me by a campus rule? */
const hiddenFrom = (group, ownerId, meId) => !!ownerId && String(ownerId) !== String(meId || "") && isHidden(group, String(ownerId));
/**
 * For an audience picker (brand promote, push campaigns, event campus audience): how many students at these
 * universities have this group switched off by a rule (restrict, or outside an allow rule). Counts and names only.
 */
async function excluded({ group, universityIds }) {
  if (!groups.isGroup(group)) throw new RuleError(400, "BAD_GROUP", "Unknown feature group");
  const list = [...new Set((Array.isArray(universityIds) ? universityIds : String(universityIds || "").split(",")).map((x) => String(x).trim()).filter(isId))].slice(0, 100);
  const label = groups.GROUPS[group].label;
  if (!list.length || !anyRules()) return { group, label, students: 0, universities: [] };
  const dir = await directory();
  const resolved = await resolveStudents(dir, list);
  const per = new Map(list.map((id) => [id, 0]));
  for (const [sid, uid] of resolved) if (per.has(uid) && groupOff(group, sid)) per.set(uid, per.get(uid) + 1);
  const universities = list.map((id) => ({ id, name: dir.byId.get(id)?.name || "", students: per.get(id) })).filter((u) => u.students > 0);
  return { group, label, students: universities.reduce((s, u) => s + u.students, 0), universities };
}
const coversUniversity = (id) => !!id && ruleUniversities.has(String(id));
const anyRules = () => rules.length > 0;

// ---------- the admin side ----------
const reasonOf = (reason) => {
  const why = String(reason ?? "").trim();
  if (why.length < 3 || why.length > 500) throw new RuleError(400, "REASON", "A reason (3 to 500 characters) is required");
  return why;
};
function checkTarget(target) {
  const kind = target?.kind; const key = String(target?.key || "").trim();
  if (kind === "group") {
    if (!groups.isGroup(key)) throw new RuleError(400, "BAD_TARGET", "Pick a feature group");
    return { kind, key };
  }
  if (kind === "flag") {
    const flags = require("../config/featureFlags");
    if (!flags.FLAGS[key]?.grant) throw new RuleError(400, "BAD_TARGET", "Pick a feature from the list");
    if (groups.NEVER_FLAGS.includes(key)) throw new RuleError(400, "NEVER_BLOCKABLE", "This switch can't be set per university");
    if (!flags.FLAGS[key].grant.roles.includes("student")) throw new RuleError(400, "BAD_TARGET", "University rules are for student features");
    return { kind, key };
  }
  throw new RuleError(400, "BAD_TARGET", "Pick a feature group or a feature");
}
async function checkUniversities(ids) {
  const list = [...new Set((Array.isArray(ids) ? ids : []).map(String))];
  if (!list.length) throw new RuleError(400, "NO_UNIVERSITY", "Pick at least one university");
  if (list.length > 50 || list.some((id) => !isId(id))) throw new RuleError(400, "BAD_UNIVERSITY", "Pick universities from the list (at most 50)");
  const { University } = models();
  const found = await University.find({ _id: { $in: list } }).select("name status").lean();
  if (found.length !== list.length) throw new RuleError(400, "BAD_UNIVERSITY", "A university wasn't found");
  const notApproved = found.filter((u) => u.status !== "approved");
  if (notApproved.length) throw new RuleError(400, "MERGE_FIRST", `Merge or approve first: ${notApproved.map((u) => u.name).join(", ")}`);
  return found;
}

/** what the students of a rule would lose, in plain words (the portal's preview) */
function whatTheyLose(kind, key, hideExisting) {
  const out = [];
  if (kind === "flag") return [`"${require("../config/featureFlags").FLAGS[key]?.grant?.label || key}" is off for them`];
  const g = groups.GROUPS[key];
  const e = g.entries;
  if (e.tabs.includes("Social")) out.push("no Social tab (the centre button)");
  if (e.explore.includes("Social")) out.push("no Social tile in Explore");
  if (e.homeTools.includes("social")) out.push("no \"social\" in Home tools");
  if ((e.socialTabs || []).includes("Messages")) out.push("no Messages, and other students can't start a chat with them");
  if (e.homeTools.includes("dashboard")) out.push("no \"skillsshare\" in Home tools");
  if (e.campus.includes("Dashboard")) out.push("no SkillsShare on the Campus tab");
  if ((e.buttons || []).includes("aiAssistant")) out.push("no AI assistant button on Home");
  // phase 2 / 3 entry points (registry: explore, homeTools, campus, cards)
  for (const x of e.explore.filter((v) => v !== "Social")) out.push(`no ${x === "Brands" ? "discounts" : x === "Travelling" ? "travel" : x.toLowerCase()} tile in Explore`);
  for (const x of e.homeTools.filter((v) => !["social", "dashboard"].includes(v))) out.push(`no "${x === "discount" ? "discounts" : x === "traveling" ? "travel" : x === "scholar" ? "scholarships" : x}" in Home tools`);
  for (const x of e.campus.filter((v) => v !== "Dashboard")) out.push(`no ${x === "Career" ? "jobs" : x === "ResumeDashboard" ? "resume" : x === "Exchange" ? "scholarships" : x} on the Campus tab`);
  if ((e.cards || []).includes("dailyDrop")) out.push("no daily drop card or streak on Home");
  if ((e.cards || []).includes("crewDaily")) out.push("no crew card on Home");
  if (g.displayOnly) out.push("everything still counts: the streak, the daily drop, points earned elsewhere, badges and levels");
  if (g.pushTypes.length) out.push(`no ${g.label} notifications`);
  if (g.content) out.push(hideExisting ? "their existing posts / listings are hidden from other students while the rule is on" : "their existing posts / listings stay visible to others");
  out.push('a link or an old notification into it shows "this isn\'t available for your campus yet"');
  return out;
}

/** counts per university for a preview or a rule; unmatched names that look like it, so they can be merged first */
async function preview({ target, universityIds, hideExisting = true, effect = "restrict" }) {
  const t = checkTarget(target);
  if (!EFFECTS.includes(effect)) throw new RuleError(400, "BAD_EFFECT", "Pick restrict or allow");
  const found = await checkUniversities(universityIds);
  const dir = await directory();
  const resolved = await resolveStudents(dir, found.map((u) => String(u._id)));
  const per = found.map((u) => ({ id: String(u._id), name: u.name, students: [...resolved.values()].filter((v) => v === String(u._id)).length }));
  // signup names never matched (no status) that share the first word of a picked university: "merge first"
  const { User } = models();
  const suggestions = [];
  for (const u of found) {
    const first = norm(u.name).split(" ").find((w) => w.length >= 4);
    if (!first) continue;
    const rows = dir.rows.filter((r) => !r.status && !r.mergedInto && norm(r.name).split(" ").includes(first) && String(r._id) !== String(u._id));
    for (const r of rows.slice(0, 10)) {
      const n = await User.countDocuments({ ...STUDENT_QUERY, university: r._id });
      if (n) suggestions.push({ id: String(r._id), name: r.name, students: n, like: u.name });
    }
  }
  const students = per.reduce((s, x) => s + x.students, 0);
  if (effect === "allow") {
    // a pilot: the listed universities keep it; every other student loses it (counts only)
    const everyone = await User.countDocuments(STUDENT_QUERY);
    const label = t.kind === "group" ? groups.GROUPS[t.key].label : require("../config/featureFlags").FLAGS[t.key]?.grant?.label || t.key;
    const others = Math.max(0, everyone - students);
    return {
      target: t, effect, students, universities: per, others, unmatched: suggestions, confirmText: allowConfirmText(t),
      theyLose: [`only the students of ${per.map((u) => u.name).join(", ")} have ${label}`, `every other student (${others}) loses it: ${whatTheyLose(t.kind, t.key, false).slice(0, -2).join("; ")}`, "students with no university lose it too"],
    };
  }
  return {
    target: t, effect, students, universities: per,
    unmatched: suggestions, theyLose: whatTheyLose(t.kind, t.key, t.kind === "group" && groups.GROUPS[t.key].content ? hideExisting !== false : false),
  };
}

async function list() {
  const rows = await UniversityRule.find({}).sort({ active: -1, setAt: -1 }).limit(200)
    .populate("universities", "name").populate("setBy", "name").populate("removedBy", "name").lean();
  const live = new Map(rules.map((r) => [r.id, r]));
  return rows.map((r) => ({
    id: String(r._id), target: r.target, label: r.target.kind === "group" ? groups.GROUPS[r.target.key]?.label || r.target.key : (require("../config/featureFlags").FLAGS[r.target.key]?.grant?.label || r.target.key),
    universities: (r.universities || []).map((u) => ({ id: String(u._id), name: u.name })), effect: r.effect, hideExisting: r.hideExisting,
    reason: r.reason, setBy: r.setBy ? { name: r.setBy.name } : null, setAt: r.setAt, active: r.active,
    removedBy: r.removedBy ? { name: r.removedBy.name } : null, removedAt: r.removedAt, removeReason: r.removeReason,
    students: live.get(String(r._id))?.students.size ?? null, // counts only
  }));
}

/** the words an admin types to confirm an allow rule (it switches the feature off for every other student) */
const allowConfirmText = (t) => (t.kind === "group" ? groups.GROUPS[t.key].label : require("../config/featureFlags").FLAGS[t.key]?.grant?.label || t.key).toLowerCase();

async function create({ adminId, target, universityIds, effect = "restrict", hideExisting = true, reason, confirm, requestId }) {
  const t = checkTarget(target);
  if (!EFFECTS.includes(effect)) throw new RuleError(400, "BAD_EFFECT", "Pick restrict or allow");
  if (effect === "allow" && String(confirm || "").trim().toLowerCase() !== allowConfirmText(t)) {
    throw new RuleError(400, "CONFIRM", `Type "${allowConfirmText(t)}" to confirm: every other student loses it`);
  }
  const why = reasonOf(reason);
  const found = await checkUniversities(universityIds);
  const content = t.kind === "group" && groups.GROUPS[t.key].content && effect !== "allow";
  const doc = await UniversityRule.create({ target: t, universities: found.map((u) => u._id), effect, hideExisting: content ? hideExisting !== false : false, reason: why, setBy: isId(adminId) ? adminId : null, setAt: new Date() });
  await require("./adminActionLog").record({
    adminId, action: "feature.university_rule", targetType: "UniversityRule", targetId: String(doc._id),
    before: null, after: { target: t, universities: found.map((u) => u.name), effect, hideExisting: doc.hideExisting }, reason: why, requestId,
  });
  await load(); // at once on this server; the others within 30 s
  return (await list()).find((r) => r.id === String(doc._id));
}

async function remove({ adminId, id, reason, requestId }) {
  if (!isId(id)) throw new RuleError(400, "BAD_ID", "Rule not found");
  const why = reasonOf(reason);
  const row = await UniversityRule.findById(id).populate("universities", "name").lean();
  if (!row || !row.active) throw new RuleError(404, "NOT_FOUND", "Rule not found");
  await UniversityRule.updateOne({ _id: id }, { $set: { active: false, removedBy: isId(adminId) ? adminId : null, removedAt: new Date(), removeReason: why } });
  await require("./adminActionLog").record({
    adminId, action: "feature.university_rule_removed", targetType: "UniversityRule", targetId: String(id),
    before: { target: row.target, universities: (row.universities || []).map((u) => u.name), active: true }, after: { active: false }, reason: why, requestId,
  });
  await load();
  return { id: String(id), active: false };
}

module.exports = {
  RuleError, load, apply, nin, hiddenFrom, allowConfirmText, excluded, groupOff, flagOff, groupsFor, hiddenAuthors, isHidden, pushAllowed, coversUniversity, anyRules,
  preview, list, create, remove, whatTheyLose, _test: { resolveStudents, directory, build },
};
