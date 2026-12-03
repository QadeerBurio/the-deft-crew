// fix/invite-links (server):
//   invite opens (POST /api/invites/:code/open): the platform from the user agent (android / ios / desktop); a salted hash
//     of the address, never the address; a portal-forwarded open (edu-boost middleware, Android) counts the visitor's
//     address only with the right PORTAL_PROXY_SECRET
//   GET /api/invites/:code/qr.svg: the QR of go.gettdc.pk/i/<CODE> (desktop page); 404 for a malformed code
//   clicks expire after 90 days: ReferralClick.ensureTtl converts the old plain `at` index, or creates the TTL one
//   the daily cap: REFERRAL_DAILY_CAP (default 20) credited referrals per referrer per Karachi day; the next ones are held
//     (no points for either side), the admins are told once per referrer per day; an admin releases (paid in full) or
//     dismisses (never paid); both the signup path and the after-verification path hold
//   referralVerifyGate is on by default (tests/referral-gate checks the default too)
//   node tests/invite-links/run.js [serverDir]
const h = require("../hiring-fixes/harness")(process.argv[2], {
  extraRoutes: [["/api/invites", "./routes/invites.routes"], ["/api/admin/crew", "./routes/adminCrew.routes"]],
  models: ["ReferralClick", "ReferralHold", "PointsLedger", "EngagementEvent", "EngagementProfile", "Notification"],
});
const { call, check, oid, user, token, fake, coll, rows, reqS } = h;

const ANDROID = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131 Mobile Safari/537.36";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148";
const IPAD = "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148";
const DESKTOP = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36";
const SECRET = "test-only-portal-proxy-secret-0123456789";

const R = oid(); const ADMIN = oid(); const ids = Array.from({ length: 30 }, () => oid());
fake.seed(coll("User"), [
  user(R, "student", "Rida Referrer", { referralCode: "RIDA11" }),
  user(ADMIN, "admin", "Ada Admin"),
  ...ids.map((id, i) => user(id, "student", `New Student${i}`, { referredBy: R, emailVerified: true })),
]);
fake.seed(coll("EngagementProfile"), [R, ...ids].map((u) => ({ _id: oid(), user: u })));
const T = { admin: token(ADMIN, "admin") };
const clicks = () => rows("ReferralClick");
const bal = (id) => rows("PointsLedger", (l) => String(l.user) === String(id)).reduce((s, l) => s + (l.delta || 0), 0);
const holds = () => rows("ReferralHold");

