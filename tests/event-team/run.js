// Event Creator Phase 3a (flag eventTeamV1): team roles, invitations, QR check-in, the registrations CSV, organizer e-mails
//   0. flag off: no team routes, owner-only as in Phase 1
//   1. invitations: single use, expire after 7 days, can be revoked, the invited e-mail only; sign-up from an invitation
//   2. role boundaries: a manager edits and exports but can't change settings, the team or cancel; check-in staff only
//      check in their assigned events (no list, no export, no answers); another organizer gets nothing
//   3. check-in: valid / already (when, by whom) / wrong event / cancelled / invalid; two scans at once = one check-in;
//      the counter; undo (owner / manager, logged); the window (3 h before to 6 h after) and the owner's override;
//      the app's ticket shows the check-in
//   4. export: consent controls phone and e-mail, formula cells are neutralised, logged, 10 an hour
//   5. consent at registration: only on an organizer's event; the details reply says organizerEvent, never ownerMeta
//   6. a removed member loses access on the next call; a role change applies at once
//   7. e-mails: application decided, changes requested, event approved, the opt-in daily summary; normal priority;
//      nothing while the flag is off for the owner
//   node tests/event-team/run.js [serverDir]
const Module = require("module");
const h = require("../hiring-fixes/harness")(process.argv[2], { extraRoutes: [["/api/events", "./routes/event.routes"], ["/api/organizer", "./routes/organizer.routes"]] });
const { check, oid, user, token, fake, call, start, finish, reqS } = h;

// a mailer that records what is sent (the harness's own stub returns a fresh object per require)
const sent = [];
const prevLoad = Module._load;
const MAILER = require("path").join("utils", "mailer.js");
Module._load = function (request, parent, isMain) {
  const resolved = (() => { try { return Module._resolveFilename(request, parent, isMain); } catch { return ""; } })();
  if (resolved.endsWith(MAILER)) return { sendMail: async (m) => { sent.push(m); return { ok: true }; }, logMailerStatus: () => {}, mailProvider: "test" };
  return prevLoad.apply(this, arguments);
};

const { Event, Registration } = reqS("./models/Event");
const coll = (M) => M.collection.collectionName;
const rows = (M, f = () => true) => (fake.STORE.get(coll(M)) || []).filter(f);
const User = reqS("./models/User");
const OrganizerWorkspace = reqS("./models/OrganizerWorkspace");
const OrganizerMembership = reqS("./models/OrganizerMembership");
const OrganizerTeamMember = reqS("./models/OrganizerTeamMember");
const OrganizerInvite = reqS("./models/OrganizerInvite");
const EventDraft = reqS("./models/EventDraft");
const OrganizerAuditLog = reqS("./models/OrganizerAuditLog");
const tickets = reqS("./services/events/tickets");
const emails = reqS("./services/events/organizerEmails");
const same = (a, b) => String(a) === String(b);

const OWNER = oid(), MGR = oid(), STAFF = oid(), OTHER = oid(), STUDENT = oid(), S2 = oid(), S3 = oid(), ADMIN = oid(), OWNER3 = oid();
fake.seed(coll(User), [
  user(OWNER, "organizer", "Olivia Owner"), user(MGR, "organizer", "Manny Manager"), user(STAFF, "organizer", "Sami Staff"),
  user(OTHER, "brand", "Other Brand"), user(STUDENT, "student", "Sara Student"), user(S2, "student", "Hamza Student"),
  user(S3, "student", "Iqra Student"), user(ADMIN, "admin", "Ayesha Admin"), user(OWNER3, "organizer", "Nadia Newowner"),
]);
const T = { owner: token(OWNER, "organizer"), mgr: token(MGR, "organizer"), staff: token(STAFF, "organizer"), other: token(OTHER, "brand"), student: token(STUDENT, "student"), s2: token(S2, "student"), s3: token(S3, "student"), admin: token(ADMIN, "admin") };

