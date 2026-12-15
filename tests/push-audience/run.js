// Push targeting phase 1: the audience engine (services/push/audience.js) and the admin routes (/api/admin/push).
//   flag off: every route 404 (as if absent); a student: 403; the flag on for one admin only: that admin only
//   every filter, alone and together: the right people counted (cities any case, merged universities, user types,
//   gender, year, verified, crew level, active / inactive / new, claimed, event ticket, applied, groups, pushed today)
//   reachable: the tdc project's tokens and tokens with no project apart; old-project only, no token, phone refused,
//   quiet / important mode, the category switched off, today's cap (the gateway's, and the push budget's) not reachable
//   bad filters refused (400, never widened); the count is rate-limited (30 a minute); saved audiences: create, list,
//   read, edit, delete, each recorded; responses carry counts only (no person)
//   node tests/push-audience/run.js [serverDir]
const path = require("path");
const h = require(path.join(__dirname, "..", "hiring-fixes", "harness"))(process.argv[2], {
  extraRoutes: [["/api/admin/push", "./routes/adminPush.routes"]],
});
const { reqS, call, check, oid, user, token, fake, coll, start, finish, mongoose } = h;
const { dayKey } = reqS("./utils/karachiTime");

const D14 = "d14cdf3a-2494-4d4f-bee0-90f862bf3389";
const OLD = "112506b0-7553-4a1b-afeb-6a37019cc15f";
const tok = (k, projectId) => ({ token: `ExponentPushToken[${k}]`, platform: "android", ...(projectId ? { projectId } : {}) });
const DAY = 864e5;
const now = Date.now();
const ago = (d) => new Date(now - d * DAY);

const ADMIN = oid(); const ADMIN2 = oid(); const STU = oid();
const POOL = [oid(), oid(), oid(), oid()]; // more admins: the filter checks stay under each admin's 30 counts a minute
const LIMITED = oid(); // a fresh admin for the rate-limit check
const UNI = oid(); const UNI_OLD = oid(); const UNI2 = oid();
fake.seed(coll("University"), [
  { _id: UNI, name: "Sample University", city: "Lahore", status: "approved" },
  { _id: UNI_OLD, name: "Sample Uni (old)", city: "Lahore", status: "hidden", mergedInto: UNI },
  { _id: UNI2, name: "Other University", city: "Karachi", status: "approved" },
]);
// the students (fake people): s(n, fields)
const S = {};
const s = (k, extra = {}, tokens = [tok(k, D14)]) => { const id = oid(); S[k] = id; return user(id, "student", `Stu ${k}`, { city: "Karachi", university: UNI2, gender: "Female", academicLevel: "2nd year", createdAt: ago(100), pushTokens: tokens, ...extra }); };
const people = [
  user(ADMIN, "admin", "Admin One"), user(ADMIN2, "admin", "Admin Two"), user(STU, "student", "Plain Student", { pushTokens: [], createdAt: ago(100) }),
  ...POOL.map((id, i) => user(id, "admin", `Pool Admin ${i}`)), user(LIMITED, "admin", "Limited Admin"),
  s("lahore", { city: "lahore", university: UNI }),        // lower-case city, matched university
  s("merged", { city: "Lahore", university: UNI_OLD }),    // stored id of a row merged into UNI
  s("male", { gender: "Male" }),
  s("year4", { academicLevel: "4th year" }),
  s("unverified", { status: "Pending" }),
  s("newbie", { createdAt: ago(3) }),
  s("noproject", {}, [tok("noproject")]),
  s("oldproject", {}, [tok("oldproject", OLD)]),
  s("notoken", {}, []),
  s("refused"),
  s("quiet"),
  s("dealsoff"),
  s("capped"),
  s("claimer"),
  s("ticket"),
  s("applicant"),
  s("grouped"),
  s("suspended", { accountStatus: "suspended" }),
  user(oid(), "brand", "Brand One", { city: "Karachi", pushTokens: [tok("brand1", D14)] }),
];
fake.seed(coll("User"), people);
const prof = (k, extra) => ({ _id: oid(), user: S[k], notifPrefs: {}, push: {}, stats: { lastActiveAt: ago(40) }, level: { id: "member" }, ...extra });
fake.seed(coll("EngagementProfile"), [
  prof("lahore", { stats: { lastActiveAt: ago(1) }, level: { id: "starter" } }),
  prof("male", { stats: { lastActiveAt: ago(2) } }),
  prof("refused", { osPushPermission: "denied" }),
  prof("quiet", { notifPrefs: { mode: "quiet" } }),
  prof("dealsoff", { notifPrefs: { deals: false } }),
  prof("capped", { push: { lastPushDay: dayKey(new Date()), lastPushAt: new Date() } }),
]);
fake.seed(coll("PromoCode"), [{ _id: oid(), student: S.claimer, brand: oid(), brandName: "Cafe", code: "X1", status: "used" }]);
const { Registration } = reqS("./models/Event");
fake.seed(Registration.collection.collectionName, [{ _id: oid(), eventId: oid(), userId: S.ticket, status: "verified" }]);
fake.seed(coll("JobApplication"), [{ _id: oid(), jobId: oid(), userId: S.applicant, status: "pending" }]);
const GROUP = oid();
fake.seed(coll("VoucherGroup"), [{ _id: GROUP, name: "test group", kind: "manual", audience: { students: [S.grouped], universities: [], genders: [], cities: [] }, emails: [] }]);

