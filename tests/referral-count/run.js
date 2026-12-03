// fix/referral-count: the crew screen's invite counts, with referrals made the way signup writes them.
//   referredBy is the referrer's ObjectId (routes/auth.routes.js signup, since the first commit); accounts from before
//   e-mail verification existed have no emailVerified field at all.
//   GET /api/engagement/referrals/me:
//     rawCount       joined: every student whose referredBy is this user (an ObjectId, or an id stored as a string)
//     verifiedCount  joined and passed the e-mail gate (emailVerified not false: older accounts count), not held
//     pendingCount   joined, still waiting for the e-mail code
//     heldCount      joined, verified, held by the daily cap (an admin decides; not credited)
//     referees[]     each with status verified / pending_email / held / dismissed
//   the profile's verifiedReferralCount (levels, badges, the all-time leaderboard) is the same verified count
//   the ambassador hub's invites (week / month) count older accounts too
//   node tests/referral-count/run.js [serverDir]
const h = require("../hiring-fixes/harness")(process.argv[2], {
  extraRoutes: [["/api/engagement", "./routes/engagement.routes"]],
  models: ["EngagementProfile", "PointsLedger", "ReferralHold", "EngagementEvent"],
});
const { call, check, oid, user, token, fake, coll, rows, reqS } = h;

const DAY = 86400e3;
const OLD = oid(); const NEW = oid();
const o1 = oid(); const o2 = oid(); const o3 = oid(); const oStr = oid(); // the old referrer's friends
const nA = oid(); const nB = oid(); const nC = oid(); const nD = oid(); // the new referrer's friends
const noEmailField = (u) => { const x = { ...u }; delete x.emailVerified; return x; };
fake.seed(coll("User"), [
  user(OLD, "student", "Omar Oldtimer", { referralCode: "OMAR11", createdAt: new Date(Date.now() - 400 * DAY) }),
  user(NEW, "student", "Nida Newer", { referralCode: "NIDA22" }),
  // before e-mail verification existed: referredBy = the referrer's ObjectId (as signup writes it), no emailVerified
  ...[o1, o2, o3].map((id, i) => noEmailField(user(id, "student", `Old Friend${i}`, { referredBy: OLD, createdAt: new Date(Date.now() - (200 - i) * DAY) }))),
  // gate era: e-mail verified / still waiting / verified but held by the cap / held then dismissed
  user(nA, "student", "Ali Verified", { referredBy: NEW, emailVerified: true }),
  user(nB, "student", "Bia Waiting", { referredBy: NEW, emailVerified: false }),
  user(nC, "student", "Cyra Held", { referredBy: NEW, emailVerified: true }),
  user(nD, "student", "Dan Dismissed", { referredBy: NEW, emailVerified: true }),
]);
// an old record with referredBy stored as a string id (raw, the way a script or an old import could have left it)
fake.seed(coll("User"), [noEmailField({ ...user(oStr, "student", "Str Friend", { createdAt: new Date(Date.now() - 150 * DAY) }), referredBy: String(OLD) })]);
fake.seed(coll("EngagementProfile"), [
  { _id: oid(), user: OLD, verifiedReferralCount: 0 }, { _id: oid(), user: NEW, verifiedReferralCount: 0 },
  { _id: oid(), user: o1, sortedCount: 1 }, // only one old friend ever completed a mission
  { _id: oid(), user: o2, sortedCount: 0 },
]);
fake.seed(coll("ReferralHold"), [
  { _id: oid(), referrer: NEW, referee: nC, day: "2026-12-03", reason: "daily_cap", status: "held", creditedThatDay: 20, createdAt: new Date() },
  { _id: oid(), referrer: NEW, referee: nD, day: "2026-12-03", reason: "daily_cap", status: "dismissed", creditedThatDay: 20, createdAt: new Date() },
]);
const prof = (id) => rows("EngagementProfile", (p) => String(p.user) === String(id))[0];

