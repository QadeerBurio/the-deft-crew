// fix/meta-health: the two slowest app routes in production (Railway, 3 to 7 Dec 2026):
//   GET /api/social/confessions/feed  p50 623 ms, p95 1.8 s (the app's home screen asks for the WHOLE feed, no limit)
//   GET /api/engagement/me            p50 313 ms (and one 17.9 s outlier)
// Real route files and middleware on the in-memory database, with production-sized data and every database call
// delayed by DB_MS (40 ms: about one Railway → database round trip), so the time a request takes shows how many
// round trips it makes one after another. Checks the answers are unchanged and prints the timings.
//   node tests/perf-feed-me/run.js [serverDir]     (run it with main's folder to see the "before" numbers)
const h = require("../hiring-fixes/harness")(process.argv[2], { extraRoutes: [["/api/social", "./routes/social.routes"], ["/api/engagement", "./routes/engagement.routes"]] });
const { check, oid, user, token, fake, call, start, finish, reqS, mongoose } = h;
const coll = (M) => M.collection.collectionName;
const DB_MS = 40;
const RUNS = 12;

const User = reqS("./models/User");
const University = reqS("./models/University");
const Confession = reqS("./models/Confession");
const EngagementProfile = reqS("./models/EngagementProfile");
const UserBadge = reqS("./models/UserBadge");
const PointsLedger = reqS("./models/PointsLedger");

// ---- a database round trip costs DB_MS; count them, and how many run at the same time ----
let calls = 0, inflight = 0, maxInflight = 0;
const perColl = new Map();
const docsColl = new Map(); // documents returned, per collection
const delay = () => new Promise((r) => setTimeout(r, DB_MS));
for (const P of [mongoose.Query.prototype, mongoose.Aggregate.prototype]) {
  const exec = P.exec;
  P.exec = async function () {
    calls++; inflight++; maxInflight = Math.max(maxInflight, inflight);
    const name = this.model?.collection?.collectionName || this._model?.collection?.collectionName || "?";
    perColl.set(name, (perColl.get(name) || 0) + 1);
    try { await delay(); const res = await exec.apply(this, arguments); const n = Array.isArray(res) ? res.length : res && typeof res === "object" ? 1 : 0; docsColl.set(name, (docsColl.get(name) || 0) + n); return res; } finally { inflight--; }
  };
}
const measure = async (fn) => { calls = 0; maxInflight = 0; perColl.clear(); docsColl.clear(); const t = process.hrtime.bigint(); const r = await fn(); return { r, ms: Number(process.hrtime.bigint() - t) / 1e6, calls, maxInflight, perColl: new Map(perColl), docsColl: new Map(docsColl) }; };
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor((s.length - 1) * p))]; };

