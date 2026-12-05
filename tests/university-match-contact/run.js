// fix/university-match-contact
// 1. university matching: exact name / alias, written any way ("&" / "and", punctuation, case, spaces); a partial or
//    shared name still never matches; the seed's aliases (MUET, Mehran UET …) never point at two universities; signup
//    with a directory id saves that id
// 2. scripts/university-match-report.js: per university by id / exact name / alias / alias after seeding, the top
//    unmatched saved values, MUET's exact counts; --apply saves the id for exact-name / alias matches only, keeps the
//    saved name, is idempotent and touches nothing else
// 3. contact fields on Event Creator events: the published form has no e-mail / WhatsApp (an admin event keeps them);
//    details drops them from an event published before this fix; registering takes the account's phone and e-mail
//    (anything typed is ignored); the organizer's list never shows them, the CSV only for students who ticked "share
//    my contact details" (and never "not provided"); an admin event still needs WhatsApp
//   node tests/university-match-contact/run.js [serverDir]
const fs = require("fs");
const path = require("path");
const h = require("../hiring-fixes/harness")(process.argv[2], { extraRoutes: [["/api/events", "./routes/event.routes"], ["/api/organizer", "./routes/organizer.routes"], ["/api/auth", "./routes/auth.routes"]] });
const { check, oid, user, token, fake, call, start, finish, reqS, SERVER } = h;

const { Event, Registration } = reqS("./models/Event");
const coll = (M) => M.collection.collectionName;
const rows = (M, f = () => true) => (fake.STORE.get(coll(M)) || []).filter(f);
const User = reqS("./models/User");
const University = reqS("./models/University");
const OrganizerWorkspace = reqS("./models/OrganizerWorkspace");
const OrganizerMembership = reqS("./models/OrganizerMembership");
const EventDraft = reqS("./models/EventDraft");
const audience = reqS("./services/events/audience");
const content = reqS("./services/events/organizerContent");
const { validateRegistrationForm } = reqS("./services/events/eventValidation");
const report = reqS("./scripts/university-match-report");
const same = (a, b) => String(a) === String(b);
const day = 24 * 3600e3;
const future = (d, hr = 18) => new Date(Math.floor(Date.now() / day) * day + d * day + (hr - 5) * 3600e3).toISOString();
const CHECKLIST = Object.fromEntries(content.REVIEW_CHECKLIST.map((c) => [c.key, true]));

const MUET = oid(), SINDH = oid(), IBA = oid(), SIBA = oid(), TYPED_MUET = oid(), MERGED = oid();
const now = new Date();
fake.seed(coll(University), [
  { _id: MUET, name: "Mehran University of Engineering & Technology", shortName: "MUET", aliases: ["Mehran University"], city: "Jamshoro", status: "approved", createdAt: now, updatedAt: now },
  { _id: SINDH, name: "University of Sindh", shortName: "UoS", aliases: ["Sindh University"], city: "Jamshoro", status: "approved", createdAt: now, updatedAt: now },
  { _id: IBA, name: "Institute of Business Administration", shortName: "IBA", aliases: ["IBA Karachi"], city: "Karachi", status: "approved", createdAt: now, updatedAt: now },
  { _id: SIBA, name: "Sukkur IBA University", shortName: "SIBAU", aliases: ["Sukkur IBA"], city: "Sukkur", status: "approved", createdAt: now, updatedAt: now },
  { _id: TYPED_MUET, name: "MUET", createdAt: now, updatedAt: now }, // an old signup's typed row, nobody matched it
  { _id: MERGED, name: "mehran uni", status: "hidden", mergedInto: MUET, createdAt: now, updatedAt: now },
]);
const ADMIN = oid(), ORG = oid();
const S = { id1: oid(), id2: oid(), merged: oid(), exactAmp: oid(), exactAnd: oid(), alias: oid(), short: oid(), typedRow: oid(), uetLike: oid(), iba: oid(), none: oid(), sindh: oid() };
fake.seed(coll(User), [
  user(ADMIN, "admin", "Ayesha Admin"),
  user(ORG, "organizer", "Mehran Owner"),
  user(S.id1, "student", "Id One", { university: MUET, universityName: "Mehran University of Engineering & Technology", phone: "0300 1112222", email: "id1@student.pk" }),
  user(S.id2, "student", "Id Two", { university: MUET, universityName: "Mehran University of Engineering & Technology", phone: "", email: "id2@student.pk" }),
  user(S.merged, "student", "Merged", { university: MERGED, universityName: "mehran uni" }),
  user(S.exactAmp, "student", "Exact Amp", { universityName: "  MEHRAN University of Engineering &  Technology " }),
  user(S.exactAnd, "student", "Exact And", { universityName: "Mehran University of Engineering and Technology" }),
  user(S.alias, "student", "Alias", { universityName: "Mehran University" }),
  user(S.short, "student", "Short", { universityName: "Mehran UET" }), // an alias only once the seed's aliases are in
  user(S.typedRow, "student", "Typed Row", { university: TYPED_MUET, universityName: "MUET" }), // also seed-only alias
  user(S.uetLike, "student", "Partial", { universityName: "Mehran" }), // partial: never
  user(S.iba, "student", "Ambiguous", { universityName: "IBA" }), // IBA is two universities: never
  user(S.none, "student", "No Uni", {}),
  user(S.sindh, "student", "Sindh", { universityName: "university of sindh" }),
]);
const T = { admin: token(ADMIN, "admin"), org: token(ORG, "organizer"), id1: token(S.id1, "student"), id2: token(S.id2, "student"), sindh: token(S.sindh, "student") };
const WS = oid();
fake.seed(coll(OrganizerWorkspace), [{ _id: WS, name: "Mehran Jamshoro", type: "university_society", universityId: MUET, universityName: "Mehran University of Engineering & Technology", city: "Jamshoro", contact: { email: "mun@example.com", phone: "03001112222" }, status: "active", createdBy: ORG, createdAt: now, updatedAt: now }]);
fake.seed(coll(OrganizerMembership), [{ _id: oid(), userId: ORG, workspaceId: WS, role: "owner", createdAt: now, updatedAt: now }]);

