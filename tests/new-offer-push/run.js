// The new-offer push (services/engagement/pushGateway.broadcastNewOffer):
//   payload: route OfferScreen, params { brand: { _id }, offerId }, offerId kept (the app's OfferScreen reads
//   params.brand); the type (new_offer), the pref (deals), the copy, the gateway's caps and quiet hours as before
//   only for an approved brand: an offer from a pending / rejected / draft brand, or with no brand, sends nothing
//   once per brand per 7 days: a new offer inside 7 days of the brand's last push sends nothing; after 7 days it does;
//   a send that reached nobody (quiet hours) gives the window back
//   an admin approving a brand that already has an active offer: the push goes then, once per brand (approving it
//   again later sends nothing); a brand approved with no offer: nothing
//   newOfferPushV2 (per brand) on: only students in the brand's city and its active branches' cities; online-only or
//   no city: everyone; off: everyone
//   the win-back "exclusive offer" (inactivity.js, pushCopyV2): the same params; an offer without a brand sends nothing
//   results and logs: counts only
//   node tests/new-offer-push/run.js [serverDir]
const path = require("path");

// a frozen clock (13:00 Karachi): the test moves it day by day (one marketing push a day per student)
const RealDate = Date;
let NOW = RealDate.parse("2026-12-14T08:00:00.000Z");
global.Date = class Date extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(NOW); }
  static now() { return NOW; }
};
const DAY = 864e5;
const at = (iso) => { NOW = RealDate.parse(iso); };

const h = require(path.join(__dirname, "..", "hiring-fixes", "harness"))(process.argv[2], {
  extraRoutes: [["/api/brand-approval", "./routes/brandApproval.routes"]],
});
const { reqS, call, check, oid, user, fake, coll, start, finish } = h;
const token = (id, role) => reqS("jsonwebtoken").sign({ id: String(id), role }, "test-only");
const { Expo } = reqS("expo-server-sdk");
Expo.isExpoPushToken = (t) => typeof t === "string" && t.startsWith("ExponentPushToken[");
const gateway = reqS("./services/engagement/pushGateway");

