// services/push/audience.js — push targeting (flag pushTargeting), phase 1: who a targeted push would reach.
//   clean(raw)                     → the filters, checked (a TypeError with a plain message for a bad value: 400)
//   userQuery(filters, { now })    → one Mongo filter on User (built with find / distinct / count only, no aggregate)
//   count(filters, { category, now }) → { total, reachable, reachableByProject: { d14cdf3a, noProject },
//                                        notReachable: { noToken, otherProject, pushOff, categoryOff, overCap },
//                                        untyped? (only with universityTypes): { students, universities } }
// Filters (every one optional; empty = every active student):
//   cities[]           the effective city (services/place/city.js): the account's city, else its university's city;
//                      whole name, any case, aliases ("isb" = "Islamabad"); a student with no place at all is not in it
//   universityIds[]    the matched university (User.university), with the directory rows merged into it
//   universityTypes[]  university / college / school (University.type, feat/university-type): students whose
//                      university has that type, with the rows merged into it. A university whose type isn't set
//                      is in no type: count() then says how many such students the filters leave out
//                      (untyped: { students, universities }) so the portal can warn
//   userTypes[]        student (default) / brand / traveler
//   genders[]          Male / Female          years[]   User.academicLevel ("1st year" …)
//   verified           true: status Verified; false: not yet
//   crewLevels[]       EngagementProfile.level.id
//   activeWithinDays / inactiveForDays / newWithinDays   1–365 (last active from the engagement profile; new = signed up)
//   claimed            true / false: claimed a discount (a promo code or a reward) / never did
//   hasEventTicket     true / false (an event registration that wasn't rejected)
//   appliedToJob       true / false
//   excludeGroupIds[]  voucher groups (manual, upload, rule) whose members are left out
//   excludePushedToday true: leave out everyone who already got a push today (Karachi day)
// Reachable (owner): a valid Expo token of the tdc project (d14cdf3a) or a token with no project recorded (shown apart),
// the phone didn't refuse notifications, the campaign's category isn't turned off, the student isn't in "quiet" or
// "important only" mode (a campaign is a broadcast), and today's cap isn't used up (the push budget's broadcast cap
// where it is on for the student, else the gateway's own daily and weekly caps). Quiet hours are a send-time rule.
// Reads only; never logs a person (counts only).
const mongoose = require("mongoose");
const { dayKey, weekKey } = require("../../utils/karachiTime");

const D14 = "d14cdf3a-2494-4d4f-bee0-90f862bf3389";
const DAY = 24 * 60 * 60 * 1000;
const USER_TYPES = ["student", "brand", "traveler"];
const UNIVERSITY_TYPES = ["university", "college", "school"];
const GENDERS = ["Male", "Female"];
const YEARS = ["Metric / O-levels", "Intermediate / A-levels", "1st year", "2nd year", "3rd year", "4th year", "5th year"];
// a campaign category → the student's notification switch (EngagementProfile.notifPrefs; missing = on). Phase 4 adds
// its own switches; until then the closest existing one.
const CATEGORY_PREF = { deals: "deals", jobs: "jobsScholarships", social: "social", events: null, rewards: null, campus: null, news: null };
// phase 2: a campaign's category is the student's own "what tdc sends you" switch of the same name
const CAMPAIGN_CATEGORIES = ["dealsNearMe", "myCampus", "events", "rewards", "tdcNews"];
const CATEGORIES = Object.keys(CATEGORY_PREF);
const { CITY_RE, strictCityRegex, effectiveCityFilter } = require("../place/city"); // one city rule for every place push

const isId = (v) => mongoose.isObjectIdOrHexString(v) && /^[a-f0-9]{24}$/i.test(String(v));
const oid = (v) => new mongoose.Types.ObjectId(String(v));
const bad = (m) => Object.assign(new TypeError(m), { status: 400 });

function list(raw, name, { max = 50, check }) {
  if (raw == null) return undefined;
  if (!Array.isArray(raw)) throw bad(`${name} must be a list.`);
  if (raw.length > max) throw bad(`${name}: at most ${max}.`);
  const out = [...new Set(raw.map((v) => (typeof v === "string" ? v.trim() : v)))];
  for (const v of out) if (!check(v)) throw bad(`${name}: "${String(v).slice(0, 40)}" is not valid.`);
  return out.length ? out : undefined;
}
function days(raw, name) {
  if (raw == null || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 365) throw bad(`${name} must be a whole number of days from 1 to 365.`);
  return n;
}
function bool(raw, name) {
  if (raw == null || raw === "") return undefined;
  if (typeof raw !== "boolean") throw bad(`${name} must be true or false.`);
  return raw;
}

