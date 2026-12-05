// fix/event-visibility-archive
// A. an Event Creator event, end to end: the organizer saves and submits → an admin approves (publishes) →
//    public: in the guest feed, the city feed for its city (not another city's), the category feed, latest, search, and
//            details open, with every field the feed and the app need (approved, manual, not imported, not expired,
//            the cover, the category, the city, start / end / parsedDate, registration close); compared field by field
//            with an admin-created event that shows
//    university (the "muet mun" case, MUET): ONLY in My Campus, for students matched to that university (stored id,
//            or a typed row an admin merged into it); never in the guest feed, a city feed, search for others or by
//            link; an unmatched student gets "no_university" (the app: "update your university in your profile")
// B. past events are archived, never deleted automatically: the hourly sync pass hides them from every list and keeps
//    the event, its registrations (ticket, payment, refund, check-in), disputes and payment proofs; a cancelled event
//    stays cancelled; a second pass changes nothing; the admin's manual purge deletes only old archived events nothing
//    depends on (never an organizer event)
//   node tests/event-visibility-archive/run.js [serverDir]
const h = require("../hiring-fixes/harness")(process.argv[2], { extraRoutes: [["/api/events", "./routes/event.routes"], ["/api/organizer", "./routes/organizer.routes"]] });
const { check, oid, user, token, fake, call, start, finish, reqS } = h;

const { Event, Registration } = reqS("./models/Event");
const coll = (M) => M.collection.collectionName;
const rows = (M, f = () => true) => (fake.STORE.get(coll(M)) || []).filter(f);
const User = reqS("./models/User");
const University = reqS("./models/University");
const OrganizerWorkspace = reqS("./models/OrganizerWorkspace");
const OrganizerMembership = reqS("./models/OrganizerMembership");
const EventDispute = reqS("./models/EventDispute");
const PaymentProof = reqS("./models/PaymentProof");
const eventAggregator = reqS("./services/events/eventAggregator");
const content = reqS("./services/events/organizerContent");
const same = (a, b) => String(a) === String(b);
const day = 24 * 3600e3;
const future = (d, hr = 18) => new Date(Math.floor(Date.now() / day) * day + d * day + (hr - 5) * 3600e3).toISOString();
const CHECKLIST = Object.fromEntries(content.REVIEW_CHECKLIST.map((c) => [c.key, true]));

const MUET = oid(), OTHER = oid(), MUET_TYPED = oid(), LOOSE = oid();
const now = new Date();
fake.seed(coll(University), [
  { _id: MUET, name: "Mehran University of Engineering & Technology", shortName: "MUET", aliases: ["Mehran University"], city: "Jamshoro", status: "approved", createdAt: now, updatedAt: now },
  { _id: OTHER, name: "University of Sindh", shortName: "", aliases: [], city: "Jamshoro", status: "approved", createdAt: now, updatedAt: now },
  { _id: MUET_TYPED, name: "mehran uni jamshoro", status: "hidden", mergedInto: MUET, createdAt: now, updatedAt: now }, // a typed row an admin merged
  { _id: LOOSE, name: "MUET", createdAt: now, updatedAt: now }, // a typed row nobody matched yet (no status)
]);
const ADMIN = oid(), ORG = oid(), M1 = oid(), M2 = oid(), S1 = oid(), U1 = oid();
fake.seed(coll(User), [
  user(ADMIN, "admin", "Ayesha Admin"),
  user(ORG, "organizer", "Mehran Owner"),
  user(M1, "student", "Maha MUET", { university: MUET, universityName: "Mehran University of Engineering & Technology" }),
  user(M2, "student", "Murtaza MUET", { university: MUET_TYPED, universityName: "mehran uni jamshoro" }),
  user(S1, "student", "Sana Sindh", { university: OTHER, universityName: "University of Sindh" }),
  user(U1, "student", "Usman Unmatched", { university: LOOSE, universityName: "MUET" }),
]);
const T = { admin: token(ADMIN, "admin"), org: token(ORG, "organizer"), m1: token(M1, "student"), m2: token(M2, "student"), s1: token(S1, "student"), u1: token(U1, "student") };
const WS = oid();
fake.seed(coll(OrganizerWorkspace), [{ _id: WS, name: "Mehran Jamshoro", type: "university_society", universityId: MUET, universityName: "Mehran University of Engineering & Technology", city: "Jamshoro", contact: { email: "mun@example.com", phone: "03001112222" }, status: "active", createdBy: ORG, createdAt: now, updatedAt: now }]);
fake.seed(coll(OrganizerMembership), [{ _id: oid(), userId: ORG, workspaceId: WS, role: "owner", createdAt: now, updatedAt: now }]);
// an admin-created event that shows in the app today (like PRISMFEST'26 in production)
const ADMIN_EV = oid();
fake.seed(coll(Event), [{ _id: ADMIN_EV, title: "Admin Concert", organizer: "tdc", city: "Karachi", type: "Concerts", description: "Live music.", location: "DHA", date: "24 Oct 2026", image: "https://res.cloudinary.com/decaxpera/image/upload/v1/a.png", status: "approved", source: "manual", sourceId: `manual-${ADMIN_EV}`, isImported: false, isExpired: false, audience: "public", pinned: false, featured: false, creator: ADMIN, registeredCount: 0, capacity: 50, fee: { amount: 0 }, createdAt: new Date(Date.now() - 3600e3) }]);

