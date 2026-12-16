// The Meta consent sheet A/B test (feat/meta-sheet-ab, flag metaSheetEarlyV1), on in-memory data:
//   - the flag: off at deploy (opt-in student default: no row = not set), a client flag; off = nothing stored
//   - the split: a stable hash of the account id, ~50/50, the same student always the same group; fixed vectors that
//     the app's copy (app/src/analytics/metaSheetAb.js, tests/app/meta-sheet-ab.test.js) must give too
//   - POST /api/app/meta-sheet: signed-in students with the flag; one row per student; the first answer wins; the
//     group from the id, never from the app; bad events 400; signed out 401; other roles nothing
//   - GET /api/app/meta-sheet/results: admins only; counts per group (shown, yes, not now, no answer, yes rate); no ids
//   node tests/meta-sheet-ab/run.js [serverDir]
const h = require("../hiring-fixes/harness")(process.argv[2], { models: ["MetaSheetAb"] });
const { call, check, rows, oid, user, token, fake, coll, reqS } = h;
const flags = reqS("./config/featureFlags");
const ab = reqS("./services/metaSheetAb");
const { mongoose } = h;

// fixed vectors, shared with the app's test (any change here must change there too)
const VECTORS = { "000000000000000000000001": "A", "64b7f0c2a1b2c3d4e5f60718": "B", "65a1d2e3f4a5b6c7d8e9f001": "B", "6577aa00bb11cc22dd33ee44": "A" };

const ids = { A: oid() };
const students = Array.from({ length: 12 }, () => oid());
fake.seed(coll("User"), [user(ids.A, "admin", "Admin One"), ...students.map((s, i) => user(s, "student", `Student ${i}`))]);
const TA = token(ids.A, "admin");
const tok = (s) => token(s, "student");
const send = (s, event, t = tok(s)) => call("POST", "/api/app/meta-sheet", { tok: t, body: { event }, headers: { "x-forwarded-for": `203.0.113.${(students.indexOf(s) + 2) % 250}` } });

