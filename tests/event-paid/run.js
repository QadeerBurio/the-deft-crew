// Event Creator Phase 3b (flag eventPaidV1): paid organizer events, the organizer collects and verifies
//   0. flag off: free events only, no payment routes
//   1. the draft: price, accounts, a required refund policy and refund contact; the new-organizer cap (PKR 3,000 a
//      ticket, 100 paid seats) until 3 completed events with no upheld dispute; an admin lifts it (logged)
//   2. published: the refund policy is public, the accounts only in /payment-info, the proof goes private
//   3. registering: a private proof (the student's own, this event's), required; one transaction ID per event
//   4. role boundaries: owner and manager review payments; check-in staff, other organizers and tdc admins don't
//   5. verify issues the tickets, reject returns the seats, the student sends proof again
//   6. proof privacy: only a signed 5-minute link opens it; forged / expired links don't; deleted 180 days after
//   7. cancel → refund_pending for paid and paying students, the notice gives the refund contact, the organizer marks
//      each, admins see the open-refunds list; a student can't delete a paid registration
//   8. disputes: reasons, one open at a time, the admin queue, proof via the dispute (logged), upheld counts and pauses
//   9. no regression: an admin's paid event is still reviewed by tdc admins with public receipt links
//   node tests/event-paid/run.js [serverDir]
const crypto = require("crypto");
const h = require("../hiring-fixes/harness")(process.argv[2], { extraRoutes: [["/api/events", "./routes/event.routes"], ["/api/organizer", "./routes/organizer.routes"]] });
const { check, oid, user, token, fake, call, start, finish, reqS } = h;
// the Organizer Agreement is published and accepted for every workspace here (tests/organizer-agreement covers the gate)
const AGREEMENT_DIR = require("fs").mkdtempSync(require("path").join(require("os").tmpdir(), "tdc-agreement-"));
require("fs").writeFileSync(require("path").join(AGREEMENT_DIR, "organizer-agreement-v1.md"), ["# Organizer Agreement", "", "Test text."].join("\n"));
process.env.ORGANIZER_AGREEMENT_DIR = AGREEMENT_DIR;

const { Event, Registration } = reqS("./models/Event");
const coll = (M) => M.collection.collectionName;
const rows = (M, f = () => true) => (fake.STORE.get(coll(M)) || []).filter(f);
const User = reqS("./models/User");
const OrganizerWorkspace = reqS("./models/OrganizerWorkspace");
const OrganizerMembership = reqS("./models/OrganizerMembership");
const OrganizerTeamMember = reqS("./models/OrganizerTeamMember");
const EventDraft = reqS("./models/EventDraft");
const OrganizerAuditLog = reqS("./models/OrganizerAuditLog");
const PaymentProof = reqS("./models/PaymentProof");
const EventDispute = reqS("./models/EventDispute");
const Notification = reqS("./models/Notification");
const paidSvc = reqS("./services/events/organizerPaid");
const same = (a, b) => String(a) === String(b);
const audits = (action) => rows(OrganizerAuditLog, (a) => a.action === action);

const OWNER = oid(), MGR = oid(), STAFF = oid(), OTHER = oid(), STUDENT = oid(), S2 = oid(), S3 = oid(), ADMIN = oid(), OWNER2 = oid(), OWNER3 = oid();
fake.seed(coll(User), [
  user(OWNER, "organizer", "Olivia Owner"), user(MGR, "organizer", "Manny Manager"), user(STAFF, "organizer", "Sami Staff"), user(OTHER, "brand", "Other Brand"),
  user(STUDENT, "student", "Sara Student"), user(S2, "student", "Hamza Student"), user(S3, "student", "Iqra Student"), user(ADMIN, "admin", "Ayesha Admin"),
  user(OWNER2, "organizer", "Second Owner"), user(OWNER3, "organizer", "Third Owner"),
]);
const T = { owner: token(OWNER, "organizer"), mgr: token(MGR, "organizer"), staff: token(STAFF, "organizer"), other: token(OTHER, "brand"), student: token(STUDENT, "student"), s2: token(S2, "student"), s3: token(S3, "student"), admin: token(ADMIN, "admin"), owner2: token(OWNER2, "organizer") };

