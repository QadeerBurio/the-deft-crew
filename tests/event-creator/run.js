// Event Creator Portal, Phase 1 (routes/organizer.routes.js, services/events/organizerPublish.js, flag eventCreatorV1)
//   0. flag off: every organizer route is 404
//   1. applications: a new Events account, an existing brand's request, documents, the admin queue (organizers.review)
//   2. drafts: private (never in the feed / detail), isolated between two organizers, free events only, own covers only
//   3. review: request changes with notes, the checklist, approve = publish (events.review)
//   4. publish: one Event (approved, manual, not imported, organizer = workspace name, ownership in ownerMeta), a retry
//      or two at once never make a second one, the same id on re-publish
//   5. registrations: the last seat goes to one student; the organizer's list has no phone, e-mail, student ID,
//      payment or ticket codes / links; stats
//   6. editing a live event: capacity can't go below booked, the live version stays during review, time / venue
//      changes notify registered students
//   7. cancel: request + confirm; status cancelled, registrations and tickets kept, each registered student notified,
//      registration closed, out of the feed
//   8. Admin Events unchanged (create, registrations), audit rows
//   node tests/event-creator/run.js [serverDir]
const h = require("../hiring-fixes/harness")(process.argv[2], { extraRoutes: [["/api/events", "./routes/event.routes"], ["/api/organizer", "./routes/organizer.routes"]] });
const { check, oid, user, token, fake, call, start, finish, reqS } = h;

const { Event, Registration } = reqS("./models/Event");
const coll = (M) => M.collection.collectionName;
const rows = (M, f = () => true) => (fake.STORE.get(coll(M)) || []).filter(f);
const User = reqS("./models/User");
const University = reqS("./models/University");
const OrganizerWorkspace = reqS("./models/OrganizerWorkspace");
const OrganizerMembership = reqS("./models/OrganizerMembership");
const EventDraft = reqS("./models/EventDraft");
const OrganizerAuditLog = reqS("./models/OrganizerAuditLog");
const Notification = reqS("./models/Notification");
const cover = reqS("./services/events/organizerCover");
const publisher = reqS("./services/events/organizerPublish");
const same = (a, b) => String(a) === String(b);

const ADMIN = oid(), BRAND = oid(), STUDENT = oid(), S2 = oid(), S3 = oid(), MEMBER = oid();
fake.seed(coll(User), [
  user(ADMIN, "admin", "Ayesha Admin"),
  user(BRAND, "brand", "Bilal Brand"),
  user(STUDENT, "student", "Sara Student"),
  user(S2, "student", "Hamza Student"),
  user(S3, "student", "Iqra Student"),
  user(MEMBER, "admin", "Mo Member", { adminAccess: { level: "member", permissions: ["events.manage"], status: "active" } }),
]);
const UNI = oid();
fake.seed(coll(University), [{ _id: UNI, name: "Institute of Business Administration", shortName: "IBA", city: "Karachi", status: "approved", officialDomains: ["iba.edu.pk"], createdAt: new Date(), updatedAt: new Date() }]);
const T = { admin: token(ADMIN, "admin"), brand: token(BRAND, "brand"), student: token(STUDENT, "student"), s2: token(S2, "student"), s3: token(S3, "student"), member: token(MEMBER, "admin") };

