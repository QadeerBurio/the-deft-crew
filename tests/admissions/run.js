// feat/admissions: the admissions tracker (flag admissionsV1), its admin side, saves and deadline reminders.
//   universities: a foreign university (country) never shows at signup / in the dropdowns / as a student's university;
//     the admin list filters by country; official domains are cleaned and checked
//   admin: a draft needs official links (the university's domains or a government site), a valid intake / call / level /
//     fee; university + intake + call + level + programme is unique (programme blank = the general call); scholarships
//     .manage proposes, admissions.review publishes / archives / approves (enforced mode: 403 without it); an edit to a
//     published row waits in the review queue; stale list; verify
//   app: 404 unless signed in with the flag; only published rows; status from the dates; an estimate is "expected" and
//     never open; filters; detail with related scholarships
//   import: drafts only; dry run saves nothing; duplicates (file and saved), unknown universities, wrong country,
//     unofficial links, bad dates skipped with reasons; the template
//   saves + reminders: 14 / 7 days relevant, 1 day personal (essential), quiet hours, once per deadline, a moved deadline
//     re-arms, a missed day sends the most urgent one, several on one run = one push, no estimates, flag per student,
//     saved scholarship programmes too
//   estimates: a closed call rolls forward as a draft estimate (once); publishing the confirmed call archives the
//     estimate, moves its saves and sends one "dates confirmed" notice
//   POST /api/admin/exchange/add notifies nobody (it used to notify the admin)
//   node tests/admissions/run.js [serverDir]
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || "test-only-not-a-key";
const h = require("../hiring-fixes/harness")(process.argv[2], {
  extraRoutes: [
    ["/api/universities", "./routes/university.routes"],
    ["/api/admissions", "./routes/admissions.routes"],
    ["/api/admin/universities", "./routes/adminUniversities.routes"],
    ["/api/admin/admissions", "./routes/adminAdmissions.routes"],
    ["/api/admin", "./routes/admin.routes"],
    ["/api/engagement", "./routes/engagement.routes"],
  ],
  models: ["University", "Admission", "AdmissionChange", "SavedItem", "Exchange", "Scholarships", "Notification", "AdminActionLog", "AdminAccessShadow", "EngagementProfile"],
});
const { call, upload, check, oid, user, token, fake, coll, rows, same, reqS, start, finish } = h;
const status = reqS("./services/admissions/status");
const reminders = reqS("./services/admissions/reminders");
const life = reqS("./services/admissions/lifecycle");
const Admission = reqS("./models/Admission");

const S = oid(); const O = oid(); const A = oid(); const M = oid(); const R = oid();
fake.seed(coll("User"), [
  user(S, "student", "Sana Student"), user(O, "student", "Omar Other"), user(A, "admin", "Ada Admin"),
  user(M, "admin", "Mo Maker", { adminAccess: { level: "member", permissions: ["scholarships.manage"], status: "active" } }),
  user(R, "admin", "Rita Reviewer", { adminAccess: { level: "member", permissions: ["scholarships.manage", "admissions.review"], status: "active" } }),
]);
const T = { S: token(S, "student"), O: token(O, "student"), A: token(A, "admin"), M: token(M, "admin"), R: token(R, "admin") };
process.env.FLAG_ADMISSIONS_V1 = `ids:${S}`;
process.env.FLAG_ADMIN_RBAC_ENFORCE = "on";

const U_IT = oid(); const U_IT2 = oid(); const U_PK = oid();
const now0 = new Date();
fake.seed(coll("University"), [
  { _id: U_IT, name: "Universita di Esempio", shortName: "UniEs", city: "Bologna", country: "IT", officialDomains: ["uni-esempio.it"], aliases: ["University of Esempio"], key: "universita di esempio", status: "approved", source: "admin", createdAt: now0, updatedAt: now0 },
  { _id: U_IT2, name: "Politecnico Senza Dominio", city: "Torino", country: "IT", officialDomains: [], aliases: [], key: "politecnico senza dominio", status: "approved", source: "admin", createdAt: now0, updatedAt: now0 },
  { _id: U_PK, name: "Karachi Test University", shortName: "KTU", city: "Karachi", aliases: [], key: "karachi test university", status: "approved", source: "seed", createdAt: now0, updatedAt: now0 },
]);
const P1 = oid(); const SCH1 = oid();
fake.seed(coll("Scholarships"), [{ _id: SCH1, programId: P1, name: "Esempio Merit Award", amount: "5000", currency: "EUR", requirements: [], active: true, createdAt: now0, updatedAt: now0 }]);

