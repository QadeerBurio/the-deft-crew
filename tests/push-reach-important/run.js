// feat/push-reach-report
//   GET /api/admin/push/reach: per role, total / reachable / noToken / oldBuild / pushOff; counts only, never a user;
//     analytics.view; not behind pushTargeting
//   important campaigns: skip the daily / weekly marketing caps (the audience count too), "relevant" in the push
//     budget, students' own switches still apply; always a second admin's approval
//   node tests/push-reach-important/run.js [serverDir]
const path = require("path");
const h = require(path.join(__dirname, "..", "hiring-fixes", "harness"))(process.argv[2], {
  extraRoutes: [["/api/admin/push", "./routes/adminPush.routes"]],
  models: ["EngagementProfile", "PushCampaign", "PushAudience", "PushLog", "PushBudget"],
});
const { reqS, call, check, oid, user, fake, coll, start, finish } = h;
const token = (id, role) => reqS("jsonwebtoken").sign({ id: String(id), role }, "test-only");
const { Expo } = reqS("expo-server-sdk");
Expo.isExpoPushToken = (t) => typeof t === "string" && t.startsWith("ExponentPushToken[");
const { dayKey } = reqS("./utils/karachiTime");
const job = reqS("./services/push/campaignJob");

const D14 = "d14cdf3a-2494-4d4f-bee0-90f862bf3389";
const OLD = "112506b0-7553-4a1b-afeb-6a37019cc15f";
let n = 0;
const tok = (projectId) => [{ token: `ExponentPushToken[r${++n}]`, platform: "android", ...(projectId ? { projectId } : {}) }];

const ADMIN = oid(); const ADMIN2 = oid(); const STU = oid();
const S = { d14: oid(), noProject: oid(), old: oid(), none: oid(), denied: oid(), pushedToday: oid() };
fake.seed(coll("User"), [
  user(ADMIN, "admin", "Ada Admin", { pushTokens: tok(D14) }),
  user(ADMIN2, "admin", "Ali Admin"),
  user(STU, "student", "Sam Student", { pushTokens: tok(D14), city: "Lahore" }),
  user(S.d14, "student", "Dee Fourteen", { pushTokens: tok(D14), city: "Lahore" }),
  user(S.noProject, "student", "Nora Noproject", { pushTokens: tok(null), city: "Lahore" }),
  user(S.old, "student", "Olly Oldbuild", { pushTokens: tok(OLD), city: "Lahore" }),
  user(S.none, "student", "Nina Notoken", { city: "Lahore" }),
  user(S.denied, "student", "Dan Denied", { pushTokens: tok(D14), city: "Lahore" }),
  user(S.pushedToday, "student", "Pat Pushed", { pushTokens: tok(D14), city: "Lahore" }),
  user(oid(), "brand", "Chai Spot"),
  user(oid(), "brand", "Book Nook", { pushTokens: tok(D14) }),
]);
fake.seed(coll("EngagementProfile"), [
  { _id: oid(), user: S.denied, osPushPermission: "denied", notifPrefs: {}, push: {} },
  { _id: oid(), user: S.pushedToday, notifPrefs: {}, push: { lastPushDay: dayKey(new Date()) } },
]);
const T = { A: token(ADMIN, "admin"), A2: token(ADMIN2, "admin"), STU: token(STU, "student") };
const PERSONAL = /Dee|Nora|Olly|Nina|Dan|Pat|Sam|Ada|Ali|Chai|Book|ExponentPushToken|@/;

