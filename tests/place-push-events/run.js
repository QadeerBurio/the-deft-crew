// Push targeting phase 3, branch 6: "new event near you" (flag placePushEvents, per student, default off), a NEW push.
//   flag set nowhere: no push at all, nothing read or written (the triggers return at once)
//   on by pilot ids: an approved event goes to pilot students whose effective city (own → university → none) is the
//   event's city, else its university's city (aliases); students with no city too; students outside the pilot never
//   campus-only (audience "university"): that university's students only, whatever their city
//   once per event (two calls at once: one send; again later: nothing); at most one event push per student per day
//   pending / rejected / cancelled / expired / already over: nothing
//   quiet hours: held (services/push/deferred.js) and sent the next 09:xx, once; cancelled / expired / over by then:
//   dropped; the same event held twice: one row, one send; a runner stopped mid-send: taken up again, never sent twice
//   triggers: the admin create route, moderation to approved (a round-trip never resends), an organizer's first
//   publish (a re-publish doesn't), a CSV import; an edit (PUT) never sends
//   the push: type new_event, budget "relevant", the "events" switch, copy "<name>" / "<date> · <city>", a tap opens
//   Events { openEventId }; logs counts only
//   node tests/place-push-events/run.js [serverDir]
const path = require("path");
const fs = require("fs");
const RealDate = Date;
let NOW = RealDate.parse("2026-12-14T08:00:00.000Z"); // 13:00 Karachi
global.Date = class Date extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(NOW); }
  static now() { return NOW; }
};
const h = require(path.join(__dirname, "..", "hiring-fixes", "harness"))(process.argv[2], {
  extraRoutes: [["/api/events", "./routes/event.routes"]],
});
const { reqS, call, check, oid, user, fake, coll, start, finish, SERVER } = h;
const jwt = reqS("jsonwebtoken");
const tok = (id, role) => jwt.sign({ id: String(id), role }, "test-only");
const { Expo } = reqS("expo-server-sdk");
Expo.isExpoPushToken = (t) => typeof t === "string" && t.startsWith("ExponentPushToken[");
const push = reqS("./services/events/newEventPush");
const { Event } = reqS("./models/Event");
const EV = Event.collection.collectionName;

const D14 = "d14cdf3a-2494-4d4f-bee0-90f862bf3389";
let k = 0;
const pt = () => [{ token: `ExponentPushToken[e${++k}]`, platform: "android", channels: "snd_v2", projectId: D14 }];
const UNI_LHR = oid(); const UNI_ICT = oid(); const UNI_NONE = oid();
fake.seed(coll("University"), [{ _id: UNI_LHR, name: "Sample Lahore University", city: "Lahore" },
  { _id: UNI_ICT, name: "Sample Capital University", city: "ICT" }, { _id: UNI_NONE, name: "Sample Cityless University", city: "" }]);
const ADMIN = oid();
fake.seed(coll("User"), [user(ADMIN, "admin", "Admin One")]);
const S = {};
const SPEC = {
  lahore: ["Lahore", UNI_NONE], lhr: ["lhr", null], uniLahore: ["", UNI_LHR], isb: ["Isb", UNI_LHR], uniIct: ["", UNI_ICT], karachi: ["Karachi", UNI_LHR],
  noCity: ["", UNI_NONE], noUni: ["", null], outside: ["Lahore", null], eventsOff: ["Lahore", null],
};
for (const [who, [city, university]] of Object.entries(SPEC)) {
  S[who] = oid();
  fake.seed(coll("User"), [user(S[who], "student", `Stu ${who}`, { city, university, pushTokens: pt() })]);
}
fake.seed(coll("EngagementProfile"), Object.values(S).map((u) => ({ _id: oid(), user: u, notifPrefs: String(u) === String(S.eventsOff) ? { events: false } : {}, push: {} })));
const WHO = Object.fromEntries(Object.entries(S).map(([w, id]) => [String(id), w]));
const PILOT = Object.keys(S).filter((w) => w !== "outside");

