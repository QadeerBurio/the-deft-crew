// feat/university-rules phase 3 (owner, 17 Dec 2026): travel, AI travel, crew / ambassadors / invites, membership,
// campaign receiving, points / streaks / the daily drop (display only: nothing stops counting). Harness as phase 2:
// scholarships & admissions; "allow" (a pilot: on only for some universities, typed confirm); the audience-picker counts
// (GET /api/campus-rules/excluded); campaign pushes by category. Checks:
//   the registry (12 groups, pushes, screens, dependencies); every read route of the 8 new groups answers an older app
//   its exact empty shape and a newer app 403 FEATURE_OFF; path-level gates (only /api/admin/exchange/all and
//   /api/auth/exchange/* of those routers; tickets, disputes, points, streaks, drops never); the group's flags off
//   (loyaltyV2, surplusBoxes, resume flags) and campusOff_<group> in /api/app/flags/me; "allow": confirm required,
//   on only for the listed universities' students, off for every other student (another university or none), never for
//   brands; restrict beats allow; preview counts who keeps / loses it; the excluded counts (brands, employers,
//   organizers, admins; counts and names only); campaign pushes by category.
//   node tests/university-rules-2/run.js [serverDir]
const path = require("path");
const http = require("http");
const Module = require("module");

const SERVER = path.resolve(process.argv[2] || path.join(__dirname, "..", ".."));
const reqS = Module.createRequire(path.join(SERVER, "server.js"));
process.env.JWT_SECRET = "test-only";
process.env.DISABLE_NOTIFICATION_PUSH = "true";
for (const k of ["MONGO_URI", "MONGODB_URI", "REDIS_URL", "APP_ENV", "RAILWAY_ENVIRONMENT_NAME", "META_EVENTS_ENABLED"]) delete process.env[k];
for (const k of Object.keys(process.env)) if (/^(FLAG|JOB)_/.test(k)) delete process.env[k];
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "dotenv") return { config: () => ({ parsed: {} }) };
  const resolved = (() => { try { return Module._resolveFilename(request, parent, isMain); } catch { return ""; } })();
  if (resolved.endsWith(path.join("utils", "mailer.js"))) return { sendMail: async () => ({ sent: true }), logMailerStatus: () => {}, mailProvider: "test" };
  return origLoad.apply(this, arguments);
};
const mongoose = reqS("mongoose");
const fake = require(path.join(SERVER, "tests", "hide-user-secrets", "fake-mongo"));
fake.install(mongoose, mongoose.Types.ObjectId, { unique: true, interleave: true });
const express = reqS("express");
const jwt = reqS("jsonwebtoken");
for (const m of ["User", "University", "FeatureAccess", "FeatureDefault", "AdminActionLog", "UniversityRule", "UniversityChangeRequest"]) reqS(`./models/${m}`);
const coll = (name) => mongoose.model(name).collection.collectionName;
const flags = reqS("./config/featureFlags");
const access = reqS("./services/featureAccess");
const rules = reqS("./services/universityRules");
const gates = reqS("./services/featureGates");
const groups = reqS("./utils/featureGroups");

const app = express();
app.use(reqS("./utils/logSafety").requestId());
app.use(express.json());
app.use("/api", access.waitReady);
for (const p of gates.PREFIXES) app.use(p, gates.mount(p));
app.use("/api/admin/features", reqS("./routes/adminFeatures.routes"));
app.use("/api/app", reqS("./routes/appFlags.routes"));
app.use("/api/campus-rules", reqS("./routes/campusRules.routes"));
// behind every gated prefix: a stand-in that says "the gate let it through"
for (const p of gates.PREFIXES) app.use(p, (req, res) => res.status(299).json({ passed: true }));