const D14 = "d14cdf3a-2494-4d4f-bee0-90f862bf3389";
let k = 0;
const pt = () => [{ token: `ExponentPushToken[t${++k}]`, platform: "android", channels: "snd_v2", projectId: D14 }];
const ADMIN = oid();
const BRAND = oid(); const PENDING = oid(); const LATE = oid(); const NOOFFER = oid(); const ONLINE = oid(); const NOCITY = oid();
const LAHORE = [oid(), oid()]; const MULTAN = [oid()]; const KARACHI = [oid(), oid()]; const DEALS_OFF = oid(); const NOPHONE = oid(); const AWAY = oid();
const brand = (id, name, extra = {}) => user(id, "brand", name, { brandName: name, brandApprovalStatus: "approved", city: "Lahore", isInStore: true, isOnline: false, ...extra });
fake.seed(coll("User"), [
  user(ADMIN, "admin", "Admin One"),
  brand(BRAND, "Sample Cafe"),
  brand(PENDING, "Pending Cafe", { brandApprovalStatus: "pending" }),
  brand(LATE, "Late Cafe", { brandApprovalStatus: "pending" }),
  brand(NOOFFER, "Empty Cafe", { brandApprovalStatus: "pending" }),
  brand(ONLINE, "Web Shop", { isOnline: true, isInStore: false }),
  brand(NOCITY, "Nowhere Cafe", { city: "" }),
  ...LAHORE.map((id, i) => user(id, "student", `Stu Lahore ${i}`, { city: "Lahore", pushTokens: pt() })),
  ...MULTAN.map((id, i) => user(id, "student", `Stu Multan ${i}`, { city: "multan", pushTokens: pt() })),
  ...KARACHI.map((id, i) => user(id, "student", `Stu Karachi ${i}`, { city: "Karachi", pushTokens: pt() })),
  user(DEALS_OFF, "student", "Stu Dealsoff", { city: "Lahore", pushTokens: pt() }),
  user(NOPHONE, "student", "Stu Nophone", { city: "Lahore", pushTokens: [] }),
  user(AWAY, "traveler", "Stu Away", { pushTokens: pt() }), // not a student: no new-offer push; the win-back below
]);
fake.seed(coll("Branch"), [
  { _id: oid(), brand: BRAND, name: "Multan branch", city: "Multan", isActive: true },
  { _id: oid(), brand: BRAND, name: "Closed branch", city: "Quetta", isActive: false },
]);
const students = [...LAHORE, ...MULTAN, ...KARACHI, DEALS_OFF, NOPHONE, AWAY];
fake.seed(coll("EngagementProfile"), students.map((u) => ({ _id: oid(), user: u, notifPrefs: String(u) === String(DEALS_OFF) ? { deals: false } : {}, push: {} })));
const logs = () => fake.STORE.get(coll("PushLog")) || [];
const rows = () => fake.STORE.get(coll("BrandOfferPush")) || [];
const offer = (brandId, extra = {}) => ({ _id: oid(), brand: brandId, discountPercentage: 20, status: "active", title: "deal", createdAt: new Date(), ...extra });
// the next day, nothing sent yet (the gateway allows one marketing push a day, two a week)
let day = 0;
const nextDay = () => {
  day += 1;
  at(new RealDate(RealDate.parse("2026-12-14T08:00:00.000Z") + day * DAY).toISOString());
  fake.STORE.set(coll("PushLog"), []);
  for (const p of fake.STORE.get(coll("EngagementProfile"))) p.push = {};
};
const stuLogs = () => logs().filter((l) => students.some((u) => String(u) === String(l.user)));
const settle = async (said, before) => { for (let i = 0; i < 100; i++) { if (said.filter((x) => /\[brand-approval\] new-offer push/.test(x)).length > before) break; await new Promise((d) => setTimeout(d, 30)); } await new Promise((d) => setTimeout(d, 100)); };
const approvals = (said) => said.filter((x) => /\[brand-approval\] new-offer push/.test(x)).length;
const reached = () => new Set(logs().map((l) => String(l.user)));
const PERSONAL = /Stu |Admin One|@test\.local|03001234567|ExponentPushToken/;