/** the filters, checked; unknown keys are refused (a typo must not widen the audience) */
function clean(raw = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw bad("filters must be an object.");
  const known = ["cities", "universityIds", "universityTypes", "userTypes", "genders", "years", "verified", "crewLevels", "activeWithinDays", "inactiveForDays",
    "newWithinDays", "claimed", "hasEventTicket", "appliedToJob", "excludeGroupIds", "excludePushedToday"];
  const unknown = Object.keys(raw).filter((k) => !known.includes(k));
  if (unknown.length) throw bad(`unknown filter: ${unknown[0].slice(0, 40)}`);
  const f = {
    cities: list(raw.cities, "cities", { check: (v) => typeof v === "string" && CITY_RE.test(v) }),
    universityIds: list(raw.universityIds, "universityIds", { max: 200, check: isId }),
    universityTypes: list(raw.universityTypes, "universityTypes", { max: 3, check: (v) => UNIVERSITY_TYPES.includes(v) }),
    userTypes: list(raw.userTypes, "userTypes", { max: 3, check: (v) => USER_TYPES.includes(v) }),
    genders: list(raw.genders, "genders", { max: 2, check: (v) => GENDERS.includes(v) }),
    years: list(raw.years, "years", { max: YEARS.length, check: (v) => YEARS.includes(v) }),
    verified: bool(raw.verified, "verified"),
    crewLevels: list(raw.crewLevels, "crewLevels", { max: 20, check: (v) => typeof v === "string" && /^[a-z0-9_-]{1,30}$/i.test(v) }),
    activeWithinDays: days(raw.activeWithinDays, "activeWithinDays"),
    inactiveForDays: days(raw.inactiveForDays, "inactiveForDays"),
    newWithinDays: days(raw.newWithinDays, "newWithinDays"),
    claimed: bool(raw.claimed, "claimed"),
    hasEventTicket: bool(raw.hasEventTicket, "hasEventTicket"),
    appliedToJob: bool(raw.appliedToJob, "appliedToJob"),
    excludeGroupIds: list(raw.excludeGroupIds, "excludeGroupIds", { max: 20, check: isId }),
    excludePushedToday: bool(raw.excludePushedToday, "excludePushedToday"),
  };
  if (f.activeWithinDays && f.inactiveForDays) throw bad("choose active or inactive, not both.");
  for (const k of Object.keys(f)) if (f[k] === undefined) delete f[k];
  return f;
}

const model = (name, file) => mongoose.models[name] || require(`../../models/${file}`);
const ids = (arr) => [...new Set(arr.map(String))].map(oid);

// the group's members as a filter on User (services/engagement/voucherGroups groupMatches, as a query)
function groupFilter(g) {
  if (g.kind === "manual") return { _id: { $in: ids(g.audience?.students || []) } };
  if (g.kind === "upload") return { email: { $in: (g.emails || []).map((e) => String(e).trim().toLowerCase()) }, emailVerified: true };
  const a = g.audience || {};
  const and = [];
  if ((a.universities || []).length) and.push({ university: { $in: ids(a.universities) } }, { status: "Verified" });
  if ((a.genders || []).length) and.push({ gender: { $in: a.genders } });
  if ((a.cities || []).length) and.push({ city: { $in: a.cities.map(strictCityRegex) } });
  return and.length ? { $and: and } : {}; // a rule with nothing in it: everyone
}

