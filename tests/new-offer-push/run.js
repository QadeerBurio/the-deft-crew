// The new-offer push (services/engagement/pushGateway.broadcastNewOffer, sent when a brand adds an offer): a tap opens
// the brand. The app's OfferScreen reads params.brand and fetches it from its _id (as the daily drop and loyalty
// pushes send it); before, it got only { offerId }, which it doesn't read: an empty screen.
//   payload: route OfferScreen, params { brand: { _id }, offerId }, offerId (kept); an offer without a brand → Brands
//   unchanged: the type (new_offer), the pref (deals), the copy, who gets it
//   the win-back "exclusive offer" (services/engagement/inactivity.js, pushCopyV2): the same params; its copy needs the
//   offer's real brand, so an offer without one sends nothing (as before)
//   node tests/new-offer-push/run.js [serverDir]
const path = require("path");

// 13:00 Karachi on a Monday: outside quiet hours
const RealDate = Date;
let NOW = RealDate.parse("2026-12-14T08:00:00.000Z");
global.Date = class Date extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(NOW); }
  static now() { return NOW; }
};

const h = require(path.join(__dirname, "..", "hiring-fixes", "harness"))(process.argv[2], {});
const { reqS, check, oid, user, fake, coll } = h;
const { Expo } = reqS("expo-server-sdk");
Expo.isExpoPushToken = (t) => typeof t === "string" && t.startsWith("ExponentPushToken[");
const gateway = reqS("./services/engagement/pushGateway");

const D14 = "d14cdf3a-2494-4d4f-bee0-90f862bf3389";
const pt = (k) => [{ token: `ExponentPushToken[${k}]`, platform: "android", channels: "snd_v2", projectId: D14 }];
const BRAND = oid(); const S1 = oid(); const S2 = oid(); const S3 = oid(); const DEALS_OFF = oid(); const AWAY = oid();
fake.seed(coll("User"), [
  user(BRAND, "brand", "Sample Cafe", { brandName: "Sample Cafe" }),
  user(S1, "student", "Stu One", { pushTokens: pt("s1") }),
  user(S2, "student", "Stu Two", { pushTokens: pt("s2") }),
  user(S3, "student", "Stu Three", { pushTokens: [] }),
  user(DEALS_OFF, "student", "Stu Four", { pushTokens: pt("s4") }),
  user(AWAY, "student", "Stu Away", { pushTokens: pt("s5"), role: "traveler" }), // not a student: no new-offer push; the win-back below
]);
fake.seed(coll("EngagementProfile"), [S1, S2, S3, DEALS_OFF, AWAY].map((u) => ({ _id: oid(), user: u, notifPrefs: String(u) === String(DEALS_OFF) ? { deals: false } : {}, push: {} })));
const logs = () => fake.STORE.get(coll("PushLog")) || [];

(async () => {
  const OFFER = oid();
  const r = await gateway.broadcastNewOffer({ _id: OFFER, brand: BRAND, discountPercentage: 20 });
  const L = logs();
  check("sent to the students with a phone and deals on (2 of 4)", r.sent === 2 && r.total === 3 && L.length === 2, JSON.stringify(r));
  check("route OfferScreen, params { brand: { _id: the brand }, offerId }", L.every((l) => l.data.route === "OfferScreen" && l.data.params.brand?._id === String(BRAND) && Object.keys(l.data.params.brand).length === 1 && l.data.params.offerId === String(OFFER)), JSON.stringify(L[0]?.data));
  check("offerId kept at the top level", L.every((l) => l.data.offerId === String(OFFER)));
  check("type new_offer, the copy names the brand", L.every((l) => l.type === "new_offer" && /Sample Cafe/.test(l.body)), L[0]?.body);

  const NOBRAND = oid();
  fake.STORE.set(coll("PushLog"), []);
  // the next day (one marketing push a day)
  NOW = RealDate.parse("2026-12-15T08:00:00.000Z");
  const r2 = await gateway.broadcastNewOffer({ _id: NOBRAND, discountPercentage: 10 });
  const L2 = logs();
  check("an offer without a brand: the brands list (Brands, { offerId })", r2.sent === 2 && L2.every((l) => l.data.route === "Brands" && l.data.params.offerId === String(NOBRAND) && !l.data.params.brand), JSON.stringify(L2[0]?.data));

  console.log("── win-back: exclusive offer");
  process.env.FLAG_PUSH_COPY_V2 = "on";
  const inactivity = reqS("./services/engagement/inactivity");
  const BEST = oid();
  fake.seed(coll("Offer"), [{ _id: BEST, brand: BRAND, discountPercentage: 40, status: "active", title: "big one", createdAt: new Date() }]);
  NOW = RealDate.parse("2026-12-16T08:00:00.000Z");
  fake.STORE.set(coll("PushLog"), []);
  let w = await inactivity.sendWinBack(AWAY, 20);
  let wl = logs()[0];
  check("route OfferScreen, params { brand: { _id }, offerId }, offerId kept", wl && w.sent === true && wl.data.route === "OfferScreen" && wl.data.params.brand?._id === String(BRAND) && wl.data.params.offerId === String(BEST) && wl.data.offerId === String(BEST), JSON.stringify(w) + JSON.stringify(wl?.data));
  check("…the copy names the real brand and discount (unchanged)", /Sample Cafe: 40% off/.test(wl?.body), wl?.body);
  fake.STORE.set(coll("Offer"), [{ _id: oid(), discountPercentage: 50, status: "active", title: "no brand", createdAt: new Date() }]);
  NOW = RealDate.parse("2026-12-17T08:00:00.000Z");
  fake.STORE.set(coll("PushLog"), []);
  w = await inactivity.sendWinBack(AWAY, 20);
  check("an offer without a brand: nothing sent (its copy needs the real brand; as before)", w.sent === false && w.reason === "no_specific_copy" && logs().length === 0, JSON.stringify(w));

  h.finish({ close() {} });
})().catch((e) => { console.error("CRASH", e); process.exit(1); });
