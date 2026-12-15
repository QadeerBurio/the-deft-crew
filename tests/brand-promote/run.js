// Push targeting phase 3, branch 7: "promote my offer" (flag brandPromoteV1, per brand, default off).
//   flag off for the brand: every /api/brand/promote route 404 (as if absent); a student / admin: 404 too
//   options: cities (from the university list) and approved universities; the brand's active offers; when it may ask
//   live count: counts only, under 50 → "under 50" (no number)
//   create: approved brand + its own active offer only; at least one city or university; a date from tomorrow,
//   within 30 days; the fixed template (no text from the brand); one request per 14 days (two at once: one)
//   admin (push targeting on): the request is listed as "brand request"; only push.approve may edit / approve /
//   decline; decline needs a reason (the brand sees it); approve = a normal PushCampaign (source "brand_request",
//   category dealsNearMe, the brand's OfferScreen, scheduled at 12:00 Karachi on the date) that the job sends
//   results to the brand: sent, opened, claims of that offer within 72 h; under 50 sent: hidden
//   no response to a brand carries a student's name, e-mail, phone or id
//   node tests/brand-promote/run.js [serverDir]
const path = require("path");
const RealDate = Date;
let NOW = RealDate.parse("2026-12-14T08:00:00.000Z"); // 13:00 Karachi
global.Date = class Date extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(NOW); }
  static now() { return NOW; }
};
const h = require(path.join(__dirname, "..", "hiring-fixes", "harness"))(process.argv[2], {
  extraRoutes: [["/api/brand/promote", "./routes/brandPromote.routes"], ["/api/admin/push", "./routes/adminPush.routes"]],
});
const { reqS, call, check, oid, user, fake, coll, start, finish } = h;
const jwt = reqS("jsonwebtoken");
const tok = (id, role) => jwt.sign({ id: String(id), role }, "test-only");
const { Expo } = reqS("expo-server-sdk");
Expo.isExpoPushToken = (t) => typeof t === "string" && t.startsWith("ExponentPushToken[");
const D14 = "d14cdf3a-2494-4d4f-bee0-90f862bf3389";
let k = 0;
const pt = () => [{ token: `ExponentPushToken[b${++k}]`, platform: "android", channels: "snd_v2", projectId: D14 }];

const UNI_A = oid(); const UNI_B = oid(); const UNI_HIDDEN = oid();
fake.seed(coll("University"), [{ _id: UNI_A, name: "Sample Lahore University", city: "Lahore", status: "approved" },
  { _id: UNI_B, name: "Sample Capital University", city: "ICT", status: "approved" }, { _id: UNI_HIDDEN, name: "Hidden University", city: "Quetta", status: "hidden" }]);
const SUPER = oid(); const MEMBER = oid();
process.env.SUPER_ADMIN_IDS = String(SUPER);
const BRAND = oid(); const RACE = oid(); const PENDING = oid(); const OFF = oid(); const NOOFFER = oid();
const brand = (id, name, extra = {}) => user(id, "brand", name, { brandName: name, brandApprovalStatus: "approved", city: "Lahore", ...extra });
fake.seed(coll("User"), [
  user(SUPER, "admin", "Super One"),
  user(MEMBER, "admin", "Member One", { adminAccess: { level: "member", status: "active", permissions: ["push.send"] } }),
  brand(BRAND, "Sample Cafe"), brand(RACE, "Race Cafe"), brand(PENDING, "Pending Cafe", { brandApprovalStatus: "pending" }), brand(OFF, "Flagless Cafe"), brand(NOOFFER, "Empty Cafe"),
]);
const RACE_OFFER = oid(); fake.seed(coll("Offer"), [{ _id: RACE_OFFER, brand: RACE, title: "Race deal", discountPercentage: 30, status: "active", createdAt: new Date() }]);
const OFFER = oid(); const ARCHIVED = oid(); const OTHER = oid();
fake.seed(coll("Offer"), [{ _id: OFFER, brand: BRAND, title: "Two for one coffee", discountPercentage: 20, status: "active", createdAt: new Date() },
  { _id: ARCHIVED, brand: BRAND, title: "Old deal", discountPercentage: 10, status: "archived", createdAt: new Date() },
  { _id: OTHER, brand: PENDING, title: "Pending deal", discountPercentage: 15, status: "active", createdAt: new Date() }]);
