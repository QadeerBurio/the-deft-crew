// Students and feature use by university / city (feat/admin-breakdown), on fixed data:
//   city cleaning (trim, case, ", Pakistan", short forms) and the buckets (not set, other, Karachi old default),
//   the university buckets (short name, a merged entry follows its target, unmatched names, none), campus city,
//   counts per row, the minimum-5 rule, totals = the metrics page's figures (with the "can't be placed" row),
//   the ?university= / ?city= filter on every student figure of /admin/metrics (brand / employer figures listed as not
//   filtered), the data quality counts, the 60 s cache, admin only, the new index.
//   node tests/admin-breakdown/run.js [serverDir]
const path = require("path");
const SERVER = path.resolve(process.argv[2] || path.join(__dirname, "..", ".."));
process.env.METRICS_TEST_EMAIL_DOMAINS = "tdc.test";
const h = require("../hiring-fixes/harness")(SERVER, {
  extraRoutes: [["/api/analytics", "./routes/analytics.routes"]],
  models: ["University", "Offer", "PromoCode", "RedemptionArchive", "LoyaltyLedger", "LoyaltyReward", "SurplusListing", "SurplusOrder", "Post", "Confession", "EngagementEvent", "EngagementProfile", "DomainEvent", "CareerApplicationEvent", "EmployerCompanyVerification", "CareerRatingReport"],
});
const { reqS, call, check, oid, user, token, fake, coll } = h;
const { cleanCity, studentCity } = reqS("./services/analytics/cityClean");
const bd = reqS("./services/analytics/breakdown");
const { dayKey } = reqS("./utils/karachiTime");

const ago = (d) => new Date(Date.now() - d * 864e5);
const OLD = new Date("2026-10-01T10:00:00+05:00"); // before the 24 Nov cut-off, outside a 30-day range from today
const U = { muet: oid(), iobm: oid(), ned: oid(), typed: oid(), merged: oid() };
fake.seed(coll("University"), [
  { _id: U.muet, name: "Mehran University of Engineering & Technology", shortName: "MUET", city: "Jamshoro", status: "approved", aliases: [] },
  { _id: U.iobm, name: "Institute of Business Management", shortName: "IoBM", city: "Karachi", status: "approved", aliases: [] },
  { _id: U.ned, name: "NED University of Engineering & Technology", shortName: "NED", city: "Karachi", status: "approved", aliases: [] },
  { _id: U.typed, name: "dubai uni typed" }, // an old typed name: unmatched
  { _id: U.merged, name: "Mehran Uni Jamshoro", status: "hidden", mergedInto: U.muet },
]);
const ids = Object.fromEntries(["admin", "brand", "m1", "m2", "m3", "m4", "m5", "m6", "i1", "i2", "i3", "i4", "i5", "i6", "n1", "n2", "x1", "z1", "t1", "gone"].map((k) => [k, oid()]));
const st = (id, name, uni, city, extra = {}) => user(id, "student", name, { email: `${name.replace(/ /g, "").toLowerCase()}@x.pk`, university: uni, city, status: "Not Verified", createdAt: OLD, accountStatus: "active", ...extra });
fake.seed(coll("User"), [
  user(ids.admin, "admin", "Admin One"), user(ids.brand, "brand", "Brand One", { brandName: "Brand One", brandApprovalStatus: "approved" }),
  // MUET (6: m6 is on the merged entry, which counts as MUET)
  st(ids.m1, "M One", U.muet, "Hyderabad", { status: "Verified", createdAt: ago(3) }),
  st(ids.m2, "M Two", U.muet, "hyderabad, Pakistan", { status: "Verified" }),
  st(ids.m3, "M Three", U.muet, "Jamshoro "),
  st(ids.m4, "M Four", U.muet, "HYD"),
  st(ids.m5, "M Five", U.muet, "Hyderabad"),
  st(ids.m6, "M Six", U.merged, "Karachi", { cityConfirmedAt: OLD }),
  // IoBM (5 counted + 1 suspended)
  st(ids.i1, "I One", U.iobm, "Karachi", { cityConfirmedAt: OLD }),
  st(ids.i2, "I Two", U.iobm, "karachi ", { createdAt: ago(2) }),
  st(ids.i3, "I Three", U.iobm, "Karachi, Pakistan"),
  st(ids.i4, "I Four", U.iobm, "Karachi", { createdAt: new Date("2026-10-10T10:00:00+05:00") }), // the old automatic Karachi, never confirmed
  st(ids.i5, "I Five", U.iobm, "KHI"),
  st(ids.i6, "I Six", U.iobm, "Karachi", { cityConfirmedAt: OLD, accountStatus: "suspended" }),
  // NED (2: too few), an unmatched typed name, no university
  st(ids.n1, "N One", U.ned, "Lahore"),
  st(ids.n2, "N Two", U.ned, ""),
  st(ids.x1, "X One", U.typed, "Dubai"),
  st(ids.z1, "Z One", null, "Islamabad"),
  // a test account (never counted)
  st(ids.t1, "T One", U.muet, "Hyderabad", { email: "qa@tdc.test", status: "Verified", createdAt: ago(1) }),
]);