(async () => {
  const server = h.start();
  const quiet = { log: console.log, warn: console.warn };
  const mute = () => { console.log = () => {}; console.warn = () => {}; };
  const unmute = () => { console.log = quiet.log; console.warn = quiet.warn; };

  console.log("-- invite opens");
  let r = await call("POST", "/api/invites/RIDA11/open", { body: { channel: "wa" }, headers: { "user-agent": ANDROID, "x-forwarded-for": "203.0.113.7" } });
  check("a real code: valid, the inviter's first name", r.status === 200 && r.json.valid === true && r.json.firstName === "Rida", r.text);
  let c = clicks().at(-1);
  check("…stored with channel wa and platform android", c && c.channel === "wa" && c.platform === "android", JSON.stringify(c));
  check("…a salted hash of the address, never the address", c && /^[0-9a-f]{32}$/.test(c.ip) && !JSON.stringify(c).includes("203.0.113.7"));
  await call("POST", "/api/invites/RIDA11/open", { body: { channel: "copy" }, headers: { "user-agent": IPHONE } });
  await call("POST", "/api/invites/RIDA11/open", { body: {}, headers: { "user-agent": IPAD } });
  await call("POST", "/api/invites/RIDA11/open", { body: { channel: "image" }, headers: { "user-agent": DESKTOP } });
  check("platforms: iPhone and iPad → ios, a computer → desktop; the image channel kept", JSON.stringify(clicks().slice(-3).map((x) => [x.platform, x.channel])) === JSON.stringify([["ios", "copy"], ["ios", "unknown"], ["desktop", "image"]]));
  const platformOf = reqS("./models/ReferralClick").platformOf;
  check("platformOf: no user agent → unknown", platformOf("") === "unknown" && platformOf(undefined) === "unknown");
  r = await call("POST", "/api/invites/NOPE99/open", { body: {}, headers: { "user-agent": ANDROID } });
  check("a code nobody has: valid false, nothing stored", r.json.valid === false && clicks().length === 4);

  console.log("-- the portal reports Android opens (edu-boost middleware)");
  process.env.PORTAL_PROXY_SECRET = SECRET;
  const n0 = clicks().length;
  await call("POST", "/api/invites/RIDA11/open", { body: { channel: "direct" }, headers: { "user-agent": ANDROID, "x-forwarded-for": "76.76.21.21", "x-tdc-proxy": SECRET, "x-tdc-visitor-ip": "198.51.100.9" } });
  await call("POST", "/api/invites/RIDA11/open", { body: { channel: "direct" }, headers: { "user-agent": ANDROID, "x-forwarded-for": "76.76.21.21", "x-tdc-proxy": SECRET, "x-tdc-visitor-ip": "198.51.100.10" } });
  const two = clicks().slice(n0);
  check("with the secret: each visitor's own address is hashed (two visitors behind Vercel: two hashes)", two.length === 2 && two[0].ip !== two[1].ip);
  await call("POST", "/api/invites/RIDA11/open", { body: { channel: "direct" }, headers: { "user-agent": ANDROID, "x-forwarded-for": "76.76.21.21", "x-tdc-proxy": "wrong-secret-wrong-secret", "x-tdc-visitor-ip": "198.51.100.11" } });
  await call("POST", "/api/invites/RIDA11/open", { body: { channel: "direct" }, headers: { "user-agent": ANDROID, "x-forwarded-for": "76.76.21.21", "x-tdc-proxy": "wrong-secret-wrong-secret", "x-tdc-visitor-ip": "198.51.100.12" } });
  const forged = clicks().slice(-2);
  check("a wrong secret: the claimed address is ignored (both count as the edge address)", forged[0].ip === forged[1].ip);
  delete process.env.PORTAL_PROXY_SECRET;

  console.log("-- the QR code (desktop page)");
  r = await call("GET", "/api/invites/rida11/qr.svg");
  check("a code-shaped code: an SVG, cached a day", r.status === 200 && /image\/svg\+xml/.test(r.headers["content-type"]) && /<svg[\s\S]*<\/svg>/.test(r.text) && /max-age=86400/.test(r.headers["cache-control"] || ""), `${r.status} ${r.headers["content-type"]}`);
  const QR = reqS("qrcode");
  const expected = await QR.toString("https://go.gettdc.pk/i/RIDA11?c=copy", { type: "svg", margin: 1, errorCorrectionLevel: "M", color: { dark: "#111111", light: "#FFFFFF" } });
  check("…of the link go.gettdc.pk/i/RIDA11?c=copy (upper-cased)", r.text === expected);
  r = await call("GET", "/api/invites/no!/qr.svg");
  check("a malformed code: 404, no SVG", r.status === 404 && !/<svg/.test(r.text));

  console.log("-- clicks expire after 90 days");
  const RC = reqS("./models/ReferralClick");
  const fakeModel = (indexes, fail) => { const calls = []; return { calls, collection: { collectionName: "referralclicks", indexes: async () => indexes, createIndex: async (k, o) => { calls.push(["createIndex", k, o]); if (fail) throw new Error("boom"); } }, db: { db: { command: async (c) => { calls.push(["command", c]); } } } }; };
  mute();
  let m = fakeModel([{ key: { _id: 1 } }, { key: { at: 1 }, name: "at_1" }]);
  let res = await RC.ensureTtl(m);
  check("an old plain `at` index: converted with collMod to expire after 90 days", res === "converted" && m.calls[0][0] === "command" && m.calls[0][1].collMod === "referralclicks" && m.calls[0][1].index.expireAfterSeconds === 90 * 86400 && JSON.stringify(m.calls[0][1].index.keyPattern) === JSON.stringify({ at: 1 }));
  m = fakeModel([{ key: { at: 1 }, expireAfterSeconds: 90 * 86400 }]);
  check("already a 90-day TTL: nothing to do", (await RC.ensureTtl(m)) === "ok" && m.calls.length === 0);
  m = fakeModel([{ key: { _id: 1 } }, { key: { referrer: 1, at: -1 } }]);
  res = await RC.ensureTtl(m);
  check("no `at` index (a new database): created as a TTL index (the compound indexes don't count)", res === "created" && m.calls[0][0] === "createIndex" && m.calls[0][2].expireAfterSeconds === 90 * 86400);
  check("a database error: never throws, reports failed", (await RC.ensureTtl(fakeModel([], true))) === "failed");
  unmute();
  check("the schema no longer declares a plain `at` index (MongoDB allows one index per key)", !RC.schema.indexes().some(([k]) => JSON.stringify(k) === JSON.stringify({ at: 1 })) && !RC.schema.path("at").options.index);

  console.log("-- the daily cap (20 credited referrals per referrer per day)");
  const RS = reqS("./services/engagement/referralSignup");
  check("the cap is 20 by default (REFERRAL_DAILY_CAP)", RS.dailyCap() === 20);
  process.env.FLAG_REFERRAL_VERIFY_GATE = "off"; // the signup path pays at once
  const referrer = rows("User", (u) => String(u._id) === String(R))[0];
  const u = (i) => rows("User", (x) => String(x._id) === String(ids[i]))[0];
  mute();
  for (let i = 0; i < 20; i++) await RS.onSignup(referrer, u(i));
  unmute();
  check("20 referrals in a day: all credited (+150 each to the referrer, +100 each new student)", (await RS.creditedToday(R)) === 20 && bal(R) === 3000 && bal(ids[0]) === 100 && holds().length === 0, `${await RS.creditedToday(R)} ${bal(R)}`);
  mute();
  let out = await RS.onSignup(referrer, u(20));
  unmute();
  check("the 21st: held, no points for either side", out.paid === false && out.reason === "held_daily_cap" && bal(R) === 3000 && bal(ids[20]) === 0, JSON.stringify(out));
  let hd = holds();
  check("…a hold for that student (status held, the day, 20 credited that day)", hd.length === 1 && String(hd[0].referee) === String(ids[20]) && hd[0].status === "held" && hd[0].creditedThatDay === 20 && /^\d{4}-\d{2}-\d{2}$/.test(hd[0].day));
  const alerts = () => rows("Notification", (n) => n.metadata?.kind === "referral_cap");
  check("…the admins are told (in-app alert)", alerts().length === 1 && String(alerts()[0].recipient) === String(ADMIN) && /Rida Referrer reached 20 credited referrals today/.test(alerts()[0].description));
  mute();
  out = await RS.onSignup(referrer, u(21));
  await RS.onSignup(referrer, u(21));
  unmute();
  check("the 22nd: held too; no second alert the same day; holding the same student twice keeps one hold", out.reason === "held_daily_cap" && holds().length === 2 && alerts().length === 1);
  // the after-verification path (gate on)
  process.env.FLAG_REFERRAL_VERIFY_GATE = "on";
  mute();
  out = await RS.onEmailVerified(u(22));
  unmute();
  check("with the gate on, verifying the e-mail past the cap: held as well", out.paid === false && out.reason === "held_daily_cap" && holds().length === 3 && bal(ids[22]) === 0);
  delete process.env.FLAG_REFERRAL_VERIFY_GATE;
  // a new day: credited again
  const tomorrow = new Date(Date.now() + 86400e3);
  check("the next day starts from zero", (await RS.creditedToday(R, tomorrow)) === 0);

  console.log("-- admin review");
  r = await call("GET", "/api/admin/crew/referral-holds", { tok: T.admin });
  check("GET /referral-holds: the held ones, newest first, with names", r.status === 200 && r.json.length === 3 && r.json.every((x) => x.status === "held" && x.referrerName === "Rida Referrer" && /^New Student/.test(x.refereeName)), r.text.slice(0, 200));
  const held21 = holds().find((x) => String(x.referee) === String(ids[20]));
  mute();
  r = await call("POST", `/api/admin/crew/referral-holds/${held21._id}/release`, { tok: T.admin });
  unmute();
  check("release: paid in full (+150 referrer, +100 new student), status released, by whom", r.status === 200 && bal(R) === 3150 && bal(ids[20]) === 100 && holds().find((x) => String(x._id) === String(held21._id)).status === "released" && String(holds().find((x) => String(x._id) === String(held21._id)).decidedBy) === String(ADMIN), `${r.status} ${bal(R)}`);
  r = await call("POST", `/api/admin/crew/referral-holds/${held21._id}/release`, { tok: T.admin });
  check("…releasing again: 409, nothing paid twice", r.status === 409 && bal(R) === 3150);
  const held22 = holds().find((x) => String(x.referee) === String(ids[21]));
  r = await call("POST", `/api/admin/crew/referral-holds/${held22._id}/dismiss`, { tok: T.admin, body: { note: "same phone, 30 accounts" } });
  check("dismiss: never paid, the note kept", r.status === 200 && bal(ids[21]) === 0 && holds().find((x) => String(x._id) === String(held22._id)).status === "dismissed" && holds().find((x) => String(x._id) === String(held22._id)).note === "same phone, 30 accounts");
  r = await call("GET", "/api/admin/crew/referral-holds?status=released", { tok: T.admin });
  check("GET ?status=released lists the released one", r.status === 200 && r.json.length === 1);
  r = await call("POST", "/api/admin/crew/referral-holds/nope/release", { tok: T.admin });
  check("a bad id: 404", r.status === 404);
  r = await call("GET", "/api/admin/crew/referral-holds", { tok: token(R, "student") });
  check("a student: refused", r.status === 403 || r.status === 401);
  const src = require("fs").readFileSync(require("path").join(h.SERVER, "routes", "adminCrew.routes.js"), "utf8");
  check("the routes carry admin permissions (crew.view to list, crew.manage to decide)", /"GET \/referral-holds": "crew\.view"/.test(src) && /"POST \/referral-holds\/:id\/release": "crew\.manage"/.test(src) && /"POST \/referral-holds\/:id\/dismiss": "crew\.manage"/.test(src));

  h.finish(server);
})().catch((e) => { console.error(e); process.exit(1); });