(async () => {
  const server = start();

  console.log("── push reach report");
  let r = await call("GET", "/api/admin/push/reach", {});
  check("signed out: refused", r.status === 401 || r.status === 403, String(r.status));
  r = await call("GET", "/api/admin/push/reach", { tok: T.STU });
  check("a student: 403", r.status === 403);
  r = await call("GET", "/api/admin/push/reach", { tok: T.A });
  check("an admin: 200, without the pushTargeting flag", r.status === 200, `${r.status} ${r.text.slice(0, 120)}`);
  const stu = r.json?.byRole?.find((x) => x.role === "student");
  check("students: 7 in all", stu?.total === 7, JSON.stringify(stu));
  check("…reachable: this project's token or one from before projects were recorded (4: Sam, Dee, Nora, Pat)", stu?.reachable === 4, JSON.stringify(stu));
  check("…no token: 1, old build (112506b0 only): 1, notifications off: 1", stu?.noToken === 1 && stu?.oldBuild === 1 && stu?.pushOff === 1);
  check("…the parts add up to the total", stu.reachable + stu.noToken + stu.oldBuild + stu.pushOff === stu.total);
  const br = r.json.byRole.find((x) => x.role === "brand");
  check("brands: 2, one reachable, one without a token", br?.total === 2 && br.reachable === 1 && br.noToken === 1);
  check("all: the sum of every role (11 accounts)", r.json.all?.total === 11 && r.json.all.reachable === 6, JSON.stringify(r.json.all));
  check("counts only: no name, e-mail, token or id in the answer", !PERSONAL.test(r.text) && !/[a-f0-9]{24}/.test(r.text));

  console.log("── important campaigns");
  process.env.FLAG_PUSH_TARGETING = "on";
  const B = "/api/admin/push/campaigns";
  const draft = (extra = {}) => ({ name: "exam timetable", category: "tdcNews", title: "exam timetable is out", body: "check the new dates now.", deepLink: { route: "Home" }, audience: { filters: { cities: ["Lahore"] } }, ...extra });
  r = await call("POST", "/api/admin/push/audience/count", { tok: T.A, body: { filters: { cities: ["Lahore"] }, category: "tdcNews", campaign: true } });
  const normal = r.json;
  r = await call("POST", "/api/admin/push/audience/count", { tok: T.A, body: { filters: { cities: ["Lahore"] }, category: "tdcNews", campaign: true, important: true } });
  const imp = r.json;
  check("count: a student who already had today's push is over the cap for a normal campaign", normal?.notReachable?.overCap === 1, JSON.stringify(normal));
  check("…but reachable for an important one", imp?.notReachable?.overCap === 0 && imp.reachable === normal.reachable + 1, `${normal?.reachable} → ${imp?.reachable}`);
  check("…old build, no token and notifications off stay unreachable either way", imp.notReachable.noToken === 1 && imp.notReachable.otherProject === 1 && imp.notReachable.pushOff === 1);

  r = await call("POST", B, { tok: T.A, body: draft({ important: true }) });
  check("a draft can be marked important", r.status === 201 && r.json?.important === true, `${r.status} ${r.text.slice(0, 160)}`);
  const impId = r.json._id;
  r = await call("POST", B, { tok: T.A, body: draft() });
  check("…a normal one isn't", r.status === 201 && r.json?.important === false);
  const normId = r.json._id;
  r = await call("POST", `${B}/${normId}/submit`, { tok: T.A, body: {} });
  check("a small normal campaign: approved at once", r.status === 200 && r.json?.status === "approved", `${r.status} ${r.json?.status}`);
  r = await call("POST", `${B}/${impId}/submit`, { tok: T.A, body: {} });
  check("a small important campaign: waits for a second admin", r.status === 200 && r.json?.status === "pending_approval" && r.json.approval?.required === true, `${r.status} ${r.json?.status}`);
  check("…counted with the caps skipped (Sam, Dee, Nora + Pat = 4; a normal one: 3)", r.json?.reachableAtSubmit === 4 && normal.reachable === 3, String(r.json?.reachableAtSubmit));
  r = await call("POST", `${B}/${impId}/approve`, { tok: T.A, body: {} });
  check("…whoever submitted it can't approve it", r.status === 403);
  r = await call("PUT", `${B}/${impId}`, { tok: T.A, body: { important: false } });
  check("unmarking it is an edit: back to draft (counted and approved again)", r.status === 200 && r.json?.important === false && r.json?.status === "draft");

  console.log("── the job's sends");
  const sends = [];
  const gateway = { send: async (id, msg) => { sends.push(msg); return { sent: true }; } };
  const User = reqS("./models/User");
  const q = { _id: { $in: [S.d14] } };
  await job._test.sendBatch({ _id: oid(), important: true, title: "t", body: "b", category: "tdcNews", deepLink: { route: "Home" } }, q, new Date(), gateway);
  check("important: past the daily / weekly caps (essential), 'relevant' in the push budget", sends[0]?.essential === true && sends[0]?.budgetClass === "relevant" && sends[0]?.pref === "tdcNews", JSON.stringify(sends[0]));
  await job._test.sendBatch({ _id: oid(), title: "t", body: "b", category: "tdcNews", deepLink: { route: "Home" } }, q, new Date(), gateway);
  check("normal: as before ('broadcast', the caps apply)", sends[1]?.essential === false && sends[1]?.budgetClass === "broadcast");
  void User;

  console.log("── the rules on their own");
  const audience = reqS("./services/push/audience");
  const budget = reqS("./services/pushBudget");
  const origModes = budget.modesOn;
  budget.modesOn = () => true;
  const u = { _id: oid(), role: "student" };
  check("'important only' mode: off for normal campaigns, on for important ones", audience.pushOff(u, { notifPrefs: { mode: "important" } }) === true && audience.pushOff(u, { notifPrefs: { mode: "important" } }, { important: true }) === false);
  check("quiet mode and a phone that said no: off for both", audience.pushOff(u, { notifPrefs: { mode: "quiet" } }, { important: true }) === true && audience.pushOff(u, { osPushPermission: "denied" }, { important: true }) === true);
  budget.modesOn = origModes;

  finish(server);
})();