async function userQuery(filters = {}, { now = new Date() } = {}) {
  const f = filters;
  const and = [
    { role: { $in: f.userTypes || ["student"] } },
    { accountStatus: { $nin: ["suspended", "banned", "deactivated"] } },
  ];
  if (f.cities) and.push((await effectiveCityFilter(f.cities, { noPlace: false })) || { _id: { $in: [] } });
  if (f.universityIds) {
    const University = model("University", "University");
    const merged = await University.distinct("_id", { mergedInto: { $in: ids(f.universityIds) } });
    and.push({ university: { $in: ids([...f.universityIds, ...merged]) } });
  }
  if (f.universityTypes) {
    const University = model("University", "University");
    const typed = await University.distinct("_id", { type: { $in: f.universityTypes }, mergedInto: null });
    const merged = typed.length ? await University.distinct("_id", { mergedInto: { $in: ids(typed) } }) : [];
    and.push({ university: { $in: ids([...typed, ...merged]) } });
  }
  if (f.genders) and.push({ gender: { $in: f.genders } });
  if (f.years) and.push({ academicLevel: { $in: f.years } });
  if (f.verified === true) and.push({ status: "Verified" });
  if (f.verified === false) and.push({ status: { $ne: "Verified" } });
  if (f.newWithinDays) and.push({ createdAt: { $gte: new Date(+now - f.newWithinDays * DAY) } });

  const EngagementProfile = model("EngagementProfile", "EngagementProfile");
  if (f.crewLevels) and.push({ _id: { $in: ids(await EngagementProfile.distinct("user", { "level.id": { $in: f.crewLevels } })) } });
  if (f.activeWithinDays) and.push({ _id: { $in: ids(await EngagementProfile.distinct("user", { "stats.lastActiveAt": { $gte: new Date(+now - f.activeWithinDays * DAY) } })) } });
  if (f.inactiveForDays) and.push({ _id: { $nin: ids(await EngagementProfile.distinct("user", { "stats.lastActiveAt": { $gte: new Date(+now - f.inactiveForDays * DAY) } })) } });

  const inOrOut = async (flag, idsFn) => { if (flag === undefined) return; const got = ids(await idsFn()); and.push({ _id: flag ? { $in: got } : { $nin: got } }); };
  await inOrOut(f.claimed, async () => [
    ...(await model("PromoCode", "PromoCode").distinct("student", { student: { $ne: null } })),
    ...(await model("RewardRedemption", "RewardRedemption").distinct("user", {})),
  ]);
  await inOrOut(f.hasEventTicket, async () => {
    const { Registration } = require("../../models/Event");
    return Registration.distinct("userId", { status: { $ne: "rejected" } });
  });
  await inOrOut(f.appliedToJob, async () => model("JobApplication", "JobApplication").distinct("userId", {}));

  if (f.excludeGroupIds) {
    const groups = await model("VoucherGroup", "VoucherGroup").find({ _id: { $in: ids(f.excludeGroupIds) } }).lean();
    if (groups.length !== f.excludeGroupIds.length) throw bad("a group in excludeGroupIds doesn't exist.");
    and.push({ $nor: groups.map(groupFilter) });
  }
  if (f.excludePushedToday) {
    const today = dayKey(now);
    const pushed = [
      ...(await EngagementProfile.distinct("user", { "push.lastPushDay": today })),
      ...(await model("PushBudget", "PushBudget").distinct("user", { dayKey: today })),
    ];
    and.push({ _id: { $nin: ids(pushed) } });
  }
  return { $and: and };
}

const isExpoToken = (t) => typeof t === "string" && /^Expo(nent)?PushToken\[.+\]$/.test(t);
/** which project this account's phones are on: "d14cdf3a" / "noProject" / "otherProject" / null (no valid token) */
function projectOf(tokens = []) {
  const valid = tokens.filter((t) => t && isExpoToken(t.token));
  if (!valid.length) return null;
  if (valid.some((t) => t.projectId === D14)) return "d14cdf3a";
  if (valid.some((t) => !t.projectId)) return "noProject";
  return "otherProject";
}

/** over today's cap for a broadcast (what pushGateway / pushBudget would say), from rows already loaded */
// important (feat/push-reach-report): an important campaign skips the daily / weekly marketing caps and counts as
// "relevant" in the push budget (its own, larger daily cap)
function overCap(user, profile, budgetRow, now, { important = false } = {}) {
  const budget = require("../pushBudget");
  if (budget.configured() && budget.budgetOn({ _id: user._id, role: user.role })) {
    return important ? (budgetRow?.relevant || 0) >= budget.caps().relevant : (budgetRow?.broadcast || 0) >= budget.caps().broadcast;
  }
  if (important) return false;
  const push = profile?.push || {};
  if (push.lastPushDay === dayKey(now)) return true;
  const cfg = require("../../config/engagement.config");
  return push.weekKey === weekKey(now) && (push.sentThisWeek || 0) >= cfg.push.weeklyCap(cfg.STAGE);
}
// important: a student on "important only" still gets it (quiet mode and a phone that said no still don't)
function pushOff(user, profile, { important = false } = {}) {
  if (profile?.osPushPermission === "denied") return true;
  const budget = require("../pushBudget");
  const mode = profile?.notifPrefs?.mode;
  return budget.modesOn({ _id: user._id, role: user.role }) && (mode === "quiet" || (!important && mode === "important"));
}
function categoryOff(profile, category, { campaign = false } = {}) {
  const key = campaign ? category : CATEGORY_PREF[category];
  return !!key && profile?.notifPrefs?.[key] === false;
}

