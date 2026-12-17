// feat/university-rules (owner, 17 Dec 2026), phase 1: features switched off for the students of some universities.
// Groups social, messages, skillshare, ai (utils/featureGroups.js, shared with the app). Checks:
//   who a rule covers (the university id, rows merged into it, an exact name; never a student with no / another
//   university); the order (kill switch → account row → university rule → role default → Railway); the gates
//   (newer app 403 FEATURE_OFF; older app: every read route's empty answer, writes 403; never-gated paths pass);
//   existing posts / comments / stories / listings / profiles hidden while the rule says so and back after it goes;
//   pushes (never security / account / payment); the chat socket (direct chats, Skillshare chats); /api/app/flags/me;
//   the admin API (reason, admin log, counts only, merge first, never-blockable switches, restrict only); the change of
//   university held for an admin; the registry is the same file in the app; no stored data changed.
//   node tests/university-rules/run.js [serverDir]     (TDC_APP_DIR: the app repo, for the shared-file check)
const path = require("path");
const fs = require("fs");
const http = require("http");
const Module = require("module");

const SERVER = path.resolve(process.argv[2] || path.join(__dirname, "..", ".."));
const reqS = Module.createRequire(path.join(SERVER, "server.js"));
process.env.JWT_SECRET = "test-only";
process.env.DISABLE_NOTIFICATION_PUSH = "true";
for (const k of ["MONGO_URI", "MONGODB_URI", "REDIS_URL", "APP_ENV", "RAILWAY_ENVIRONMENT_NAME", "META_EVENTS_ENABLED"]) delete process.env[k];
for (const k of Object.keys(process.env)) if (/^(FLAG|JOB)_/.test(k)) delete process.env[k];

class Expo {
  static isExpoPushToken(t) { return /^ExponentPushToken\[/.test(String(t)); }
  chunkPushNotifications(m) { return [m]; }
  async sendPushNotificationsAsync(ms) { sent.push(...ms); return ms.map(() => ({ status: "ok", id: "ticket" })); }
  chunkPushNotificationReceiptIds(ids) { return [ids]; }
  async getPushNotificationReceiptsAsync() { return {}; }
}
const sent = [];
const passThrough = () => (req, res, next) => next();
const multerLike = { single: passThrough, array: passThrough, fields: passThrough, any: passThrough, none: passThrough };
const cloudConfig = new Proxy({ cloudinary: { config: () => ({}), uploader: { destroy: async () => ({}) }, url: () => "", api: {} } }, { get: (t, k) => (k in t ? t[k] : multerLike) });
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "dotenv") return { config: () => ({ parsed: {} }) };
  if (request === "expo-server-sdk") return { Expo };
  const resolved = (() => { try { return Module._resolveFilename(request, parent, isMain); } catch { return ""; } })();
  if (resolved.endsWith(path.join("utils", "mailer.js"))) return { sendMail: async () => ({ sent: true }), logMailerStatus: () => {}, mailProvider: "test" };
  if (resolved.endsWith(path.join("config", "cloudinary.js"))) return cloudConfig;
  return origLoad.apply(this, arguments);
};
const axios = reqS("axios");
for (const m of ["get", "post", "put", "patch", "delete"]) axios[m] = async (url) => { throw new Error(`network blocked in test: ${m} ${url}`); };

const mongoose = reqS("mongoose");
const fake = require(path.join(SERVER, "tests", "hide-user-secrets", "fake-mongo"));
fake.install(mongoose, mongoose.Types.ObjectId, { unique: true, interleave: true });

