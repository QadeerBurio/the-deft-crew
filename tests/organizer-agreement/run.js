// The Organizer Agreement before paid events (fix/organizer-agreement; flag eventPaidV1 for the owner):
//   1. no file yet (docs/legal/organizer-agreement-v1.md): a paid draft can't be submitted ("Organizer agreement not
//      published yet"), accepting is refused; a free draft submits as before
//   2. published: the text; a paid submit needs the owner's acceptance; manager / check-in staff can't accept
//   3. the owner accepts: workspace, user, version, time, an IP hash (never the IP), the text's hash; logged; once
//      per version; the paid draft now submits
//   4. admins see the status per workspace (GET /admin/applications)
//   5. a new version: acceptance again before the next paid submit
//   6. flag off: no agreement routes
//   node tests/organizer-agreement/run.js
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const h = require("../hiring-fixes/harness")(process.argv[2], { extraRoutes: [["/api/events", "./routes/event.routes"], ["/api/organizer", "./routes/organizer.routes"]] });
const { check, oid, user, token, fake, call, start, finish, reqS } = h;

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "tdc-agreement-"));
process.env.ORGANIZER_AGREEMENT_DIR = DIR;
const V1 = ["# Organizer Agreement", "", "1. You collect the money, not tdc.", "2. Refund students when you cancel."].join("\n");

const coll = (M) => M.collection.collectionName;
const rows = (M, f = () => true) => (fake.STORE.get(coll(M)) || []).filter(f);
const User = reqS("./models/User");
const OrganizerWorkspace = reqS("./models/OrganizerWorkspace");
const OrganizerMembership = reqS("./models/OrganizerMembership");
const OrganizerTeamMember = reqS("./models/OrganizerTeamMember");
const OrganizerAuditLog = reqS("./models/OrganizerAuditLog");
const Acceptance = reqS("./models/OrganizerAgreementAcceptance");
const cfg = reqS("./config/organizerAgreement");

const OWNER = oid(), MGR = oid(), STAFF = oid(), OWNER2 = oid(), ADMIN = oid();
fake.seed(coll(User), [user(OWNER, "organizer", "Olivia Owner"), user(MGR, "organizer", "Manny Manager"), user(STAFF, "organizer", "Sami Staff"), user(OWNER2, "organizer", "Second Owner"), user(ADMIN, "admin", "Ayesha Admin")]);
const T = { owner: token(OWNER, "organizer"), mgr: token(MGR, "organizer"), staff: token(STAFF, "organizer"), owner2: token(OWNER2, "organizer"), admin: token(ADMIN, "admin") };
const WS = oid(), WS2 = oid();
const ws = (id, name, by) => ({ _id: id, name, type: "university_society", city: "Karachi", contact: { email: "s@x.pk", phone: "03001112222" }, publicContact: "@society", verification: { method: "document", documentIds: [] }, notificationPrefs: { reviewEmails: true }, status: "active", createdBy: by, createdAt: new Date(), updatedAt: new Date() });
fake.seed(coll(OrganizerWorkspace), [ws(WS, "IBA Debating Society", OWNER), ws(WS2, "LUMS Music Club", OWNER2)]);
fake.seed(coll(OrganizerMembership), [{ _id: oid(), userId: OWNER, workspaceId: WS, role: "owner" }, { _id: oid(), userId: OWNER2, workspaceId: WS2, role: "owner" }]);
fake.seed(coll(OrganizerTeamMember), [
  { _id: oid(), workspaceId: WS, userId: MGR, role: "manager", draftIds: [], status: "active", createdAt: new Date() },
  { _id: oid(), workspaceId: WS, userId: STAFF, role: "checkin", draftIds: [], status: "active", createdAt: new Date() },
]);

