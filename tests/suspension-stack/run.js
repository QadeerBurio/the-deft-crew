// fix/suspension-check: the account suspension end to end, through the real routes, a real socket.io server and the
// jobs site, on in-memory data (fake-mongo). Enforcement is on IN THIS PROCESS ONLY (FLAG_ACCOUNT_STATUS_ENFORCE set
// here, never in a real environment). Every account below is made up.
//   admin       suspend a student (1 day, e-mail), a brand (custom day = end of that day in Karachi), an employer
//               (permanently); extend; lift; refusals (self, an admin, a past day, a short note); history; the list
//               and its filters; appeals lift / keep with a reply; the "enforcement is off" switch
//   new app     (X-TDC-Suspension: 1) 403 ACCOUNT_SUSPENDED everywhere but the allowed routes; the suspended screen's
//               data; one open appeal; delete account works; codes refused at the brand with the message; posts,
//               listings, confessions hidden; no pushes; its live socket dropped
//   old app     (no header) 401 on requests, /me 401, login 403 and no token: exactly as before
//   brand       its portal answers 403 (the suspended screen); offers and brand page hidden; revenue history kept
//   employer    jobs hidden in the app and on the jobs site; the jobs site's log-in says why (Karachi time)
//   minute job  time passes → active, one push + one e-mail, a restart sends nothing more
//   untouched   accounts nobody suspended (one with no status field at all) are never written
//   node tests/suspension-stack/run.js [serverDir]          checks, then exits
//   node tests/suspension-stack/run.js [serverDir] --serve  also stays up on 127.0.0.1:5799 (screenshots)
const path = require("path");
const Module = require("module");
const SERVE = process.argv.includes("--serve");
const SECRET = "jobs-proxy-secret-for-tests-only";
process.env.JOBS_PROXY_SECRET = SECRET;

// mail: counted (the harness's stub answers every send; this one counts what the suspension sends)
const mails = [];
const prevLoad = Module._load;
const h = require("../hiring-fixes/harness")(process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : undefined, {
  extraRoutes: [
    ["/api/auth", "./routes/auth.routes"],
    ["/api/account", "./routes/account.routes"],
    ["/api/admin/suspensions", "./routes/adminSuspensions.routes"],
    ["/api/admin", "./routes/admin.routes"],
    ["/api/offers", "./routes/offer.routes"],
    ["/api/brands", "./routes/brands.routes"],
    ["/api/listings", "./routes/listing.routes"],
    ["/api/social", "./routes/social.routes"],
    ["/api/promo-codes", "./routes/promoCode.routes"],
    ["/api/brand-revenue", "./routes/brandRevenue.routes"],
    ["/api/jobs-web", "./routes/jobsWeb.routes"],
  ],
  models: ["OtpCode", "University", "AccountAppeal", "Offer", "Listing", "Post", "Confession", "Branch", "BlockedUser", "PromoCode", "LoyaltyReward", "SurplusOrder", "RewardRedemption", "RedemptionArchive", "AdminActionLog"],
});
const harnessLoad = Module._load;
Module._load = function (request, parent, isMain) {
  const resolved = (() => { try { return Module._resolveFilename(request, parent, isMain); } catch { return ""; } })();
  if (resolved.endsWith(path.join("utils", "mailer.js"))) return { sendMail: async (m) => { mails.push({ kind: m.kind, to: m.to }); return { sent: true }; }, logMailerStatus: () => {}, mailProvider: "test" };
  return harnessLoad.apply(this, arguments);
};
void prevLoad;
const { reqS, app, call, check, oid, user, token, fake, coll, rows } = h;
const bcrypt = reqS("bcryptjs");
const PW = "pass-1234";
const HASH = bcrypt.hashSync(PW, 4);
const DAY = 864e5;
const NEW = { "x-tdc-suspension": "1" };

