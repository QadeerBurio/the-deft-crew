// Event audience + My Campus, Phase 2 (services/events/audience.js, routes/event.routes.js, routes/organizer.routes.js)
//   1. the student's university: the stored id of an approved directory row (a merged row followed), or an exact
//      name / alias of exactly one approved university; never a partial name
//   2. feed: the default = public + older events; ?scope=campus = only the student's own university's events;
//      guests 401, unmatched students an empty list with "no_university"
//   3. a University A event: A students see it (feed, details, search, payment info, register); B students, guests and
//      unmatched students can't (404), not by link either; its creator / organizer and registered students keep access
//   4. drafts never show, whatever the audience
//   5. the audience is locked once registrations exist (admin edit, organizer edit, publish)
//   6. Admin Events: create with an audience, a university that isn't approved is refused; older admin and imported
//      events unchanged (public); a changed profile university changes what the same account sees
//   7. the mapping dry-run script: counts only, nothing written
//   node tests/event-audience/run.js [serverDir]
const h = require("../hiring-fixes/harness")(process.argv[2], { extraRoutes: [["/api/events", "./routes/event.routes"], ["/api/organizer", "./routes/organizer.routes"]] });
const { check, oid, user, token, fake, call, start, finish, reqS } = h;

const { Event, Registration } = reqS("./models/Event");
const coll = (M) => M.collection.collectionName;
const rows = (M, f = () => true) => (fake.STORE.get(coll(M)) || []).filter(f);
const User = reqS("./models/User");
const University = reqS("./models/University");
const OrganizerWorkspace = reqS("./models/OrganizerWorkspace");
const OrganizerMembership = reqS("./models/OrganizerMembership");
const EventDraft = reqS("./models/EventDraft");
const audience = reqS("./services/events/audience");
const dryRun = reqS("./scripts/event-audience-university-dry-run");
const same = (a, b) => String(a) === String(b);
const day = 24 * 3600e3;
const future = (d, hr = 18) => new Date(Math.floor(Date.now() / day) * day + d * day + (hr - 5) * 3600e3).toISOString();
const CHECKLIST = { noAlcoholSheeshaGambling: true, noHateOrAdult: true, venueAndDateAccurate: true, noExternalPayment: true };

const UNI_A = oid(), UNI_B = oid(), UNI_OLD = oid(), UNI_TYPED = oid(), UNI_PENDING = oid();
const now = new Date();
fake.seed(coll(University), [
  { _id: UNI_A, name: "Institute of Business Administration", shortName: "IBA", aliases: ["IBA Karachi"], city: "Karachi", status: "approved", createdAt: now, updatedAt: now },
  { _id: UNI_B, name: "Lahore University of Management Sciences", shortName: "LUMS", aliases: [], city: "Lahore", status: "approved", createdAt: now, updatedAt: now },
  { _id: UNI_OLD, name: "IBA Main Campus (old entry)", status: "hidden", mergedInto: UNI_A, createdAt: now, updatedAt: now }, // merged by an admin
  { _id: UNI_TYPED, name: "Institute of Business Administration", status: undefined, createdAt: now, updatedAt: now }, // a student's typed row (unmatched)
  { _id: UNI_PENDING, name: "New Campus University", status: "pending", createdAt: now, updatedAt: now },
]);
const ADMIN = oid(), A1 = oid(), A2 = oid(), A3 = oid(), A4 = oid(), B1 = oid(), U1 = oid(), U2 = oid(), ORG = oid();
fake.seed(coll(User), [
  user(ADMIN, "admin", "Ayesha Admin"),
  user(A1, "student", "Ali A", { university: UNI_A, universityName: "Institute of Business Administration" }), // stored id
  user(A2, "student", "Amna A", { universityName: "  institute of business  administration " }), // exact name (case, spaces)
  user(A3, "student", "Asad A", { university: UNI_OLD, universityName: "IBA Main Campus (old entry)" }), // merged row → A
  user(A4, "student", "Aleena A", { university: UNI_TYPED, universityName: "IBA Karachi" }), // unapproved row, exact alias
  user(B1, "student", "Bilal B", { university: UNI_B, universityName: "Lahore University of Management Sciences" }),
  user(U1, "student", "Umar U", { universityName: "IBA" }), // a partial name: never matched
  user(U2, "student", "Uzma U", { university: UNI_PENDING, universityName: "New Campus University" }), // pending row
  user(ORG, "organizer", "Org Owner"),
]);
const T = { admin: token(ADMIN, "admin"), a1: token(A1, "student"), a2: token(A2, "student"), a3: token(A3, "student"), a4: token(A4, "student"), b1: token(B1, "student"), u1: token(U1, "student"), u2: token(U2, "student"), org: token(ORG, "organizer") };
const WS = oid();
fake.seed(coll(OrganizerWorkspace), [{ _id: WS, name: "IBA Debating Society", type: "university_society", universityId: UNI_A, universityName: "Institute of Business Administration", city: "Karachi", contact: { email: "debate@example.com", phone: "03001112222" }, status: "active", createdBy: ORG, createdAt: now, updatedAt: now }]);
fake.seed(coll(OrganizerMembership), [{ _id: oid(), userId: ORG, workspaceId: WS, role: "owner", createdAt: now, updatedAt: now }]);

