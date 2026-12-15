// scripts/university-map-apply.js run ALONE, as on the live database (fix/university-map-models): the portal server
// loads every model at startup, a script doesn't. Each mode runs in a fresh child process that requires NO model
// first, with the in-memory database other tests use (tests/hide-user-secrets/fake-mongo), and calls the script's
// real entry (main: reads the CSV file, "connects", runs, "disconnects"). Dry run, --apply, then --apply again.
// A missing model must not happen; if one ever does, the error names the model and nothing else.
//   node tests/university-map-standalone/run.js [serverDir]
const path = require("path");
const fs = require("fs");
const os = require("os");
const { spawnSync } = require("child_process");
const SERVER = path.resolve(process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : path.join(__dirname, "..", ".."));

const CSV = [
  "typed_name,target,note",
  "City School,The City School,after the ADD row",
  "IOBM,Institute of Business Management,match",
  "The City School — Karachi,ADD:The City School|Karachi,check",
  "Lone Name,Nowhere University,missing target",
].join("\n");

// ── the child: a fresh process, nothing registered, then the script's entry
async function child(mode) {
  const mongoose = require(path.join(SERVER, "node_modules", "mongoose"));
  const fake = require(path.join(SERVER, "tests", "hide-user-secrets", "fake-mongo"));
  fake.install(mongoose, mongoose.Types.ObjectId, { unique: true, interleave: true });
  const modelsBefore = mongoose.modelNames();
  const oid = () => new mongoose.Types.ObjectId();
  const ids = { iobm: oid(), typedIobm: oid(), typedCity: oid(), typedCity2: oid(), lone: oid() };
  fake.seed("universities", [
    { _id: ids.iobm, name: "Institute of Business Management", key: "institute business management", status: "approved", city: "Karachi", aliases: [] },
    { _id: ids.typedIobm, name: "IOBM" }, { _id: ids.typedCity, name: "The City School — Karachi" }, { _id: ids.typedCity2, name: "City School" }, { _id: ids.lone, name: "Lone Name" },
  ]);
  const students = [];
  const addStudents = (uni, n, typed) => { for (let i = 0; i < n; i++) { const id = oid(); students.push(id); fake.seed("users", [{ _id: id, name: `Hidden Student ${students.length}`, email: `hidden${students.length}@test.local`, phone: "03001234567", role: "student", university: uni, universityName: typed, createdAt: new Date(), updatedAt: new Date() }]); } };
  addStudents(ids.typedIobm, 3, "IOBM"); addStudents(ids.typedCity, 2, "The City School — Karachi"); addStudents(ids.typedCity2, 1, "City School"); addStudents(ids.lone, 1, "Lone Name");
  fake.seed("offers", [{ _id: oid(), title: "10% off", university: ids.typedIobm, createdAt: new Date() }]);

  const csvFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "unimap-")), "map.csv");
  fs.writeFileSync(csvFile, CSV);
  process.env.MONGO_URI = "mongodb://in-memory.invalid/test"; // never dialled: connect is the in-memory one below
  mongoose.connect = async () => mongoose; mongoose.disconnect = async () => {};
  const script = require(path.join(SERVER, "scripts", "university-map-apply.js"));
  const out = []; const err = [];
  const log = console.log; const error = console.error; const exit = process.exit;
  console.log = (...a) => out.push(a.join(" ")); console.error = (...a) => err.push(a.join(" "));
  process.exit = (c) => { throw Object.assign(new Error("exit"), { exitCode: c }); };
  let threw = null;
  const runs = mode === "apply" ? [["--csv", csvFile, "--apply"], ["--csv", csvFile, "--apply"]] : [["--csv", csvFile]];
  try { for (const a of runs) { out.push("=== run"); await script.main(a); } } catch (e) { threw = `${e.name}: ${e.message}`; }
  console.log = log; console.error = error; process.exit = exit;
  const S = (n) => fake.STORE.get(n) || [];
  const uni = (name) => S("universities").find((u) => u.name === name);
  const on = (id) => S("users").filter((u) => String(u.university) === String(id)).length;
  const city = uni("The City School");
  log(JSON.stringify({
    modelsBefore, threw, out, err,
    secrets: [...students.map(String), ...S("users").map((u) => u.name), ...S("users").map((u) => u.email), "03001234567", ...Object.values(ids).map(String)],
    state: {
      iobmStudents: on(ids.iobm), typedIobmStudents: on(ids.typedIobm), offerMoved: String(S("offers")[0].university) === String(ids.iobm),
      iobmAlias: (uni("Institute of Business Management").aliases || []).includes("IOBM"),
      city: city ? { status: city.status, city: city.city, students: on(city._id), aliases: city.aliases || [] } : null,
      loneUntouched: !uni("Lone Name").status && on(ids.lone) === 1,
      logs: S("adminactionlogs").map((l) => ({ action: l.action, actor: l.actor || null, admin: l.admin || null, reason: l.reason })),
    },
  }));
}