(async () => {
  const server = start();
  process.env.FLAG_EVENT_CREATOR_V1 = "on";
  const ids = (r) => (r.json?.events || r.json || []).map((e) => String(e._id));
  const W = (rest = "") => `/api/organizer/workspaces/${WS}${rest}`;
  const COVER = `https://res.cloudinary.com/decaxpera/image/upload/v1/${content.coverFolder(String(WS))}/cover123.png`;
  const draft = (extra) => ({
    category: "Workshops", title: "Model UN Training Day", description: "A full day of Model United Nations practice for every student.",
    venue: "MUET Main Auditorium", city: "Jamshoro", startAt: future(12, 10), endAt: future(12, 17), registrationCloses: future(11),
    capacity: 80, image: COVER, details: { level: "Beginner", durationHours: 7 }, ...extra,
  });
  async function publishDraft(body, label) {
    let r = await call("POST", W("/events"), { tok: T.org, body });
    check(`${label}: the organizer saves the draft`, r.status === 201, r.text.slice(0, 200));
    const id = r.json?.draft?.id;
    r = await call("POST", W(`/events/${id}/submit`), { tok: T.org });
    check(`${label}: submitted for review`, r.status === 200 && r.json?.draft?.status === "submitted", r.text.slice(0, 200));
    r = await call("POST", `/api/organizer/admin/reviews/${id}/decide`, { tok: T.admin, body: { action: "approve", checklist: CHECKLIST } });
    check(`${label}: the admin approves → published`, r.status === 200 && !!r.json?.eventId && r.json.draft?.published?.live === true, r.text.slice(0, 200));
    return r.json?.eventId;
  }

  console.log("── A1. a public Event Creator event");
  const EV = await publishDraft(draft({ title: "Model UN Training Day" }), "public");
  const ev = rows(Event, (e) => same(e._id, EV))[0] || {};
  check("saved as the feed needs it: approved, manual, not imported, not expired, public", ev.status === "approved" && ev.source === "manual" && ev.isImported === false && ev.isExpired === false && ev.audience === "public", JSON.stringify({ s: ev.status, src: ev.source, imp: ev.isImported, exp: ev.isExpired, a: ev.audience }));
  check("…category (type), city, the workspace as organizer, the uploaded cover", ev.type === "Workshops" && ev.city === "Jamshoro" && ev.organizer === "Mehran Jamshoro" && ev.image === COVER, JSON.stringify({ t: ev.type, c: ev.city, o: ev.organizer, i: ev.image }));
  check("…start, end, parsedDate (the end: the archive date) and registration close as real dates in the future", [ev.startAt, ev.endAt, ev.parsedDate, ev.registrationCloses].every((d) => d && new Date(d).getTime() > Date.now()) && new Date(ev.parsedDate).getTime() === new Date(ev.endAt).getTime(), JSON.stringify({ s: ev.startAt, e: ev.endAt, p: ev.parsedDate, r: ev.registrationCloses }));
  check("…no external link and no creator (the app's isImportedEvent stays false: source manual)", !ev.registrationUrl && !ev.externalUrl, JSON.stringify({ u: ev.registrationUrl, x: ev.externalUrl }));
  const adminEv = rows(Event, (e) => same(e._id, ADMIN_EV))[0];
  const FEED_FIELDS = ["status", "source", "isImported", "isExpired", "audience"];
  check("field by field with the admin-created event that shows: the same values for every feed filter", FEED_FIELDS.every((k) => ev[k] === adminEv[k]), FEED_FIELDS.map((k) => `${k}: ${ev[k]} / ${adminEv[k]}`).join(", "));
  let r = await call("GET", "/api/events/feed");
  check("the guest feed: listed (first: the newest)", r.status === 200 && ids(r)[0] === String(EV) && ids(r).includes(String(ADMIN_EV)), ids(r).join(","));
  r = await call("GET", "/api/events/feed", { tok: T.s1 });
  check("a signed-in student's feed: listed", ids(r).includes(String(EV)), ids(r).join(","));
  r = await call("GET", "/api/events/feed?city=Jamshoro");
  check("the city feed for Jamshoro: listed; the admin's Karachi event not", ids(r).includes(String(EV)) && !ids(r).includes(String(ADMIN_EV)), ids(r).join(","));
  r = await call("GET", "/api/events/feed?city=jamshoro");
  check("…the city in any case", ids(r).includes(String(EV)), ids(r).join(","));
  r = await call("GET", "/api/events/feed?city=Karachi");
  check("the Karachi city feed: not listed", !ids(r).includes(String(EV)), ids(r).join(","));
  r = await call("GET", "/api/events/feed?category=Workshops");
  check("the Workshops category: listed", ids(r).includes(String(EV)), ids(r).join(","));
  r = await call("GET", "/api/events/latest");
  check("latest: listed", ids(r).includes(String(EV)), ids(r).join(","));
  r = await call("GET", "/api/events/search?q=model%20un");
  check("search by title (a guest): found", ids(r).includes(String(EV)), ids(r).join(","));
  r = await call("GET", `/api/events/${EV}`);
  check("details open for a guest", r.status === 200 && r.json?._id === String(EV) && r.json.title === "Model UN Training Day", r.text.slice(0, 120));

  console.log("── A2. a University event (MUET only): My Campus, nowhere else");
  const UEV = await publishDraft(draft({ title: "muet mun", audience: "university", universityId: String(MUET) }), "MUET-only");
  const uev = rows(Event, (e) => same(e._id, UEV))[0] || {};
  check("saved approved, not expired, audience university = MUET", uev.status === "approved" && uev.isExpired === false && uev.audience === "university" && same(uev.audienceUniversity, MUET), JSON.stringify({ s: uev.status, a: uev.audience, u: uev.audienceUniversity }));
  for (const [what, url, tok] of [["the guest feed", "/api/events/feed", null], ["a MUET student's All Events", "/api/events/feed", T.m1], ["the Jamshoro city feed", "/api/events/feed?city=Jamshoro", T.m1], ["latest", "/api/events/latest", null], ["the category", "/api/events/category/Workshops", null], ["search, a guest", "/api/events/search?q=muet", null], ["search, a Sindh student", "/api/events/search?q=muet", T.s1]]) {
    r = await call("GET", url, { tok });
    check(`${what}: not listed`, r.status === 200 && !ids(r).includes(String(UEV)), ids(r).join(","));
  }
  for (const [who, tok] of [["a MUET student (stored id)", T.m1], ["a student whose typed row an admin merged into MUET", T.m2]]) {
    r = await call("GET", "/api/events/feed?scope=campus", { tok });
    check(`My Campus, ${who}: listed`, r.status === 200 && ids(r).includes(String(UEV)) && r.json.campus?.state === "matched", r.text.slice(0, 160));
  }
  r = await call("GET", "/api/events/search?q=muet", { tok: T.m1 });
  check("search, a MUET student: found", ids(r).includes(String(UEV)), ids(r).join(","));
  r = await call("GET", `/api/events/${UEV}`, { tok: T.m1 });
  check("details, a MUET student: open", r.status === 200, r.status);
  r = await call("GET", "/api/events/feed?scope=campus", { tok: T.s1 });
  check("My Campus, a Sindh student: not listed", r.status === 200 && !ids(r).includes(String(UEV)), ids(r).join(","));
  r = await call("GET", "/api/events/feed?scope=campus", { tok: T.u1 });
  const empty = JSON.stringify(r.json || {});
  check("My Campus, a student whose \"MUET\" row nobody matched yet: empty, no_university (the 92-byte reply seen in production)", r.status === 200 && ids(r).length === 0 && r.json.campus?.state === "no_university" && empty.length === 92, `${r.status} ${empty.length} ${empty}`);
  r = await call("GET", "/api/events/feed?scope=campus", { tok: T.admin });
  check("My Campus, an admin account (not a student): no_university too", r.status === 200 && r.json.campus?.state === "no_university", r.text.slice(0, 120));
  for (const [who, tok] of [["a guest", null], ["a Sindh student", T.s1]]) {
    r = await call("GET", `/api/events/${UEV}`, { tok });
    check(`details by link, ${who}: 404`, r.status === 404, r.status);
  }

  console.log("── A3. the read-only check script (scripts/event-visibility-check.js)");
  const visCheck = reqS("./scripts/event-visibility-check");
  const EventDraft = reqS("./models/EventDraft");
  const writesBefore = JSON.stringify([...fake.STORE.entries()].map(([k, v]) => [k, v.length]));
  const rep = await visCheck.report("MUET MUN", { Event, EventDraft, User, University });
  const one = rep.found[0] || {};
  check("finds \"muet mun\" by part of the title, any case: approved, University audience (MUET), published by the Event Creator", rep.found.length === 1 && one.id === String(UEV) && one.status === "approved" && one.audience === "university" && one.university === "Mehran University of Engineering & Technology" && one.eventCreator === true && one.draft?.status === "approved", JSON.stringify(one).slice(0, 300));
  check("…says why it isn't in the public lists (University audience only)", one.hiddenBecause.length === 1 && /University audience/.test(one.hiddenBecause[0]), one.hiddenBecause.join(" | "));
  check("…2 students matched to MUET (stored id, merged row); the unmatched \"muet\" name listed to merge", one.reach?.matched === 2 && one.reach.nearlyNames.some(([n, c]) => n === "muet" && c === 1), JSON.stringify(one.reach));
  const pub = (await visCheck.report("model un training", { Event, EventDraft, User, University })).found[0] || {};
  check("the public one: in the public lists, nothing hides it", pub.hiddenBecause?.length === 0 && pub.audience === "public", JSON.stringify(pub).slice(0, 200));
  check("summary: 2 Event Creator events, 1 public, 1 University-only", rep.summary.eventCreatorEvents === 2 && rep.summary.visibleToEveryone === 1 && rep.summary.universityOnly === 1, JSON.stringify(rep.summary));
  check("it wrote nothing", JSON.stringify([...fake.STORE.entries()].map(([k, v]) => [k, v.length])) === writesBefore);
  check("archived and not-approved events are named as such", visCheck.reasons({ status: "expired", isExpired: true, expiredAt: new Date(0) }).length === 2 && visCheck.reasons({ status: "cancelled" })[0].includes("cancelled"));

  console.log("── B. past events: archived by the sync pass, never deleted automatically");
  const P1 = oid(), P_CANCELLED = oid(), P_ORG = oid(), P_BARE = oid(), P_OLD_BARE = oid(), P_OLD_REG = oid();
  const past = (dAgo) => new Date(Date.now() - dAgo * day);
  const evRow = (id, title, extra = {}) => ({ _id: id, title, organizer: "tdc", city: "Karachi", type: "Workshops", description: "x", location: "x", date: "x", status: "approved", isExpired: false, audience: "public", source: "manual", isImported: false, registeredCount: 1, capacity: 50, fee: { amount: 1500 }, parsedDate: past(2), createdAt: past(40), ...extra });
  fake.seed(coll(Event), [
    evRow(P1, "Past paid workshop"), // created 40 days ago: the old rule deleted it on the pass that expired it
    evRow(P_CANCELLED, "Past cancelled event", { status: "cancelled", cancelledAt: past(5) }),
    evRow(P_ORG, "Past organizer event", { ownerMeta: { kind: "organizer", workspaceId: WS, draftId: oid() } }),
    evRow(P_BARE, "Past event, no registrations", { registeredCount: 0 }),
    evRow(P_OLD_BARE, "Archived long ago, nothing attached", { isExpired: true, status: "expired", expiredAt: past(30), parsedDate: past(31), registeredCount: 0 }),
    evRow(P_OLD_REG, "Archived long ago, with a registration", { isExpired: true, status: "expired", expiredAt: past(30), parsedDate: past(31) }),
  ]);
  const REG = oid(), REG2 = oid();
  fake.seed(coll(Registration), [
    { _id: REG, eventId: P1, userId: M1, studentName: "Maha MUET", seats: 1, status: "confirmed", ticket: { token: "t1", status: "used" }, checkIn: { at: past(2), by: ADMIN }, payment: { status: "verified", amount: 1500, method: "easypaisa", transactionId: "TX1" }, refund: { status: "refund_pending" }, createdAt: past(10) },
    { _id: REG2, eventId: P_OLD_REG, userId: S1, studentName: "Sana Sindh", seats: 1, status: "confirmed", createdAt: past(35) },
  ]);
  const DISPUTE = oid(), PROOF = oid();
  fake.seed(coll(EventDispute), [{ _id: DISPUTE, eventId: P1, registrationId: REG, userId: M1, status: "open", createdAt: past(1) }]);
  fake.seed(coll(PaymentProof), [{ _id: PROOF, eventId: P1, registrationId: REG, createdAt: past(10) }]);
  const ev0 = (id) => rows(Event, (e) => same(e._id, id))[0];

  const out = await eventAggregator.runAggregation();
  check("the sync pass ran: 4 past events archived, nothing purged", out?.success === true && out.summary.expiredCount === 4 && out.summary.purgedCount === 0, JSON.stringify(out?.summary || out));
  check("the past paid event: still in the database, archived (isExpired, expiredAt, status expired)", !!ev0(P1) && ev0(P1).isExpired === true && !!ev0(P1).expiredAt && ev0(P1).status === "expired", JSON.stringify(ev0(P1) && { e: ev0(P1).isExpired, s: ev0(P1).status }));
  const reg = rows(Registration, (x) => same(x._id, REG))[0];
  check("…its registration kept, with the ticket, payment, refund and check-in", !!reg && reg.ticket?.token === "t1" && reg.payment?.status === "verified" && reg.refund?.status === "refund_pending" && !!reg.checkIn?.at, JSON.stringify(reg || null).slice(0, 200));
  check("…its dispute and payment proof kept", rows(EventDispute, (x) => same(x._id, DISPUTE)).length === 1 && rows(PaymentProof, (x) => same(x._id, PROOF)).length === 1);
  check("the past cancelled event: archived, still \"cancelled\"", ev0(P_CANCELLED)?.isExpired === true && ev0(P_CANCELLED).status === "cancelled", ev0(P_CANCELLED)?.status);
  check("the past organizer event and the one without registrations: archived, kept", ev0(P_ORG)?.isExpired === true && ev0(P_BARE)?.isExpired === true);
  check("the future events untouched", ev0(EV).isExpired === false && ev0(UEV).isExpired === false && ev0(ADMIN_EV).isExpired === false);
  check("the archived events of long ago: still there (no automatic purge)", !!ev0(P_OLD_BARE) && !!ev0(P_OLD_REG));
  r = await call("GET", "/api/events/feed");
  const feedIds = ids(r);
  check("hidden from the feed", ![P1, P_CANCELLED, P_ORG, P_BARE, P_OLD_BARE, P_OLD_REG].some((x) => feedIds.includes(String(x))) && feedIds.includes(String(EV)), feedIds.join(","));
  for (const url of ["/api/events/latest", "/api/events/search?q=past", "/api/events/category/Workshops", "/api/events/provider/manual"]) {
    r = await call("GET", url);
    check(`hidden from ${url.split("?")[0]}`, r.status === 200 && !ids(r).includes(String(P1)) && !ids(r).includes(String(P_BARE)), ids(r).join(","));
  }
  const before = JSON.stringify(rows(Event).map((e) => [String(e._id), e.isExpired, e.status, String(e.expiredAt || "")]));
  const again = await eventAggregator.runAggregation();
  check("a second pass: nothing archived again, nothing changed", again.summary.expiredCount === 0 && JSON.stringify(rows(Event).map((e) => [String(e._id), e.isExpired, e.status, String(e.expiredAt || "")])) === before, again.summary.expiredCount);
  r = await call("PATCH", "/api/events/expire", { tok: T.admin, body: {} });
  check("the admin's manual expire scan: archives only (0 now)", r.status === 200 && r.json.count === 0 && !!ev0(P1), r.text.slice(0, 120));

  console.log("── B2. the admin's manual purge");
  r = await call("DELETE", "/api/events/expired", { tok: T.s1 });
  check("a student: refused, nothing deleted", r.status === 403 && !!ev0(P_OLD_BARE), r.status);
  const n = rows(Event).length;
  r = await call("DELETE", "/api/events/expired", { tok: T.admin });
  check("the admin's purge: deletes only the event archived long ago with nothing attached", r.status === 200 && r.json.count === 1 && !ev0(P_OLD_BARE) && rows(Event).length === n - 1, r.text.slice(0, 160));
  check("…keeps the one archived long ago with a registration (and that registration)", !!ev0(P_OLD_REG) && rows(Registration, (x) => same(x._id, REG2)).length === 1 && r.json.skipped === 1, r.text.slice(0, 160));
  check("…and everything archived recently (paid, cancelled, organizer, bare)", [P1, P_CANCELLED, P_ORG, P_BARE].every((x) => !!ev0(x)));

  finish(server);
})().catch((e) => { console.error("FATAL", e); process.exit(2); });
