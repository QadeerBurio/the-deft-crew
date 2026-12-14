// Push reach (flag pushReachV1, default off), the server side:
//   remove-token at logout → a PushTokenRemoval row, reason "logout" (flag on only; never the token)
//   save-token for a phone another account had → a row for that account, reason "other_account" (flag on only); the
//   same account saving again, or a new token, records nothing
//   POST /api/notification/token-problem { kind: "fetch_failed", errorType, platform }: 404 with the flag off or for a
//   guest; a short error code only (anything else → "unknown"); one row per student per Karachi day; no token, no text
//   the app growth page's uninstall estimate counts only "device gone" rows
//   the audit: token history by removal reason, "token fetch failed" by error type; counts only
//   node tests/push-reach/run.js [serverDir]
const path = require("path");
const h = require(path.join(__dirname, "..", "hiring-fixes", "harness"))(process.argv[2], {
  extraRoutes: [["/api/notification", "./routes/notification.routes"]],
});
const { reqS, call, check, oid, user, token, fake, coll, start, finish } = h;

const D14 = "d14cdf3a-2494-4d4f-bee0-90f862bf3389";
const tok = (k) => `ExponentPushToken[${k}]`;
const pt = (k, platform = "android") => ({ token: tok(k), platform, channels: "snd_v2", projectId: D14, updatedAt: new Date() });
const A = oid(); const B = oid(); const C = oid(); const IDS = oid();
fake.seed(coll("User"), [
  user(A, "student", "Reach Alpha", { pushTokens: [pt("a1"), pt("a2", "ios")] }),
  user(B, "student", "Reach Beta", { pushTokens: [pt("b1")] }),
  user(C, "student", "Reach Gamma", { pushTokens: [] }),
  user(IDS, "student", "Reach Delta", { pushTokens: [pt("d1")] }),
]);
const T = { A: token(A, "student"), B: token(B, "student"), C: token(C, "student"), IDS: token(IDS, "student") };
const removals = () => fake.STORE.get(coll("PushTokenRemoval")) || [];
const problems = () => fake.STORE.get(coll("PushTokenProblem")) || [];
const tokensOf = (id) => ((fake.STORE.get(coll("User")) || []).find((u) => String(u._id) === String(id))?.pushTokens || []).map((t) => t.token);
const save = (t, k) => call("PUT", "/api/notification/save-token", { tok: t, body: { token: tok(k), platform: "android", channels: "snd_v2", projectId: D14 } });
const PERSONAL = /Reach (Alpha|Beta|Gamma|Delta)|@test\.local|ExponentPushToken|[a-f0-9]{24}/;

