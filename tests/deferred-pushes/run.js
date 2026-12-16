// Pushes held over quiet hours (services/push/deferred.js, JOB_DEFERRED_PUSHES): the brand-approval new-offer push.
//   approved in the day: the push goes at once, as before (no row)
//   approved at night (23:00–09:00): nothing now; one row (kind + brand id, no student); from 09:00 the job checks again
//   and sends once: still approved with an active offer → sent (the once-per-brand approval claim taken then);
//   rejected overnight, or the offer archived → dropped, nothing sent
//   approved, set back, approved again at night: one row, one send
//   the job: idle in quiet hours and when nothing is due; registered as JOB_DEFERRED_PUSHES (on by default)
//   logs: counts only
//   node tests/deferred-pushes/run.js [serverDir]
const path = require("path");
const RealDate = Date;
let NOW = RealDate.parse("2026-12-14T08:00:00.000Z"); // 13:00 Karachi
global.Date = class Date extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(NOW); }
  static now() { return NOW; }
};
const h = require(path.join(__dirname, "..", "hiring-fixes", "harness"))(process.argv[2], {
  extraRoutes: [["/api/brand-approval", "./routes/brandApproval.routes"]],
});
const { reqS, call, check, oid, user, fake, coll, start, finish } = h;
const tok = (id, role) => reqS("jsonwebtoken").sign({ id: String(id), role }, "test-only");
const { Expo } = reqS("expo-server-sdk");
Expo.isExpoPushToken = (t) => typeof t === "string" && t.startsWith("ExponentPushToken[");
const deferred = reqS("./services/push/deferred");

const D14 = "d14cdf3a-2494-4d4f-bee0-90f862bf3389";
let k = 0;
const pt = () => [{ token: `ExponentPushToken[d${++k}]`, platform: "android", channels: "snd_v2", projectId: D14 }];
const ADMIN = oid();
const B = { day: oid(), night: oid(), rejected: oid(), archived: oid(), twice: oid() };
const brand = (id, name) => user(id, "brand", name, { brandName: name, brandApprovalStatus: "pending", city: "Lahore", isInStore: true, isOnline: false });
fake.seed(coll("User"), [user(ADMIN, "admin", "Admin One"), ...Object.entries(B).map(([k2, id]) => brand(id, `Brand ${k2}`))]);
const OFFER = {};
for (const [k2, id] of Object.entries(B)) { OFFER[k2] = oid(); fake.seed(coll("Offer"), [{ _id: OFFER[k2], brand: id, discountPercentage: 20, status: "active", title: "deal", createdAt: new Date() }]); }
const STU = [oid(), oid(), oid()];
fake.seed(coll("User"), STU.map((id, i) => user(id, "student", `Stu ${i}`, { city: "Lahore", pushTokens: pt() })));
fake.seed(coll("EngagementProfile"), STU.map((u) => ({ _id: oid(), user: u, notifPrefs: {}, push: {} })));

const logs = () => fake.STORE.get(coll("PushLog")) || [];
const forBrand = (id) => logs().filter((l) => l.data?.params?.brand?._id === String(id)).length;
const rows = () => fake.STORE.get(coll("DeferredPush")) || [];
const rowOf = (id) => rows().find((x) => String(x.ref) === String(id));
const fresh = () => { fake.STORE.set(coll("PushLog"), []); for (const p of fake.STORE.get(coll("EngagementProfile"))) p.push = {}; };
const T = tok(ADMIN, "admin");
// The route sends (or defers) the new-offer push after its reply, in a setImmediate, and ends that work with one
// "[brand-approval] new-offer push" line (console.error if it fails). A fixed 150 ms wait used to stand in for it and was
// too short when the gate ran 4 suites at once (fix/flaky-under-load): now each approval waits for that line.
let pushDone = 0;
for (const k of ["log", "error"]) {
  const real = console[k];
  console[k] = (...a) => { if (String(a[0]).startsWith("[brand-approval] new-offer push")) pushDone++; return real(...a); };
}
// waits on the real clock (Date is fixed by this test); 15 s is an upper bound, a normal run takes a few ms
const until = async (cond, limitMs = 15000) => {
  const end = RealDate.now() + limitMs;
  while (!cond() && RealDate.now() < end) await new Promise((d) => setTimeout(d, 5));
};
const approve = async (id, status = "approved") => {
  const before = (fake.STORE.get(coll("User")) || []).find((u) => String(u._id) === String(id))?.brandApprovalStatus;
  const n = pushDone;
  const r = await call("PUT", `/api/brand-approval/${id}/status`, { tok: T, body: { status, ...(status === "rejected" ? { reason: "Not a real brand, sorry" } : {}) } });
  // only a newly approved brand (with an offer, as all here) starts that work
  if (r.status === 200 && status === "approved" && before !== "approved") await until(() => pushDone > n);
  return r;
};

