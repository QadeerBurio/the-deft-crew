// fix/events-security (Phase 0 of the Event Creator portal): who can create, see, change and remove events.
//   1. POST /api/events/create: admins with events.manage only (it still publishes at once, as Admin Events does)
//   2. GET /api/events/:id and /:id/payment-info: a pending / rejected / cancelled event only for its creator, an
//      events admin, or a student registered for it; everyone else gets the 404 of a missing event. A stale token on
//      the public detail page reads as a guest (not a 401).
//   3. the feed, search, category, provider, categories and cities: published (approved) events only
//   4. an owner's update can't change verified / featured / pinned; an owner's delete cancels the event and keeps every
//      registration and ticket (an events admin still deletes, as before)
//   + points for opening an external link: published events only
//   node tests/events-security/run.js [serverDir]
const h = require("../hiring-fixes/harness")(process.argv[2], { extraRoutes: [["/api/events", "./routes/event.routes"]] });
const { check, oid, user, token, fake, call, start, finish, reqS } = h;
const jwt = reqS("jsonwebtoken");

const { Event, Registration } = reqS("./models/Event");
const EV = Event.collection.collectionName;
const REG = Registration.collection.collectionName;
const USERS = reqS("./models/User").collection.collectionName;
const ev = (id) => (fake.STORE.get(EV) || []).find((e) => String(e._id) === String(id));
const regsOf = (id) => (fake.STORE.get(REG) || []).filter((r) => String(r.eventId) === String(id));

const ADMIN = oid(), OWNER = oid(), OTHER = oid(), BOOKED = oid(), BOOKED2 = oid();
fake.seed(USERS, [
  user(ADMIN, "admin", "Ayesha Admin"),
  user(OWNER, "brand", "Omar Owner"),
  user(OTHER, "student", "Sara Student"),
  user(BOOKED, "student", "Bilal Booked"),
  user(BOOKED2, "student", "Hina Holder"),
]);
const T = { admin: token(ADMIN, "admin"), owner: token(OWNER, "brand"), other: token(OTHER, "student"), booked: token(BOOKED, "student"), booked2: token(BOOKED2, "student") };
const STALE = jwt.sign({ id: String(OTHER), role: "student" }, "not-the-server-secret", { expiresIn: "1h" });

const base = (o) => ({ organizer: "Omar Events", city: "Karachi", type: "Hackathons", description: "", isExpired: false, creator: OWNER, source: "manual", isImported: false, verified: false, featured: false, pinned: false, createdAt: new Date(), updatedAt: new Date(), ...o });
const PUB = oid(), PEND = oid(), REJ = oid(), LEGACY = oid(), DOOMED = oid(), ADMIN_DEL = oid();
const ACCOUNTS = [{ method: "bank", accountTitle: "Omar Events", accountNumber: "0123456789", bankName: "Test Bank" }];
fake.seed(EV, [
  base({ _id: PUB, title: "Published Hackathon", status: "approved", paymentAccounts: ACCOUNTS }),
  base({ _id: PEND, title: "Pending Secret Meetup", type: "SecretType", city: "Gilgit", status: "pending", paymentAccounts: ACCOUNTS }),
  base({ _id: REJ, title: "Rejected Event", status: "rejected" }),
  base({ _id: LEGACY, title: "Legacy Imported Event", status: null, creator: undefined, source: "csv", isImported: true }),
  base({ _id: DOOMED, title: "Owner Removes This", status: "approved", registeredCount: 1 }),
  base({ _id: ADMIN_DEL, title: "Admin Deletes This", status: "approved" }),
]);
const reg = (eventId, userId, name) => ({ _id: oid(), eventId, userId, studentName: name, email: `${name.split(" ")[0].toLowerCase()}@test.local`, seats: 1, tickets: [{ code: `TDC-${String(userId).slice(-4)}-${String(eventId).slice(-4)}`.toUpperCase(), status: "valid" }], createdAt: new Date(), updatedAt: new Date() });
fake.seed(REG, [reg(PEND, BOOKED, "Bilal Booked"), reg(DOOMED, BOOKED2, "Hina Holder")]);

const ids = (r) => (Array.isArray(r.json) ? r.json : r.json?.events || []).map((e) => String(e._id));