const id = {};
for (const k of ["admin", "admin2", "s1", "s2", "s3", "s4", "s5", "plain", "brand", "brand2", "emp", "offer1", "offer2", "job1", "listing1", "post1", "conf1", "conf2", "promo1", "uni"]) id[k] = oid();
const u = (k, role, name, extra = {}) => ({ ...user(id[k], role, name, extra), password: HASH, emailVerified: true });
const seed = [
  u("admin", "admin", "Ayesha Admin"), u("admin2", "admin", "Other Admin"),
  u("s1", "student", "Sana Ahmed", { accountStatus: "active", pushTokens: [{ token: "ExponentPushToken[s1-test]" }], universityName: "SZABIST" }),
  u("s2", "student", "Taha Khan", { accountStatus: "active" }),
  u("s3", "student", "Umar Farooq", { accountStatus: "active", pushTokens: [{ token: "ExponentPushToken[s3-test]" }] }),
  u("s4", "student", "Delete Me", { accountStatus: "active" }),
  u("s5", "student", "Zara Poster", { accountStatus: "active" }),
  u("plain", "student", "No Status"),
  u("brand", "brand", "Quick Bites", { brandName: "Quick Bites", brandApprovalStatus: "approved", accountStatus: "active" }),
  u("brand2", "brand", "Corner Cafe", { brandName: "Corner Cafe", brandApprovalStatus: "approved", accountStatus: "active" }),
  u("emp", "employee", "Hire Fast", { companyName: "Hire Fast Co", accountStatus: "active" }),
];
delete seed.find((x) => String(x._id) === String(id.plain)).accountStatus; // an account from before accountStatus existed
fake.seed(coll("User"), seed);
fake.seed(coll("Offer"), [
  { _id: id.offer1, brand: id.brand, title: "Quick 15%", discountPercentage: 15, status: "active", image: "https://x.test/a.jpg", claimedBy: [id.s1], redemptions: [{ _id: oid(), student: id.s2, billAmount: 2000, savedAmount: 300, redeemedAt: new Date(Date.now() - 3 * DAY) }], createdAt: new Date() },
  { _id: id.offer2, brand: id.brand2, title: "Corner 10%", discountPercentage: 10, status: "active", image: "https://x.test/b.jpg", claimedBy: [id.s1], redemptions: [], createdAt: new Date() },
]);
fake.seed(coll("PromoCode"), [{ _id: id.promo1, code: "CORNER1", offer: id.offer2, student: id.s1, brand: id.brand2, discountPercentage: 10, status: "active", expiresAt: new Date(Date.now() + 10 * DAY), offerTitle: "Corner 10%" }]);
fake.seed(coll("Job"), [{ _id: id.job1, title: "Intern", companyName: "Hire Fast Co", postedBy: id.emp, active: true, type: "Internship", location: "Karachi, Pakistan", citySlug: "karachi", applicationDeadline: new Date(Date.now() + 30 * DAY), createdAt: new Date(), archivedAt: null }]);
fake.seed(coll("Listing"), [{ _id: id.listing1, ownerId: id.s5, title: "Guitar lessons", type: "offer", status: "open", createdAt: new Date() }]);
fake.seed(coll("Post"), [{ _id: id.post1, author: id.s5, content: "hello", category: "General", likes: [], comments: [], createdAt: new Date() }]);
fake.seed(coll("Confession"), [
  { _id: id.conf1, authorId: id.s5, content: "from the suspended one", likes: [], comments: [], createdAt: new Date() },
  { _id: id.conf2, authorId: id.s2, content: "from someone else", likes: [], comments: [], createdAt: new Date(Date.now() - 1000) },
]);

const T = Object.fromEntries(Object.keys(id).map((k) => { const s = seed.find((x) => String(x._id) === String(id[k])); return [k, s ? token(id[k], s.role) : null]; }));
const doc = (k) => rows("User", (r) => String(r._id) === String(id[k]))[0];
const snap = (k) => JSON.stringify(doc(k));
const A = "/api/admin/suspensions";
const adminPost = (path, body, who = "admin") => call("POST", `${A}${path}`, { tok: T[who], body });
const login = (k, headers = {}) => call("POST", "/api/auth/login", { body: { email: doc(k).email, password: PW }, headers: { "x-forwarded-for": `198.51.100.${Object.keys(id).indexOf(k) + 1}`, ...headers } });
const SITE = { origin: "https://jobs.gettdc.pk", "x-tdc-jobs": "1", "x-tdc-jobs-proxy": SECRET, "x-tdc-visitor-ip": "203.0.113.7" };
const karachi = /^\d{1,2} [A-Z][a-z]{2} \d{4}, \d{1,2}:\d{2} [ap]m \(Karachi time\)$/;