(async () => {
  const server = h.start();

  console.log("-- an older referrer (friends joined before e-mail verification; one never did a mission)");
  let r = await call("GET", "/api/engagement/referrals/me", { tok: token(OLD, "student") });
  check("200", r.status === 200, r.text.slice(0, 200));
  check("joined: all 4 friends (3 written by signup as an ObjectId, 1 stored as a string id)", r.json.rawCount === 4, `rawCount ${r.json.rawCount}`);
  check("verified: all 4 (accounts from before e-mail verification count), not just the 1 that did a mission", r.json.verifiedCount === 4, `verifiedCount ${r.json.verifiedCount}`);
  check("nothing pending, nothing held", r.json.pendingCount === 0 && r.json.heldCount === 0, `pending ${r.json.pendingCount} held ${r.json.heldCount}`);
  check("each friend listed as verified", r.json.referees.length === 4 && r.json.referees.every((x) => x.status === "verified" && x.verified === true), JSON.stringify(r.json.referees.map((x) => x.status)));
  check("the profile's verifiedReferralCount (levels, badges, leaderboard) is the same 4", prof(OLD).verifiedReferralCount === 4, String(prof(OLD).verifiedReferralCount));

  console.log("-- a referrer since the e-mail gate (verified / waiting / held by the cap / dismissed)");
  r = await call("GET", "/api/engagement/referrals/me", { tok: token(NEW, "student") });
  check("joined: all 4 (a held or dismissed referral still joined)", r.json.rawCount === 4, `rawCount ${r.json.rawCount}`);
  check("verified: 1 (the held and the dismissed one are not credited)", r.json.verifiedCount === 1, `verifiedCount ${r.json.verifiedCount}`);
  check("pending: 1 (still waiting for the e-mail code); held: 1", r.json.pendingCount === 1 && r.json.heldCount === 1, `pending ${r.json.pendingCount} held ${r.json.heldCount}`);
  const st = Object.fromEntries(r.json.referees.map((x) => [x.name, x.status]));
  check("statuses per friend", st["Ali Verified"] === "verified" && st["Bia Waiting"] === "pending_email" && st["Cyra Held"] === "held" && st["Dan Dismissed"] === "dismissed", JSON.stringify(st));
  check("…verified is true only for the verified one", r.json.referees.filter((x) => x.verified).map((x) => x.name).join() === "Ali Verified");
  check("the profile's verifiedReferralCount is 1", prof(NEW).verifiedReferralCount === 1, String(prof(NEW).verifiedReferralCount));

  console.log("-- one count everywhere");
  const { computeVerifiedCount, countJoined } = reqS("./services/engagement/referral");
  check("computeVerifiedCount (the engine and the first-mission credit use it) agrees: 4 and 1", (await computeVerifiedCount(OLD)) === 4 && (await computeVerifiedCount(String(NEW))) === 1);
  check("countJoined agrees: 4 and 4 (an ObjectId or a string id given)", (await countJoined(OLD)) === 4 && (await countJoined(String(NEW))) === 4);

  console.log("-- the ambassador hub's invites");
  const amb = reqS("./services/crew/ambassador");
  // friends who joined this week, before e-mail verification existed for them (no field) and since (verified)
  const w1 = oid(); const w2 = oid(); const w3 = oid();
  fake.seed(coll("User"), [
    noEmailField(user(w1, "student", "Week Legacy", { referredBy: OLD, createdAt: new Date() })),
    user(w2, "student", "Week Verified", { referredBy: OLD, emailVerified: true, createdAt: new Date() }),
    user(w3, "student", "Week Waiting", { referredBy: OLD, emailVerified: false, createdAt: new Date() }),
  ]);
  const week = await amb.verifiedReferrals(OLD, amb.karachiWeekStart(new Date()));
  check("this week's invites count a friend without the field and a verified one, not one still waiting (2)", week === 2, `week ${week}`);

  console.log("-- scripts/fix-referred-by.js (dry run by default, idempotent; not run on the database here)");
  {
    const mongoose = reqS("mongoose");
    const OID = mongoose.Types.ObjectId;
    const R1 = new OID(); const R2 = new OID(); const a = new OID(); const b = new OID(); const c = new OID(); const d = new OID(); const e = new OID(); const f = new OID();
    const docs = [
      { _id: R1, referralCode: "RIDA11", referralCount: 3 }, { _id: R2, referralCode: "SAAD22", referralCount: 1 },
      { _id: a, referredBy: R1 }, // fine: an ObjectId
      { _id: b, referredBy: String(R1) }, // an id as a string → ObjectId R1
      { _id: c, referredBy: "saad22" }, // a referral code → R2
      { _id: d, referredBy: "NOBODY99" }, // nobody has that code: left alone
      { _id: e, referredBy: 12345 }, // not a string: left alone
      { _id: f, referredBy: String(f) }, // points at itself: left alone
    ];
    const isOid = (v) => v instanceof OID;
    const coll = {
      docs,
      find(filter) {
        let list = docs;
        if (filter.referredBy && filter.referredBy.$not) list = docs.filter((x) => x.referredBy != null && !isOid(x.referredBy));
        else if (filter.referralCode) list = docs.filter((x) => x.referralCode === filter.referralCode);
        else if (filter.referralCount) list = docs.filter((x) => (x.referralCount || 0) > 0);
        let n = Infinity;
        const cur = { limit: (k) => { n = k; return cur; }, toArray: async () => list.slice(0, n).map((x) => ({ ...x })) };
        return cur;
      },
      async countDocuments(filter) {
        if (filter._id) return docs.some((x) => String(x._id) === String(filter._id)) ? 1 : 0;
        return docs.filter((x) => x.referredBy != null).length;
      },
      aggregate() {
        const m = new Map();
        for (const x of docs) if (isOid(x.referredBy)) m.set(String(x.referredBy), { _id: x.referredBy, joined: (m.get(String(x.referredBy))?.joined || 0) + 1 });
        return { toArray: async () => [...m.values()] };
      },
      async updateOne(filter, upd) {
        const x = docs.find((y) => String(y._id) === String(filter._id) && y.referredBy === filter.referredBy);
        if (x) x.referredBy = upd.$set.referredBy;
        return { modifiedCount: x ? 1 : 0 };
      },
    };
    const { plan } = require(require("path").join(h.SERVER, "scripts", "fix-referred-by.js"));
    const lines = [];
    let res = await plan({ coll, say: (l) => lines.push(l) });
    check("dry run: 6 links, 1 already an ObjectId, 2 to fix (an id string, a code), 3 left alone", res.scanned === 6 && res.ok === 1 && res.fixes.length === 2 && res.unresolved.length === 3, JSON.stringify({ s: res.scanned, ok: res.ok, f: res.fixes.length, u: res.unresolved.length }));
    check("…and writes nothing", typeof docs.find((x) => String(x._id) === String(b)).referredBy === "string" && docs.find((x) => String(x._id) === String(c)).referredBy === "saad22");
    check("…the fixes: the id string → R1, the code → R2", res.fixes.find((x) => x.id === String(b)).to === String(R1) && res.fixes.find((x) => x.id === String(c)).to === String(R2));
    check("…stored counters that differ are reported, not changed (R1: 3 stored, 1 pointing now)", res.counters.some((x) => x.id === String(R1) && x.stored === 3 && x.joined === 1) && docs[0].referralCount === 3);
    check("…no names, e-mails or codes in what it prints", !lines.join(" ").match(/RIDA11|SAAD22|saad22|NOBODY99/));
    res = await plan({ coll, apply: true, say: () => {} });
    check("--apply: both written as ObjectIds", isOid(docs.find((x) => String(x._id) === String(b)).referredBy) && String(docs.find((x) => String(x._id) === String(c)).referredBy) === String(R2) && res.fixes.length === 2);
    res = await plan({ coll, apply: true, say: () => {} });
    check("a second --apply changes nothing (idempotent): only the 3 unresolvable are left", res.fixes.length === 0 && res.unresolved.length === 3 && res.ok === 3);
  }

  h.finish(server);
})().catch((e) => { console.error(e); process.exit(1); });