const now = Date.now();
const future = (days, hours = 18) => new Date(Math.floor(now / 86400e3) * 86400e3 + days * 86400e3 + hours * 3600e3).toISOString();
const WS = oid(), WS2 = oid(), WS3 = oid(), WSX = oid();
const ws = (id, name, by) => ({ _id: id, name, type: "university_society", city: "Karachi", contact: { email: "s@x.pk", phone: "03001112222" }, publicContact: "@society", verification: { method: "document", documentIds: [] }, notificationPrefs: { reviewEmails: true }, status: "active", createdBy: by, createdAt: new Date(), updatedAt: new Date() });
fake.seed(coll(OrganizerWorkspace), [ws(WS, "IBA Debating Society", OWNER), ws(WS2, "LUMS Music Club", OWNER2), ws(WS3, "NED Robotics", OWNER3), ws(WSX, "Other Society", OTHER)]);
fake.seed(coll(OrganizerMembership), [
  { _id: oid(), userId: OWNER, workspaceId: WS, role: "owner" }, { _id: oid(), userId: OWNER2, workspaceId: WS2, role: "owner" },
  { _id: oid(), userId: OWNER3, workspaceId: WS3, role: "owner" }, { _id: oid(), userId: OTHER, workspaceId: WSX, role: "owner" },
]);
fake.seed(reqS("./models/OrganizerAgreementAcceptance").collection.collectionName, [WS, WS2, WS3, WSX].map((w) => ({ _id: oid(), workspaceId: w, userId: OWNER, version: "v1", textSha256: "x", acceptedAt: new Date() })));
const DRAFT_PLACEHOLDER = oid();
fake.seed(coll(OrganizerTeamMember), [
  { _id: oid(), workspaceId: WS, userId: MGR, role: "manager", draftIds: [], status: "active", createdAt: new Date() },
  { _id: oid(), workspaceId: WS, userId: STAFF, role: "checkin", draftIds: [DRAFT_PLACEHOLDER], status: "active", createdAt: new Date() },
]);
// WS3: three completed (past) published events → no cap
const past = [oid(), oid(), oid()];
fake.seed(coll(EventDraft), past.map((eid, i) => ({ _id: oid(), workspaceId: WS3, createdBy: OWNER3, status: "approved", content: { title: `Past ${i}` }, publishedEventId: eid, version: 1, publishedVersion: 1, revisions: [], createdAt: new Date(), updatedAt: new Date() })));
fake.seed(coll(Event), past.map((eid, i) => ({ _id: eid, title: `Past ${i}`, type: "Workshops", status: "approved", startAt: new Date(now - (10 + i) * 86400e3), endAt: new Date(now - (10 + i) * 86400e3 + 7200e3), ownerMeta: { kind: "organizer", workspaceId: WS3 }, registeredCount: 0, createdAt: new Date(), updatedAt: new Date() })));

const CHECKLIST = { noAlcoholSheeshaGambling: true, noHateOrAdult: true, venueAndDateAccurate: true, noExternalPayment: true };
const ACCOUNT = { method: "easypaisa", accountTitle: "IBA Debating Society", accountNumber: "03001234567" };
const POLICY = "Full refund up to 48 hours before the event. No refunds after that, except if we cancel.";
const goodContent = {
  category: "Workshops", title: "Debate Masterclass", description: "A two-hour masterclass on competitive debating, for every student who wants to start.",
  venue: "IBA Main Campus, Aman Tower", city: "Karachi", startAt: future(10), endAt: future(10, 20), registrationCloses: future(9),
  capacity: 80, details: { level: "Beginner", durationHours: 2 },
};
const W = (wid, rest = "") => `/api/organizer/workspaces/${wid}${rest}`;
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), crypto.randomBytes(64)]);
function upload(url, tok, buf = PNG, type = "image/png") {
  const b = "----tdc" + crypto.randomBytes(6).toString("hex");
  const raw = Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="proof.png"\r\nContent-Type: ${type}\r\n\r\n`), buf, Buffer.from(`\r\n--${b}--\r\n`)]);
  return call("POST", url, { tok, raw, headers: { "content-type": `multipart/form-data; boundary=${b}` } });
}
function getRaw(url) {
  return new Promise((resolve) => {
    const http = require("http");
    http.get(`http://127.0.0.1:${h.port || process.env.TEST_PORT || 0}${url}`, (res) => { const chunks = []; res.on("data", (c) => chunks.push(c)); res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) })); }).on("error", () => resolve({ status: 0 }));
  });
}
const register = (tok, eventId, name, payment) => call("POST", "/api/events/register", { tok, body: { eventId: String(eventId), formVersion: 2, studentName: name, whatsapp: "03001234567", email: `${name.split(" ")[0].toLowerCase()}@uni.pk`, university: "IBA", payment } });