(async () => {
  const server = start();

  console.log("── 1. POST /api/events/create: events admins only");
  const body = { title: "New Event", organizer: "Someone", city: "Lahore", type: "Workshops" };
  const before = (fake.STORE.get(EV) || []).length;
  let r = await call("POST", "/api/events/create", { body });
  check("a guest: 401", r.status === 401, r.status);
  r = await call("POST", "/api/events/create", { body, tok: T.other });
  check("a student: 403", r.status === 403, `${r.status} ${r.text.slice(0, 80)}`);
  r = await call("POST", "/api/events/create", { body, tok: T.owner });
  check("a brand (event owner elsewhere): 403", r.status === 403, r.status);
  check("…nothing was created by them", (fake.STORE.get(EV) || []).length === before);
  r = await call("POST", "/api/events/create", { body, tok: T.admin });
  check("an admin with events.manage: 201, published as today (Admin Events unchanged)", r.status === 201 && r.json?.status === "approved", `${r.status} ${r.text.slice(0, 120)}`);

  console.log("── 2a. GET /api/events/:id");
  r = await call("GET", `/api/events/${PUB}`);
  check("a published event: open to guests", r.status === 200 && r.json?.title === "Published Hackathon", r.status);
  r = await call("GET", `/api/events/${LEGACY}`);
  check("an old event without a status: still open (reads as approved)", r.status === 200, r.status);
  for (const [who, tok] of [["a guest", null], ["another student", T.other]]) {
    r = await call("GET", `/api/events/${PEND}`, { tok });
    check(`a pending event, ${who}: 404 (as if missing)`, r.status === 404 && !/Secret/.test(r.text), r.status);
  }
  r = await call("GET", `/api/events/${REJ}`, { tok: T.other });
  check("a rejected event, another student: 404", r.status === 404, r.status);
  r = await call("GET", `/api/events/${PEND}`, { tok: T.owner });
  check("a pending event, its creator: 200", r.status === 200 && r.json?.title === "Pending Secret Meetup", r.status);
  r = await call("GET", `/api/events/${PEND}`, { tok: T.admin });
  check("a pending event, an events admin: 200", r.status === 200, r.status);
  r = await call("GET", `/api/events/${PEND}`, { tok: T.booked });
  check("a pending event, a student registered for it: 200 (their ticket's event stays reachable)", r.status === 200, r.status);
  r = await call("GET", `/api/events/${PUB}`, { tok: STALE });
  check("a stale / invalid token on a published event: 200 as a guest (not 401)", r.status === 200, r.status);
  r = await call("GET", `/api/events/${PEND}`, { tok: STALE });
  check("a stale token on a pending event: 404 (a guest)", r.status === 404, r.status);
  r = await call("GET", "/api/events/not-an-id");
  check("a malformed id: 404, not 500", r.status === 404, r.status);
  r = await call("GET", `/api/events/${PUB}`);
  check("the public detail never carries payment accounts", r.status === 200 && !/accountNumber|0123456789/.test(r.text));

  console.log("── 2b. GET /api/events/:id/payment-info");
  r = await call("GET", `/api/events/${PEND}/payment-info`, { tok: T.other });
  check("a pending event, another student: 404, no account details", r.status === 404 && !/0123456789/.test(r.text), r.status);
  r = await call("GET", `/api/events/${PEND}/payment-info`);
  check("a guest: 401 (sign-in, as before)", r.status === 401, r.status);
  r = await call("GET", `/api/events/${PEND}/payment-info`, { tok: T.owner });
  check("a pending event, its creator: 200 with the accounts", r.status === 200 && r.json?.paymentAccounts?.[0]?.accountNumber === "0123456789", r.status);
  r = await call("GET", `/api/events/${PEND}/payment-info`, { tok: T.booked });
  check("a pending event, a registered student: 200", r.status === 200, r.status);
  r = await call("GET", `/api/events/${PUB}/payment-info`, { tok: T.other });
  check("a published event, any student: 200 (as before)", r.status === 200 && r.json?.paymentAccounts?.length === 1, r.status);

  console.log("── 3. lists: published only");
  r = await call("GET", "/api/events/feed");
  let got = ids(r);
  check("feed: the published and the old no-status events", got.includes(String(PUB)) && got.includes(String(LEGACY)), got.join());
  check("feed: no pending or rejected event", !got.includes(String(PEND)) && !got.includes(String(REJ)), got.join());
  r = await call("GET", "/api/events/feed?category=SecretType");
  check("feed by the pending event's category: empty", ids(r).length === 0, ids(r).join());
  r = await call("GET", "/api/events/feed?search=Secret");
  check("feed search for the pending title: empty", ids(r).length === 0, ids(r).join());
  r = await call("GET", "/api/events/search?q=Event");
  got = ids(r);
  check("search: no pending or rejected event", got.length > 0 && !got.includes(String(PEND)) && !got.includes(String(REJ)), got.join());
  r = await call("GET", "/api/events/category/SecretType");
  check("category route: no pending event", ids(r).length === 0, ids(r).join());
  r = await call("GET", "/api/events/provider/manual");
  got = ids(r);
  check("provider route: no pending or rejected event", got.includes(String(PUB)) && !got.includes(String(PEND)) && !got.includes(String(REJ)), got.join());
  r = await call("GET", "/api/events/categories");
  check("category chips: not from a pending event", !(r.json?.categories || []).includes("SecretType"), JSON.stringify(r.json));
  r = await call("GET", "/api/events/cities");
  check("city chips: not from a pending event", !(r.json?.cities || []).includes("Gilgit"), JSON.stringify(r.json));

  console.log("── 4a. an owner's update");
  r = await call("PUT", `/api/events/event/${PUB}`, { body: { featured: true }, tok: T.owner });
  check("the owner sets featured: 403", r.status === 403 && ev(PUB).featured === false, `${r.status} featured=${ev(PUB).featured}`);
  r = await call("PUT", `/api/events/${PUB}`, { body: { pinned: true, verified: true }, tok: T.owner });
  check("the owner sets pinned / verified (the other path): 403, nothing changed", r.status === 403 && !ev(PUB).pinned && !ev(PUB).verified, r.status);
  r = await call("PUT", `/api/events/event/${PUB}`, { body: { title: "Published Hackathon 2", verified: false, featured: false, pinned: false }, tok: T.owner });
  check("the owner edits the title, sending the moderation fields unchanged: 200", r.status === 200 && ev(PUB).title === "Published Hackathon 2", `${r.status} ${r.text.slice(0, 100)}`);
  r = await call("PUT", `/api/events/event/${PUB}`, { body: { featured: true, pinned: true }, tok: T.admin });
  check("an events admin sets featured and pinned: 200", r.status === 200 && ev(PUB).featured === true && ev(PUB).pinned === true, r.status);
  r = await call("PUT", `/api/events/event/${PUB}`, { body: { title: "Hijack" }, tok: T.other });
  check("another student edits: 403 (as before)", r.status === 403 && ev(PUB).title === "Published Hackathon 2", r.status);

  console.log("── 4b. an owner's delete = cancel");
  r = await call("DELETE", `/api/events/event/${DOOMED}`, { tok: T.owner });
  check("the owner deletes: 200, cancelled", r.status === 200 && r.json?.cancelled === true, `${r.status} ${r.text.slice(0, 100)}`);
  check("…the event is kept, status cancelled, with when and by whom", ev(DOOMED)?.status === "cancelled" && ev(DOOMED)?.cancelledAt && String(ev(DOOMED)?.cancelledBy) === String(OWNER));
  check("…its registration and ticket are kept", regsOf(DOOMED).length === 1 && regsOf(DOOMED)[0].tickets?.[0]?.status === "valid");
  r = await call("GET", "/api/events/feed");
  check("…it left the feed", !ids(r).includes(String(DOOMED)));
  r = await call("GET", `/api/events/${DOOMED}`);
  check("…a guest can't open it", r.status === 404, r.status);
  r = await call("GET", `/api/events/${DOOMED}`, { tok: T.booked2 });
  check("…the registered student still can (status cancelled shown)", r.status === 200 && r.json?.status === "cancelled", r.status);
  r = await call("POST", "/api/events/register", { body: { eventId: String(DOOMED), studentName: "Sara Student", email: "sara@test.local", whatsapp: "03001234567", studentId: "S1" }, tok: T.other });
  check("…new registrations are refused", r.status >= 400 && r.status < 500 && regsOf(DOOMED).length === 1, `${r.status} ${r.text.slice(0, 100)}`);
  r = await call("DELETE", `/api/events/${DOOMED}`, { tok: T.owner });
  check("deleting again: 200, still one cancelled event (no error)", r.status === 200 && ev(DOOMED)?.status === "cancelled", r.status);
  r = await call("DELETE", `/api/events/event/${PUB}`, { tok: T.other });
  check("another student deletes: 403, nothing changed", r.status === 403 && ev(PUB)?.status === "approved", r.status);
  r = await call("DELETE", `/api/events/event/${ADMIN_DEL}`, { tok: T.admin });
  check("an events admin deletes: removed, as before", r.status === 200 && !ev(ADMIN_DEL), r.status);

  console.log("── + points for an external link");
  r = await call("POST", `/api/events/track-external/${PEND}`, { tok: T.other });
  check("a pending event: 404, no points", r.status === 404, r.status);

  finish(server);
})();