const now = Date.now();
const WS = oid(), WS2 = oid(), WS3 = oid();
const ws = (id, name, status, extra = {}) => ({ _id: id, name, type: "university_society", city: "Karachi", contact: { email: "society@x.pk", phone: "03001112222" }, verification: { method: "document", documentIds: [] }, notificationPrefs: { reviewEmails: true, registrationDigest: true, dailySummary: false }, status, createdBy: OWNER, createdAt: new Date(), updatedAt: new Date(), ...extra });
fake.seed(coll(OrganizerWorkspace), [ws(WS, "IBA Debating Society", "active"), ws(WS2, "Other Society", "active", { createdBy: OTHER }), ws(WS3, "New Society", "pending", { createdBy: OWNER3 })]);
fake.seed(coll(OrganizerMembership), [
  { _id: oid(), userId: OWNER, workspaceId: WS, role: "owner", createdAt: new Date() },
  { _id: oid(), userId: OTHER, workspaceId: WS2, role: "owner", createdAt: new Date() },
  { _id: oid(), userId: OWNER3, workspaceId: WS3, role: "owner", createdAt: new Date() },
]);
const D1 = oid(), D2 = oid(), D3 = oid(), DX = oid(), DSUB = oid();
const E1 = oid(), E2 = oid(), EX = oid(), E5 = oid(), E6 = oid();
const content = (title) => ({ title, category: "Workshops", city: "Karachi", questions: [{ key: "q1", label: "Your role", type: "text" }] });
fake.seed(coll(EventDraft), [
  { _id: D1, workspaceId: WS, createdBy: OWNER, status: "approved", content: content("Debate Night"), publishedContent: content("Debate Night"), publishedEventId: E1, version: 1, publishedVersion: 1, revisions: [], createdAt: new Date(), updatedAt: new Date() },
  { _id: D2, workspaceId: WS, createdBy: OWNER, status: "approved", content: content("Mock Trial"), publishedContent: content("Mock Trial"), publishedEventId: E2, version: 1, publishedVersion: 1, revisions: [], createdAt: new Date(), updatedAt: new Date() },
  { _id: D3, workspaceId: WS, createdBy: OWNER, status: "draft", content: content("Unpublished"), version: 1, revisions: [], createdAt: new Date(), updatedAt: new Date() },
  { _id: DX, workspaceId: WS2, createdBy: OTHER, status: "approved", content: content("Other Event"), publishedContent: content("Other Event"), publishedEventId: EX, version: 1, publishedVersion: 1, revisions: [], createdAt: new Date(), updatedAt: new Date() },
  { _id: DSUB, workspaceId: WS, createdBy: OWNER, status: "submitted", content: content("In Review"), version: 2, revisions: [], submittedAt: new Date(), createdAt: new Date(), updatedAt: new Date() },
]);
const ev = (id, title, draftId, wsId, extra = {}) => ({ _id: id, title, type: "Workshops", status: "approved", isExpired: false, date: "Sat", city: "Karachi", startAt: new Date(now + 3600e3), endAt: new Date(now + 3 * 3600e3), registeredCount: 0, capacity: null, source: "manual", isImported: false, ...(wsId ? { ownerMeta: { kind: "organizer", workspaceId: wsId, draftId } } : {}), createdAt: new Date(), updatedAt: new Date(), ...extra });
fake.seed(coll(Event), [ev(E1, "Debate Night", D1, WS, { registeredCount: 3 }), ev(E2, "Mock Trial", D2, WS), ev(EX, "Other Event", DX, WS2), ev(E5, "Open Mic", null, WS), ev(E6, "Admin Fair", null, null)]);
const C1 = "TDC-AAAA-2222", C2 = "TDC-BBBB-3333", C3 = "TDC-CCCC-4444", C4 = "TDC-DDDD-5555", CX = "TDC-EEEE-6666";
const tk = (code, status = "valid", extra = {}) => ({ code, seat: 1, of: 1, status, issuedAt: new Date(), ...extra });
const reg = (id, eventId, userId, name, code, extra = {}) => ({ _id: id, eventId, userId, studentName: name, email: `${name.split(" ")[0].toLowerCase()}@uni.pk`, whatsapp: "03009998888", university: "IBA", seats: 1, payment: { status: "not_required" }, tickets: [tk(code, extra.ticketStatus || "valid")], answers: { q1: extra.answer || "Speaker" }, shareContact: !!extra.shareContact, createdAt: new Date(now - 3600e3), updatedAt: new Date() });
const R1 = oid(), R2 = oid(), R3 = oid(), R4 = oid(), RX = oid();
fake.seed(coll(Registration), [
  reg(R1, E1, STUDENT, "Sara Student", C1, { shareContact: true }),
  reg(R2, E1, S2, "Hamza Student", C2, { answer: "=HYPERLINK(\"http://evil\")" }),
  reg(R3, E1, S3, "Iqra Student", C3, { ticketStatus: "cancelled" }),
  reg(R4, E2, STUDENT, "Sara Student", C4),
  reg(RX, EX, S2, "Hamza Student", CX),
]);
const audits = (action) => rows(OrganizerAuditLog, (a) => a.action === action);
const W = (wid, rest = "") => `/api/organizer/workspaces/${wid}${rest}`;
const tokenOf = (url) => String(url || "").split("/invite/")[1];