// multipart with a file and text fields
function multipart(url, tok, { filename, type, content, fields = {} }) {
  const b = "----tdcboundary" + Math.random().toString(16).slice(2);
  const parts = Object.entries(fields).map(([k, v]) => Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${type}\r\n\r\n`), Buffer.from(content), Buffer.from(`\r\n--${b}--\r\n`));
  return call("POST", url, { tok, raw: Buffer.concat(parts), headers: { "content-type": `multipart/form-data; boundary=${b}` } });
}
const OrganizerVerificationDocument = reqS("./models/OrganizerVerificationDocument");
const PDF = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(40, 32)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 1)]);
const day = 24 * 3600e3;
const future = (d, h = 18) => new Date(Math.floor(Date.now() / day) * day + d * day + (h - 5) * 3600e3).toISOString();
const CHECKLIST = { noAlcoholSheeshaGambling: true, noHateOrAdult: true, venueAndDateAccurate: true, noExternalPayment: true };
const eventOf = (draftId) => rows(Event, (e) => e.ownerMeta && same(e.ownerMeta.draftId, draftId));

(async () => {
  const server = start();
  const W = (wid, rest = "") => `/api/organizer/workspaces/${wid}${rest}`;

  console.log("── 0. flag off: nothing exists");
  let r = await call("GET", "/api/organizer/meta");
  check("GET /meta: 404", r.status === 404, r.status);
  r = await call("POST", "/api/organizer/apply", { body: { email: "x@y.pk" } });
  check("POST /apply: 404", r.status === 404, r.status);
  r = await call("GET", "/api/organizer/me", { tok: T.brand });
  check("GET /me (a brand): 404", r.status === 404, r.status);
  r = await call("GET", "/api/organizer/admin/applications", { tok: T.admin });
  check("the admin queue: 404", r.status === 404, r.status);

  process.env.FLAG_EVENT_CREATOR_V1 = "on";
  process.env.RATE_LIMIT_ORGANIZER_APPLY_MAX = "50"; // the suite applies more than 5 times a minute
  console.log("── 1. applications");
  r = await call("GET", "/api/organizer/meta");
  check("GET /meta: categories (no ticket-tier ones), question types, content rules, checklist", r.status === 200 && r.json.categories.length >= 2 && !r.json.categories.some((c) => c.name === "Concerts") && r.json.contentRules.length >= 4 && r.json.checklist.length === 4 && !r.json.questionTypes.includes("phone"), r.text.slice(0, 160));
  const apply = { organizationName: "IBA Debating Society", type: "university_society", universityId: String(UNI), email: "Debate@Example.com", phone: "03001112222", city: "Karachi", password: "Secret1x", verificationMethod: "university_email", universityEmail: "president@iba.edu.pk" };
  r = await call("POST", "/api/organizer/apply", { body: { ...apply, universityId: "" } });
  check("a society without a university: 400 on universityId", r.status === 400 && r.json?.field === "universityId", r.text.slice(0, 120));
  r = await call("POST", "/api/organizer/apply", { body: { ...apply, password: "weak" } });
  check("a weak password: 400", r.status === 400 && r.json?.field === "password", r.status);
  r = await call("POST", "/api/organizer/apply", { body: apply });
  check("a new Events account: 201, pending, waits for review", r.status === 201 && r.json?.workspace?.status === "pending" && r.json?.next === "wait_for_review", r.text.slice(0, 160));
  const WA = r.json?.workspace?.id;
  const orgUser = rows(User, (u) => u.email === "debate@example.com")[0];
  check("…one organizer account (e-mail lower-cased, password hashed)", !!orgUser && orgUser.role === "organizer" && /^\$2[ab]\$/.test(orgUser.password));
  check("…the university e-mail's domain matches the directory (a hint for the reviewer)", rows(OrganizerWorkspace, (w) => same(w._id, WA))[0]?.verification?.domainMatches === true);
  check("…one owner membership", rows(OrganizerMembership, (m) => same(m.workspaceId, WA) && same(m.userId, orgUser?._id) && m.role === "owner").length === 1);
  r = await call("POST", "/api/organizer/apply", { body: apply });
  check("the same e-mail again: 409 (one account, one e-mail)", r.status === 409 && r.json?.code === "EMAIL_IN_USE", r.status);
  r = await call("POST", "/api/organizer/apply", { body: { ...apply, email: "bilalbrand@test.local" } });
  check("a brand's e-mail: 409, log in and request access instead", r.status === 409 && /request Events access/.test(r.json?.message || ""), r.status);
  const TA = token(orgUser._id, "organizer");

  r = await call("GET", "/api/organizer/me", { tok: TA });
  check("GET /me: the pending workspace", r.status === 200 && r.json.memberships.length === 1 && r.json.memberships[0].workspace.status === "pending", r.text.slice(0, 160));
  r = await call("GET", W(WA, "/dashboard"), { tok: TA });
  check("a pending workspace's portal: 404 until approved", r.status === 404, r.status);
  r = await call("GET", "/api/organizer/me", { tok: T.student });
  check("a student: 404", r.status === 404, r.status);
  r = await call("GET", "/api/organizer/me");
  check("a guest: 404", r.status === 404, r.status);

  const req = { organizationName: "Bilal Brand Events", type: "company", phone: "03001234567", city: "Lahore", verificationMethod: "document" };
  r = await call("POST", "/api/organizer/request-access", { body: req, tok: T.brand });
  check("an existing brand requests Events access: 201, upload a document next", r.status === 201 && r.json?.next === "upload_document", r.text.slice(0, 160));
  const WB = r.json?.workspace?.id;
  r = await call("POST", "/api/organizer/request-access", { body: req, tok: T.brand });
  check("…again while it's pending: 409", r.status === 409 && r.json?.code === "APPLICATION_PENDING", r.status);
  check("…still one account for the brand (no new user)", rows(User, (u) => u.email === "bilalbrand@test.local").length === 1);
  r = await multipart(`/api/organizer/applications/${WB}/documents`, T.brand, { filename: "letter.pdf", type: "application/pdf", content: Buffer.from("not really a pdf, just text"), fields: { kind: "company_letter" } });
  check("a renamed text file: 400", r.status === 400 && r.json?.code === "INVALID_FILE_TYPE", r.status);
  r = await multipart(`/api/organizer/applications/${WB}/documents`, TA, { filename: "letter.pdf", type: "application/pdf", content: PDF, fields: { kind: "company_letter" } });
  check("another organizer uploading to it: 404", r.status === 404, r.status);
  r = await multipart(`/api/organizer/applications/${WB}/documents`, T.brand, { filename: "letter.pdf", type: "application/pdf", content: PDF, fields: { kind: "company_letter" } });
  check("the brand's letter (PDF): 201", r.status === 201 && r.json?.document?.mimeType === "application/pdf", r.text.slice(0, 120));
  const DOC = r.json?.document?.id;
  check("…private: no URL anywhere in the reply (the bytes stay in the database, never on a file host)", !/https?:|cloudinary|url/i.test(JSON.stringify(r.json)), r.text.slice(0, 160));
  const stored = rows(OrganizerVerificationDocument, (d) => same(d._id, DOC))[0] || {};
  const pendingTtl = new Date(stored.deleteAfter || 0).getTime() - Date.now();
  check("…stored server-side with no link; undecided: deleted 180 days after upload if never decided (owner, 10 Dec)", !!stored.data && !Object.keys(stored).some((k) => /url|public/i.test(k)) && stored.decidedAt == null && pendingTtl > 179.9 * day && pendingTtl <= 180 * day, String(pendingTtl / day));
  check("…the bytes are never selected by default", OrganizerVerificationDocument.schema.path("data").options.select === false);
  check("…a TTL index on deleteAfter (deleted when the date passes)", OrganizerVerificationDocument.schema.indexes().some(([k, o]) => JSON.stringify(k) === JSON.stringify({ deleteAfter: 1 }) && o.expireAfterSeconds === 0));

  r = await call("GET", "/api/organizer/admin/applications", { tok: T.student });
  check("the application queue, a student: 403", r.status === 403, r.status);
  process.env.FLAG_ADMIN_RBAC_ENFORCE = "on";
  r = await call("GET", "/api/organizer/admin/applications", { tok: T.member });
  check("…an admin member without organizers.review (enforced): 403", r.status === 403 && r.json?.code === "ADMIN_PERMISSION_REQUIRED", r.status);
  delete process.env.FLAG_ADMIN_RBAC_ENFORCE;
  r = await call("GET", "/api/organizer/admin/applications", { tok: T.admin });
  const items = r.json?.items || [];
  check("…an admin: both pending applications, with the verification and documents", r.status === 200 && items.length === 2 && items.find((x) => x.id === WB)?.documents?.length === 1 && items.find((x) => x.id === WA)?.verification?.domainMatches === true, r.text.slice(0, 200));
  r = await call("GET", `/api/organizer/admin/applications/${WB}/documents/${DOC}`, { tok: T.admin });
  check("…the admin opens the document (the bytes, no-store)", r.status === 200 && r.text.startsWith("%PDF-") && /no-store/.test(r.headers["cache-control"] || ""), r.status);
  r = await call("GET", `/api/organizer/admin/applications/${WB}/documents/${DOC}`);
  check("…without a sign-in: refused (401/404), no bytes", [401, 404].includes(r.status) && !r.text.startsWith("%PDF-"), r.status);
  r = await call("GET", `/api/organizer/admin/applications/${WB}/documents/${DOC}`, { tok: T.brand });
  check("…its own uploader (not an admin): no bytes", r.status >= 400 && !r.text.startsWith("%PDF-"), r.status);
  r = await call("GET", `/api/organizer/admin/applications/${WA}/documents/${DOC}`, { tok: T.admin });
  check("…a document under another application's id: 404", r.status === 404, r.status);
  r = await call("POST", `/api/organizer/admin/applications/${WA}/decide`, { tok: T.admin, body: { action: "reject" } });
  check("reject without a reason: 400", r.status === 400, r.status);
  r = await call("POST", `/api/organizer/admin/applications/${WA}/decide`, { tok: T.admin, body: { action: "approve" } });
  check("approve the society: active", r.status === 200 && r.json?.workspace?.status === "active", r.text.slice(0, 120));
  r = await call("POST", `/api/organizer/admin/applications/${WB}/decide`, { tok: T.admin, body: { action: "approve" } });
  check("approve the brand's workspace: active", r.status === 200 && r.json?.workspace?.status === "active", r.status);
  const ttl = new Date(rows(OrganizerVerificationDocument, (d) => same(d._id, DOC))[0]?.deleteAfter || 0).getTime() - Date.now();
  check("…its documents are deleted 90 days after the decision", ttl > 89.9 * day && ttl <= 90 * day, String(ttl / day));
  // documents from before the 180-day rule: dated once at start (models/OrganizerVerificationDocument.js backfillRetention)
  {
    const old = new Date(Date.now() - 200 * day), recent = new Date(Date.now() - 10 * day), decided = new Date(Date.now() + 30 * day);
    const ids = { old: oid(), recent: oid(), decided: oid() };
    fake.seed(OrganizerVerificationDocument.collection.collectionName, [
      { _id: ids.old, userId: oid(), workspaceId: oid(), kind: "other", mimeType: "application/pdf", size: 1, data: Buffer.from("x"), deleteAfter: null, createdAt: old },
      { _id: ids.recent, userId: oid(), workspaceId: oid(), kind: "other", mimeType: "application/pdf", size: 1, data: Buffer.from("x"), deleteAfter: null, createdAt: recent },
      { _id: ids.decided, userId: oid(), workspaceId: oid(), kind: "other", mimeType: "application/pdf", size: 1, data: Buffer.from("x"), deleteAfter: decided, createdAt: old },
    ]);
    const r1 = await OrganizerVerificationDocument.backfillRetention();
    const doc = (id) => rows(OrganizerVerificationDocument, (d) => same(d._id, id))[0] || {};
    check("backfill: an undecided document 200 days old gets upload + 180 days (already past: the TTL sweep removes it)", new Date(doc(ids.old).deleteAfter) < new Date() && Math.abs(new Date(doc(ids.old).deleteAfter) - (old.getTime() + 180 * day)) < 1000, String(doc(ids.old).deleteAfter));
    check("…a 10-day-old undecided one: 170 days left", Math.abs(new Date(doc(ids.recent).deleteAfter) - (recent.getTime() + 180 * day)) < 1000 && doc(ids.recent).decidedAt == null);
    check("…a decided one keeps its date and is marked decided (decision = date - 90 days)", same(new Date(doc(ids.decided).deleteAfter).getTime(), decided.getTime()) && Math.abs(new Date(doc(ids.decided).decidedAt) - (decided.getTime() - 90 * day)) < 1000);
    const r2 = await OrganizerVerificationDocument.backfillRetention();
    check("…running it again changes nothing", r1.dated === 2 && r2.dated === 0 && r2.decided === 0, JSON.stringify([r1, r2]));
  }
  r = await call("POST", `/api/organizer/admin/applications/${WB}/decide`, { tok: T.admin, body: { action: "approve" } });
  check("approve it twice: 409 (already active)", r.status === 409, r.status);
  r = await call("GET", "/api/organizer/me", { tok: T.brand });
  check("the brand now has an active Events workspace (the portal shows the switcher)", r.status === 200 && r.json.memberships[0]?.workspace?.status === "active", r.text.slice(0, 100));

  console.log("── 2. drafts: private, isolated, free only");
  const goodContent = {
    category: "Workshops", title: "Intro to Public Speaking", description: "A two-hour workshop on speaking with confidence, for every student.",
    venue: "IBA Main Campus, Aman Tower", city: "Karachi", startAt: future(10), endAt: future(10, 20), registrationCloses: future(9),
    capacity: 1, details: { level: "Beginner", durationHours: 2 },
    questions: [{ key: "why", label: "Why do you want to join?", type: "textarea", required: false }],
  };
  r = await call("POST", W(WA, "/events"), { tok: TA, body: { ...goodContent, fee: { amount: 500 } } });
  check("a paid event: 400 (free events only)", r.status === 400 && /free/i.test(r.json?.message || ""), r.text.slice(0, 120));
  r = await call("POST", W(WA, "/events"), { tok: TA, body: { ...goodContent, image: "https://example.com/cover.jpg" } });
  check("a cover from elsewhere: 400", r.status === 400 && /cover/i.test(r.json?.message || ""), r.status);
  r = await call("POST", W(WA, "/events"), { tok: TA, body: { ...goodContent, questions: [{ key: "mobile", label: "Phone", type: "phone" }] } });
  check("a phone question: 400 (tdc has the contact details, organizers never see them)", r.status === 400, r.status);
  r = await call("POST", W(WA, "/events"), { tok: TA, body: goodContent });
  check("a new draft: 201, status draft", r.status === 201 && r.json?.draft?.status === "draft", r.text.slice(0, 160));
  const D1 = r.json?.draft?.id;
  r = await call("POST", W(WB, "/events"), { tok: T.brand, body: { title: "Bilal's Private Draft Party", category: "General" } });
  const DB = r.json?.draft?.id;
  check("the brand's own draft: 201", r.status === 201, r.status);

  for (const [what, method, url] of [["list A's events", "GET", W(WA, "/events")], ["read A's draft", "GET", W(WB, `/events/${D1}`)], ["read it under A's id", "GET", W(WA, `/events/${D1}`)], ["edit it", "PUT", W(WB, `/events/${D1}`)], ["submit it", "POST", W(WB, `/events/${D1}/submit`)], ["see its registrations", "GET", W(WB, `/events/${D1}/registrations`)], ["see its stats", "GET", W(WB, `/events/${D1}/stats`)], ["cancel it", "POST", W(WB, `/events/${D1}/cancel-request`)]]) {
    r = await call(method, url, { tok: T.brand, body: method === "GET" ? undefined : { title: "hijack", reason: "hijack it" } });
    check(`isolation: the other organizer can't ${what} (404)`, r.status === 404, `${r.status} ${r.text.slice(0, 80)}`);
  }
  check("…A's draft is untouched", rows(EventDraft, (d) => same(d._id, D1))[0]?.content?.title === goodContent.title);
  r = await call("GET", W(WA, `/events/${D1}`), { tok: T.student });
  check("a student calling a workspace route: 404", r.status === 404, r.status);
  r = await call("GET", W(WA, `/events/${D1}`));
  check("a guest: 404", r.status === 404, r.status);
  for (const [who, tok] of [["a guest", null], ["a student", T.student]]) {
    r = await call("GET", "/api/events/feed?limit=100", { tok });
    check(`drafts never in the feed (${who})`, r.status === 200 && !/Intro to Public Speaking|Private Draft Party/.test(r.text), r.status);
    r = await call("GET", `/api/events/search?q=Public`, { tok });
    check(`…nor in search (${who})`, !/Intro to Public Speaking/.test(r.text), r.status);
    r = await call("GET", `/api/events/${D1}`, { tok });
    check(`…and a draft id is no event (${who}: 404)`, r.status === 404, r.status);
  }
  check("no Event exists for an unpublished draft", rows(Event).every((e) => !e.ownerMeta));

  // the cover: the server checks the bytes and uploads into the workspace's own folder
  cover.upload = async (buf, wid) => ({ url: `https://res.cloudinary.com/decaxpera/image/upload/v1/TDC_EventCovers/ws_${wid}/cover123.png`, publicId: "x" });
  r = await multipart(W(WA, "/uploads/cover"), TA, { filename: "cover.png", type: "image/png", content: Buffer.from("plain text, not an image") });
  check("a cover that isn't an image: 400", r.status === 400, r.status);
  r = await multipart(W(WA, "/uploads/cover"), TA, { filename: "cover.png", type: "image/png", content: PNG });
  check("a PNG cover: 201, in the workspace's folder", r.status === 201 && r.json?.url?.includes(`/TDC_EventCovers/ws_${WA}/`), r.text.slice(0, 120));
  const COVER = r.json?.url;
  r = await call("PUT", W(WB, `/events/${DB}`), { tok: T.brand, body: { image: COVER } });
  check("another workspace using that cover: 400", r.status === 400, r.status);
  r = await call("PUT", W(WA, `/events/${D1}`), { tok: TA, body: { image: COVER, description: "" } });
  check("save: the cover set, version 2", r.status === 200 && r.json?.draft?.version === 2 && r.json?.draft?.content?.image === COVER, r.text.slice(0, 120));

  console.log("── 3. review");
  r = await call("POST", W(WA, `/events/${D1}/submit`), { tok: TA });
  check("submit an incomplete draft: 400 with what's missing", r.status === 400 && /description/i.test(r.json?.message || ""), r.text.slice(0, 120));
  r = await call("PUT", W(WA, `/events/${D1}`), { tok: TA, body: { description: goodContent.description + " Call 0300 1234567 to pay." } });
  r = await call("POST", W(WA, `/events/${D1}/submit`), { tok: TA });
  check("a phone number in the text: 400", r.status === 400 && /phone/i.test(r.json?.message || ""), r.json?.message);
  r = await call("PUT", W(WA, `/events/${D1}`), { tok: TA, body: { description: goodContent.description } });
  r = await call("POST", W(WA, `/events/${D1}/submit`), { tok: TA });
  check("submit: in review", r.status === 200 && r.json?.draft?.status === "submitted", r.text.slice(0, 160));
  r = await call("PUT", W(WA, `/events/${D1}`), { tok: TA, body: { title: "Changed while in review" } });
  check("editing while in review: 409", r.status === 409, r.status);
  r = await call("GET", "/api/organizer/admin/reviews", { tok: T.admin });
  check("the review queue lists it with the checklist", r.status === 200 && r.json.items.some((x) => x.id === D1 && x.checklist.length === 4 && x.workspace?.name === "IBA Debating Society"), r.text.slice(0, 160));
  r = await call("GET", "/api/organizer/admin/reviews", { tok: TA });
  check("an organizer calling the review queue: 403", r.status === 403, r.status);
  r = await call("POST", `/api/organizer/admin/reviews/${D1}/decide`, { tok: T.admin, body: { action: "request_changes" } });
  check("request changes without notes: 400", r.status === 400, r.status);
  r = await call("POST", `/api/organizer/admin/reviews/${D1}/decide`, { tok: T.admin, body: { action: "request_changes", notes: "Please add the room number to the venue." } });
  check("request changes: status changes_requested", r.status === 200 && r.json?.draft?.status === "changes_requested", r.status);
  r = await call("GET", W(WA, `/events/${D1}`), { tok: TA });
  check("the organizer's inbox shows the reviewer's notes", r.json?.draft?.reviewerNotes === "Please add the room number to the venue.", r.json?.draft?.reviewerNotes);
  await call("PUT", W(WA, `/events/${D1}`), { tok: TA, body: { venue: "IBA Main Campus, Aman Tower, Room 3" } });
  r = await call("POST", W(WA, `/events/${D1}/submit`), { tok: TA });
  check("resubmitted", r.json?.draft?.status === "submitted", r.status);
  r = await call("POST", `/api/organizer/admin/reviews/${D1}/decide`, { tok: T.admin, body: { action: "approve", checklist: { ...CHECKLIST, noExternalPayment: false } } });
  check("approve with the checklist incomplete: 400", r.status === 400 && r.json?.code === "CHECKLIST", r.status);

  console.log("── 4. publish");
  r = await call("POST", `/api/organizer/admin/reviews/${D1}/decide`, { tok: T.admin, body: { action: "approve", checklist: CHECKLIST, notes: "Looks good" } });
  check("approve: published", r.status === 200 && !!r.json?.eventId && r.json?.draft?.status === "approved", r.text.slice(0, 200));
  const EV1 = r.json?.eventId;
  let evs = eventOf(D1);
  const e1 = evs[0] || {};
  check("one Event: approved, source manual, not imported, organizer = the workspace name", evs.length === 1 && e1.status === "approved" && e1.source === "manual" && e1.isImported === false && e1.organizer === "IBA Debating Society", JSON.stringify({ n: evs.length, s: e1.status, o: e1.organizer }));
  check("…ownership in ownerMeta, never creator (no edits through the admin event routes)", !e1.creator && same(e1.ownerMeta?.workspaceId, WA) && same(e1.ownerMeta?.draftId, D1));
  // fix/university-match-contact: tdc's base questions without e-mail / WhatsApp (the account's are used, shared only
  // when the student ticks "share my contact details")
  const formKeys = (e1.registrationForm || []).map((f) => f.key);
  check("…free, with tdc's base questions (no e-mail / WhatsApp) + the organizer's question", (e1.fee?.amount || 0) === 0 && (e1.ticketTiers || []).length === 0 && formKeys.includes("why") && formKeys.includes("studentName") && formKeys.includes("university") && !formKeys.includes("whatsapp") && !formKeys.includes("email"), formKeys.join(","));
  check("…the date shown in Asia/Karachi time", /6:00 pm/i.test(e1.date || ""), e1.date);
  r = await call("POST", `/api/organizer/admin/reviews/${D1}/decide`, { tok: T.admin, body: { action: "approve", checklist: CHECKLIST } });
  check("approve again (a retry): the same event, nothing new", r.status === 200 && r.json?.alreadyPublished === true && r.json?.eventId === EV1 && eventOf(D1).length === 1, r.text.slice(0, 160));
  await Promise.all([publisher.publish(D1, ADMIN), publisher.publish(D1, ADMIN), publisher.publish(D1, ADMIN)]);
  check("three publishes at once: still one Event, the same id", eventOf(D1).length === 1 && same(eventOf(D1)[0]._id, EV1));
  // a publish that stopped after reserving the id (the Event never written): the retry writes that same id
  const ghostDraft = rows(EventDraft, (d) => same(d._id, D1))[0];
  const D2 = oid(); const RESERVED = oid();
  fake.seed(coll(EventDraft), [{ ...JSON.parse(JSON.stringify({ content: ghostDraft.content })), _id: D2, workspaceId: ghostDraft.workspaceId, createdBy: ghostDraft.createdBy, status: "submitted", version: 1, publishedEventId: RESERVED, revisions: [], cancel: { status: "none" }, createdAt: new Date(), updatedAt: new Date() }]);
  rows(EventDraft, (d) => same(d._id, D2))[0].content = ghostDraft.content;
  await publisher.publish(D2, ADMIN);
  check("a retry after a half-finished publish: the reserved id is used, one Event", eventOf(D2).length === 1 && same(eventOf(D2)[0]._id, RESERVED));
  r = await call("GET", "/api/events/feed?limit=100");
  check("the published event is in the Events feed", r.status === 200 && r.text.includes(EV1), r.status);
  r = await call("GET", `/api/events/${EV1}`);
  check("its details: open, organizer shown, ownerMeta and viewCount never sent", r.status === 200 && r.json?.organizer === "IBA Debating Society" && !("ownerMeta" in (r.json || {})) && !("viewCount" in (r.json || {})), r.text.slice(0, 160));

  console.log("── 5. registrations");
  const regBody = (name, email, wa) => ({ eventId: EV1, formVersion: 2, studentName: name, email, whatsapp: wa, university: "IBA Karachi", studentId: "ERP-12345", answers: { why: `${name} wants to speak better` } });
  const [ra, rb] = await Promise.all([
    call("POST", "/api/events/register", { tok: T.student, body: regBody("Sara Student", "sara.private@student.pk", "03011111111") }),
    call("POST", "/api/events/register", { tok: T.s2, body: regBody("Hamza Student", "hamza.private@student.pk", "03022222222") }),
  ]);
  const wins = [ra, rb].filter((x) => x.status === 201 || x.status === 200);
  check("the last seat, two students at once: exactly one gets it", wins.length === 1 && [ra, rb].some((x) => x.status === 409 && /full/i.test(x.json?.error || x.json?.message || "")), `${ra.status} ${ra.text.slice(0, 80)} | ${rb.status} ${rb.text.slice(0, 80)}`);
  check("…seats taken = 1 (never over capacity)", rows(Event, (e) => same(e._id, EV1))[0]?.registeredCount === 1);
  const regRow = rows(Registration, (x) => same(x.eventId, EV1))[0];
  const BOOKED_TOK = same(regRow?.userId, STUDENT) ? T.student : T.s2;
  const OTHER_TOK = BOOKED_TOK === T.student ? T.s2 : T.student;
  r = await call("GET", W(WA, `/events/${D1}/registrations`), { tok: TA });
  const it = r.json?.items?.[0] || {};
  check("the organizer's registrations: name, university, time, seats, ticket status, answers", r.status === 200 && r.json.total === 1 && it.name && it.university === "IBA Karachi" && it.registeredAt && it.seats === 1 && it.ticketStatus === "valid" && /wants to speak/.test(it.answers?.why || ""), r.text.slice(0, 240));
  const regText = r.text;
  check("…no phone, e-mail, student ID, payment or ticket codes / links", !/private@student|0301111|0302222|ERP-12345|TDC-|pageToken|payment|whatsapp|"email"|studentId/i.test(regText) && Object.keys(it).sort().join(",") === "answers,id,name,registeredAt,seats,ticketStatus,university", Object.keys(it).join(","));
  r = await call("GET", W(WA, `/events/${D1}/registrations?page=1&limit=500`), { tok: TA });
  check("…paginated (a limit is capped at 50)", r.json?.limit === 50 && r.json?.pages === 1, r.json?.limit);
  await call("GET", `/api/events/${EV1}`, { tok: T.s3 });
  r = await call("GET", W(WA, `/events/${D1}/stats`), { tok: TA });
  check("stats: views counted, registrations 1, seats left 0", r.status === 200 && r.json.views >= 2 && r.json.registrations === 1 && r.json.seatsLeft === 0 && r.json.saves === null, r.text.slice(0, 160));
  r = await call("GET", W(WA, "/dashboard"), { tok: TA });
  check("dashboard: the upcoming event, registrations, seats left, recent activity", r.status === 200 && r.json.upcoming.some((x) => x.eventId === EV1) && r.json.totals.registrations >= 1 && r.json.activity.length > 0, r.text.slice(0, 160));

  console.log("── 6. editing a live event");
  r = await call("PUT", W(WA, `/events/${D1}`), { tok: TA, body: { capacity: 0 } });
  check("capacity 0: 400", r.status === 400, r.status);
  await Event.updateOne({ _id: EV1 }, { $set: { capacity: 3 } }); // (an earlier edit raised it; set directly to test "lower than booked")
  await Event.updateOne({ _id: EV1 }, { $set: { registeredCount: 2 } });
  r = await call("PUT", W(WA, `/events/${D1}`), { tok: TA, body: { capacity: 1 } });
  check("capacity lower than the seats booked: 400", r.status === 400 && /booked/.test(r.json?.message || ""), r.json?.message);
  await Event.updateOne({ _id: EV1 }, { $set: { registeredCount: 1, capacity: 1 } });
  r = await call("PUT", W(WA, `/events/${D1}`), { tok: TA, body: { startAt: future(12), endAt: future(12, 20), venue: "IBA City Campus, Hall 2", capacity: 5 } });
  check("move the time and venue (and add seats): saved as a new draft version", r.status === 200 && r.json?.draft?.status === "draft" && r.json?.draft?.hasUnpublishedChanges === true, r.text.slice(0, 160));
  r = await call("GET", `/api/events/${EV1}`);
  check("…students still see the live version", r.json?.location === "IBA Main Campus, Aman Tower, Room 3" && r.json?.capacity === 1, r.json?.location);
  r = await call("POST", W(WA, `/events/${D1}/submit`), { tok: TA });
  check("submit: the reviewer sees time, venue and capacity changes (students registered)", r.status === 200 && ["time", "venue", "capacity"].every((k) => r.json?.draft?.sensitiveChanges?.includes(k)) && r.json?.draft?.editUnderReview === true, r.text.slice(0, 200));
  r = await call("GET", `/api/events/${EV1}`);
  check("…the live version stays visible while the edit is in review", r.status === 200 && r.json?.location === "IBA Main Campus, Aman Tower, Room 3", r.json?.location);
  const notesBefore = rows(Notification).length;
  r = await call("POST", `/api/organizer/admin/reviews/${D1}/decide`, { tok: T.admin, body: { action: "approve", checklist: CHECKLIST } });
  check("approve the edit: re-published, the same event id", r.status === 200 && r.json?.eventId === EV1 && r.json?.republished === true && eventOf(D1).length === 1, r.text.slice(0, 160));
  r = await call("GET", `/api/events/${EV1}`);
  check("…students now see the new venue and capacity", r.json?.location === "IBA City Campus, Hall 2" && r.json?.capacity === 5 && r.json?.registeredCount === 1, r.text.slice(0, 120));
  const changed = rows(Notification).slice(notesBefore).filter((n) => n.metadata?.kind === "event_changed");
  check("…the registered student is told about the time and venue change (in-app notice + its push)", changed.length === 1 && same(changed[0].recipient, regRow.userId) && /time and venue/.test(changed[0].title), changed.map((n) => n.title).join(" | "));

  console.log("── 7. cancel");
  r = await call("POST", W(WA, `/events/${D1}/cancel-confirm`), { tok: TA, body: { title: goodContent.title } });
  check("confirm without a request: 409", r.status === 409, r.status);
  r = await call("POST", W(WA, `/events/${D1}/cancel-request`), { tok: TA, body: { reason: "The speaker can't come" } });
  check("request the cancellation: requested (still live)", r.status === 200 && r.json?.draft?.cancel?.status === "requested" && rows(Event, (e) => same(e._id, EV1))[0].status === "approved", r.status);
  r = await call("GET", "/api/organizer/admin/reviews?status=cancel_requested", { tok: T.admin });
  check("…the admin queue lists the cancel request", r.json?.items?.some((x) => x.id === D1), r.status);
  r = await call("POST", W(WA, `/events/${D1}/cancel-confirm`), { tok: TA, body: { title: "wrong title" } });
  check("confirm with the wrong title: 400", r.status === 400, r.status);
  const regsBefore = rows(Registration, (x) => same(x.eventId, EV1)).map((x) => JSON.stringify({ id: x._id, t: x.tickets }));
  const n0 = rows(Notification).length;
  r = await call("POST", W(WA, `/events/${D1}/cancel-confirm`), { tok: TA, body: { title: goodContent.title } });
  check("confirm: cancelled", r.status === 200 && r.json?.draft?.cancel?.status === "cancelled" && rows(Event, (e) => same(e._id, EV1))[0].status === "cancelled", r.text.slice(0, 160));
  check("…registrations and tickets kept as they were", JSON.stringify(rows(Registration, (x) => same(x.eventId, EV1)).map((x) => JSON.stringify({ id: x._id, t: x.tickets }))) === JSON.stringify(regsBefore) && regsBefore.length === 1);
  const cancelled = rows(Notification).slice(n0).filter((n) => n.metadata?.kind === "event_cancelled");
  check("…each registered student gets the cancelled notice (in-app + its push)", cancelled.length === 1 && same(cancelled[0].recipient, regRow.userId) && /cancelled/.test(cancelled[0].title), cancelled.length);
  r = await call("GET", "/api/events/feed?limit=100");
  check("…out of the feed", !r.text.includes(EV1), r.status);
  r = await call("GET", `/api/events/${EV1}`, { tok: BOOKED_TOK });
  check("…the registered student still opens it (status cancelled, for the label)", r.status === 200 && r.json?.status === "cancelled", r.status);
  r = await call("GET", `/api/events/registrations/${regRow._id}/ticket`, { tok: BOOKED_TOK });
  check("…the student's ticket says the event is cancelled (the app's label), the ticket itself kept", r.status === 200 && r.json?.ticket?.event?.cancelled === true && r.json?.ticket?.tickets?.length === 1, r.text.slice(0, 300));
  r = await call("GET", `/api/events/${EV1}`);
  check("…a guest: 404", r.status === 404, r.status);
  r = await call("POST", "/api/events/register", { tok: T.s3, body: { ...regBody("Iqra Student", "iqra@student.pk", "03033333333") } });
  check("…registration is closed", r.status === 400 && /closed/i.test(r.json?.error || r.json?.message || ""), r.text.slice(0, 120));
  r = await call("POST", W(WA, `/events/${D1}/cancel-confirm`), { tok: TA, body: { title: goodContent.title } });
  const n1 = rows(Notification).length;
  await publisher.cancel(D1, { id: ADMIN, kind: "admin" }, "again");
  check("cancelling twice: no second notice", rows(Notification).length === n1 && r.status === 200);
  r = await call("POST", `/api/organizer/admin/reviews/${D1}/decide`, { tok: T.admin, body: { action: "approve", checklist: CHECKLIST } });
  check("a cancelled event can't be published again", r.status === 409 || r.json?.alreadyPublished === true, r.status);
  check("…and stays cancelled", rows(Event, (e) => same(e._id, EV1))[0].status === "cancelled");

  r = await call("POST", W(WA, `/events/${D1}/duplicate`), { tok: TA });
  check("duplicate: a new private draft (not published)", r.status === 201 && r.json?.draft?.status === "draft" && !r.json?.draft?.published, r.status);
  r = await call("POST", W(WA, `/push`), { tok: TA, body: { title: "hi" } });
  check("organizers have no push route (404)", r.status === 404, r.status);

  console.log("── 8. Admin Events unchanged, audit");
  r = await call("POST", "/api/events/create", { tok: T.admin, body: { title: "Admin Made Event", organizer: "tdc", city: "Karachi", type: "Workshops" } });
  check("Admin Events create: 201, published as before", r.status === 201 && r.json?.status === "approved", r.status);
  r = await call("GET", "/api/events/admin/registrations", { tok: T.admin });
  check("Admin Events registrations: 200 (full details for admins, as before)", r.status === 200, r.status);
  r = await call("GET", "/api/events/admin/registrations", { tok: TA });
  check("…an organizer: 403", r.status === 403, r.status);
  const acts = new Set(rows(OrganizerAuditLog).map((a) => a.action));
  check("audit rows: application decisions, submissions, approvals, publishes, re-publishes, cancels", ["application.submitted", "application.approved", "draft.submitted", "draft.changes_requested", "draft.approved", "event.published", "event.republished", "event.students_notified", "cancel.requested", "event.cancelled"].every((a) => acts.has(a)), [...acts].join(","));
  let threw = false;
  try { await OrganizerAuditLog.updateOne({}, { $set: { note: "x" } }); } catch { threw = true; }
  check("the audit log is append-only", threw);
  r = await call("GET", W(WA, "/activity"), { tok: TA });
  check("the organizer's activity: their workspace only", r.status === 200 && r.json.items.length > 0 && r.json.items.every((a) => !a.workspaceId), r.status);

  delete process.env.RATE_LIMIT_ORGANIZER_APPLY_MAX;
  const limited = [];
  for (let i = 0; i < 7; i++) limited.push((await call("POST", "/api/organizer/apply", { body: { email: "nope" } })).status);
  check("POST /apply is rate limited (5 a minute per address)", limited.includes(429), limited.join(","));
  delete process.env.FLAG_EVENT_CREATOR_V1;
  r = await call("GET", W(WA, "/dashboard"), { tok: TA });
  check("flag off again: the portal routes are 404, the published event stays an ordinary Event", r.status === 404 && rows(Event, (e) => same(e._id, EV1)).length === 1, r.status);

  finish(server);
})().catch((e) => { console.error(e); process.exit(1); });
