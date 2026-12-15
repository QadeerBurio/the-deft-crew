// scripts/university-map-apply.js on a fake database (feat/university-map-apply): a dry run writes nothing and says
// per row what it would do with the student count; --apply adds first, then matches (a follow-up match finds the
// university added above), through the portal's own code (services/universityAdmin.js): students, offers and
// confessions move, the old spelling becomes an alias, one log row each with actor "script" and the owner's reason.
// Skipped and listed: a missing or ambiguous target, a blank city, a typed name not in the database, the four
// campuses kept separate, NUST when it isn't approved. Running it twice changes nothing. The output has counts and
// university names only. The portal's match / add routes (now on the same service) still work.
//   node tests/university-map-apply/run.js [serverDir]
const path = require("path");
const SERVER = path.resolve(process.argv[2] || path.join(__dirname, "..", ".."));
const h = require("../hiring-fixes/harness")(SERVER, {
  extraRoutes: [["/api/admin/universities", "./routes/adminUniversities.routes"], ["/api/admin/actions", "./routes/adminActions.routes"]],
  models: ["University", "Offer", "Confession", "AdminActionLog"],
});
const { reqS, call, check, rows, oid, user, token, fake, coll } = h;
const unis = reqS("./services/universities");
const seedScript = reqS("./scripts/seed-universities");
const script = reqS("./scripts/university-map-apply");

const ids = { admin: oid() };
fake.seed(coll("User"), [user(ids.admin, "admin", "Admin One")]);
const tok = token(ids.admin, "admin");

// unmatched typed names (no status), each with its students
const typed = {
  "Alpha College": 3, "Alpha College — Karachi": 2, "The City School — Karachi": 4, "City School": 1, "IOBM": 5,
  "Some College": 2, "KASBIT": 2, "COMSATS Lahore": 3, "NUST Islamabad": 2, "Mystery Campus": 1, "Lone Name": 1,
  "Taken Name College": 1,
};
const legacy = Object.fromEntries(Object.keys(typed).map((n) => [n, oid()]));
const studentNames = []; const studentIds = [];
const csv = (lines) => ["typed_name,target,note", ...lines].join("\n");
const CSV = csv([
  // the follow-ups come BEFORE their ADD rows here: the script must still add first
  "Alpha College — Karachi,Alpha College,after the ADD row",
  "City School,The City School,after the ADD row",
  "IOBM,Institute of Business Management,match",
  "Alpha College,ADD:Alpha College|Karachi,check",
  "The City School — Karachi,ADD:The City School|Karachi,check",
  "Some College,Nonexistent University of Nowhere,match: missing target",
  "KASBIT,ADD:KASBIT|,check: no city typed (blank)",
  'COMSATS Lahore,"COMSATS University, Islamabad",never: kept separate',
  "Lone Name,Bahria College Karachi,never: kept separate target",
  "NUST Islamabad,National University of Sciences & Technology,match",
  "Mystery Campus,sample twin,ambiguous target",
  "Ghost Name,Institute of Business Management,typed name not in the database",
  "Taken Name College,ADD:Institute of Business Management|Karachi,name already taken",
]);