(async () => {
  const server = h.start();
  const { Server } = reqS("socket.io");
  const io = new Server(server);
  app.set("io", io);
  reqS("./socket/chatHandlers").attach(io);
  const { io: client } = reqS("socket.io-client");
  const suspension = reqS("./services/suspension");
  const accountStatus = reqS("./services/accountStatus");
  const gateway = reqS("./services/engagement/pushGateway");
  const pushes = [];
  const realPush = gateway.sendPushToUser;
  gateway.sendPushToUser = async (uid, p) => { pushes.push(String(uid)); return realPush(uid, p); };
  const before = { plain: snap("plain"), s2: snap("s2"), brand2: snap("brand2"), admin2: snap("admin2") };
  const port = server.address().port;
  let r;

  if (SERVE) {
    // the screenshots drive the portal and the jobs site against this (fixed port); two test-only controls
    process.env.FLAG_ACCOUNT_STATUS_ENFORCE = "on"; // in this process only
    process.env.FLAG_JOBS_SITE_V1 = "on";
    app.get("/__test/tick", async (req, res) => res.json(await reqS("./services/suspensionExpiry").tick(new Date(Date.now() + Number(req.query.days || 0) * DAY))));
    app.get("/__test/enforce", (req, res) => { process.env.FLAG_ACCOUNT_STATUS_ENFORCE = req.query.on === "1" ? "on" : "off"; suspension.bustHidden(); accountStatus.bust(); res.json({ ok: true }); });
    app.get("/__test/ids", (req, res) => res.json(Object.fromEntries(Object.entries(id).map(([k, v]) => [k, String(v)]))));
    app.get("/__test/mails", (req, res) => res.json({ mails, pushes }));
    const fixed = app.listen(5799);
    new Server(fixed);
    console.log("SERVING on 127.0.0.1:5799 (enforcement on in this process only)");
    return;
  }

  console.log("-- enforcement off (the switch): saved, nothing blocked, the dialog's note");
  delete process.env.FLAG_ACCOUNT_STATUS_ENFORCE;
  r = await call("GET", `${A}/meta`, { tok: T.admin });
  check("meta: enforcement not configured → the portal shows 'enforcement is off'", r.status === 200 && r.json?.enforcementConfigured === false, r.text);
  process.env.FLAG_ACCOUNT_STATUS_ENFORCE = "on"; // in this process only
  suspension.bustHidden(); accountStatus.bust();
  r = await call("GET", `${A}/meta`, { tok: T.admin });
  check("meta: on → no note", r.json?.enforcementConfigured === true, r.text);

  console.log("-- admin refusals");
  r = await adminPost(`/users/${id.admin}/suspend`, { duration: "1d", code: "spam", note: "spam" });
  check("yourself → 400 SELF", r.status === 400 && r.json?.code === "SELF", r.text);
  r = await adminPost(`/users/${id.admin2}/suspend`, { duration: "1d", code: "spam", note: "spam" });
  check("an admin → 400 ADMIN_ACCOUNT", r.status === 400 && r.json?.code === "ADMIN_ACCOUNT", r.text);
  r = await adminPost(`/users/${id.s1}/suspend`, { duration: "custom", date: "2020-01-01", code: "spam", note: "spam links" });
  check("a past day → 400 DATE_PASSED", r.status === 400 && r.json?.code === "DATE_PASSED", r.text);
  r = await adminPost(`/users/${id.s1}/suspend`, { duration: "1d", code: "spam", note: "x" });
  check("a short note → 400 NOTE_REQUIRED", r.status === 400 && r.json?.code === "NOTE_REQUIRED", r.text);

  console.log("-- a student's live socket");
  const sock = client(`http://127.0.0.1:${port}`, { auth: { token: T.s1 }, transports: ["websocket"], reconnection: false });
  await new Promise((ok) => { sock.on("connect", ok); setTimeout(ok, 3000); });
  await new Promise((ok) => setTimeout(ok, 300)); // the handshake's identity check
  check("the student is connected", sock.connected);
  const dropped = new Promise((ok) => { sock.on("disconnect", () => ok(true)); setTimeout(() => ok(false), 3000); });

  console.log("-- suspend: student 1 day (e-mail), brand to a day (Karachi), employer permanently");
  const t0 = Date.now();
  r = await adminPost(`/users/${id.s1}/suspend`, { duration: "1d", code: "code_misuse", note: "shared codes in a group chat", notify: true });
  check("student: 1 day, until in Karachi time", r.status === 200 && Math.abs(+new Date(r.json.until) - (t0 + DAY)) < 5000 && /\d{4}, \d{1,2}:\d{2} [ap]m/.test(r.json.untilText), r.text);
  check("…the e-mail went (account_suspended)", mails.some((m) => m.kind === "account_suspended"));
  check("…its live socket was dropped", await dropped);
  sock.close();
  const day = reqS("./utils/karachiTime").dayKey(new Date(Date.now() + 5 * DAY));
  r = await adminPost(`/users/${id.brand}/suspend`, { duration: "custom", date: day, code: "fake_account", note: "not a real shop" });
  check("brand: to a day = 23:59:59.999 that day in Karachi", r.status === 200 && +new Date(r.json.until) === +new Date(`${day}T23:59:59.999+05:00`), r.text);
  r = await adminPost(`/users/${id.emp}/suspend`, { duration: "permanent", code: "abuse", note: "abusive messages to students" });
  check("employer: permanently (until null)", r.status === 200 && r.json.until === null && r.json.permanent === true, r.text);
  r = await adminPost(`/users/${id.s1}/extend`, { duration: "7d", note: "more evidence" });
  check("extend the student to 7 days", r.status === 200 && Math.abs(+new Date(r.json.until) - (Date.now() + 7 * DAY)) < 5000, r.text);
  r = await call("GET", `${A}/users/${id.s1}`, { tok: T.admin });
  check("history (newest first): extend, suspend, by the admin", r.json?.history?.map((x) => x.action).join(",") === "extend,suspend" && r.json.history[1].byName === "Ayesha Admin", JSON.stringify(r.json?.history));

  console.log("-- the new app (header): 403 everywhere but the allowed routes");
  r = await login("s1", NEW);
  check("login → token + the suspension (Karachi time, the reason in words)", r.status === 200 && !!r.json?.token && karachi.test(r.json.suspension?.untilText || "") && r.json.suspension.reason === "misusing discount codes", r.text.slice(0, 300));
  check("…never the admin's note", !/group chat/.test(r.text));
  for (const [m, url] of [["GET", "/api/listings/mine"], ["GET", "/api/offers/claimed"], ["GET", "/api/social/feed"], ["GET", "/api/jobs/my-applications"], ["POST", "/api/listings"]]) {
    r = await call(m, url, { tok: T.s1, headers: NEW, body: m === "POST" ? { title: "x" } : undefined });
    check(`${m} ${url} → 403 ACCOUNT_SUSPENDED`, r.status === 403 && r.json?.code === "ACCOUNT_SUSPENDED" && !!r.json.until, `${r.status} ${r.text.slice(0, 120)}`);
  }
  r = await call("GET", "/api/auth/me", { tok: T.s1, headers: NEW });
  check("allowed: /auth/me → 200 with the suspension", r.status === 200 && r.json?.suspension?.suspended === true, r.text.slice(0, 200));
  r = await call("GET", "/api/account/suspension", { tok: T.s1, headers: NEW });
  check("allowed: the suspended screen's data", r.status === 200 && r.json?.suspended === true && r.json.canAppeal === true && !/group chat/.test(r.text), r.text);
  r = await call("POST", "/api/account/appeal", { tok: T.s1, headers: NEW, body: { text: "I shared it with my sister only, sorry." } });
  check("allowed: an appeal → 201", r.status === 201, r.text);
  r = await call("POST", "/api/account/appeal", { tok: T.s1, headers: NEW, body: { text: "Second one while the first is open." } });
  check("…one open at a time → 409", r.status === 409 && r.json?.code === "APPEAL_OPEN", r.text);

  console.log("-- the old app (no header): exactly as before");
  r = await call("GET", "/api/auth/me", { tok: T.s1 });
  check("/auth/me → 401 (signs out)", r.status === 401 && r.json?.code === "ACCOUNT_SUSPENDED" && !("suspended" in r.json), r.text);
  r = await call("GET", "/api/listings/mine", { tok: T.s1 });
  check("a request → 401", r.status === 401, r.text);
  r = await login("s1");
  check("login → 403, no token", r.status === 403 && !r.json?.token && /paused/.test(r.json?.message || ""), r.text);

  console.log("-- codes refused at the brand, with the message");
  r = await call("POST", "/api/offers/redeem-payment", { tok: T.brand2, body: { offerId: String(id.offer2), userId: String(id.s1), billAmount: 1000 } });
  check("QR / counter → 403 STUDENT_PAUSED with the plain message", r.status === 403 && r.json?.code === "STUDENT_PAUSED" && /paused/.test(r.json.message), r.text);
  r = await call("POST", "/api/promo-codes/verify", { tok: T.brand2, body: { promoCode: "CORNER1", offerId: String(id.offer2), billAmount: 1000 } });
  check("promo code → 403 STUDENT_PAUSED, the code stays active", r.status === 403 && r.json?.code === "STUDENT_PAUSED" && rows("PromoCode", (p) => String(p._id) === String(id.promo1))[0].status === "active", r.text);

  console.log("-- no pushes to the suspended student");
  r = await realPush(id.s1, { title: "t", body: "b" });
  check("a push → not sent (suspended)", r?.reason === "suspended", JSON.stringify(r));

  console.log("-- delete account while suspended");
  await adminPost(`/users/${id.s4}/suspend`, { duration: "3d", code: "spam", note: "spam links" });
  r = await call("DELETE", "/api/auth/delete-account", { tok: T.s4, headers: NEW });
  check("allowed: DELETE /auth/delete-account → 200, the account is gone", r.status === 200 && !doc("s4"), r.text);

  console.log("-- content hidden (posts, listings, confessions)");
  await adminPost(`/users/${id.s5}/suspend`, { duration: "3d", code: "abuse", note: "abusive posts" });
  r = await call("GET", "/api/listings", { tok: T.s2 });
  check("listings: gone", r.status === 200 && !r.text.includes(String(id.listing1)), r.text.slice(0, 120));
  r = await call("GET", "/api/social/feed", { tok: T.s2 });
  check("posts feed: gone", r.status === 200 && !r.text.includes(String(id.post1)), r.text.slice(0, 120));
  r = await call("GET", "/api/social/confessions/feed", { tok: T.s2 });
  check("confessions feed: gone, others shown", r.status === 200 && !r.text.includes(String(id.conf1)) && r.text.includes(String(id.conf2)), r.text.slice(0, 160));

  console.log("-- the brand");
  const revBefore = (await call("GET", `/api/brand-revenue/admin/brands/${id.brand}?period=all&pageSize=1`, { tok: T.admin })).json?.totals;
  r = await call("GET", "/api/offers/my-offers", { tok: T.brand, headers: NEW });
  check("its portal → 403 ACCOUNT_SUSPENDED with the Karachi end (the suspended screen)", r.status === 403 && r.json?.code === "ACCOUNT_SUSPENDED" && karachi.test(r.json.untilText || ""), r.text);
  r = await call("GET", "/api/account/suspension", { tok: T.brand, headers: NEW });
  check("its suspended screen's data", r.status === 200 && r.json?.reason === "a fake or duplicate account", r.text);
  r = await call("GET", "/api/offers/brandss", {});
  check("students: its offers gone, the other brand's shown", r.status === 200 && !r.text.includes(String(id.brand)) && r.text.includes(String(id.brand2)), r.text.slice(0, 150));
  r = await call("GET", `/api/brands/${id.brand}`, { tok: T.s2 });
  check("students: its brand page → 404", r.status === 404, r.text.slice(0, 120));
  check("its revenue history kept: the admin still sees its totals (2,000 bill, 1 transaction)", revBefore?.transactions === 1 && revBefore.sales === 2000, JSON.stringify(revBefore));

  console.log("-- the employer");
  r = await call("GET", "/api/jobs/public/all", {});
  check("app: its job gone", r.status === 200 && !r.text.includes(String(id.job1)), r.text.slice(0, 120));
  process.env.FLAG_JOBS_SITE_V1 = "on"; // in this process only
  r = await call("GET", "/api/jobs-web/jobs", { headers: SITE });
  check("jobs site: its job gone", r.status === 200 && !r.text.includes(String(id.job1)), `${r.status} ${r.text.slice(0, 120)}`);
  r = await call("POST", "/api/jobs-web/login", { headers: { ...SITE, ...NEW }, body: { email: doc("s1").email, password: PW } });
  check("jobs site: a suspended student's log-in → 403 with until (Karachi) and the reason", r.status === 403 && r.json?.code === "ACCOUNT_SUSPENDED" && karachi.test(r.json.untilText || "") && r.json.reason === "misusing discount codes", r.text);

  console.log("-- the list and filters");
  r = await call("GET", A, { tok: T.admin });
  check("suspended now: student, brand, employer, the poster (the deleted one gone)", r.status === 200 && r.json.total === 4 && r.json.appealsWaiting === 1, JSON.stringify({ total: r.json?.total, a: r.json?.appealsWaiting }));
  for (const [q, n] of [["role=brand", 1], ["role=employee", 1], ["role=student", 2], ["permanent=yes", 1], ["appeals=waiting", 1], ["code=abuse", 2]]) {
    r = await call("GET", `${A}?${q}`, { tok: T.admin });
    check(`filter ${q} → ${n}, and "suspended now" stays 4 (the card isn't filtered)`, r.json?.total === n && r.json.allTotal === 4, `${r.json?.total} / ${r.json?.allTotal}`);
  }

  console.log("-- appeals: keep with a reply, then lift");
  const ap = rows("AccountAppeal", (a) => String(a.user) === String(id.s1))[0];
  r = await adminPost(`/appeals/${ap._id}/decide`, { decision: "keep", reply: "The codes went to 40 people." });
  check("keep → the reply on the screen and by e-mail", r.status === 200 && (await call("GET", "/api/account/suspension", { tok: T.s1, headers: NEW })).json?.appeal?.reply === "The codes went to 40 people." && mails.some((m) => m.kind === "account_appeal_reply"), r.text);
  await adminPost(`/users/${id.s3}/suspend`, { duration: "7d", code: "spam", note: "spam links" });
  await call("POST", "/api/account/appeal", { tok: T.s3, headers: NEW, body: { text: "That wasn't me, my phone was stolen." } });
  const ap3 = rows("AccountAppeal", (a) => String(a.user) === String(id.s3))[0];
  pushes.length = 0; mails.length = 0;
  r = await adminPost(`/appeals/${ap3._id}/decide`, { decision: "lift" });
  await new Promise((ok) => setTimeout(ok, 100));
  check("lift on appeal → active at once, one push + one e-mail 'active again'", r.status === 200 && doc("s3").accountStatus === "active" && pushes.filter((x) => x === String(id.s3)).length === 1 && mails.filter((m) => m.kind === "account_reactivated").length === 1, JSON.stringify({ st: doc("s3").accountStatus, pushes, mails }));
  r = await call("GET", "/api/listings/mine", { tok: T.s3, headers: NEW });
  check("…and it works again", r.status === 200, `${r.status}`);

  console.log("-- the minute job: time passes");
  const job = reqS("./services/suspensionExpiry");
  pushes.length = 0; mails.length = 0;
  let t = await job.tick(new Date(Date.now() + 8 * DAY));
  check("8 days on: the student (7 d), the brand (5 d) and the poster (3 d) lifted; the employer (permanently) not", t.lifted === 3 && doc("s1").accountStatus === "active" && doc("brand").accountStatus === "active" && doc("emp").accountStatus === "suspended", JSON.stringify(t));
  check("…one 'active again' e-mail each (3), one push each to the students (2)", mails.filter((m) => m.kind === "account_reactivated").length === 3 && pushes.length === 2, JSON.stringify({ mails, pushes }));
  t = await job.tick(new Date(Date.now() + 9 * DAY));
  check("a restart / the next pass: nothing lifted, nothing sent", t.lifted === 0 && t.sent === 0 && mails.filter((m) => m.kind === "account_reactivated").length === 3, JSON.stringify(t));
  r = await call("GET", "/api/offers/brandss", {});
  check("the brand's offers are back", r.text.includes(String(id.brand)));

  console.log("-- untouched");
  check("the account with no status field: never written", snap("plain") === before.plain && !("accountStatus" in doc("plain")));
  check("the other brand and the other admin: never written", snap("brand2") === before.brand2 && snap("admin2") === before.admin2);
  check("a student nobody suspended (s2): never written", snap("s2") === before.s2);

  io.close();
  h.finish(server);
})().catch((e) => { console.error(e); process.exit(1); });
