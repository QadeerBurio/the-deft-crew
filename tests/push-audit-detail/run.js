// Push targeting, audit detail (owner, 14 Dec 2026) on a fake database:
//   the stored-but-not-approved split (merged into an approved one / not, an old build's unmatched name, pending,
//   hidden with no target, missing); a row with no status is never a match by name
//   the backfill repoints a stored id merged into an approved university (dry run by default, --apply writes, only rows
//   still holding the merged id) and never touches one with no approved target (→ the review list, with why)
//   no token: sign-up not finished, account not active, seen in the app, last active, app version, token history,
//   platform, permission reported; old-project tokens: per project, active 30 d, delivered 30 d, which Railway variable
//   sends to 112506b0 (the NAME only, never the value)
//   output: counts, versions, variable names and university names only
//   node tests/push-audit-detail/run.js [serverDir]
const path = require("path");
const h = require(path.join(__dirname, "..", "hiring-fixes", "harness"))(process.argv[2]);
const { reqS, check, oid, user, fake, coll, start, finish } = h;

for (const k of Object.keys(process.env)) if (/^EXPO_ACCESS_TOKEN/.test(k)) delete process.env[k];
const NOW = new Date("2026-12-14T08:00:00Z");
const DAY = 864e5;
const ago = (d) => new Date(+NOW - d * DAY);
const D14 = "d14cdf3a-2494-4d4f-bee0-90f862bf3389";
const OLD = "112506b0-7553-4a1b-afeb-6a37019cc15f";
const tok = (k, projectId) => ({ token: `ExponentPushToken[${k}]`, platform: "android", ...(projectId ? { projectId } : {}) });

// directory
const U = {}; const uni = (k, row) => { U[k] = oid(); return { _id: U[k], city: "", ...row }; };
fake.seed(coll("University"), [
  uni("good", { name: "Good University", shortName: "GU", city: "Karachi", status: "approved" }),
  uni("other", { name: "Other Institute", city: "Lahore", status: "approved" }),
  uni("pending", { name: "Waiting College", city: "Sukkur", status: "pending", source: "student" }),
  uni("unmatched", { name: "Typed Old Name", source: "signup" }),                    // no status
  uni("hidden", { name: "Rejected Academy", status: "hidden" }),                     // no target
  uni("toPending", { name: "Merged Into Waiting", status: "hidden" }),               // → pending
  uni("m1", { name: "Chain One", status: "hidden" }), uni("m2", { name: "Chain Two", status: "hidden" }),
  uni("m3", { name: "Chain Three", status: "hidden" }), uni("m4", { name: "Chain Four", status: "hidden" }),
  uni("merged", { name: "Good Uni Old Name", status: "hidden" }),
]);
const rowsU = fake.STORE.get(coll("University"));
const setMerge = (k, to) => { rowsU.find((r) => String(r._id) === String(U[k])).mergedInto = U[to]; };
setMerge("toPending", "pending"); setMerge("merged", "good");
setMerge("m1", "m2"); setMerge("m2", "m3"); setMerge("m3", "m4"); setMerge("m4", "good"); // 4 hops → approved
const MISSING = oid();