if (process.argv.includes("--child")) {
  child(process.argv[process.argv.indexOf("--child") + 1]).catch((e) => { console.log(JSON.stringify({ crashed: `${e.name}: ${e.message}` })); });
  return;
}

// ── the parent: run each mode in its own process and check
const results = [];
const check = (name, ok, detail = "") => { results.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${!ok && detail ? "  (" + detail + ")" : ""}`); };
const runChild = (mode) => {
  const r = spawnSync(process.execPath, [__filename, SERVER, "--child", mode], { encoding: "utf8", cwd: SERVER, timeout: 120000 });
  const line = String(r.stdout || "").trim().split("\n").filter((l) => l.startsWith("{")).pop();
  try { return JSON.parse(line); } catch (e) { return { crashed: `no result (exit ${r.status}): ${String(r.stderr || "").slice(0, 300)}` }; }
};
const leaks = (r) => { const all = [...(r.out || []), ...(r.err || [])].join("\n"); return (r.secrets || []).filter((x) => x && all.includes(x)); };

console.log("── dry run, alone (no model loaded first)");
let r = runChild("dry");
check("the child starts with no model registered", Array.isArray(r.modelsBefore) && r.modelsBefore.length === 0, JSON.stringify(r.modelsBefore || r.crashed));
check("dry run: no error (no MissingSchemaError)", !r.crashed && !r.threw && !(r.err || []).length, r.crashed || r.threw || (r.err || []).join(" | "));
const dryText = (r.out || []).join("\n");
check("dry run: says what it would do, with student counts", /add\s+line \d+\s+The City School — Karachi\s+→ new "The City School" \(Karachi\): 2 students/.test(dryText) && /match\s+line \d+\s+City School\s+→ "The City School" \(added above\): 1 student/.test(dryText) && /match\s+line \d+\s+IOBM\s+→ "Institute of Business Management": 3 students/.test(dryText), dryText);
check("dry run: would write 1 added, 2 matched, 6 students; 1 skipped", /would write: 1 added, 2 matched, 6 students; 0 already done; 1 skipped — nothing written/.test(dryText), dryText.split("\n").filter((l) => /would write/.test(l)).join(""));
check("dry run: nothing written", r.state && r.state.iobmStudents === 0 && r.state.typedIobmStudents === 3 && !r.state.city?.status && r.state.logs.length === 0, JSON.stringify(r.state));
check("dry run output: no student name, e-mail, phone or id", leaks(r).length === 0 && !/\b[a-f0-9]{24}\b/i.test(dryText), leaks(r).join(" | "));

console.log("── --apply alone, then --apply again");
r = runChild("apply");
check("the child starts with no model registered", Array.isArray(r.modelsBefore) && r.modelsBefore.length === 0, JSON.stringify(r.modelsBefore || r.crashed));
check("--apply: no error", !r.crashed && !r.threw && !(r.err || []).length, r.crashed || r.threw || (r.err || []).join(" | "));
const s = r.state || {};
check("IOBM: 3 students and the offer moved into Institute of Business Management, alias kept", s.iobmStudents === 3 && s.typedIobmStudents === 0 && s.offerMoved && s.iobmAlias, JSON.stringify(s));
check("\"The City School\" added (Karachi) and 'City School' matched into it: 3 students", s.city && s.city.status === "approved" && s.city.city === "Karachi" && s.city.students === 3 && s.city.aliases.includes("City School"), JSON.stringify(s.city));
check("the missing target is untouched", s.loneUntouched === true);
check("3 log rows, actor 'script', no admin, the owner's reason (and none from the second run)", Array.isArray(s.logs) && s.logs.length === 3 && s.logs.every((l) => l.actor === "script" && !l.admin && l.reason === "owner-approved university map"), JSON.stringify(s.logs));
const applyText = (r.out || []).join("\n");
const [first = "", second = ""] = applyText.split("=== run").slice(1);
check("first --apply: written 1 added, 2 matched, 6 students", /written: 1 added, 2 matched, 6 students; 0 already done; 1 skipped/.test(first), first.split("\n").filter((l) => /written/.test(l)).join(""));
check("second --apply: nothing written, 3 already done", /written: 0 added, 0 matched, 0 students; 3 already done; 1 skipped/.test(second), second.split("\n").filter((l) => /written/.test(l)).join(""));
check("--apply output: no student name, e-mail, phone or id", leaks(r).length === 0 && !/\b[a-f0-9]{24}\b/i.test(applyText), leaks(r).join(" | "));

console.log("── a missing model is named, with no data");
const { writeError } = require(path.join(SERVER, "scripts", "university-map-apply.js"));
const fakeErr = Object.assign(new Error('Schema hasn\'t been registered for model "Widget".\nUse mongoose.model(name, schema)'), { name: "MissingSchemaError" });
check("MissingSchemaError → 'the model \"Widget\" isn't loaded'", typeof writeError === "function" && writeError(fakeErr) === 'failed (MissingSchemaError: the model "Widget" isn\'t loaded)', typeof writeError === "function" ? writeError(fakeErr) : "writeError not exported");

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