// ---- production-sized data ----
let seed = 7;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const pickN = (arr, n) => { const out = new Set(); while (out.size < Math.min(n, arr.length)) out.add(arr[Math.floor(rand() * arr.length)]); return [...out]; };
const UNI = oid(), UNI2 = oid();
const ME = oid(), GONE = oid(); // GONE: an account deleted since it commented
const now = Date.now();
fake.seed(coll(University), [
  { _id: UNI, name: "University of Karachi", status: "approved", createdAt: new Date(), updatedAt: new Date() },
  { _id: UNI2, name: "NED University", status: "approved", createdAt: new Date(), updatedAt: new Date() },
]);
const others = Array.from({ length: 1500 }, () => oid());
fake.seed(coll(User), [
  user(ME, "student", "Sana Student", { university: UNI, profileImage: "https://img.test/sana.jpg", referralCode: "SANA1", referralCount: 3 }),
  ...others.map((id, i) => user(id, "student", `Student ${i}`, { university: i % 2 ? UNI : UNI2, profileImage: `https://img.test/${i}.jpg` })),
]);
const CONFESSIONS = 400;
const mine = new Set();
const conf = [];
for (let i = 0; i < CONFESSIONS; i++) {
  const nComments = Math.floor(rand() * 12);
  const comments = Array.from({ length: nComments }, (_, k) => {
    const who = rand() < 0.04 ? ME : rand() < 0.02 ? GONE : others[Math.floor(rand() * others.length)];
    return { _id: oid(), user: who, text: `comment ${k} on ${i}`, createdAt: new Date(now - i * 3600e3 + k * 60e3) };
  });
  if (comments.some((c) => String(c.user) === String(ME))) mine.add(i);
  const likedBy = pickN(others, Math.floor(rand() * 40));
  if (i % 9 === 0) likedBy.push(ME);
  conf.push({
    _id: oid(), authorId: others[i % others.length], text: i % 25 === 0 ? "" : `confession number ${i}: ${"words ".repeat(20 + (i % 30))}`,
    image: i % 25 === 0 ? "https://img.test/c.jpg" : "", university: i % 3 ? UNI : UNI2, visibility: i % 10 === 0 ? "campus" : "public",
    likes: likedBy.length, likedBy, comments, createdAt: new Date(now - i * 3600e3), updatedAt: new Date(now - i * 3600e3),
    ...(i % 50 === 7 ? { status: "hidden" } : {}),
  });
}
fake.seed(coll(Confession), conf);
fake.seed(coll(EngagementProfile), [{ _id: oid(), user: ME, points: { balance: 900, lifetime: 0, lifetimeReferral: 0 }, sorted: {}, snoozes: [], streak: { count: 4, best: 9, lastActionDay: "2026-12-06", freezesLeft: 1 }, level: { id: "member", tiersIssued: [] }, sortedCount: 2, createdAt: new Date(), updatedAt: new Date() }]);
fake.seed(coll(UserBadge), [...Array.from({ length: 12 }, (_, i) => ({ _id: oid(), user: ME, badgeId: `b${i}`, createdAt: new Date() })), ...others.slice(0, 2000).map((u, i) => ({ _id: oid(), user: u, badgeId: `b${i % 5}`, createdAt: new Date() }))]);
let myTotal = 0, myRef = 0;
const ledger = [];
for (let i = 0; i < 400; i++) { const d = 5 + (i % 20); const reason = i % 7 === 0 ? "referral_signup" : "mission_sorted"; myTotal += d; if (reason.startsWith("referral")) myRef += d; ledger.push({ _id: oid(), user: ME, delta: d, balanceAfter: myTotal, reason, createdAt: new Date(now - i * 600e3) }); }
ledger.push({ _id: oid(), user: ME, delta: -50, balanceAfter: myTotal - 50, reason: "redeem", createdAt: new Date() });
for (let i = 0; i < 20000; i++) ledger.push({ _id: oid(), user: others[i % others.length], delta: 10, balanceAfter: 10, reason: "mission_sorted", createdAt: new Date(now - i * 60e3) });
fake.seed(coll(PointsLedger), ledger);
const TOK = token(ME, "student");

