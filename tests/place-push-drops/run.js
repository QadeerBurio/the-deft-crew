// Push targeting phase 3, branch 3: the daily drop by place (flag placePushDrops, per student, default off) and the
// new-offer push on the effective city (newOfferPushV2, per brand).
//   flag set nowhere: every drop goes to everyone, nothing extra is read or logged
//   flag on by pilot ids: a pilot student gets a drop only when their effective city (own → university → none) is the
//   drop's place: an offer → the brand's city and its active branches' (an online-only brand: everyone); an event →
//   its city, else its university's city; a job → its city (citySlug, else the one city its location names), Remote:
//   everyone; a poll (or no content): everyone. Aliases match ("lhr", "Isb"); students with no city are never left
//   out; students outside the pilot get every drop as before. Both paths: the 19:00 cron and "publish now".
//   logs: counts only (no city, no id, no name)
//   newOfferPushV2 on for a brand: students whose effective city is the brand's (aliases, university city), plus the
//   students with no city; not the other cities
//   node tests/place-push-drops/run.js [serverDir]
const path = require("path");
const Module = require("module");

// a frozen clock (13:00 Karachi); each scenario moves it a day on
const RealDate = Date;
let NOW = RealDate.parse("2026-12-14T08:00:00.000Z");
global.Date = class Date extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(NOW); }
  static now() { return NOW; }
};
const at = (iso) => { NOW = RealDate.parse(iso); };

const h = require(path.join(__dirname, "..", "hiring-fixes", "harness"))(process.argv[2]);
const { reqS, check, oid, user, fake, coll, start, finish } = h;
// the scheduler's jobs are collected and called by hand
const crons = [];
const load = Module._load;
Module._load = function (request, ...rest) {
  if (request === "node-cron") return { schedule: (expr, fn) => { crons.push({ expr, fn }); return { stop() {} }; } };
  return load.call(this, request, ...rest);
};
const { Expo } = reqS("expo-server-sdk");
Expo.isExpoPushToken = (t) => typeof t === "string" && t.startsWith("ExponentPushToken[");
const gateway = reqS("./services/engagement/pushGateway");

const D14 = "d14cdf3a-2494-4d4f-bee0-90f862bf3389";
let k = 0;
const pt = () => [{ token: `ExponentPushToken[t${++k}]`, platform: "android", channels: "snd_v2", projectId: D14 }];
const UNI_LHR = oid(); const UNI_ICT = oid(); const UNI_NONE = oid();
fake.seed(coll("University"), [{ _id: UNI_LHR, name: "Sample Lahore University", city: "Lahore" },
  { _id: UNI_ICT, name: "Sample Capital University", city: "ICT" }, { _id: UNI_NONE, name: "Sample Cityless University", city: "" }]);

// students: S.<who>; "outside" is not in the pilot
const S = {};
const SPEC = {
  lahore: ["Lahore", UNI_NONE], lhr: ["lhr", null], uniLahore: ["", UNI_LHR], multan: ["multan", null], isb: ["Isb", null], uniIct: ["", UNI_ICT],
  karachi: ["Karachi, Sindh", UNI_LHR], noCity: ["", UNI_NONE], noUni: ["", null], outside: ["Karachi", null],
};
for (const [who, [city, university]] of Object.entries(SPEC)) {
  S[who] = oid();
  fake.seed(coll("User"), [user(S[who], "student", `Stu ${who}`, { city, university, pushTokens: pt() })]);
}
fake.seed(coll("EngagementProfile"), Object.values(S).map((u) => ({ _id: oid(), user: u, notifPrefs: {}, push: {} })));
const WHO = Object.fromEntries(Object.entries(S).map(([w, id]) => [String(id), w]));
const ALL = Object.keys(S).sort();

