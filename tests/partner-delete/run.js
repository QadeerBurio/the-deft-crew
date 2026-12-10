// Employer and organizer accounts deleting themselves (feat/partner-delete, owner 10 Dec 2026): the full steps,
// through the REAL server (server.js), on in-memory data. The same steps run for the web page and for an admin.
//   1. employer: jobs taken down (archived, contact cleared), students with an open application, an upcoming interview
//      or an open offer hear about it; interviews cancelled, offers withdrawn; the hiring timeline stays the student's
//      without the employer; company verification, its documents, hiring access, plan requests, ratings, resumes sent
//      to them, posts and chats gone; billing kept without them for 6 years; the employer's id is nowhere else
//   2. organizer: upcoming published events cancelled FIRST with the normal flow (registered students told), past
//      events stay; drafts, workspace, membership, team and invites gone (the team told); verification documents gone;
//      the agreement kept without them for 6 years; their seat in another organizer's team gone; the activity log
//      (append-only, no personal data) untouched
//   3. the admin preview counts what goes
//   node tests/partner-delete/run.js [serverDir]
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || "test-only-not-a-key";
const path = require("path");
const http = require("http");
const Module = require("module");
const h = require("../hiring-fixes/harness")(process.argv[2], { models: ["Post", "Chat", "AdminAuditLog", "AdminActionLog", "OtpCode"] });
const { check, oid, user, fake, coll, reqS, SERVER, same, token } = h;
process.env.MONGO_URI = "mongodb://127.0.0.1:1/test-only-never-connected";
process.env.BACKEND_MONGO_URI = "mongodb://127.0.0.1:1/test-only-never-connected";
process.env.PORT = "0";
process.env.BACKGROUND_JOBS = "off";

const prevLoad = Module._load;
Module._load = function (request, parent, isMain) {
  const from = parent?.filename || "";
  if (request === "./config/db" && from === path.join(SERVER, "server.js")) return async () => {};
  if (/chat-service[\\/]dist[\\/]config[\\/]db$/.test(request) || request === "./chat-service/dist/config/db") return { connectDB: async () => {} };
  const resolved = (() => { try { return Module._resolveFilename(request, parent, isMain); } catch { return ""; } })();
  if (resolved.endsWith(path.join("utils", "mailer.js"))) return { sendMail: async () => ({ sent: true }), logMailerStatus: () => {}, mailProvider: "test" };
  return prevLoad.apply(this, arguments);
};
let server = null;
const realCreate = http.createServer;
http.createServer = function (...a) { const s = realCreate.apply(this, a); if (!server) server = s; return s; };
reqS("./server.js");
http.createServer = realCreate;