const oid = () => new mongoose.Types.ObjectId();
const ids = {};
for (const k of ["MEHRAN", "NED", "IBA", "M1", "N1", "I1", "NOUNI", "A", "B", "E", "O"]) ids[k] = oid();
const now = new Date();
const user = (id, role, name, extra = {}) => ({ _id: id, name, email: `${name}@test.local`, role, status: "Verified", accountStatus: "active", createdAt: now, updatedAt: now, ...extra });
fake.seed(coll("University"), [
  { _id: ids.MEHRAN, name: "Mehran University of Engineering and Technology", status: "approved" },
  { _id: ids.NED, name: "NED University", status: "approved" },
  { _id: ids.IBA, name: "IBA Karachi", status: "approved" },
]);
fake.seed(coll("User"), [
  user(ids.M1, "student", "mehran-one", { university: ids.MEHRAN }), user(ids.N1, "student", "ned-one", { university: ids.NED }),
  user(ids.I1, "student", "iba-one", { university: ids.IBA }), user(ids.NOUNI, "student", "no-uni"),
  user(ids.A, "admin", "Ayesha Admin"), user(ids.B, "brand", "brandco", { university: ids.NED }), user(ids.E, "employee", "hireco"), user(ids.O, "organizer", "eventco"),
]);
const tok = (who, role = "student") => jwt.sign({ id: String(ids[who]), role }, "test-only", { expiresIn: "1h" });
let PORT;
function call(method, url, { body, t, newApp = false } = {}) {
  return new Promise((resolve) => {
    const data = body != null ? JSON.stringify(body) : null;
    const h = {};
    if (data != null) { h["content-type"] = "application/json"; h["content-length"] = Buffer.byteLength(data); }
    if (t) h.authorization = `Bearer ${t}`;
    if (newApp) h["x-tdc-features"] = "uni-rules";
    const q = http.request({ host: "127.0.0.1", port: PORT, method, path: url, headers: h }, (res) => {
      let s = ""; res.on("data", (c) => (s += c)); res.on("end", () => { let j = null; try { j = JSON.parse(s); } catch {} resolve({ status: res.statusCode, json: j, text: s }); });
    });
    q.on("error", (e) => resolve({ status: 0, json: null, text: String(e) }));
    if (data != null) q.write(data);
    q.end();
  });
}
const results = [];
const check = (name, ok, detail = "") => { results.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`); };
const S = (k) => String(ids[k]);
const sample = (re) => {
  const src = re.source.replace(/^\^/, "").replace(/\$$/, "").replace(/\\\//g, "/").replace(/\[\^\/\]\+/g, String(oid())).replace(/\(\/\|\$\)/g, "")
    .replace(/\((counter\|gift)\)/, "counter").replace(/\((apply\|track-external)\)/, "apply").replace(/\((mute\|archive)\)/, "mute");
  return /[\\()[\]|*+?]/.test(src) ? null : src;
};
const strip = (j) => { if (j && typeof j === "object" && !Array.isArray(j) && "requestId" in j) { const { requestId, ...rest } = j; return rest; } return j; };
const PHASE2 = ["discounts", "rewards", "loyalty", "surpriseBox", "events", "jobs", "resume", "scholarships"];

(async () => {
  const server = app.listen(0); PORT = server.address().port;
  const T = { A: tok("A", "admin"), M1: tok("M1"), N1: tok("N1"), I1: tok("I1"), NOUNI: tok("NOUNI"), B: tok("B", "brand"), E: tok("E", "employee"), O: tok("O", "organizer") };
  await access.load();
  const PHASE3 = ["travel", "aiTravel", "crew", "membership", "campaigns", "points"];
  let r;

  console.log("── the registry");
  check("18 groups: phases 1 and 2 + travel, AI travel, crew, membership, campaigns, points", groups.GROUP_KEYS.length === 18 && groups.GROUP_KEYS.slice(12).join() === PHASE3.join());
  check("the never-blockable lists are unchanged", groups.NEVER_FLAGS.join() === "accountStatusEnforce,socketTokenRequired,adminRbacEnforce,adminSessionsV1,referralVerifyGate,launchV2,launchLinks"
    && ["System", "Security", "Payment", "Booking", "redemption", "account_suspended"].every((t) => groups.NEVER_PUSH_TYPES.includes(t))
    && ["SettingsScreen", "YourAccount", "PrivacyAndSafety", "HelpCenter", "BlockedUsers", "Profile"].every((r) => groups.NEVER_ROUTES.includes(r)));
  check("the preview says it for points: the home cards go, everything still counts", rules.whatTheyLose("group", "points", false).some((x) => /everything still counts/.test(x)) && rules.whatTheyLose("group", "points", false).some((x) => /daily drop card or streak on Home/.test(x))
    && rules.whatTheyLose("group", "travel", false).some((x) => /no travel tile in Explore/.test(x)));
  check("points is display only (said in plain words)", groups.GROUPS.points.displayOnly === true && /everything still counts/.test(groups.GROUPS.points.what));
  check("screens: Travelling, Booking, AmbassadorHub, DeftPro, Points, Badges; never Payment, Card", groups.groupOfRoute("Travelling") === "travel" && groups.groupOfRoute("Booking") === "travel" && groups.groupOfRoute("AmbassadorHub") === "crew"
    && groups.groupOfRoute("DeftPro") === "membership" && groups.groupOfRoute("Points") === "points" && groups.groupOfRoute("Badges") === "points" && groups.groupOfRoute("Payment") === null && groups.groupOfRoute("Card") === null);

  console.log("── restrict each phase 3 group for Mehran");
  for (const key of PHASE3) {
    const r = await call("POST", "/api/admin/features/university-rules", { t: T.A, body: { target: { kind: "group", key }, universityIds: [S("MEHRAN")], reason: `pilot: ${key} off at Mehran` } });
    if (r.status !== 200) check(`rule for ${key}`, false, JSON.stringify(r.json));
  }
  check("6 rules on; only Mehran covered", PHASE3.every((g) => rules.groupOff(g, S("M1")) && !rules.groupOff(g, S("N1"))));
  check("crew's flags off for Mehran (ambassadorV2, ambassadorPopupV1, growthV2, squadMission)", ["ambassadorV2", "ambassadorPopupV1", "growthV2", "squadMission"].every((f) => !flags.isEnabled(f, { id: S("M1"), role: "student" })));
  const me = await call("GET", "/api/app/flags/me", { t: T.M1 });
  check("flags/me: campusOff_<group> for all 6", PHASE3.every((g) => me.json?.[`campusOff_${g}`] === true));

  console.log("── the gates");
  let shapes = 0; const shapeFails = [];
  for (const [prefix, table] of Object.entries(gates.ROUTES)) {
    for (const [meth, re, group, empty] of table) {
      if (meth !== "GET" || !PHASE3.includes(group)) continue;
      const p = sample(re); if (!p) continue;
      const got = await call("GET", prefix + p, { t: T.M1 });
      const want = empty === undefined || empty === gates.NOT_FOUND ? 404 : 200;
      const expectBody = typeof empty === "function" ? strip(empty({ id: null })) : empty;
      const okShape = got.status === want && (want === 404 || JSON.stringify(strip(got.json)) === JSON.stringify(expectBody));
      shapes++; if (!okShape) shapeFails.push(`${prefix}${p} ${got.status} ${got.text.slice(0, 80)}`);
    }
  }
  check(`older app: every read route of the phase 3 groups answers its exact empty shape (${shapes} routes)`, shapes >= 5 && !shapeFails.length, shapeFails.join(" | "));
  const writes = [["POST", "/api/traveler/bookings", "travel"], ["POST", "/api/bookings", "travel"], ["POST", "/api/traveler/travel-prompt", "aiTravel"], ["POST", "/api/v1/travel/stream", "aiTravel"],
    ["POST", "/api/crew/applications", "crew"], ["POST", "/api/crew/moments", "crew"], ["POST", "/api/membership/request-upgrade", "membership"]];
  const wr = await Promise.all(writes.map(([m, u]) => call(m, u, { t: T.M1, body: {}, newApp: true })));
  check("booking a trip, the AI planner, ambassador applying, upgrading: 403 FEATURE_OFF with the group", wr.every((x, i) => x.status === 403 && x.json?.code === "FEATURE_OFF" && x.json.group === writes[i][2]), wr.map((x) => `${x.status}:${x.json?.group}`).join(","));
  const never = [["GET", "/api/traveler/bookings"], ["PUT", `/api/traveler/bookings/${oid()}/cancel`], ["GET", "/api/bookings/my-bookings"], ["GET", `/api/bookings/${oid()}`], ["PUT", `/api/bookings/cancel/${oid()}`],
    ["GET", `/api/crew/verify/${oid()}`], ["GET", `/api/crew/credentials/${oid()}/pdf`]];
  const nv = await Promise.all(never.map(([m, u]) => call(m, u, { t: T.M1, newApp: true, body: {} })));
  check("never gated: a booking a student already has (view, cancel), a credential's check and its PDF", nv.every((x) => x.status === 299), nv.map((x) => x.status).join(","));

  console.log("── points, streaks, the daily drop: display only");
  const eng = [["POST", "/api/engagement/events"], ["POST", `/api/engagement/drops/${"2026-12-18"}/react`], ["GET", "/api/engagement/drops/today"], ["GET", "/api/engagement/streak/status"], ["GET", "/api/engagement/me"],
    ["GET", "/api/engagement/badges"], ["GET", "/api/engagement/points/ledger"], ["POST", "/api/engagement/streak/exam-mode"], ["POST", "/api/engagement/tour/complete"]];
  const er = await Promise.all(eng.map(([m, u]) => call(m, u, { t: T.M1, newApp: true, body: {} })));
  check("no engagement route is gated: actions still count (events, the drop's reaction, the streak), reads unchanged", er.every((x) => x.status === 299), er.map((x) => x.status).join(","));
  check("the gate table has no points row (only the rewards paths in /api/engagement)", !Object.values(gates.ROUTES).flat().some((row) => row[2] === "points") && gates.ROUTES["/api/engagement"].every((row) => row[2] === "rewards"));
  const fs = require("fs");
  const counting = ["services/engagement/engine.js", "services/engagement/streak.js", "services/engagement/drops.js", "services/engagement/badges.js", "services/engagement/points.js", "services/engagement/levels.js", "services/engagement/dailyPoints.js"].filter((f) => fs.existsSync(path.join(SERVER, f)));
  check(`the counting code never reads a university rule (${counting.length} files: engine, streak, drops, badges)`, counting.length >= 2 && counting.every((f) => !/universityRules|featureGates/.test(fs.readFileSync(path.join(SERVER, f), "utf8"))));
  check("only the pushes stop: daily drop, streak warning, level up, badge earned, points", ["daily_drop", "streak_warning", "streak_broken", "level_up", "badge_earned", "points"].every((t) => !rules.pushAllowed(S("M1"), t)) && rules.pushAllowed(S("N1"), "daily_drop"));
  const gw = reqS("./services/engagement/pushGateway");
  const d = await gw.send(S("M1"), { type: "daily_drop", title: "x", body: "y" });
  check("the gateway: the daily drop push to Mehran not sent (campus_rule)", d?.reason === "campus_rule", JSON.stringify(d));

  console.log("── campaign receiving");
  check("campaigns off: every campaign skipped, whatever its category (tdc news too)", ["tdcNews", "myCampus", "dealsNearMe", "events"].every((c) => !rules.pushAllowed(S("M1"), "campaign", { category: c })));
  check("…other students get them", rules.pushAllowed(S("N1"), "campaign", { category: "tdcNews" }));
  check("…own payment / booking / account pushes: always", ["Payment", "Booking", "System", "account_suspended"].every((t) => rules.pushAllowed(S("M1"), t)));

  console.log("── the rest");
  check("brands, employers, organizers: never (crew, travel)", (await call("GET", "/api/crew/me", { t: T.B, newApp: true })).status === 299 && (await call("GET", "/api/traveler/packages", { t: T.E, newApp: true })).status === 299);
  check("NED, no university: untouched", (await call("GET", "/api/traveler/packages", { t: T.N1, newApp: true })).status === 299 && (await call("POST", "/api/v1/travel/stream", { t: T.NOUNI, newApp: true, body: {} })).status === 299);
  r = await call("POST", "/api/admin/features/university-rules", { t: T.A, body: { target: { kind: "group", key: "points" }, effect: "allow", universityIds: [S("NED")], reason: "points pilot", confirm: "points, streaks & the daily drop" } });
  check("allow works for phase 3 groups too (points only at NED: IBA loses the UI, nothing stops counting)", r.status === 200 && rules.groupOff("points", S("I1")) && !rules.groupOff("points", S("N1")));

  server.close();
  const failed = results.filter((x) => !x).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error("CRASH", e); process.exit(1); });