const T = { admin: token(ADMIN, "admin"), admin2: token(ADMIN2, "admin"), stu: token(STU, "student"), limited: token(LIMITED, "admin") };
let turn = 0;
const pool = () => token(POOL[(turn++) % POOL.length], "admin");
const count = (filters, extra = {}, who = pool()) => call("POST", "/api/admin/push/audience/count", { body: { filters, ...extra }, tok: who });
const ACTIVE_STUDENTS = Object.keys(S).length; // the plain student + all of S but the suspended one

(async () => {
  const server = start();

  console.log("── flag off: as if absent");
  let r = await count({}, {}, T.admin);
  check("count: 404 with the flag off", r.status === 404, String(r.status));
  r = await call("GET", "/api/admin/push/audiences", { tok: T.admin });
  check("saved audiences: 404 with the flag off", r.status === 404);
  r = await call("POST", "/api/admin/push/audience/count", { body: { filters: {} }, tok: T.stu });
  check("a student: 403 (admins only), flag or not", r.status === 403, String(r.status));

  console.log("── the flag on for one admin only (FLAG_PUSH_TARGETING=ids:<admin>)");
  process.env.FLAG_PUSH_TARGETING = `ids:${ADMIN}`;
  r = await count({}, {}, T.admin);
  const r2 = await count({}, {}, T.admin2);
  check("on for that admin: 200; another admin: 404", r.status === 200 && r2.status === 404, `${r.status} ${r2.status}`);
  process.env.FLAG_PUSH_TARGETING = "on";

  console.log("── filters");
  const total = async (f) => (await count(f)).json?.total;
  check("no filter: every active student (the suspended one and the brand left out)", (await total({})) === ACTIVE_STUDENTS, String(await total({})));
  check("cities: any case ('Lahore' finds 'lahore' and 'Lahore')", (await total({ cities: ["Lahore"] })) === 2);
  {
    // the effective city: own city (aliases too), else the university's city; no place at all: not in a city filter
    const extra = [s("lhrAlias", { city: "lhr", university: UNI2 }), s("uniOnly", { city: "", university: UNI }), s("nowhere", { city: "", university: null }),
      s("otherOwn", { city: "Karachi", university: UNI })];
    fake.seed(coll("User"), extra);
    check("cities: the effective city (an alias of Lahore, a Lahore university with no own city); own city elsewhere and no place at all: out",
      (await total({ cities: ["Lahore"] })) === 4, String(await total({ cities: ["Lahore"] })));
    check("…a city filter never takes the students with no place (Quetta: nobody)", (await total({ cities: ["Quetta"] })) === 0);
    const gone = new Set(extra.map((u) => String(u._id)));
    fake.STORE.set(coll("User"), fake.STORE.get(coll("User")).filter((u) => !gone.has(String(u._id))));
  }
  check("universityIds: the university and the rows merged into it", (await total({ universityIds: [String(UNI)] })) === 2);
  check("userTypes: brand", (await total({ userTypes: ["brand"] })) === 1);
  check("genders: Male", (await total({ genders: ["Male"] })) === 1);
  check("years: 4th year", (await total({ years: ["4th year"] })) === 1);
  check("verified: false", (await total({ verified: false })) === 1);
  check("crewLevels: starter", (await total({ crewLevels: ["starter"] })) === 1);
  check("activeWithinDays 7", (await total({ activeWithinDays: 7 })) === 2);
  check("inactiveForDays 7: everyone else (no profile counts as inactive)", (await total({ inactiveForDays: 7 })) === ACTIVE_STUDENTS - 2);
  check("newWithinDays 7", (await total({ newWithinDays: 7 })) === 1);
  check("claimed: true / false", (await total({ claimed: true })) === 1 && (await total({ claimed: false })) === ACTIVE_STUDENTS - 1);
  check("hasEventTicket", (await total({ hasEventTicket: true })) === 1);
  check("appliedToJob", (await total({ appliedToJob: true })) === 1);
  check("excludeGroupIds: the group's members left out", (await total({ excludeGroupIds: [String(GROUP)] })) === ACTIVE_STUDENTS - 1);
  check("excludePushedToday: who got a push today is left out", (await total({ excludePushedToday: true })) === ACTIVE_STUDENTS - 1);
  check("filters together (AND): Lahore + starter", (await total({ cities: ["Lahore"], crewLevels: ["starter"] })) === 1);

  console.log("── reachable");
  r = await count({});
  const c = r.json;
  check("reachable = tdc project + no project; the rest named", c.reachableByProject.noProject === 1 && c.notReachable.noToken === 2 && c.notReachable.otherProject === 1
    && c.notReachable.pushOff === 1 && c.notReachable.overCap === 1 && c.reachable === c.reachableByProject.d14cdf3a + c.reachableByProject.noProject
    && c.reachable + Object.values(c.notReachable).reduce((a, b) => a + b, 0) === c.total, JSON.stringify(c));
  check("quiet mode counts as reachable while notification modes are off for the student", c.notReachable.pushOff === 1);
  process.env.FLAG_NOTIF_SETTINGS_V2 = "on";
  r = await count({});
  check("…with notification modes on: quiet / important mode is not reachable for a campaign", r.json.notReachable.pushOff === 2, JSON.stringify(r.json.notReachable));
  delete process.env.FLAG_NOTIF_SETTINGS_V2;
  r = await count({}, { category: "deals" });
  check("category deals: the student who turned deals off is not reachable", r.json.notReachable.categoryOff === 1, JSON.stringify(r.json.notReachable));
  process.env.FLAG_PUSH_BUDGET_V1 = "on";
  fake.seed(coll("PushBudget"), [{ _id: oid(), user: S.male, dayKey: dayKey(new Date()), relevant: 0, broadcast: 2 }]);
  r = await count({});
  check("push budget on: its broadcast cap decides (the budget's 2 used → not reachable; the gateway's day cap no longer applies)", r.json.notReachable.overCap === 1, JSON.stringify(r.json.notReachable));
  delete process.env.FLAG_PUSH_BUDGET_V1;
  check("a count carries numbers only (no person)", !/Stu |@test\.local|ExponentPushToken|[a-f0-9]{24}/.test(JSON.stringify(r.json)));

  console.log("── bad filters are refused, never widened");
  for (const [label, f] of [["an unknown filter", { citys: ["Lahore"] }], ["a bad id", { universityIds: ["x"] }], ["days out of range", { activeWithinDays: 0 }],
    ["active and inactive together", { activeWithinDays: 3, inactiveForDays: 9 }], ["a bad city", { cities: ["<script>"] }], ["alumni (left out)", { userTypes: ["alumni"] }],
    ["a missing group", { excludeGroupIds: [String(oid())] }], ["not an object", ["x"]]]) {
    r = await count(f);
    check(`400: ${label}`, r.status === 400, `${r.status} ${JSON.stringify(r.json)}`);
  }
  r = await count({}, { category: "spam" });
  check("400: an unknown category", r.status === 400);

  console.log("── saved audiences");
  const events = () => (fake.STORE.get(coll("DomainEvent")) || []).filter((e) => /^push\.audience\./.test(e.type)).map((e) => e.type);
  r = await call("POST", "/api/admin/push/audiences", { body: { name: "Lahore students", filters: { cities: ["Lahore"] } }, tok: T.admin });
  const id = r.json?._id;
  check("create: 201 with the checked filters", r.status === 201 && r.json.name === "Lahore students" && r.json.filters.cities[0] === "Lahore", JSON.stringify(r.json));
  r = await call("POST", "/api/admin/push/audiences", { body: { name: "", filters: {} }, tok: T.admin });
  check("create: a name is needed", r.status === 400);
  r = await call("POST", "/api/admin/push/audiences", { body: { name: "x", filters: { nope: 1 } }, tok: T.admin });
  check("create: bad filters refused", r.status === 400);
  r = await call("GET", "/api/admin/push/audiences", { tok: T.admin });
  check("list", r.status === 200 && r.json.items.length === 1);
  r = await call("PUT", `/api/admin/push/audiences/${id}`, { body: { name: "Lahore + Karachi", filters: { cities: ["Lahore", "Karachi"] } }, tok: T.admin });
  check("edit", r.status === 200 && r.json.filters.cities.length === 2 && String(r.json.updatedBy) === String(ADMIN));
  r = await call("GET", `/api/admin/push/audiences/${id}`, { tok: T.admin });
  check("read", r.status === 200 && r.json.name === "Lahore + Karachi");
  r = await call("DELETE", `/api/admin/push/audiences/${id}`, { tok: T.admin });
  const gone = await call("GET", `/api/admin/push/audiences/${id}`, { tok: T.admin });
  check("delete", r.status === 200 && gone.status === 404);
  check("each change recorded (created, updated, deleted)", JSON.stringify(events()) === JSON.stringify(["push.audience.created", "push.audience.updated", "push.audience.deleted"]), JSON.stringify(events()));

  console.log("── the count is rate-limited");
  let limited = 0;
  for (let i = 0; i < 40; i += 1) { const x = await count({}, {}, T.limited); if (x.status === 429) limited += 1; }
  check("at most 30 counts a minute per admin (429 after)", limited > 0, `${limited} refused`);

  finish(server);
})().catch((e) => { console.error("CRASH", e); process.exit(1); });
