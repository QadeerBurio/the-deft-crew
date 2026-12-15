// Push targeting phase 2: push campaigns (flag pushTargeting; models/PushCampaign.js, routes/adminPush.routes.js,
// services/push/campaigns.js, services/push/campaignJob.js, the gateway's campaign tag, the students' categories).
//   flag off: every campaign route 404, the job does nothing (no read); the students' prefs as before
//   drafts: checked (category, title 65 / body 178, known placeholders, deep links from the list, a schedule in the
//   past refused); edit / delete; preview (rendered, fallbacks, Android / iOS cut); a test goes to the admin's own
//   phone only
//   submit: recounted; up to 1,000 reachable → approved; over → pending_approval, approved only by a different admin
//   with push.approve (a super admin, or a member given it; never the creator, last editor or submitter; a legacy
//   admin doesn't have it); an edit puts it back to draft
//   send now / at scheduleAt (Karachi time in, UTC stored, Karachi shown); reschedule and cancel before it starts; the
//   job starts it when due, sends in batches with the campaign id (placeholders per student, the category switch,
//   inbox rows without a second push), saves the cursor after each batch, resumes after a crash without sending
//   twice, stops on pause / cancel, waits in quiet hours until 09:00 Karachi (PUSH_CAMPAIGN_RESUME_HOUR)
//   results: sent / skipped / failed / delivered / opened / 48 h actions / by university and city (under 5 → other),
//   CSV; counts only (no name, e-mail, phone or student id anywhere)
//   node tests/push-campaigns/run.js [serverDir]
const path = require("path");

// a frozen clock: Monday 14 Dec 2026, 13:00 Karachi (08:00 UTC); named "Date" (mongoose maps types by name)
const RealDate = Date;
let NOW = RealDate.parse("2026-12-14T08:00:00.000Z");
global.Date = class Date extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(NOW); }
  static now() { return NOW; }
};
const at = (iso) => { NOW = RealDate.parse(iso); };

const h = require(path.join(__dirname, "..", "hiring-fixes", "harness"))(process.argv[2], {
  extraRoutes: [["/api/admin/push", "./routes/adminPush.routes"], ["/api/engagement", "./routes/engagement.routes"], ["/api/notification", "./routes/notification.routes"]],
});
const { reqS, call, check, oid, user, fake, coll, start, finish } = h;
// no expiry: the test moves the clock by days
const token = (id, role) => reqS("jsonwebtoken").sign({ id: String(id), role }, "test-only");
const { Expo } = reqS("expo-server-sdk");
Expo.isExpoPushToken = (t) => typeof t === "string" && t.startsWith("ExponentPushToken[");
const flags = reqS("./config/featureFlags");
const job = reqS("./services/push/campaignJob");
const camp = reqS("./services/push/campaigns");
const access = reqS("./services/adminAccess");
const P = reqS("./config/adminPermissions");

const D14 = "d14cdf3a-2494-4d4f-bee0-90f862bf3389";
let tk = 0;
const pt = () => [{ token: `ExponentPushToken[t${++tk}]`, platform: "android", channels: "snd_v2", projectId: D14 }];
const CREATOR = oid(); const LEGACY2 = oid(); const SUPER = oid(); const MEMBER = oid(); const STU = oid(); const BRAND = oid();
process.env.SUPER_ADMIN_IDS = String(SUPER);
const UNI = oid();
const people = [
  user(CREATOR, "admin", "Admin Creator", { pushTokens: pt(), city: "Karachi" }),
  user(LEGACY2, "admin", "Admin Legacy"),
  user(SUPER, "admin", "Admin Super"),
  user(MEMBER, "admin", "Admin Member", { adminAccess: { level: "member", status: "active", permissions: ["push.send", "push.approve"] } }),
  user(STU, "student", "Plain Student", { pushTokens: pt(), city: "Peshawar" }),
  user(BRAND, "brand", "Sample Cafe", { city: "Karachi" }),
];
const G = { lahore: [], multan: [], quetta: [], sukkur: [] };
const add = (group, n, extra = () => ({})) => { for (let i = 0; i < n; i += 1) { const id = oid(); G[group].push(id); people.push(user(id, "student", `Stu ${group} ${i}`, { city: group[0].toUpperCase() + group.slice(1), pushTokens: pt(), ...extra(i) })); } };
// Lahore: 8 students; 5 at "Sample University", 3 at "Tiny College" (sent to 1: a group under 5 → "other"); #6 no
// token, #7 dealsNearMe off
add("lahore", 8, (i) => ({ university: UNI, universityName: i < 5 ? "Sample University" : "Tiny College", ...(i === 6 ? { pushTokens: [] } : {}) }));
add("multan", 1005);
add("quetta", 3);
add("sukkur", 3);
fake.seed(coll("User"), people);
fake.seed(coll("University"), [{ _id: UNI, name: "Sample University", city: "Lahore", status: "approved" }]);
fake.seed(coll("EngagementProfile"), people.map((u) => ({ _id: oid(), user: u._id, notifPrefs: String(u._id) === String(G.lahore[7]) ? { dealsNearMe: false } : {}, push: {} })));