const express = reqS("express");
const jwt = reqS("jsonwebtoken");
for (const m of ["User", "University", "FeatureAccess", "FeatureDefault", "AdminActionLog", "UniversityRule", "UniversityChangeRequest", "Post", "Story", "Listing", "Match", "Inquiry", "Chat", "BlockedUser", "Confession"]) { try { reqS(`./models/${m}`); } catch { /* optional */ } }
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
app.use("/api/universities", reqS("./routes/university.routes"));
app.use("/api/me", reqS("./routes/meAudiencePrompt.routes"));
app.use("/api/social", reqS("./routes/social.routes"));
app.use("/api/listings", reqS("./routes/listing.routes"));
// behind every gated prefix without a real router here: a stand-in that says "the gate let it through"
for (const p of gates.PREFIXES) app.use(p, (req, res) => res.status(299).json({ passed: true }));

const oid = () => new mongoose.Types.ObjectId();
const ids = {};
for (const k of ["MEHRAN", "MEHRAN_OLD", "MEHRAN_TYPED", "NED", "M1", "M2", "M3", "NOUNI", "N1", "N2", "A", "B"]) ids[k] = oid();
const now = new Date();
const user = (id, role, name, extra = {}) => ({ _id: id, name, email: `${name}@test.local`, role, status: "Verified", accountStatus: "active", createdAt: now, updatedAt: now, ...extra });
fake.seed(coll("University"), [
  { _id: ids.MEHRAN, name: "Mehran University of Engineering and Technology", status: "approved", aliases: ["MUET"], city: "Jamshoro", studentCount: 3 },
  { _id: ids.MEHRAN_OLD, name: "Mehran Uni Jamshoro", status: "hidden", mergedInto: ids.MEHRAN },
  { _id: ids.MEHRAN_TYPED, name: "Mehran University of Engineering & Technology" }, // an old signup row, never matched: exact name
  { _id: ids.NED, name: "NED University", status: "approved", city: "Karachi", studentCount: 2 },
  { _id: oid(), name: "Mehran Engg Univ", source: "signup" }, // looks like it: "merge first" in the preview
]);
const TOKEN = (n) => [{ token: `ExponentPushToken[${n}]` }];
fake.seed(coll("User"), [
  user(ids.M1, "student", "mehran-one", { university: ids.MEHRAN, universityName: "Mehran University of Engineering and Technology", pushTokens: TOKEN("m1") }),
  user(ids.M2, "student", "mehran-merged", { university: ids.MEHRAN_OLD, universityName: "Mehran Uni Jamshoro" }),
  user(ids.M3, "student", "mehran-typed", { university: ids.MEHRAN_TYPED, universityName: "" }),
  user(ids.NOUNI, "student", "no-uni"),
  user(ids.N1, "student", "ned-one", { university: ids.NED, universityName: "NED University", pushTokens: TOKEN("n1") }),
  user(ids.N2, "student", "ned-two", { university: ids.NED, universityName: "NED University" }),
  user(ids.A, "admin", "Ayesha Admin"),
  user(ids.B, "brand", "brandco", { university: ids.MEHRAN }), // a brand is never a student: never covered
]);
const POSTS = { M1: oid(), N1: oid() };
fake.seed(coll("Post"), [
  { _id: POSTS.M1, author: ids.M1, text: "mehran post", likes: [], comments: [], createdAt: new Date(now - 1000) },
  { _id: POSTS.N1, author: ids.N1, text: "ned post", likes: [], comments: [{ _id: oid(), user: ids.M1, text: "comment by mehran" }, { _id: oid(), user: ids.N2, text: "comment by ned" }], createdAt: now },
]);
const LISTINGS = { M1: oid(), N1: oid() };
fake.seed(coll("Listing"), [
  { _id: LISTINGS.M1, ownerId: ids.M1, type: "offer", title: "mehran listing", status: "open", createdAt: now },
  { _id: LISTINGS.N1, ownerId: ids.N1, type: "offer", title: "ned listing", status: "open", createdAt: now },
]);
const CONV = { DM: oid(), MATCH: oid() };
fake.seed(coll("Match"), [{ _id: oid(), conversationId: CONV.MATCH, listingOwnerId: ids.N1, offerorId: ids.M1 }]);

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
const rows = (Model, f = () => true) => (fake.STORE.get(coll(Model)) || []).filter(f);
const snapshot = () => JSON.stringify(["Post", "Listing", "Match"].map((m) => rows(m).map((r) => ({ ...r, updatedAt: undefined })).sort((a, b) => String(a._id).localeCompare(String(b._id)))));
const S = (k) => String(ids[k]);
// a sample path for a route pattern (":id" style segments → an id)
const sample = (re) => {
  const src = re.source.replace(/^\^/, "").replace(/\$$/, "").replace(/\\\//g, "/").replace(/\[\^\/\]\+/g, String(oid())).replace(/\(\/\|\$\)/g, "").replace(/\((mute\|archive)\)/, "mute");
  return /[\\()[\]|*+?]/.test(src) ? null : src;
};

(async () => {
  const server = app.listen(0); PORT = server.address().port;
  const T = { A: tok("A", "admin"), M1: tok("M1"), M2: tok("M2"), M3: tok("M3"), NOUNI: tok("NOUNI"), N1: tok("N1"), N2: tok("N2"), B: tok("B", "brand") };
  await access.load();
  const before = snapshot();

  console.log("── 0. the registry");
  const appDir = process.env.TDC_APP_DIR ? path.resolve(process.env.TDC_APP_DIR) : path.join(SERVER, "..", "Testting");
  const appCopy = path.join(appDir, "app", "src", "utils", "featureGroups.js");
  if (fs.existsSync(appCopy)) check("utils/featureGroups.js is byte-identical in the app", fs.readFileSync(appCopy, "utf8").replace(/\r\n/g, "\n") === fs.readFileSync(path.join(SERVER, "utils", "featureGroups.js"), "utf8").replace(/\r\n/g, "\n"));
  else check("(app repo not found: the shared-file check is skipped)", true);
  check("phase 1 groups first: social, messages, skillshare, ai (phase 2 adds more)", groups.GROUP_KEYS.slice(0, 4).join() === "social,messages,skillshare,ai");
  check("chat pushes: a Skillshare chat is skillshare, a career / brand / box chat is no group, a direct chat is messages",
    groups.groupOfPush("message", { route: "MatchChat" }) === "skillshare" && groups.groupOfPush("message", { route: "InquiryChat" }) === "skillshare"
    && groups.groupOfPush("message", { route: "JobChat" }) === null && groups.groupOfPush("message", { route: "MessagesScreen" }) === "messages" && groups.groupOfPush("message", {}) === "messages");
  check("security / account / payment pushes belong to no group", ["System", "Security", "Payment", "account_suspended", "transactional"].every((t) => groups.groupOfPush(t) === null));
  check("settings, privacy, help, profile screens belong to no group", groups.NEVER_ROUTES.every((r) => groups.groupOfRoute(r) === null) && groups.groupOfRoute("FeedScreen") === "social" && groups.groupOfRoute("MatchChat") === "skillshare");

  console.log("── 1. no rule: nothing changes");
  check("no rule: every gate lets everything through", (await call("GET", "/api/social/feed", { t: T.M1, newApp: true })).status === 200 && (await call("POST", "/api/v1/chat/message", { t: T.M1, body: {} })).status === 299);
  check("no rule: flags/me has no campusOff key", !Object.keys((await call("GET", "/api/app/flags/me", { t: T.M1 })).json || {}).some((k) => k.startsWith("campusOff_")));

  console.log("── 2. the admin API");
  let r = await call("POST", "/api/admin/features/university-rules", { t: T.A, body: { target: { kind: "group", key: "social" }, universityIds: [S("MEHRAN")] } });
  check("a reason is required", r.status === 400 && r.json?.error?.code === "REASON");
  r = await call("POST", "/api/admin/features/university-rules", { t: T.A, body: { target: { kind: "group", key: "social" }, universityIds: [S("MEHRAN_TYPED")], reason: "pilot" } });
  check("an unmatched name: merge first", r.status === 400 && r.json?.error?.code === "MERGE_FIRST");
  r = await call("POST", "/api/admin/features/university-rules", { t: T.A, body: { target: { kind: "flag", key: "adminRbacEnforce" }, universityIds: [S("MEHRAN")], reason: "x x x" } });
  check("a security switch can't be set per university", r.status === 400);
  r = await call("POST", "/api/admin/features/university-rules", { t: T.A, body: { target: { kind: "flag", key: "launchV2" }, universityIds: [S("MEHRAN")], reason: "x x x" } });
  check("a launch master can't either", r.status === 400 && r.json?.error?.code === "NEVER_BLOCKABLE");
  r = await call("POST", "/api/admin/features/university-rules", { t: T.A, body: { target: { kind: "flag", key: "storeConnectV1" }, universityIds: [S("MEHRAN")], reason: "x x x" } });
  check("a brand-only feature can't (rules are for students)", r.status === 400);
  r = await call("POST", "/api/admin/features/university-rules", { t: T.A, body: { target: { kind: "group", key: "social" }, effect: "allow", universityIds: [S("MEHRAN")], reason: "x x x" } });
  check("\"allow\" needs the feature's name typed to confirm (phase 2)", r.status === 400 && r.json?.error?.code === "CONFIRM");
  r = await call("POST", "/api/admin/features/university-rules", { t: T.B, body: { target: { kind: "group", key: "social" }, universityIds: [S("MEHRAN")], reason: "x x x" } });
  check("admins only", r.status === 403);
  r = await call("GET", "/api/admin/features/university-rules/universities?q=mehran", { t: T.A });
  const picker = r.json?.data || [];
  check("the picker: the approved one, and unmatched names marked merge first (merged rows never)", picker.some((u) => u.id === S("MEHRAN") && u.approved && !u.mergeFirst) && picker.some((u) => u.id === S("MEHRAN_TYPED") && u.mergeFirst) && !picker.some((u) => u.id === S("MEHRAN_OLD")), JSON.stringify(picker.map((u) => u.name)));
  r = await call("POST", "/api/admin/features/university-rules/preview", { t: T.A, body: { target: { kind: "group", key: "social" }, universityIds: [S("MEHRAN")], hideExisting: true } });
  const pv = r.json?.data;
  check("preview: 3 students (by id, merged row, exact name); a brand and no-university students never", pv?.students === 3 && pv.universities[0].students === 3, JSON.stringify(pv && { students: pv.students }));
  check("preview: what they will see, in plain words", Array.isArray(pv?.theyLose) && pv.theyLose.some((x) => /Social tab/.test(x)) && pv.theyLose.some((x) => /hidden from other students/.test(x)) && pv.theyLose.some((x) => /available for your campus yet/.test(x)));
  check("preview: a look-alike unmatched name with students to merge first", (pv?.unmatched || []).some((u) => /Mehran/.test(u.name) && u.students >= 1));
  check("preview: counts and names only, never a student's id or name", !/mehran-one|mehran-typed|no-uni/.test(JSON.stringify(pv)) && ![S("M1"), S("M2"), S("M3")].some((id) => JSON.stringify(pv).includes(id)));
  r = await call("POST", "/api/admin/features/university-rules", { t: T.A, body: { target: { kind: "group", key: "social" }, universityIds: [S("MEHRAN")], hideExisting: true, reason: "campus pilot: social off" } });
  const socialRule = r.json?.data;
  check("rule made: who, when, why, 3 students", r.status === 200 && socialRule?.active && socialRule.students === 3 && socialRule.reason === "campus pilot: social off" && socialRule.setBy?.name === "Ayesha Admin", JSON.stringify(socialRule));
  check("admin log: the rule, with the universities and the reason", rows("AdminActionLog", (l) => l.action === "feature.university_rule" && /campus pilot/.test(l.reason)).length === 1);
  for (const key of ["messages", "skillshare", "ai"]) await call("POST", "/api/admin/features/university-rules", { t: T.A, body: { target: { kind: "group", key }, universityIds: [S("MEHRAN")], hideExisting: true, reason: `pilot ${key} off` } });
  r = await call("GET", "/api/admin/features/university-rules", { t: T.A });
  check("the list: 4 active rules, counts only", (r.json?.data || []).filter((x) => x.active).length === 4 && !JSON.stringify(r.json).includes(S("M1")));

  console.log("── 3. who is covered");
  check("Mehran by id, by a merged row, by its exact name: social off", ["M1", "M2", "M3"].every((k) => rules.groupOff("social", S(k))));
  check("NED students and a student with no university: never", !rules.groupOff("social", S("N1")) && !rules.groupOff("social", S("NOUNI")));
  check("a brand at Mehran: never (students only)", !rules.groupOff("social", S("B")));

  console.log("── 4. the order: kill switch → account row → university rule → role default → Railway");
  check("a social flag (confessionsV2, on via launch) is off for Mehran: the launch switch never turns it back on", !flags.isEnabled("confessionsV2", { id: S("M1"), role: "student" }) && flags.flagState("confessionsV2", { id: S("M1"), role: "student" }).source === "university");
  check("…and still on (via launch) for NED", flags.isEnabled("confessionsV2", { id: S("N1"), role: "student" }));
  flags.applyAdminAccess("confessionsV2", S("M2"), true);
  check("the account's own row (forced on) beats the rule", flags.isEnabled("confessionsV2", { id: S("M2"), role: "student" }));
  flags.applyAdminAccess("confessionsV2", S("M2"), null);
  process.env.FLAG_RESUME_COACH_V3 = "off";
  check("the kill switch beats everything (a flag outside the groups is untouched by the rule otherwise)", !flags.isEnabled("resumeCoachV3", { id: S("N1"), role: "student" }) && flags.flagState("resumeCoachV3", { id: S("M1"), role: "student" }).source === "kill");
  delete process.env.FLAG_RESUME_COACH_V3;
  check("a feature outside the 4 groups is untouched (resume coach v3 on for Mehran)", flags.isEnabled("resumeCoachV3", { id: S("M1"), role: "student" }));

  console.log("── 5. flags/me");
  r = await call("GET", "/api/app/flags/me", { t: T.M1 });
  check("Mehran: campusOff_social / messages / skillshare / ai true", ["social", "messages", "skillshare", "ai"].every((g) => r.json?.[`campusOff_${g}`] === true) && r.json?.confessionsV2 === false);
  r = await call("GET", "/api/app/flags/me", { t: T.N1 });
  check("NED: no campusOff key at all", !Object.keys(r.json || {}).some((k) => k.startsWith("campusOff_")));

  console.log("── 6. the gates: newer app 403, older app empty, writes 403, never-gated paths pass");
  r = await call("GET", "/api/social/feed", { t: T.M1, newApp: true });
  check("newer app: 403 FEATURE_OFF, \"not available for your campus yet\"", r.status === 403 && r.json?.code === "FEATURE_OFF" && r.json.group === "social" && /available for your campus yet/.test(r.json.message));
  let shapes = 0; let shapeFails = [];
  for (const [prefix, table] of Object.entries(gates.ROUTES)) {
    for (const [meth, re, group, empty] of table) {
      if (meth !== "GET" || !["social", "messages", "skillshare", "ai"].includes(group)) continue; // phase 2's groups: tests/university-rules-2
      const p = sample(re); if (!p) continue;
      const got = await call("GET", prefix + p, { t: T.M1 });
      const want = empty === gates.NOT_FOUND ? 404 : 200;
      const okShape = got.status === want && (want === 404 || JSON.stringify(got.json) === JSON.stringify(empty));
      shapes++; if (!okShape) shapeFails.push(`${prefix}${p} ${got.status}`);
    }
  }
  check(`older app: every read route of the 4 groups answers its exact empty shape (${shapes} routes)`, shapes >= 30 && !shapeFails.length, shapeFails.join(", "));
  check("older app: the feed is { posts: [], hasMore: false } (its screen reads res.data.posts)", JSON.stringify((await call("GET", "/api/social/feed", { t: T.M1 })).json) === JSON.stringify({ posts: [], hasMore: false }));
  check("older app: a post, a profile, a listing: the route's own 404", (await call("GET", `/api/social/posts/${POSTS.N1}`, { t: T.M1 })).status === 404 && (await call("GET", `/api/listings/${LISTINGS.N1}`, { t: T.M1 })).status === 404);
  const writes = [["POST", "/api/social/create-post"], ["PUT", `/api/social/posts/like/${POSTS.N1}`], ["POST", "/api/social/confessions/create"], ["POST", "/api/social/conversations/get-or-create"], ["POST", "/api/listings"], ["POST", "/api/skill-offers"], ["POST", "/api/inquiries"], ["POST", "/api/v1/chat/message"], ["POST", "/api/v1/chat/stream"]];
  const wr = await Promise.all(writes.map(([m, u]) => call(m, u, { t: T.M1, body: {} })));
  check("older app: writes get 403 FEATURE_OFF (posting, liking, confessions, chats, listings, offers, AI)", wr.every((x) => x.status === 403 && x.json?.code === "FEATURE_OFF"), wr.map((x) => x.status).join(","));
  const never = [["POST", `/api/social/user/report/${S("N1")}`], ["POST", `/api/social/user/block/${S("N1")}`], ["GET", "/api/social/user/blocked"], ["PUT", "/api/social/profile/update"], ["DELETE", `/api/social/posts/${oid()}`], ["DELETE", `/api/social/confessions/${oid()}`], ["DELETE", `/api/listings/${oid()}`], ["PATCH", `/api/listings/${oid()}/close`], ["POST", "/api/chat/upload"], ["GET", "/api/social/admin/reports"]];
  const nv = await Promise.all(never.map(([m, u]) => call(m, u, { t: T.M1, newApp: true, body: {} })));
  check("never gated: report, block, blocked list, edit profile, delete my post / confession / listing, close my listing, uploads, admin", nv.every((x) => x.json?.code !== "FEATURE_OFF"), nv.map((x) => x.status).join(","));
  r = await call("POST", "/api/v1/chat/message", { t: T.N1, body: {} });
  check("other universities: untouched (NED's AI chat passes the gate)", r.status === 299);
  check("guests: untouched", (await call("GET", "/api/listings")).json?.code !== "FEATURE_OFF");
  r = await call("POST", "/api/social/conversations/get-or-create", { t: T.N1, newApp: true, body: { recipientId: S("M1") } });
  check("starting a direct chat with a Mehran student: refused, \"can't get messages right now\"", r.status === 403 && r.json?.code === "TARGET_OFF");

  console.log("── 7. existing content hidden from others (nothing deleted), back when the rule goes");
  let feed = await call("GET", "/api/social/feed", { t: T.N2 });
  const feedTexts = (feed.json?.posts || []).map((p) => p.text);
  check("NED's feed: the Mehran post is hidden", feed.status === 200 && feedTexts.includes("ned post") && !feedTexts.includes("mehran post"), JSON.stringify(feedTexts));
  const nedPost = (feed.json?.posts || []).find((p) => p.text === "ned post");
  check("…and a Mehran student's comment on a NED post", nedPost && nedPost.comments.every((c) => c.text !== "comment by mehran") && nedPost.comments.some((c) => c.text === "comment by ned"));
  check("the Mehran post by link: 404", (await call("GET", `/api/social/posts/${POSTS.M1}`, { t: T.N2 })).status === 404);
  check("the Mehran student's social profile: 404 for others", (await call("GET", `/api/social/profile/${S("M1")}`, { t: T.N2 })).status === 404);
  const lst = await call("GET", "/api/listings", { t: T.N2 });
  const lstTitles = (Array.isArray(lst.json) ? lst.json : []).map((l) => l.title);
  check("Skillshare: the Mehran listing is hidden, NED's shows", lstTitles.includes("ned listing") && !lstTitles.includes("mehran listing"), JSON.stringify(lstTitles));
  check("…its link: 404", (await call("GET", `/api/listings/${LISTINGS.M1}`, { t: T.N2 })).status === 404);
  check("nothing stored changed while the rule is on", snapshot() === before);

  console.log("── 8. pushes");
  check("a like / mention / social post / skillshare / direct chat push: not for Mehran", ["like", "mention", "social_post", "skillshare_listing"].every((t) => !rules.pushAllowed(S("M1"), t)) && !rules.pushAllowed(S("M1"), "message", { route: "MessagesScreen" }));
  check("security, account, payment, suspension pushes: always", ["System", "Security", "Payment", "account_suspended", "transactional", "redemption"].every((t) => rules.pushAllowed(S("M1"), t)));
  check("pushes of other features (jobs, events, offers): untouched", ["new_job", "event", "new_offer", "daily_drop"].every((t) => rules.pushAllowed(S("M1"), t)));
  check("NED: every push as before", rules.pushAllowed(S("N1"), "like") && rules.pushAllowed(S("N1"), "message"));
  const { sendToUser } = reqS("./utils/pushNotification");
  const r1 = await sendToUser(S("M1"), "new like", "x", { type: "like" });
  check("sendToUser: a social push to a Mehran student is not sent (campus_rule)", r1?.sent === false && r1.reason === "campus_rule", JSON.stringify(r1));
  const gw = reqS("./services/engagement/pushGateway");
  const r2 = await gw.send(S("M1"), { type: "social_post", title: "x", body: "y" });
  check("the engagement gateway too", r2?.sent === false && r2.reason === "campus_rule", JSON.stringify(r2));

  console.log("── 9. the chat socket");
  let v = await gates.socketSendAllowed({ senderId: S("M1"), conversationId: String(CONV.DM), participants: [ids.M1, ids.N1] });
  check("a Mehran student sending in a direct chat: refused", !v.ok && v.code === "FEATURE_OFF" && v.group === "messages");
  v = await gates.socketSendAllowed({ senderId: S("N1"), conversationId: String(CONV.DM), participants: [ids.M1, ids.N1] });
  check("a NED student writing to a Mehran student in a direct chat: refused (they can't read it)", !v.ok && v.code === "TARGET_OFF");
  v = await gates.socketSendAllowed({ senderId: S("N1"), conversationId: String(oid()), participants: [ids.N1, ids.N2] });
  check("two NED students: as before", v.ok);
  check("a match conversation is a Skillshare chat, not a direct chat", (await gates.conversationGroup(String(CONV.MATCH))) === "skillshare" && (await gates.conversationGroup(String(CONV.DM))) === "messages");

  console.log("── 10. the change of university is held while a rule applies");
  r = await call("PUT", "/api/universities/mine", { t: T.M1, body: { universityId: S("NED") } });
  check("a Mehran student moving to NED: held (202, pending), nothing changed yet", r.status === 202 && r.json?.data?.pending === true && String(rows("User", (u) => String(u._id) === S("M1"))[0].university) === S("MEHRAN"));
  r = await call("PUT", "/api/universities/mine", { t: T.N1, body: { universityId: S("MEHRAN") } });
  check("a NED student moving to Mehran: held too", r.status === 202 && r.json?.data?.pending === true);
  r = await call("PUT", "/api/universities/mine", { t: T.NOUNI, body: { universityId: S("MEHRAN") } });
  check("a first university (none before): never held", r.status === 200 && String(rows("User", (u) => String(u._id) === S("NOUNI"))[0].university) === S("MEHRAN"));
  r = await call("POST", "/api/me/audience-prompt", { t: T.N2, body: { universityId: S("MEHRAN") } });
  check("the audience prompt: held as well", r.status === 202 && r.json?.data?.pending === true);
  r = await call("GET", "/api/admin/features/university-changes", { t: T.A });
  const reqs = r.json?.data || [];
  check("the admin sees 3 requests (names only)", reqs.length === 3 && reqs.every((x) => x.toName && x.student));
  const m1req = reqs.find((x) => x.student === "mehran-one");
  r = await call("POST", `/api/admin/features/university-changes/${m1req.id}`, { t: T.A, body: { approve: true, reason: "moved campus, checked" } });
  check("approve: the change is made then, and logged", r.status === 200 && String(rows("User", (u) => String(u._id) === S("M1"))[0].university) === S("NED") && rows("AdminActionLog", (l) => l.action === "university.change_approved").length === 1);
  const n1req = reqs.find((x) => x.student === "ned-one");
  r = await call("POST", `/api/admin/features/university-changes/${n1req.id}`, { t: T.A, body: { approve: false, reason: "not a Mehran student" } });
  check("decline: nothing changes", r.status === 200 && String(rows("User", (u) => String(u._id) === S("N1"))[0].university) === S("NED"));
  check("after the approved move, the student is no longer covered", !rules.groupOff("social", S("M1")));
  // put the data back as it was for the rest
  await reqS("./models/User").updateOne({ _id: ids.M1 }, { $set: { university: ids.MEHRAN, universityName: "Mehran University of Engineering and Technology" } });
  await reqS("./models/User").updateOne({ _id: ids.NOUNI }, { $unset: { university: 1, universityName: 1 } });
  await access.load();

  console.log("── 11. hideExisting off, then the rule removed: everything shows again");
  r = await call("DELETE", `/api/admin/features/university-rules/${socialRule.id}`, { t: T.A, body: {} });
  check("removing needs a reason", r.status === 400);
  r = await call("DELETE", `/api/admin/features/university-rules/${socialRule.id}`, { t: T.A, body: { reason: "pilot over" } });
  check("removed (kept in the list as removed, logged)", r.status === 200 && rows("UniversityRule", (x) => String(x._id) === socialRule.id)[0].active === false && rows("AdminActionLog", (l) => l.action === "feature.university_rule_removed").length === 1);
  feed = await call("GET", "/api/social/feed", { t: T.N2 });
  check("the Mehran post and comment show again", (feed.json?.posts || []).some((p) => p.text === "mehran post") && (feed.json?.posts || []).find((p) => p.text === "ned post")?.comments.some((c) => c.text === "comment by mehran"));
  check("Mehran's social is back (newer app gets the feed)", (await call("GET", "/api/social/feed", { t: T.M1, newApp: true })).status === 200 && flags.isEnabled("confessionsV2", { id: S("M1"), role: "student" }));
  r = await call("POST", "/api/admin/features/university-rules", { t: T.A, body: { target: { kind: "group", key: "social" }, universityIds: [S("MEHRAN")], hideExisting: false, reason: "off, posts stay" } });
  feed = await call("GET", "/api/social/feed", { t: T.N2 });
  check("a rule with \"hide their existing posts\" off: the posts stay visible to others", rules.groupOff("social", S("M1")) && (feed.json?.posts || []).some((p) => p.text === "mehran post"));
  check("skillshare still hides (its own rule has it on)", !(((await call("GET", "/api/listings", { t: T.N2 })).json) || []).some((l) => l.title === "mehran listing"));
  check("no stored data changed at any point (posts, comments, listings, matches)", snapshot() === before);

  server.close();
  const failed = results.filter((x) => !x).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error("CRASH", e); process.exit(1); });