// 60 students in Lahore (university A), 10 at university B
const LAHORE = []; const CAPITAL = [];
// the effective city: #58 has no own city (a Lahore university), #59 writes "lhr"; NOWHERE has no place at all
for (let i = 0; i < 60; i++) { const id = oid(); LAHORE.push(id); fake.seed(coll("User"), [user(id, "student", `Stu Lahore ${i}`, { city: i === 58 ? "" : i === 59 ? "lhr" : "Lahore", university: UNI_A, pushTokens: pt(), email: `l${i}@test.local`, phone: `0300000${String(i).padStart(4, "0")}` })]); }
for (let i = 0; i < 10; i++) { const id = oid(); CAPITAL.push(id); fake.seed(coll("User"), [user(id, "student", `Stu Capital ${i}`, { city: "Islamabad", university: UNI_B, pushTokens: pt() })]); }
const NOWHERE = oid(); fake.seed(coll("User"), [user(NOWHERE, "student", "Stu Nowhere", { city: "", university: null, pushTokens: pt() })]);
fake.seed(coll("EngagementProfile"), [...LAHORE, ...CAPITAL, NOWHERE].map((u) => ({ _id: oid(), user: u, notifPrefs: {}, push: {} })));
const STUDENT_IDS = [...LAHORE, ...CAPITAL, NOWHERE].map(String);

const T = { race: tok(RACE, "brand"), brand: tok(BRAND, "brand"), pending: tok(PENDING, "brand"), off: tok(OFF, "brand"), nooffer: tok(NOOFFER, "brand"), super: tok(SUPER, "admin"), member: tok(MEMBER, "admin"), student: tok(LAHORE[0], "student") };
const brandSaid = [];
const asBrand = async (method, url, body, t = T.brand) => { const r = await call(method, `/api/brand/promote${url}`, { body, tok: t }); brandSaid.push(JSON.stringify(r.json || r.text || "")); return r; };
const asAdmin = (method, url, body, t = T.super) => call(method, `/api/admin/push${url}`, { body, tok: t });
const day = (n) => new RealDate(NOW + n * 864e5 + 5 * 3600e3).toISOString().slice(0, 10); // Karachi date n days on