(async () => {
  const server = start();
  process.env.FLAG_EVENT_CREATOR_V1 = "on";
  process.env.FLAG_EVENT_TEAM_V1 = "on";
  const W = (rest = "") => `/api/organizer/workspaces/${WS}${rest}`;

  console.log("── 1. matching");
  const res = async (u) => (await audience.resolveStudentUniversity(String(u)))?.id || null;
  check("a stored id: MUET", (await res(S.id1)) === String(MUET));
  check("a row an admin merged into MUET: MUET", (await res(S.merged)) === String(MUET));
  check("the exact name, other case / spaces: MUET", (await res(S.exactAmp)) === String(MUET));
  check("the exact name with \"and\" for \"&\": MUET", (await res(S.exactAnd)) === String(MUET));
  check("an alias already in the directory (\"Mehran University\"): MUET", (await res(S.alias)) === String(MUET));
  check("a partial name (\"Mehran\"): not matched", (await res(S.uetLike)) === null);
  check("a short name that isn't an alias in the database yet (\"MUET\", \"Mehran UET\"): not matched", (await res(S.typedRow)) === null && (await res(S.short)) === null);
  check("\"IBA\" (Karachi and Sukkur): never matched", (await res(S.iba)) === null);
  check("punctuation doesn't matter (Quaid-i-Azam = Quaid i Azam)", audience.norm("Quaid-i-Azam University") === audience.norm("quaid i azam  university"));

  console.log("── 1b. the seed's aliases");
  const seed = JSON.parse(fs.readFileSync(path.join(SERVER, "seeds", "universities-pk.json"), "utf8")).universities;
  const owners = new Map();
  for (const u of seed) for (const n of [u.name, u.shortName, ...(u.aliases || [])]) {
    const k = audience.norm(n);
    if (!k) continue;
    if (!owners.has(k)) owners.set(k, new Set());
    owners.get(k).add(u.name);
  }
  const shared = [...owners.entries()].filter(([, s]) => s.size > 1);
  check("no name, short name or alias in the seed belongs to two universities", shared.length === 0, shared.slice(0, 5).map(([k, s]) => `${k}: ${[...s].join(" / ")}`).join(" | "));
  const seedMuet = seed.find((u) => u.name === "Mehran University of Engineering & Technology");
  check("MUET's aliases: MUET, Mehran University, Mehran UET, Mehran University Jamshoro", ["MUET", "Mehran University", "Mehran UET", "Mehran University Jamshoro"].every((a) => seedMuet?.aliases?.includes(a)), JSON.stringify(seedMuet?.aliases));
  for (const [name, a] of [["Lahore University of Management Sciences", "LUMS"], ["National University of Sciences & Technology", "NUST"], ["National University of Computer & Emerging Sciences", "FAST"], ["NED University of Engineering & Technology", "NED"], ["Aga Khan University", "AKU"], ["Shaheed Zulfikar Ali Bhutto Institute of Science & Technology", "SZABIST"], ["Liaquat University of Medical & Health Sciences", "LUMHS"]]) {
    check(`${a} → ${name}`, seed.find((u) => u.name === name)?.aliases?.includes(a));
  }
  check("no two-letter or shared short name added as an alias (IBA, UET, KU, PU)", !seed.some((u) => (u.aliases || []).some((a) => ["iba", "uet", "ku", "pu", "iu", "gcu"].includes(audience.norm(a)))));

  console.log("── 2. the report script");
  let out = await report.analyse({ User, University }, { seed: new Map([["Mehran University of Engineering & Technology", ["MUET", "Mehran UET"]]]) });
  const t = out.report.total;
  check("totals: 3 by id (two stored + merged), 2 by exact name, 1 by alias, 2 after seeding, 2 unmatched, 1 none", t.students === 12 && t.byId === 3 && t.byName === 3 && t.byAlias === 1 && t.byAliasAfterSeeding === 2 && t.unmatched === 2 && t.noUniversity === 1, JSON.stringify(t));
  const m = out.report.muet;
  check("MUET exactly: by id 3, by exact name 2, by alias 1, alias after seeding 2", m.byId === 3 && m.byName === 2 && m.byAlias === 1 && m.byAliasAfterSeeding === 2, JSON.stringify(m));
  check("…unmatched values mentioning Mehran / MUET listed: \"Mehran\" (1)", m.unmatchedMentioningMehran === 1 && m.unmatchedValues[0]?.saved === "Mehran", JSON.stringify(m.unmatchedValues));
  check("top unmatched saved values: \"IBA\" and \"Mehran\"", out.report.topUnmatched.map((x) => x.saved).sort().join("|") === "IBA|Mehran", JSON.stringify(out.report.topUnmatched));
  check("per university: Sindh by exact name 1", out.report.universities.find((u) => u.name === "University of Sindh")?.byName === 1);
  const users0 = JSON.stringify(rows(User).map((u) => [String(u._id), String(u.university || ""), u.universityName || ""]));
  check("the dry run wrote nothing", users0 === JSON.stringify(rows(User).map((u) => [String(u._id), String(u.university || ""), u.universityName || ""])));
  const recounted = [];
  const applied = await report.apply({ User }, out.toApply, { recount: async (ids) => recounted.push(...ids.map(String)) });
  const u = (id) => rows(User, (x) => same(x._id, id))[0];
  check("--apply: the 4 exact-name / alias students now store their university's id", applied.updated === 4 && [S.exactAmp, S.exactAnd, S.alias].every((x) => same(u(x).university, MUET)) && same(u(S.sindh).university, SINDH), JSON.stringify(applied));
  check("…their saved names kept", u(S.exactAnd).universityName === "Mehran University of Engineering and Technology" && u(S.alias).universityName === "Mehran University");
  check("…seed-only, partial, ambiguous and stored-id students untouched", same(u(S.typedRow).university, TYPED_MUET) && !u(S.short).university && !u(S.uetLike).university && !u(S.iba).university && same(u(S.merged).university, MERGED));
  check("…the touched universities recounted", recounted.sort().join() === [String(MUET), String(SINDH)].sort().join(), recounted.join());
  out = await report.analyse({ User, University }, { seed: new Map() });
  check("a second run: those students match by id, nothing left to apply", out.report.total.byId === 7 && out.toApply.size === 0, JSON.stringify(out.report.total));

  console.log("── 3. contact fields on Event Creator events");
  const keys = (f) => (f || []).map((x) => x.key);
  check("an admin event's form keeps name, e-mail, WhatsApp, university, student ID", JSON.stringify(keys(validateRegistrationForm([]).value)) === JSON.stringify(["studentName", "email", "whatsapp", "university", "studentId"]));
  check("an organizer's form: name, university, student ID (no e-mail / WhatsApp), even if a saved form had them", JSON.stringify(keys(validateRegistrationForm([{ key: "email", type: "email" }, { key: "whatsapp", type: "phone" }, { key: "why", label: "Why?", type: "text" }], { contact: false }).value)) === JSON.stringify(["studentName", "university", "studentId", "why"]));
  const COVER = `https://res.cloudinary.com/decaxpera/image/upload/v1/${content.coverFolder(String(WS))}/c.png`;
  let r = await call("POST", W("/events"), { tok: T.org, body: { category: "Workshops", title: "MUN Practice Day", description: "A full day of Model United Nations practice for every student.", venue: "MUET Auditorium", city: "Jamshoro", startAt: future(12, 10), endAt: future(12, 17), registrationCloses: future(11), capacity: 80, image: COVER, details: { level: "Beginner", durationHours: 7 }, questions: [{ key: "committee", label: "Preferred committee", type: "text", required: false }] } });
  const D = r.json?.draft?.id;
  await call("POST", W(`/events/${D}/submit`), { tok: T.org });
  r = await call("POST", `/api/organizer/admin/reviews/${D}/decide`, { tok: T.admin, body: { action: "approve", checklist: CHECKLIST } });
  const EV = r.json?.eventId;
  check("published", r.status === 200 && !!EV, r.text.slice(0, 160));
  const stored = rows(Event, (e) => same(e._id, EV))[0];
  check("the published form has no e-mail / WhatsApp", JSON.stringify(keys(stored?.registrationForm)) === JSON.stringify(["studentName", "university", "studentId", "committee"]), JSON.stringify(keys(stored?.registrationForm)));
  // an event published before this fix: its saved form still asks for both
  const OLD = oid();
  fake.seed(coll(Event), [{ ...stored, _id: OLD, title: "Older organizer event", sourceId: `manual-${OLD}`, registrationForm: validateRegistrationForm([]).value, ownerMeta: { kind: "organizer", workspaceId: WS, draftId: oid() }, registeredCount: 0 }]);
  fake.seed(coll(EventDraft), [{ _id: oid(), workspaceId: WS, createdBy: ORG, status: "approved", version: 1, publishedVersion: 1, publishedEventId: OLD, content: { title: "Older organizer event", questions: [] }, publishedContent: { title: "Older organizer event", questions: [] }, revisions: [], createdAt: now, updatedAt: now }]);
  r = await call("GET", `/api/events/${OLD}`, { tok: T.id1 });
  check("details of an older organizer event: the form without e-mail / WhatsApp, marked organizerEvent", r.status === 200 && r.json.organizerEvent === true && JSON.stringify(keys(r.json.registrationForm)) === JSON.stringify(["studentName", "university", "studentId"]), JSON.stringify(keys(r.json?.registrationForm)));
  r = await call("POST", "/api/events/register", { tok: T.id1, body: { eventId: EV, formVersion: 2, studentName: "Id One", university: "Mehran University of Engineering & Technology", answers: { committee: "UNSC" }, shareContact: true } });
  const reg1 = rows(Registration, (x) => same(x.eventId, EV) && same(x.userId, S.id1))[0];
  check("register without WhatsApp / e-mail: 201, the account's phone and e-mail stored (shared: ticked)", (r.status === 201 || r.status === 200) && reg1?.whatsapp === "03001112222" && reg1.email === "id1@student.pk" && reg1.shareContact === true, `${r.status} ${r.text.slice(0, 200)}`);
  r = await call("POST", "/api/events/register", { tok: T.id2, body: { eventId: EV, formVersion: 2, studentName: "Id Two", university: "Mehran University of Engineering & Technology", whatsapp: "03219999999", email: "typed@else.pk" } });
  const reg2 = rows(Registration, (x) => same(x.eventId, EV) && same(x.userId, S.id2))[0];
  check("typed WhatsApp / e-mail are ignored: the account's (no phone on it: \"Not provided\"); not shared", (r.status === 201 || r.status === 200) && reg2?.whatsapp === "Not provided" && reg2.email === "id2@student.pk" && !reg2.shareContact, `${r.status} ${JSON.stringify(reg2 || r.json).slice(0, 200)}`);
  r = await call("POST", "/api/events/register", { tok: T.sindh, body: { eventId: String(OLD), formVersion: 2, studentName: "Sindh", university: "University of Sindh" } });
  check("an older organizer event (its saved form still lists them): registers without them too", r.status === 201 || r.status === 200, `${r.status} ${r.text.slice(0, 160)}`);
  r = await call("GET", W(`/events/${D}/registrations`), { tok: T.org });
  const list = JSON.stringify(r.json || {});
  check("the organizer's registrations list: names and universities, no phone or e-mail at all", r.status === 200 && /Id One/.test(list) && !/0300|03001112222|student\.pk|typed@else/.test(list), list.slice(0, 300));
  r = await call("GET", W(`/events/${D}/registrations.csv`), { tok: T.org });
  const lines = (r.text || "").trim().split(/\r?\n/);
  const row1 = lines.find((l) => l.startsWith("Id One")) || "", row2 = lines.find((l) => l.startsWith("Id Two")) || "";
  check("the CSV: the sharer's account phone and e-mail", r.status === 200 && row1.includes("03001112222") && row1.includes("id1@student.pk"), lines.join(" / ").slice(0, 300));
  check("…nothing for the student who didn't share (not even \"Not provided\" or what they typed)", !!row2 && !/student\.pk|0321|typed|not provided/i.test(row2), row2);

  console.log("── 3b. tdc's own (admin) events: unchanged");
  r = await call("POST", "/api/events/create", { tok: T.admin, body: { title: "tdc Career Fair", organizer: "tdc", city: "Karachi", type: "Workshops" } });
  const AEV = String(r.json?._id);
  r = await call("GET", `/api/events/${AEV}`, { tok: T.id1 });
  check("an admin event's details: no organizerEvent", r.status === 200 && !r.json.organizerEvent, r.text.slice(0, 120));
  r = await call("POST", "/api/events/register", { tok: T.id1, body: { eventId: AEV, studentName: "Id One", email: "id1@student.pk" } });
  check("an admin event still needs WhatsApp (400)", r.status === 400, r.status);
  r = await call("POST", "/api/events/register", { tok: T.id1, body: { eventId: AEV, studentName: "Id One", whatsapp: "03007770000", email: "typed@student.pk" } });
  const reg3 = rows(Registration, (x) => same(x.eventId, AEV))[0];
  check("…with it: stored as typed (admins see it as before)", (r.status === 201 || r.status === 200) && reg3?.whatsapp === "03007770000" && reg3.email === "typed@student.pk", `${r.status} ${r.text.slice(0, 160)}`);

  console.log("── 1c. signup saves the directory id");
  r = await call("POST", "/api/auth/signup", { body: { role: "student", fullName: "New Mehran", email: "new.mehran@student.pk", password: "Secret12", phone: "03001230000", universityId: String(MUET), universityName: "Mehran University of Engineering & Technology", city: "Jamshoro" } });
  const nu = rows(User, (x) => x.email === "new.mehran@student.pk")[0];
  check("signup with a university picked from the list: its id and its name saved", (r.status === 200 || r.status === 201) && same(nu?.university, MUET) && nu.universityName === "Mehran University of Engineering & Technology", `${r.status} ${r.text.slice(0, 160)}`);

  console.log("── 4. University of Sindh: Jamshoro (seed cityOverrides)");
  check("the seed: University of Sindh in Jamshoro, listed as a correction of HEC's Mirpur Khas", seed.find((x) => x.name === "University of Sindh")?.city === "Jamshoro" && JSON.parse(fs.readFileSync(path.join(SERVER, "seeds", "universities-pk.json"), "utf8")).cityOverrides.some((o) => o.name === "University of Sindh" && o.hecCity === "Mirpur Khas" && o.city === "Jamshoro"));
  const uniRow = (name) => rows(University, (x) => x.name === name)[0];
  uniRow("University of Sindh").city = "Mirpur Khas"; // as the database has it (HEC's city, from the first seed run)
  const GIKI = oid();
  fake.seed(coll(University), [{ _id: GIKI, name: "Ghulam Ishaq Khan Institute of Engineering Sciences & Technology", shortName: "GIKI", aliases: [], city: "Swabi", status: "approved", source: "seed", createdAt: now, updatedAt: now }]); // an admin set Swabi
  const seedRun = reqS("./scripts/seed-universities");
  let sr = await seedRun.run({ apply: true, log: () => {} });
  check("seed-universities --apply: the database's University of Sindh moves to Jamshoro", uniRow("University of Sindh").city === "Jamshoro" && sr.update.some((x) => /University of Sindh .*city/.test(x)), sr.update.filter((x) => /Sindh/.test(x)).join(" | "));
  check("…a city an admin set by hand is kept (GIKI: Swabi, not the seed's Topi)", uniRow("Ghulam Ishaq Khan Institute of Engineering Sciences & Technology").city === "Swabi");
  check("…MUET gets its new aliases from the seed", ["MUET", "Mehran UET", "Mehran University Jamshoro"].every((x) => uniRow("Mehran University of Engineering & Technology").aliases.includes(x)), JSON.stringify(uniRow("Mehran University of Engineering & Technology").aliases));
  sr = await seedRun.run({ apply: true, log: () => {} });
  check("a second run: nothing to add or update (idempotent)", sr.add.length === 0 && sr.update.length === 0, JSON.stringify({ add: sr.add.length, update: sr.update.slice(0, 3) }));

  finish(server);
})().catch((e) => { console.error("FATAL", e); process.exit(2); });