(async () => {
  const server = start();
  const said = [];
  const realLog = console.log;
  console.log = (...a) => { said.push(a.map(String).join(" ")); realLog(...a); };

  check("the job is registered and on by default", reqS("./config/featureFlags").jobEnabled("deferredPushes") === true);
  check("nothing due: idle", (await deferred.tick()).idle === true);

  console.log("── approved in the day: as before");
  fresh();
  let r = await approve(B.day);
  check("the push goes at once (3 students), no row", r.status === 200 && forBrand(B.day) === 3 && !rowOf(B.day), `${r.status} ${forBrand(B.day)}`);

  console.log("── approved at night");
  NOW = RealDate.parse("2026-12-14T20:00:00.000Z"); // 01:00 Karachi
  fresh();
  for (const id of [B.rejected, B.archived, B.twice]) await approve(id);
  await approve(B.twice, "pending");
  await approve(B.twice);
  check("nothing now", logs().length === 0);
  check("one row each (approved twice: still one), kind + brand id only", rows().length === 3 && rows().every((x) => x.kind === "new_offer_approval" && x.status === "pending") && !rows().some((x) => /user|student/i.test(Object.keys(x).join(","))), JSON.stringify(rows().map((x) => x.status)));
  check("…due at 09:00 Karachi", rows().every((x) => new RealDate(x.dueAt).toISOString() === "2026-12-15T04:00:00.000Z"));
  check("…no once-per-brand claim taken yet", !(fake.STORE.get(coll("BrandOfferPush")) || []).some((x) => [B.twice].map(String).includes(String(x.brand))));
  check("…logged without names", said.filter((s) => /deferred to the morning/.test(s)).length === 4 && !said.some((s) => /deferred/.test(s) && /Brand |[0-9a-f]{24}/.test(s)));
  await approve(B.rejected, "rejected");
  fake.STORE.get(coll("Offer")).find((o) => String(o._id) === String(OFFER.archived)).status = "archived";
  check("the job at night: idle", (await deferred.tick()).idle === true && logs().length === 0);

  NOW = RealDate.parse("2026-12-15T04:02:00.000Z"); // 09:02 Karachi
  const t = await deferred.tick();
  check("09:02: approved, set back, approved again (one row) and still with an offer → sent once (3 students)", forBrand(B.twice) === 3 && rowOf(B.twice).status === "sent", JSON.stringify(t));
  check("…the approval claim taken now", (fake.STORE.get(coll("BrandOfferPush")) || []).some((x) => String(x.brand) === String(B.twice) && x.approvalAt));
  check("rejected overnight: dropped, nothing sent", rowOf(B.rejected).status === "dropped" && rowOf(B.rejected).result.reason === "brand_not_approved" && forBrand(B.rejected) === 0);
  check("offer archived overnight: dropped, nothing sent", rowOf(B.archived).status === "dropped" && rowOf(B.archived).result.reason === "no_active_offer" && forBrand(B.archived) === 0);
  check("the job's lines: counts only", said.filter((s) => s.startsWith("[deferred-push]")).length === 3 && said.filter((s) => s.startsWith("[deferred-push]")).every((s) => /^\[deferred-push\] new_offer_approval: sent=\d+ total=\d+ reason=[a-z_-]+$/.test(s)), said.filter((s) => s.startsWith("[deferred-push]")).join(" | "));
  check("the next minute: idle", (await deferred.tick()).idle === true);
  // another night: a second brand, sent the next morning
  NOW = RealDate.parse("2026-12-15T19:00:00.000Z"); // 00:00 Karachi
  await approve(B.night);
  NOW = RealDate.parse("2026-12-16T04:01:00.000Z");
  fresh();
  await deferred.tick();
  check("another night: approved at midnight → sent at 09:01 (3 students)", forBrand(B.night) === 3 && rowOf(B.night).status === "sent");
  // held again a night later (approved again after a set-back): the once-per-brand rule still holds
  NOW = RealDate.parse("2026-12-16T19:00:00.000Z");
  await approve(B.night, "pending"); await approve(B.night);
  NOW = RealDate.parse("2026-12-17T04:01:00.000Z");
  fresh();
  await deferred.tick();
  check("approved again a night later: the approval push is once per brand (dropped, nothing sent)", forBrand(B.night) === 0 && rowOf(B.night).status === "dropped" && rowOf(B.night).result.reason === "approval_push_done", JSON.stringify(rowOf(B.night)));
  finish(server);
})().catch((e) => { console.log(`CRASH ${e.stack}`); process.exit(1); });