(async () => {
  const server = start();
  const said = [];
  const realLog = console.log;
  console.log = (...a) => { said.push(a.map(String).join(" ")); realLog(...a); };

  console.log("── payload (flag off: everyone)");
  const O1 = offer(BRAND);
  let r = await gateway.broadcastNewOffer(O1);
  let L = logs();
  check("an approved brand: sent to the students with a phone and deals on (5 of 7)", r.sent === 5 && r.total === 6 && r.scope === "everyone" && L.length === 5, JSON.stringify(r));
  check("route OfferScreen, params { brand: { _id }, offerId }, offerId at the top level", L.every((l) => l.data.route === "OfferScreen" && l.data.params.brand?._id === String(BRAND) && Object.keys(l.data.params.brand).length === 1 && l.data.params.offerId === String(O1._id) && l.data.offerId === String(O1._id)), JSON.stringify(L[0]?.data));
  check("type new_offer, the copy names the brand (unchanged)", L.every((l) => l.type === "new_offer" && /Sample Cafe/.test(l.body)), L[0]?.body);
  check("the brand's push is recorded (date and offer only)", rows().length === 1 && String(rows()[0].lastOffer) === String(O1._id) && +rows()[0].lastAt === NOW);
  check("the result is counts only", !PERSONAL.test(JSON.stringify(r)) && !students.some((u) => JSON.stringify(r).includes(String(u))));

  console.log("── only approved brands");
  nextDay();
  r = await gateway.broadcastNewOffer(offer(PENDING));
  check("a pending brand's offer: nothing sent, nothing recorded", r.sent === 0 && r.reason === "brand_not_approved" && logs().length === 0 && !rows().some((x) => String(x.brand) === String(PENDING)), JSON.stringify(r));
  for (const st of ["rejected", "draft"]) {
    fake.STORE.get(coll("User")).find((u) => String(u._id) === String(PENDING)).brandApprovalStatus = st;
    r = await gateway.broadcastNewOffer(offer(PENDING));
    check(`a ${st} brand: nothing`, r.sent === 0 && r.reason === "brand_not_approved" && logs().length === 0);
  }
  r = await gateway.broadcastNewOffer(offer(null));
  check("an offer with no brand: nothing", r.sent === 0 && r.reason === "no_brand" && logs().length === 0);

  console.log("── once per brand per 7 days");
  r = await gateway.broadcastNewOffer(offer(BRAND));
  check("a new offer a day later: nothing (pushed in the last 7 days)", r.sent === 0 && r.reason === "brand_pushed_recently" && logs().length === 0, JSON.stringify(r));
  at(new RealDate(RealDate.parse("2026-12-14T08:00:00.000Z") + 7 * DAY - 60e3).toISOString());
  r = await gateway.broadcastNewOffer(offer(BRAND));
  check("a minute short of 7 days: still nothing", r.sent === 0 && r.reason === "brand_pushed_recently");
  day = 7; nextDay(); day = 7; at("2026-12-21T08:00:00.000Z");
  const O2 = offer(BRAND);
  r = await gateway.broadcastNewOffer(O2);
  check("7 days later: sent again, the window starts again", r.sent === 5 && String(rows().find((x) => String(x.brand) === String(BRAND)).lastOffer) === String(O2._id), JSON.stringify(r));
  const [a, b] = await Promise.all([gateway.broadcastNewOffer(offer(ONLINE)), gateway.broadcastNewOffer(offer(ONLINE))]);
  check("two offers from one brand at the same moment: only one goes out", [a, b].filter((x) => x.reason === "brand_pushed_recently").length === 1, JSON.stringify([a.reason, b.reason]));

  console.log("── quiet hours: nobody reached gives the window back");
  nextDay();
  at("2026-12-22T18:30:00.000Z"); // 23:30 Karachi
  r = await gateway.broadcastNewOffer(offer(NOCITY));
  check("23:30 Karachi: nobody gets it (the gateway's quiet hours, unchanged)", r.sent === 0 && logs().length === 0, JSON.stringify(r));
  at("2026-12-23T08:00:00.000Z");
  r = await gateway.broadcastNewOffer(offer(NOCITY));
  check("…so the next offer the next day still goes out", r.sent === 5, JSON.stringify(r));

  console.log("── an admin approves a brand with an active offer");
  nextDay(); at("2026-12-24T08:00:00.000Z");
  fake.seed(coll("Offer"), [offer(LATE), offer(LATE, { status: "archived", createdAt: new Date(NOW + 1000) })]);
  const T = token(ADMIN, "admin");
  let n0 = approvals(said);
  let res = await call("PUT", `/api/brand-approval/${LATE}/status`, { tok: T, body: { status: "approved" } });
  await settle(said, n0); n0 = approvals(said);
  const lateOffer = fake.STORE.get(coll("Offer")).find((o) => String(o.brand) === String(LATE) && o.status === "active");
  check("approved: the push goes for its active offer (not the archived one)", res.status === 200 && stuLogs().length === 5 && stuLogs().every((l) => l.data.offerId === String(lateOffer._id) && l.data.params.brand._id === String(LATE)), `${res.status} ${stuLogs().length}`);
  check("…recorded as the approval push", rows().some((x) => String(x.brand) === String(LATE) && x.approvalAt));
  check("…the log says counts only", said.some((x) => /\[brand-approval\] new-offer push: \{"sent":5,"total":6/.test(x)) && !said.some((x) => /brand-approval/.test(x) && PERSONAL.test(x)), said.filter((x) => /brand-approval/.test(x)).join(" | "));
  nextDay(); day = 0; at("2027-01-05T08:00:00.000Z"); // past the 7 days
  await call("PUT", `/api/brand-approval/${LATE}/status`, { tok: T, body: { status: "pending" } });
  res = await call("PUT", `/api/brand-approval/${LATE}/status`, { tok: T, body: { status: "approved" } });
  await settle(said, n0); n0 = approvals(said);
  check("approved again later: nothing (the approval push is once per brand)", res.status === 200 && stuLogs().length === 0 && said.some((x) => /"reason":"approval_push_done"/.test(x)), String(stuLogs().length));
  res = await call("PUT", `/api/brand-approval/${NOOFFER}/status`, { tok: T, body: { status: "approved" } });
  await settle(said, n0); n0 = approvals(said);
  check("a brand approved with no offer: nothing", res.status === 200 && stuLogs().length === 0);
  res = await call("PUT", `/api/brand-approval/${LATE}/status`, { tok: T, body: { status: "approved" } });
  await settle(said, n0); n0 = approvals(said);
  check("approving a brand that is already approved: nothing", stuLogs().length === 0);

  console.log("── newOfferPushV2: the brand's cities");
  for (const x of rows()) x.lastAt = null; // a fresh week for every brand
  nextDay(); at("2027-01-06T08:00:00.000Z");
  process.env.FLAG_NEW_OFFER_PUSH_V2 = `ids:${BRAND},${ONLINE},${NOCITY}`;
  r = await gateway.broadcastNewOffer(offer(BRAND));
  let got = reached();
  check("on: students in the brand's city (Lahore) and its active branch's (Multan, any case); not Karachi, not the closed branch's", r.scope === "city" && r.sent === 3 && LAHORE.every((x) => got.has(String(x))) && got.has(String(MULTAN[0])) && !KARACHI.some((x) => got.has(String(x))), JSON.stringify(r));
  check("…the same payload", logs().every((l) => l.data.route === "OfferScreen" && l.data.params.brand._id === String(BRAND)));
  nextDay();
  r = await gateway.broadcastNewOffer(offer(ONLINE));
  check("an online-only brand: everyone", r.scope === "everyone" && r.sent === 5, JSON.stringify(r));
  nextDay();
  r = await gateway.broadcastNewOffer(offer(NOCITY));
  check("a brand with no city and no branches: everyone", r.scope === "everyone" && r.sent === 5, JSON.stringify(r));
  nextDay();
  fake.STORE.get(coll("User")).find((u) => String(u._id) === String(PENDING)).brandApprovalStatus = "approved";
  r = await gateway.broadcastNewOffer(offer(PENDING));
  check("a brand outside the flag's ids: everyone, as before", r.scope === "everyone" && r.sent === 5, JSON.stringify(r));
  delete process.env.FLAG_NEW_OFFER_PUSH_V2;

  console.log("── win-back: exclusive offer");
  process.env.FLAG_PUSH_COPY_V2 = "on";
  const inactivity = reqS("./services/engagement/inactivity");
  const BEST = oid();
  fake.STORE.set(coll("Offer"), [{ _id: BEST, brand: BRAND, discountPercentage: 40, status: "active", title: "big one", createdAt: new Date() }]);
  nextDay();
  let w = await inactivity.sendWinBack(AWAY, 20);
  let wl = logs()[0];
  check("route OfferScreen, params { brand: { _id }, offerId }, offerId kept", wl && w.sent === true && wl.data.route === "OfferScreen" && wl.data.params.brand?._id === String(BRAND) && wl.data.params.offerId === String(BEST) && wl.data.offerId === String(BEST), JSON.stringify(w) + JSON.stringify(wl?.data));
  check("…the copy names the real brand and discount (unchanged)", /Sample Cafe: 40% off/.test(wl?.body), wl?.body);
  fake.STORE.set(coll("Offer"), [{ _id: oid(), discountPercentage: 50, status: "active", title: "no brand", createdAt: new Date() }]);
  nextDay();
  w = await inactivity.sendWinBack(AWAY, 20);
  check("an offer without a brand: nothing sent (its copy needs the real brand; as before)", w.sent === false && w.reason === "no_specific_copy" && logs().length === 0, JSON.stringify(w));

  console.log = realLog;
  finish(server);
})().catch((e) => { console.error("CRASH", e); process.exit(1); });