const logs = () => (fake.STORE.get(coll("PushLog")) || []).filter((l) => l.type === "new_event" || l.data?.eventId);
const reached = () => [...new Set(logs().map((l) => WHO[String(l.user)]).filter(Boolean))].sort();
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
let day = 0;
// a new day, fresh caps (the event push's own one-a-day rows stay: they are per day)
const fresh = () => {
  day += 1;
  NOW = RealDate.parse("2026-12-14T08:00:00.000Z") + day * 864e5;
  fake.STORE.set(coll("PushLog"), []);
  fake.STORE.set(coll("PushBudget"), []);
  for (const p of fake.STORE.get(coll("EngagementProfile"))) p.push = {};
};
const ev = (extra = {}) => {
  const e = { _id: oid(), title: "Campus fest", date: "20 Dec 2026", city: "Lahore", university: "", location: "Main hall", status: "approved", isExpired: false,
    audience: "public", audienceUniversity: null, startAt: new Date(NOW + 6 * 864e5), endAt: new Date(NOW + 6 * 864e5 + 3 * 3600e3), ...extra };
  fake.seed(EV, [e]);
  return e;
};
const settle = async (said, n) => { for (let i = 0; i < 300 && said.filter((s) => s.startsWith("[event-push]")).length <= n; i++) await new Promise((r) => setTimeout(r, 20)); await new Promise((r) => setTimeout(r, 50)); };

