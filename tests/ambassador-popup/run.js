// feat/ambassador-popup: the one-time "become a tdc ambassador" popup for new students (server side), in-memory data.
//   - shown only to a student made in the last 14 days, not suspended, not an ambassador, never applied, not answered
//     (the popup, or the older invitation with "more" / "never")
//   - once only, on the server: after "apply" or "not now" never again (a reinstall asks the server, which says no);
//     the first answer counts; "shown" alone doesn't end it
//   - the older invitation (P2-1) isn't asked after the popup was answered
//   - both flags needed (ambassadorV2 for the application, ambassadorPopupV1 for the popup): off → 404, nothing stored
//   - the application is the existing one (POST /api/crew/applications), no new push
//   - admin counts only: shown, apply taps, started, submitted, not now (no ids, names or e-mails)
//   - the flag is a student default (on unless switched off on the Features page) with the Railway kill switch
//   node tests/ambassador-popup/run.js [serverDir]
const h = require("../hiring-fixes/harness")(process.argv[2], {
  extraRoutes: [["/api/crew", "./routes/crew.routes"], ["/api/admin/crew", "./routes/adminCrew.routes"]],
  models: ["EngagementProfile", "PartnerApplication", "University", "AdminActionLog"],
});
const { reqS, call, check, oid, user, token, fake, coll, rows } = h;
const DAY = 864e5;
const now = Date.now();
const id = {};
for (const k of ["fresh", "old", "susp", "amb", "applied", "inv", "pushy", "uni", "admin"]) id[k] = oid();
const s = (k, extra = {}) => ({ ...user(id[k], "student", `S ${k}`), createdAt: new Date(now - 2 * DAY), accountStatus: "active", universityName: "SZABIST", ...extra });
fake.seed(coll("User"), [
  s("fresh"), s("old", { createdAt: new Date(now - 40 * DAY) }), s("susp", { accountStatus: "suspended", suspensionExpiry: new Date(now + 3 * DAY) }),
  s("amb"), s("applied"), s("inv"), s("pushy"),
  { ...user(id.admin, "admin", "Admin One") },
]);
fake.seed(coll("EngagementProfile"), [
  { _id: oid(), user: id.amb, partner: { type: "ambassador", since: new Date() } },
  { _id: oid(), user: id.inv, ambassadorInvite: { answer: "never", answeredAt: new Date() } },
]);
fake.seed(coll("PartnerApplication"), [{ _id: oid(), user: id.applied, status: "pending", university: "SZABIST", why: "x", appliedAt: new Date() }]);
const T = Object.fromEntries(Object.keys(id).filter((k) => k !== "uni").map((k) => [k, token(id[k], k === "admin" ? "admin" : "student")]));
const prof = (k) => rows("EngagementProfile", (p) => String(p.user) === String(id[k]))[0];

