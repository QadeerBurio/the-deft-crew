// fix/batch1-admin-push: the admin push fixes
//   admin guard (middleware/adminAccount.js) on /api/admin/crew, /api/admin/engagement, /api/admin/store-connections:
//     signed out / guest → 401 SIGN_IN_REQUIRED (was 500 "Cast to ObjectId failed"), a student → 403, an admin → in
//   GET  /api/admin/engagement/nudge-targets  every inactive student / every streak at risk (not the first 500 profiles)
//   POST /api/admin/engagement/nudge-bulk     sends to all of them; sent / skipped (reason) / failed; 409 while running
//   GET  /api/admin/engagement/profiles       total = every profile
//   broadcasts: sent / skipped (reason) / failed (a phone without a usable token is "skipped: no_valid_token")
//   500 answers never carry the internal error text (utils/safeError.js); unknown errors → JSON (server.js)
//   node tests/batch1-admin-push/run.js [serverDir]
const path = require("path");
const fs = require("fs");
const h = require("../hiring-fixes/harness")(process.argv[2], {
  extraRoutes: [
    ["/api/admin/crew", "./routes/adminCrew.routes"],
    ["/api/admin/engagement", "./routes/adminEngagement.routes"],
    ["/api/admin/store-connections", "./routes/adminStoreConnections.routes"],
  ],
  models: ["EngagementProfile", "PushLog", "PartnerApplication", "PartnerPost", "AmbassadorWebApplication", "Credential", "Campaign"],
});
const { call, check, oid, user, token, fake, coll, reqS, SERVER } = h;
const { dayKey } = reqS("./utils/karachiTime");

const DAY = 24 * 60 * 60 * 1000;
const now = Date.now();
const ADMIN = oid(); const STU = oid();
const students = [];
const profiles = [];
// 620 students: more than the 500 profiles the Push Center used to load, and more than the 100 it used to send to
for (let i = 0; i < 620; i += 1) {
  const id = oid();
  students.push({ ...user(id, "student", `Student ${i}`), email: `s${i}@uni.pk` });
  if (i < 20) continue; // 20 without a profile: never active → inactive
  const active = i < 120; // 100 active today
  profiles.push({
    _id: oid(), user: id,
    stats: { lastActiveAt: new Date(active ? now - 60 * 60 * 1000 : now - (3 + (i % 40)) * DAY) },
    points: { balance: i },
    streak: i >= 120 && i < 250 ? { count: 2 + (i % 5), best: 9, lastActionDay: "2020-01-01", freezesLeft: 1 } : { count: 0 },
  });
}
// one streak kept today: not at risk
profiles[0].streak = { count: 5, best: 5, lastActionDay: dayKey(new Date()), freezesLeft: 1 };
fake.seed(coll("User"), [
  user(ADMIN, "admin", "Ada Admin"),
  user(STU, "student", "Sam Student"),
  { ...user(oid(), "student", "Tok Holder"), pushTokens: [{ token: "not-an-expo-token" }] },
  ...students,
]);
fake.seed(coll("EngagementProfile"), profiles);
const T = { admin: token(ADMIN, "admin"), stu: token(STU, "student") };

// no push leaves the test: the two senders the bulk route uses are replaced (the gateway itself is the same object)
const gateway = reqS("./services/engagement/pushGateway");
const inactivity = reqS("./services/engagement/inactivity");
let sentWinBack = 0; let sentStreak = 0;
inactivity.sendWinBack = async (userId, days) => {
  sentWinBack += 1;
  if (days === 999) return { sent: false, reason: "no_token" };
  return sentWinBack % 10 === 0 ? { sent: false, reason: "send_failed" } : { sent: true };
};
gateway.sendFromCopy = async () => { sentStreak += 1; await new Promise((r) => setTimeout(r, 2)); return { sent: true }; };

