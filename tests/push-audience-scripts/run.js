// Push targeting step 1: scripts/push-audience-audit.js and scripts/push-audience-backfill.js on a fake database
// (services/push/audienceData). Owner rules:
//   audit: read-only; the numbers (matched / not, city / not, reachable by project) right
//   backfill: dry run by default (no write at all); --apply writes in batches; exact name / alias, the name without
//   spaces and a unique short name are linked; anything else close goes to the review list and is never linked; a
//   stored approved university or a city the student set is never overwritten (a stored one merged into an approved
//   university is repointed to it: owner, 14 Dec 2026); a missing city comes from the matched university
//   output (console and the review CSV): counts and university names only — never a name, e-mail, phone, token or id;
//   a name only one student typed, or one that looks like an e-mail or phone, is never shown
//   reports/ is git-ignored (the review CSV is never committed)
//   node tests/push-audience-scripts/run.js [serverDir]
const fs = require("fs");
const path = require("path");
const h = require(path.join(__dirname, "..", "hiring-fixes", "harness"))(process.argv[2]);
const { reqS, check, oid, user, fake, coll, start, finish, SERVER } = h;

const D14 = "d14cdf3a-2494-4d4f-bee0-90f862bf3389";
const tok = (k, projectId) => ({ token: `ExponentPushToken[${k}]`, platform: "android", ...(projectId ? { projectId } : {}) });
const UNI = oid(); const UNI_B = oid(); const UNI_C = oid(); const UNI_HIDDEN = oid(); const IBA1 = oid(); const IBA2 = oid();
fake.seed(coll("University"), [
  { _id: UNI, name: "Mehran University of Engineering & Technology", shortName: "MUET", city: "Jamshoro", status: "approved", aliases: ["Mehran UET"] },
  { _id: UNI_B, name: "NED University of Engineering and Technology", shortName: "NEDUET", city: "Karachi", status: "approved" },
  { _id: UNI_C, name: "Sample Science College", shortName: "SSC", city: "Hyderabad", status: "approved" },
  { _id: UNI_HIDDEN, name: "Old Name College", city: "Quetta", status: "hidden", mergedInto: UNI_C },
  { _id: IBA1, name: "Institute of Business Administration Karachi", shortName: "IBA", city: "Karachi", status: "approved" },
  { _id: IBA2, name: "Institute of Business Administration Sukkur", shortName: "IBA", city: "Sukkur", status: "approved" },
]);
const S = {};
const s = (k, extra = {}, tokens = [tok(k, D14)]) => { const id = oid(); S[k] = id; return user(id, "student", `Secret Person ${k}`, { city: "", university: null, universityName: "", phone: "03001234567", pushTokens: tokens, ...extra }); };
const students = [
  s("stored", { university: UNI, universityName: "Mehran University of Engineering & Technology", city: "Jamshoro" }),
  s("storedHidden", { university: UNI_HIDDEN, universityName: "Old Name College" }),  // stored (merged): repointed to UNI_C, city from it
  s("exact1", { universityName: "mehran university of engineering and technology" }), // exact (case, &/and)
  s("exact2", { universityName: "Mehran University of Engineering & Technology", city: "Hyderabad" }), // city set: kept
  s("alias", { universityName: "Mehran UET" }),
  s("compact", { universityName: "NEDUniversity of Engineering and Technology" }),     // spaces only
  s("short", { universityName: "ssc" }),                                               // unique short name
  s("iba", { universityName: "IBA" }),                                                 // short name of two: review
  s("close1", { universityName: "NED Engineering University" }),                       // close: review only
  s("close2", { universityName: "NED Engineering University" }),
  s("single", { universityName: "Tiny Place Academy" }),                               // one student: never shown
  s("email", { universityName: "someone.private@example.com" }),                       // looks personal: never shown
  s("email2", { universityName: "someone.private@example.com" }),
  s("none", {}, []),
  s("noproject", { universityName: "Mehran UET" }, [tok("noproject")]),
  s("old", {}, [tok("old", "112506b0-7553-4a1b-afeb-6a37019cc15f")]),
  s("refused"),
];
fake.seed(coll("User"), [...students, user(oid(), "brand", "Some Brand", { universityName: "Mehran UET", city: "" })]);
fake.seed(coll("EngagementProfile"), [{ _id: oid(), user: S.refused, osPushPermission: "denied", notifPrefs: {} }]);
const userRow = (k) => (fake.STORE.get(coll("User")) || []).find((u) => String(u._id) === String(S[k]));
const snapshotUsers = () => JSON.stringify(fake.STORE.get(coll("User")));
const PERSONAL = /Secret Person|@test\.local|03001234567|ExponentPushToken|[a-f0-9]{24}|someone\.private|example\.com|Tiny Place/;