function call(method, url, { auth, body = {} } = {}) {
  const payload = JSON.stringify(body);
  return new Promise((resolve) => {
    const hd = { "content-type": "application/json", "content-length": Buffer.byteLength(payload) };
    if (auth) hd.authorization = auth;
    const q = http.request({ host: "127.0.0.1", port: server.address().port, method, path: url, headers: hd, timeout: 20000 }, (res) => {
      let t = ""; res.on("data", (c) => (t += c)); res.on("end", () => { let j = null; try { j = JSON.parse(t); } catch {} resolve({ status: res.statusCode, json: j, text: t }); });
    });
    q.on("timeout", () => { q.destroy(); resolve({ status: 0, text: "timeout" }); });
    q.on("error", (e) => resolve({ status: 0, text: String(e) }));
    q.write(payload);
    q.end();
  });
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const { Event, Registration } = reqS("./models/Event");
const Chat = reqS("./models/Chat");
const C = (name) => coll(name);
const EV = Event.collection.collectionName, REG = Registration.collection.collectionName;
const rows = (name, f = () => true) => (fake.STORE.get(name) || []).filter(f);
const R = (model, f) => rows(C(model), f);
const DAY = 864e5;
const now = new Date();
const future = new Date(Date.now() + 10 * DAY), past = new Date(Date.now() - 10 * DAY);

// every stored row, any collection, that still mentions this id
function whereIs(id) {
  const s = String(id), hits = [];
  for (const [name, list] of fake.STORE) for (const d of list) if (JSON.stringify(d).includes(s)) hits.push(name);
  return [...new Set(hits)];
}

// ---------- data ----------
const ids = { E: oid(), O: oid(), S: oid(), S2: oid(), M: oid(), O2: oid(), ADM: oid(), E3: oid(), O3: oid() };
fake.seed(C("User"), [
  user(ids.E, "employee", "Hire Co"), user(ids.O, "organizer", "Code Club"), user(ids.S, "student", "Sana Student"),
  user(ids.S2, "student", "Saad Student"), user(ids.M, "student", "Team Mate"), user(ids.O2, "organizer", "Other Club"),
  user(ids.ADM, "admin", "Site Admin"), user(ids.E3, "employee", "Gone Co"), user(ids.O3, "organizer", "Third Club"),
]);
// employer
const job1 = oid(), job2 = oid(), app1 = oid(), app2 = oid(), ivFuture = oid(), ivPast = oid(), offer = oid(), rating = oid(), trial = oid(), bill = oid(), conv = oid();
fake.seed(C("Job"), [
  { _id: job1, title: "Backend dev", companyName: "Hire Co", email: "jobs@hire.co", companyWebsite: "hire.co", companyLogo: "", postedBy: ids.E, active: true, createdAt: now },
  { _id: job2, title: "Designer", companyName: "Hire Co", email: "jobs@hire.co", postedBy: ids.E, active: true, createdAt: now },
]);
fake.seed(C("JobApplication"), [
  { _id: app1, jobId: job1, userId: ids.S, status: "shortlisted", appliedAt: now },
  { _id: app2, jobId: job2, userId: ids.S2, status: "hired", appliedAt: past },
]);
fake.seed(C("CareerInterview"), [
  { _id: ivFuture, application: app1, job: job1, employer: ids.E, candidate: ids.S, startsAt: future, status: "invited", meetingLink: "https://meet.example/x", note: "bring a laptop" },
  { _id: ivPast, application: app2, job: job2, employer: ids.E, candidate: ids.S2, startsAt: past, status: "completed", meetingLink: "https://meet.example/y" },
]);
fake.seed(C("CareerOffer"), [{ _id: offer, application: app1, job: job1, employer: ids.E, candidate: ids.S, status: "sent", terms: "PKR 100k" }]);
fake.seed(C("CareerApplicationEvent"), [{ _id: oid(), application: app2, job: job2, candidate: ids.S2, employer: ids.E, actor: ids.E, type: "hired", metadata: { note: "great hire", outcome: "hired" }, createdAt: past }]);
fake.seed(C("CareerOutcome"), [{ _id: oid(), application: app2, job: job2, candidate: ids.S2, employer: ids.E, outcome: "hired" }]);
fake.seed(C("CareerRating"), [{ _id: rating, application: app2, job: job2, employer: ids.E, candidate: ids.S2, rater: ids.S2, ratee: ids.E, stars: 5 }]);
fake.seed(C("CareerRatingReport"), [{ _id: oid(), rating, reporter: ids.S, reason: "spam" }]);
fake.seed(C("CareerApplicationResumeAttachment"), [{ _id: oid(), applicationId: app1, jobId: job1, userId: ids.S, employerId: ids.E }]);
fake.seed(C("CareerMatchSnapshot"), [{ _id: oid(), application: app1, job: job1, candidate: ids.S, employer: ids.E }]);
fake.seed(C("EmployerCompanyVerification"), [{ _id: oid(), employerUserId: ids.E, companyName: "Hire Co", status: "approved" }]);
fake.seed(C("EmployerVerificationDocument"), [{ _id: oid(), employerUserId: ids.E, kind: "ntn_certificate", mimeType: "application/pdf", size: 10 }]);
fake.seed(C("EmployerHiringAccess"), [{ _id: oid(), employerUserId: ids.E }]);
fake.seed(C("EmployerPlanRequest"), [{ _id: oid(), employerUserId: ids.E, status: "open" }]);
fake.seed(C("EmployerHiringTrial"), [{ _id: trial, companyGroupKey: "hire.co", activatedBy: ids.E, history: [{ action: "activated", by: ids.E, at: past }] }]);
fake.seed(C("EmployerHiringBillingEvent"), [{ _id: bill, companyGroupKey: "hire.co", employerUserId: ids.E, applicationId: app2, eventType: "free_hire_consumed", feeWaived: true, amount: 0, currency: "PKR", policyVersion: "v1", note: "first hire", idempotencyKey: "k1", createdAt: past }]);
fake.seed(C("Post"), [{ _id: oid(), author: ids.E, content: "we're hiring", likes: [], comments: [], createdAt: now }]);
fake.seed(Chat.Conversation.collection.collectionName, [{ _id: conv, participants: [ids.E, ids.S], createdAt: now }]);
fake.seed(Chat.Message.collection.collectionName, [{ _id: oid(), conversationId: conv, sender: ids.E, text: "hi Sana", createdAt: now }]);

// organizer
const ws = oid(), ws2 = oid(), dFuture = oid(), dPast = oid(), dDraft = oid(), evFuture = oid(), evPast = oid();
fake.seed(C("OrganizerWorkspace"), [
  { _id: ws, name: "Code Club", type: "university_society", status: "active", contact: { email: "club@uni.edu", phone: "03001112223" }, createdBy: ids.O, verification: { method: "document" } },
  { _id: ws2, name: "Other Club", type: "independent", status: "active", createdBy: ids.O2, verification: { method: "document" } },
]);
fake.seed(C("OrganizerMembership"), [{ _id: oid(), userId: ids.O, workspaceId: ws, role: "owner" }, { _id: oid(), userId: ids.O2, workspaceId: ws2, role: "owner" }]);
fake.seed(C("OrganizerTeamMember"), [
  { _id: oid(), workspaceId: ws, userId: ids.M, role: "manager", status: "active", invitedBy: ids.O },
  { _id: oid(), workspaceId: ws2, userId: ids.O, role: "checkin", status: "active", invitedBy: ids.O2 },
]);
fake.seed(C("OrganizerInvite"), [{ _id: oid(), workspaceId: ws, email: "new@uni.edu", role: "checkin", status: "pending", invitedBy: ids.O }]);
fake.seed(C("OrganizerVerificationDocument"), [{ _id: oid(), userId: ids.O, workspaceId: ws, kind: "letter", mimeType: "application/pdf", size: 10, deleteAfter: future }]);
fake.seed(C("OrganizerAgreementAcceptance"), [{ _id: oid(), workspaceId: ws, userId: ids.O, version: "1.0", workspaceName: "Code Club", ipHash: "abc", acceptedAt: past }]);
const logOther = oid(), logInOther = oid();
fake.seed(C("OrganizerAuditLog"), [
  { _id: oid(), workspaceId: ws, actorId: ids.O, actorKind: "organizer", action: "draft.submitted", at: past },
  { _id: logInOther, workspaceId: ws2, actorId: ids.O, actorKind: "organizer", action: "checkin.override", at: past }, // O in another workspace
  { _id: logOther, workspaceId: ws2, actorId: ids.O2, actorKind: "organizer", action: "draft.submitted", at: past }, // someone else's
]);
fake.seed(C("EventDraft"), [
  { _id: dFuture, workspaceId: ws, createdBy: ids.O, status: "approved", publishedEventId: evFuture, startAt: future, endAt: future, content: { title: "Hack night" } },
  { _id: dPast, workspaceId: ws, createdBy: ids.O, status: "approved", publishedEventId: evPast, startAt: past, endAt: past, content: { title: "Old meetup" } },
  { _id: dDraft, workspaceId: ws, createdBy: ids.O, status: "draft", publishedEventId: null, content: { title: "Idea" } },
]);
fake.seed(EV, [
  { _id: evFuture, title: "Hack night", date: "next week", status: "approved", startAt: future, endAt: future, ownerMeta: { kind: "organizer", workspaceId: ws, draftId: dFuture }, fee: { amount: 0 } },
  { _id: evPast, title: "Old meetup", date: "last week", status: "approved", startAt: past, endAt: past, ownerMeta: { kind: "organizer", workspaceId: ws, draftId: dPast }, fee: { amount: 0 } },
]);
fake.seed(REG, [
  { _id: oid(), eventId: evFuture, userId: ids.S, seats: 1, studentName: "Sana Student" },
  { _id: oid(), eventId: evPast, userId: ids.S2, seats: 1, studentName: "Saad Student" },
]);

const noticesFor = (id, re) => R("Notification", (n) => same(n.recipient, id) && re.test(`${n.title} ${n.description}`));

(async () => {
  for (let i = 0; i < 100 && (!server || !server.listening); i++) await wait(50);
  check("server.js booted on in-memory data", !!server && server.listening);

  console.log("── 3. the admin preview");
  let r = await call("GET", `/api/admin/users/${ids.E}/delete-preview`, { auth: `Bearer ${token(ids.ADM, "admin")}` });
  const pc = r.json?.data?.counts || r.json?.counts || {};
  check("employer preview: supported, 2 jobs taken down, 1 interview cancelled, 1 offer withdrawn", r.status === 200 && JSON.stringify(r.json).includes('"supported":true') && pc.jobsTakenDown === 2 && pc.openInterviewsCancelled === 1 && pc.openOffersWithdrawn === 1, `${r.status} ${r.text}`.slice(0, 300));
  r = await call("GET", `/api/admin/users/${ids.O}/delete-preview`, { auth: `Bearer ${token(ids.ADM, "admin")}` });
  const po = r.json?.data?.counts || r.json?.counts || {};
  check("organizer preview: 1 workspace, 3 drafts, 1 team member", r.status === 200 && po.workspaces === 1 && po.eventDrafts === 3 && po.teamMembers === 1, `${r.status} ${r.text}`.slice(0, 300));

  console.log("── 1. the employer deletes their account (app)");
  r = await call("DELETE", "/api/auth/delete-account", { auth: `Bearer ${token(ids.E, "employee")}` });
  check("200, account gone", r.status === 200 && R("User", (u) => same(u._id, ids.E)).length === 0, `${r.status} ${r.text}`);
  const audit = R("AdminAuditLog", (a) => same(a.targetId, ids.E))[0];
  check("audit: self-delete via app, role employee, done", audit?.action === "self-delete" && audit.via === "app" && audit.role === "employee" && audit.status === "done", JSON.stringify(audit || {}).slice(0, 200));
  const jobs = R("Job", (j) => same(j._id, job1) || same(j._id, job2));
  check("jobs taken down: archived (account-deleted), not active, contact cleared, title and company kept", jobs.length === 2 && jobs.every((j) => j.active === false && j.archivedReason === "account-deleted" && j.archivedAt && j.email === "deleted@tdc.invalid" && !j.companyWebsite && j.title && j.companyName === "Hire Co"), JSON.stringify(jobs).slice(0, 300));
  check("students' applications stay theirs", R("JobApplication", (a) => same(a._id, app1) || same(a._id, app2)).length === 2);
  const iv = R("CareerInterview", (i) => same(i._id, ivFuture))[0], ivP = R("CareerInterview", (i) => same(i._id, ivPast))[0];
  check("upcoming interview cancelled, meeting link and note cleared; the past one keeps its status", iv?.status === "cancelled" && !iv.meetingLink && !iv.note && ivP?.status === "completed" && !ivP.meetingLink);
  check("open offer withdrawn, the student's terms kept", R("CareerOffer", (o) => same(o._id, offer))[0]?.status === "withdrawn" && R("CareerOffer", (o) => same(o._id, offer))[0]?.terms === "PKR 100k");
  const tl = R("CareerApplicationEvent", (e) => same(e.candidate, ids.S2))[0];
  check("hiring timeline stays the student's, employer replaced, the employer's note gone, the outcome kept", !!tl && !same(tl.employer, ids.E) && !same(tl.actor, ids.E) && tl.metadata?.note === undefined && tl.metadata?.outcome === "hired", JSON.stringify(tl || {}));
  check("Sana told: job closed, interview cancelled, offer withdrawn", noticesFor(ids.S, /closed: the employer left tdc/).length === 1 && noticesFor(ids.S, /interview .*cancelled/i).length === 1 && noticesFor(ids.S, /offer .*withdrawn/i).length === 1, JSON.stringify(R("Notification", (n) => same(n.recipient, ids.S))).slice(0, 400));
  check("Saad (hired, nothing open) isn't told anything", noticesFor(ids.S2, /employer left/).length === 0);
  check("company verification, its documents, hiring access, plan requests gone", ["EmployerCompanyVerification", "EmployerVerificationDocument", "EmployerHiringAccess", "EmployerPlanRequest"].every((m) => R(m).length === 0));
  check("ratings and their reports, resumes sent to them, match evidence gone", R("CareerRating").length === 0 && R("CareerRatingReport").length === 0 && R("CareerApplicationResumeAttachment").length === 0 && R("CareerMatchSnapshot").length === 0);
  check("their post and their chat with Sana gone", R("Post", (p) => same(p.author, ids.E)).length === 0 && rows(Chat.Conversation.collection.collectionName, (c) => same(c._id, conv)).length === 0);
  const b = R("EmployerHiringBillingEvent", (x) => same(x._id, bill))[0];
  const years = b?.retainUntil ? (new Date(b.retainUntil) - now) / (365.25 * DAY) : 0;
  check("billing kept without them for 6 years (amount and type stay, note cleared)", !!b && !same(b.employerUserId, ids.E) && b.note === "" && b.amount === 0 && years > 5.9 && years < 6.1, JSON.stringify(b || {}));
  const t = R("EmployerHiringTrial", (x) => same(x._id, trial))[0];
  check("the company's free hire stays; who switched it on replaced", !!t && !same(t.activatedBy, ids.E) && !same(t.history?.[0]?.by, ids.E));
  check("the employer's id is nowhere (except their own audit entry)", whereIs(ids.E).filter((c) => c !== C("AdminAuditLog")).length === 0, whereIs(ids.E).join(" "));

  console.log("── 2. the organizer deletes their account (app)");
  r = await call("DELETE", "/api/auth/delete-account", { auth: `Bearer ${token(ids.O, "organizer")}` });
  check("200, account gone", r.status === 200 && R("User", (u) => same(u._id, ids.O)).length === 0, `${r.status} ${r.text}`);
  const ef = rows(EV, (e) => same(e._id, evFuture))[0], ep = rows(EV, (e) => same(e._id, evPast))[0];
  check("upcoming event cancelled (the normal cancel flow); the past one stays as it was", ef?.status === "cancelled" && !!ef.cancelledAt && ep?.status === "approved", `${ef?.status} ${ep?.status}`);
  check("Sana (registered for it) told it's cancelled; Saad (past event) not", noticesFor(ids.S, /Hack night is cancelled/).length === 1 && noticesFor(ids.S2, /cancelled/).length === 0, JSON.stringify(noticesFor(ids.S, /cancel/)).slice(0, 300));
  check("registrations stay (students' tickets and history)", rows(REG).length === 2);
  check("drafts, workspace, membership gone", R("EventDraft").length === 0 && R("OrganizerWorkspace", (w) => same(w._id, ws)).length === 0 && R("OrganizerMembership", (m) => same(m.userId, ids.O)).length === 0);
  check("the team and invites of the workspace gone; the team mate told", R("OrganizerTeamMember", (m) => same(m.workspaceId, ws)).length === 0 && R("OrganizerInvite").length === 0 && noticesFor(ids.M, /workspace closed/).length === 1);
  check("their seat in another organizer's team gone; that workspace untouched", R("OrganizerTeamMember", (m) => same(m.userId, ids.O)).length === 0 && R("OrganizerWorkspace", (w) => same(w._id, ws2)).length === 1);
  check("verification documents gone", R("OrganizerVerificationDocument").length === 0);
  const ag = R("OrganizerAgreementAcceptance")[0];
  const agYears = ag?.retainUntil ? (new Date(ag.retainUntil) - now) / (365.25 * DAY) : 0;
  check("agreement kept without them for 6 years (version, date, workspace name; ip hash cleared)", !!ag && !same(ag.userId, ids.O) && ag.ipHash === "" && ag.version === "1.0" && agYears > 5.9 && agYears < 6.1, JSON.stringify(ag || {}));
  const yrs = (d) => (d ? (new Date(d) - now) / (365.25 * DAY) : 0);
  const mine = R("OrganizerAuditLog", (a) => !same(a._id, logOther)), other = R("OrganizerAuditLog", (a) => same(a._id, logOther))[0];
  check("activity log: their entries (own workspace, elsewhere, and the cancel just now) unchanged but removed in 2 years", mine.length >= 3 && mine.some((a) => same(a._id, logInOther)) && mine.some((a) => a.action === "event.cancelled") && mine.every((a) => yrs(a.purgeAt) > 1.9 && yrs(a.purgeAt) < 2.1 && same(a.actorId, ids.O) && a.action), JSON.stringify(mine).slice(0, 300));
  check("activity log: another organizer's entry untouched (no expiry)", !!other && !other.purgeAt);
  const OAL = reqS("./models/OrganizerAuditLog");
  const refused = async (fn) => { try { await fn(); return false; } catch (e) { return /append-only/.test(e.message); } };
  check("activity log: still append-only (an edit, an expiry without retention, an expiry plus an edit: all refused)",
    (await refused(() => OAL.updateMany({}, { $set: { note: "x" } }, { retention: true }))) &&
    (await refused(() => OAL.updateMany({}, { $set: { purgeAt: new Date() } }))) &&
    (await refused(() => OAL.updateMany({}, { $set: { purgeAt: new Date(), action: "event.published" } }, { retention: true }))) &&
    (await refused(() => OAL.deleteMany({}))));
  const oAudit = R("AdminAuditLog", (a) => same(a.targetId, ids.O))[0];
  check("audit: done, says 1 event cancelled first", oAudit?.status === "done" && oAudit.external?.eventsCancelled?.eventsCancelled === 1, JSON.stringify(oAudit?.external || {}).slice(0, 200));
  const left = whereIs(ids.O).filter((c) => c !== C("AdminAuditLog") && c !== C("OrganizerAuditLog") && c !== EV && c !== C("EventDraft"));
  check("the organizer's id is nowhere but the audit entries and the cancelled event's 'cancelled by'", left.length === 0, left.join(" "));

  console.log("── 4. an admin deletes an employer / organizer account: a reason is required");
  process.env.ADMIN_DELETE_ENABLED = "true";
  const ADM = `Bearer ${token(ids.ADM, "admin")}`;
  r = await call("GET", `/api/admin/users/${ids.E3}/delete-preview`, { auth: ADM });
  check("preview says a reason is required (10+ characters)", r.json?.reasonRequired === true && r.json?.reasonMin === 10, r.text.slice(0, 200));
  r = await call("DELETE", `/api/admin/users/${ids.E3}`, { auth: ADM, body: { confirmName: "Gone Co" } });
  check("no reason → 400, nothing deleted", r.status === 400 && /reason/.test(r.text) && R("User", (u) => same(u._id, ids.E3)).length === 1 && R("AdminAuditLog", (a) => same(a.targetId, ids.E3)).length === 0, `${r.status} ${r.text}`);
  r = await call("DELETE", `/api/admin/users/${ids.E3}`, { auth: ADM, body: { confirmName: "Gone Co", reason: "   fake co  " } });
  check("a reason under 10 characters (spaces don't count) → 400", r.status === 400 && R("User", (u) => same(u._id, ids.E3)).length === 1, `${r.status} ${r.text}`);
  r = await call("DELETE", `/api/admin/users/${ids.E3}`, { auth: ADM, body: { confirmName: "Gone Co", reason: "fake company, reported by 3 students" } });
  const a3 = R("AdminAuditLog", (a) => same(a.targetId, ids.E3))[0];
  const l3 = R("AdminActionLog", (a) => a.action === "account.delete" && a.targetId === String(ids.E3))[0];
  check("with a reason → 200; the reason stored in the deletion record", r.status === 200 && R("User", (u) => same(u._id, ids.E3)).length === 0 && a3?.reason === "fake company, reported by 3 students" && a3.status === "done" && a3.via === "admin", `${r.status} ${JSON.stringify(a3 || {}).slice(0, 200)}`);
  check("and in the admin action log (who, which account, why)", !!l3 && same(l3.admin, ids.ADM) && l3.reason === "fake company, reported by 3 students" && l3.targetType === "User", JSON.stringify(l3 || {}));
  r = await call("DELETE", `/api/admin/users/${ids.O3}`, { auth: ADM, body: { confirmName: "Third Club", reason: "short" } });
  check("an organizer too: a short reason → 400", r.status === 400 && R("User", (u) => same(u._id, ids.O3)).length === 1, `${r.status} ${r.text}`);
  r = await call("DELETE", `/api/admin/users/${ids.O3}`, { auth: ADM, body: { confirmName: "Third Club", reason: "duplicate account of Code Club" } });
  check("an organizer with a reason → 200, reason stored", r.status === 200 && R("AdminAuditLog", (a) => same(a.targetId, ids.O3))[0]?.reason === "duplicate account of Code Club", `${r.status} ${r.text}`);

  server.close();
  const failed = h.results.filter((x) => !x).length;
  console.log(`
${h.results.length - failed}/${h.results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error("FATAL", e); process.exit(2); });