const now = Date.now();
const future = (days, hours = 18) => new Date(Math.floor(now / 86400e3) * 86400e3 + days * 86400e3 + hours * 3600e3).toISOString();
const base = {
  category: "Workshops", title: "Debate Masterclass", description: "A two-hour masterclass on competitive debating, for every student who wants to start.",
  venue: "IBA Main Campus, Aman Tower", city: "Karachi", startAt: future(10), endAt: future(10, 20), registrationCloses: future(9), capacity: 50, details: { level: "Beginner", durationHours: 2 },
};
const paid = { ...base, fee: { amount: 1000 }, paymentAccounts: [{ method: "easypaisa", accountTitle: "IBA Debating Society", accountNumber: "03001234567" }], refundPolicy: "Full refund up to 48 hours before the event, and always if we cancel.", refundContact: "0300 1234567 (WhatsApp)" };
const W = (wid, rest = "") => `/api/organizer/workspaces/${wid}${rest}`;
const draft = async (wid, tok, body) => (await call("POST", W(wid, "/events"), { tok, body })).json?.draft?.id;
const submit = (wid, id, tok) => call("POST", W(wid, `/events/${id}/submit`), { tok });

(async () => {
  const server = start();
  process.env.FLAG_EVENT_CREATOR_V1 = "on";
  process.env.FLAG_EVENT_TEAM_V1 = "on";
  process.env.FLAG_EVENT_PAID_V1 = "on";

  console.log("── 1. not published yet");
  let r = await call("GET", W(WS, "/agreement"), { tok: T.owner });
  check("GET /agreement: published false, no text", r.status === 200 && r.json.published === false && r.json.text === "" && r.json.version === cfg.VERSION, r.text.slice(0, 160));
  const P1 = await draft(WS, T.owner, paid);
  check("a paid draft still saves", !!P1);
  r = await submit(WS, P1, T.owner);
  check("…but can't be submitted: 'Organizer agreement not published yet'", r.status === 400 && (r.json.errors || []).includes("Organizer agreement not published yet"), JSON.stringify(r.json?.errors));
  r = await call("POST", W(WS, "/agreement/accept"), { tok: T.owner, body: { version: "v1", accept: true } });
  check("accepting an unpublished agreement: 409 NOT_PUBLISHED", r.status === 409 && r.json.code === "NOT_PUBLISHED", r.text.slice(0, 120));
  const F1 = await draft(WS, T.owner, base);
  r = await submit(WS, F1, T.owner);
  check("a free draft submits without any agreement", r.status === 200 && r.json.draft?.status === "submitted", r.text.slice(0, 160));
  r = await call("GET", W(WS, "/paid"), { tok: T.owner });
  check("/paid includes the agreement status", r.status === 200 && r.json.agreement?.published === false && r.json.agreement.accepted === false, JSON.stringify(r.json?.agreement));

  console.log("── 2. published, not accepted");
  fs.writeFileSync(cfg.file("v1"), V1);
  r = await call("GET", W(WS, "/agreement"), { tok: T.mgr });
  check("published: the manager can read the text and the workspace name", r.status === 200 && r.json.published === true && r.json.text === V1 && r.json.accepted === false && r.json.workspace === "IBA Debating Society", r.text.slice(0, 160));
  r = await call("GET", W(WS, "/agreement"), { tok: T.staff });
  check("check-in staff: no agreement (or payments) access", r.status === 404 || r.status === 403, r.status);
  r = await submit(WS, P1, T.owner);
  check("paid submit before acceptance: the owner must accept", r.status === 400 && (r.json.errors || []).some((e) => /owner must accept the Organizer Agreement/.test(e)), JSON.stringify(r.json?.errors));
  r = await call("POST", W(WS, "/agreement/accept"), { tok: T.mgr, body: { version: "v1", accept: true } });
  check("a manager can't accept for the workspace", r.status === 403 || r.status === 404, r.status);
  r = await call("POST", W(WS, "/agreement/accept"), { tok: T.staff, body: { version: "v1", accept: true } });
  check("check-in staff can't accept", r.status === 403 || r.status === 404, r.status);
  r = await call("POST", W(WS, "/agreement/accept"), { tok: T.owner, body: { version: "v1" } });
  check("the box must be ticked (accept: true)", r.status === 400, r.status);
  r = await call("POST", W(WS, "/agreement/accept"), { tok: T.owner, body: { version: "v0", accept: true } });
  check("an old version: 409 VERSION_CHANGED", r.status === 409 && r.json.code === "VERSION_CHANGED", r.text.slice(0, 120));
  check("nothing stored yet", rows(Acceptance).length === 0);

  console.log("── 3. the owner accepts");
  r = await call("POST", W(WS, "/agreement/accept"), { tok: T.owner, body: { version: "v1", accept: true }, headers: { "x-forwarded-for": "10.0.0.1, 203.0.113.7" } });
  check("accepted: 201 with the status", r.status === 201 && r.json.agreement?.accepted === true && r.json.agreement.version === "v1", r.text.slice(0, 160));
  const row = rows(Acceptance)[0] || {};
  check("stored: workspace, user, version, time", String(row.workspaceId) === String(WS) && String(row.userId) === String(OWNER) && row.version === "v1" && row.acceptedAt instanceof Date, JSON.stringify(row));
  check("…an IP hash (64 hex), never the IP", /^[0-9a-f]{64}$/.test(row.ipHash || "") && !JSON.stringify(row).includes("203.0.113.7"), row.ipHash);
  check("…the hash of the exact text shown, and the workspace name", row.textSha256 === crypto.createHash("sha256").update(V1).digest("hex") && row.workspaceName === "IBA Debating Society");
  check("logged in the organizer audit", rows(OrganizerAuditLog, (a) => a.action === "agreement.accepted" && String(a.workspaceId) === String(WS)).length === 1);
  r = await call("POST", W(WS, "/agreement/accept"), { tok: T.owner, body: { version: "v1", accept: true } });
  check("accepting again: 200, no second row or log", r.status === 200 && rows(Acceptance).length === 1 && rows(OrganizerAuditLog, (a) => a.action === "agreement.accepted").length === 1, r.status);
  r = await submit(WS, P1, T.owner);
  check("the paid draft now submits", r.status === 200 && r.json.draft?.status === "submitted", r.text.slice(0, 160));
  r = await call("GET", W(WS2, "/agreement"), { tok: T.owner2 });
  check("another workspace isn't covered by it", r.status === 200 && r.json.accepted === false);

  console.log("── 4. admins see the status");
  r = await call("GET", "/api/organizer/admin/applications?status=active", { tok: T.admin });
  const a1 = (r.json?.items || []).find((w) => w.id === String(WS)), a2 = (r.json?.items || []).find((w) => w.id === String(WS2));
  check("admin list: accepted (v1, when, by whom) for IBA; not for LUMS", r.status === 200 && a1?.agreement?.accepted === true && a1.agreement.version === "v1" && !!a1.agreement.acceptedAt && a1.agreement.acceptedBy === String(OWNER) && a2?.agreement?.accepted === false && a2.agreement.published === true, JSON.stringify([a1?.agreement, a2?.agreement]));
  check("…no IP hash in the admin reply", !/ipHash/.test(r.text));

  console.log("── 5. a new version");
  fs.writeFileSync(cfg.file("v2"), V1 + "\n3. New clause.");
  cfg.VERSION = "v2";
  r = await call("GET", W(WS, "/agreement"), { tok: T.owner });
  check("v2: not accepted yet", r.status === 200 && r.json.version === "v2" && r.json.accepted === false, r.text.slice(0, 120));
  const P2 = await draft(WS, T.owner, { ...paid, title: "Debate Masterclass 2" });
  r = await submit(WS, P2, T.owner);
  check("the next paid submit needs v2 accepted", r.status === 400 && (r.json.errors || []).some((e) => /owner must accept/.test(e)), JSON.stringify(r.json?.errors));
  r = await call("POST", W(WS, "/agreement/accept"), { tok: T.owner, body: { version: "v1", accept: true } });
  check("accepting v1 now: 409 VERSION_CHANGED", r.status === 409 && r.json.code === "VERSION_CHANGED", r.status);
  r = await call("POST", W(WS, "/agreement/accept"), { tok: T.owner, body: { version: "v2", accept: true } });
  check("v2 accepted (a second row: v1 kept)", r.status === 201 && rows(Acceptance).map((x) => x.version).sort().join() === "v1,v2", r.status);
  r = await submit(WS, P2, T.owner);
  check("…and the paid draft submits", r.status === 200, r.text.slice(0, 120));

  console.log("── 6. flag off");
  delete process.env.FLAG_EVENT_PAID_V1;
  r = await call("GET", W(WS, "/agreement"), { tok: T.owner });
  check("GET /agreement: 404", r.status === 404, r.status);
  r = await call("POST", W(WS, "/agreement/accept"), { tok: T.owner, body: { version: "v2", accept: true } });
  check("POST accept: 404", r.status === 404, r.status);

  fs.rmSync(DIR, { recursive: true, force: true });
  finish(server);
})();