const day = (n) => require(require("path").join(h.SERVER, "utils", "karachiTime")).addDays(status.nowIn("Europe/Rome").day, n);
fake.seed(coll("Exchange"), [{ _id: P1, title: "Esempio exchange", university: "University of Esempio", location: "Bologna, Italy", degree: "Masters", appStart: day(-10), deadline: day(20), duration: "1 year", requirements: [], link: "", active: true, scholarship: SCH1, createdAt: now0, updatedAt: now0 }]);

const base = (extra = {}) => ({
  universityId: String(U_IT), intake: "2027/28", call: "first", level: "master", programme: "",
  opens: day(-30), deadline: day(30), fee: { amount: 30, currency: "eur" },
  english: { tests: [{ test: "IELTS", min: 6 }, { test: "toefl", min: 80 }], moiAccepted: "yes" },
  cgpa: [{ min: 2.8, scale: 4, appliesTo: "pk" }],
  extraSteps: [{ kind: "universitaly", url: "https://www.universitaly.it/", deadline: day(40) }, { kind: "dsu" }],
  documents: ["Transcript", "Passport"],
  applyUrl: "https://apply.uni-esempio.it/start", sourceUrl: "https://www.uni-esempio.it/admissions",
  ...extra,
});

(async () => {
  const server = start();

  console.log("-- universities: Pakistan only for students, country + official domains for admins");
  let r = await call("GET", "/api/universities");
  check("the public list (signup / dropdowns) leaves foreign universities out", r.status === 200 && r.json.data.some((u) => u.name === "Karachi Test University") && !r.json.data.some((u) => u.name.includes("Esempio")));
  r = await call("GET", "/api/universities?search=esempio");
  check("search leaves them out too", r.status === 200 && r.json.data.length === 0);
  r = await call("PUT", "/api/universities/mine", { tok: T.S, body: { universityId: String(U_IT) } });
  check("a student can't pick a foreign university", r.status === 400 && r.json.error.code === "UNIVERSITY_NOT_AVAILABLE");
  r = await call("GET", "/api/admin/universities?country=IT", { tok: T.A });
  check("admin list: country=IT shows the Italian ones", r.status === 200 && r.json.data.length === 2 && r.json.data.every((u) => u.country === "IT"));
  r = await call("GET", "/api/admin/universities?country=PK", { tok: T.A });
  check("admin list: country=PK shows blank-country entries as Pakistan", r.status === 200 && r.json.data.length === 1 && r.json.data[0].country === "PK");
  r = await call("GET", "/api/admin/universities/countries", { tok: T.A });
  check("countries with counts (PK first)", r.status === 200 && r.json.data[0].code === "PK" && r.json.data.find((c) => c.code === "IT")?.count === 2);
  r = await call("PATCH", `/api/admin/universities/${U_IT2}`, { tok: T.A, body: { officialDomains: "https://www.PoliSD.it/admissions, polisd.it ; ammissioni.polisd.it" } });
  check("official domains are cleaned (scheme, www, path, case, repeats)", r.status === 200 && JSON.stringify(r.json.data.officialDomains) === JSON.stringify(["polisd.it", "ammissioni.polisd.it"]));
  r = await call("PATCH", `/api/admin/universities/${U_IT2}`, { tok: T.A, body: { officialDomains: "not a domain" } });
  check("a non-domain is refused", r.status === 400 && r.json.error.code === "DOMAIN_INVALID");
  r = await call("PATCH", `/api/admin/universities/${U_PK}`, { tok: T.A, body: { country: "pk" } });
  check("country PK is stored blank (= Pakistan)", r.status === 200 && r.json.data.country === "PK" && rows("University", (u) => same(u._id, U_PK))[0].country === "");
  r = await call("PATCH", `/api/admin/universities/${U_PK}`, { tok: T.A, body: { country: "Pakistan" } });
  check("a country that isn't a 2-letter code is refused", r.status === 400 && r.json.error.code === "COUNTRY_INVALID");

  console.log("-- admin: drafts and their checks");
  r = await call("POST", "/api/admin/admissions", { tok: T.M, body: base() });
  check("scholarships.manage creates a draft", r.status === 201 && r.json.data.admission.state === "draft");
  const D1 = r.json.data.admission.id;
  const d1 = rows("Admission", (a) => same(a._id, D1))[0];
  check("fields are normalised (fee currency, TOEFL name, CGPA country, country from the university)", d1.fee.currency === "EUR" && d1.english.tests[1].test === "TOEFL_iBT" && d1.cgpa[0].appliesTo === "PK" && d1.country === "IT" && d1.universityName === "Universita di Esempio");
  r = await call("POST", "/api/admin/admissions", { tok: T.M, body: base() });
  check("the same university + intake + call + level + programme → 409", r.status === 409 && r.json.error.code === "DUPLICATE");
  r = await call("POST", "/api/admin/admissions", { tok: T.M, body: base({ programme: "Data Science" }) });
  check("a programme-specific call is a different row (programme is part of the key)", r.status === 201);
  const D2 = r.json.data.admission.id;
  r = await call("POST", "/api/admin/admissions", { tok: T.M, body: base({ programme: "  data   SCIENCE " }) });
  check("the programme is compared without case / spacing", r.status === 409);
  for (const c of ["third", "rolling"]) {
    r = await call("POST", "/api/admin/admissions", { tok: T.M, body: base({ call: c, level: "bachelor" }) });
    check(`call "${c}" is accepted`, r.status === 201, r.text);
  }
  const bad = [
    ["a link on another site", { sourceUrl: "https://www.some-agency.com/italy-deadlines" }, "sourceUrl", /isn't one of Universita di Esempio's official domains/],
    ["an http link", { applyUrl: "http://apply.uni-esempio.it/" }, "applyUrl", /https/],
    ["a look-alike domain", { applyUrl: "https://uni-esempio.it.evil.com/" }, "applyUrl", /official/],
    ["an extra step on another site", { extraSteps: [{ kind: "dsu", url: "https://dsu-portal.example.com/" }] }, "extraSteps", /DSU/],
    ["fee and no fee together", { fee: { none: true, amount: 30, currency: "EUR" } }, "fee", /either/],
    ["no fee given", { fee: {} }, "fee", /no fee/],
    ["a bad intake", { intake: "2027/29" }, "intake", /2027\/28/],
    ["an unknown call", { call: "fourth" }, "call", /Call/],
    ["a day/month date", { deadline: "31/03/2027" }, "deadline", /2027-03-31/],
    ["deadline before opening", { opens: day(10), deadline: day(5) }, "deadline", /before/],
    ["CGPA above its scale", { cgpa: [{ min: 5, scale: 4 }] }, "cgpa", /above/],
    ["an unknown English test", { english: { tests: [{ test: "GRE", min: 300 }] } }, "english", /Unknown English test/],
  ];
  for (const [name, extra, field, re] of bad) {
    r = await call("POST", "/api/admin/admissions", { tok: T.M, body: base({ programme: `p-${name}`, ...extra }) });
    check(`refused: ${name}`, r.status === 400 && r.json.error.errors.some((e) => e.field === field && re.test(e.message)), r.text.slice(0, 200));
  }
  r = await call("POST", "/api/admin/admissions", { tok: T.M, body: { ...base(), universityId: String(U_IT2), applyUrl: "https://apply.unknown-site.it/", sourceUrl: "https://www.universitaly.it/x" } });
  check("a government source passes; a link off the university's domains doesn't", r.status === 400 && r.json.error.errors.length === 1 && r.json.error.errors[0].field === "applyUrl");
  r = await call("POST", "/api/admin/admissions", { tok: T.M, body: { ...base(), universityId: String(U_PK), applyUrl: "https://ktu.edu.pk/", sourceUrl: "https://ktu.edu.pk/" } });
  check("a university without official domains: its links are refused with a pointer to add them", r.status === 400 && /has no official domains yet/.test(r.json.error.errors[0].message));
  r = await call("POST", "/api/admin/admissions", { tok: T.S, body: base({ programme: "student try" }) });
  check("a student can't create one", r.status === 403);

  console.log("-- the app: flag, drafts, publishing");
  r = await call("GET", "/api/admissions", { tok: T.O });
  check("flag off → 404 (older builds / other students see nothing)", r.status === 404);
  r = await call("GET", "/api/admissions");
  check("signed out → 404", r.status === 404);
  r = await call("GET", "/api/admissions", { tok: T.S });
  check("flag on: drafts aren't listed", r.status === 200 && r.json.items.length === 0);
  r = await call("GET", `/api/admissions/${D1}`, { tok: T.S });
  check("a draft's detail is 404", r.status === 404);
  r = await call("POST", `/api/admin/admissions/${D1}/publish`, { tok: T.M });
  check("scholarships.manage alone can't publish (403 ADMIN_PERMISSION_REQUIRED)", r.status === 403 && r.json.code === "ADMIN_PERMISSION_REQUIRED" && r.json.permission === "admissions.review");
  r = await call("POST", `/api/admin/admissions/${D1}/publish`, { tok: T.R });
  check("admissions.review publishes", r.status === 200 && r.json.data.admission.state === "published");
  r = await call("POST", `/api/admin/admissions/${D1}/publish`, { tok: T.R });
  check("publishing twice → 409", r.status === 409);
  await call("POST", `/api/admin/admissions/${D2}/publish`, { tok: T.A });

  // more published rows for the filters: upcoming, closing soon (no fee, no MOI), closed, an estimate
  const mk = async (extra) => { const x = await call("POST", "/api/admin/admissions", { tok: T.A, body: base(extra) }); await call("POST", `/api/admin/admissions/${x.json.data.admission.id}/publish`, { tok: T.A }); return x.json.data.admission.id; };
  const UP = await mk({ programme: "Upcoming", opens: day(5), deadline: day(60), extraSteps: [] });
  const SOON = await mk({ programme: "Soon", opens: day(-20), deadline: day(3), fee: { none: true }, english: { tests: [{ test: "IELTS", min: 6.5 }], moiAccepted: "no" }, extraSteps: [], level: "bachelor" });
  const CLOSED = await mk({ programme: "Closed", opens: day(-60), deadline: day(-2) });
  const EST = await mk({ programme: "Estimate", opens: day(-10), deadline: day(10), isEstimate: true });

  r = await call("GET", "/api/admissions", { tok: T.S });
  const codes = Object.fromEntries(r.json.items.map((c) => [c.id, c.status.code]));
  check("statuses come from the dates", codes[D1] === "open" && codes[UP] === "upcoming" && codes[SOON] === "closing_soon" && r.json.items.find((c) => c.id === SOON).status.daysLeft === 3, JSON.stringify(codes));
  check("an estimate is always \"expected\" (its dates would say closing soon), marked unconfirmed", codes[EST] === "expected" && r.json.items.find((c) => c.id === EST).status.confirmed === false && /not confirmed/.test(r.json.items.find((c) => c.id === EST).estimateNote));
  check("closed calls are left out by default", !(CLOSED in codes));
  check("order: closing soon, open, upcoming, expected", r.json.items[0].id === SOON && r.json.items.findIndex((c) => c.id === UP) < r.json.items.findIndex((c) => c.id === EST));
  check("facets: countries with names", r.json.facets.countries.some((c) => c.code === "IT" && c.name === "Italy"));
  r = await call("GET", "/api/admissions?closed=1", { tok: T.S });
  check("closed=1 includes the closed call", r.json.items.some((c) => c.id === CLOSED && c.status.code === "closed"));
  r = await call("GET", "/api/admissions?open=1", { tok: T.S });
  check("open now: open + closing soon, never the estimate or the upcoming one", r.json.items.every((c) => ["open", "closing_soon"].includes(c.status.code)) && !r.json.items.some((c) => c.id === EST || c.id === UP) && r.json.items.some((c) => c.id === SOON));
  r = await call("GET", "/api/admissions?noFee=1", { tok: T.S });
  check("no fee", r.json.items.length === 1 && r.json.items[0].id === SOON);
  r = await call("GET", "/api/admissions?noIelts=1", { tok: T.S });
  check("no IELTS = MOI letter accepted", r.json.items.length > 0 && !r.json.items.some((c) => c.id === SOON) && r.json.items.every((c) => c.english.moiAccepted === "yes"));
  r = await call("GET", "/api/admissions?dsu=1", { tok: T.S });
  check("DSU = has a DSU step", r.json.items.length > 0 && r.json.items.every((c) => c.steps.includes("dsu")) && !r.json.items.some((c) => c.id === UP));
  r = await call("GET", "/api/admissions?level=bachelor", { tok: T.S });
  check("level filter", r.json.items.length === 1 && r.json.items[0].id === SOON);
  r = await call("GET", "/api/admissions?country=pk", { tok: T.S });
  check("country filter", r.status === 200 && r.json.items.length === 0);
  r = await call("GET", "/api/admissions?q=data%20science", { tok: T.S });
  check("search by programme", r.json.items.length === 1 && r.json.items[0].id === D2);
  r = await call("GET", `/api/admissions/${D1}`, { tok: T.S });
  check("detail: links, steps with labels, documents, CGPA for the phone's filter", r.status === 200 && r.json.admission.applyUrl.startsWith("https://apply.uni-esempio.it") && r.json.admission.extraSteps[0].label === "Universitaly pre-enrolment" && r.json.admission.documents.length === 2 && r.json.admission.cgpa[0].min === 2.8);
  check("detail: related scholarships at the same university (by alias)", r.json.related.length === 1 && r.json.related[0].match === "university" && r.json.related[0].scholarship.name === "Esempio Merit Award");
  check("detail: not saved yet", r.json.saved === false);

  console.log("-- review queue, stale list, verify");
  r = await call("PATCH", `/api/admin/admissions/${D1}`, { tok: T.M, body: { deadline: day(25), notes: "moved per official notice" } });
  check("an edit to a published row is queued (202), not applied", r.status === 202 && r.json.data.change.changes.deadline.to === day(25) && rows("Admission", (a) => same(a._id, D1))[0].deadline === day(30));
  r = await call("GET", `/api/admissions/${D1}`, { tok: T.S });
  check("the app still shows the published value", r.json.admission.deadline === day(30));
  r = await call("PATCH", `/api/admin/admissions/${D1}`, { tok: T.M, body: { sourceUrl: "https://www.blog-about-italy.com/" } });
  check("a queued edit is checked too (an unofficial link → 400)", r.status === 400);
  r = await call("PATCH", `/api/admin/admissions/${D1}`, { tok: T.M, body: { deadline: day(30) } });
  check("an edit that changes nothing → 400", r.status === 400 && r.json.error.code === "NO_CHANGES");
  r = await call("GET", "/api/admin/admissions/review", { tok: T.M });
  const ch = r.json.data.changes.find((c) => c.admission.id === D1);
  check("the review queue has the pending edit and the drafts", r.status === 200 && ch && r.json.data.drafts.length >= 2);
  r = await call("POST", `/api/admin/admissions/changes/${ch.id}/approve`, { tok: T.M });
  check("scholarships.manage can't approve", r.status === 403);
  r = await call("POST", `/api/admin/admissions/changes/${ch.id}/approve`, { tok: T.R });
  check("admissions.review approves: applied", r.status === 200 && rows("Admission", (a) => same(a._id, D1))[0].deadline === day(25));
  r = await call("POST", `/api/admin/admissions/changes/${ch.id}/approve`, { tok: T.R });
  check("deciding twice → 409", r.status === 409);
  r = await call("PATCH", `/api/admin/admissions/${D1}`, { tok: T.M, body: { fee: { none: true } } });
  const ch2 = r.json.data.change.id;
  r = await call("PATCH", `/api/admin/admissions/${D1}`, { tok: T.M, body: { fee: { amount: 50, currency: "EUR" } } });
  check("a newer proposal supersedes the older pending one", rows("AdmissionChange", (c) => same(c._id, ch2))[0].status === "superseded");
  r = await call("POST", `/api/admin/admissions/changes/${r.json.data.change.id}/reject`, { tok: T.R, body: { note: "fee unchanged on the official page" } });
  check("reject: nothing applied", r.status === 200 && rows("Admission", (a) => same(a._id, D1))[0].fee.amount === 30);
  r = await call("GET", "/api/admin/admissions/stale", { tok: T.M });
  check("stale list: published, not closed, never verified (closed one left out)", r.status === 200 && r.json.data.items.some((x) => x.id === D1) && !r.json.data.items.some((x) => x.id === CLOSED) && r.json.data.days === 30);
  r = await call("POST", `/api/admin/admissions/${D1}/verify`, { tok: T.M });
  check("verify sets last verified and who", r.status === 200 && r.json.data.admission.lastVerifiedAt && same(rows("Admission", (a) => same(a._id, D1))[0].verifiedBy, M));
  r = await call("GET", "/api/admin/admissions/stale", { tok: T.M });
  check("…and it leaves the stale list", !r.json.data.items.some((x) => x.id === D1));
  fake.STORE.get(coll("Admission")).find((a) => same(a._id, D1)).lastVerifiedAt = new Date(Date.now() - 31 * 86400e3);
  r = await call("GET", "/api/admin/admissions?stale=1", { tok: T.M });
  check("31 days later it's stale again", r.json.data.items.some((x) => x.id === D1));
  r = await call("DELETE", `/api/admin/admissions/${D1}`, { tok: T.M });
  check("a published row can't be deleted (archive it)", r.status === 409);
  check("writes are logged", rows("AdminActionLog", (l) => l.targetType === "Admission").length >= 8);

  console.log("-- import");
  r = await call("GET", "/api/admin/admissions/template", { tok: T.M });
  const header = r.text.split("\n")[0];
  check("template: the header and a made-up example", r.status === 200 && header.startsWith("University,Country,City,Intake,Call,Level,Programme,Opens,Deadline") && /University of Example/.test(r.text));
  const H = header;
  const line = (o) => H.split(",").map((k) => { const v = o[k] ?? ""; return /[",]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v; }).join(",");
  const good = { University: "University of Esempio", Country: "IT", Intake: "2028/29", Call: "first", Level: "Masters", Opens: day(1), Deadline: day(50), "Fee Amount": "30", "Fee Currency": "EUR", "English Tests": "IELTS 6.0; TOEFL_iBT 80", "MOI Accepted": "yes", "Min CGPA": "2.5", "CGPA Applies To": "PK", "Extra Steps": "universitaly|https://www.universitaly.it/; dsu", Documents: "Transcript; Passport", "Apply URL": "https://apply.uni-esempio.it/", "Source URL": "https://www.uni-esempio.it/a" };
  const csv = [H,
    line(good),
    line({ ...good, Programme: "Physics" }),
    line(good), // duplicate in the file
    line({ ...good, Intake: "2027/28" }), // already saved (D1)
    line({ ...good, University: "Unknown Universita" }),
    line({ ...good, Country: "FR", Intake: "2029/30" }),
    line({ ...good, Intake: "2030/31", "Source URL": "https://www.study-portal-tables.com/italy" }),
    line({ ...good, Intake: "2031/32", Deadline: "31/12/2031" }),
    line({ ...good, Intake: "2032/33", Call: "rolling", "No Fee": "yes", "Fee Amount": "", "Fee Currency": "" }),
  ].join("\n");
  const before = rows("Admission").length;
  r = await upload("/api/admin/admissions/bulk-import?dryRun=1", T.M, "a.csv", csv);
  check("dry run: the report, nothing saved", r.status === 200 && r.json.data.dryRun && r.json.data.created === 3 && rows("Admission").length === before, r.text.slice(0, 300));
  r = await upload("/api/admin/admissions/bulk-import", T.M, "a.csv", csv);
  const sk = r.json.data.skippedRows.map((x) => x.reason).join(" | ");
  check("import: 3 drafts, 6 skipped", r.json.data.created === 3 && r.json.data.skipped === 6 && rows("Admission").length === before + 3, sk);
  check("every imported row is a draft", rows("Admission", (a) => a.source === "import").every((a) => a.state === "draft"));
  check("skipped: duplicate in the file", /earlier row in this file/.test(sk));
  check("skipped: already saved", /Already saved \(published\)/.test(sk));
  check("skipped: not on the university list", /isn't on the university list/.test(sk));
  check("skipped: wrong country", /Country FR doesn't match/.test(sk));
  check("skipped: an unofficial source", /study-portal-tables\.com isn't one of/.test(sk));
  check("skipped: an unreadable date", /date like 2027-03-31/.test(sk));
  check("row numbers are the sheet's", r.json.data.skippedRows[0].row === 4);
  r = await upload("/api/admin/admissions/bulk-import", T.M, "a.csv", csv);
  check("importing again adds nothing", r.json.data.created === 0 && rows("Admission").length === before + 3);
  r = await upload("/api/admin/admissions/bulk-import", T.S, "a.csv", csv);
  check("a student can't import", r.status === 403);

  console.log("-- saves");
  r = await call("POST", `/api/engagement/saved/admission/${D1}`, { tok: T.O });
  check("save an admission: flag off → 404", r.status === 404);
  const draftId = rows("Admission", (a) => a.state === "draft")[0]._id;
  r = await call("POST", `/api/engagement/saved/admission/${draftId}`, { tok: T.S });
  check("save a draft → 404", r.status === 404);
  r = await call("POST", `/api/engagement/saved/admission/${D1}`, { tok: T.S });
  check("save a published admission (with its deadline)", r.status === 200 && r.json.saved === true && rows("SavedItem", (s) => s.kind === "admission" && same(s.refId, D1))[0].deadline.toISOString().slice(0, 10) === day(25));
  r = await call("POST", `/api/engagement/saved/scholarship/${P1}`, { tok: T.S });
  check("save a scholarship programme (the nearest deadline)", r.status === 200 && rows("SavedItem", (s) => s.kind === "scholarship")[0].deadline.toISOString().slice(0, 10) === day(20));
  r = await call("POST", `/api/engagement/saved/scholarship/${oid()}`, { tok: T.S });
  check("save an unknown programme → 404", r.status === 404);
  r = await call("GET", `/api/admissions/${D1}`, { tok: T.S });
  check("detail says saved", r.json.saved === true);
  await call("POST", `/api/engagement/saved/admission/${SOON}`, { tok: T.S });
  await call("POST", `/api/engagement/saved/admission/${EST}`, { tok: T.S });
  r = await call("GET", "/api/admissions/saved/mine", { tok: T.S });
  check("saved list: admissions and scholarships, nearest deadline first", r.status === 200 && r.json.items.length === 4 && r.json.items[0].id === SOON && r.json.items.some((i) => i.kind === "scholarship" && i.deadline === day(20)));
  r = await call("DELETE", `/api/engagement/saved/admission/${SOON}`, { tok: T.S });
  check("unsave", r.status === 200 && !rows("SavedItem", (s) => same(s.refId, SOON)).length);

  console.log("-- reminders");
  const sent = [];
  const gw = { send: async (u, m) => { sent.push({ u: String(u), ...m }); return { sent: true }; } };
  // D1 deadline day(25), scholarship programme day(20), estimate day(10): move the clock (10:00 Karachi = 05:00 UTC)
  const at = (d) => new Date(`${d}T05:00:00Z`);
  let out = await reminders.sendReminders({ now: at(day(5)), gateway: gw });
  check("20 days out: nothing", out.reminders === 0 && sent.length === 0);
  out = await reminders.sendReminders({ now: at(day(6)), gateway: gw });
  check("14 days before the programme deadline: one relevant push", sent.length === 1 && sent[0].budgetClass === "relevant" && sent[0].essential === false && sent[0].pref === "jobsScholarships" && sent[0].type === "admission_deadline" && /in 14 days/.test(sent[0].body));
  check("…and a bell row (no second push from the bell)", rows("Notification", (n) => same(n.recipient, S) && n.metadata?.kind === "deadline_reminder").length === 1 && rows("Notification")[rows("Notification").length - 1].metadata.skipPush === true);
  out = await reminders.sendReminders({ now: at(day(6)), gateway: gw });
  check("the same day again: nothing (once per deadline)", sent.length === 1);
  out = await reminders.sendReminders({ now: at(day(11)), gateway: gw });
  check("D1 14 days out (day 11): relevant; the estimate never reminds", sent.length === 2 && /Universita di Esempio/.test(sent[1].body) && !sent.some((s) => /Estimate/.test(s.body)));
  out = await reminders.sendReminders({ now: at(day(14)), gateway: gw });
  check("7 days before the programme: relevant", sent.length === 3 && sent[2].budgetClass === "relevant" && /in 6 days|in 7 days/.test(sent[2].body));
  const quiet = await reminders.sendReminders({ now: new Date(`${day(19)}T19:00:00Z`), gateway: gw });
  check("quiet hours (00:00 Karachi): the run stops", quiet.skipped === "quiet_hours" && sent.length === 3);
  out = await reminders.sendReminders({ now: at(day(19)), gateway: gw });
  const p1 = sent.slice(3).find((x) => x.budgetClass === "personal");
  const m1 = sent.slice(3).find((x) => x.budgetClass === "relevant");
  check("1 day before: personal + essential (no daily cap)", sent.length === 5 && p1 && p1.essential === true && /tomorrow/.test(p1.body) && /Esempio exchange/.test(p1.body));
  // D1 (day 25): its 7-day reminder fell on day 18, when nothing ran; the day-19 run sends it ("in 6 days"), once
  check("a missed reminder: sent on the next run (the most urgent one), in its own class", m1 && /in 6 days/.test(m1.body) && m1.essential === false);
  out = await reminders.sendReminders({ now: at(day(20)), gateway: gw });
  check("…not again the next day", sent.length === 5);
  // a moved deadline re-arms
  fake.STORE.get(coll("Admission")).find((a) => same(a._id, D1)).deadline = day(35);
  out = await reminders.sendReminders({ now: at(day(21)), gateway: gw });
  check("a moved deadline (now 14 days out) reminds again", sent.length === 6 && /in 14 days/.test(sent[5].body));
  fake.STORE.get(coll("Admission")).find((a) => same(a._id, D1)).deadline = day(25);
  // two due on one run → one push
  sent.length = 0;
  await call("POST", `/api/engagement/saved/admission/${UP}`, { tok: T.S }); // deadline day(60)
  await call("POST", `/api/engagement/saved/admission/${D2}`, { tok: T.S }); // deadline day(30)
  fake.STORE.get(coll("Admission")).find((a) => same(a._id, UP)).deadline = day(30);
  out = await reminders.sendReminders({ now: at(day(16)), gateway: gw });
  check("two deadlines due on one run: one push, one bell row", sent.length === 1 && /2 saved deadlines/.test(sent[0].title) && sent[0].data.route === "SavedDeadlines");
  // the flag off for the student: nothing
  sent.length = 0;
  process.env.FLAG_ADMISSIONS_V1 = "off";
  out = await reminders.sendReminders({ now: at(day(23)), gateway: gw });
  check("flag off: no reminders", sent.length === 0 && out.reminders === 0);
  process.env.FLAG_ADMISSIONS_V1 = `ids:${S}`;
  check("due(): 6 days left and nothing sent → the 7-day reminder, marking 14 too", JSON.stringify(reminders.due({ deadline: "2030-01-10", daysLeft: 6 }, [])) === JSON.stringify({ days: 7, keys: ["2030-01-10:7", "2030-01-10:14"] }));

  console.log("-- estimates");
  const closedRow = rows("Admission", (a) => same(a._id, CLOSED))[0];
  let est = await life.rollForward(new Date());
  const rolled = rows("Admission", (a) => a.source === "estimate");
  check("a closed call → a draft estimate for the next intake, dates one year on", est.created === 1 && rolled.length === 1 && rolled[0].intake === "2028/29" && rolled[0].isEstimate && rolled[0].state === "draft" && rolled[0].deadline === status.addYear(closedRow.deadline) && !rolled[0].lastVerifiedAt && same(rolled[0].estimatedFrom, CLOSED));
  est = await life.rollForward(new Date());
  check("rolling forward again adds nothing", est.created === 0 && rows("Admission", (a) => a.source === "estimate").length === 1);
  r = await call("POST", `/api/admin/admissions/${rolled[0]._id}/publish`, { tok: T.R });
  r = await call("GET", "/api/admissions", { tok: T.S });
  check("a published estimate shows as expected", r.json.items.find((c) => c.id === String(rolled[0]._id))?.status.code === "expected");
  await call("POST", `/api/engagement/saved/admission/${rolled[0]._id}`, { tok: T.S });
  check("saving an estimate stores no deadline", rows("SavedItem", (s) => same(s.refId, rolled[0]._id))[0].deadline === null);
  // the confirmed call arrives
  r = await call("POST", "/api/admin/admissions", { tok: T.M, body: base({ programme: "Closed", intake: "2028/29", opens: day(300), deadline: day(360) }) });
  check("the confirmed call can exist next to its estimate", r.status === 201, r.text);
  const conf = await Admission.findById(r.json.data.admission.id);
  const notices = [];
  const pub = await life.publish(conf, R, { gateway: { send: async (u, m) => { notices.push({ u: String(u), ...m }); return { sent: true }; } } });
  check("publishing it archives the estimate", rows("Admission", (a) => same(a._id, rolled[0]._id))[0].state === "archived");
  check("…moves the student's save to the confirmed call (with its deadline)", pub.movedSaves === 1 && rows("SavedItem", (s) => same(s.refId, conf._id) && same(s.user, S))[0].deadline.toISOString().slice(0, 10) === day(360));
  check("…and sends one \"dates confirmed\" notice", notices.length === 1 && notices[0].title === "dates confirmed" && notices[0].budgetClass === "relevant" && rows("Notification", (n) => n.metadata?.kind === "admission_confirmed").length === 1);
  r = await call("POST", `/api/admin/admissions/${EST}/archive`, { tok: T.M });
  check("scholarships.manage can't archive", r.status === 403);
  r = await call("POST", `/api/admin/admissions/${EST}/archive`, { tok: T.R });
  check("admissions.review archives: gone from the app", r.status === 200 && !(await call("GET", "/api/admissions", { tok: T.S })).json.items.some((c) => c.id === EST));

  console.log("-- POST /api/admin/exchange/add notifies nobody");
  const n0 = rows("Notification").length;
  r = await call("POST", "/api/admin/exchange/add", { tok: T.A, body: { title: "New programme", university: "Universita di Esempio", location: "Italy", appStart: day(1), deadline: day(40), duration: "1 year" } });
  check("created, and no notification row (not even for the admin)", r.status === 201 && rows("Notification").length === n0);

  finish(server);
})();