// older events, as they are in the database today (no audience field)
const OLD_ADMIN = oid(), OLD_IMPORTED = oid();
const base = (id, title, extra = {}) => ({ _id: id, title, organizer: "tdc", city: "Karachi", type: "Workshops", description: "An event for students.", location: "Karachi", date: "Sat", status: "approved", isExpired: false, registeredCount: 0, capacity: 50, source: "manual", isImported: false, fee: { amount: 0 }, createdAt: now, ...extra });
fake.seed(coll(Event), [
  base(OLD_ADMIN, "Old admin event", { creator: ADMIN }),
  base(OLD_IMPORTED, "Old imported event", { source: "eventbrite", sourceId: "eb-1", isImported: true, registrationUrl: "https://example.com/e" }),
]);
const regBody = (eventId, name) => ({ eventId, studentName: name, whatsapp: "03001234567", email: `${name.replace(/ /g, "").toLowerCase()}@student.pk`, studentId: "S-1", university: "x" });

(async () => {
  const server = start();
  process.env.FLAG_EVENT_CREATOR_V1 = "on";
  const ids = (r) => (r.json?.events || r.json || []).map((e) => String(e._id));
  const W = (rest = "") => `/api/organizer/workspaces/${WS}${rest}`;

  console.log("── 1. the student's university (exact or stored id only)");
  const res = async (u) => (await audience.resolveStudentUniversity(String(u)))?.id || null;
  check("a stored id of an approved university: matched", (await res(A1)) === String(UNI_A));
  check("an exact name, ignoring case and spaces: matched", (await res(A2)) === String(UNI_A));
  check("a row an admin merged into A: followed to A", (await res(A3)) === String(UNI_A));
  check("an unapproved typed row whose name is exactly an alias: matched", (await res(A4)) === String(UNI_A));
  check("\"IBA\" (a partial name / short name): NOT matched", (await res(U1)) === null);
  check("a pending university: NOT matched", (await res(U2)) === null);
  check("not a student (an organizer): no campus", (await res(ORG)) === null);
  const twin = [{ _id: oid(), name: "Same Name", aliases: [] }, { _id: oid(), name: "Other", aliases: ["same name"] }];
  check("a name two universities share: NOT matched (ambiguous)", audience.matchUniversity({ universityName: "Same Name" }, () => null, twin).id === null);

  console.log("── 2. Admin Events: create with an audience");
  let r = await call("POST", "/api/events/create", { tok: T.admin, body: { title: "IBA Career Fair", organizer: "tdc", city: "Karachi", type: "Workshops", audience: "university", audienceUniversityId: String(UNI_PENDING) } });
  check("a university that isn't approved: 400", r.status === 400 && r.json?.field === "universityId", r.text.slice(0, 120));
  r = await call("POST", "/api/events/create", { tok: T.admin, body: { title: "IBA Career Fair", organizer: "tdc", city: "Karachi", type: "Workshops", audience: "university" } });
  check("university without one: 400", r.status === 400, r.status);
  r = await call("POST", "/api/events/create", { tok: T.admin, body: { title: "IBA Career Fair", organizer: "tdc", city: "Karachi", type: "Workshops", audience: "university", audienceUniversityId: String(UNI_A) } });
  check("a University A event: 201, audience university, A's id and name", r.status === 201 && r.json.audience === "university" && same(r.json.audienceUniversity, UNI_A) && r.json.audienceUniversityName === "Institute of Business Administration", r.text.slice(0, 200));
  const EA = String(r.json?._id);
  r = await call("POST", "/api/events/create", { tok: T.admin, body: { title: "Open Mic Night", organizer: "tdc", city: "Karachi", type: "Workshops" } });
  check("without an audience (today's admin form): public, as before", r.status === 201 && r.json.audience === "public" && !r.json.audienceUniversity, r.text.slice(0, 160));
  const EP = String(r.json?._id);
  r = await call("POST", "/api/events/create", { tok: T.admin, body: { title: "LUMS Hackathon", organizer: "tdc", city: "Lahore", type: "Workshops", audience: "university", audienceUniversityId: String(UNI_B) } });
  const EB = String(r.json?._id);

  console.log("── 3. feed: All Events and My Campus");
  for (const [who, tok] of [["a guest", null], ["an A student", T.a1], ["a B student", T.b1]]) {
    r = await call("GET", "/api/events/feed", { tok });
    const got = ids(r);
    check(`All Events (${who}): public + older admin + imported, no university events`, r.status === 200 && [EP, OLD_ADMIN, OLD_IMPORTED].every((x) => got.includes(String(x))) && !got.includes(EA) && !got.includes(EB), got.join(","));
  }
  r = await call("GET", "/api/events/feed?scope=campus");
  check("My Campus, a guest: 401 (state guest)", r.status === 401 && r.json?.campus?.state === "guest", r.status);
  for (const [who, tok] of [["stored id", T.a1], ["exact name", T.a2], ["merged row", T.a3]]) {
    r = await call("GET", "/api/events/feed?scope=campus", { tok });
    check(`My Campus, an A student (${who}): only A's event`, r.status === 200 && JSON.stringify(ids(r)) === JSON.stringify([EA]) && r.json.campus?.state === "matched" && r.json.campus.university?.id === String(UNI_A), r.text.slice(0, 200));
  }
  r = await call("GET", "/api/events/feed?scope=campus", { tok: T.b1 });
  check("My Campus, a B student: only B's event", r.status === 200 && JSON.stringify(ids(r)) === JSON.stringify([EB]), ids(r).join(","));
  r = await call("GET", "/api/events/feed?scope=campus", { tok: T.u1 });
  check("My Campus, an unmatched student: empty, state no_university", r.status === 200 && ids(r).length === 0 && r.json.campus?.state === "no_university", r.text.slice(0, 160));
  r = await call("GET", `/api/events/feed?scope=campus&university=${UNI_A}`, { tok: T.b1 });
  check("a parameter never overrides the account's university", r.status === 200 && !ids(r).includes(EA), ids(r).join(","));
  for (const path of ["/api/events/latest", "/api/events/category/Workshops", "/api/events/provider/manual"]) {
    r = await call("GET", path, { tok: T.a1 });
    check(`${path}: public only`, r.status === 200 && !ids(r).includes(EA) && !ids(r).includes(EB) && ids(r).includes(EP), ids(r).join(","));
  }

  console.log("── 4. details, search, payment info, register");
  for (const [who, tok, ok] of [["an A student", T.a1, true], ["an A student by alias", T.a4, true], ["a B student", T.b1, false], ["a guest", null, false], ["an unmatched student", T.u1, false], ["a pending-university student", T.u2, false]]) {
    r = await call("GET", `/api/events/${EA}`, { tok });
    check(`details by link, ${who}: ${ok ? "200" : "404"}`, ok ? r.status === 200 && r.json._id === EA : r.status === 404, r.status);
  }
  r = await call("GET", `/api/events/${EA}`, { tok: T.admin });
  check("details, the admin: 200", r.status === 200, r.status);
  r = await call("GET", "/api/events/search?q=Career", { tok: T.a1 });
  check("search, an A student: finds A's event", r.status === 200 && ids(r).includes(EA), ids(r).join(","));
  r = await call("GET", "/api/events/search?q=Career", { tok: T.b1 });
  check("search, a B student: doesn't", r.status === 200 && !ids(r).includes(EA), ids(r).join(","));
  r = await call("GET", "/api/events/search?q=Career");
  check("search, a guest: doesn't", r.status === 200 && !ids(r).includes(EA), ids(r).join(","));
  r = await call("GET", `/api/events/${EA}/payment-info`, { tok: T.b1 });
  check("payment info, a B student: 404", r.status === 404, r.status);
  r = await call("GET", `/api/events/${EA}/payment-info`, { tok: T.a1 });
  check("payment info, an A student: 200", r.status === 200, r.status);
  r = await call("POST", "/api/events/register", { tok: T.b1, body: regBody(EA, "Bilal B") });
  check("register, a B student: 404, nothing saved", r.status === 404 && rows(Registration, (x) => same(x.eventId, EA)).length === 0, r.text.slice(0, 120));
  r = await call("POST", "/api/events/register", { tok: T.u1, body: regBody(EA, "Umar U") });
  check("register, an unmatched student: 404", r.status === 404, r.status);
  r = await call("POST", "/api/events/register", { tok: T.a1, body: regBody(EA, "Ali A") });
  check("register, an A student: 201", r.status === 201, r.text.slice(0, 160));
  r = await call("POST", "/api/events/register", { tok: T.a1, body: regBody(EP, "Ali A") });
  check("a public event: anyone signed in can register (an A student)", r.status === 201, r.status);
  r = await call("POST", "/api/events/register", { tok: T.b1, body: regBody(EP, "Bilal B") });
  check("…and a B student", r.status === 201, r.status);
  r = await call("POST", `/api/events/track-external/${EA}`, { tok: T.b1 });
  check("external RSVP points for A's event, a B student: 404", r.status === 404, r.status);

  console.log("── 5. locked once registrations exist; a profile change");
  r = await call("PUT", `/api/events/${EA}`, { tok: T.admin, body: { audience: "public" } });
  check("admin edit: A's event → public after a registration: 409 AUDIENCE_LOCKED", r.status === 409 && r.json?.code === "AUDIENCE_LOCKED", r.text.slice(0, 160));
  r = await call("PUT", `/api/events/${EA}`, { tok: T.admin, body: { audience: "university", audienceUniversityId: String(UNI_B) } });
  check("…or to another university: 409", r.status === 409, r.status);
  r = await call("PUT", `/api/events/${EA}`, { tok: T.admin, body: { audience: "university", audienceUniversityId: String(UNI_A), title: "IBA Career Fair 2026" } });
  check("…the same audience sent back with another change: 200", r.status === 200 && r.json?.event?.title === "IBA Career Fair 2026", r.status);
  r = await call("PUT", `/api/events/${EB}`, { tok: T.admin, body: { audience: "public" } });
  check("no registrations yet: the audience can change (B's event → public)", r.status === 200 && r.json?.event?.audience === "public", r.text.slice(0, 160));
  await call("PUT", `/api/events/${EB}`, { tok: T.admin, body: { audience: "university", audienceUniversityId: String(UNI_B) } });
  // the registered A student moves to LUMS: they keep their own registration, but no longer see A's campus
  await User.updateOne({ _id: A1 }, { $set: { university: UNI_B, universityName: "Lahore University of Management Sciences" } });
  r = await call("GET", "/api/events/feed?scope=campus", { tok: T.a1 });
  check("a changed profile university: My Campus is now B's events (same account)", r.status === 200 && JSON.stringify(ids(r)) === JSON.stringify([EB]), ids(r).join(","));
  r = await call("GET", `/api/events/${EA}`, { tok: T.a1 });
  check("…A's event they registered for still opens (their ticket)", r.status === 200, r.status);
  await User.updateOne({ _id: A1 }, { $set: { university: UNI_A, universityName: "Institute of Business Administration" } });

  console.log("── 6. organizer drafts and publish");
  r = await call("POST", W("/events"), { tok: T.org, body: { title: "Debate Workshop", audience: "university", universityId: String(UNI_PENDING) } });
  check("an organizer draft with a university that isn't approved: 400", r.status === 400, r.text.slice(0, 120));
  const goodContent = { category: "Workshops", title: "Intro to Public Speaking", description: "A two-hour workshop on speaking with confidence, for every student.", venue: "IBA Main Campus, Aman Tower", city: "Karachi", startAt: future(10), endAt: future(10, 20), registrationCloses: future(9), capacity: 5, details: { level: "Beginner", durationHours: 2 } };
  r = await call("POST", W("/events"), { tok: T.org, body: { ...goodContent, audience: "university", universityId: String(UNI_A) } });
  check("a University A draft: 201, audience shown", r.status === 201 && r.json.draft.audience === "university" && r.json.draft.audienceUniversityName === "Institute of Business Administration", r.text.slice(0, 200));
  const D = r.json?.draft?.id;
  r = await call("GET", "/api/events/feed?scope=campus", { tok: T.a1 });
  check("a draft never shows (My Campus, an A student)", r.status === 200 && !(r.json.events || []).some((e) => e.title === "Intro to Public Speaking"), ids(r).join(","));
  r = await call("GET", "/api/events/feed");
  check("…nor in All Events", !(r.json.events || []).some((e) => e.title === "Intro to Public Speaking"));
  await call("POST", W(`/events/${D}/submit`), { tok: T.org });
  r = await call("GET", `/api/organizer/admin/reviews/${D}`, { tok: T.admin });
  check("the reviewer sees the audience", r.status === 200 && r.json?.review?.content?.audience === "university" || r.json?.draft?.content?.audience === "university" || r.json?.content?.audience === "university", r.text.slice(0, 200));
  r = await call("POST", `/api/organizer/admin/reviews/${D}/decide`, { tok: T.admin, body: { action: "approve", checklist: CHECKLIST } });
  check("approve: published", r.status === 200, r.text.slice(0, 160));
  const ev = rows(Event, (e) => e.ownerMeta && same(e.ownerMeta.draftId, D))[0];
  check("…the Event is a University A event", !!ev && ev.audience === "university" && same(ev.audienceUniversity, UNI_A));
  const EO = String(ev?._id);
  r = await call("GET", `/api/events/${EO}`, { tok: T.org });
  check("its organizer (not a student) still opens it", r.status === 200, r.status);
  r = await call("GET", `/api/events/${EO}`, { tok: T.b1 });
  check("a B student doesn't", r.status === 404, r.status);
  r = await call("POST", "/api/events/register", { tok: T.a2, body: regBody(EO, "Amna A") });
  check("an A student (exact name) registers", r.status === 201, r.text.slice(0, 120));
  r = await call("PUT", W(`/events/${D}`), { tok: T.org, body: { audience: "public" } });
  check("organizer edit after registrations: the audience is locked (409)", r.status === 409 && r.json?.code === "AUDIENCE_LOCKED", r.text.slice(0, 160));
  r = await call("GET", W(`/events/${D}`), { tok: T.org });
  check("…the portal is told (audienceLocked)", r.json?.draft?.audienceLocked === true, JSON.stringify(r.json?.draft?.audienceLocked));
  // a change that was submitted before the registration came: publish refuses it
  await EventDraft.updateOne({ _id: D }, { $set: { "content.audience": "public", "content.audienceUniversity": null, status: "submitted", version: 9, submittedVersion: 9 } });
  r = await call("POST", `/api/organizer/admin/reviews/${D}/decide`, { tok: T.admin, body: { action: "approve", checklist: CHECKLIST } });
  check("publish of an audience change after registrations: refused (409)", r.status === 409 && /audience/i.test(r.json?.message || ""), r.text.slice(0, 160));
  check("…the live event keeps its audience", rows(Event, (e) => same(e._id, EO))[0]?.audience === "university");

  console.log("── 7. older events unchanged");
  r = await call("GET", `/api/events/${OLD_IMPORTED}`);
  check("an imported event: opens for a guest, as before", r.status === 200, r.status);
  r = await call("GET", `/api/events/${OLD_ADMIN}`, { tok: T.b1 });
  check("an older admin event: opens for any student, as before", r.status === 200, r.status);
  check("…and their rows weren't touched (no audience written)", rows(Event, (e) => same(e._id, OLD_ADMIN) || same(e._id, OLD_IMPORTED)).every((e) => e.audience === undefined));

  console.log("── 8. the mapping dry-run");
  const users = rows(User, (u) => (u.role || "student") === "student").map((u) => ({ ...u }));
  const unis = rows(University);
  const fakeModel = (list) => ({ find: () => ({ select: () => ({ lean: () => ({ cursor: () => (async function* () { for (const x of list) yield x; })(), then: (f) => Promise.resolve(list).then(f) }) }) }) });
  const before = JSON.stringify([...fake.STORE.entries()].map(([k, v]) => [k, v.length]));
  const rep = await dryRun.report(fakeModel(users), fakeModel(unis));
  check("counts: students, matched (by id / by exact name), unmatched, none", rep.students === 7 && rep.matched === 5 && rep.matchedById === 3 && rep.matchedByName === 2 && rep.unmatched === 2 && rep.noUniversity === 0, JSON.stringify({ ...rep, topUnmatched: undefined }));
  check("top unmatched names with a suggestion and confidence (no student names)", rep.topUnmatched.length === 2 && rep.topUnmatched.some((x) => x.name === "IBA" && x.suggestion === "Institute of Business Administration") && !JSON.stringify(rep).includes("Umar"), JSON.stringify(rep.topUnmatched));
  check("nothing written", JSON.stringify([...fake.STORE.entries()].map(([k, v]) => [k, v.length])) === before);


  finish(server);
})().catch((e) => { console.error(e); process.exit(1); });