(async () => {
  const server = start();
  const data = reqS("./services/push/audienceData");
  const auditScript = reqS("./scripts/push-audience-audit.js");
  const backfillScript = reqS("./scripts/push-audience-backfill.js");

  console.log("── audit (read-only)");
  let before = snapshotUsers();
  const a = await data.audit();
  check("audit writes nothing", snapshotUsers() === before);
  check("students counted (not brands)", a.students === students.length, String(a.students));
  check("matched (stored, approved or merged into an approved one): 2; stored but not approved: 0", a.university.storedApproved === 2 && a.university.storedNotApproved === 0, JSON.stringify(a.university));
  check("matchable by name: exact ×2, alias, compact, short, the no-project one (6)", a.university.matchableByName === 6, JSON.stringify(a.university));
  check("typed with no match: iba, close ×2, single, email ×2 (6); none: 3", a.university.unmatchedTyped === 6 && a.university.none === 3, JSON.stringify(a.university));
  check("city: 2 with, the rest without; fillable from the university counted", a.city.with === 2 && a.city.without === students.length - 2 && a.city.fillableFromUniversity === 6, JSON.stringify(a.city));
  check("reach: no project 1, old project 1, refused 1, no token 1, tdc project the rest", a.reach.noProject === 1 && a.reach.otherProject === 1 && a.reach.pushRefused === 1 && a.reach.noToken === 1 && a.reach.d14cdf3a === students.length - 4, JSON.stringify(a.reach));
  check("unmatched names shown: only names 2+ students typed (the close one)", a.unmatchedNames.length === 1 && a.unmatchedNames[0].name === "NED Engineering University" && a.unmatchedNames[0].count === 2, JSON.stringify(a.unmatchedNames));
  check("…singletons and e-mail-looking values counted, never shown", a.unmatchedSingletons === 2 && a.unmatchedPersonalLooking === 2, `${a.unmatchedSingletons} ${a.unmatchedPersonalLooking}`);
  const auditText = auditScript.format(a);
  check("the audit's printout: counts and university names only (no name, e-mail, phone, token, id)", !PERSONAL.test(auditText), (auditText.match(PERSONAL) || [])[0]);

  console.log("── backfill: dry run (the default)");
  before = snapshotUsers();
  const dry = await data.backfill();
  check("dry run writes nothing", snapshotUsers() === before && dry.apply === false && dry.written.university === 0 && dry.written.city === 0);
  check("links planned: exact 3 (incl. the no-project one), compact 1, short 1; kept 1; repoint 1 (the merged one)", dry.university.exact === 4 - 1 + 1 && dry.university.compact === 1 && dry.university.short === 1 && dry.university.kept === 1 && dry.university.repoint === 1 && dry.plan.repointStudents === 1, JSON.stringify(dry.university));
  check("not linked → review: iba (two IBAs), close ×2, single, e-mail ×2", dry.university.review === 6, JSON.stringify(dry.university));
  check("review list: the close name with its candidate; IBA isn't (typed by one student)", dry.review.length === 1 && dry.review[0].name === "NED Engineering University" && dry.review[0].candidates.includes("NED University of Engineering and Technology"), JSON.stringify(dry.review));
  const dryText = backfillScript.format(dry, "reports/x.csv");
  check("dry-run printout says so and has counts and university names only", /^\[dry run — no database writes\]/.test(dryText) && /nothing written/.test(dryText) && !PERSONAL.test(dryText), (dryText.match(PERSONAL) || [])[0]);
  const csv = backfillScript.reviewCsv(dry);
  check("review CSV: name, students, why, candidates; nothing personal", /^name,students,why,candidates\n/.test(csv) && !PERSONAL.test(csv), csv);

  console.log("── backfill: --apply");
  const res = await data.backfill({ apply: true, batch: 2 });
  check("apply: universities written for the planned students, in batches", res.written.university === res.plan.students && res.written.batches >= 3, JSON.stringify(res.written));
  check("exact / alias / compact / short linked to the right university", String(userRow("exact1").university) === String(UNI) && String(userRow("alias").university) === String(UNI) && String(userRow("compact").university) === String(UNI_B) && String(userRow("short").university) === String(UNI_C));
  check("the typed name is kept (never rewritten)", userRow("exact1").universityName === "mehran university of engineering and technology");
  check("review ones never linked (IBA with two candidates, the close name)", !userRow("iba").university && !userRow("close1").university && !userRow("single").university);
  check("a stored approved university is never overwritten; a merged one is repointed to its approved target", String(userRow("storedHidden").university) === String(UNI_C) && String(userRow("stored").university) === String(UNI) && res.written.repointed === 1, JSON.stringify(res.written));
  check("…the typed name of the repointed one is kept", userRow("storedHidden").universityName === "Old Name College");
  check("missing city filled from the matched university", userRow("exact1").city === "Jamshoro" && userRow("compact").city === "Karachi" && userRow("short").city === "Hyderabad" && userRow("storedHidden").city === "Hyderabad");
  check("a city the student set is never overwritten", userRow("exact2").city === "Hyderabad" && userRow("stored").city === "Jamshoro");
  check("brands are never touched", (fake.STORE.get(coll("User")) || []).filter((u) => u.role === "brand").every((u) => !u.university && u.city === ""));
  const again = await data.backfill({ apply: true });
  check("a second run finds nothing left to do (idempotent)", again.written.university === 0 && again.written.repointed === 0 && again.written.city === 0 && again.plan.students === 0 && again.plan.repointStudents === 0, JSON.stringify(again.written));
  const applyText = backfillScript.format(res);
  check("apply printout: counts only", /APPLIED/.test(applyText) && /written: \d+ universities, \d+ repointed, \d+ cities/.test(applyText) && !PERSONAL.test(applyText));

  console.log("── the scripts themselves");
  for (const f of ["scripts/push-audience-audit.js", "scripts/push-audience-backfill.js", "services/push/audienceData.js", "services/push/audience.js"]) {
    const src = fs.readFileSync(path.join(SERVER, f), "utf8");
    check(`${f}: never logs MONGO_URI, an error message or a person`, !/console\.\w+\([^)]*(MONGO_URI\b(?!\s*is not set)|e\.message|err\.message|\.email|\.phone|\.name\b(?!\s*\|\|))/.test(src.replace(/Refusing to run: MONGO_URI is not set\./g, "")));
  }
  check("the backfill refuses without MONGO_URI and writes only with --apply", /Refusing to run: MONGO_URI is not set/.test(fs.readFileSync(path.join(SERVER, "scripts/push-audience-backfill.js"), "utf8")) && /const apply = args\.includes\("--apply"\)/.test(fs.readFileSync(path.join(SERVER, "scripts/push-audience-backfill.js"), "utf8")));
  check(".gitignore ignores reports/ (the review CSV is never committed)", /^reports\/\s*$/m.test(fs.readFileSync(path.join(SERVER, ".gitignore"), "utf8")));

  finish(server);
})().catch((e) => { console.error("CRASH", e); process.exit(1); });