// activity: active in the last 30 days (EngagementProfile)
fake.seed(coll("EngagementProfile"), [ids.m1, ids.m2, ids.i1, ids.t1].map((u) => ({ _id: oid(), user: u, stats: { lastActiveAt: ago(1) } })));
// redemptions: m1 ×2, i1 ×1, a deleted student ×1 (can't be placed), the test account ×1 (never counted)
const red = (student, bill, d) => ({ _id: oid(), student, billAmount: bill, savedAmount: bill / 10, redeemedAt: ago(d) });
fake.seed(coll("Offer"), [{ _id: oid(), title: "10% off", category: "Restaurant", brand: ids.brand, status: "active", claimedBy: [], redemptions: [red(ids.m1, 1000, 3), red(ids.m1, 500, 2), red(ids.i1, 2000, 3), red(ids.gone, 800, 3), red(ids.t1, 900, 3)], createdAt: OLD }]);
// loyalty: m2 two visits and one reversal (= 1), i5 one visit
fake.seed(coll("LoyaltyLedger"), [
  { _id: oid(), brand: ids.brand, student: ids.m2, type: "CREDIT", visitsDelta: 1, effectiveAt: ago(3) },
  { _id: oid(), brand: ids.brand, student: ids.m2, type: "CREDIT", visitsDelta: 1, effectiveAt: ago(2) },
  { _id: oid(), brand: ids.brand, student: ids.m2, type: "REVERSAL", visitsDelta: -1, effectiveAt: ago(1) },
  { _id: oid(), brand: ids.brand, student: ids.i5, type: "CREDIT", visitsDelta: 1, effectiveAt: ago(3) },
]);
// a Surprise Box order by the suspended IoBM student (picked up)
fake.seed(coll("SurplusOrder"), [{ _id: oid(), student: ids.i6, qty: 1, state: "PICKED_UP", pickupCodeUsedAt: ago(2), createdAt: ago(2) }]);
// applications (m3, x1) and their hiring timelines (both interviewed)
const appM3 = oid(); const appX1 = oid();
fake.seed(coll("JobApplication"), [{ _id: appM3, userId: ids.m3, job: oid(), appliedAt: ago(3), createdAt: ago(3) }, { _id: appX1, userId: ids.x1, job: oid(), appliedAt: ago(3), createdAt: ago(3) }]);
const tl = (app, seq, type, d) => ({ _id: oid(), application: app, seq, type, occurredAt: ago(d), source: "pilot", employer: oid() });
fake.seed(coll("CareerApplicationEvent"), [tl(appM3, 1, "APPLIED", 3), tl(appM3, 2, "INTERVIEW_COMPLETED", 2), tl(appX1, 1, "APPLIED", 3), tl(appX1, 2, "INTERVIEW_COMPLETED", 2)]);
// confessions and posts: m5 one of each; the brand one post (not a student: can't be placed)
fake.seed(coll("Confession"), [{ _id: oid(), user: ids.m5, text: "c", createdAt: ago(3) }]);
fake.seed(coll("Post"), [{ _id: oid(), user: ids.m5, text: "p", createdAt: ago(2) }, { _id: oid(), user: ids.brand, text: "brand post", createdAt: ago(2) }]);
// Resume Studio (m4, two days), AI chat (m1), offers claimed (m1, i2, test), events (m2), push opens (m1)
const ee = (u, name, d) => ({ _id: oid(), user: u, name, dayKey: dayKey(ago(d)), source: "server", dedupeKey: `${name}:${u}:${d}`, createdAt: ago(d) });
fake.seed(coll("EngagementEvent"), [ee(ids.m4, "resume_created", 3), ee(ids.m4, "cv_completed", 2), ee(ids.m1, "ai_chat_used", 1), ee(ids.t1, "ai_chat_used", 1)]);
fake.seed(coll("DomainEvent"), [ids.m1, ids.i2, ids.t1].map((a, i) => ({ _id: oid(), key: `offer.claimed:${i}`, type: "offer.claimed", actor: a, at: ago(1) })));
const { Registration } = reqS("./models/Event");
fake.seed(Registration.collection.collectionName, [{ _id: oid(), eventId: oid(), userId: ids.m2, createdAt: ago(2) }]);
fake.seed(coll("PushLog"), [{ _id: oid(), user: ids.m1, type: "x", sentAt: ago(1), openedAt: ago(1), status: "sent" }]);