(async () => {
  const server = start();
  process.env.FLAG_EVENT_CREATOR_V1 = "on";

  console.log("── 0. flag off: owner-only, no team routes");
  let r = await call("GET", W(WS, "/team"), { tok: T.owner });
  check("team page: 404 while eventTeamV1 is off", r.status === 404, r.status);
  r = await call("GET", W(WS, "/checkin/events"), { tok: T.owner });
  check("check-in: 404 while off", r.status === 404, r.status);
  r = await call("GET", W(WS, `/events/${D1}/registrations.csv`), { tok: T.owner });
  check("export: 404 while off", r.status === 404, r.status);
  r = await call("GET", W(WS, "/dashboard"), { tok: T.owner });
  check("the owner's dashboard still works (Phase 1)", r.status === 200 && r.json.role === "owner", r.status);

  process.env.FLAG_EVENT_TEAM_V1 = "on";
  console.log("── 1. invitations");
  r = await call("POST", W(WS, "/team/invites"), { tok: T.owner, body: { email: "not-an-email", role: "manager" } });
  check("a bad e-mail: 400", r.status === 400 && r.json.field === "email", JSON.stringify(r.json));
  r = await call("POST", W(WS, "/team/invites"), { tok: T.owner, body: { email: "samistaff@test.local", role: "checkin", draftIds: [] } });
  check("check-in staff without an event: 400", r.status === 400 && r.json.field === "draftIds", JSON.stringify(r.json));
  r = await call("POST", W(WS, "/team/invites"), { tok: T.owner, body: { email: "samistaff@test.local", role: "checkin", draftIds: [String(DX)] } });
  check("check-in staff for another workspace's event: 400", r.status === 400, JSON.stringify(r.json));
  r = await call("POST", W(WS, "/team/invites"), { tok: T.owner, body: { email: "oliviaowner@test.local", role: "manager" } });
  check("inviting the owner: 409", r.status === 409 && r.json.code === "ALREADY_OWNER", JSON.stringify(r.json));
  r = await call("POST", W(WS, "/team/invites"), { tok: T.owner, body: { email: "sarastudent@test.local", role: "manager" } });
  check("inviting a student account: 409", r.status === 409 && r.json.code === "WRONG_ACCOUNT", JSON.stringify(r.json));

  sent.length = 0;
  r = await call("POST", W(WS, "/team/invites"), { tok: T.owner, body: { email: "MannyManager@test.local", role: "manager" } });
  const mgrToken = tokenOf(r.json?.inviteUrl);
  check("invite a manager: 201, a link with a long random token, e-mailed", r.status === 201 && /^[A-Za-z0-9_-]{43}$/.test(mgrToken || "") && r.json.emailed === true && sent.some((m) => m.to === "mannymanager@test.local" && m.html.includes(mgrToken)), JSON.stringify(r.json));
  check("…the invitation e-mail is normal priority", sent.every((m) => m.priority !== "critical"));
  check("…only the token's hash is stored", rows(OrganizerInvite).every((i) => !JSON.stringify(i).includes(mgrToken)) && rows(OrganizerInvite).some((i) => i.tokenHash && i.email === "mannymanager@test.local"));
  check("…expires in 7 days", (() => { const i = rows(OrganizerInvite, (x) => x.email === "mannymanager@test.local" && x.status === "pending")[0]; return i && Math.abs(new Date(i.expiresAt) - Date.now() - 7 * 86400e3) < 60e3; })());
  r = await call("GET", `/api/organizer/invites/${mgrToken}`);
  check("the link's page (public): workspace, role, invited e-mail", r.status === 200 && r.json.invite.workspace === "IBA Debating Society" && r.json.invite.role === "manager" && r.json.invite.email === "mannymanager@test.local" && r.json.hasAccount === true, JSON.stringify(r.json));
  r = await call("POST", `/api/organizer/invites/${mgrToken}/accept`, { tok: T.staff });
  check("accepted by another account: 403 (the invited e-mail only)", r.status === 403 && r.json.code === "WRONG_EMAIL", JSON.stringify(r.json));
  const [a1, a2] = await Promise.all([call("POST", `/api/organizer/invites/${mgrToken}/accept`, { tok: T.mgr }), call("POST", `/api/organizer/invites/${mgrToken}/accept`, { tok: T.mgr })]);
  check("accepted twice at once: one joins, the other is told it was used (single use)", [a1.status, a2.status].sort().join() === "200,410" && rows(OrganizerTeamMember, (m) => same(m.userId, MGR)).length === 1, `${a1.status} ${a2.status}`);
  r = await call("POST", `/api/organizer/invites/${mgrToken}/accept`, { tok: T.mgr });
  check("…and again later: 410 INVITE_ACCEPTED", r.status === 410 && r.json.code === "INVITE_ACCEPTED", JSON.stringify(r.json));

  r = await call("POST", W(WS, "/team/invites"), { tok: T.owner, body: { email: "samistaff@test.local", role: "checkin", draftIds: [String(D1)] } });
  const revokedToken = tokenOf(r.json?.inviteUrl);
  r = await call("DELETE", W(WS, `/team/invites/${r.json.invite.id}`), { tok: T.owner });
  check("revoke an invitation: 200", r.status === 200, r.status);
  r = await call("POST", `/api/organizer/invites/${revokedToken}/accept`, { tok: T.staff });
  check("…its link no longer works: 410 INVITE_REVOKED", r.status === 410 && r.json.code === "INVITE_REVOKED", JSON.stringify(r.json));
  r = await call("POST", W(WS, "/team/invites"), { tok: T.owner, body: { email: "samistaff@test.local", role: "checkin", draftIds: [String(D1)] } });
  const staffToken = tokenOf(r.json?.inviteUrl);
  r = await call("POST", `/api/organizer/invites/${staffToken}/accept`, { tok: T.staff });
  check("check-in staff join for Debate Night", r.status === 200 && r.json.role === "checkin", JSON.stringify(r.json));

  r = await call("POST", W(WS, "/team/invites"), { tok: T.owner, body: { email: "late@x.pk", role: "manager" } });
  const lateToken = tokenOf(r.json?.inviteUrl);
  for (const i of rows(OrganizerInvite, (x) => x.email === "late@x.pk")) i.expiresAt = new Date(Date.now() - 1000);
  r = await call("GET", `/api/organizer/invites/${lateToken}`);
  check("an invitation after 7 days: 410 INVITE_EXPIRED", r.status === 410 && r.json.code === "INVITE_EXPIRED", JSON.stringify(r.json));
  r = await call("POST", `/api/organizer/invites/${lateToken}/signup`, { body: { name: "Late Person", password: "Secret1x" } });
  check("…no sign-up from it either", r.status === 410, r.status);
  r = await call("GET", "/api/organizer/invites/not-a-real-token");
  check("a made-up link: 404", r.status === 404, r.status);

  r = await call("POST", W(WS, "/team/invites"), { tok: T.owner, body: { email: "newbie@x.pk", role: "manager" } });
  const newToken = tokenOf(r.json?.inviteUrl);
  r = await call("POST", `/api/organizer/invites/${newToken}/signup`, { body: { name: "New Bie", password: "weak" } });
  check("sign-up from an invitation: a weak password is refused", r.status === 400 && r.json.field === "password", JSON.stringify(r.json));
  r = await call("POST", `/api/organizer/invites/${newToken}/signup`, { body: { name: "New Bie", password: "Secret1x" } });
  const newbie = rows(User, (u) => u.email === "newbie@x.pk")[0];
  check("…an organizer account with the invited e-mail", r.status === 201 && newbie && newbie.role === "organizer", JSON.stringify(r.json));
  r = await call("POST", `/api/organizer/invites/${newToken}/accept`, { tok: token(newbie._id, "organizer") });
  check("…then accepting after log-in", r.status === 200, JSON.stringify(r.json));
  r = await call("POST", `/api/organizer/invites/${newToken}/signup`, { body: { name: "Again", password: "Secret1x" } });
  check("…the used link can't make another account", r.status === 410, r.status);
  check("audit: invited, revoked, joined", audits("team.invited").length >= 4 && audits("team.invite_revoked").length >= 1 && audits("team.joined").length === 3);

  r = await call("GET", W(WS, "/team"), { tok: T.owner });
  check("the team page: 3 members (manager, check-in, manager), no tokens", r.status === 200 && r.json.members.length === 3 && r.json.members.some((m) => m.role === "checkin" && m.draftIds.includes(String(D1))) && !JSON.stringify(r.json).includes(mgrToken), JSON.stringify(r.json).slice(0, 300));
  r = await call("GET", "/api/organizer/me", { tok: T.staff });
  check("/me for check-in staff: the workspace with role checkin and their events, no private contact", r.status === 200 && r.json.memberships.some((m) => m.role === "checkin" && m.workspace.name === "IBA Debating Society" && !m.workspace.contact && m.draftIds?.includes(String(D1))), JSON.stringify(r.json).slice(0, 300));

  console.log("── 2. role boundaries");
  r = await call("GET", W(WS, "/dashboard"), { tok: T.mgr });
  check("manager: the dashboard (no private contact details)", r.status === 200 && r.json.role === "manager" && !r.json.workspace.contact, JSON.stringify(r.json?.workspace));
  r = await call("POST", W(WS, "/events"), { tok: T.mgr, body: { title: "Manager's Draft", category: "Workshops" } });
  check("manager: creates a draft", r.status === 201, r.status);
  r = await call("GET", W(WS, `/events/${D1}/registrations`), { tok: T.mgr });
  check("manager: registrations", r.status === 200 && r.json.items.length === 3, r.status);
  for (const [label, method, url, body] of [["settings", "PUT", W(WS), { city: "Lahore" }], ["the team", "GET", W(WS, "/team")], ["invite", "POST", W(WS, "/team/invites"), { email: "a@b.pk", role: "manager" }], ["cancel", "POST", W(WS, `/events/${D1}/cancel-request`), { reason: "rain rain" }]]) {
    r = await call(method, url, { tok: T.mgr, body });
    check(`manager: no ${label} (404)`, r.status === 404, r.status);
  }
  for (const [label, url] of [["dashboard", W(WS, "/dashboard")], ["events list", W(WS, "/events")], ["one event", W(WS, `/events/${D1}`)], ["registrations list", W(WS, `/events/${D1}/registrations`)], ["export", W(WS, `/events/${D1}/registrations.csv`)], ["stats", W(WS, `/events/${D1}/stats`)], ["the team", W(WS, "/team")]]) {
    r = await call("GET", url, { tok: T.staff });
    check(`check-in staff: no ${label} (404)`, r.status === 404, r.status);
  }
  r = await call("GET", W(WS, "/checkin/events"), { tok: T.staff });
  check("check-in staff: only their assigned event, with the counter, no undo", r.status === 200 && r.json.items.length === 1 && r.json.items[0].draftId === String(D1) && r.json.items[0].registered === 2 && r.json.canUndo === false && !JSON.stringify(r.json).includes("Speaker"), JSON.stringify(r.json).slice(0, 300));
  r = await call("POST", W(WS, `/checkin/events/${D2}/scan`), { tok: T.staff, body: { code: C4 } });
  check("check-in staff: another event of the workspace (not assigned): 404", r.status === 404, r.status);
  r = await call("GET", W(WS, "/checkin/events"), { tok: T.other });
  check("another organizer: 404", r.status === 404, r.status);
  r = await call("POST", W(WS2, `/checkin/events/${DX}/scan`), { tok: T.owner, body: { code: CX } });
  check("an owner in someone else's workspace: 404", r.status === 404, r.status);

  console.log("── 3. check-in");
  r = await call("POST", W(WS, `/checkin/events/${D1}/scan`), { tok: T.staff, body: { code: "tdc-aaaa-2222" } });
  check("valid: name, seats, tier, and the counter", r.status === 200 && r.json.result === "valid" && r.json.ticket.name === "Sara Student" && r.json.ticket.seats === 1 && r.json.checkedIn === 1 && r.json.registered === 2, JSON.stringify(r.json));
  r = await call("POST", W(WS, `/checkin/events/${D1}/scan`), { tok: T.mgr, body: { code: C1 } });
  check("already checked in: when and by whom", r.status === 200 && r.json.result === "already" && r.json.checkedInBy === "Sami Staff" && !!r.json.checkedInAt, JSON.stringify(r.json));
  const [s1, s2] = await Promise.all([call("POST", W(WS, `/checkin/events/${D1}/scan`), { tok: T.staff, body: { code: C2 } }), call("POST", W(WS, `/checkin/events/${D1}/scan`), { tok: T.mgr, body: { code: C2 } })]);
  check("two staff scan the same ticket at once: one check-in, one 'already'", [s1.json.result, s2.json.result].sort().join() === "already,valid" && rows(Registration, (x) => same(x._id, R2))[0].tickets[0].status === "used", `${s1.json.result} ${s2.json.result}`);
  r = await call("POST", W(WS, `/checkin/events/${D1}/scan`), { tok: T.staff, body: { code: C4 } });
  check("wrong event (nothing about that event)", r.json.result === "wrong_event" && !r.json.ticket && !JSON.stringify(r.json).includes("Mock Trial"), JSON.stringify(r.json));
  r = await call("POST", W(WS, `/checkin/events/${D1}/scan`), { tok: T.staff, body: { code: C3 } });
  check("cancelled ticket", r.json.result === "cancelled", JSON.stringify(r.json));
  r = await call("POST", W(WS, `/checkin/events/${D1}/scan`), { tok: T.staff, body: { code: "TDC-ZZZZ-9999" } });
  check("unknown code: invalid", r.json.result === "invalid", JSON.stringify(r.json));
  r = await call("POST", W(WS, `/checkin/events/${D1}/scan`), { tok: T.staff, body: { code: "hello" } });
  check("not a ticket code: invalid", r.json.result === "invalid", JSON.stringify(r.json));
  r = await call("GET", W(WS, `/checkin/events/${D1}`), { tok: T.mgr });
  check("the counter: 2 checked in of 2 (the cancelled seat isn't counted)", r.json.event.checkedIn === 2 && r.json.event.registered === 2 && r.json.canUndo === true && r.json.canOverride === false, JSON.stringify(r.json));
  const view = tickets.ticketView(rows(Registration, (x) => same(x._id, R1))[0], rows(Event, (e) => same(e._id, E1))[0]);
  check("the app's ticket: status used + checkedInAt (shown as 'checked in')", view.tickets[0].status === "used" && !!view.tickets[0].checkedInAt, JSON.stringify(view.tickets));

  r = await call("POST", W(WS, `/checkin/events/${D1}/undo`), { tok: T.staff, body: { code: C1 } });
  check("undo by check-in staff: 404", r.status === 404, r.status);
  r = await call("POST", W(WS, `/checkin/events/${D1}/undo`), { tok: T.mgr, body: { code: C1 } });
  check("undo by a manager: back to valid, counter 1, logged", r.status === 200 && r.json.checkedIn === 1 && rows(Registration, (x) => same(x._id, R1))[0].tickets[0].status === "valid" && audits("checkin.undone").length === 1, JSON.stringify(r.json));
  r = await call("POST", W(WS, `/checkin/events/${D1}/undo`), { tok: T.mgr, body: { code: C1 } });
  check("…again: 409 not checked in", r.status === 409, r.status);

  const e1 = rows(Event, (e) => same(e._id, E1))[0];
  const keepStart = e1.startAt, keepEnd = e1.endAt;
  e1.startAt = new Date(now + 2 * 86400e3); e1.endAt = new Date(now + 2 * 86400e3 + 3600e3);
  r = await call("POST", W(WS, `/checkin/events/${D1}/scan`), { tok: T.mgr, body: { code: C1 } });
  check("two days before: outside the window (409), with the window", r.status === 409 && r.json.code === "OUTSIDE_WINDOW" && !!r.json.window, JSON.stringify(r.json));
  r = await call("POST", W(WS, `/checkin/events/${D1}/scan`), { tok: T.mgr, body: { code: C1, override: true } });
  check("…a manager can't override", r.status === 409, r.status);
  r = await call("POST", W(WS, `/checkin/events/${D1}/scan`), { tok: T.owner, body: { code: C1, override: true } });
  check("…the owner can (logged)", r.status === 200 && r.json.result === "valid" && audits("checkin.override").length === 1, JSON.stringify(r.json));
  e1.startAt = new Date(now - 10 * 3600e3); e1.endAt = new Date(now - 7 * 3600e3);
  r = await call("POST", W(WS, `/checkin/events/${D1}/scan`), { tok: T.staff, body: { code: C2 } });
  check("7 hours after the end: closed", r.status === 409, r.status);
  e1.startAt = new Date(now - 10 * 3600e3); e1.endAt = new Date(now - 5 * 3600e3);
  r = await call("POST", W(WS, `/checkin/events/${D1}/scan`), { tok: T.staff, body: { code: C2 } });
  check("5 hours after the end: still open", r.status === 200, r.status);
  e1.startAt = keepStart; e1.endAt = keepEnd;

  console.log("── 4. export");
  r = await call("GET", W(WS, `/events/${D1}/registrations.csv`), { tok: T.owner });
  const csv = r.text || "";
  const lines = csv.replace(/^﻿/, "").trim().split(/\r\n/);
  check("the CSV: name, university, registered at, seats, ticket status, checked in at, answers, shared contact", r.status === 200 && /text\/csv/.test(r.headers["content-type"]) && lines[0] === "name,university,registered at,seats,ticket status,checked in at,Your role,phone (shared),e-mail (shared)" && lines.length === 4, lines[0]);
  const sara = lines.find((l) => l.startsWith("Sara Student")), hamza = lines.find((l) => l.startsWith("Hamza Student"));
  check("consent ticked: phone and e-mail", /03009998888,sara@uni\.pk$/.test(sara || ""), sara);
  check("not ticked: no phone, no e-mail", /,,$/.test(hamza || "") && !hamza.includes("hamza@uni.pk") && !hamza.includes("0300999"), hamza);
  check("a formula answer is neutralised ('=…)", (hamza || "").includes(`"'=HYPERLINK(""http://evil"")"`), hamza);
  check("the check-in time is in the row", /,used,\d{4}-\d\d-\d\dT/.test(hamza || ""), hamza);
  check("logged: who, which event, row count", audits("registrations.exported").some((a) => same(a.actorId, OWNER) && same(a.eventId, E1) && a.meta.rows === 3 && a.meta.withContact === 1));
  let codes = [];
  for (let i = 0; i < 10; i++) codes.push((await call("GET", W(WS, `/events/${D1}/registrations.csv`), { tok: T.mgr })).status);
  check("10 exports an hour per person, the 11th is refused (429)", codes.slice(0, 10).every((c) => c === 200) && (await call("GET", W(WS, `/events/${D1}/registrations.csv`), { tok: T.mgr })).status === 429, codes.join());
  r = await call("GET", W(WS, `/events/${D1}/registrations.csv`), { tok: T.owner });
  check("…counted per person (the owner can still export)", r.status === 200, r.status);

  console.log("── 5. consent at registration");
  r = await call("GET", `/api/events/${E5}`);
  check("an organizer's event says organizerEvent (never ownerMeta)", r.status === 200 && r.json.organizerEvent === true && !("ownerMeta" in r.json), JSON.stringify(r.json).slice(0, 200));
  r = await call("GET", `/api/events/${E6}`);
  check("an admin's event doesn't", r.status === 200 && !r.json.organizerEvent, JSON.stringify(r.json).slice(0, 120));
  r = await call("POST", "/api/events/register", { tok: T.s3, body: { eventId: String(E5), studentName: "Iqra Student", whatsapp: "03001234567", email: "iqra@uni.pk", shareContact: true } });
  const iq = rows(Registration, (x) => same(x.eventId, E5) && same(x.userId, S3))[0];
  check("ticked on an organizer's event: stored", (r.status === 200 || r.status === 201) && iq && iq.shareContact === true, `${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
  r = await call("POST", "/api/events/register", { tok: T.s2, body: { eventId: String(E5), studentName: "Hamza Student", whatsapp: "03001234567", email: "hamza@uni.pk" } });
  check("not ticked: off by default", rows(Registration, (x) => same(x.eventId, E5) && same(x.userId, S2))[0]?.shareContact === false, r.status);
  r = await call("POST", "/api/events/register", { tok: T.s3, body: { eventId: String(E6), studentName: "Iqra Student", whatsapp: "03001234567", email: "iqra@uni.pk", shareContact: true } });
  check("an admin's event: never stored as shared", rows(Registration, (x) => same(x.eventId, E6) && same(x.userId, S3))[0]?.shareContact === false, r.status);

  console.log("── 6. removal and role changes take effect at once");
  r = await call("GET", W(WS, "/team"), { tok: T.owner });
  const staffRow = r.json.members.find((m) => m.role === "checkin"), mgrRow = r.json.members.find((m) => m.userId === String(MGR));
  r = await call("PATCH", W(WS, `/team/members/${staffRow.id}`), { tok: T.owner, body: { role: "manager" } });
  check("check-in staff → manager", r.status === 200 && r.json.members.find((m) => m.id === staffRow.id).role === "manager", JSON.stringify(r.json).slice(0, 200));
  r = await call("GET", W(WS, `/events/${D1}/registrations`), { tok: T.staff });
  check("…sees registrations on the next call", r.status === 200, r.status);
  r = await call("PATCH", W(WS, `/team/members/${staffRow.id}`), { tok: T.owner, body: { role: "checkin", draftIds: [] } });
  check("back to check-in staff without an event: 400", r.status === 400, r.status);
  r = await call("PATCH", W(WS, `/team/members/${staffRow.id}`), { tok: T.owner, body: { role: "checkin", draftIds: [String(D2)] } });
  r = await call("GET", W(WS, `/events/${D1}/registrations`), { tok: T.staff });
  const r2 = await call("POST", W(WS, `/checkin/events/${D1}/scan`), { tok: T.staff, body: { code: C1 } });
  check("…and loses the list and Debate Night at once", r.status === 404 && r2.status === 404, `${r.status} ${r2.status}`);
  r = await call("DELETE", W(WS, `/team/members/${mgrRow.id}`), { tok: T.owner });
  check("remove the manager", r.status === 200 && !r.json.members.some((m) => m.id === mgrRow.id), r.status);
  for (const [label, method, url] of [["dashboard", "GET", W(WS, "/dashboard")], ["registrations", "GET", W(WS, `/events/${D1}/registrations`)], ["scan", "POST", W(WS, `/checkin/events/${D1}/scan`)], ["export", "GET", W(WS, `/events/${D1}/registrations.csv`)]]) {
    r = await call(method, url, { tok: T.mgr, body: method === "POST" ? { code: C2 } : undefined });
    check(`removed manager, next call: ${label} 404`, r.status === 404, r.status);
  }
  r = await call("GET", "/api/organizer/me", { tok: T.mgr });
  check("…and the workspace is gone from their switcher", r.status === 200 && !r.json.memberships.some((m) => m.workspace.id === String(WS)), JSON.stringify(r.json).slice(0, 200));
  check("audit: role changed, removed", audits("team.role_changed").length === 2 && audits("team.removed").length === 1);

  console.log("── 7. organizer e-mails");
  sent.length = 0;
  r = await call("POST", `/api/organizer/admin/applications/${WS3}/decide`, { tok: T.admin, body: { action: "approve" } });
  check("application approved: the owner gets an e-mail (normal priority)", r.status === 200 && sent.length === 1 && sent[0].to === "nadianewowner@test.local" && /approved/i.test(sent[0].subject) && sent[0].priority !== "critical", JSON.stringify(sent.map((m) => [m.to, m.subject])));
  sent.length = 0;
  r = await call("POST", `/api/organizer/admin/reviews/${DSUB}/decide`, { tok: T.admin, body: { action: "request_changes", notes: "Add the venue address please" } });
  check("changes requested: e-mail with the notes", r.status === 200 && sent.length === 1 && sent[0].to === "oliviaowner@test.local" && sent[0].html.includes("Add the venue address please"), JSON.stringify(sent.map((m) => m.subject)));
  sent.length = 0;
  await emails.eventReviewed(rows(EventDraft, (d) => same(d._id, D1))[0], "approved");
  check("event approved: 'is live' e-mail", sent.length === 1 && /live/.test(sent[0].subject), JSON.stringify(sent.map((m) => m.subject)));
  sent.length = 0;
  rows(OrganizerWorkspace, (w) => same(w._id, WS))[0].notificationPrefs.reviewEmails = false;
  await emails.eventReviewed(rows(EventDraft, (d) => same(d._id, D1))[0], "approved");
  check("review e-mails turned off in Settings: none", sent.length === 0);
  rows(OrganizerWorkspace, (w) => same(w._id, WS))[0].notificationPrefs.reviewEmails = true;

  sent.length = 0;
  let out = await emails.runDaily();
  check("daily summary: off by default (opt-in), nothing sent", out.sent === 0 && sent.length === 0, JSON.stringify(out));
  r = await call("PUT", W(WS), { tok: T.owner, body: { notificationPrefs: { dailySummary: true } } });
  check("the owner turns it on in Settings", r.status === 200 && r.json.workspace.notificationPrefs.dailySummary === true, JSON.stringify(r.json?.workspace?.notificationPrefs));
  out = await emails.runDaily();
  check("…one summary with today's registrations", out.sent === 1 && sent.length === 1 && sent[0].to === "oliviaowner@test.local" && /Debate Night/.test(sent[0].html) && sent[0].priority !== "critical", JSON.stringify(out));
  check("…the e-mail escapes text from organizers", (() => { const { esc } = emails._test; return esc("<b>x</b>") === "&lt;b&gt;x&lt;/b&gt;"; })());
  sent.length = 0;
  process.env.FLAG_EVENT_TEAM_V1 = "off";
  out = await emails.runDaily();
  await emails.eventReviewed(rows(EventDraft, (d) => same(d._id, D1))[0], "approved");
  check("flag off: no organizer e-mails at all", sent.length === 0, JSON.stringify(sent.map((m) => m.subject)));
  r = await call("GET", W(WS, `/events/${D1}/registrations`), { tok: T.staff });
  check("flag off: team members are out (owner-only again)", r.status === 404, r.status);
  r = await call("GET", W(WS, "/dashboard"), { tok: T.owner });
  check("…the owner still works", r.status === 200, r.status);

  finish(server);
})().catch((e) => { console.error(e); process.exit(1); });