(async () => {
  const server = start();
  const visible = conf.filter((c) => c.visibility !== "campus" && !c.status); // scope=all: public and live
  // ── the confessions feed, as the home screen asks for it (no limit: the whole feed) ──
  const feed = await measure(() => call("GET", "/api/social/confessions/feed?scope=all", { tok: TOK }));
  const list = feed.r.json || [];
  check("feed (no limit): every public live confession, newest first", feed.r.status === 200 && list.length === visible.length && list.every((c, i) => !i || new Date(list[i - 1].createdAt) >= new Date(c.createdAt)), `${feed.r.status} ${list.length}/${visible.length}`);
  const byId = new Map(conf.map((c) => [String(c._id), c]));
  let mineOk = 0, othersOk = 0, goneOk = 0, likedOk = 0, bad = [];
  for (const c of list) {
    const src = byId.get(String(c._id));
    if (c.likedByCurrentUser === src.likedBy.some((x) => String(x) === String(ME))) likedOk++; else bad.push("liked " + c._id);
    for (const cm of c.comments) {
      const s = src.comments.find((x) => String(x._id) === String(cm._id));
      if (String(s.user) === String(ME)) { if (cm.isMyComment && cm.user && cm.user.name === "Sana Student" && cm.user.profileImage === "https://img.test/sana.jpg" && String(cm.user._id) === String(ME)) mineOk++; else bad.push("mine " + JSON.stringify(cm)); }
      else if (String(s.user) === String(GONE)) { if (cm.user === null && !cm.isMyComment) goneOk++; else bad.push("gone " + JSON.stringify(cm)); }
      else if (cm.user === null && cm.isMyComment === false) othersOk++; else bad.push("other " + JSON.stringify(cm));
    }
  }
  check(`my own comments: my name and picture (${mineOk})`, mineOk > 0 && !bad.some((b) => b.startsWith("mine")), bad.filter((b) => b.startsWith("mine")).slice(0, 2).join(" | "));
  check(`other students' comments: anonymous, user null (${othersOk})`, othersOk > 100 && !bad.some((b) => b.startsWith("other")), bad.filter((b) => b.startsWith("other")).slice(0, 2).join(" | "));
  check(`a deleted account's comment: user null (${goneOk})`, goneOk > 0 && !bad.some((b) => b.startsWith("gone")), bad.filter((b) => b.startsWith("gone")).slice(0, 2).join(" | "));
  check("likedByCurrentUser right on every confession", likedOk === list.length, bad.filter((b) => b.startsWith("liked")).slice(0, 2).join(" | "));
  check("no other student's id, name or picture in the feed", !feed.r.text.includes("Student 1") && !/img\.test\/\d+\.jpg/.test(feed.r.text) && !list.some((c) => c.authorId || c.likedBy));
  const feedUsers = feed.docsColl.get(coll(User)) || 0;
  check(`feed: user documents read: ${feedUsers} (sign-in + me only; before: every comment author on the page)`, feedUsers <= 2, feedUsers);

  // ── engagement/me ──
  const me = await measure(() => call("GET", "/api/engagement/me", { tok: TOK }));
  const p = me.r.json?.points || {};
  check("/me: lifetime points = my positive ledger rows, referral part separate", me.r.status === 200 && p.lifetime === myTotal && p.lifetimeReferral === myRef && p.balance === 900, JSON.stringify(p));
  const ME_KEYS = "flags tour missions streak points level tierDiscount nextTier stats badges referralCount referralCode verifiedReferralCount popups notifPrefs askPushPermission";
  check("/me: the same fields as before (main), with my referral code and badge count", Object.keys(me.r.json || {}).join(" ") === ME_KEYS && me.r.json.referralCode === "SANA1" && me.r.json.referralCount === 3, JSON.stringify(Object.keys(me.r.json || {})) + " " + JSON.stringify(me.r.json?.badges));
  check(`/me: its 4 reads run at the same time (most at once: ${me.maxInflight})`, me.maxInflight >= 4, me.maxInflight);
  // the ledger read failing: the profile's numbers, as before
  const realAgg = PointsLedger.aggregate;
  PointsLedger.aggregate = function () { const a = realAgg.apply(this, arguments); a.exec = async () => { throw new Error("agg down"); }; a.then = (res, rej) => a.exec().then(res, rej); return a; };
  const meFallback = await call("GET", "/api/engagement/me", { tok: TOK });
  PointsLedger.aggregate = realAgg;
  check("/me: the ledger read failing → still 200, the profile's points", meFallback.status === 200 && meFallback.json?.points?.balance === 900, meFallback.status + " " + meFallback.text.slice(0, 120));

  // ── timings (DB_MS per database call) ──
  const runs = async (url) => { const t = [], c = [], b = []; for (let i = 0; i < RUNS; i++) { const m = await measure(() => call("GET", url, { tok: TOK })); t.push(m.ms); c.push(m.calls); b.push(m.r.text.length); } return { p50: Math.round(pct(t, 0.5)), p95: Math.round(pct(t, 0.95)), calls: c[0], kb: Math.round(b[0] / 1024) }; };
  const rows = [
    ["confessions/feed?scope=all (home: whole feed)", await runs("/api/social/confessions/feed?scope=all")],
    ["confessions/feed?scope=all&limit=10 (home, fixed app)", await runs("/api/social/confessions/feed?scope=all&limit=10")],
    ["confessions/feed?limit=20 (feed page)", await runs("/api/social/confessions/feed?limit=20")],
    ["engagement/me", await runs("/api/engagement/me")],
  ];
  console.log(`\ntimings: ${RUNS} runs each, ${DB_MS} ms per database call, ${CONFESSIONS} confessions, 1,500 students, 20,400 ledger rows`);
  for (const [name, r] of rows) console.log(`  ${name.padEnd(52)} p50 ${String(r.p50).padStart(5)} ms  p95 ${String(r.p95).padStart(5)} ms  ${r.calls} db calls  ${r.kb} KB`);
  console.log("");
  finish(server);
})().catch((e) => { console.log("FAIL  crashed:", e.stack); process.exit(1); });