(async () => {
  const server = start();
  console.log("── flag off");
  let r = await asBrand("GET", "/options");
  check("brandPromoteV1 off: 404 (as if absent)", r.status === 404);
  process.env.FLAG_BRAND_PROMOTE_V1 = `ids:${BRAND},${RACE},${PENDING},${NOOFFER}`;
  process.env.FLAG_PUSH_TARGETING = `ids:${SUPER},${MEMBER}`;
  r = await asBrand("GET", "/options", null, T.off);
  check("a brand outside the ids: 404", r.status === 404);
  r = await call("GET", "/api/brand/promote/options", { tok: T.student });
  check("a student: 404", r.status === 404);

  console.log("── options and count");
  r = await asBrand("GET", "/options");
  check("options: cities from the university list (aliases folded: ICT → Islamabad), approved universities only, the active offer with its template preview, may ask now",
    r.status === 200 && JSON.stringify(r.json.cities) === JSON.stringify(["Islamabad", "Lahore"]) && r.json.universities.length === 2 && !r.json.universities.some((u) => u.name === "Hidden University")
    && r.json.approved === true && r.json.offers.length === 1 && r.json.offers[0]._id === String(OFFER)
    && r.json.offers[0].template.title === "Sample Cafe: 20% off" && r.json.offers[0].template.body === "Two for one coffee. Open tdc to claim it." && r.json.nextAt === null && r.json.floor === 50, JSON.stringify(r.json));
  r = await asBrand("POST", "/count", { cities: ["Lahore"] });
  check("count Lahore: 60 (the effective city: a Lahore university with no own city, the alias 'lhr'; not the student with no place)", r.status === 200 && r.json.reachable === 60 && r.json.under === null, JSON.stringify(r.json));
  r = await asBrand("POST", "/count", { universityIds: [String(UNI_B)] });
  check("count a university of 10: 'under 50', no number", r.status === 200 && r.json.reachable === null && r.json.under === 50, JSON.stringify(r.json));
  r = await asBrand("POST", "/count", {});
  check("count with nothing picked: 400", r.status === 400);

  console.log("── create");
  r = await asBrand("POST", "/", { offerId: String(OTHER), cities: ["Lahore"], date: day(3) }, T.pending);
  check("a brand that isn't approved: refused", r.status === 403, String(r.status));
  r = await asBrand("POST", "/", { offerId: String(OTHER), cities: ["Lahore"], date: day(3) });
  check("another brand's offer: refused", r.status === 400);
  r = await asBrand("POST", "/", { offerId: String(ARCHIVED), cities: ["Lahore"], date: day(3) });
  check("an archived offer: refused", r.status === 400);
  r = await asBrand("POST", "/", { offerId: String(OFFER), cities: ["Lahore"], date: day(0) });
  check("today: refused (from tomorrow)", r.status === 400);
  r = await asBrand("POST", "/", { offerId: String(OFFER), cities: ["Lahore"], date: day(40) });
  check("40 days on: refused (within 30)", r.status === 400);
  r = await asBrand("POST", "/", { offerId: String(OFFER), cities: ["Lahore"], date: day(3), title: "FREE MONEY", body: "click now" });
  check("created: the fixed template, not the brand's text", r.status === 201 && r.json.title === "Sample Cafe: 20% off" && r.json.body === "Two for one coffee. Open tdc to claim it." && r.json.status === "pending" && r.json.reachable.reachable === 60, JSON.stringify(r.json));
  const REQ = r.json._id;
  r = await asBrand("POST", "/", { offerId: String(OFFER), cities: ["Lahore"], date: day(4) });
  check("a second request inside 14 days: 429", r.status === 429, String(r.status));
  r = await asBrand("GET", "/options");
  check("…options say when it may ask again", r.json.nextAt && new RealDate(r.json.nextAt).getTime() === NOW + 14 * 864e5);
  const [x, y] = await Promise.all([
    asBrand("POST", "/", { offerId: String(OFFER), cities: ["Lahore"], date: day(3) }, T.nooffer),
    asBrand("POST", "/", { offerId: String(OFFER), cities: ["Lahore"], date: day(3) }, T.nooffer),
  ]);
  check("a brand with no active offer: refused", x.status === 400 && y.status === 400);

  console.log("── one per 14 days, atomic; cancel");
  const race = { offerId: String(RACE_OFFER), cities: ["Lahore"], date: day(5) };
  const both = await Promise.all([asBrand("POST", "/", race, T.race), asBrand("POST", "/", race, T.race), asBrand("POST", "/", race, T.race)]);
  check("three requests at once: one 201, two 429", both.filter((b) => b.status === 201).length === 1 && both.filter((b) => b.status === 429).length === 2, both.map((b) => b.status).join(","));
  check("…one request row", (fake.STORE.get(coll("BrandPromoteRequest")) || []).filter((q) => String(q.brand) === String(RACE)).length === 1);
  const RID = both.find((b) => b.status === 201).json._id;
  r = await asBrand("POST", `/${REQ}/cancel`, {}, T.race);
  check("another brand's request can't be cancelled", r.status === 409);
  r = await asBrand("POST", `/${RID}/cancel`, {}, T.race);
  check("the brand cancels its waiting request", r.status === 200);
  r = await asBrand("POST", `/${RID}/cancel`, {}, T.race);
  check("…cancel again: 409", r.status === 409);
  r = await asAdmin("POST", `/brand-requests/${RID}/approve`);
  check("a cancelled request can't be approved", r.status === 409);
  r = await asBrand("POST", "/", race, T.race);
  check("a cancelled request still counts for the 14 days", r.status === 429);

  console.log("── admin");
  r = await asAdmin("GET", "/brand-requests");
  const row = (r.json?.items || []).find((i) => i._id === REQ);
  check("listed for admins as a brand request (brand, offer, cities, date, counts)", r.status === 200 && row && row.kind === "brand_request" && row.brand.name === "Sample Cafe" && row.offer.active && row.reachableNow.reachable === 60, JSON.stringify(row));
  r = await asAdmin("POST", `/brand-requests/${REQ}/approve`, {}, T.member);
  check("a member without push.approve can't approve", r.status === 403 && r.json.permission === "push.approve", String(r.status));
  r = await asAdmin("POST", `/brand-requests/${REQ}/decline`, {}, T.super);
  check("decline without a reason: 400", r.status === 400);
  r = await asAdmin("PUT", `/brand-requests/${REQ}`, { title: "Sample Cafe: 20% off this week", body: "Two for one coffee in Lahore. Open tdc to claim it." });
  check("a super admin edits the text", r.status === 200 && r.json.title === "Sample Cafe: 20% off this week", JSON.stringify(r.json));
  r = await asAdmin("POST", `/brand-requests/${REQ}/approve`);
  check("approve: a normal campaign, source brand_request", r.status === 200 && r.json.campaignId && r.json.scheduled === true, JSON.stringify(r.json));
  const camp = (fake.STORE.get(coll("PushCampaign")) || []).find((c) => String(c._id) === r.json.campaignId);
  check("…dealsNearMe, the brand's OfferScreen, scheduled 12:00 Karachi on the date, the edited text",
    camp && camp.source === "brand_request" && String(camp.brandRequest) === REQ && camp.category === "dealsNearMe" && camp.status === "scheduled"
    && camp.deepLink.route === "OfferScreen" && camp.deepLink.params.brandId === String(BRAND) && new RealDate(camp.scheduleAt).toISOString() === `${day(3)}T07:00:00.000Z`
    && camp.title === "Sample Cafe: 20% off this week", JSON.stringify(camp));
  r = await asAdmin("GET", "/campaigns");
  check("…in the campaign list as a brand request", (r.json?.items || []).some((c) => c._id === String(camp._id) && c.source === "brand_request"));
  r = await asAdmin("POST", `/brand-requests/${REQ}/approve`);
  check("approve again: 409", r.status === 409);

  console.log("── the job sends it; the brand sees counts only");
  NOW = +new RealDate(camp.scheduleAt) + 60e3;
  const job = reqS("./services/push/campaignJob");
  for (let i = 0; i < 5; i++) await job.tick();
  const c2 = (fake.STORE.get(coll("PushCampaign")) || []).find((c) => String(c._id) === String(camp._id));
  check("the campaign job sent it to the 60 Lahore students", c2.status === "sent" && c2.counts.sent === 60, JSON.stringify({ status: c2.status, counts: c2.counts }));
  const got = new Set(fake.STORE.get(coll("PushLog")).filter((l) => String(l.campaign) === String(camp._id)).map((l) => String(l.user)));
  check("…including the student with only a Lahore university and the one who wrote 'lhr'; not the one with no place", got.has(String(LAHORE[58])) && got.has(String(LAHORE[59])) && !got.has(String(NOWHERE)));
  // 10 opened, 7 claimed the offer within 72 h, 2 after 72 h, 3 claimed another brand's offer
  const logs = fake.STORE.get(coll("PushLog")).filter((l) => String(l.campaign) === String(camp._id));
  logs.slice(0, 10).forEach((l) => { l.openedAt = new Date(NOW + 3600e3); });
  const codes = [];
  for (let i = 0; i < 7; i++) codes.push({ _id: oid(), offer: OFFER, student: LAHORE[i], brand: BRAND, code: `C${i}`, createdAt: new Date(NOW + 24 * 3600e3) });
  for (let i = 7; i < 9; i++) codes.push({ _id: oid(), offer: OFFER, student: LAHORE[i], brand: BRAND, code: `C${i}`, createdAt: new Date(NOW + 80 * 3600e3) });
  for (let i = 9; i < 12; i++) codes.push({ _id: oid(), offer: OTHER, student: LAHORE[i], brand: PENDING, code: `C${i}`, createdAt: new Date(NOW + 3600e3) });
  fake.seed(coll("PromoCode"), codes);
  r = await asBrand("GET", "/");
  const mine = (r.json?.items || [])[0];
  check("the brand's list: sent 60, opened 10, claims within 72 h 7", r.status === 200 && mine.status === "approved" && mine.results && mine.results.sent === 60 && mine.results.opened === 10 && mine.results.claims === 7, JSON.stringify(mine));

  console.log("── decline (another brand, a fortnight on) and the floor on results");
  NOW += 15 * 864e5;
  fake.seed(coll("Offer"), [{ _id: oid(), brand: NOOFFER, title: "New deal", discountPercentage: 5, status: "active", createdAt: new Date() }]);
  const offerN = (fake.STORE.get(coll("Offer")) || []).find((o) => String(o.brand) === String(NOOFFER));
  r = await asBrand("POST", "/", { offerId: String(offerN._id), universityIds: [String(UNI_B)], date: day(2) }, T.nooffer);
  check("a request for a university of 10 is allowed (the admin decides); its count says 'under 50'", r.status === 201 && r.json.reachable.reachable === null && r.json.reachable.under === 50, JSON.stringify(r.json));
  const REQ2 = r.json._id;
  r = await asAdmin("POST", `/brand-requests/${REQ2}/decline`, { reason: "Too few students for a push" });
  check("declined with a reason", r.status === 200 && r.json.status === "declined");
  r = await asBrand("GET", "/", null, T.nooffer);
  check("the brand sees 'declined' and the reason", r.json.items[0].status === "declined" && r.json.items[0].declineReason === "Too few students for a push");
  r = await asBrand("POST", "/", { offerId: String(offerN._id), cities: ["Lahore"], date: day(2) }, T.nooffer);
  check("a declined request still counts for the 14 days", r.status === 429);
  // a sent campaign under the floor: results hidden
  const R = reqS("./services/push/brandPromote");
  const small = await R.results({ campaign: camp._id, offer: OFFER, _id: oid() });
  check("results over the floor show numbers", small.sent === 60);
  fake.STORE.set(coll("PushLog"), fake.STORE.get(coll("PushLog")).filter((l) => String(l.campaign) !== String(camp._id)).concat(logs.slice(0, 12)));
  const few = await R.results({ campaign: camp._id, offer: OFFER, _id: oid() });
  check("12 sent: hidden ('under 50'), no opened, no claims", few.sent === null && few.opened === null && few.claims === null && few.under === 50, JSON.stringify(few));

  console.log("── privacy");
  const all = brandSaid.join("\n");
  check("no brand response carries a student's name, e-mail, phone or id",
    !/Stu |@test\.local|0300000/.test(all) && !STUDENT_IDS.some((i) => all.includes(i)), all.slice(0, 200));
  delete process.env.FLAG_BRAND_PROMOTE_V1; delete process.env.FLAG_PUSH_TARGETING;
  r = await asBrand("GET", "/");
  check("flag off again: 404", r.status === 404);
  finish(server);
})().catch((e) => { console.log(`CRASH ${e.stack}`); process.exit(1); });