const S = {};
const s = (k, extra = {}, tokens = [tok(k, D14)]) => { const id = oid(); S[k] = id; return user(id, "student", `Hidden Person ${k}`, { city: "", university: null, universityName: "", phone: "03111234567", createdAt: ago(200), pushTokens: tokens, ...extra }); };
const students = [
  // stored, not approved
  s("pend1", { university: U.pending, universityName: "Waiting College" }),
  s("pend2", { university: U.pending, universityName: "Waiting College" }),
  s("unm", { university: U.unmatched, universityName: "Typed Old Name" }),
  s("hid", { university: U.hidden, universityName: "Good University" }),           // typed name matches an approved one
  s("toPend", { university: U.toPending, universityName: "Merged Into Waiting" }),
  s("miss", { university: MISSING, universityName: "" }),
  s("chain", { university: U.m1, universityName: "Chain One" }),                   // 4 hops → good: repoint
  s("merged", { university: U.merged, universityName: "Good Uni Old Name", city: "Hyderabad" }), // 1 hop → good
  // typed only: a status-less row with the same name must not match
  s("typedUnm", { universityName: "Typed Old Name" }),
  // no token, varied
  s("nt_unverified", { emailVerified: false, createdAt: ago(3) }, []),
  s("nt_banned", { accountStatus: "banned" }, []),
  s("nt_removed", {}, []),
  s("nt_hadone", {}, []),
  s("nt_never", { createdAt: ago(60) }, []),
  // old project
  s("old_active", {}, [tok("oa", OLD)]),
  s("old_idle", {}, [tok("oi", OLD)]),
];
fake.seed(coll("User"), students);
fake.seed(coll("EngagementProfile"), [
  { _id: oid(), user: S.nt_removed, stats: { lastActiveAt: ago(2) }, osPushPermission: "undetermined", notifPrefs: {} },
  { _id: oid(), user: S.nt_hadone, stats: { lastActiveAt: ago(20) }, osPushPermission: "denied", notifPrefs: {} },
  { _id: oid(), user: S.nt_banned, stats: { lastActiveAt: ago(120) }, notifPrefs: {} },
  { _id: oid(), user: S.old_active, stats: { lastActiveAt: ago(5) }, notifPrefs: {} },
  { _id: oid(), user: S.old_idle, stats: { lastActiveAt: ago(50) }, notifPrefs: {} },
]);
fake.seed(coll("EngagementEvent"), [
  { _id: oid(), user: S.nt_removed, name: "app_open", source: "client", meta: { appVersion: "1.4.2", platform: "ios" }, createdAt: ago(2) },
  { _id: oid(), user: S.nt_removed, name: "app_open", source: "client", meta: { appVersion: "1.4.0", platform: "ios" }, createdAt: ago(9) },
  { _id: oid(), user: S.nt_hadone, name: "tour_completed", source: "client", meta: {}, createdAt: ago(100) },
  { _id: oid(), user: S.nt_never, name: "points_awarded", source: "server", meta: {}, createdAt: ago(10) },
  { _id: oid(), user: S.old_active, name: "app_open", source: "client", meta: { appVersion: "1.1.0", platform: "android" }, createdAt: ago(5) },
]);
fake.seed(coll("PushTokenRemoval"), [{ _id: oid(), user: S.nt_removed, platform: "android", reason: "DeviceNotRegistered", source: "send", at: ago(1) }]);
fake.seed(coll("PushLog"), [
  { _id: oid(), user: S.nt_hadone, type: "deal", status: "sent", receiptStatus: "ok", sentAt: ago(40), tokens: ["ExponentPushToken[gone]"] },
  { _id: oid(), user: S.old_active, type: "deal", status: "sent", receiptStatus: "ok", sentAt: ago(3), tokens: ["ExponentPushToken[oa]"] },
  { _id: oid(), user: S.old_idle, type: "deal", status: "sent", receiptStatus: "error", sentAt: ago(3), tokens: ["ExponentPushToken[oi]"] },
]);
const row = (k) => fake.STORE.get(coll("User")).find((u) => String(u._id) === String(S[k]));
const snapshot = () => JSON.stringify(fake.STORE.get(coll("User")));
const PERSONAL = /Hidden Person|@test\.local|03111234567|ExponentPushToken|[a-f0-9]{24}|super-secret-value/;