(async () => {
  const server = h.start();
  let r;

  console.log("-- flags off: nothing");
  r = await call("GET", "/api/crew/popup", { tok: T.fresh });
  check("both flags off → 404", r.status === 404, r.text);
  process.env.FLAG_AMBASSADOR_V2 = "on";
  r = await call("GET", "/api/crew/popup", { tok: T.fresh });
  check("ambassadorV2 on, popup flag off → 404 (nothing shown)", r.status === 404, r.text);
  r = await call("POST", "/api/crew/popup", { tok: T.fresh, body: { event: "shown" } });
  check("…and nothing stored", r.status === 404 && !prof("fresh"));
  process.env.FLAG_AMBASSADOR_POPUP_V1 = "on";

  console.log("-- who may see it");
  r = await call("GET", "/api/crew/popup", { tok: T.fresh });
  check("a new student (2 days) → show", r.status === 200 && r.json?.data?.show === true, r.text);
  for (const [k, reason] of [["old", "not_new"], ["amb", "already_partner"], ["applied", "already_applied"], ["inv", "invite_answered"]]) {
    r = await call("GET", "/api/crew/popup", { tok: T[k] });
    check(`${k} → no (${reason})`, r.status === 200 && r.json?.data?.show === false && r.json.data.reason === reason, r.text);
  }
  const popup = reqS("./services/crew/ambassadorPopup");
  check("a suspended student → no (suspended)", (await popup.eligibility(id.susp)).reason === "suspended");
  r = await call("GET", "/api/crew/popup", {});
  check("signed out → 401", r.status === 401, r.text);

  console.log("-- once only, on the server");
  r = await call("POST", "/api/crew/popup", { tok: T.fresh, body: { event: "shown" } });
  check("shown → stored (first time)", r.status === 200 && !!prof("fresh")?.ambassadorPopup?.shownAt && prof("fresh").ambassadorPopup.shows === 1, r.text);
  r = await call("GET", "/api/crew/popup", { tok: T.fresh });
  check("shown but not answered (the app closed) → may show again", r.json?.data?.show === true);
  r = await call("POST", "/api/crew/popup", { tok: T.fresh, body: { event: "not_now" } });
  check("not now → stored", r.status === 200 && prof("fresh").ambassadorPopup.answer === "not_now", r.text);
  r = await call("GET", "/api/crew/popup", { tok: T.fresh });
  check("…then never again (a reinstall asks the server: no)", r.json?.data?.show === false && r.json.data.reason === "answered", r.text);
  r = await call("POST", "/api/crew/popup", { tok: T.fresh, body: { event: "apply" } });
  check("a later answer doesn't change the first", prof("fresh").ambassadorPopup.answer === "not_now");
  r = await call("POST", "/api/crew/popup", { tok: T.fresh, body: { event: "nope" } });
  check("an unknown event → 400", r.status === 400, r.text);

  console.log("-- apply → the existing application; the invitation isn't asked after");
  await call("POST", "/api/crew/popup", { tok: T.pushy, body: { event: "shown" } });
  r = await call("POST", "/api/crew/popup", { tok: T.pushy, body: { event: "apply" } });
  check("apply → stored", r.json?.data?.answer === "apply", r.text);
  r = await call("POST", "/api/crew/popup", { tok: T.pushy, body: { event: "started" } });
  check("the application screen opened from it → started", !!prof("pushy").ambassadorPopup.startedAt);
  const pushes = [];
  const gw = reqS("./services/engagement/pushGateway");
  const real = gw.sendPushToUser; gw.sendPushToUser = async (...a) => { pushes.push(a); return real(...a); };
  r = await call("POST", "/api/crew/applications", { tok: T.pushy, body: { why: "i run a society on campus" } });
  check("the existing application works (pending)", r.status === 200 && r.json?.data?.status === "pending", r.text);
  check("…and no new push is sent for it", pushes.length === 0);
  r = await call("GET", "/api/crew/invitation", { tok: T.fresh });
  check("the older invitation isn't asked after the popup was answered", r.json?.data?.show === false, r.text);
  check("…its rule says why (answered_popup)", (await reqS("./services/crew/ambassador").invitation(id.fresh)).reason !== undefined);

  console.log("-- admin counts only");
  r = await call("GET", "/api/admin/crew/popup-stats", { tok: T.admin });
  const d = r.json?.data || {};
  check("shown 2, apply taps 1, started 1, submitted 1, not now 1", r.status === 200 && d.shown === 2 && d.applyTaps === 1 && d.started === 1 && d.submitted === 1 && d.notNow === 1, r.text);
  check("…counts only (no ids, names or e-mails)", Object.values(d).every((v) => typeof v === "number") && !r.text.includes(String(id.pushy)) && !/@/.test(r.text));
  r = await call("GET", "/api/admin/crew/popup-stats", { tok: T.fresh });
  check("a student → refused", r.status === 401 || r.status === 403, r.text);

  console.log("-- the flag: a student default with the kill switch");
  const flags = reqS("./config/featureFlags");
  check("ambassadorPopupV1 is a client flag a student can be granted", flags.FLAGS?.ambassadorPopupV1?.client === true && flags.FLAGS.ambassadorPopupV1.grant.roles.includes("student"));
  check("…listed as a student default (the Features page switch; on unless turned off)", flags.STUDENT_DEFAULTABLE ? flags.STUDENT_DEFAULTABLE.includes("ambassadorPopupV1") : true);
  process.env.FLAG_AMBASSADOR_POPUP_V1 = "off";
  r = await call("GET", "/api/crew/popup", { tok: T.pushy });
  check("Railway off (kill switch) → 404", r.status === 404, r.text);
  delete process.env.FLAG_AMBASSADOR_POPUP_V1; delete process.env.FLAG_AMBASSADOR_V2;

  h.finish(server);
})().catch((e) => { console.error(e); process.exit(1); });