const BRAND = oid(); const ONLINE = oid();
fake.seed(coll("User"), [
  user(BRAND, "brand", "Sample Cafe", { brandName: "Sample Cafe", brandApprovalStatus: "approved", city: "Lahore", isInStore: true, isOnline: false }),
  user(ONLINE, "brand", "Web Shop", { brandName: "Web Shop", brandApprovalStatus: "approved", city: "Lahore", isInStore: false, isOnline: true }),
]);
fake.seed(coll("Branch"), [{ _id: oid(), brand: BRAND, name: "Multan", city: "Multan", isActive: true }, { _id: oid(), brand: BRAND, name: "Closed", city: "Quetta", isActive: false }]);
const OFFER = oid(); const OFFER_ONLINE = oid();
fake.seed(coll("Offer"), [{ _id: OFFER, brand: BRAND, title: "20% off", discountPercentage: 20, status: "active", category: "Food" },
  { _id: OFFER_ONLINE, brand: ONLINE, title: "10% off", discountPercentage: 10, status: "active", category: "Food" }]);
const EVENT = oid(); const EVENT_CITY = oid();
fake.seed(reqS("./models/Event").Event.collection.collectionName, [{ _id: EVENT, title: "Capital fest", city: "", university: "sample capital university", status: "approved" },
  { _id: EVENT_CITY, title: "Multan meetup", city: "Multan", university: "Sample Lahore University", status: "approved" }]);
const JOB = oid(); const JOB_REMOTE = oid(); const JOB_SLUG = oid();
fake.seed(coll("Job"), [{ _id: JOB, title: "Intern", location: "Karachi, Sindh", locationType: "On-site", active: true },
  { _id: JOB_REMOTE, title: "Remote intern", location: "Remote", locationType: "Remote", active: true },
  { _id: JOB_SLUG, title: "Hybrid intern", location: "Office near the canal", citySlug: "lahore", locationType: "Hybrid", active: true }]);

const logs = () => fake.STORE.get(coll("PushLog")) || [];
const reached = () => [...new Set(logs().filter((l) => WHO[String(l.user)]).map((l) => WHO[String(l.user)]))].sort();
let day = 0;
const fresh = () => {
  day += 1;
  at(new RealDate(RealDate.parse("2026-12-14T08:00:00.000Z") + day * 864e5).toISOString());
  fake.STORE.set(coll("PushLog"), []);
  for (const p of fake.STORE.get(coll("EngagementProfile"))) p.push = {};
};
const dayKey = () => reqS("./utils/karachiTime").dayKey();
let n = 0;
const drop = (type, contentRef, key = null) => {
  const d = { _id: oid(), dayKey: key || `2027-01-${String(++n).padStart(2, "0")}`, type, title: `${type} drop`, status: "scheduled", contentRef, action: { kind: "react", options: [] } };
  fake.seed(coll("DailyDrop"), [d]);
  return d;
};
const without = (...out) => ALL.filter((w) => !out.includes(w));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

