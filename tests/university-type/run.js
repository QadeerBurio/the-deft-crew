// University.type (feat/university-type): university | college | school, blank = not set. The admin list returns it
// and filters by it (type=…, or none); add / edit set it (anything else: 400 TYPE_INVALID), the change is logged.
// scripts/university-type-apply.js on a fake database: the owner's decisions first (exact name), then the name rules;
// only blank types are set, never overwritten; "College" only → blank and listed; a "School" from the HEC list is
// listed; unmatched and merged-away entries are left alone; the map's ADD rows still blank are listed; "sector" is
// never touched. Dry run writes nothing; --apply logs one row per entry (actor "script"); a second run changes
// nothing. main() alone (a fresh process, no model loaded) writes the review CSV. Counts and names only.
//   node tests/university-type/run.js [serverDir]
const path = require("path");
const fs = require("fs");
const os = require("os");
const { spawnSync } = require("child_process");
const SERVER = path.resolve(process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : path.join(__dirname, "..", ".."));

// ── the child (main() alone, as on the live database): a fresh process, nothing registered
async function child(mode) {
  const mongoose = require(path.join(SERVER, "node_modules", "mongoose"));
  const fake = require(path.join(SERVER, "tests", "hide-user-secrets", "fake-mongo"));
  fake.install(mongoose, mongoose.Types.ObjectId, { unique: true, interleave: true });
  const modelsBefore = mongoose.modelNames();
  const oid = () => new mongoose.Types.ObjectId();
  const ids = [oid(), oid(), oid(), oid()];
  fake.seed("universities", [
    { _id: ids[0], name: "Nixor College", status: "approved", city: "Karachi", source: "signup", sector: "Private" },
    { _id: ids[1], name: "Sample University Lahore", status: "approved", city: "Lahore", source: "seed", sector: "Public" },
    { _id: ids[2], name: "Sample College Quetta", status: "approved", city: "Quetta", source: "admin" },
    { _id: ids[3], name: "typed sample school" },
  ]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unitype-"));
  const review = path.join(dir, "review.csv");
  const map = path.join(dir, "map.csv");
  fs.writeFileSync(map, "typed_name,target,note\nnixor,ADD:Nixor College|Karachi,check\nkasbit,ADD:KASBIT|Karachi,check\n");
  process.env.MONGO_URI = "mongodb://in-memory.invalid/test"; // never dialled: connect is the in-memory one below
  mongoose.connect = async () => mongoose; mongoose.disconnect = async () => {};
  const script = require(path.join(SERVER, "scripts", "university-type-apply.js"));
  const out = []; const err = [];
  const log = console.log; const error = console.error;
  console.log = (...a) => out.push(a.join(" ")); console.error = (...a) => err.push(a.join(" "));
  let threw = null;
  const runs = mode === "apply" ? [["--review", review, "--map", map, "--apply"], ["--review", review, "--map", map, "--apply"]] : [["--review", review, "--map", map]];
  try { for (const a of runs) { out.push("=== run"); await script.main(a); } } catch (e) { threw = `${e.name}: ${e.message}`; }
  console.log = log; console.error = error;
  const S = (n) => fake.STORE.get(n) || [];
  log(JSON.stringify({
    modelsBefore, threw, out, err, ids: ids.map(String),
    review: fs.existsSync(review) ? fs.readFileSync(review, "utf8") : null,
    types: Object.fromEntries(S("universities").map((u) => [u.name, u.type || ""])),
    sectors: Object.fromEntries(S("universities").map((u) => [u.name, u.sector || ""])),
    logs: S("adminactionlogs").map((l) => ({ action: l.action, actor: l.actor || null, reason: l.reason, after: l.after?.type })),
  }));
}
if (process.argv.includes("--child")) {
  child(process.argv[process.argv.indexOf("--child") + 1]).catch((e) => { console.log(JSON.stringify({ crashed: `${e.name}: ${e.message}` })); });
  return;
}

// ── the parent
const h = require("../hiring-fixes/harness")(SERVER, {
  extraRoutes: [["/api/admin/universities", "./routes/adminUniversities.routes"], ["/api/admin/actions", "./routes/adminActions.routes"]],
  models: ["University", "Offer", "Confession", "AdminActionLog"],
});
const { reqS, call, check, rows, oid, user, token, fake, coll } = h;
const script = reqS("./scripts/university-type-apply");

const ids = { admin: oid() };
fake.seed(coll("User"), [user(ids.admin, "admin", "Admin One")]);
const tok = token(ids.admin, "admin");

const E = (name, extra = {}) => ({ _id: oid(), name, status: "approved", city: "Karachi", source: "admin", aliases: [], ...extra });
const U = {
  liaquat: E("Liaquat College of Medicine & Dentistry"),
  nixor: E("nixor college"), // the decision matches whatever the case
  tabani: E("Tabani’s School & College"), // a curly apostrophe: still the owner's "college"
  cityschool: E("The City School"),
  roots: E("Roots Millennium Schools and Colleges", { city: "Islamabad" }),
  tmuc: E("The Millennium Universal College (TMUC)", { source: "seed" }), // a decision beats the HEC rule
  alpha: E("Alpha College", { type: "school" }), // set already: kept, never overwritten
  cedar1: E("Cedar College"), cedar2: E("Cedar College.", { status: "pending" }), // two entries, one decision: ambiguous
  uni: E("Sample University of Karachi", { sector: "Private" }),
  inst: E("Sample Institute of Information Technology", { city: "Lahore" }),
  sciences: E("Sample Institute of Medical Sciences"),
  iba: E("Institute of Business Administration", { source: "seed" }),
  grammar: E("Sample Grammar School"),
  hecSchool: E("Lahore School of Economics", { city: "Lahore", source: "seed" }),
  college: E("Sample College Lahore", { city: "Lahore" }),
  academy: E("Plain Name Academy"),
  seedCollege: E("Sample Seed College", { source: "seed" }), // HEC before the name rules: university, not "College only"
  seedPlain: E("Sample Seed Academy", { source: "seed" }),
  hidden: E("Hidden Sample University", { status: "hidden" }),
  kasbit: E("KASBIT"),
  szabist: E("SZABIST Islamabad Campus", { city: "Islamabad" }),
  kept: E("Already Set University", { type: "college" }),
  typed: { _id: oid(), name: "typed sample university" }, // unmatched: left alone
};
U.merged = E("Merged Sample University", { status: "hidden", mergedInto: U.uni._id });
const MAP = ["typed_name,target,note",
  "liaquat,ADD:Liaquat College of Medicine & Dentistry|Karachi,check",
  "kasbit,ADD:KASBIT|Karachi,check",
  "szabist isb,ADD:SZABIST Islamabad Campus|Islamabad,check",
  "ghost,ADD:Ghost Add College|Karachi,check",
  "iobm,Institute of Business Management,match"].join("\n");

(async () => {
  const server = h.start();
  fake.seed(coll("University"), Object.values(U));
  const byName = (n) => rows("University", (u) => u.name === n)[0];
  const typeOf = (k) => byName(U[k].name)?.type || "";
  const snapshot = () => JSON.stringify([rows("University").map((u) => [String(u._id), u.name, u.type || "", u.sector || "", u.status || ""]), rows("AdminActionLog").length]);
  const runScript = async (apply) => { const out = []; const r = await script.run({ apply, mapCsvText: MAP, log: (l) => out.push(String(l)) }); return { r, text: out.join("\n") }; };
  const allOutput = [];

  console.log("── the model and the admin list");
  const University = reqS("./models/University");
  check("TYPES: university, college, school", JSON.stringify(University.TYPES) === JSON.stringify(["university", "college", "school"]));
  check("a new entry's type defaults to blank", new University({ name: "Blank Default College" }).type === "");
  check("the schema refuses another type", !!new University({ name: "Bad Type", type: "academy" }).validateSync()?.errors?.type);
  let res = await call("GET", "/api/admin/universities", { tok });
  const rowOf = (n) => (res.json?.data || []).find((x) => x.name === n);
  check("the list returns type ('school' set, '' not set)", res.status === 200 && rowOf("Alpha College")?.type === "school" && rowOf("The City School")?.type === "", JSON.stringify(rowOf("Alpha College")));
  res = await call("GET", "/api/admin/universities?type=college", { tok });
  check("?type=college: only colleges", res.status === 200 && res.json.data.map((x) => x.name).join() === "Already Set University", JSON.stringify(res.json?.data?.map((x) => x.name)));
  res = await call("GET", "/api/admin/universities?type=none", { tok });
  check("?type=none: only the ones not set", res.status === 200 && res.json.data.length === Object.keys(U).length - 2 && res.json.data.every((x) => !x.type));
  res = await call("GET", "/api/admin/universities?type=weird", { tok });
  check("an unknown ?type= is ignored (everything)", res.status === 200 && res.json.data.length === Object.keys(U).length);

  console.log("── add / edit");
  res = await call("POST", "/api/admin/universities", { tok, body: { name: "Route Sample College", city: "Karachi", type: "College" } });
  check("add with type (any case) → saved lower case", res.status === 201 && res.json.data.type === "college" && byName("Route Sample College").type === "college", JSON.stringify(res.json));
  const added = byName("Route Sample College");
  res = await call("PATCH", `/api/admin/universities/${added._id}`, { tok, body: { type: "academy" } });
  check("edit to an unknown type: 400 TYPE_INVALID, unchanged", res.status === 400 && res.json?.error?.code === "TYPE_INVALID" && byName("Route Sample College").type === "college", JSON.stringify(res.json));
  res = await call("PATCH", `/api/admin/universities/${added._id}`, { tok, body: { type: "school" } });
  const editLog = rows("AdminActionLog", (l) => l.action === "university.edit" && l.targetId === String(added._id)).pop();
  check("edit to school: saved, logged with before / after type and the admin", res.status === 200 && res.json.data.type === "school" && editLog?.before?.type === "college" && editLog?.after?.type === "school" && String(editLog.admin) === String(ids.admin), JSON.stringify(editLog));
  res = await call("PATCH", `/api/admin/universities/${added._id}`, { tok, body: { type: "" } });
  check("edit to blank: not set again", res.status === 200 && res.json.data.type === "" && byName("Route Sample College").type === "");
  res = await call("PATCH", `/api/admin/universities/${added._id}`, { tok, body: { city: "Lahore" } });
  check("an edit without type keeps it", res.status === 200 && byName("Route Sample College").type === "" && byName("Route Sample College").city === "Lahore");

  console.log("── the name rules");
  const rule = (n) => script.byName(n).type;
  check("'University' → university", rule("Some University Campus") === "university" && rule("Federal Universities Board") === "university");
  check("'Institute of … Technology / Sciences' → university", rule("Sample Institute of Space Technology") === "university" && rule("Sample Institute of Medical Sciences") === "university");
  check("'Institute of Business Administration' → no rule (blank)", rule("Institute of Business Administration") === "" && !script.byName("Institute of Business Administration").check);
  check("'School' → school", rule("Sample Grammar School") === "school");
  check("'College' only → blank, to check", rule("Sample College") === "" && script.byName("Sample College").check === true);
  check("'University College' → university (University wins)", rule("Sample University College") === "university");

  console.log("── dry run (the default): writes nothing");
  const before = snapshot();
  let { r, text } = await runScript(false); allOutput.push(text);
  check("dry run: nothing written", snapshot() === before);
  const row = (n) => r.rows.find((x) => x.name === n) || {};
  check("owner's decisions: Liaquat → university, nixor college → college, Tabani’s → college, The City School → school, Roots → school, TMUC → college",
    row(U.liaquat.name).proposed === "university" && row("nixor college").proposed === "college" && row(U.tabani.name).proposed === "college" && row("The City School").proposed === "school" && row(U.roots.name).proposed === "school" && row(U.tmuc.name).proposed === "college" && row("The City School").why === "owner's decision",
    JSON.stringify([U.liaquat, U.nixor, U.tabani, U.cityschool, U.roots, U.tmuc].map((u) => row(u.name).proposed)));
  check("already set: kept and listed (Alpha College stays school, never overwritten)", row("Alpha College").proposed === "school" && /already school: kept \(would have been college\)/.test(row("Alpha College").why) && r.kept.some((x) => /^Alpha College/.test(x)));
  check("two entries for one decision (Cedar College): left blank, listed", r.ambiguous.includes("Cedar College") && row("Cedar College").proposed === "" && row("Cedar College.").proposed === "");
  check("decisions with no entry listed: Dow, Jinnah, Ziauddin, Adamjee, DJ Sindh, Meritorious, COMMECS, Aga Khan, Beaconhouse", ["Dow International Medical College", "Ziauddin Medical College", "Beaconhouse", "Aga Khan Higher Secondary School"].every((n) => r.missing.includes(n)) && r.missing.length === 9, r.missing.join(" | "));
  check("name rules: University / Institute of IT / Institute of Medical Sciences / hidden University → university; Grammar School → school",
    ["uni", "inst", "sciences", "hidden"].every((k) => row(U[k].name).proposed === "university") && row(U.grammar.name).proposed === "school");
  check("'College' only (Sample College Lahore): blank, listed for the owner", row(U.college.name).proposed === "" && r.check.includes(U.college.name) && !r.check.includes("nixor college"));
  console.log("── order: decision, then the HEC seed list, then the name rules");
  check("decision beats HEC: TMUC (on the HEC list) → college, the owner's decision", row(U.tmuc.name).proposed === "college" && row(U.tmuc.name).why === "owner's decision");
  check("HEC beats 'School': Lahore School of Economics (HEC) → university", row(U.hecSchool.name).proposed === "university" && row(U.hecSchool.name).why === "on the HEC seed list");
  check("HEC beats 'College only': Sample Seed College (HEC) → university, not on the owner's list", row(U.seedCollege.name).proposed === "university" && !r.check.includes(U.seedCollege.name));
  check("HEC with no name rule: Institute of Business Administration, Sample Seed Academy → university", row(U.iba.name).proposed === "university" && row(U.seedPlain.name).proposed === "university" && row(U.iba.name).why === "on the HEC seed list");
  check("not on the HEC list: the name rules (Sample Grammar School → school, Sample College Lahore → blank)", row(U.grammar.name).proposed === "school" && row(U.grammar.name).why === 'name rule: "School"' && row(U.college.name).proposed === "");
  check("no rule (Plain Name Academy, not on the HEC list): blank", row(U.academy.name).proposed === "" && row(U.academy.name).why === "no rule");
  check("decisions: KASBIT and SZABIST Islamabad Campus → university", ["kasbit", "szabist"].every((k) => row(U[k].name).proposed === "university" && row(U[k].name).why === "owner's decision"));
  check("unmatched and merged-away entries: left alone, not in the review", !row("typed sample university").name && !row("Merged Sample University").name && r.skipped.unmatched === 1 && r.skipped.merged === 1);
  check("map ADD rows still blank: only Ghost Add College (not on the list); KASBIT / SZABIST are decided now", JSON.stringify(r.mapBlank) === JSON.stringify(["Ghost Add College (not on the list)"]), JSON.stringify(r.mapBlank));
  check("summary: 'would set: 17 (11 university, 3 college, 3 school)' and 'nothing written'", /would set: 17 \(11 university, 3 college, 3 school\); 2 already set, kept; \d+ left blank — nothing written/.test(text), text.split("\n").filter((l) => /would set: \d/.test(l)).join(""));
  const csv = script.toCsv(r.rows);
  check("review CSV: name,current,proposed,why; quoted where needed; no ids", csv.startsWith("name,current,proposed,why\n") && csv.includes('"Tabani’s School & College",,college') === false && csv.includes("Tabani’s School & College,,college,owner's decision") && csv.includes('Sample College Lahore,,,"""College"" only: left blank for the owner"') && !/\b[a-f0-9]{24}\b/.test(csv), csv.split("\n").slice(0, 4).join(" / "));

  console.log("── --apply: only blank types, through the portal's code");
  ({ r, text } = await runScript(true)); allOutput.push(text);
  check("types set", typeOf("liaquat") === "university" && typeOf("nixor") === "college" && typeOf("cityschool") === "school" && typeOf("uni") === "university" && typeOf("grammar") === "school" && typeOf("hidden") === "university" && typeOf("hecSchool") === "university" && typeOf("kasbit") === "university" && typeOf("tmuc") === "college");
  check("never overwritten: Alpha College still school, Already Set University still college", typeOf("alpha") === "school" && typeOf("kept") === "college");
  check("blank stays blank: Sample College Lahore, Cedar College (both), Plain Name Academy", ["college", "cedar1", "cedar2", "academy"].every((k) => typeOf(k) === ""));
  check("unmatched and merged-away entries untouched", !byName("typed sample university").type && !byName("Merged Sample University").type);
  check("sector never touched", byName(U.uni.name).sector === "Private" && rows("University").filter((u) => u.sector).length === 1);
  const logs = rows("AdminActionLog", (l) => l.actor === "script");
  check("one 'university.edit' log row per entry set (17), actor script, no admin, the owner's reason, after.type", logs.length === 17 && logs.every((l) => l.action === "university.edit" && !l.admin && l.reason === "owner-approved university types" && l.after?.type && !l.before?.type), JSON.stringify(logs.slice(0, 2)));
  check("summary: written 17", /written: 17 \(11 university, 3 college, 3 school\); 2 already set, kept/.test(text), text.split("\n").filter((l) => /written/.test(l)).join(""));

  console.log("── idempotent");
  const after = snapshot();
  ({ r, text } = await runScript(true)); allOutput.push(text);
  check("second --apply: nothing written, no new log rows", snapshot() === after && /written: 0 \(0 university, 0 college, 0 school\); 19 already set, kept/.test(text), text.split("\n").filter((l) => /written/.test(l)).join(""));

  console.log("── the admin pages");
  res = await call("GET", `/api/admin/actions?targetType=University&targetId=${U.liaquat._id}`, { tok });
  check("admin log: the script's row shows 'script' and the reason", res.status === 200 && (res.json?.data?.rows || []).some((x) => x.admin?.name === "script" && x.reason === "owner-approved university types"), JSON.stringify(res.json?.data?.rows?.[0]));
  res = await call("GET", "/api/admin/universities?type=school", { tok });
  check("?type=school after the run", res.status === 200 && res.json.data.map((x) => x.name).sort().join("|") === ["Alpha College", "Roots Millennium Schools and Colleges", "Sample Grammar School", "The City School"].join("|"), JSON.stringify(res.json?.data?.map((x) => x.name)));

  console.log("── output: counts and university names only");
  const all = allOutput.join("\n");
  check("no database id in any output", !/\b[a-f0-9]{24}\b/i.test(all));
  check("no admin id or e-mail", !all.includes(String(ids.admin)) && !/@/.test(all));

  console.log("── main() alone (a fresh process, no model loaded): dry run writes the review CSV, then --apply twice");
  const runChild = (mode) => {
    const c = spawnSync(process.execPath, [__filename, SERVER, "--child", mode], { encoding: "utf8", cwd: SERVER, timeout: 120000 });
    const line = String(c.stdout || "").trim().split("\n").filter((l) => l.startsWith("{")).pop();
    try { return JSON.parse(line); } catch (e) { return { crashed: `no result (exit ${c.status}): ${String(c.stderr || "").slice(0, 300)}` }; }
  };
  let c = runChild("dry");
  const cText = (x) => (x.out || []).join("\n");
  check("alone: no model registered first, no error", Array.isArray(c.modelsBefore) && c.modelsBefore.length === 0 && !c.crashed && !c.threw && !(c.err || []).length, c.crashed || c.threw || (c.err || []).join(" | "));
  check("alone dry run: nothing written, review CSV written with every entry on the list", c.types && Object.values(c.types).every((t) => !t) && /^name,current,proposed,why\n/.test(c.review || "") && (c.review || "").trim().split("\n").length === 4 && /Nixor College,,college,owner's decision/.test(c.review), c.review);
  check("alone dry run: says where the review is; KASBIT (decided, not in this database) listed", /review: .*review\.csv \(3 rows\)/.test(cText(c)) && /decided, but no entry with that name on the list \(\d+\):[\s\S]*\n\s+KASBIT\n/.test(cText(c)) && !/from the university map, still blank/.test(cText(c)), cText(c));
  check("alone output: no id", !c.ids.some((i) => cText(c).includes(i) || (c.review || "").includes(i)));
  c = runChild("apply");
  check("alone --apply: set, logged (2 rows), sector kept; the second run writes nothing", !c.crashed && !c.threw && c.types["Nixor College"] === "college" && c.types["Sample University Lahore"] === "university" && c.types["Sample College Quetta"] === "" && c.types["typed sample school"] === "" && c.logs.length === 2 && c.logs.every((l) => l.actor === "script") && c.sectors["Nixor College"] === "Private" && /written: 0 /.test(cText(c).split("=== run")[2] || ""), JSON.stringify({ t: c.types, l: c.logs, e: c.crashed || c.threw }));
  check("--apply writes no review file", c.review === null);

  h.finish(server);
})().catch((e) => { console.error(e); process.exit(1); });