(async () => {
  const server = start();

  console.log("── flag off: as before");
  delete process.env.FLAG_PUSH_REACH_V1;
  let r = await call("DELETE", "/api/notification/remove-token", { tok: T.A, body: { token: tok("a1") } });
  check("logout removes the token (200), nothing recorded", r.status === 200 && !tokensOf(A).includes(tok("a1")) && removals().length === 0, `${r.status} ${removals().length}`);
  r = await save(T.B, "a2");
  check("a phone moving to another account: moved, nothing recorded", r.status === 200 && !tokensOf(A).includes(tok("a2")) && tokensOf(B).includes(tok("a2")) && removals().length === 0);
  r = await call("POST", "/api/notification/token-problem", { tok: T.A, body: { kind: "fetch_failed", errorType: "E_REGISTRATION_FAILED", platform: "android" } });
  check("token-problem → 404", r.status === 404 && problems().length === 0, String(r.status));

  console.log("── flag on");
  process.env.FLAG_PUSH_REACH_V1 = "on";
  // A gets two phones again
  await save(T.A, "a3"); await save(T.A, "a4");
  check("saving new tokens records nothing", removals().length === 0, String(removals().length));
  await save(T.A, "a3");
  check("the same account saving its own token again records nothing", removals().length === 0, String(removals().length));
  r = await call("DELETE", "/api/notification/remove-token", { tok: T.A, body: { token: tok("a3") } });
  const logout = removals().find((x) => x.reason === "logout");
  check("logout → removed and recorded: reason logout, source logout, the owner, the platform", r.status === 200 && !tokensOf(A).includes(tok("a3")) && logout && String(logout.user) === String(A) && logout.source === "logout" && logout.platform === "android", JSON.stringify(logout));
  check("…the row has no token", !JSON.stringify(removals()).includes("ExponentPushToken"));
  r = await call("DELETE", "/api/notification/remove-token", { tok: T.A, body: { token: tok("never-saved") } });
  check("logout of a token the account doesn't have: nothing recorded", r.status === 200 && removals().filter((x) => x.reason === "logout").length === 1);
  r = await save(T.B, "a4");
  const moved = removals().find((x) => x.reason === "other_account");
  check("A's phone signs in as B → recorded for A: reason other_account", r.status === 200 && moved && String(moved.user) === String(A) && moved.source === "save-token" && tokensOf(B).includes(tok("a4")) && !tokensOf(A).includes(tok("a4")), JSON.stringify(moved));
  check("…nothing recorded for B (the account that took the phone)", !removals().some((x) => String(x.user) === String(B)));

  console.log("── token-problem");
  r = await call("POST", "/api/notification/token-problem", { body: { kind: "fetch_failed", errorType: "X" } });
  check("guest (no token) → 404", r.status === 404, String(r.status));
  r = await call("POST", "/api/notification/token-problem", { tok: T.C, body: { kind: "something_else", errorType: "X" } });
  check("an unknown kind → 400", r.status === 400 && problems().length === 0, String(r.status));
  r = await call("POST", "/api/notification/token-problem", { tok: T.C, body: { kind: "fetch_failed", errorType: "Error: Fetching the token failed for someone@example.com", platform: "android" } });
  check("a message instead of a code → stored as 'unknown' (the text never stored)", r.status === 200 && r.json?.recorded === true && problems()[0]?.errorType === "unknown" && !JSON.stringify(problems()).includes("example.com"), JSON.stringify(problems()));
  r = await call("POST", "/api/notification/token-problem", { tok: T.C, body: { kind: "fetch_failed", errorType: "E_REGISTRATION_FAILED", platform: "android" } });
  check("a second report the same day → 200, not recorded", r.status === 200 && r.json?.recorded === false && problems().length === 1, JSON.stringify(r.json));
  problems()[0].day = "2026-01-01";
  r = await call("POST", "/api/notification/token-problem", { tok: T.C, body: { kind: "fetch_failed", errorType: "E_REGISTRATION_FAILED", platform: "ios" } });
  check("another day → recorded: the code, the platform", r.status === 200 && r.json?.recorded === true && problems().length === 2 && problems()[1].errorType === "E_REGISTRATION_FAILED" && problems()[1].platform === "ios", JSON.stringify(problems()[1]));
  check("rows hold only: user, day, kind, errorType, platform, at", problems().every((p) => Object.keys(p).filter((k) => !["_id", "__v"].includes(k)).sort().join() === "at,day,errorType,kind,platform,user"), JSON.stringify(problems().map((p) => Object.keys(p))));

  console.log("── flag scoped to ids");
  process.env.FLAG_PUSH_REACH_V1 = `ids:${IDS}`;
  r = await call("POST", "/api/notification/token-problem", { tok: T.B, body: { kind: "fetch_failed", errorType: "X" } });
  check("ids:<other> → 404 for this student", r.status === 404, String(r.status));
  const before = removals().length;
  await call("DELETE", "/api/notification/remove-token", { tok: T.IDS, body: { token: tok("d1") } });
  check("ids:<student> → that student's logout is recorded", removals().length === before + 1 && removals()[before].reason === "logout");
  delete process.env.FLAG_PUSH_REACH_V1;

  console.log("── app growth: only 'device gone' is an uninstall");
  fake.seed(coll("PushTokenRemoval"), [{ _id: oid(), user: B, platform: "android", reason: "DeviceNotRegistered", source: "send", at: new Date() }]);
  const today = new Date(Date.now() + 5 * 3600e3).toISOString().slice(0, 10);
  const g = await reqS("./services/analytics/appGrowth").appGrowth({ from: today, to: today }, { env: {} });
  check("uninstalls: 1 (the device-gone row), not the logouts or the moved phone", g.uninstallSignal.removals === 1 && g.uninstallSignal.students === 1, JSON.stringify({ removals: g.uninstallSignal.removals, students: g.uninstallSignal.students }));

  console.log("── the audit");
  // C has no token and a fetch failure; give A no token, last removal = other_account
  (fake.STORE.get(coll("User")) || []).find((u) => String(u._id) === String(A)).pushTokens = [];
  const a = await reqS("./services/push/audienceData").audit({});
  const th = a.noToken.tokenHistory;
  check("token history: A → phone moved to another account (its latest removal)", th.removedOtherAccount === 1, JSON.stringify(th));
  check("…IDS → logout", th.removedLogout === 1, JSON.stringify(th));
  check("token fetch failed: 1 student, by its latest code", a.noToken.fetchFailed.students === 1 && a.noToken.fetchFailed.byErrorType.E_REGISTRATION_FAILED === 1, JSON.stringify(a.noToken.fetchFailed));
  const text = reqS("./scripts/push-audience-audit.js").format(a);
  check("printout has the new lines; counts and codes only", /removed: logout\s+1/.test(text) && /removed: phone moved to another account\s+1/.test(text) && /token fetch failed": 1/.test(text) && !PERSONAL.test(text), (text.match(PERSONAL) || [])[0]);

  finish(server);
})().catch((e) => { console.error("CRASH", e); process.exit(1); });