const tok = { admin: token(ids.admin, "admin"), student: token(ids.m1, "student"), brand: token(ids.brand, "brand") };
const get = (url, t = tok.admin) => call("GET", url, { tok: t });

(async () => {
  const server = h.start();

  console.log("── city cleaning (read only)");
  const cases = [["Karachi", "Karachi"], ["karachi ", "Karachi"], ["Karachi, Pakistan", "Karachi"], ["KHI", "Karachi"], ["karachi,sindh", "Karachi"], ["Hyderabad, Pakistan", "Hyderabad"], ["HYD", "Hyderabad"], ["  LAHORE  ", "Lahore"], ["Mirpurkhas", "Mirpur Khas"], ["D.I. Khan", "Dera Ismail Khan"], ["Isb", "Islamabad"], ["", "not_set"], ["   ", "not_set"], ["Dubai", "other"]];
  const got = cases.map(([raw]) => cleanCity(raw).key);
  check("trim, case, \", Pakistan\", province, short forms → the app's 74-city list; empty → not set; unknown → other", cases.every(([, want], i) => got[i] === want), JSON.stringify(got));
  check("the old automatic \"Karachi\" (before 24 Nov, never confirmed) is its own bucket; confirmed, newer or typed differently is Karachi", studentCity({ city: "Karachi", createdAt: OLD }).key === "karachi_old_default" && studentCity({ city: "Karachi", createdAt: OLD, cityConfirmedAt: OLD }).key === "Karachi" && studentCity({ city: "Karachi", createdAt: ago(2) }).key === "Karachi" && studentCity({ city: "Karachi, Pakistan", createdAt: OLD }).key === "Karachi");
  const User = reqS("./models/User");
  check("the new index User { role, city } (additive)", User.schema.indexes().some(([k]) => JSON.stringify(k) === JSON.stringify({ role: 1, city: 1 })));

  console.log("── by university");
  let r = await get("/api/analytics/admin/breakdown?by=university&preset=30d");
  const d = r.json?.data;
  const row = (label) => d.rows.find((x) => x.label === label);
  check("admin: 200, grouped by university", r.status === 200 && d.by === "university" && d.groupLabel === "university", `${r.status} ${r.text.slice(0, 200)}`);
  const muet = row("MUET");
  check("MUET (short name): 6 students (the merged entry's student counts here), 1 new sign-up, 2 active", muet && muet.students === 6 && muet.signups === 1 && muet.active30 === 2 && muet.name === "Mehran University of Engineering & Technology", JSON.stringify(muet));
  const f = muet.features;
  check("MUET features: redemptions 1 student / 2; loyalty 1 / 1 (2 visits − 1 reversal); applications 1 / 1; Resume Studio 1 / 2 days; confessions + posts 1 / 2; AI chat 1 / 1 day; offers claimed 1 / 1; events 1 / 1", f.redemptions.students === 1 && f.redemptions.times === 2 && f.loyalty_visits.times === 1 && f.job_applications.times === 1 && f.resume_studio.students === 1 && f.resume_studio.times === 2 && f.confessions_posts.times === 2 && f.ai_chat.times === 1 && f.offers_claimed.times === 1 && f.events.times === 1 && f.box_orders.times === 0, JSON.stringify(f));
  const iobm = row("IoBM");
  check("IoBM: 5 students (the suspended one isn't counted) but the suspended student's box order is placed here", iobm.students === 5 && iobm.features.box_orders.times === 1 && iobm.features.redemptions.times === 1 && iobm.features.offers_claimed.times === 1, JSON.stringify(iobm));
  const ned = row("NED");
  check("fewer than 5 students (NED, 2): no numbers at all (\"–\")", ned.suppressed === true && ned.students === null && ned.signups === null && Object.values(ned.features).every((v) => v === null));
  check("buckets: \"unmatched names\" and \"none\" (also below 5: no numbers), listed after the universities", row("unmatched names")?.bucket && row("none")?.bucket && row("unmatched names").suppressed && d.rows.findIndex((x) => x.bucket) > d.rows.findIndex((x) => x.label === "IoBM"));
  check("the test account is never counted (sign-ups, active, redemptions, AI chat, claims)", muet.signups === 1 && muet.active30 === 2 && d.totals.features.ai_chat.times === 1 && d.totals.features.offers_claimed.times === 2);
  check("\"can't be placed\": the deleted student's redemption and the brand's post", d.unplaced.features.redemptions === 1 && d.unplaced.features.confessions_posts === 1);
  check("columns: \"since 30 Nov\" on offers claimed and AI chat, days for Resume Studio / AI chat, a definition and source each", d.columns.find((c) => c.key === "offers_claimed").since === "30 Nov" && d.columns.find((c) => c.key === "ai_chat").since === "30 Nov" && d.columns.find((c) => c.key === "ai_chat").times === "days" && d.columns.every((c) => c.definition && c.source === "tdc"));
  check("confessions and posts are never split per day (no per-day series anywhere)", !JSON.stringify(d).includes("\"byDay\"") && !JSON.stringify(d.rows).includes("\"day\""));

  console.log("── the same numbers as the metrics page");
  const mr = await get("/api/analytics/admin/metrics?preset=30d");
  const m = mr.json.data;
  const t = d.totals;
  check("totals = metrics: students, sign-ups, active (30 days)", t.students === m.users.student.active && t.signups === m.groups.students.signups.value && t.active30 === m.groups.students.active30.value, JSON.stringify([t.students, m.users.student.active, t.signups, m.groups.students.signups.value, t.active30, m.groups.students.active30.value]));
  check("totals = metrics: redemptions 4 (incl. the deleted student's), loyalty visits 2, box orders 1, applications 2, posts + confessions 3", t.features.redemptions.times === m.groups.brands.redemptions.value && t.features.redemptions.times === 4 && t.features.loyalty_visits.times === m.groups.loyalty.visits.value && t.features.box_orders.times === m.groups.surpriseBox.orders.value && t.features.job_applications.times === m.groups.careers.applications.value && t.features.confessions_posts.times === m.groups.engagement.posts.value + m.groups.engagement.confessions.value, JSON.stringify([t.features, m.groups.engagement]));

  console.log("── by city");
  r = await get("/api/analytics/admin/breakdown?by=city&preset=30d");
  const c = r.json.data;
  const cr = (label) => c.rows.find((x) => x.label === label);
  check("student's city: Karachi 5 (Karachi, karachi , Karachi, Pakistan, KHI, a confirmed Karachi; the suspended one not counted)", c.groupLabel === "student's city" && cr("Karachi")?.students === 5, JSON.stringify(c.rows.map((x) => [x.label, x.students])));
  check("…Hyderabad (Hyderabad ×2, \"hyderabad, Pakistan\", HYD = 4): below 5, no numbers", cr("Hyderabad")?.suppressed === true);
  check("…buckets: \"Karachi (old default, unconfirmed)\", \"not set\", \"other\"", cr("Karachi (old default, unconfirmed)")?.bucket && cr("not set")?.bucket && cr("other")?.bucket);
  r = await get("/api/analytics/admin/breakdown?by=campus_city&preset=30d");
  const cc = r.json.data;
  check("campus city: Jamshoro 6 (MUET), Karachi 7 (IoBM + NED), not set for unmatched / none", cc.groupLabel === "campus city" && cc.rows.find((x) => x.label === "Jamshoro")?.students === 6 && cc.rows.find((x) => x.label === "Karachi")?.students === 7, JSON.stringify(cc.rows.map((x) => [x.label, x.students])));

  console.log("── data quality");
  const q = d.quality;
  check("problem buckets: 15 students; no university 1; unmatched 1; city not set 1; other 1; Karachi old default 1", q.students === 15 && q.universityNone === 1 && q.universityUnmatched === 1 && q.cityNotSet === 1 && q.cityOther === 1 && q.cityOldDefault === 1, JSON.stringify(q));
  check("…an unrecognised city typed by fewer than 5 students isn't listed (Dubai: 1)", q.otherCities.length === 0 && q.definitions.cityOldDefault);

  console.log("── the filter on every student figure (metrics)");
  r = await get(`/api/analytics/admin/metrics?preset=30d&university=${U.muet}`);
  const g = r.json.data.groups;
  const v = (grp, k) => g[grp][k].value;
  check("university=MUET: filter label and 6 students", r.status === 200 && r.json.data.filter.label === "MUET" && r.json.data.filter.students === 6 && r.json.data.users.student.active === 6, JSON.stringify(r.json.data.filter));
  check("…sign-ups 1, verified 2, active (7 / 30 days) 2 / 2", v("students", "signups") === 1 && v("students", "verified") === 2 && v("students", "active7") === 2 && v("students", "active30") === 2, JSON.stringify(g.students));
  check("…redemptions 2, revenue 1350 (bill − discount), loyalty members 1 / visits 1, box orders 0 / pickups 0", v("brands", "redemptions") === 2 && v("brands", "revenue") === 1350 && v("loyalty", "members") === 1 && v("loyalty", "visits") === 1 && v("surpriseBox", "orders") === 0 && v("surpriseBox", "pickups") === 0, JSON.stringify([g.brands.redemptions.value, g.brands.revenue.value, g.loyalty.visits.value]));
  check("…applications 1, interviews 1 (the hiring timeline narrowed too; unfiltered: 2)", v("careers", "applications") === 1 && v("careers", "interviews") === 1 && m.groups.careers.interviews.value === 2, JSON.stringify(g.careers));
  check("…posts 1, confessions 1, push opens 1", v("engagement", "posts") === 1 && v("engagement", "confessions") === 1 && v("engagement", "pushOpens") === 1);
  check("…brand / employer figures unchanged and listed as not filtered", v("brands", "approvedBrands") === m.groups.brands.approvedBrands.value && v("careers", "jobs") === m.groups.careers.jobs.value && r.json.data.notFiltered.includes("approvedBrands") && r.json.data.notFiltered.includes("jobs"));
  check("…the charts too (sign-ups per day: 1)", r.json.data.series.signups.reduce((s, x) => s + x.count, 0) === 1);
  r = await get("/api/analytics/admin/metrics?preset=30d&city=Karachi");
  const k = r.json.data.groups;
  check("city=Karachi: 6 students (5 + the suspended one), sign-ups 1, redemptions 1, loyalty visits 1, box orders 1 (+ 1 pickup)", r.json.data.filter.students === 6 && k.students.signups.value === 1 && k.brands.redemptions.value === 1 && k.loyalty.visits.value === 1 && k.surpriseBox.orders.value === 1 && k.surpriseBox.pickups.value === 1, JSON.stringify([r.json.data.filter, k.students.signups.value, k.brands.redemptions.value]));
  r = await get(`/api/analytics/admin/metrics?preset=30d&university=${U.iobm}&city=karachi_old_default`);
  check("both filters: IoBM students whose Karachi is the old default (1)", r.json.data.filter.students === 1 && /IoBM/.test(r.json.data.filter.label));
  r = await get(`/api/analytics/admin/breakdown?by=city&preset=30d&university=${U.muet}`);
  check("the breakdown takes the filter too: MUET by city → only MUET students", r.json.data.filter.students === 6 && r.json.data.totals.students === 6 && r.json.data.unplaced === null);
  r = await get("/api/analytics/admin/metrics?preset=30d&university=not-an-id");
  const r2 = await get(`/api/analytics/admin/metrics?preset=30d&university=${oid()}`);
  check("a bad or unknown university: 400", r.status === 400 && r2.status === 400, `${r.status} ${r2.status}`);

  console.log("── cached 60 s per range and filter");
  bd.clearCache();
  const a1 = await bd.breakdown({ by: "university", preset: "30d" });
  fake.seed(coll("Post"), [{ _id: oid(), user: ids.m5, text: "later", createdAt: ago(1) }]);
  const a2 = await bd.breakdown({ by: "university", preset: "30d" });
  const a3 = await bd.breakdown({ by: "university", preset: "30d", university: String(U.muet) });
  check("the same range + filter within 60 s: served from the cache (a new post not yet in it)", a1.cached === false && a2.cached === true && a2.rows.find((x) => x.label === "MUET").features.confessions_posts.times === 2);
  check("…a different filter is its own entry", a3.cached === false);
  bd.clearCache();
  const a4 = await bd.breakdown({ by: "university", preset: "30d" });
  check("…after it expires the new post counts", a4.cached === false && a4.rows.find((x) => x.label === "MUET").features.confessions_posts.times === 3);

  console.log("── admin only");
  r = await call("GET", "/api/analytics/admin/breakdown?by=university");
  const rs = await get("/api/analytics/admin/breakdown?by=university", tok.student);
  const rb = await get("/api/analytics/admin/breakdown?by=university", tok.brand);
  check("signed out 401, student 403, brand 403", r.status === 401 && rs.status === 403 && rb.status === 403, `${r.status} ${rs.status} ${rb.status}`);
  const fs = require("fs");
  check("its admin permission is analytics.view (like the metrics page)", /"GET \/admin\/breakdown": "analytics.view"/.test(fs.readFileSync(path.join(SERVER, "routes", "analytics.routes.js"), "utf8")));

  h.finish(server);
})().catch((e) => { console.error(e); process.exit(1); });