(async () => {
  const server = h.start();

  console.log("-- admin guard");
  for (const p of ["/api/admin/crew/inbox", "/api/admin/engagement/profiles", "/api/admin/store-connections"]) {
    let r = await call("GET", p, {});
    check(`${p} signed out: 401 SIGN_IN_REQUIRED (was a 500 with a database error)`, r.status === 401 && r.json?.code === "SIGN_IN_REQUIRED" && !/Cast to ObjectId/.test(r.text), `${r.status} ${r.text.slice(0, 100)}`);
    r = await call("GET", p, { tok: "guest-token-2024" });
    check(`${p} guest token: 401`, r.status === 401);
    r = await call("GET", p, { tok: T.stu });
    check(`${p} a student: 403`, r.status === 403);
  }
  let r = await call("GET", "/api/admin/engagement/profiles", { tok: T.admin });
  check("an admin gets in", r.status === 200);

  console.log("-- profiles total");
  check("total counts every profile, not just the 500 returned", r.json?.total === profiles.length && r.json?.items?.length === 500 && r.json?.returned === 500, `${r.json?.total} / ${r.json?.items?.length}`);

  console.log("-- nudge targets");
  r = await call("GET", "/api/admin/engagement/nudge-targets?kind=win_back", { tok: T.admin });
  const never = 20 + 2; // 20 of the 620 + Sam Student and Tok Holder: no profile = never active
  const inactive = never + (620 - 120); // + inactive 3+ days
  check(`win_back: every inactive student (${inactive}), not the first 500 profiles`, r.status === 200 && r.json?.total === inactive, `${r.status} ${r.json?.total}`);
  check("…50 rows for the table, never-active first, with the fields the table shows", r.json?.items?.length === 50 && r.json.items[0].daysSinceActive === 999 && "points" in r.json.items[0].profile && r.json.items[0].name);
  check("…admins and the active ones are not in it", !r.json.items.some((u) => u.role !== "student"));
  r = await call("GET", "/api/admin/engagement/nudge-targets?kind=streak&limit=5", { tok: T.admin });
  check("streak: every streak of 2+ not kept today (130), the one kept today left out", r.status === 200 && r.json?.total === 130 && r.json.items.length === 5, `${r.json?.total}`);
  check("…longest streak first", r.json.items[0].profile.streakCount >= r.json.items[4].profile.streakCount);
  r = await call("GET", "/api/admin/engagement/nudge-targets?kind=everyone", { tok: T.admin });
  check("an unknown kind: 400", r.status === 400);
  r = await call("GET", "/api/admin/engagement/nudge-targets?kind=win_back", { tok: T.stu });
  check("a student can't list them: 403", r.status === 403);

  console.log("-- bulk send");
  r = await call("POST", "/api/admin/engagement/nudge-bulk", { tok: T.admin, body: { kind: "win_back" } });
  check(`win_back goes to all ${inactive} (was 100)`, r.status === 200 && r.json?.total === inactive && sentWinBack === inactive, `${r.status} ${r.json?.total} ${sentWinBack}`);
  check("…sent + skipped + failed = total", r.json.sent + r.json.skipped + r.json.failed === r.json.total);
  check(`…the ${never} never-active are skipped with their reason`, r.json.reasons?.no_token === never && r.json.skipped === never);
  check("…a send Expo refused is failed, not skipped", r.json.failed > 0 && r.json.reasons?.send_failed === r.json.failed);
  const p1 = call("POST", "/api/admin/engagement/nudge-bulk", { tok: T.admin, body: { kind: "streak" } });
  await new Promise((res) => setTimeout(res, 5));
  const p2 = await call("POST", "/api/admin/engagement/nudge-bulk", { tok: T.admin, body: { kind: "streak" } });
  const first = await p1;
  check("streak: all 130 sent", first.status === 200 && first.json?.sent === 130 && sentStreak === 130, `${first.status} ${first.json?.sent} ${sentStreak}`);
  check("a second click while it runs: 409, nothing sent twice", p2.status === 409 && sentStreak === 130, `${p2.status}`);
  r = await call("POST", "/api/admin/engagement/nudge-bulk", { tok: T.admin, body: { kind: "nope" } });
  check("an unknown kind: 400", r.status === 400);
  r = await call("POST", "/api/admin/engagement/nudge-bulk", { tok: T.stu, body: { kind: "win_back" } });
  check("a student can't send: 403", r.status === 403);

  console.log("-- broadcast results");
  r = await call("POST", "/api/admin/engagement/broadcast/custom", { tok: T.admin, body: { audience: "all", title: "hi", body: "there" } });
  check("a phone without a usable token: skipped with the reason, not failed", r.status === 200 && r.json?.total === 1 && r.json?.skipped === 1 && r.json?.failed === 0 && r.json?.reasons?.no_valid_token === 1, `${r.status} ${r.text.slice(0, 160)}`);

  console.log("-- no internal error text in 500s");
  const routesDir = path.join(SERVER, "routes");
  const leaks = [];
  for (const f of fs.readdirSync(routesDir)) {
    if (!f.endsWith(".js")) continue;
    fs.readFileSync(path.join(routesDir, f), "utf8").split(/\r?\n/).forEach((line, i) => {
      if (/status\(500\)\.json\(.*\b(err|error|e)\.message/.test(line)) leaks.push(`${f}:${i + 1}`);
    });
  }
  check("no route answers a 500 with err.message", leaks.length === 0, leaks.slice(0, 5).join(", "));
  const safeError = reqS("./utils/safeError");
  const orig = console.error; let logged = ""; console.error = (...a) => { logged += a.join(" "); };
  const text = safeError(new Error("E11000 duplicate key users.email"));
  console.error = orig;
  check("safeError: the client text is generic, the real error goes to the log", text === safeError.GENERIC && /E11000/.test(logged));
  const src = fs.readFileSync(path.join(SERVER, "server.js"), "utf8");
  check("server.js logs an unhandled rejection instead of stopping", /process\.on\("unhandledRejection"/.test(src));
  check("server.js ends with a JSON error handler (generic text for a 5xx)", /app\.use\(\(err, req, res, next\)/.test(src) && /Something went wrong/.test(src));

  h.finish(server);
})();