(async () => {
  const server = start();
  const said = [];
  const realLog = console.log;
  console.log = (...a) => { said.push(a.map(String).join(" ")); realLog(...a); };
  reqS("./services/engagement/schedular").start();
  const cron = crons.find((c) => c.expr === "0 19 * * *").fn;

  console.log("── flag set nowhere: exactly as before");
  fresh();
  await gateway.sendDailyDropPush(drop("brand", { kind: "offer", id: OFFER }));
  check("an offer drop: every student", same(reached(), ALL), reached().join(","));
  check("…nothing logged about a place", !said.some((x) => x.startsWith("[place]")));

  console.log("── placePushDrops on by pilot ids (every student but 'outside')");
  process.env.FLAG_PLACE_PUSH_DROPS = `ids:${ALL.filter((w) => w !== "outside").map((w) => S[w]).join(",")}`;
  fresh();
  await gateway.sendDailyDropPush(drop("brand", { kind: "offer", id: OFFER }));
  check("offer (Lahore + its active Multan branch): own Lahore, 'lhr', a Lahore university, Multan, no city; not Isb / Karachi; 'outside' (no flag) still",
    same(reached(), without("isb", "uniIct", "karachi")), reached().join(","));
  check("…the closed Quetta branch adds nothing; the log is counts only",
    said.some((x) => x === "[place] drop_publish_now: place=brand cities=2 pilot=9 skipped=3"), said.filter((x) => x.startsWith("[place]")).join(" | "));
  fresh();
  await gateway.sendDailyDropPush(drop("brand", { kind: "brand", id: ONLINE }));
  check("an online-only brand: everyone", same(reached(), ALL), reached().join(","));
  fresh();
  await gateway.sendDailyDropPush(drop("event", { kind: "event", id: EVENT }));
  check("an event with no city: its university's city (ICT = Islamabad): 'Isb', the ICT university's student, no city, 'outside'",
    same(reached(), ["isb", "noCity", "noUni", "outside", "uniIct"]), reached().join(","));
  fresh();
  await gateway.sendDailyDropPush(drop("event", { kind: "event", id: EVENT_CITY }));
  check("an event with a city: its city (Multan), not its university's (Lahore)", same(reached(), ["multan", "noCity", "noUni", "outside"]), reached().join(","));
  fresh();
  await gateway.sendDailyDropPush(drop("internship", { kind: "job", id: JOB }));
  check("an on-site job in 'Karachi, Sindh': Karachi (own city over a Lahore university), no city, 'outside'", same(reached(), ["karachi", "noCity", "noUni", "outside"]), reached().join(","));
  fresh();
  await gateway.sendDailyDropPush(drop("internship", { kind: "job", id: JOB_SLUG }));
  check("a hybrid job with citySlug lahore: the Lahore students", same(reached(), ["lahore", "lhr", "noCity", "noUni", "outside", "uniLahore"]), reached().join(","));
  fresh();
  await gateway.sendDailyDropPush(drop("internship", { kind: "job", id: JOB_REMOTE }));
  check("a remote job: everyone", same(reached(), ALL), reached().join(","));
  fresh();
  await gateway.sendDailyDropPush(drop("poll", { kind: null, id: null }));
  check("a poll: everyone", same(reached(), ALL), reached().join(","));
  fresh();
  await gateway.sendDailyDropPush(drop("brand", { kind: "offer", id: oid() }));
  check("an offer that no longer exists: everyone (as before)", same(reached(), ALL), reached().join(","));

  console.log("── the 19:00 cron");
  fresh();
  at(new RealDate(NOW + 6 * 3600e3).toISOString()); // 19:00 Karachi
  drop("event", { kind: "event", id: EVENT }, dayKey());
  await cron();
  check("the cron: the same place rule (the ICT event)", same(reached(), ["isb", "noCity", "noUni", "outside", "uniIct"]), reached().join(","));
  check("…its log line is counts only", said.some((x) => /^\[place\] drop_publish: place=event cities=1 pilot=9 skipped=5$/.test(x)), said.filter((x) => x.startsWith("[place]")).join(" | "));
  const placeLines = said.filter((x) => x.startsWith("[place]")).join("\n");
  check("no [place] log line names a city, a student or an id", !/Lahore|Multan|Islamabad|Karachi|Stu |[0-9a-f]{24}/i.test(placeLines));
  delete process.env.FLAG_PLACE_PUSH_DROPS;
  fresh();
  await gateway.sendDailyDropPush(drop("event", { kind: "event", id: EVENT }));
  check("flag removed again: everyone", same(reached(), ALL), reached().join(","));

  console.log("── newOfferPushV2: the effective city");
  process.env.FLAG_NEW_OFFER_PUSH_V2 = `ids:${BRAND}`;
  fresh();
  let r = await gateway.broadcastNewOffer({ _id: oid(), brand: BRAND, discountPercentage: 20 });
  check("brand in Lahore + Multan: own Lahore, 'lhr', a Lahore university, Multan and both no-city students; not Isb, ICT or Karachi",
    r.scope === "city" && same(reached(), ["lahore", "lhr", "multan", "noCity", "noUni", "uniLahore"]), `${JSON.stringify(r)} ${reached().join(",")}`);
  fresh();
  r = await gateway.broadcastNewOffer({ _id: oid(), brand: ONLINE, discountPercentage: 10 });
  check("a brand outside the ids (online-only too): everyone", r.scope === "everyone" && same(reached(), ALL), reached().join(","));
  delete process.env.FLAG_NEW_OFFER_PUSH_V2;

  finish(server);
})().catch((e) => { console.log(`CRASH ${e.stack}`); process.exit(1); });