const T = { C: token(CREATOR, "admin"), L: token(LEGACY2, "admin"), S: token(SUPER, "admin"), M: token(MEMBER, "admin"), STU: token(STU, "student") };
const B = "/api/admin/push/campaigns";
const store = (name) => fake.STORE.get(coll(name)) || [];
const logsOf = (id) => store("PushLog").filter((l) => String(l.campaign) === String(id));
const campaignRow = (id) => store("PushCampaign").find((c) => String(c._id) === String(id));
const draft = (extra = {}) => ({ name: "Lahore lunch deals", category: "dealsNearMe", title: "{first_name}, lunch is on us", body: "new deals near {university|your uni} in {city}. tap to see them.", deepLink: { route: "Brands" }, audience: { filters: { cities: ["Lahore"] } }, ...extra });
const PERSONAL = /Stu (lahore|multan|quetta|sukkur)|Admin (Creator|Legacy|Super|Member)|@test\.local|03001234567|ExponentPushToken/;

(async () => {
  const server = start();

  console.log("── flag off");
  for (const [m, u] of [["GET", B], ["POST", B], ["GET", `${B}/deep-links`], ["GET", `${B}/${oid()}`], ["POST", `${B}/${oid()}/send`], ["POST", `${B}/${oid()}/approve`], ["GET", `${B}/${oid()}/results.csv`]]) {
    const r = await call(m, u, { tok: T.S, body: {} });
    check(`${m} ${u.replace(/[a-f0-9]{24}/, ":id")} → 404`, r.status === 404, String(r.status));
  }
  check("the job does nothing", JSON.stringify(await job.tick()) === JSON.stringify({ idle: "flag_off" }));
  let r = await call("GET", "/api/engagement/notification-prefs", { tok: T.STU });
  check("a student's prefs: no campaign categories", r.status === 200 && !("dealsNearMe" in r.json) && !("tdcNews" in r.json), JSON.stringify(r.json));
  await call("PUT", "/api/engagement/notification-prefs", { tok: T.STU, body: { tdcNews: false } });
  check("…and saving one does nothing", !store("EngagementProfile").find((p) => String(p.user) === String(STU)).notifPrefs.tdcNews === false || !("tdcNews" in store("EngagementProfile").find((p) => String(p.user) === String(STU)).notifPrefs));

  console.log("── permission push.approve");
  check("push.approve is a permission (engagement)", P.KEYS.includes("push.approve") && P.PERMISSIONS.find((p) => p.key === "push.approve").group === "engagement");
  const u = (id) => store("User").find((x) => String(x._id) === String(id));
  check("super admin: has it; a legacy admin (every admin today): not; a member given it: has it", access.has(u(SUPER), "push.approve") && !access.has(u(LEGACY2), "push.approve") && access.has(u(MEMBER), "push.approve"));
  check("templates: only super has it (core team doesn't)", P.TEMPLATES.filter((t) => t.permissions.includes("push.approve")).map((t) => t.id).join() === "super");

  process.env.FLAG_PUSH_TARGETING = "on";
  console.log("── students' categories (flag on)");
  r = await call("GET", "/api/engagement/notification-prefs", { tok: T.STU });
  check("GET: the five categories, on by default", r.status === 200 && ["dealsNearMe", "myCampus", "events", "rewards", "tdcNews"].every((k) => r.json[k] === true), JSON.stringify(r.json));
  r = await call("PUT", "/api/engagement/notification-prefs", { tok: T.STU, body: { tdcNews: false, myCampus: "no" } });
  check("PUT: a boolean is saved, anything else ignored", r.status === 200 && r.json.tdcNews === false && r.json.myCampus === true, JSON.stringify(r.json));
  r = await call("GET", "/api/engagement/notification-prefs", { tok: T.STU });
  check("…and read back", r.json.tdcNews === false && r.json.deals === true);
  r = await call("POST", "/api/admin/push/audience/count", { tok: T.C, body: { filters: { cities: ["Lahore"] }, category: "dealsNearMe", campaign: true } });
  check("the live count: the category switched off is not reachable", r.status === 200 && r.json.total === 8 && r.json.reachable === 6 && r.json.notReachable.noToken === 1 && r.json.notReachable.categoryOff === 1, JSON.stringify(r.json));
  {
    // the effective city, the same for the live count and for the job's send query: a student with no own city at a
    // Lahore university and one who wrote "lhr" are in; one with no place at all is not
    const extra = [user(oid(), "student", "Stu lahore uni", { city: "", university: UNI, pushTokens: pt() }), user(oid(), "student", "Stu lahore alias", { city: "lhr", pushTokens: pt() }),
      user(oid(), "student", "Stu lahore none", { city: "", pushTokens: pt() })];
    fake.seed(coll("User"), extra);
    r = await call("POST", "/api/admin/push/audience/count", { tok: T.C, body: { filters: { cities: ["Lahore"] }, category: "dealsNearMe", campaign: true } });
    const sendQ = await reqS("./services/push/audience").userQuery({ cities: ["Lahore"] });
    const sendIds = (await reqS("./models/User").find(sendQ).select("_id").lean()).map((u) => String(u._id));
    check("the effective city: count 10 / reachable 8, and the job's query takes the same two (not the student with no place)",
      r.json.total === 10 && r.json.reachable === 8 && sendIds.length === 10 && sendIds.includes(String(extra[0]._id)) && sendIds.includes(String(extra[1]._id)) && !sendIds.includes(String(extra[2]._id)), JSON.stringify({ total: r.json.total, reachable: r.json.reachable, n: sendIds.length }));
    const gone = new Set(extra.map((u) => String(u._id)));
    fake.STORE.set(coll("User"), fake.STORE.get(coll("User")).filter((u) => !gone.has(String(u._id))));
  }

  console.log("── drafts");
  r = await call("GET", `${B}/deep-links`, { tok: T.C });
  check("deep links: the list (incl. one brand), the placeholders, the limits", r.status === 200 && r.json.items.some((d) => d.route === "Career" && d.param === "jobId") && r.json.items.some((d) => d.route === "OfferScreen" && d.param === "brandId" && !d.optional) && r.json.titleMax === 65 && r.json.bodyMax === 178 && r.json.categories.length === 5, JSON.stringify(r.json).slice(0, 200));
  r = await call("POST", B, { tok: T.STU, body: draft() });
  check("a student → 403", r.status === 403, String(r.status));
  for (const [what, body, re] of [
    ["an unknown category", draft({ category: "spam" }), /category/],
    ["a title over 65", draft({ title: "x".repeat(66) }), /title is 66/],
    ["a message over 178", draft({ body: "x".repeat(179) }), /message is 179/],
    ["an unknown placeholder", draft({ body: "hi {last_name}" }), /Unknown placeholder/],
    ["a broken placeholder", draft({ body: "hi {first_name" }), /placeholder is written/],
    ["a screen not in the list", draft({ deepLink: { route: "AdminPanel" } }), /deepLink.route/],
    ["one brand without its id", draft({ deepLink: { route: "OfferScreen" } }), /brandId is needed/],
    ["one brand with an offer id (the screen opens a brand)", draft({ deepLink: { route: "OfferScreen", params: { offerId: String(oid()) } } }), /takes brandId/],
    ["one brand: an id that isn't a brand account", draft({ deepLink: { route: "OfferScreen", params: { brandId: String(STU) } } }), /isn't a brand/],
    ["an event id that isn't an id", draft({ deepLink: { route: "Events", params: { eventId: "abc" } } }), /must be an id/],
    ["a param the screen doesn't take", draft({ deepLink: { route: "Home", params: { x: 1 } } }), /takes nothing/],
    ["an unknown filter", draft({ audience: { filters: { everyone: true } } }), /unknown filter/],
    ["a schedule in the past", draft({ scheduleAt: "2026-12-14T12:59" }), /already passed/],
    ["a schedule that isn't a time", draft({ scheduleAt: "tomorrow" }), /Karachi date and time/],
  ]) {
    r = await call("POST", B, { tok: T.C, body });
    check(`${what} → 400`, r.status === 400 && re.test(r.json?.message || ""), `${r.status} ${r.json?.message}`);
  }
  r = await call("POST", B, { tok: T.C, body: draft({ deepLink: { route: "Career", params: { jobId: String(oid()) } } }) });
  const small = r.json?._id;
  check("a good draft → 201 draft", r.status === 201 && r.json.status === "draft" && r.json.deepLink.route === "Career" && r.json.deepLink.params.jobId, JSON.stringify(r.json).slice(0, 200));
  r = await call("PUT", `${B}/${small}`, { tok: T.C, body: { deepLink: { route: "OfferScreen", params: { brandId: String(BRAND) } } } });
  check("one brand: a real brand is kept; the push opens it as the app reads it ({ brand: { _id } })", r.status === 200 && r.json.deepLink.params.brandId === String(BRAND) && JSON.stringify(camp.appParams(r.json.deepLink)) === JSON.stringify({ brand: { _id: String(BRAND) } }), JSON.stringify(r.json?.deepLink));
  r = await call("PUT", `${B}/${small}`, { tok: T.C, body: { deepLink: { route: "Brands" }, alsoInbox: true } });
  check("edit a draft", r.status === 200 && r.json.deepLink.route === "Brands" && r.json.alsoInbox === true && r.json.status === "draft");
  r = await call("POST", B, { tok: T.C, body: draft({ name: "to delete" }) });
  const del = r.json._id;
  r = await call("DELETE", `${B}/${del}`, { tok: T.C });
  check("delete a draft", r.status === 200 && !campaignRow(del));

  r = await call("POST", `${B}/${small}/preview`, { tok: T.C, body: {} });
  check("preview: rendered for a sample student, with the fallbacks, the lengths", r.status === 200 && r.json.title === "Ayesha, lunch is on us" && r.json.body === "new deals near LUMS in Lahore. tap to see them." && r.json.withFallbacks.title === "there, lunch is on us" && /your uni in your city/.test(r.json.withFallbacks.body) && r.json.length.titleMax === 65 && r.json.length.bodyMax === 178 && r.json.problem === null, JSON.stringify(r.json));
  r = await call("POST", `${B}/${small}/preview`, { tok: T.C, body: { body: "a long message about the deals near {university} that goes on and on so a collapsed notification cuts it somewhere sensible for sure." } });
  check("…a long message: Android cuts it at 48, iOS at 110, with …", r.json.android.body.length === 48 && r.json.android.body.endsWith("…") && r.json.ios.body.length <= 110 && r.json.ios.body.endsWith("…") && r.json.body.length > 110, JSON.stringify(r.json));
  r = await call("POST", `${B}/${small}/preview`, { tok: T.C, body: { title: "x".repeat(70) } });
  check("preview of a too-long title: shown, with the problem", r.status === 200 && /at most 65/.test(r.json.problem || ""));

  const studentLogs = () => store("PushLog").filter((l) => String(l.user) !== String(CREATOR));
  r = await call("POST", `${B}/${small}/test`, { tok: T.C });
  const testLog = store("PushLog").find((l) => String(l.user) === String(CREATOR));
  check("send test to me: the admin's own phone only, \"[test]\" title, rendered with the admin's own details", r.status === 200 && r.json.sent === true && testLog && testLog.title.startsWith("[test] Admin, lunch") && studentLogs().length === 0 && !testLog.campaign, JSON.stringify(r.json) + " " + testLog?.title);

  console.log("── submit and approval");
  r = await call("POST", `${B}/${small}/approve`, { tok: T.S });
  check("approve a draft → 409", r.status === 409);
  r = await call("POST", `${B}/${small}/send`, { tok: T.C });
  check("send a draft → 409", r.status === 409);
  r = await call("POST", `${B}/${small}/submit`, { tok: T.C });
  check("submit 6 reachable → approved (no second admin needed), the audience frozen", r.status === 200 && r.json.status === "approved" && r.json.reachableAtSubmit === 6 && r.json.approval.required === false && r.json.audienceSnapshot.filters.cities[0] === "Lahore" && r.json.count.notReachable.categoryOff === 1, JSON.stringify(r.json).slice(0, 300));

  r = await call("POST", B, { tok: T.C, body: draft({ name: "Multan everyone", category: "tdcNews", title: "hello {city}", body: "tdc news for {first_name}.", deepLink: { route: "Home" }, audience: { filters: { cities: ["Multan"] } } }) });
  const big = r.json._id;
  r = await call("POST", `${B}/${big}/submit`, { tok: T.C });
  check("submit 1,005 reachable → pending_approval", r.status === 200 && r.json.status === "pending_approval" && r.json.approval.required === true && r.json.reachableAtSubmit === 1005, JSON.stringify(r.json).slice(0, 200));
  r = await call("POST", `${B}/${big}/send`, { tok: T.C });
  check("send before approval → 409 (waiting for another admin)", r.status === 409 && /approval/.test(r.json.message), JSON.stringify(r.json));
  r = await call("POST", `${B}/${big}/approve`, { tok: T.C });
  check("the creator can't approve their own → 403", r.status === 403 && r.json.error === "SECOND_ADMIN_NEEDED", JSON.stringify(r.json));
  r = await call("POST", `${B}/${big}/approve`, { tok: T.L });
  check("another admin without push.approve (legacy) → 403", r.status === 403 && r.json.permission === "push.approve", JSON.stringify(r.json));
  r = await call("POST", `${B}/${big}/approve`, { tok: T.M });
  check("a member given push.approve → approved", r.status === 200 && r.json.status === "approved" && String(r.json.approval.approvedBy) === String(MEMBER), JSON.stringify(r.json).slice(0, 200));
  r = await call("PUT", `${B}/${big}`, { tok: T.L, body: { body: "tdc news for {first_name}!" } });
  check("an edit after approval → back to draft, approval cleared", r.status === 200 && r.json.status === "draft" && !r.json.approval.approvedBy && r.json.reachableAtSubmit === null);
  r = await call("POST", `${B}/${big}/submit`, { tok: T.C });
  r = await call("POST", `${B}/${big}/approve`, { tok: T.L });
  check("the last editor can't approve → 403", r.status === 403 && r.json.error === "SECOND_ADMIN_NEEDED");
  r = await call("POST", `${B}/${big}/approve`, { tok: T.S });
  check("a super admin → approved", r.status === 200 && r.json.status === "approved");

  console.log("── scheduling (Karachi time)");
  r = await call("POST", B, { tok: T.C, body: draft({ name: "Quetta later", category: "events", title: "events tonight", body: "see what's on in {city}.", deepLink: { route: "Events", params: { eventId: String(oid()) } }, audience: { filters: { cities: ["Quetta"] } } }) });
  const later = r.json._id;
  await call("POST", `${B}/${later}/submit`, { tok: T.C });
  r = await call("POST", `${B}/${later}/send`, { tok: T.C, body: { scheduleAt: "2026-12-14T12:00" } });
  check("send at a time in the past → 400", r.status === 400 && /already passed/.test(r.json.message), JSON.stringify(r.json));
  r = await call("POST", `${B}/${later}/send`, { tok: T.C, body: { scheduleAt: "2026-12-14T18:30" } });
  check("send at 18:30 Karachi → scheduled, stored 13:30 UTC, shown 18:30", r.status === 200 && r.json.status === "scheduled" && new RealDate(r.json.scheduleAt).toISOString() === "2026-12-14T13:30:00.000Z" && r.json.scheduleAtKarachi === "2026-12-14 18:30", JSON.stringify(r.json).slice(0, 300));
  r = await call("POST", `${B}/${later}/reschedule`, { tok: T.C, body: { scheduleAt: "2026-12-14T09:00" } });
  check("reschedule into the past → 400", r.status === 400);
  r = await call("POST", `${B}/${later}/reschedule`, { tok: T.C, body: { scheduleAt: "2026-12-14T19:00" } });
  check("reschedule to 19:00 before it starts", r.status === 200 && r.json.scheduleAtKarachi === "2026-12-14 19:00");
  let t = await job.tick({ now: new Date() });
  check("the job before it's due: not started", campaignRow(later).status === "scheduled", JSON.stringify(t));
  at("2026-12-14T14:00:00.000Z");
  t = await job.tick({ now: new Date() });
  check("the job when due: started and sent (3 students, Events with the event id)", campaignRow(later).status === "sent" && logsOf(later).length === 3 && logsOf(later)[0].data.route === "Events" && logsOf(later)[0].data.params.openEventId, JSON.stringify(t) + JSON.stringify(campaignRow(later).counts));
  r = await call("POST", `${B}/${later}/reschedule`, { tok: T.C, body: { scheduleAt: "2026-12-15T19:00" } });
  check("reschedule after it started → 409", r.status === 409, JSON.stringify(r).slice(0,300));
  r = await call("POST", `${B}/${later}/cancel`, { tok: T.C });
  check("cancel after it was sent → 409", r.status === 409);

  r = await call("POST", B, { tok: T.C, body: draft({ name: "Sukkur cancelled", category: "rewards", title: "a reward", body: "claim it.", deepLink: { route: "Rewards" }, audience: { filters: { cities: ["Sukkur"] } } }) });
  const cancelled = r.json._id;
  await call("POST", `${B}/${cancelled}/submit`, { tok: T.C });
  r = await call("POST", `${B}/${cancelled}/send`, { tok: T.C, body: { scheduleAt: "2026-12-14T20:00" } });
  r = await call("POST", `${B}/${cancelled}/cancel`, { tok: T.C });
  check("cancel a scheduled campaign before it starts", r.status === 200 && r.json.status === "cancelled", JSON.stringify(r).slice(0,300));
  at("2026-12-14T16:00:00.000Z");
  await job.tick({ now: new Date() });
  check("…the job never starts it", campaignRow(cancelled).status === "cancelled" && logsOf(cancelled).length === 0);

  console.log("── the job: sending");
  at("2026-12-14T08:30:00.000Z");
  r = await call("POST", `${B}/${small}/send`, { tok: T.C });
  check("send now → sending", r.status === 200 && r.json.status === "sending");
  t = await job.tick({ now: new Date() });
  const sl = logsOf(small);
  const row = campaignRow(small);
  check("small: sent to the 6 reachable, each PushLog with the campaign, tracked", row.status === "sent" && sl.length === 6 && sl.every((l) => l.tracked === true && l.status === "sent" && l.data.campaignId === String(small)), JSON.stringify(t) + JSON.stringify(row.counts));
  check("…counts: targeted 8, sent 6, skipped pref_off 1 and no_token 1, failed 0", row.counts.targeted === 8 && row.counts.sent === 6 && row.counts.failed === 0 && row.counts.skipped.pref_off === 1 && row.counts.skipped.no_token === 1, JSON.stringify(row.counts));
  check("…placeholders per student: first name, university, city", sl.some((l) => l.title === "Stu, lunch is on us") && sl.some((l) => /Sample University in Lahore/.test(l.body)) && sl.some((l) => /Tiny College/.test(l.body)), sl.map((l) => l.title + " | " + l.body).slice(0, 2).join(" ; "));
  check("…the deep link in the data (Brands)", sl.every((l) => l.data.route === "Brands"));
  const inbox = store("Notification").filter((n) => n.metadata?.campaignId === String(small));
  check("…alsoInbox: 8 inbox rows, no second push (skipPush)", inbox.length === 8 && row.counts.inbox === 8 && inbox.every((n) => n.metadata.skipPush === true) && studentLogs().filter((l) => !l.campaign).length === 0, `${inbox.length} ${studentLogs().filter((l) => !l.campaign).length}`);

  console.log("── the job: batches, crash and resume, pause, cancel");
  r = await call("POST", `${B}/${big}/send`, { tok: T.C });
  t = await job.tick({ now: new Date(), maxBatches: 2 });
  let br = campaignRow(big);
  check("two batches of 200: cursor saved after each, still sending", br.status === "sending" && br.cursor.batches === 2 && br.counts.targeted === 400 && br.counts.sent === 400 && logsOf(big).length === 400 && br.lockedUntil === null, JSON.stringify(t) + JSON.stringify(br.counts));
  // a crash in the middle of the next run: the lease is held, nothing else may send
  br.lockedUntil = new Date(RealDate.parse("2026-12-14T08:34:00.000Z"));
  t = await job.tick({ now: new Date(), maxBatches: 2 });
  check("a held lease (crashed run): nothing sent", logsOf(big).length === 400 && t.idle === "nothing_to_send", JSON.stringify(t));
  at("2026-12-14T08:40:00.000Z");
  t = await job.tick({ now: new Date(), maxBatches: 1 });
  br = campaignRow(big);
  check("after the lease runs out: resumes after the saved cursor", br.cursor.batches === 3 && logsOf(big).length === 600, JSON.stringify(br.counts));
  // a crash in the middle of the next batch: 50 students got it, then the run died (no cursor saved, lease held)
  const gw0 = reqS("./services/engagement/pushGateway");
  const nextIds = store("User").filter((x) => G.multan.some((m) => String(m) === String(x._id))).map((x) => x._id).filter((id) => String(id) > String(br.cursor.lastUserId)).sort((a, b) => (String(a) < String(b) ? -1 : 1)).slice(0, 50);
  for (const id of nextIds) await gw0.send(id, { type: "campaign", pref: "tdcNews", title: "x", body: "y", data: {}, budgetClass: "broadcast", campaignId: String(big) });
  t = await job.tick({ now: new Date(), maxBatches: 1 });
  br = campaignRow(big);
  const twice = new Map(); for (const l of logsOf(big)) twice.set(String(l.user), (twice.get(String(l.user)) || 0) + 1);
  check("after a crash mid-batch: the 50 who already got it are left out, nobody twice", logsOf(big).length === 800 && [...twice.values()].every((n) => n === 1) && br.counts.targeted === 750 && br.cursor.batches === 4, `${logsOf(big).length} ${br.counts.targeted} ${br.cursor.batches}`);
  r = await call("POST", `${B}/${big}/pause`, { tok: T.S });
  check("pause", r.status === 200 && r.json.status === "paused");
  t = await job.tick({ now: new Date() });
  check("paused: the job sends nothing", logsOf(big).length === 800, JSON.stringify(t));
  r = await call("POST", `${B}/${big}/resume`, { tok: T.S });
  check("resume → sending", r.status === 200 && r.json.status === "sending");
  t = await job.tick({ now: new Date() });
  br = campaignRow(big);
  const perStudent = new Map(); for (const l of logsOf(big)) perStudent.set(String(l.user), (perStudent.get(String(l.user)) || 0) + 1);
  check("finished: 1,005 students, each exactly once (the campaign's counts leave out the 50 sent before the crash)", br.status === "sent" && br.counts.targeted === 955 && br.counts.sent === 955 && perStudent.size === 1005 && [...perStudent.values()].every((n) => n === 1) && br.finishedAt, JSON.stringify(br.counts));
  r = await call("POST", `${B}/${big}/pause`, { tok: T.S });
  check("pause after it finished → 409", r.status === 409);

  console.log("── quiet hours");
  // the Sukkur students again, a new campaign, at 23:30 Karachi
  r = await call("POST", B, { tok: T.C, body: draft({ name: "Sukkur night", category: "myCampus", title: "campus", body: "news.", deepLink: { route: "Home" }, audience: { filters: { cities: ["Sukkur"] } } }) });
  const night = r.json._id;
  await call("POST", `${B}/${night}/submit`, { tok: T.C });
  at("2026-12-14T18:30:00.000Z");
  r = await call("POST", `${B}/${night}/send`, { tok: T.C });
  t = await job.tick({ now: new Date() });
  check("23:30 Karachi: waits until 09:00 Karachi (04:00 UTC), nothing sent", campaignRow(night).waitUntil?.toISOString() === "2026-12-15T04:00:00.000Z" && logsOf(night).length === 0 && campaignRow(night).status === "sending", JSON.stringify(t));
  at("2026-12-15T03:59:00.000Z");
  await job.tick({ now: new Date() });
  check("08:59: still waiting", logsOf(night).length === 0);
  at("2026-12-15T04:00:00.000Z");
  await job.tick({ now: new Date() });
  check("09:00: sent", campaignRow(night).status === "sent" && logsOf(night).length === 3, JSON.stringify(campaignRow(night).counts));
  process.env.PUSH_CAMPAIGN_RESUME_HOUR = "10";
  check("PUSH_CAMPAIGN_RESUME_HOUR=10: resumes at 10:00 Karachi", camp.nextResume(new RealDate("2026-12-14T18:30:00.000Z")).toISOString() === "2026-12-15T05:00:00.000Z");
  delete process.env.PUSH_CAMPAIGN_RESUME_HOUR;
  check("default: 09:00 Karachi; 02:00 Karachi → 09:00 the same day", camp.nextResume(new RealDate("2026-12-14T21:00:00.000Z")).toISOString() === "2026-12-15T04:00:00.000Z");

  console.log("── results");
  at("2026-12-14T09:00:00.000Z");
  // delivered: 4 receipts ok; opened: 3; 48 h actions for the small campaign's students
  sl.slice(0, 4).forEach((l) => { l.receiptStatus = "ok"; l.deliveredAt = new Date(); });
  for (const l of sl.slice(0, 3)) { const s = store("User").find((x) => String(x._id) === String(l.user)); r = await call("POST", `/api/notification/push-opened/${l._id}`, { tok: token(s._id, "student") }); }
  const sent0 = new RealDate(sl[0].sentAt);
  fake.seed(coll("EngagementEvent"), [
    { _id: oid(), user: sl[0].user, name: "app_open", dayKey: "2026-12-14", createdAt: new Date(+sent0 + 3600e3) },
    { _id: oid(), user: sl[1].user, name: "app_open", dayKey: "2026-12-17", createdAt: new Date(+sent0 + 72 * 3600e3) }, // after 48 h: not counted
  ]);
  fake.seed(coll("PromoCode"), [{ _id: oid(), student: sl[0].user, code: "X1", createdAt: new Date(+sent0 + 7200e3) }]);
  fake.seed(coll("RewardRedemption"), [{ _id: oid(), user: sl[2].user, createdAt: new Date(+sent0 + 7200e3) }]);
  fake.seed(coll("JobApplication"), [{ _id: oid(), userId: sl[3].user, appliedAt: new Date(+sent0 - 3600e3) }]); // before the push: not counted
  r = await call("GET", `${B}/${small}/results`, { tok: T.C });
  const R = r.json;
  check("results: targeted, sent, skipped by reason, failed, inbox", r.status === 200 && R.targeted === 8 && R.sent === 6 && R.skipped.pref_off === 1 && R.failed === 0 && R.inbox === 8, JSON.stringify(R).slice(0, 300));
  check("…delivered 4, opened 3", R.delivered === 4 && R.opened === 3, `${R.delivered} ${R.opened}`);
  check("…48 h actions: app open 1, deal claim 1, reward claim 1, job application 0 (before the push), any 2", R.actions48h.appOpen === 1 && R.actions48h.dealClaim === 1 && R.actions48h.rewardClaim === 1 && R.actions48h.jobApplication === 0 && R.actions48h.any === 2, JSON.stringify(R.actions48h));
  const sampleUni = R.byUniversity.find((g) => g.name === "Sample University");
  check("…by university: Sample University (5 sent), Tiny College (1) folded into other", sampleUni?.students === 5 && R.byUniversity.find((g) => g.name === "other")?.students === 1 && !R.byUniversity.some((g) => g.name === "Tiny College"), JSON.stringify(R.byUniversity));
  check("…by city: Lahore 6", R.byCity.length === 1 && R.byCity[0].name === "Lahore" && R.byCity[0].students === 6, JSON.stringify(R.byCity));
  check("…counts only: no name, e-mail, phone, token or student id", !PERSONAL.test(JSON.stringify(R)) && !people.some((p) => JSON.stringify(R).includes(String(p._id))));
  r = await call("GET", `${B}/${small}/results.csv`, { tok: T.C });
  check("CSV: a file of counts (section, name, students, sent, opened)", r.status === 200 && r.text.startsWith("section,name,students,sent,opened\n") && /total,sent,6/.test(r.text) && /university,Sample University,5,5,/.test(r.text) && /university,other,1,1,/.test(r.text), r.text.slice(0, 300));
  check("…no name, e-mail, phone, token or student id", !PERSONAL.test(r.text) && !people.some((p) => r.text.includes(String(p._id))));
  r = await call("GET", B, { tok: T.C });
  check("the list: newest first, with statuses", r.status === 200 && r.json.items.length === 5 && r.json.items.every((x, i, a) => !i || +new RealDate(a[i - 1].createdAt) >= +new RealDate(x.createdAt)) && r.json.items.every((x) => x.status) && r.json.approvalOver === 1000, JSON.stringify(r.json.items?.map((x) => [x.name, x.createdAt])));

  console.log("── the gateway without a campaign: as before");
  const gw = reqS("./services/engagement/pushGateway");
  at("2026-12-16T08:00:00.000Z");
  const res = await gw.send(G.quetta[0], { type: "daily_drop", title: "drop", body: "today", data: { route: "Home" } });
  const plain = store("PushLog").find((l) => l.title === "drop");
  check("no campaign field, not tracked (pushOpenTracking off)", res.sent === true && plain && !("campaign" in plain) && !plain.tracked, JSON.stringify(res));

  console.log("── recorded");
  const ev = store("DomainEvent").map((e) => e.type);
  check("domain events for each action", ["created", "updated", "deleted", "tested", "submitted", "approved", "scheduled", "rescheduled", "started", "paused", "resumed", "cancelled", "sent"].every((x) => ev.includes(`push.campaign.${x}`)), [...new Set(ev)].join(","));

  console.log("── the job in server.js");
  const serverSrc = require("fs").readFileSync(path.join(process.argv[2] || path.join(__dirname, "..", ".."), "server.js"), "utf8");
  check("server.js starts it only when the job is on (JOB_PUSH_CAMPAIGNS)", /if \(jobEnabled\("pushCampaigns"\)\) \{\s*\n\s*require\("\.\/services\/push\/campaignJob"\)\.start\(\);/.test(serverSrc));
  check("a known job, listed in the startup line", /pushCampaigns/.test(flags.describeJobs()));

  console.log("── flag scoped to one admin");
  process.env.FLAG_PUSH_TARGETING = `ids:${SUPER}`;
  r = await call("GET", B, { tok: T.C });
  check("another admin → 404", r.status === 404);
  r = await call("GET", B, { tok: T.S });
  check("that admin → 200", r.status === 200);

  finish(server);
})().catch((e) => { console.error("CRASH", e); process.exit(1); });
