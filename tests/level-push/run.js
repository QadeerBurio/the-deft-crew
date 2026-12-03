// fix/referral-count: level-up pushes. The new verified-referral count (services/engagement/referral.js) can move a
// student across several tiers at once the next time their levels are evaluated (lazily: on their own activity or a
// referral credit; no job recalculates everyone). Every tier reached still gets its in-app popup; the push goes once,
// for the highest tier, and at most one level-up push per user per Karachi day.
//   node tests/level-push/run.js [serverDir]
const h = require("../hiring-fixes/harness")(process.argv[2], { models: ["EngagementProfile", "PointsLedger", "EngagementEvent"] });
const { check, oid, user, fake, coll, rows, reqS } = h;

const S = oid();
fake.seed(coll("User"), [user(S, "student", "Sana Student")]);
fake.seed(coll("EngagementProfile"), [{ _id: oid(), user: S, points: { lifetime: 2500, lifetimeReferral: 0 }, verifiedReferralCount: 25, level: { id: "member", reachedAt: null, tiersIssued: [] }, pendingPopups: [] }]);
const pushes = [];
const gw = reqS("./services/engagement/pushGateway");
gw.sendFromCopy = async (userId, kind, cls, vars, data) => { pushes.push({ userId: String(userId), kind, tier: data?.tierId }); return { sent: true }; };
const engine = reqS("./services/engagement/engine");
const prof = () => rows("EngagementProfile", (p) => String(p.user) === String(S))[0];
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
const { dayKey } = reqS("./utils/karachiTime");

(async () => {
  const log = console.log; console.log = () => {};
  let r = await engine.evaluateLevelsNow(String(S));
  await flush();
  console.log = log;
  check("a recount crosses 3 tiers at once (rookie, starter, silver): all 3 issued", JSON.stringify(r.issued.map((x) => x.id)) === JSON.stringify(["rookie", "starter", "silver"]), JSON.stringify(r));
  check("…3 in-app popups (one per tier)", (prof().pendingPopups || []).filter((p) => p.kind === "tier_unlocked").length === 3);
  check("…ONE push, for the highest tier (silver), not three", pushes.length === 1 && pushes[0].tier === "silver" && pushes[0].kind === "tier_unlocked", JSON.stringify(pushes));
  check("…the day is remembered on the profile", prof().levelPushDay === dayKey(new Date()));

  // later the same day: another tier
  const p = prof(); p.points.lifetime = 3200; p.verifiedReferralCount = 31;
  console.log = () => {};
  r = await engine.evaluateLevelsNow(String(S));
  await flush();
  console.log = log;
  check("the same day, gold reached: issued and a popup, but no second push", r.issued.map((x) => x.id).join() === "gold" && r.pushed === null && pushes.length === 1 && (prof().pendingPopups || []).filter((x) => x.kind === "tier_unlocked").length === 4, JSON.stringify(pushes));

  // a later day: the push again
  prof().levelPushDay = "2000-01-01"; prof().points.lifetime = 6500; prof().verifiedReferralCount = 41;
  console.log = () => {};
  r = await engine.evaluateLevelsNow(String(S));
  await flush();
  console.log = log;
  check("a new day, platinum reached: one push again", r.issued.map((x) => x.id).join() === "platinum" && pushes.length === 2 && pushes[1].tier === "platinum");
  console.log = () => {};
  r = await engine.evaluateLevelsNow(String(S));
  await flush();
  console.log = log;
  check("nothing new: no tier, no push", r.issued.length === 0 && pushes.length === 2);

  console.log("-- no job recalculates everyone");
  const fs = require("fs"); const path = require("path");
  const callers = [];
  (function walk(d) { for (const e of fs.readdirSync(path.join(h.SERVER, d), { withFileTypes: true })) { const p2 = path.join(d, e.name); if (e.isDirectory()) { if (!/node_modules|tests/.test(e.name)) walk(p2); } else if (e.name.endsWith(".js") && /evaluateLevelsNow\(/.test(fs.readFileSync(path.join(h.SERVER, p2), "utf8"))) callers.push(p2.split(path.sep).join("/")); } })(".");
  check("evaluateLevelsNow is called only per user (engine on activity, the referral credits), not from a job", JSON.stringify(callers.sort()) === JSON.stringify(["services/engagement/engine.js", "services/engagement/referral.js", "services/engagement/referralSignup.js"]), callers.join(", "));

  h.finish({ close() {} }); // no HTTP server in this test
})().catch((e) => { console.error(e); process.exit(1); });