(async () => {
  const server = start();
  const data = reqS("./services/push/audienceData");
  const auditScript = reqS("./scripts/push-audience-audit.js");
  const backfillScript = reqS("./scripts/push-audience-backfill.js");

  console.log("── audit: stored but not approved, by kind");
  let before = snapshot();
  const a = await data.audit({ now: NOW });
  check("audit writes nothing", snapshot() === before);
  const by = a.storedNotApprovedBy;
  check("matched via the stored id: only the 1-hop merge (the shared rule follows 3 hops)", a.university.storedApproved === 1, JSON.stringify(a.university));
  check("stored but not approved: 7", a.university.storedNotApproved === 7, JSON.stringify(a.university));
  check("…merged into an approved one (4 hops): 1", by.mergedIntoApproved === 1, JSON.stringify(by));
  check("…merged into one not approved: 1", by.mergedIntoNotApproved === 1, JSON.stringify(by));
  check("…old build's unmatched name (no status): 1", by.unmatchedEntry === 1, JSON.stringify(by));
  check("…pending: 2", by.pending === 2, JSON.stringify(by));
  check("…hidden with no target: 1", by.hiddenNoTarget === 1, JSON.stringify(by));
  check("…row missing: 1", by.missing === 1, JSON.stringify(by));
  check("…of these, the typed name matches an approved one exactly: 1 (the hidden one, typed 'Good University')", a.storedNotApprovedNameMatches === 1, String(a.storedNotApprovedNameMatches));
  check("a status-less row is never a match by name (typed 'Typed Old Name', no stored id → unmatched)", a.university.matchableByName === 0 && a.university.unmatchedTyped === 1, JSON.stringify(a.university));

  console.log("── audit: no token");
  const t = a.noToken;
  check("no token: 5", t.total === 5 && a.reach.noToken === 5, JSON.stringify(t));
  check("sign-up not finished: 1; account not active: 1", t.signupNotFinished === 1 && t.accountNotActive === 1);
  check("any app event on record: 2 (app_open, tour); none: 3 (server-only events don't count)", t.seenInApp.yes === 2 && t.seenInApp.no === 3, JSON.stringify(t.seenInApp));
  check("last active: 7 d 1, 8-30 d 1, older 1, never 2", t.lastActive.d7 === 1 && t.lastActive.d30 === 1 && t.lastActive.older === 1 && t.lastActive.never === 2, JSON.stringify(t.lastActive));
  check("last app version: the newest app_open (1.4.2), the rest not reported", t.appVersion["1.4.2"] === 1 && !t.appVersion["1.4.0"] && t.appVersion.notReported === 4, JSON.stringify(t.appVersion));
  check("token history: removed (device gone) 1, had one (pushes sent) 1, no sign 3", t.tokenHistory.removedDeviceGone === 1 && t.tokenHistory.hadOneNoRecord === 1 && t.tokenHistory.noEvidence === 3, JSON.stringify(t.tokenHistory));
  check("platform: the removal's (android) first, else app_open's; unknown otherwise", t.platform.android === 1 && t.platform.unknown === 4 && !t.platform.ios, JSON.stringify(t.platform));
  check("permission reported: denied 1, never reported 2, no profile 2", t.permissionReported.denied === 1 && t.permissionReported.neverReported === 2 && t.permissionReported.noProfile === 2, JSON.stringify(t.permissionReported));
  check("signed up: in 30 days 1, 31-90 days 1, older 3", t.signedUp.d30 === 1 && t.signedUp.d90 === 1 && t.signedUp.older === 3, JSON.stringify(t.signedUp));

  console.log("── audit: old-project tokens");
  const o = a.oldProject;
  check("old project: 2, both 112506b0", o.total === 2 && o.byProject["112506b0"] === 2 && a.reach.otherProject === 2, JSON.stringify(o));
  check("active in 30 days: 1; delivered push in 30 days: 1", o.active30 === 1 && o.deliveredOk30 === 1, JSON.stringify(o));
  check("app version: 1.1.0 1, not reported 1", o.appVersion["1.1.0"] === 1 && o.appVersion.notReported === 1, JSON.stringify(o.appVersion));
  check("no access token in the environment → null", o.sendConfig["112506b0"] === null && o.sendConfig.d14cdf3a === null, JSON.stringify(o.sendConfig));
  let text = auditScript.format(a);
  check("printout: 'no access token set' for 112506b0", /server set up to send to 112506b0: no access token set/.test(text));
  process.env.EXPO_ACCESS_TOKEN = "super-secret-value";
  text = auditScript.format(await data.audit({ now: NOW }));
  check("only the fallback set → says so, by name", /112506b0: only the shared fallback \(EXPO_ACCESS_TOKEN is set\)/.test(text) && !/super-secret-value/.test(text));
  process.env.EXPO_ACCESS_TOKEN_112506B0 = "super-secret-value";
  const a2 = await data.audit({ now: NOW });
  text = auditScript.format(a2);
  check("its own variable set → 'yes (EXPO_ACCESS_TOKEN_112506B0 is set)', the value never printed", /112506b0: yes \(EXPO_ACCESS_TOKEN_112506B0 is set\)/.test(text) && !/super-secret-value/.test(text) && !/super-secret-value/.test(JSON.stringify(a2)));
  delete process.env.EXPO_ACCESS_TOKEN; delete process.env.EXPO_ACCESS_TOKEN_112506B0;
  check("audit printout: counts, versions, variable names and university names only", !PERSONAL.test(text), (text.match(PERSONAL) || [])[0]);
  check("…and has the new sections", /stored but not approved, by kind/.test(text) && /no token: 5 students/.test(text) && /only old-project tokens: 2 students/.test(text) && /signed up on web vs app: not recorded/.test(text));

  console.log("── backfill: repoint merged, review the rest");
  before = snapshot();
  const dry = await data.backfill({ now: NOW });
  check("dry run writes nothing", snapshot() === before && dry.written.repointed === 0);
  check("repoint planned: the 1-hop and the 4-hop merge (2)", dry.university.repoint === 2 && dry.plan.repointStudents === 2, JSON.stringify(dry.university));
  check("stored with no approved target → review, never touched (pending ×2, unmatched, hidden, → pending, missing: 6)", dry.university.storedReview === 6, JSON.stringify(dry.university));
  check("review list: 'Waiting College' (2 students, pending) shown with why; singletons hidden", dry.review.some((x) => x.name === "Waiting College" && x.count === 2 && /pending/.test(x.status)) && !dry.review.some((x) => x.name === "Rejected Academy"), JSON.stringify(dry.review));
  const csv = backfillScript.reviewCsv(dry);
  check("review CSV has the why column; nothing personal", /^name,students,why,candidates\n/.test(csv) && /Waiting College,2,stored: pending/.test(csv) && !PERSONAL.test(csv), csv);
  const res = await data.backfill({ apply: true, batch: 1, now: NOW });
  check("apply: 2 repointed", res.written.repointed === 2, JSON.stringify(res.written));
  check("…to the approved target (1 hop and 4 hops)", String(row("merged").university) === String(U.good) && String(row("chain").university) === String(U.good));
  check("…the typed names kept", row("merged").universityName === "Good Uni Old Name" && row("chain").universityName === "Chain One");
  check("never touched: pending, unmatched, hidden, merged into pending, missing", String(row("pend1").university) === String(U.pending) && String(row("unm").university) === String(U.unmatched)
    && String(row("hid").university) === String(U.hidden) && String(row("toPend").university) === String(U.toPending) && String(row("miss").university) === String(MISSING));
  check("a typed name equal to a status-less row's name is never linked", !row("typedUnm").university);
  check("city: filled from the target for the 4-hop one; a set city kept", row("chain").city === "Karachi" && row("merged").city === "Hyderabad", `${row("chain").city} ${row("merged").city}`);
  const again = await data.backfill({ apply: true, now: NOW });
  check("second run: nothing to repoint", again.written.repointed === 0 && again.plan.repointStudents === 0, JSON.stringify(again.written));
  const out = backfillScript.format(res);
  check("backfill printout: repoint lines, nothing personal", /stored, merged → repoint:\s+2/.test(out) && /2 repointed/.test(out) && !PERSONAL.test(out), (out.match(PERSONAL) || [])[0]);

  finish(server);
})().catch((e) => { console.error("CRASH", e); process.exit(1); });