(async () => {
  const server = h.start();
  await seedScript.run({ apply: true, log: () => {} });
  fake.seed(coll("University"), Object.entries(legacy).map(([name, _id]) => ({ _id, name })));
  // two entries that differ only in case: a target "sample twin" is ambiguous
  fake.seed(coll("University"), [{ _id: oid(), name: "Sample Twin", status: "approved", city: "Karachi" }, { _id: oid(), name: "SAMPLE TWIN", status: "approved", city: "Lahore" }]);
  Object.entries(typed).forEach(([n, count], i) => {
    for (let k = 0; k < count; k++) {
      const id = oid(); const name = `Secret Student ${i}x${k}`;
      studentIds.push(String(id)); studentNames.push(name);
      fake.seed(coll("User"), [user(id, "student", name, { university: legacy[n], universityName: n })]);
    }
  });
  const offerId = oid(); const confId = oid();
  await reqS("./models/Offer").collection.insertOne({ _id: offerId, title: "10% off", university: legacy.IOBM, createdAt: new Date() });
  await reqS("./models/Confession").collection.insertOne({ _id: confId, text: "hello", university: legacy.IOBM, createdAt: new Date() });
  unis.bust();
  const byName = (n) => rows("University", (u) => u.name === n)[0];
  const on = (id) => rows("User", (u) => u.role === "student" && String(u.university) === String(id)).length;
  const snapshot = () => JSON.stringify([rows("University").map((u) => [String(u._id), u.name, u.status || "", u.city || "", (u.aliases || []).join("|"), String(u.mergedInto || "")]), rows("User").map((u) => [String(u._id), String(u.university || ""), u.universityName || ""]), rows("AdminActionLog").length]);
  const runScript = async (text, apply) => { const out = []; const r = await script.run({ csvText: text, apply, log: (l) => out.push(String(l)) }); return { r, text: out.join("\n") }; };
  const allOutput = [];
  const leaks = (text) => [...studentNames, ...studentIds, ...rows("User").map((u) => u.email), "03001234567", String(ids.admin)].filter((x) => x && text.includes(x));

  console.log("── the CSV");
  const parsed = script.parseCsv(CSV);
  check("quoted cells keep their comma (\"COMSATS University, Islamabad\")", parsed.some((r) => r.target === "COMSATS University, Islamabad"));
  const order = script.plan(parsed).map((r) => r.kind);
  check("ADD rows first, then matches", order.join(",") === "add,add,add,add,match,match,match,match,match,match,match,match,match", order.join(","));

  console.log("── dry run (the default): writes nothing, says what it would do");
  const before = snapshot();
  let { r, text } = await runScript(CSV, false); allOutput.push(text);
  check("dry run: nothing written (universities, students, log unchanged)", snapshot() === before);
  const res = (t) => r.rows.find((x) => x.typed === t);
  check("would add Alpha College with its 3 students", res("Alpha College")?.result === "would add" && res("Alpha College").students === 3, JSON.stringify(res("Alpha College")));
  check("would add 'The City School — Karachi' as \"The City School\" (4 students)", res("The City School — Karachi")?.result === "would add" && res("The City School — Karachi").students === 4);
  check("follow-up 'City School' → The City School: would match (added above)", res("City School")?.result === "would match" && /added above/.test(text));
  check("follow-up 'Alpha College — Karachi' → Alpha College: would match, 2 students", res("Alpha College — Karachi")?.result === "would match" && res("Alpha College — Karachi").students === 2);
  check("IOBM → Institute of Business Management: would match, 5 students", res("IOBM")?.result === "would match" && res("IOBM").students === 5);
  const why = (t) => r.skipped.find((s) => s.typed === t)?.why || "";
  check("missing target: skipped and listed", /no approved university named "Nonexistent University of Nowhere"/.test(why("Some College")), why("Some College"));
  check("ADD with a blank city: skipped and listed", /blank city/.test(why("KASBIT")), why("KASBIT"));
  check("COMSATS Lahore: kept separate, never merged", /kept separate \(COMSATS Lahore\)/.test(why("COMSATS Lahore")), why("COMSATS Lahore"));
  check("Bahria College Karachi as a target: kept separate", /kept separate \(Bahria College Karachi\)/.test(why("Lone Name")), why("Lone Name"));
  check("ambiguous target (two entries differ only in case): skipped", /ambiguous/.test(why("Mystery Campus")), why("Mystery Campus"));
  check("a typed name not in the database: skipped", /isn't in the database/.test(why("Ghost Name")), why("Ghost Name"));
  check("ADD whose name another university has: skipped", /already exists/.test(why("Taken Name College")), why("Taken Name College"));
  check("NUST approved on the list: would match", res("NUST Islamabad")?.result === "would match");
  check("summary: 'nothing written (add --apply to write)'", /would write: 2 added, 4 matched, 17 students; 0 already done; 7 skipped — nothing written/.test(text), text.split("\n").filter((l) => /would write/.test(l)).join(" "));

  console.log("── NUST only if it is approved");
  const nust = byName("National University of Sciences & Technology");
  nust.status = "hidden";
  ({ r } = await runScript(csv(["NUST Islamabad,National University of Sciences & Technology,match"]), false));
  check("NUST hidden: skipped and listed, not matched", r.skipped.length === 1 && /National University of Sciences & Technology/.test(r.skipped[0].why), JSON.stringify(r.skipped));
  const nustRows = fake.STORE.get(coll("University"));
  nustRows.splice(nustRows.indexOf(nust), 1);
  ({ r } = await runScript(csv(["NUST Islamabad,National University of Sciences & Technology,match"]), false));
  check("NUST not on the list at all: 'NUST: … isn't an approved university'", /^NUST: /.test(r.skipped[0]?.why || ""), r.skipped[0]?.why);
  nust.status = "approved"; nustRows.push(nust);

  console.log("── --apply: adds, then matches, through the portal's code");
  ({ r, text } = await runScript(CSV, true)); allOutput.push(text);
  const alpha = byName("Alpha College"); const city = byName("The City School"); const iobm = byName("Institute of Business Management");
  check("Alpha College is now an approved university in Karachi with 3 + 2 students", alpha?.status === "approved" && alpha.city === "Karachi" && on(alpha._id) === 5, JSON.stringify({ s: alpha?.status, c: alpha?.city, n: on(alpha?._id) }));
  check("'The City School — Karachi' became \"The City School\" (Karachi); 'City School' matched into it: 5 students", city?.status === "approved" && city.city === "Karachi" && String(city._id) === String(legacy["The City School — Karachi"]) && on(city._id) === 5 && (city.aliases || []).includes("City School"));
  check("old spelling kept as an alias ('Alpha College — Karachi')", (alpha.aliases || []).includes("Alpha College — Karachi"));
  check("IOBM: students, offer and confession moved; alias kept; students' university name updated", on(iobm._id) === 5 && on(legacy.IOBM) === 0 && String(rows("Offer", (o) => String(o._id) === String(offerId))[0].university) === String(iobm._id) && String(rows("Confession", (c) => String(c._id) === String(confId))[0].university) === String(iobm._id) && iobm.aliases.includes("IOBM") && rows("User", (u) => String(u.university) === String(iobm._id)).every((u) => u.universityName === "Institute of Business Management"));
  check("the merged entries are hidden, pointing at their university", byName("IOBM").status === "hidden" && String(byName("IOBM").mergedInto) === String(iobm._id));
  check("NUST Islamabad matched into NUST (approved)", on(nust._id) === 2 && String(byName("NUST Islamabad").mergedInto) === String(nust._id));
  check("skipped rows untouched: KASBIT, COMSATS Lahore, Some College, Mystery Campus still unmatched with their students", ["KASBIT", "COMSATS Lahore", "Some College", "Mystery Campus", "Taken Name College"].every((n) => !byName(n).status && on(legacy[n]) === typed[n]));
  const logs = rows("AdminActionLog", (l) => l.actor === "script");
  check("one log row per write: 2 adds + 4 matches, actor 'script', no admin, the owner's reason", logs.length === 6 && logs.every((l) => l.actor === "script" && !l.admin && l.reason === "owner-approved university map") && logs.filter((l) => l.action === "university.add_unmatched").length === 2 && logs.filter((l) => l.action === "university.match").length === 4, JSON.stringify(logs.map((l) => [l.action, l.actor, l.reason])));
  check("summary: written 2 added, 4 matched, 17 students", /written: 2 added, 4 matched, 17 students; 0 already done; 7 skipped/.test(text), text.split("\n").filter((l) => /written/.test(l)).join(" "));

  console.log("── idempotent: a second --apply changes nothing");
  const after = snapshot();
  ({ r, text } = await runScript(CSV, true)); allOutput.push(text);
  check("second run: nothing written, no new log rows", snapshot() === after && r.done.add === 0 && r.done.match === 0);
  check("second run: the 6 done rows say 'already done', the 7 skipped are still listed", r.already === 6 && r.skipped.length === 7, JSON.stringify({ already: r.already, skipped: r.skipped.map((s) => s.typed) }));
  ({ r, text } = await runScript(CSV, false)); allOutput.push(text);
  check("a dry run after it: 0 to write, 6 already done", r.would.add === 0 && r.would.match === 0 && r.already === 6 && snapshot() === after);

  console.log("── output: counts and university names only");
  const all = allOutput.join("\n");
  check("no student name, e-mail, phone or id in any output", leaks(all).length === 0, leaks(all).slice(0, 3).join(" | "));
  check("no database id at all in the output", !/\b[a-f0-9]{24}\b/i.test(all));

  console.log("── the admin pages, on the same service");
  let res2 = await call("GET", "/api/admin/actions?targetType=University", { tok });
  const scriptRows = (res2.json?.data?.rows || []).filter((x) => x.admin?.name === "script");
  check("admin actions page: the script's rows show 'script' as who", res2.status === 200 && scriptRows.length === 6 && scriptRows.every((x) => x.admin.id === null && x.reason === "owner-approved university map"), `${res2.status} ${scriptRows.length}`);
  res2 = await call("GET", "/api/admin/actions/facets", { tok });
  check("admin actions facets: still answers (the script has no admin id)", res2.status === 200 && Array.isArray(res2.json?.data?.admins) && res2.json.data.admins.every((a) => a.id && a.id !== "null"), JSON.stringify(res2.json?.data?.admins));
  res2 = await call("POST", `/api/admin/universities/unmatched/${legacy["Some College"]}/match`, { tok, body: { toId: String(iobm._id) } });
  check("portal 'match to…' still works and logs the admin", res2.status === 200 && on(legacy["Some College"]) === 0 && rows("AdminActionLog", (l) => l.action === "university.match" && l.targetId === String(legacy["Some College"]) && String(l.admin) === String(ids.admin) && !l.actor).length === 1);
  res2 = await call("POST", `/api/admin/universities/unmatched/${legacy.KASBIT}/add`, { tok, body: {} });
  check("portal 'add as new' without a city: still refused (CITY_REQUIRED)", res2.status === 400 && res2.json?.error?.code === "CITY_REQUIRED" && !byName("KASBIT").status);
  res2 = await call("POST", `/api/admin/universities/unmatched/${legacy.KASBIT}/add`, { tok, body: { city: "Karachi" } });
  check("portal 'add as new' with a city: approved, logged with the admin", res2.status === 200 && byName("KASBIT").status === "approved" && rows("AdminActionLog", (l) => l.action === "university.add_unmatched" && l.targetId === String(legacy.KASBIT) && String(l.admin) === String(ids.admin)).length === 1);
  res2 = await call("POST", `/api/admin/universities/unmatched/${legacy.KASBIT}/add`, { tok, body: { city: "Karachi" } });
  check("portal 'add as new' twice: NOT_UNMATCHED (409)", res2.status === 409 && res2.json?.error?.code === "NOT_UNMATCHED");
  const logSvc = reqS("./services/adminActionLog");
  let threw = null; try { await logSvc.record({ action: "x", targetType: "University", targetId: "1" }); } catch (e) { threw = e.message; }
  check("the log still refuses a row with neither an admin id nor actor 'script'", /admin id is required/.test(threw || ""), threw);

  h.finish(server);
})().catch((e) => { console.error(e); process.exit(1); });
