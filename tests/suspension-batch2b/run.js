// suspension batch 2b, on in-memory data (no database, no network, no .env): the other ban / suspend paths go through
// services/suspension.applyFrom, keeping their own rules:
//   social report actions (suspend_user 7 days / ban_user), confession strikes (3rd strike: suspended, no end; restore),
//   the confession blacklist link, the admin safety log (suspend 24 h / 7 d, ban), safety reports (suspend 1 day / ban,
//   in a transaction: cleared after the commit). Each: a history row with its source, the hidden-content cache cleared,
//   a live AI chat stream of the account ended. Kill switch (flag off): stored as before, nothing dropped.
//   (The paths' own behaviour stays covered by confession-reports, admin-safety, safety-reports.)
//   node tests/suspension-batch2b/run.js [serverDir]
const h = require("../hiring-fixes/harness")(process.argv[2], {
  extraRoutes: [["/api/social", "./routes/social.routes"]],
  models: ["Report", "Post", "SocialNotification", "AdminActionLog"],
});
const { reqS, call, check, oid, user, token, fake, coll, rows } = h;
const DAY = 864e5;
const id = { admin: oid(), a: oid(), b: oid(), c: oid(), d: oid(), e: oid(), f: oid() };
const seed = [user(id.admin, "admin", "Admin One"), ...["a", "b", "c", "d", "e", "f"].map((k) => user(id[k], "student", `Student ${k}`, { accountStatus: "active" }))];
fake.seed(coll("User"), seed);
const T = { admin: token(id.admin, "admin") };
const rep = { a: oid(), b: oid() };
fake.seed(coll("Report"), [
  { _id: rep.a, reporterId: id.f, reportedUserId: id.a, contentType: "User", reason: "Spam", status: "pending", createdAt: new Date() },
  { _id: rep.b, reporterId: id.f, reportedUserId: id.b, contentType: "User", reason: "Harassment", status: "pending", createdAt: new Date() },
]);
const doc = (k) => rows("User", (u) => String(u._id) === String(id[k]))[0];
const last = (k) => (doc(k).suspensionHistory || []).slice(-1)[0] || {};

(async () => {
  const server = h.start();
  const suspension = reqS("./services/suspension");
  const accountStatus = reqS("./services/accountStatus");
  const strikes = reqS("./services/confessionStrikes");
  const live = (k) => { const s = { ended: false }; s.untrack = suspension.trackStream(id[k], () => { s.ended = true; }); return s; };
  let r, s;
  process.env.FLAG_ACCOUNT_STATUS_ENFORCE = "on"; suspension.bustHidden(); accountStatus.bust();

  console.log("-- social report actions");
  await suspension.hiddenOwners(); // warm the cache: it must be cleared by the action
  s = live("a");
  r = await call("POST", `/api/social/admin/reports/${rep.a}/action`, { tok: T.admin, body: { action: "suspend_user", reason: "spam links" } });
  check("suspend_user → 200, suspended for 7 days (as before)", r.status === 200 && doc("a").accountStatus === "suspended" && Math.abs(new Date(doc("a").suspensionExpiry) - Date.now() - 7 * DAY) < 60e3, r.text.slice(0, 200));
  check("…reason kept", doc("a").suspensionReason === "spam links");
  check("…history: suspend, source social_report, by the admin, until set", last("a").action === "suspend" && last("a").source === "social_report" && String(last("a").by) === String(id.admin) && !!last("a").until, JSON.stringify(last("a")));
  check("…live AI chat stream ended", s.ended);
  check("…hidden-content cache cleared (the account is hidden now)", (await suspension.hiddenOwners()).has(String(id.a)));
  s = live("b");
  r = await call("POST", `/api/social/admin/reports/${rep.b}/action`, { tok: T.admin, body: { action: "ban_user" } });
  check("ban_user → banned, default reason as before", r.status === 200 && doc("b").accountStatus === "banned" && doc("b").suspensionReason === "Permanently banned for Harassment", r.text.slice(0, 200));
  check("…history: ban, source social_report, no end", last("b").action === "ban" && last("b").source === "social_report" && last("b").until == null, JSON.stringify(last("b")));
  check("…stream ended", s.ended);

  console.log("-- confession strikes");
  s = live("c");
  const out = await strikes.addStrike(id.c, { reason: "hate", severe: true });
  check("severe strike → suspended with no end (as before)", out.action === "suspended" && doc("c").accountStatus === "suspended" && doc("c").suspensionExpiry == null && doc("c").suspensionReason === "confession safety: hate", JSON.stringify(out));
  check("…history: suspend, source confession_strikes", last("c").action === "suspend" && last("c").source === "confession_strikes", JSON.stringify(last("c")));
  check("…stream ended", s.ended);
  await strikes.restore(id.c);
  check("restore → active, strikes and bans cleared (as before)", doc("c").accountStatus === "active" && !doc("c").confessionBanUntil && !(doc("c").confessionStrikes || []).length && doc("c").suspensionReason === "");
  check("…history: lift, source confession_strikes", last("c").action === "lift" && last("c").source === "confession_strikes", JSON.stringify(last("c")));
  check("…no longer hidden", !(await suspension.hiddenOwners()).has(String(id.c)));

  console.log("-- applyFrom rules");
  s = live("d");
  check("unknown source refused", await suspension.applyFrom("somewhere", id.d, { status: "banned" }).then(() => false, () => true));
  check("unknown status refused", await suspension.applyFrom("admin_safety", id.d, { status: "frozen" }).then(() => false, () => true));
  check("a bad id → false, nothing written", (await suspension.applyFrom("admin_safety", "nope", { status: "banned" })) === false);
  r = await suspension.applyFrom("safety_report", id.d, { status: "suspended", until: new Date(Date.now() + DAY), reason: "x", filter: { role: { $ne: "student" } } });
  check("the path's own condition not met → false, account untouched", r === false && doc("d").accountStatus === "active" && !doc("d").suspensionHistory);
  r = await suspension.applyFrom("safety_report", id.d, { status: "suspended", until: new Date(Date.now() + DAY), reason: "x", session: { fake: true } });
  check("inside a transaction: written, nothing dropped yet", r === true && doc("d").accountStatus === "suspended" && !s.ended);
  await suspension.settle(id.d);
  check("settle() after the commit: stream ended", s.ended);
  s.untrack();

  console.log("-- kill switch: flag off → stored as before, nothing dropped");
  process.env.FLAG_ACCOUNT_STATUS_ENFORCE = "off"; suspension.bustHidden(); accountStatus.bust();
  s = live("e");
  await suspension.applyFrom("admin_safety", id.e, { status: "banned", reason: "rules", by: id.admin });
  check("banned stored, history written", doc("e").accountStatus === "banned" && last("e").source === "admin_safety");
  check("…stream not dropped (enforcement off)", !s.ended);
  s.untrack();
  delete process.env.FLAG_ACCOUNT_STATUS_ENFORCE;

  console.log("-- accounts nobody acted on");
  check("student f and the admin: no status change, no history", (doc("f").accountStatus || "active") === "active" && !doc("f").suspensionHistory && !doc("admin").suspensionHistory);

  h.finish(server);
})().catch((e) => { console.error(e); process.exit(1); });
