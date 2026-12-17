// feat/university-rules phase 2 (owner, 17 Dec 2026): discounts, rewards, loyalty, Surprise Box, events, jobs, resume,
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

  console.log("── the registry");
  check("12 groups: phase 1 + discounts, rewards, loyalty, Surprise Box, events, jobs, resume, scholarships", groups.GROUP_KEYS.slice(0, 12).join() === "social,messages,skillshare,ai," + PHASE2.join());
  check("pushes map to their group", groups.groupOfPush("new_job") === "jobs" && groups.groupOfPush("new_offer") === "discounts" && groups.groupOfPush("loyalty") === "loyalty" && groups.groupOfPush("scholarship") === "scholarships" && groups.groupOfPush("try_resume") === "resume");
  check("own tickets / bookings / payments / redemptions: no group (never dropped)", ["Event", "event", "Booking", "Payment", "redemption", "System"].every((t) => groups.groupOfPush(t) === null));
  check("campaigns by category: deals near you → discounts, events, rewards; campus news / tdc news → none",
    groups.groupOfPush("campaign", { category: "dealsNearMe" }) === "discounts" && groups.groupOfPush("campaign", { category: "events" }) === "events" && groups.groupOfPush("campaign", { category: "rewards" }) === "rewards"
    && groups.groupOfPush("campaign", { category: "tdcNews" }) === null && groups.groupOfPush("campaign", { category: "myCampus" }) === null);
  check("screens: Brands, Events, Career, ResumeBuilder, Exchange, SurpriseBoxes, Rewards", groups.groupOfRoute("Brands") === "discounts" && groups.groupOfRoute("Events") === "events" && groups.groupOfRoute("Career") === "jobs"
    && groups.groupOfRoute("ResumeBuilder") === "resume" && groups.groupOfRoute("Exchange") === "scholarships" && groups.groupOfRoute("SurpriseBoxes") === "surpriseBox" && groups.groupOfRoute("Rewards") === "rewards");
  check("dependencies said (never switched together): rewards, loyalty, Surprise Box need discounts; jobs need resume",
    ["rewards", "loyalty", "surpriseBox"].every((g) => groups.GROUPS[g].needs.includes("discounts")) && groups.GROUPS.jobs.needs.includes("resume"));
  check("points, streaks, the daily drop, travel: not in phase 2 (they come in phase 3)", !groups.GROUP_KEYS.slice(0, 12).some((g) => /points|streak|drop|travel/.test(g)));

  console.log("── restrict each phase 2 group for Mehran");
  for (const key of PHASE2) {
    const r = await call("POST", "/api/admin/features/university-rules", { t: T.A, body: { target: { kind: "group", key }, universityIds: [S("MEHRAN")], reason: `pilot: ${key} off at Mehran` } });
    if (r.status !== 200) check(`rule for ${key}`, false, JSON.stringify(r.json));
  }
  check("8 rules on, Mehran's student covered by each", PHASE2.every((g) => rules.groupOff(g, S("M1"))) && PHASE2.every((g) => !rules.groupOff(g, S("N1"))));
  check("the groups' own flags are off for Mehran (loyaltyV2, surplusBoxes, resumeV2, careerTimeline, admissionsV1, eventPaidV1)",
    ["loyaltyV2", "surplusBoxes", "resumeV2", "careerTimeline", "admissionsV1", "eventPaidV1"].every((f) => !flags.isEnabled(f, { id: S("M1"), role: "student" })));
  let r = await call("GET", "/api/app/flags/me", { t: T.M1 });
  check("flags/me: campusOff_<group> for all 8", PHASE2.every((g) => r.json?.[`campusOff_${g}`] === true) && r.json?.loyaltyV2 === false);

  console.log("── the gates");
  let shapes = 0; const shapeFails = [];
  for (const [prefix, table] of Object.entries(gates.ROUTES)) {
    for (const [meth, re, group, empty] of table) {
      if (meth !== "GET" || !PHASE2.includes(group)) continue;
      const p = sample(re); if (!p) continue;
      const got = await call("GET", prefix + p, { t: T.M1 });
      const want = empty === undefined || empty === gates.NOT_FOUND ? 404 : 200;
      const expectBody = typeof empty === "function" ? strip(empty({ id: null })) : empty;
      const okShape = got.status === want && (want === 404 || JSON.stringify(strip(got.json)) === JSON.stringify(expectBody));
      shapes++; if (!okShape) shapeFails.push(`${prefix}${p} ${got.status} ${got.text.slice(0, 80)}`);
    }
  }
  check(`older app: every read route of the 8 groups answers its exact empty shape (${shapes} routes)`, shapes >= 58 && !shapeFails.length, shapeFails.join(" | "));
  const envelope = await call("GET", "/api/loyalty/me/cards", { t: T.M1 });
  check("…the { success, data, requestId } routers keep their envelope", envelope.json?.success === true && "requestId" in envelope.json && JSON.stringify(envelope.json.data) === JSON.stringify({ enabled: false, cards: [] }));
  const reads = [["/api/brands", "discounts"], ["/api/engagement/rewards", "rewards"], ["/api/loyalty/me/cards", "loyalty"], ["/api/surplus/listings", "surpriseBox"], ["/api/events/feed", "events"],
    ["/api/jobs/feed", "jobs"], ["/api/resume", "resume"], ["/api/admissions", "scholarships"], ["/api/admin/exchange/all", "scholarships"]];
  const nr = await Promise.all(reads.map(([u]) => call("GET", u, { t: T.M1, newApp: true })));
  check("newer app: 403 FEATURE_OFF with the group, for each", nr.every((x, i) => x.status === 403 && x.json?.code === "FEATURE_OFF" && x.json.group === reads[i][1]), nr.map((x) => `${x.status}:${x.json?.group}`).join(","));
  const writes = [["POST", `/api/promo-codes/generate`], ["POST", `/api/engagement/rewards/${oid()}/redeem`], ["POST", `/api/engagement/voucher-campaigns/${oid()}/claim`], ["POST", "/api/surplus/orders"],
    ["POST", `/api/events/${oid()}/register`], ["POST", `/api/jobs/apply/${oid()}`], ["POST", "/api/resume"], ["POST", "/api/resume/ai/chat/x"], ["POST", "/api/auth/exchange/apply"], ["POST", "/api/admissions/x/save"]];
  const wr = await Promise.all(writes.map(([m, u]) => call(m, u, { t: T.M1, body: {} })));
  check("older app: writes 403 (claiming, redeeming, ordering a box, registering, applying, a resume, scholarship applying)", wr.every((x) => x.status === 403 && x.json?.code === "FEATURE_OFF"), wr.map((x) => x.status).join(","));
  const never = [["GET", `/api/events/ticket/${oid()}`], ["GET", `/api/events/registrations/${oid()}/ticket`], ["POST", `/api/events/registrations/${oid()}/dispute`],
    ["GET", "/api/engagement/drops/today"], ["GET", "/api/engagement/streak/status"], ["GET", "/api/engagement/me"], ["GET", "/api/admin/users/student"], ["POST", "/api/auth/login"], ["GET", "/api/auth/me"]];
  const nv = await Promise.all(never.map(([m, u]) => call(m, u, { t: T.M1, newApp: true, body: {} })));
  check("never gated: own tickets and disputes, points / streaks / the drop (phase 3), the rest of /api/admin and /api/auth", nv.every((x) => x.json?.code !== "FEATURE_OFF"), nv.map((x) => x.status).join(","));
  check("brands, employers, organizers: never (a brand's own offers, an employer's jobs)", (await call("GET", "/api/offers/my-offers", { t: T.B, newApp: true })).status === 299
    && (await call("GET", "/api/jobs/my-jobs", { t: T.E, newApp: true })).status === 299 && (await call("GET", "/api/events/my-events", { t: T.O, newApp: true })).status === 299);
  check("NED, IBA, no university: untouched", (await call("GET", "/api/brands", { t: T.N1, newApp: true })).status === 299 && (await call("GET", "/api/jobs/feed", { t: T.NOUNI, newApp: true })).status === 299);

  console.log("── pushes");
  check("Mehran: offers, jobs, events, resume, scholarship, loyalty pushes not sent", ["new_offer", "new_job", "new_event", "try_resume", "scholarship", "loyalty"].every((t) => !rules.pushAllowed(S("M1"), t)));
  check("…an admin campaign by category: deals near you / events / rewards not sent, tdc news sent", !rules.pushAllowed(S("M1"), "campaign", { category: "dealsNearMe" }) && !rules.pushAllowed(S("M1"), "campaign", { category: "events" }) && rules.pushAllowed(S("M1"), "campaign", { category: "tdcNews" }));
  check("…own ticket / booking / payment pushes: always", ["Event", "event", "Booking", "Payment", "redemption"].every((t) => rules.pushAllowed(S("M1"), t)));
  const gw = reqS("./services/engagement/pushGateway");
  const sentCamp = await gw.send(S("M1"), { type: "campaign", pref: "dealsNearMe", title: "x", body: "y", campaignId: String(oid()) });
  check("the gateway skips a deals campaign for Mehran (campus_rule)", sentCamp?.reason === "campus_rule", JSON.stringify(sentCamp));

  console.log("── audience pickers: \"N students here won't get this\"");
  r = await call("GET", `/api/campus-rules/excluded?group=discounts&universityIds=${S("MEHRAN")},${S("NED")}`, { t: T.B });
  check("a brand picking Mehran + NED: 1 student here won't get this (Mehran)", r.status === 200 && r.json?.data?.students === 1 && r.json.data.universities.length === 1 && r.json.data.universities[0].name === "Mehran University of Engineering and Technology" && r.json.data.label === "Discounts", JSON.stringify(r.json));
  check("…counts and names only", !JSON.stringify(r.json).includes(S("M1")) && !/mehran-one/.test(JSON.stringify(r.json)));
  for (const who of ["E", "O", "A"]) check(`…${who === "E" ? "an employer" : who === "O" ? "an organizer" : "an admin"} can ask too`, (await call("GET", `/api/campus-rules/excluded?group=events&universityIds=${S("MEHRAN")}`, { t: T[who] })).json?.data?.students === 1);
  check("…a student can't", (await call("GET", `/api/campus-rules/excluded?group=events&universityIds=${S("MEHRAN")}`, { t: T.N1 })).status === 403);
  check("…a university without a rule: 0", (await call("GET", `/api/campus-rules/excluded?group=events&universityIds=${S("NED")}`, { t: T.B })).json?.data?.students === 0);

  console.log("── \"allow\": on ONLY for the listed universities (a pilot)");
  r = await call("POST", "/api/admin/features/university-rules/preview", { t: T.A, body: { target: { kind: "group", key: "ai" }, universityIds: [S("NED")], effect: "allow" } });
  check("preview: 1 keeps it (NED), 3 other students lose it, the words to type", r.json?.data?.students === 1 && r.json.data.others === 3 && r.json.data.confirmText === "ai assistant" && r.json.data.theyLose.some((x) => /every other student \(3\) loses it/.test(x)), JSON.stringify(r.json?.data && { s: r.json.data.students, o: r.json.data.others }));
  const allowBody = { target: { kind: "group", key: "ai" }, effect: "allow", universityIds: [S("NED")], reason: "AI pilot at NED" };
  r = await call("POST", "/api/admin/features/university-rules", { t: T.A, body: allowBody });
  check("no typed confirm: refused", r.status === 400 && r.json?.error?.code === "CONFIRM" && /ai assistant/.test(r.json.error.message));
  r = await call("POST", "/api/admin/features/university-rules", { t: T.A, body: { ...allowBody, confirm: "ai" } });
  check("the wrong words: refused", r.status === 400 && r.json?.error?.code === "CONFIRM");
  r = await call("POST", "/api/admin/features/university-rules", { t: T.A, body: { ...allowBody, confirm: "AI Assistant" } });
  check("typed right: saved, logged, \"allow\"", r.status === 200 && r.json?.data?.effect === "allow" && r.json.data.hideExisting === false);
  check("NED's student has it; Mehran, IBA and a student with no university don't", !rules.groupOff("ai", S("N1")) && rules.groupOff("ai", S("M1")) && rules.groupOff("ai", S("I1")) && rules.groupOff("ai", S("NOUNI")));
  check("brands, employers, organizers, admins: never switched off by an allow rule", ["B", "E", "O", "A"].every((k) => !rules.groupOff("ai", S(k))));
  check("…and the gate follows: IBA's AI chat 403, NED's passes", (await call("POST", "/api/v1/chat/message", { t: T.I1, newApp: true, body: {} })).json?.code === "FEATURE_OFF" && (await call("POST", "/api/v1/chat/message", { t: T.N1, newApp: true, body: {} })).status === 299);
  await call("POST", "/api/admin/features/university-rules", { t: T.A, body: { target: { kind: "group", key: "ai" }, universityIds: [S("NED")], reason: "pause the pilot" } });
  check("a restrict rule on the same feature still wins (NED off now)", rules.groupOff("ai", S("N1")));
  r = await call("POST", "/api/admin/features/university-rules", { t: T.A, body: { target: { kind: "flag", key: "resumeCoachV3" }, effect: "allow", universityIds: [S("IBA")], reason: "coach pilot", confirm: "resume coach v3" } });
  check("allow on one feature: resume coach v3 only for IBA", r.status === 200 && flags.isEnabled("resumeCoachV3", { id: S("I1"), role: "student" }) && !flags.isEnabled("resumeCoachV3", { id: S("NOUNI"), role: "student" }));

  server.close();
  const failed = results.filter((x) => !x).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error("CRASH", e); process.exit(1); });