(async () => {
  const server = h.start();
  // ---- the flag ----
  const def = flags.FLAGS.metaSheetEarlyV1;
  check("the flag exists: off by default, a client flag, grantable to students", def && def.default === false && def.client === true && def.grant.roles.join() === "student");
  check("off at deploy: the student default is not set (opt-in)", flags.studentDefaultOf("metaSheetEarlyV1") === null);
  check("off at deploy: off for a student", flags.isEnabled("metaSheetEarlyV1", { id: String(students[0]), role: "student" }) === false);
  check("the app sees it (false) in /flags/me", flags.clientFlags({ id: String(students[0]), role: "student" }).metaSheetEarlyV1 === false);
  check("never in the public flags", !("metaSheetEarlyV1" in flags.publicFlags()));

  // ---- the split ----
  let a = 0;
  const N = 20000;
  for (let i = 0; i < N; i++) if (ab.groupOf(new mongoose.Types.ObjectId().toString()) === "A") a++;
  check(`~50/50 over ${N} ids (A ${a})`, Math.abs(a / N - 0.5) < 0.015, `${a}`);
  const one = String(students[3]);
  check("stable: the same id is always the same group", [1, 2, 3, 4, 5].every(() => ab.groupOf(one) === ab.groupOf(one)));
  check("an ObjectId and its string give the same group", ab.groupOf(students[3]) === ab.groupOf(one));
  check("the fixed vectors (the app's test has the same)", Object.entries(VECTORS).every(([id, g]) => ab.groupOf(id) === g), JSON.stringify(Object.keys(VECTORS).map((id) => ab.groupOf(id))));

  // ---- flag off: nothing stored ----
  let r = await send(students[0], "shown");
  check("flag off: 204 and nothing stored", r.status === 204 && rows("MetaSheetAb").length === 0, `${r.status}`);

  // ---- an admin turns the student default on (the Features page) ----
  flags.applyDefault("metaSheetEarlyV1", "student", true);
  check("student default on: on for a student", flags.isEnabled("metaSheetEarlyV1", { id: String(students[0]), role: "student" }) === true);
  r = await call("POST", "/api/app/meta-sheet", { body: { event: "shown" } });
  check("signed out: 401", r.status === 401, `${r.status}`);
  for (const bad of ["", "allow", "SHOWN", null]) {
    r = await send(students[0], bad);
    check(`event ${JSON.stringify(bad)}: 400`, r.status === 400, `${r.status}`);
  }
  r = await call("POST", "/api/app/meta-sheet", { tok: TA, body: { event: "shown" } });
  check("an admin account: 204, nothing stored", r.status === 204 && rows("MetaSheetAb").length === 0);

  r = await send(students[0], "shown");
  await send(students[0], "shown");
  let mine = rows("MetaSheetAb").filter((x) => String(x.user) === String(students[0]));
  check("shown: one row, the group from the account id", r.status === 204 && mine.length === 1 && mine[0].group === ab.groupOf(students[0]) && mine[0].answer == null, JSON.stringify(mine));
  r = await call("POST", "/api/app/meta-sheet", { tok: tok(students[0]), body: { event: "yes", group: ab.groupOf(students[0]) === "A" ? "B" : "A" } });
  await send(students[0], "not_now");
  mine = rows("MetaSheetAb").filter((x) => String(x.user) === String(students[0]));
  check("the first answer wins; a group sent by the app is ignored", mine.length === 1 && mine[0].answer === "yes" && mine[0].group === ab.groupOf(students[0]), JSON.stringify(mine));
  await send(students[1], "not_now");
  mine = rows("MetaSheetAb").filter((x) => String(x.user) === String(students[1]));
  check("an answer before 'shown' counts as shown", mine.length === 1 && mine[0].answer === "not_now");

  flags.applyAdminAccess("metaSheetEarlyV1", String(students[2]), false);
  await send(students[2], "shown");
  check("a student forced off: nothing stored", !rows("MetaSheetAb").some((x) => String(x.user) === String(students[2])));

  // a few more: answers in both groups
  for (const [i, ev] of [[3, "yes"], [4, "not_now"], [5, "shown"], [6, "yes"], [7, "shown"], [8, "not_now"], [9, "yes"], [10, "shown"], [11, "yes"]]) {
    await send(students[i], "shown");
    if (ev !== "shown") await send(students[i], ev);
  }

  // ---- results ----
  r = await call("GET", "/api/app/meta-sheet/results");
  check("results signed out: 401", r.status === 401);
  r = await call("GET", "/api/app/meta-sheet/results", { tok: tok(students[0]) });
  check("results as a student: 403", r.status === 403);
  r = await call("GET", "/api/app/meta-sheet/results", { tok: TA });
  const all = rows("MetaSheetAb");
  const want = {};
  for (const g of ["A", "B"]) {
    const mineG = all.filter((x) => x.group === g);
    const yes = mineG.filter((x) => x.answer === "yes").length;
    const notNow = mineG.filter((x) => x.answer === "not_now").length;
    want[g] = { shown: mineG.length, yes, notNow, noAnswer: mineG.length - yes - notNow, yesRate: mineG.length ? yes / mineG.length : null };
  }
  check("results as an admin: counts per group", r.status === 200 && r.json.flag === "metaSheetEarlyV1" && JSON.stringify(r.json.groups) === JSON.stringify(want), `${r.text} want ${JSON.stringify(want)}`);
  check("both groups have rows in this test", want.A.shown > 0 && want.B.shown > 0, JSON.stringify(want));
  check("results: no ids, names or times", !/[0-9a-f]{24}|Student|Admin|"user"|At"|\d{4}-\d{2}-\d{2}/.test(r.text), r.text);
  check("the total: 11 students shown (one forced off, the admin not counted)", want.A.shown + want.B.shown === 11, JSON.stringify(want));
  h.finish(server);
})().catch((e) => { console.error("FATAL", e); process.exit(2); });