(async () => {
  const server = start();
  const said = [];
  const realLog = console.log;
  console.log = (...a) => { said.push(a.map(String).join(" ")); realLog(...a); };
  const lines = () => said.filter((s) => s.startsWith("[event-push]")).length;

  console.log("── flag set nowhere: no push at all");
  fresh();
  let e = ev();
  let r = await push.onLive(e._id);
  check("onLive: nothing (flag_off), no rows written", r.reason === "flag_off" && logs().length === 0 && !(fake.STORE.get(coll("EventNewPush")) || []).length);
  let res = await call("POST", "/api/events/create", { body: { title: "Admin event", organizer: "Sample Org", type: "Workshop", description: "x", city: "Lahore", date: "21 Dec 2026", location: "Hall" }, tok: tok(ADMIN, "admin") });
  await new Promise((r2) => setTimeout(r2, 100));
  check("the admin create route: the event is made, no push", res.status === 201 && logs().length === 0, String(res.status));

  console.log("── placePushEvents on by pilot ids (all but 'outside')");
  process.env.FLAG_PLACE_PUSH_EVENTS = `ids:${PILOT.map((w) => S[w]).join(",")}`;
  fresh();
  e = ev();
  r = await push.onLive(e._id);
  check("a Lahore event: own Lahore, 'lhr', a Lahore university, no city ×2; not Isb / ICT / Karachi; not 'outside' (no flag); not the 'events' switch off",
    r.scope === "city" && same(reached(), ["lahore", "lhr", "noCity", "noUni", "uniLahore"]), `${JSON.stringify(r)} ${reached().join(",")}`);
  const one = logs()[0] || {};
  check("the push: new_event, copy '<name>' / '<date> · <city>', a tap opens Events { openEventId }",
    one.type === "new_event" && /Campus fest/.test(one.title || "") && /20 Dec 2026 · Lahore/.test(one.body || "") && one.data?.route === "Events" && one.data?.params?.openEventId === String(e._id),
    JSON.stringify({ type: one.type, title: one.title, body: one.body, data: one.data }));
  check("…budget class 'relevant' (counted in the relevant budget, not broadcast)", (await reqS("./services/pushBudget").classify("new_event")) === "broadcast" && /budgetClass: "relevant"/.test(fs.readFileSync(path.join(SERVER, "services", "events", "newEventPush.js"), "utf8")));
  check("…the log line is counts only", said.some((s) => s === "[event-push] new event: scope=city students=6 sent=5 already_today=0"), said.filter((s) => s.startsWith("[event-push]")).join(" | "));

  r = await push.onLive(e._id);
  check("once per event: again later, nothing", r.reason === "already_pushed" && reached().length === 5);
  fresh();
  e = ev({ city: "", university: "Sample Capital University" });
  const [a, b] = await Promise.all([push.onLive(e._id), push.onLive(e._id)]);
  check("two calls at once: one send (an event with no city: its university's city, ICT = Islamabad)",
    [a.reason, b.reason].filter((x) => x === "already_pushed").length === 1 && same(reached(), ["isb", "noCity", "noUni", "uniIct"]), `${JSON.stringify(a)} ${JSON.stringify(b)} ${reached().join(",")}`);

  console.log("── one event push per student per day");
  const e2 = ev({ title: "Second fest", city: "" , university: "" });
  r = await push.onLive(e2._id);
  check("a second event the same day (no city: everyone): only the students without an event push today",
    same(reached(), ["isb", "karachi", "lahore", "lhr", "noCity", "noUni", "uniIct", "uniLahore"]) && logs().filter((l) => l.data?.eventId === String(e2._id)).length === 4, `${reached().join(",")} ${logs().filter((l) => l.data?.eventId === String(e2._id)).map((l) => WHO[String(l.user)]).join(",")}`);
  check("…counted in the log", said.some((s) => /scope=everyone students=9 sent=4 already_today=4$/.test(s)), said.filter((s) => s.startsWith("[event-push]")).slice(-1).join(""));

  console.log("── campus-only");
  fresh();
  e = ev({ title: "Capital night", city: "Lahore", audience: "university", audienceUniversity: UNI_LHR, audienceUniversityName: "Sample Lahore University" });
  r = await push.onLive(e._id);
  check("a campus-only event of the Lahore university: its students only (Isb and Karachi by own city too), not other Lahore students",
    r.scope === "campus" && same(reached(), ["isb", "karachi", "uniLahore"]), `${JSON.stringify(r)} ${reached().join(",")}`);

  console.log("── never for an event that isn't live");
  for (const [what, extra] of [["pending", { status: "pending" }], ["rejected", { status: "rejected" }], ["cancelled", { status: "cancelled" }], ["expired", { isExpired: true }],
    ["over", { startAt: new Date(NOW - 3 * 864e5), endAt: new Date(NOW - 2 * 864e5) }]]) {
    fresh();
    r = await push.onLive(ev(extra)._id);
    check(`${what}: nothing`, r.sent === 0 && logs().length === 0 && r.reason, JSON.stringify(r));
  }
  fresh();
  NOW += 13 * 3600e3; // 02:00 Karachi
  e = ev();
  r = await push.onLive(e._id);
  check("quiet hours: nobody now, held for the morning (no once-per-event claim yet)", r.reason === "deferred" && logs().length === 0 && !(fake.STORE.get(coll("EventNewPush")) || []).some((x) => String(x.event) === String(e._id)), JSON.stringify(r));
  const deferred = reqS("./services/push/deferred");
  const rows = () => fake.STORE.get(coll("DeferredPush")) || [];
  const rowOf = (id) => rows().find((x) => String(x.ref) === String(id));
  check("…one row: kind + id and a time only (no student)", rows().length === 1 && rowOf(e._id).kind === "new_event" && rowOf(e._id).status === "pending"
    && new RealDate(rowOf(e._id).dueAt).toISOString().endsWith("04:00:00.000Z") && !/user|student/i.test(Object.keys(rowOf(e._id)).join(",")), JSON.stringify(rowOf(e._id)));
  r = await push.onLive(e._id);
  check("…the same event again at night (duplicate): still one row", r.reason === "deferred" && rows().length === 1);
  const cancelledLater = ev({ title: "Cancelled later" });
  await push.onLive(cancelledLater._id);
  const overLater = ev({ title: "Over by morning", startAt: new Date(NOW - 3600e3), endAt: new Date(NOW + 3600e3) });
  await push.onLive(overLater._id);
  fake.STORE.get(EV).find((x) => String(x._id) === String(cancelledLater._id)).status = "cancelled";
  let t = await deferred.tick();
  check("the job at night: idle", t.idle === true && logs().length === 0);
  NOW = RealDate.parse(new RealDate(rowOf(e._id).dueAt).toISOString()) - 60e3; // 08:59
  t = await deferred.tick();
  check("08:59: still idle", t.idle === true && logs().length === 0);
  NOW += 4 * 60e3; // 09:03
  t = await deferred.tick();
  check("09:03: the held event goes once, to its place", same(reached(), ["lahore", "lhr", "noCity", "noUni", "uniLahore"]) && logs().filter((l) => l.data?.eventId === String(e._id)).length === 5 && rowOf(e._id).status === "sent", `${JSON.stringify(t)} ${reached().join(",")}`);
  check("…cancelled overnight: dropped, nothing sent", rowOf(cancelledLater._id).status === "dropped" && rowOf(cancelledLater._id).result.reason === "not_approved" && !logs().some((l) => l.data?.eventId === String(cancelledLater._id)));
  check("…over by morning: dropped", rowOf(overLater._id).status === "dropped" && rowOf(overLater._id).result.reason === "over");
  check("…the job's log lines are counts only", said.filter((x) => x.startsWith("[deferred-push]")).every((x) => /^\[deferred-push\] new_event: sent=\d+ total=\d+ reason=[a-z_-]+$/.test(x)), said.filter((x) => x.startsWith("[deferred-push]")).join(" | "));
  t = await deferred.tick();
  check("the next minute: nothing left (idle)", t.idle === true);
  // a runner stopped mid-send: the row stays "sending"; after its lock it is taken up again, and the event's own claim
  // stops a second send
  const row = rowOf(e._id); row.status = "sending"; row.lockedUntil = new Date(NOW + 60e3);
  t = await deferred.tick();
  check("restart: a row still locked by another runner is left alone", t.idle === true && rowOf(e._id).status === "sending");
  NOW += deferred.LOCK_MS + 120e3;
  const before = logs().length;
  t = await deferred.tick();
  check("restart: after its lock it is taken up again, and never sent twice (the once-per-event claim)", logs().length === before && rowOf(e._id).status === "dropped" && rowOf(e._id).result.reason === "already_pushed", JSON.stringify(rowOf(e._id)));

  console.log("── triggers");
  day += 1; // past the morning the held event was sent on
  fresh();
  let n = lines();
  res = await call("POST", "/api/events/create", { body: { title: "Route event", organizer: "Sample Org", type: "Workshop", description: "x", city: "lhr", date: "22 Dec 2026", location: "Hall" }, tok: tok(ADMIN, "admin") });
  await settle(said, n);
  check("the admin create route: the push goes (after the reply)", res.status === 201 && same(reached(), ["lahore", "lhr", "noCity", "noUni", "uniLahore"]), `${res.status} ${reached().join(",")}`);
  const created = res.json?._id || res.json?.event?._id;
  fresh();
  e = ev({ status: "pending", title: "Moderated" });
  n = lines();
  res = await call("PATCH", `/api/events/admin/moderate/${e._id}`, { body: { status: "approved" }, tok: tok(ADMIN, "admin") });
  await settle(said, n);
  check("moderated to approved: the push goes", res.status === 200 && reached().length === 5, `${res.status} ${reached().join(",")}`);
  fresh();
  await call("PATCH", `/api/events/admin/moderate/${e._id}`, { body: { status: "pending" }, tok: tok(ADMIN, "admin") });
  n = lines();
  await call("PATCH", `/api/events/admin/moderate/${e._id}`, { body: { status: "approved" }, tok: tok(ADMIN, "admin") });
  await settle(said, n);
  check("approved → pending → approved: never again", logs().length === 0);
  await call("PATCH", `/api/events/admin/moderate/${e._id}`, { body: { featured: true }, tok: tok(ADMIN, "admin") });
  await new Promise((r2) => setTimeout(r2, 100));
  check("moderating an approved event (featured): nothing", logs().length === 0);
  if (created) {
    await call("PUT", `/api/events/${created}`, { body: { title: "Route event (edited)" }, tok: tok(ADMIN, "admin") });
    await new Promise((r2) => setTimeout(r2, 100));
  }
  check("an edit (PUT): nothing", logs().length === 0);
  const pub = fs.readFileSync(path.join(SERVER, "services", "events", "organizerPublish.js"), "utf8");
  check("organizer publish: only the first publish (not a re-publish) triggers it", /if \(!republish\) require\("\.\/newEventPush"\)\.onLiveLater\(eventId\);/.test(pub));
  const csv = fs.readFileSync(path.join(SERVER, "services", "events", "csvImporter.js"), "utf8");
  check("CSV import: never an event push (owner)", !/newEventPush/.test(csv));
  const imp = reqS("./services/events/csvImporter");
  const fn = imp.importEvents || imp.importFromCsv || imp.importCsv || Object.values(imp).find((x) => typeof x === "function");
  check("…(the importer module has no push trigger at all)", typeof fn === "function" && !/newEventPush|onLive/.test(String(fn)));
  const upd = fs.readFileSync(path.join(SERVER, "routes", "event.routes.js"), "utf8");
  check("the event routes call it only from create and moderate", (upd.match(/newEventPush/g) || []).length === 2);

  check("no [event-push] line names a city, a student, an event or an id",
    !/Lahore|Karachi|Islamabad|Stu |fest|Moderated|[0-9a-f]{24}/i.test(said.filter((s) => s.startsWith("[event-push]")).join("\n")));
  delete process.env.FLAG_PLACE_PUSH_EVENTS;
  fresh();
  r = await push.onLive(ev()._id);
  check("flag removed: no push again", r.reason === "flag_off" && logs().length === 0);
  finish(server);
})().catch((e) => { console.log(`CRASH ${e.stack}`); process.exit(1); });