(async () => {
  const server = start();
  process.env.FLAG_EVENT_CREATOR_V1 = "on";
  process.env.FLAG_EVENT_TEAM_V1 = "on";

  console.log("── 0. flag off: free events only");
  let r = await call("POST", W(WS, "/events"), { tok: T.owner, body: { ...goodContent, fee: { amount: 500 } } });
  check("a priced draft: 400 (free events only)", r.status === 400 && /free/i.test(r.json?.message || ""), r.text.slice(0, 120));
  r = await call("POST", W(WS, "/events"), { tok: T.owner, body: { ...goodContent, refundPolicy: POLICY } });
  check("a refund policy without the flag: 400", r.status === 400, r.status);
  r = await call("GET", W(WS, "/paid"), { tok: T.owner });
  check("the cap page: 404", r.status === 404, r.status);

  process.env.FLAG_EVENT_PAID_V1 = "on";
  console.log("── 1. the draft and the new-organizer cap");
  r = await call("GET", W(WS, "/paid"), { tok: T.owner });
  check("a new organizer is capped: PKR 3,000, 100 seats, 0 of 3 completed events", r.status === 200 && r.json.caps.capped === true && r.json.caps.maxPrice === 3000 && r.json.caps.maxSeats === 100 && r.json.caps.completedEvents === 0, JSON.stringify(r.json));
  r = await call("POST", W(WS, "/events"), { tok: T.owner, body: { ...goodContent, fee: { amount: 3500 } } });
  check("PKR 3,500 a ticket: 400 (the cap)", r.status === 400 && /3,000/.test(r.json?.message || ""), r.json?.message);
  r = await call("POST", W(WS, "/events"), { tok: T.owner, body: { ...goodContent, fee: { amount: 2500 }, capacity: 150 } });
  check("150 paid seats: 400 (the cap)", r.status === 400 && /100 paid seats/.test(r.json?.message || ""), r.json?.message);
  r = await call("POST", W(WS, "/events"), { tok: T.mgr, body: { ...goodContent, fee: { amount: 2500 }, paymentAccounts: [ACCOUNT] } });
  const D = r.json?.draft?.id;
  check("a manager saves a PKR 2,500 draft with an Easypaisa account", r.status === 201 && r.json.draft.content.fee.amount === 2500 && r.json.draft.content.paymentAccounts.length === 1 && r.json.draft.price === 2500, r.text.slice(0, 200));
  for (const m of rows(OrganizerTeamMember, (x) => same(x.userId, STAFF))) m.draftIds = [D];
  r = await call("POST", W(WS, `/events/${D}/submit`), { tok: T.owner });
  check("submit without a refund policy: 400 (required)", r.status === 400 && (r.json.errors || []).some((e) => /refund policy/.test(e)) && (r.json.errors || []).some((e) => /refund contact/.test(e)), JSON.stringify(r.json?.errors));
  r = await call("PUT", W(WS, `/events/${D}`), { tok: T.owner, body: { refundPolicy: "No refunds." } });
  r = await call("POST", W(WS, `/events/${D}/submit`), { tok: T.owner });
  check("a 11-character policy: still 400", r.status === 400 && (r.json.errors || []).some((e) => /refund policy/.test(e)), JSON.stringify(r.json?.errors));
  r = await call("PUT", W(WS, `/events/${D}`), { tok: T.owner, body: { refundPolicy: POLICY, refundContact: "refunds@ibads.pk / 0300 1112222", description: "Pay to our Easypaisa 03001234567 then come along to this masterclass on debating." } });
  r = await call("POST", W(WS, `/events/${D}/submit`), { tok: T.owner });
  check("account details in the text: 400 (they go in the payment section)", r.status === 400 && (r.json.errors || []).some((e) => /payment section/.test(e)), JSON.stringify(r.json?.errors));
  r = await call("PUT", W(WS, `/events/${D}`), { tok: T.owner, body: { description: goodContent.description } });
  r = await call("POST", W(WS, `/events/${D}/submit`), { tok: T.owner });
  check("with the policy and the contact: submitted", r.status === 200 && r.json.draft.status === "submitted", JSON.stringify(r.json?.errors || r.json?.message));
  r = await call("POST", W(WS, "/events"), { tok: T.staff, body: { ...goodContent, fee: { amount: 100 } } });
  check("check-in staff can't create events", r.status === 404, r.status);

  r = await call("GET", W(WS3, "/paid"), { tok: token(OWNER3, "organizer") });
  check("3 completed events, no upheld dispute: no cap", r.json?.caps?.capped === false && r.json.caps.completedEvents === 3, JSON.stringify(r.json));
  r = await call("POST", W(WS2, "/events"), { tok: T.owner2, body: { ...goodContent, fee: { amount: 5000 }, capacity: 300, paymentAccounts: [ACCOUNT] } });
  check("WS2 capped: PKR 5,000 refused", r.status === 400, r.status);
  r = await call("POST", `/api/organizer/admin/workspaces/${WS2}/paid-cap`, { tok: T.owner2, body: { lifted: true, reason: "trusted" } });
  check("an organizer can't lift their own cap", r.status === 403 || r.status === 404, r.status);
  r = await call("POST", `/api/organizer/admin/workspaces/${WS2}/paid-cap`, { tok: T.admin, body: { lifted: true } });
  check("an admin must give a reason", r.status === 400, r.status);
  r = await call("POST", `/api/organizer/admin/workspaces/${WS2}/paid-cap`, { tok: T.admin, body: { lifted: true, reason: "Known university club, verified by phone" } });
  check("an admin lifts WS2's cap (logged)", r.status === 200 && r.json.caps.capped === false && audits("paid_cap.changed").some((a) => same(a.workspaceId, WS2) && a.meta.lifted === true), JSON.stringify(r.json));
  r = await call("POST", W(WS2, "/events"), { tok: T.owner2, body: { ...goodContent, fee: { amount: 5000 }, capacity: 300, paymentAccounts: [ACCOUNT] } });
  check("…now PKR 5,000 and 300 seats save", r.status === 201, r.text.slice(0, 160));
  r = await call("GET", "/api/organizer/admin/applications?status=active", { tok: T.admin });
  check("the admin organizer list shows the lifted cap and its reason", r.status === 200 && r.json.items.some((w) => w.id === String(WS2) && w.paidCap?.lifted === true && /verified by phone/.test(w.paidCap.reason)) && r.json.items.some((w) => w.id === String(WS) && w.paidCap?.lifted === false), r.text.slice(0, 200));

  console.log("── 2. published");
  r = await call("POST", `/api/organizer/admin/reviews/${D}/decide`, { tok: T.admin, body: { action: "approve", checklist: CHECKLIST } });
  check("approved and published", r.status === 200, r.text.slice(0, 200));
  const E = rows(EventDraft, (d) => same(d._id, D))[0]?.publishedEventId;
  const ev = rows(Event, (e) => same(e._id, E))[0];
  check("the event: PKR 2,500, the policy, the contact, the account", ev && ev.fee.amount === 2500 && ev.refundPolicy === POLICY && /refunds@ibads/.test(ev.refundContact) && ev.paymentAccounts.length === 1, JSON.stringify(ev && { fee: ev.fee, rp: ev.refundPolicy }));
  r = await call("GET", `/api/events/${E}`);
  check("public details: price and refund policy, never the accounts", r.status === 200 && r.json.refundPolicy === POLICY && r.json.fee.amount === 2500 && !r.text.includes("03001234567") && r.json.organizerEvent === true, r.text.slice(0, 200));
  r = await call("GET", `/api/events/${E}/payment-info`, { tok: T.student });
  check("payment-info (signed in): the account, the policy, a private proof", r.status === 200 && r.json.paymentAccounts[0].accountNumber === "03001234567" && r.json.refundPolicy === POLICY && r.json.privateReceipt === true, r.text.slice(0, 200));
  r = await call("GET", `/api/events/${E}/payment-info`);
  check("payment-info signed out: refused", r.status === 401 || r.status === 403, r.status);

  console.log("── 3. registering with a private proof");
  r = await upload(`/api/events/${E}/payment-proof-file`, T.student, Buffer.from("not an image at all, just text"), "image/png");
  check("a file that isn't an image: 400", r.status === 400, r.status);
  r = await upload(`/api/events/${E}/payment-proof-file`, T.student);
  const P1 = r.json?.receiptId;
  check("Sara uploads her screenshot → a private id (no link)", r.status === 201 && /^[a-f0-9]{24}$/.test(P1 || "") && !/http/.test(r.text), r.text);
  const proof1 = rows(PaymentProof, (p) => same(p._id, P1))[0];
  check("…kept until 180 days after the event ends", proof1 && Math.abs(new Date(proof1.deleteAfter) - (new Date(goodContent.endAt).getTime() + 180 * 86400e3)) < 1000, proof1?.deleteAfter);
  r = await register(T.student, E, "Sara Student", { method: "easypaisa", transactionId: "TXN100001" });
  check("no screenshot: 400 (required for an organizer's paid event)", r.status === 400 && /screenshot/.test(r.json?.message || r.json?.error || ""), r.text.slice(0, 160));
  r = await register(T.s2, E, "Hamza Student", { method: "easypaisa", transactionId: "TXN100002", receiptId: P1 });
  check("someone else's screenshot: 400", r.status === 400, r.status);
  r = await register(T.student, E, "Sara Student", { method: "easypaisa", transactionId: "TXN100001", receiptId: P1, receiptUrl: "https://res.cloudinary.com/testcloud/image/upload/v1/public.png" });
  const R1 = rows(Registration, (x) => same(x.eventId, E) && same(x.userId, STUDENT))[0];
  check("Sara registers: pending, the private proof attached, no public receipt link", r.status === 201 && R1?.payment?.status === "pending" && same(R1.payment.receiptId, P1) && !R1.payment.receiptUrl && same(rows(PaymentProof, (p) => same(p._id, P1))[0].registrationId, R1._id), r.text.slice(0, 200));
  r = await upload(`/api/events/${E}/payment-proof-file`, T.s2);
  const P2 = r.json?.receiptId;
  r = await register(T.s2, E, "Hamza Student", { method: "easypaisa", transactionId: "TXN100001", receiptId: P2 });
  check("the same transaction ID on this event: 409", r.status === 409, r.status);
  r = await register(T.s2, E, "Hamza Student", { method: "easypaisa", transactionId: "TXN100002", receiptId: P2 });
  const R2 = rows(Registration, (x) => same(x.eventId, E) && same(x.userId, S2))[0];
  check("Hamza registers too", r.status === 201 && R2?.payment?.status === "pending", r.status);
  check("seats are held while pending (2 of 80)", rows(Event, (e) => same(e._id, E))[0].registeredCount === 2);

  console.log("── 4. who reviews payments");
  const paidOf = async (tok) => ((await call("GET", "/api/organizer/me", { tok })).json?.memberships || []).find((m) => m.workspace.id === String(WS))?.paid;
  check("/me: owner and manager get paid: true (the portal's payments page); check-in staff: false", (await paidOf(T.owner)) === true && (await paidOf(T.mgr)) === true && (await paidOf(T.staff)) === false);
  r = await call("GET", W(WS, `/events/${D}/payments?status=pending`), { tok: T.mgr });
  check("manager: the pending payments (amount, method, transaction ID, a proof exists), never the file or a link", r.status === 200 && r.json.items.length === 2 && r.json.items.every((x) => x.hasProof && x.amount === 2500 && x.transactionId) && r.json.counts.pending === 2 && !/cloudinary|base64|proofs\//.test(r.text), r.text.slice(0, 200));
  for (const [label, method, url] of [["the list", "GET", W(WS, `/events/${D}/payments`)], ["a decision", "POST", W(WS, `/events/${D}/payments/${R1._id}/decide`)], ["the proof", "POST", W(WS, `/events/${D}/payments/${R1._id}/proof-link`)], ["a refund", "POST", W(WS, `/events/${D}/payments/${R1._id}/refund`)]]) {
    r = await call(method, url, { tok: T.staff, body: { action: "verify", status: "refunded" } });
    check(`check-in staff: no ${label} (404)`, r.status === 404, r.status);
  }
  r = await call("GET", W(WS, `/checkin/events`), { tok: T.staff });
  check("…check-in staff still have check-in", r.status === 200, r.status);
  r = await call("GET", W(WS, `/events/${D}/payments`), { tok: T.other });
  check("another organizer: 404", r.status === 404, r.status);
  r = await call("GET", W(WSX, `/events/${D}/payments`), { tok: T.other });
  check("…not through their own workspace either", r.status === 404, r.status);
  r = await call("PATCH", `/api/events/registrations/${R1._id}/payment`, { tok: T.admin, body: { action: "verify" } });
  check("a tdc admin can't verify an organizer's payment (409: the organizer reviews)", r.status === 409 && r.json.code === "ORGANIZER_REVIEWS", r.text.slice(0, 120));

  console.log("── 5. verify / reject / send again");
  r = await call("POST", W(WS, `/events/${D}/payments/${R1._id}/decide`), { tok: T.mgr, body: { action: "verify" } });
  const r1 = rows(Registration, (x) => same(x._id, R1._id))[0];
  check("manager verifies Sara: verified, her ticket is issued, logged", r.status === 200 && r1.payment.status === "verified" && (r1.tickets || []).filter((t) => t.status === "valid").length === 1 && audits("payment.verified").some((a) => same(a.actorId, MGR)), r.text.slice(0, 160));
  r = await call("POST", W(WS, `/events/${D}/payments/${R2._id}/decide`), { tok: T.owner, body: { action: "reject" } });
  check("reject without a reason: 400", r.status === 400, r.status);
  r = await call("POST", W(WS, `/events/${D}/payments/${R2._id}/decide`), { tok: T.owner, body: { action: "reject", reason: "No payment with this ID on our Easypaisa" } });
  check("owner rejects Hamza: rejected, the seat goes back (1 of 80), logged", r.status === 200 && rows(Registration, (x) => same(x._id, R2._id))[0].payment.status === "rejected" && rows(Event, (e) => same(e._id, E))[0].registeredCount === 1 && audits("payment.rejected").length === 1, r.text.slice(0, 160));
  check("…Hamza is told why", rows(Notification, (n) => same(n.recipient, S2) && /No payment with this ID/.test(n.description || "")).length === 1);
  r = await upload(`/api/events/${E}/payment-proof-file`, T.s2);
  const P3 = r.json?.receiptId;
  r = await call("PATCH", `/api/events/registrations/${R2._id}/payment-proof`, { tok: T.s2, body: { transactionId: "TXN100003" } });
  check("sending again without a new screenshot: 400", r.status === 400, r.status);
  r = await call("PATCH", `/api/events/registrations/${R2._id}/payment-proof`, { tok: T.s2, body: { transactionId: "TXN100003", receiptId: P3 } });
  check("Hamza sends a new screenshot: pending again, the seat taken again", r.status === 200 && rows(Registration, (x) => same(x._id, R2._id))[0].payment.status === "pending" && same(rows(Registration, (x) => same(x._id, R2._id))[0].payment.receiptId, P3) && rows(Event, (e) => same(e._id, E))[0].registeredCount === 2, r.text.slice(0, 160));

  console.log("── 6. the proof is private");
  r = await call("POST", W(WS, `/events/${D}/payments/${R1._id}/proof-link`), { tok: T.mgr });
  const link = r.json?.url;
  check("manager: a signed link that expires in 5 minutes (logged)", r.status === 200 && /^\/api\/organizer\/proofs\//.test(link || "") && Math.abs(new Date(r.json.expiresAt) - Date.now() - 5 * 60e3) < 5000 && audits("payment.proof_viewed").some((a) => same(a.actorId, MGR)), r.text.slice(0, 160));
  r = await call("GET", link);
  check("…opens the screenshot, not cached", r.status === 200 && /image\/png/.test(r.headers["content-type"]) && /no-store/.test(r.headers["cache-control"] || ""), r.status);
  const [body, sig] = link.split("/").pop().split(".");
  r = await call("GET", `/api/organizer/proofs/${body}.${sig.slice(0, -2)}xx`);
  check("a forged signature: 410", r.status === 410, r.status);
  const old = paidSvc.proofLink(P1, MGR, Date.now() - 6 * 60e3);
  r = await call("GET", `/api/organizer/proofs/${old.token}`);
  check("an expired link: 410", r.status === 410, r.status);
  const swapped = Buffer.from(JSON.stringify({ p: String(P2), v: String(MGR), e: Date.now() + 60e3 })).toString("base64url");
  r = await call("GET", `/api/organizer/proofs/${swapped}.${sig}`);
  check("another proof's id under a valid signature: 410", r.status === 410, r.status);
  r = await call("GET", "/api/events/my-registrations", { tok: T.student });
  check("the student's own list: no file, no link", r.status === 200 && !/proofs\/|base64/.test(r.text), r.status);
  check("the proof's bytes are never selected by default (select: false)", PaymentProof.schema.path("data").options.select === false);
  check("the TTL index deletes proofs at deleteAfter", PaymentProof.schema.indexes().some(([k, o]) => k.deleteAfter === 1 && o.expireAfterSeconds === 0));

  console.log("── 7. cancelled: refunds");
  r = await call("DELETE", `/api/events/register/${E}`, { tok: T.student });
  check("Sara can't delete her paid registration: 409 with the refund contact", r.status === 409 && /refunds@ibads/.test(r.json.message) && rows(Registration, (x) => same(x._id, R1._id)).length === 1, r.text.slice(0, 160));
  r = await call("POST", W(WS, `/events/${D}/cancel-request`), { tok: T.mgr, body: { reason: "The venue closed" } });
  check("a manager can't cancel (owner only)", r.status === 404, r.status);
  await call("POST", W(WS, `/events/${D}/cancel-request`), { tok: T.owner, body: { reason: "The venue closed for repairs" } });
  r = await call("POST", W(WS, `/events/${D}/cancel-confirm`), { tok: T.owner, body: { title: "Debate Masterclass" } });
  check("the owner cancels", r.status === 200 && rows(Event, (e) => same(e._id, E))[0].status === "cancelled", r.status);
  check("verified (Sara) and pending (Hamza) → refund_pending; logged", rows(Registration, (x) => same(x.eventId, E) && x.refund?.status === "refund_pending").length === 2 && audits("refunds.opened").some((a) => a.meta.registrations === 2));
  check("…the notice gives the organizer's refund contact", rows(Notification, (n) => same(n.recipient, STUDENT) && /refund/.test(n.description || "") && /refunds@ibads/.test(n.description || "")).length === 1);
  r = await call("GET", "/api/organizer/admin/refunds", { tok: T.admin });
  check("admin: the open-refunds list (the event, 2 open, PKR 5,000, the organizer)", r.status === 200 && r.json.items.some((i) => i.eventId === String(E) && i.open === 2 && i.amount === 5000 && i.workspace === "IBA Debating Society"), r.text.slice(0, 200));
  r = await call("POST", W(WS, `/events/${D}/payments/${R1._id}/refund`), { tok: T.mgr, body: { status: "paid" } });
  check("a wrong refund status: 400", r.status === 400, r.status);
  r = await call("POST", W(WS, `/events/${D}/payments/${R1._id}/refund`), { tok: T.mgr, body: { status: "refunded", note: "Sent back on Easypaisa" } });
  check("manager marks Sara refunded (logged)", r.status === 200 && r.json.payment.refund.status === "refunded" && audits("refund.marked").length === 1, r.text.slice(0, 160));
  r = await call("GET", "/api/organizer/admin/refunds", { tok: T.admin });
  check("…the admin list shows 1 open", r.json.items.find((i) => i.eventId === String(E))?.open === 1, JSON.stringify(r.json.items));
  r = await call("GET", "/api/organizer/admin/refunds", { tok: T.owner });
  check("organizers can't see the admin list", r.status === 403 || r.status === 404, r.status);

  console.log("── 8. disputes");
  r = await call("POST", `/api/events/registrations/${R2._id}/dispute`, { tok: T.s2, body: { reason: "angry" } });
  check("an unknown reason: 400", r.status === 400, r.status);
  r = await call("POST", `/api/events/registrations/${R2._id}/dispute`, { tok: T.s2, body: { reason: "other", details: "hm" } });
  check("'other' needs a few words: 400", r.status === 400, r.status);
  r = await call("POST", `/api/events/registrations/${R2._id}/dispute`, { tok: T.student, body: { reason: "not_refunded" } });
  check("someone else's registration: 404", r.status === 404, r.status);
  r = await call("POST", `/api/events/registrations/${R2._id}/dispute`, { tok: T.s2, body: { reason: "not_refunded", details: "Cancelled a week ago, no refund yet" } });
  const DS = r.json?.dispute?.id;
  check("Hamza reports 'not refunded' (logged)", r.status === 201 && r.json.dispute.status === "open" && audits("dispute.opened").some((a) => a.actorKind === "student"), r.text.slice(0, 160));
  r = await call("POST", `/api/events/registrations/${R2._id}/dispute`, { tok: T.s2, body: { reason: "wrong_charge" } });
  check("a second open report: 409", r.status === 409, r.status);
  r = await call("GET", `/api/events/registrations/${R2._id}/dispute`, { tok: T.s2 });
  check("he sees it open, with his refund status", r.status === 200 && r.json.dispute.status === "open" && r.json.refund.status === "refund_pending" && r.json.reasons.length === 4, r.text.slice(0, 160));
  r = await call("GET", "/api/organizer/admin/disputes", { tok: T.admin });
  check("admin: the dispute queue", r.status === 200 && r.json.items.length === 1 && r.json.items[0].reason === "not_refunded" && r.json.items[0].workspace.name === "IBA Debating Society", r.text.slice(0, 200));
  r = await call("GET", `/api/organizer/admin/disputes/${DS}`, { tok: T.admin });
  check("admin: the dispute with the payment and refund state, no file", r.status === 200 && r.json.dispute.payment.refund === "refund_pending" && r.json.dispute.payment.hasProof === true && !/proofs\//.test(r.text), r.text.slice(0, 200));
  const before = audits("payment.proof_viewed").length;
  r = await call("POST", `/api/organizer/admin/disputes/${DS}/proof-link`, { tok: T.admin });
  check("admin opens the proof only through the dispute (logged)", r.status === 200 && /\/proofs\//.test(r.json.url) && audits("payment.proof_viewed").length === before + 1 && audits("payment.proof_viewed").some((a) => a.actorKind === "admin" && a.meta.disputeId === DS), r.text.slice(0, 160));
  r = await call("GET", r.json.url);
  check("…the link works", r.status === 200, r.status);
  r = await call("POST", `/api/organizer/admin/disputes/${DS}/decide`, { tok: T.admin, body: { outcome: "upheld" } });
  check("deciding needs a note: 400", r.status === 400, r.status);
  r = await call("POST", `/api/organizer/admin/disputes/${DS}/decide`, { tok: T.admin, body: { outcome: "upheld", note: "The organizer didn't refund within 7 days", pause: true } });
  check("upheld, workspace paused (logged); Hamza told", r.status === 200 && rows(OrganizerWorkspace, (w) => same(w._id, WS))[0].status === "suspended" && audits("dispute.decided").some((a) => a.meta.outcome === "upheld" && a.meta.paused) && rows(Notification, (n) => same(n.recipient, S2) && /upheld/.test(n.title || "")).length === 1, r.text.slice(0, 160));
  r = await call("POST", `/api/organizer/admin/disputes/${DS}/decide`, { tok: T.admin, body: { outcome: "rejected", note: "changed my mind" } });
  check("decided once only: 409", r.status === 409, r.status);
  const caps = await paidSvc.capsFor(WS3);
  fake.seed(coll(EventDispute), [{ _id: oid(), registrationId: oid(), eventId: past[0], workspaceId: WS3, userId: S3, reason: "wrong_charge", status: "upheld", createdAt: new Date() }]);
  const caps2 = await paidSvc.capsFor(WS3);
  check("an upheld dispute counts against the organizer: the cap comes back", caps.capped === false && caps2.capped === true && caps2.upheldDisputes === 1, JSON.stringify(caps2));
  process.env.FLAG_EVENT_PAID_V1 = `ids:${OWNER},${OWNER2},${OWNER3},${STUDENT}`;
  r = await call("POST", `/api/events/registrations/${R2._id}/dispute`, { tok: T.s2, body: { reason: "other", details: "something else went wrong" } });
  check("a student without the flag: 404", r.status === 404, r.status);
  process.env.FLAG_EVENT_PAID_V1 = "on";

  console.log("── 9. no regression: an admin's paid event");
  const EA = oid();
  fake.seed(coll(Event), [{ _id: EA, title: "TDC Gala", type: "Workshops", status: "approved", isExpired: false, startAt: new Date(now + 5 * 86400e3), endAt: new Date(now + 5 * 86400e3 + 7200e3), fee: { amount: 1000, currency: "PKR" }, paymentAccounts: [ACCOUNT], capacity: 10, registeredCount: 0, source: "manual", isImported: false, createdAt: new Date(), updatedAt: new Date() }]);
  const pub = "https://res.cloudinary.com/decaxpera/image/upload/v1/receipts/r1.png";
  r = await register(T.s3, EA, "Iqra Student", { method: "easypaisa", transactionId: "GALA00001", receiptUrl: pub });
  const RA = rows(Registration, (x) => same(x.eventId, EA) && same(x.userId, S3))[0];
  check("an admin event: the public receipt link as before, no private proof needed", r.status === 201 && RA?.payment?.receiptUrl === pub && !RA.payment.receiptId, r.text.slice(0, 160));
  r = await call("GET", `/api/events/${EA}/payment-info`, { tok: T.s3 });
  check("…its payment-info: privateReceipt false", r.json.privateReceipt === false, r.text.slice(0, 120));
  r = await call("PATCH", `/api/events/registrations/${RA._id}/payment`, { tok: T.admin, body: { action: "verify" } });
  check("…a tdc admin verifies it, the ticket is issued", r.status === 200 && rows(Registration, (x) => same(x._id, RA._id))[0].payment.status === "verified" && (rows(Registration, (x) => same(x._id, RA._id))[0].tickets || []).length === 1, r.text.slice(0, 160));
  r = await call("PATCH", `/api/events/registrations/${RA._id}/payment`, { tok: T.admin, body: { action: "reject", reason: "test" } });
  check("…and can reject it (the seat goes back)", r.status === 200 && rows(Event, (e) => same(e._id, EA))[0].registeredCount === 0, r.text.slice(0, 120));
  r = await call("POST", `/api/events/registrations/${RA._id}/dispute`, { tok: T.s3, body: { reason: "wrong_charge" } });
  check("…disputes are for organizer events only: 404", r.status === 404, r.status);
  r = await call("DELETE", `/api/events/register/${EA}`, { tok: T.s3 });
  check("…and its registration can still be cancelled by the student", r.status === 200, r.status);

  finish(server);
})().catch((e) => { console.error(e); process.exit(1); });