async function count(filters = {}, { category = null, campaign = false, important = false, now = new Date(), batch = 1000 } = {}) {
  const allowed = campaign ? CAMPAIGN_CATEGORIES : CATEGORIES;
  if (category != null && !allowed.includes(category)) throw bad(`category must be one of: ${allowed.join(", ")}.`);
  const User = model("User", "User");
  const EngagementProfile = model("EngagementProfile", "EngagementProfile");
  const PushBudget = model("PushBudget", "PushBudget");
  const q = await userQuery(filters, { now });
  const total = await User.countDocuments(q);
  const out = { total, reachable: 0, reachableByProject: { d14cdf3a: 0, noProject: 0 }, notReachable: { noToken: 0, otherProject: 0, pushOff: 0, categoryOff: 0, overCap: 0 } };
  const today = dayKey(now);
  let last = null;
  for (;;) {
    const page = await User.find(last ? { $and: [q, { _id: { $gt: last } }] } : q).select("_id role +pushTokens").sort({ _id: 1 }).limit(batch).lean();
    if (!page.length) break;
    last = page[page.length - 1]._id;
    const pageIds = page.map((u) => u._id);
    const [profiles, budgets] = await Promise.all([
      EngagementProfile.find({ user: { $in: pageIds } }).select("user osPushPermission notifPrefs push").lean(),
      PushBudget.find({ user: { $in: pageIds }, dayKey: today }).select("user broadcast relevant").lean(),
    ]);
    const prof = new Map(profiles.map((p) => [String(p.user), p]));
    const bud = new Map(budgets.map((b) => [String(b.user), b]));
    for (const u of page) {
      const project = projectOf(u.pushTokens);
      if (!project) { out.notReachable.noToken += 1; continue; }
      if (project === "otherProject") { out.notReachable.otherProject += 1; continue; }
      const p = prof.get(String(u._id));
      if (pushOff(u, p, { important })) { out.notReachable.pushOff += 1; continue; }
      if (category && categoryOff(p, category, { campaign })) { out.notReachable.categoryOff += 1; continue; }
      if (overCap(u, p, bud.get(String(u._id)), now, { important })) { out.notReachable.overCap += 1; continue; }
      out.reachableByProject[project] += 1;
      out.reachable += 1;
    }
    if (page.length < batch) break;
  }
  if (filters.universityTypes) out.untyped = await untyped(filters, { now });
  return out;
}

// with a type filter: the students the other filters would reach but whose university's type isn't set yet
// (they're in no type, so the type filter leaves them out); counts only
async function untyped(filters, { now }) {
  const University = model("University", "University");
  const unis = await University.find({ status: { $in: ["approved", "pending", "hidden"] } }).select("_id type mergedInto").lean();
  const blank = unis.filter((u) => !u.mergedInto && !u.type).map((u) => u._id);
  if (!blank.length) return { students: 0, universities: 0 };
  const merged = await University.distinct("_id", { mergedInto: { $in: ids(blank) } });
  const { universityTypes, ...rest } = filters;
  const q = await userQuery(rest, { now });
  const students = await model("User", "User").countDocuments({ $and: [q, { university: { $in: ids([...blank, ...merged]) } }] });
  const withStudents = students ? (await model("User", "User").distinct("university", { $and: [q, { university: { $in: ids(blank) } }] })).length : 0;
  return { students, universities: withStudents };
}

module.exports = { clean, userQuery, count, projectOf, pushOff, groupFilter, CATEGORIES, CAMPAIGN_CATEGORIES, YEARS, USER_TYPES, UNIVERSITY_TYPES, D14, _test: { overCap, pushOff, categoryOff } };
