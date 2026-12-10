// routes/organizer.routes.js — Event Creator Portal, Phase 1 (flag eventCreatorV1; off = every route here is 404)
// Free, public events only. One owner per workspace. Organizers never send pushes and never see students' contact
// details. Every workspace route checks an active membership AND that the workspace owns the draft (else 404).
//
// PUBLIC (rate limited)
//   GET  /meta                                   categories, question types, content rules, review checklist
//   POST /apply                                  a new Events account + its workspace (pending). Then the portal logs
//                                                in (POST /api/auth/login) and may upload a document.
// SIGNED IN (brand, employer or organizer account)
//   GET  /me                                     { memberships: [{ role, workspace }], canApply }
//   POST /request-access                         an existing brand / employer applies (same fields, no password)
//   POST /applications/:wid/documents            the letter / ID card (multipart: file, kind), while pending
// WORKSPACE (active membership; :wid is the workspace)
//   GET  /workspaces/:wid                        the workspace (settings)
//   PUT  /workspaces/:wid                        profile, public contact, notification preferences
//   GET  /workspaces/:wid/dashboard              upcoming events, drafts in review, registrations, seats left, activity
//   GET  /workspaces/:wid/activity               the workspace's audit rows
//   POST /workspaces/:wid/uploads/cover          cover image (multipart: file) → { url }
//   GET  /workspaces/:wid/events                 ?status&category&from&to
//   POST /workspaces/:wid/events                 a new draft
//   GET  /workspaces/:wid/events/:id             the draft, the live version and reviewer notes
//   PUT  /workspaces/:wid/events/:id             save (not while in review or cancelled)
//   POST /workspaces/:wid/events/:id/submit      to review
//   POST /workspaces/:wid/events/:id/duplicate   a new draft with the same content
//   POST /workspaces/:wid/events/:id/cancel-request   { reason }
//   POST /workspaces/:wid/events/:id/cancel-confirm   { title } (typed back) → cancelled
//   GET  /workspaces/:wid/events/:id/registrations    ?page&limit&university&ticketStatus — name, university, time,
//                                                     seats, ticket status, answers. No phone, e-mail, student ID,
//                                                     payment proof or ticket links.
//   GET  /workspaces/:wid/events/:id/stats       views, saves, registrations, seats left
// PHASE 3a (eventTeamV1; roles: owner, manager, check-in staff; services/events/organizerTeam.js ABILITIES)
//   GET    /workspaces/:wid/team                       members and pending invitations (owner)
//   POST   /workspaces/:wid/team/invites               { email, role: manager | checkin, draftIds } → a 7-day, single-use link
//   DELETE /workspaces/:wid/team/invites/:inviteId     revoke
//   PATCH  /workspaces/:wid/team/members/:memberId     { role, draftIds }
//   DELETE /workspaces/:wid/team/members/:memberId     removed: the next call fails
//   GET    /invites/:token                             (public) the workspace, role and invited e-mail
//   POST   /invites/:token/accept                      signed in with the invited e-mail
//   POST   /invites/:token/signup                      { name, password }: a new organizer account for the invited e-mail
//   GET    /workspaces/:wid/checkin/events             events this person may check in, with the counter
//   GET    /workspaces/:wid/checkin/events/:id         one event: window, counter
//   POST   /workspaces/:wid/checkin/events/:id/scan    { code, override } → valid | already | wrong_event | cancelled | invalid
//   POST   /workspaces/:wid/checkin/events/:id/undo    { code } (owner, manager; logged)
//   GET    /workspaces/:wid/events/:id/registrations.csv  (owner, manager; 10 an hour; logged) phone and e-mail only
//                                                  for students who ticked "share my contact details with the organizer"
// PHASE 3b (eventPaidV1 for the workspace's owner; owner and manager, never check-in staff; services/events/organizerPaid.js)
//   GET  /workspaces/:wid/paid                         the new-organizer cap (price, seats, completed events, disputes)
//   GET  /workspaces/:wid/events/:id/payments          ?status=pending|verified|rejected|refund_pending|refunded
//   POST /workspaces/:wid/events/:id/payments/:regId/decide       { action: verify | reject, reason } (logged)
//   POST /workspaces/:wid/events/:id/payments/:regId/proof-link   → a 5-minute signed link to the proof (logged)
//   POST /workspaces/:wid/events/:id/payments/:regId/refund       { status: refunded | refund_pending, note } (logged)
//   GET  /proofs/:token                                the proof behind a signed link (no-store); nothing else opens it
// ADMIN
//   GET  /admin/refunds                          open refunds of cancelled paid events (events.review)
//   GET  /admin/disputes                         ?status=open|upheld|rejected (events.review)
//   GET  /admin/disputes/:id                     the dispute, the registration's payment and refund, the organizer
//   POST /admin/disputes/:id/proof-link          a 5-minute link to the proof (logged: the only way admins see proofs)
//   POST /admin/disputes/:id/decide              { outcome: upheld | rejected, note, pause } (pause: the workspace)
//   POST /admin/workspaces/:id/paid-cap          { lifted, reason } the new-organizer cap (organizers.review; logged)
// Organizer Agreement (config/organizerAgreement.js; eventPaidV1 for the owner):
//   GET  /workspaces/:wid/agreement               the current text and this workspace's acceptance (events.view)
//   POST /workspaces/:wid/agreement/accept        { version, accept: true } the owner only; stored with the time and
//                                                 an IP hash; a new version needs a new acceptance
//   a paid draft can't be submitted until the current version is published and accepted
//   GET /admin/applications: agreement { version, published, accepted, acceptedAt, acceptedBy } per workspace
//   GET  /admin/applications                     ?status (organizers.review)
//   GET  /admin/applications/:id/documents/:documentId   the file (organizers.review; logged)
//   POST /admin/applications/:id/decide          { action: approve | reject | suspend, reason }
//   GET  /admin/reviews                          ?status (events.review)
//   GET  /admin/reviews/:id                      the draft, the live version, changes, checklist
//   POST /admin/reviews/:id/decide               { action: approve | request_changes, notes, checklist } (approve publishes)
//   POST /admin/reviews/:id/cancel               { reason } (confirms an organizer's request, or cancels)
const express = require("express");
const multer = require("multer");
const crypto = require("crypto");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const { rateLimit } = require("express-rate-limit");
const auth = require("../middleware/auth.middleware");
const publicLimit = require("../middleware/publicLimit");
const flags = require("../config/featureFlags");
const adminAccess = require("../services/adminAccess");
const User = require("../models/User");
const University = require("../models/University");
const OrganizerWorkspace = require("../models/OrganizerWorkspace");
const OrganizerMembership = require("../models/OrganizerMembership");
const OrganizerVerificationDocument = require("../models/OrganizerVerificationDocument");
const OrganizerAuditLog = require("../models/OrganizerAuditLog");
const EventDraft = require("../models/EventDraft");
const { Event, Registration } = require("../models/Event");
const audienceSvc = require("../services/events/audience"); // Phase 2: public / university events
const content = require("../services/events/organizerContent");
const cover = require("../services/events/organizerCover");
const publisher = require("../services/events/organizerPublish");
const paidSvc = require("../services/events/organizerPaid"); // Phase 3b (eventPaidV1)
const agreementSvc = require("../services/events/organizerAgreement");
// the visitor's address: Railway's proxy adds it last in X-Forwarded-For ("trust proxy" is not set)
const clientIp = (req) => String(req.headers["x-forwarded-for"] || "").split(",").pop().trim() || req.ip || "";
const EventDispute = require("../models/EventDispute");
const PaymentProof = require("../models/PaymentProof");
const { audit, PublishError } = publisher;
// Phase 3a (eventTeamV1): team roles, check-in, export, organizer e-mails
const teamSvc = require("../services/events/organizerTeam");
const checkin = require("../services/events/checkin");
const emails = require("../services/events/organizerEmails");

const router = express.Router();
const FLAG = "eventCreatorV1";
const PARTNER_ROLES = ["brand", "employee", "organizer"];
const isId = (v) => /^[a-f0-9]{24}$/i.test(String(v || ""));
const str = (v) => (v == null ? "" : String(v)).trim();
const fail = (res, status, code, message, extra = {}) => res.status(status).json({ success: false, code, message, error: message, ...extra });
const notFound = (res) => fail(res, 404, "NOT_FOUND", "Not found");
const handle = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((err) => {
  if (err instanceof PublishError || err instanceof cover.CoverError) return fail(res, err.status, err.code, err.message);
  if (err instanceof teamSvc.TeamError) return fail(res, err.status, err.code, err.message, err.field ? { field: err.field } : {});
  if (err?.code === 11000) return fail(res, 409, "DUPLICATE", "That already exists");
  if (err?.name === "ValidationError" || err?.name === "CastError") return fail(res, 400, "INVALID", "Check the details and try again");
  console.error("[organizer]", err?.message);
  return fail(res, 500, "SERVER_ERROR", "Something went wrong. Try again.");
});
const signedIn = (req) => !req.isGuest && req.user && isId(req.userId);
const flagOn = (req) => flags.isEnabled(FLAG, signedIn(req) ? { id: String(req.userId), role: req.userRole } : null);
const TEAM_FLAG = "eventTeamV1";
const teamOn = (req) => signedIn(req) && flags.isEnabled(TEAM_FLAG, { id: String(req.userId), role: req.userRole });

// per signed-in account (or address): generous for real use, a script gets 429
const userLimit = rateLimit({
  windowMs: 60 * 1000,
  limit: () => Math.max(1, Number(process.env.RATE_LIMIT_ORGANIZER_MAX) || 120),
  standardHeaders: "draft-7",
  legacyHeaders: false,
  validate: false,
  keyGenerator: (req) => `organizer:${isId(req.userId) ? req.userId : require("../services/loginGuard").clientIp(req)}`,
  handler: (req, res) => fail(res, 429, "RATE_LIMITED", "too many requests. try again in a minute."),
});
const applyLimit = publicLimit("organizer-apply", "RATE_LIMIT_ORGANIZER_APPLY_MAX", 5);
const metaLimit = publicLimit("organizer-meta", "RATE_LIMIT_ORGANIZER_META_MAX", 60);

// ── public ──────────────────────────────────────────────────────────────────
const publicGate = (req, res, next) => (flags.isEnabled(FLAG, null) ? next() : notFound(res));
const metaView = () => ({ categories: content.templates(), questionTypes: content.QUESTION_TYPES, contentRules: content.CONTENT_RULES, checklist: content.REVIEW_CHECKLIST, workspaceTypes: OrganizerWorkspace.TYPES, documentKinds: OrganizerVerificationDocument.KINDS, timeZone: "Asia/Karachi" });
router.get("/meta", metaLimit, (req, res) => {
  // the portal asks before sign-in (public flag) and after (per account)
  const hdr = String(req.headers.authorization || "");
  if (!hdr) return flags.isEnabled(FLAG, null) ? res.json(metaView()) : notFound(res);
  auth(req, { status: () => ({ json: () => notFound(res) }) }, () => (flagOn(req) ? res.json(metaView()) : notFound(res)));
});

const validEmail = (v) => /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(v);
const validPhone = (v) => /^0\d{10}$/.test(v);
const validPassword = (v) => /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d).{6,100}$/.test(v);
// the application fields (a new account and an existing brand / employer send the same)
async function applicationFrom(body) {
  const b = body || {};
  const errors = [];
  const name = str(b.organizationName || b.name).slice(0, 120);
  if (name.length < 2) errors.push(["organizationName", "Add the organizer or organization name"]);
  const type = str(b.type);
  if (!OrganizerWorkspace.TYPES.includes(type)) errors.push(["type", "Pick university society, company or independent"]);
  let uni = null;
  if (type === "university_society") {
    if (!isId(b.universityId)) errors.push(["universityId", "Pick the society's university from the list"]);
    else {
      uni = await University.findOne({ _id: b.universityId, status: "approved" }).select("name officialDomains").lean();
      if (!uni) errors.push(["universityId", "Pick the society's university from the list"]);
    }
  }
  const phone = str(b.phone).replace(/[\s-]/g, "");
  if (!validPhone(phone)) errors.push(["phone", "Phone: 11 digits, starting with 0"]);
  const city = str(b.city).slice(0, 80);
  if (!city) errors.push(["city", "Add your city"]);
  const method = str(b.verificationMethod);
  if (!["university_email", "document"].includes(method)) errors.push(["verificationMethod", "Choose a university e-mail or a document"]);
  const uniEmail = str(b.universityEmail).toLowerCase();
  let domainMatches = false;
  if (method === "university_email") {
    if (!validEmail(uniEmail)) errors.push(["universityEmail", "Enter your official university e-mail"]);
    else {
      const domain = uniEmail.split("@")[1];
      const own = (uni?.officialDomains || []).map((d) => String(d).toLowerCase());
      domainMatches = own.some((d) => domain === d || domain.endsWith(`.${d}`));
    }
  }
  return {
    errors,
    value: {
      name, type, city,
      universityId: uni ? uni._id : null, universityName: uni ? uni.name : "",
      contact: { phone },
      verification: { method, universityEmail: method === "university_email" ? uniEmail : "", domainMatches, documentIds: [] },
    },
  };
}
const fieldErrors = (res, errors) => fail(res, 400, "INVALID", errors[0][1], { field: errors[0][0], errors: errors.map(([field, message]) => ({ field, message })) });

async function createWorkspace(userId, email, value) {
  const ws = await OrganizerWorkspace.create({ ...value, contact: { ...value.contact, email }, status: "pending", createdBy: userId });
  try {
    await OrganizerMembership.create({ userId, workspaceId: ws._id, role: "owner" });
  } catch (e) {
    await OrganizerWorkspace.deleteOne({ _id: ws._id });
    throw e;
  }
  await audit({ workspaceId: ws._id, actorId: userId, actorKind: "organizer", action: "application.submitted", meta: { type: value.type, method: value.verification.method } });
  return ws;
}

router.post("/apply", applyLimit, publicGate, handle(async (req, res) => {
  const b = req.body || {};
  const email = str(b.email).toLowerCase();
  const password = String(b.password || "");
  const errors = [];
  if (!validEmail(email)) errors.push(["email", "Enter a valid e-mail"]);
  if (!validPassword(password)) errors.push(["password", "Password: upper and lower case letters and a number (6+ characters)"]);
  const app = await applicationFrom(b);
  errors.push(...app.errors);
  if (errors.length) return fieldErrors(res, errors);
  if (await require("./safetyActions.routes").isBlocked({ email, phone: app.value.contact.phone })) return fail(res, 403, "SIGNUP_BLOCKED", "this e-mail or phone number can't be used to sign up.");
  // one account, one e-mail: an existing brand / employer applies from its own portal
  if (await User.exists({ email })) return fail(res, 409, "EMAIL_IN_USE", "This e-mail already has a tdc account. Log in, then request Events access from your portal.", { field: "email" });
  const user = await User.create({ name: app.value.name, email, password: await bcrypt.hash(password, 10), role: "organizer", phone: app.value.contact.phone, city: app.value.city, companyName: app.value.name, status: "Not Verified" });
  let ws;
  try {
    ws = await createWorkspace(user._id, email, app.value);
  } catch (e) {
    await User.deleteOne({ _id: user._id });
    throw e;
  }
  res.status(201).json({ success: true, workspace: workspaceView(ws), next: app.value.verification.method === "document" ? "upload_document" : "wait_for_review" });
}));

// ── signed in ───────────────────────────────────────────────────────────────
// a signed-in partner with the flag on; students, guests and the flag off see 404 (nothing here exists for them)
const partner = [auth, userLimit, (req, res, next) => {
  if (!signedIn(req) || !flagOn(req) || !PARTNER_ROLES.includes(req.userRole)) return notFound(res);
  next();
}];

function workspaceView(w, { owner = true } = {}) {
  if (!w) return null;
  return {
    id: String(w._id), name: w.name, type: w.type, universityId: w.universityId ? String(w.universityId) : null, universityName: w.universityName || "",
    city: w.city || "", status: w.status, reason: ["rejected", "suspended"].includes(w.status) ? w.reason || "" : "",
    publicContact: w.publicContact || "",
    ...(owner ? { contact: { email: w.contact?.email || "", phone: w.contact?.phone || "" }, notificationPrefs: { reviewEmails: w.notificationPrefs?.reviewEmails !== false, registrationDigest: w.notificationPrefs?.registrationDigest !== false, dailySummary: w.notificationPrefs?.dailySummary === true } } : {}),
    verification: { method: w.verification?.method, universityEmail: owner ? w.verification?.universityEmail || "" : undefined, documents: (w.verification?.documentIds || []).length },
    createdAt: w.createdAt, reviewedAt: w.reviewedAt || null,
  };
}

router.get("/me", ...partner, handle(async (req, res) => {
  const ms = await OrganizerMembership.find({ userId: req.userId }).lean();
  const wss = await OrganizerWorkspace.find({ _id: { $in: ms.map((m) => m.workspaceId) } }).lean();
  const byId = new Map(wss.map((w) => [String(w._id), w]));
  const memberships = ms.map((m) => ({ role: m.role, workspace: workspaceView(byId.get(String(m.workspaceId))) })).filter((m) => m.workspace);
  const canApply = !memberships.some((m) => m.workspace.status === "pending") && memberships.length < 5;
  // Phase 3a: the workspaces this account joined as a manager or check-in staff (active workspaces only, no private
  // contact details); the portal's switcher lists them after the owned ones
  if (teamOn(req)) {
    const team = await require("../models/OrganizerTeamMember").find({ userId: req.userId, status: "active" }).lean();
    const tws = await OrganizerWorkspace.find({ _id: { $in: team.map((t) => t.workspaceId) }, status: "active" }).lean();
    const tById = new Map(tws.map((w) => [String(w._id), w]));
    for (const t of team) {
      const w = tById.get(String(t.workspaceId));
      if (w) memberships.push({ role: t.role, workspace: workspaceView(w, { owner: false }), ...(t.role === "checkin" ? { draftIds: (t.draftIds || []).map(String) } : {}) });
    }
  }
  // Phase 3b: paid events follow the workspace owner's eventPaidV1 (the portal's "payments" page); check-in staff: never
  for (const m of memberships) m.paid = m.role !== "checkin" && m.workspace.status === "active" && (await paidSvc.ownerPaidOn(m.workspace.id));
  res.json({ memberships, canApply, team: teamOn(req) });
}));

router.post("/request-access", ...partner, handle(async (req, res) => {
  const ms = await OrganizerMembership.find({ userId: req.userId }).lean();
  if (ms.length >= 5) return fail(res, 409, "TOO_MANY_WORKSPACES", "You already have 5 organizer workspaces");
  if (ms.length && (await OrganizerWorkspace.exists({ _id: { $in: ms.map((m) => m.workspaceId) }, status: "pending" }))) return fail(res, 409, "APPLICATION_PENDING", "Your Events application is being reviewed");
  const app = await applicationFrom(req.body);
  if (app.errors.length) return fieldErrors(res, app.errors);
  const me = await User.findById(req.userId).select("email").lean();
  const ws = await createWorkspace(req.userId, me?.email || "", app.value);
  res.status(201).json({ success: true, workspace: workspaceView(ws), next: app.value.verification.method === "document" ? "upload_document" : "wait_for_review" });
}));

// the uploaded proof (private: stored in the database, only admins with organizers.review open it)
const uploadProof = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } }).single("file");
const receive = (up) => (req, res, next) => up(req, res, (err) => {
  if (err?.code === "LIMIT_FILE_SIZE") return fail(res, 413, "FILE_TOO_LARGE", "The file is over 5 MB", { field: "file" });
  if (err) return fail(res, 400, "UPLOAD_FAILED", "Couldn't read the file", { field: "file" });
  next();
});
const DOC_MIME = { "application/pdf": "pdf", "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
const looksLikeDoc = (buf, mime) => (mime === "application/pdf" ? Buffer.isBuffer(buf) && buf.length >= 12 && buf.slice(0, 5).toString("latin1") === "%PDF-" : cover.looksLikeImage(buf, mime));
router.post("/applications/:wid/documents", ...partner, receive(uploadProof), handle(async (req, res) => {
  if (!isId(req.params.wid)) return notFound(res);
  const m = await OrganizerMembership.findOne({ userId: req.userId, workspaceId: req.params.wid }).lean();
  if (!m) return notFound(res);
  const ws = await OrganizerWorkspace.findById(req.params.wid);
  if (!ws) return notFound(res);
  if (ws.status !== "pending") return fail(res, 409, "NOT_PENDING", "Documents can be added while the application is being reviewed");
  const kind = str(req.body?.kind) || "other";
  if (!OrganizerVerificationDocument.KINDS.includes(kind)) return fail(res, 400, "INVALID_KIND", "Choose what the document is", { field: "kind" });
  const file = req.file;
  if (!file) return fail(res, 400, "FILE_REQUIRED", "Choose a file", { field: "file" });
  if (!DOC_MIME[file.mimetype] || !looksLikeDoc(file.buffer, file.mimetype)) return fail(res, 400, "INVALID_FILE_TYPE", "Upload a PDF or an image (JPEG, PNG or WebP)", { field: "file" });
  if ((await OrganizerVerificationDocument.countDocuments({ workspaceId: ws._id })) >= 5) return fail(res, 429, "TOO_MANY_UPLOADS", "At most 5 documents per application");
  const fileName = String(file.originalname || "").replace(/[^\w .()-]/g, "_").slice(0, 120) || `document.${DOC_MIME[file.mimetype]}`;
  const doc = await OrganizerVerificationDocument.create({ userId: req.userId, workspaceId: ws._id, kind, fileName, mimeType: file.mimetype, size: file.size, sha256: crypto.createHash("sha256").update(file.buffer).digest("hex"), data: file.buffer, deleteAfter: OrganizerVerificationDocument.pendingDeleteAfter() }); // deleted 180 days after upload if never decided
  await OrganizerWorkspace.updateOne({ _id: ws._id }, { $push: { "verification.documentIds": doc._id } });
  res.status(201).json({ success: true, document: { id: String(doc._id), kind, fileName, mimeType: file.mimetype, size: file.size, uploadedAt: doc.createdAt } });
}));

// ── workspace (an active workspace + the caller's role in it, read again on every request) ───────────────────
// Phase 3a: the owner (OrganizerMembership) or, with eventTeamV1 on, an active team member (manager / check-in
// staff); each route names the ability it needs (services/events/organizerTeam.js ABILITIES). No role, a removed
// member or a missing ability: 404, as for someone else's workspace. With the flag off only the owner gets in.
const inWorkspace = (ability) => [...partner, (req, res, next) => (async () => {
  if (!isId(req.params.wid)) return notFound(res);
  const access = await teamSvc.roleIn(req.userId, req.params.wid, { team: teamOn(req) });
  if (!access || !teamSvc.can(access, ability)) return notFound(res);
  const ws = await OrganizerWorkspace.findById(req.params.wid);
  if (!ws || ws.status !== "active") return notFound(res);
  req.workspace = ws;
  req.access = access;
  next();
})().catch(() => fail(res, 500, "SERVER_ERROR", "Something went wrong. Try again."))];
// the Phase 3a routes exist only with eventTeamV1 on for the caller
const teamGate = (req, res, next) => (teamOn(req) ? next() : notFound(res));
// Phase 3b: paid events follow the workspace owner's eventPaidV1 (a manager edits the owner's paid events)
const paidCtx = async (req) => { const on = await paidSvc.ownerPaidOn(req.workspace._id); return { on, caps: on ? await paidSvc.capsFor(req.workspace._id) : null }; };
const paidGate = (req, res, next) => paidSvc.ownerPaidOn(req.workspace._id).then((on) => (on ? next() : notFound(res))).catch(() => notFound(res));
// the draft must belong to this workspace (another organizer's id is "not found")
async function ownDraft(req, res) {
  if (!isId(req.params.id)) { notFound(res); return null; }
  const d = await EventDraft.findOne({ _id: req.params.id, workspaceId: req.workspace._id });
  if (!d) { notFound(res); return null; }
  return d;
}

const pushRevision = (draft, by, byKind, action, changed = [], note = "") => {
  const n = (draft.revisions?.length ? draft.revisions[draft.revisions.length - 1].n : 0) + 1;
  draft.revisions.push({ n, at: new Date(), by, byKind, action, changed, note: String(note || "").slice(0, 1000) });
  if (draft.revisions.length > 100) draft.revisions.splice(0, draft.revisions.length - 100);
};
const liveEvent = async (draft) => (draft.publishedEventId ? Event.findById(draft.publishedEventId).select("status registeredCount capacity viewCount title date audience audienceUniversity").lean() : null);
// Phase 2: the audience sent with a save, checked against the directory (null = not sent)
async function audienceFrom(body, before = {}) {
  const has = (k) => Object.prototype.hasOwnProperty.call(body || {}, k);
  if (!has("audience") && !has("universityId")) return null;
  return audienceSvc.cleanAudience({ audience: has("audience") ? body.audience : before.audience, universityId: has("universityId") ? body.universityId : before.audienceUniversity });
}
function draftView(d, ev = null, { full = true } = {}) {
  const c = content.plain(d.content);
  return {
    id: String(d._id), status: d.status, version: d.version,
    title: c.title || "", category: c.category || "General", city: c.city || "", startAt: c.startAt || null, endAt: c.endAt || null, image: c.image || "",
    price: Number(c.fee?.amount || 0), // Phase 3b: 0 = free
    audience: c.audience === "university" ? "university" : "public", audienceUniversityName: c.audience === "university" ? c.audienceUniversityName || "" : "",
    audienceLocked: !!ev && (ev.registeredCount || 0) > 0, // Phase 2: no audience change once students registered
    submittedAt: d.submittedAt || null, reviewedAt: d.reviewedAt || null, reviewerNotes: ["changes_requested", "approved"].includes(d.status) ? d.reviewerNotes || "" : "",
    published: d.publishedEventId ? { eventId: String(d.publishedEventId), version: d.publishedVersion, at: d.publishedAt, live: !!ev && ev.status === "approved", eventStatus: ev?.status || null } : null,
    // an edit of a live event waiting for review: the live version stays as it was
    editUnderReview: !!d.publishedEventId && d.status === "submitted",
    hasUnpublishedChanges: !!d.publishedEventId && d.publishedVersion !== d.version,
    cancel: { status: d.cancel?.status || "none", reason: d.cancel?.reason || "", requestedAt: d.cancel?.requestedAt || null, cancelledAt: d.cancel?.cancelledAt || null },
    registrations: ev ? { seatsTaken: ev.registeredCount || 0, capacity: ev.capacity ?? null, seatsLeft: ev.capacity == null ? null : Math.max(0, ev.capacity - (ev.registeredCount || 0)) } : null,
    updatedAt: d.updatedAt,
    ...(full ? {
      content: c,
      publishedContent: d.publishedContent ? content.plain(d.publishedContent) : null,
      sensitiveChanges: d.sensitiveChanges || [],
      revisions: (d.revisions || []).slice(-30).map((r) => ({ n: r.n, at: r.at, byKind: r.byKind, action: r.action, changed: r.changed || [], note: r.note || "" })),
    } : {}),
  };
}

router.get("/workspaces/:wid", ...inWorkspace("workspace.view"), (req, res) => res.json({ workspace: workspaceView(req.workspace, { owner: req.access.role === "owner" }), role: req.access.role }));
router.put("/workspaces/:wid", ...inWorkspace("workspace.edit"), handle(async (req, res) => {
  const b = req.body || {};
  const set = {};
  if (b.name !== undefined) { const n = str(b.name).slice(0, 120); if (n.length < 2) return fail(res, 400, "INVALID", "Add the organizer name", { field: "name" }); set.name = n; }
  if (b.city !== undefined) set.city = str(b.city).slice(0, 80);
  if (b.publicContact !== undefined) set.publicContact = str(b.publicContact).slice(0, 200);
  if (b.phone !== undefined) { const p = str(b.phone).replace(/[\s-]/g, ""); if (!validPhone(p)) return fail(res, 400, "INVALID", "Phone: 11 digits, starting with 0", { field: "phone" }); set["contact.phone"] = p; }
  if (b.notificationPrefs && typeof b.notificationPrefs === "object") {
    for (const k of ["reviewEmails", "registrationDigest", "dailySummary"]) if (typeof b.notificationPrefs[k] === "boolean") set[`notificationPrefs.${k}`] = b.notificationPrefs[k];
  }
  await OrganizerWorkspace.updateOne({ _id: req.workspace._id }, { $set: set });
  // the organizer name on its live events follows the profile at the next publish (an admin reviews each publish)
  res.json({ workspace: workspaceView(await OrganizerWorkspace.findById(req.workspace._id).lean()) });
}));

const activityView = (a) => ({ action: a.action, at: a.at, actorKind: a.actorKind, draftId: a.draftId ? String(a.draftId) : null, eventId: a.eventId ? String(a.eventId) : null, note: a.actorKind === "admin" || a.action === "cancel.requested" ? a.note || "" : "" });
router.get("/workspaces/:wid/activity", ...inWorkspace("activity.view"), handle(async (req, res) => {
  const rows = await OrganizerAuditLog.find({ workspaceId: req.workspace._id }).sort({ at: -1 }).limit(50).lean();
  res.json({ items: rows.map(activityView) });
}));

router.get("/workspaces/:wid/dashboard", ...inWorkspace("events.view"), handle(async (req, res) => {
  const drafts = await EventDraft.find({ workspaceId: req.workspace._id }).select("-revisions").lean();
  const eventIds = drafts.filter((d) => d.publishedEventId).map((d) => d.publishedEventId);
  const events = eventIds.length ? await Event.find({ _id: { $in: eventIds } }).select("title status registeredCount capacity viewCount startAt date").lean() : [];
  const now = Date.now();
  const live = events.filter((e) => e.status === "approved");
  const upcoming = live.filter((e) => !e.startAt || new Date(e.startAt).getTime() >= now).sort((a, b) => new Date(a.startAt || 0) - new Date(b.startAt || 0)).slice(0, 10)
    .map((e) => ({ eventId: String(e._id), draftId: String(drafts.find((d) => String(d.publishedEventId) === String(e._id))?._id || ""), title: e.title, date: e.date, startAt: e.startAt || null, seatsTaken: e.registeredCount || 0, seatsLeft: e.capacity == null ? null : Math.max(0, e.capacity - (e.registeredCount || 0)) }));
  const activity = await OrganizerAuditLog.find({ workspaceId: req.workspace._id }).sort({ at: -1 }).limit(10).lean();
  res.json({
    workspace: workspaceView(req.workspace, { owner: req.access.role === "owner" }),
    role: req.access.role,
    upcoming,
    inReview: drafts.filter((d) => d.status === "submitted").map((d) => ({ draftId: String(d._id), title: d.content?.title || "", submittedAt: d.submittedAt })),
    changesRequested: drafts.filter((d) => d.status === "changes_requested").length,
    totals: {
      registrations: live.reduce((s, e) => s + (e.registeredCount || 0), 0),
      seatsLeft: live.some((e) => e.capacity == null) ? null : live.reduce((s, e) => s + Math.max(0, (e.capacity || 0) - (e.registeredCount || 0)), 0),
      liveEvents: live.length, drafts: drafts.filter((d) => d.status === "draft").length,
    },
    activity: activity.map(activityView),
  });
}));

const uploadCover = multer({ storage: multer.memoryStorage(), limits: { fileSize: cover.MAX_BYTES, files: 1 } }).single("file");
router.post("/workspaces/:wid/uploads/cover", ...inWorkspace("events.edit"), receive(uploadCover), handle(async (req, res) => {
  const file = req.file;
  if (!file) return fail(res, 400, "FILE_REQUIRED", "Choose an image", { field: "file" });
  if (!cover.MIME[file.mimetype] || !cover.looksLikeImage(file.buffer, file.mimetype)) return fail(res, 400, "INVALID_FILE_TYPE", "Upload a JPEG, PNG or WebP image", { field: "file" });
  const r = await cover.upload(file.buffer, String(req.workspace._id));
  if (!content.isOwnCover(r.url, String(req.workspace._id))) return fail(res, 502, "UPLOAD_FAILED", "The upload didn't work. Try again.");
  res.status(201).json({ success: true, url: r.url });
}));

router.get("/workspaces/:wid/events", ...inWorkspace("events.view"), handle(async (req, res) => {
  const q = { workspaceId: req.workspace._id };
  const st = str(req.query.status);
  if (["draft", "submitted", "changes_requested", "approved"].includes(st)) q.status = st;
  if (st === "cancelled") q["cancel.status"] = "cancelled";
  if (st === "live") { q.status = { $in: ["approved", "draft", "submitted", "changes_requested"] }; q.publishedEventId = { $ne: null }; q["cancel.status"] = { $ne: "cancelled" }; }
  const cat = str(req.query.category);
  if (cat) q["content.category"] = cat;
  const from = req.query.from ? new Date(req.query.from) : null;
  const to = req.query.to ? new Date(req.query.to) : null;
  if (from && !Number.isNaN(from.getTime())) q["content.startAt"] = { ...(q["content.startAt"] || {}), $gte: from };
  if (to && !Number.isNaN(to.getTime())) q["content.startAt"] = { ...(q["content.startAt"] || {}), $lte: to };
  const list = await EventDraft.find(q).sort({ updatedAt: -1 }).limit(200).select("-revisions").lean();
  const evs = await Event.find({ _id: { $in: list.filter((d) => d.publishedEventId).map((d) => d.publishedEventId) } }).select("status registeredCount capacity").lean();
  const byId = new Map(evs.map((e) => [String(e._id), e]));
  res.json({ items: list.map((d) => draftView(d, byId.get(String(d.publishedEventId)), { full: false })) });
}));

router.post("/workspaces/:wid/events", ...inWorkspace("events.edit"), handle(async (req, res) => {
  if ((await EventDraft.countDocuments({ workspaceId: req.workspace._id, status: "draft" })) >= 50) return fail(res, 429, "TOO_MANY_DRAFTS", "You have 50 drafts. Finish or reuse one first.");
  let aud;
  try { aud = await audienceFrom(req.body); } catch (e) { return fail(res, 400, "INVALID", e.message, { field: e.field }); }
  const c = content.cleanContent({ category: "General", ...(req.body || {}) }, {}, { workspaceId: String(req.workspace._id), audience: aud, paid: await paidCtx(req) });
  if (c.errors.length) return fail(res, 400, "INVALID", c.errors[0], { errors: c.errors });
  const d = new EventDraft({ workspaceId: req.workspace._id, createdBy: req.userId, status: "draft", content: c.value, version: 1 });
  pushRevision(d, req.userId, "organizer", "created");
  await d.save();
  res.status(201).json({ draft: draftView(d) });
}));

router.get("/workspaces/:wid/events/:id", ...inWorkspace("events.view"), handle(async (req, res) => {
  const d = await ownDraft(req, res); if (!d) return;
  res.json({ draft: draftView(d, await liveEvent(d)) });
}));

router.put("/workspaces/:wid/events/:id", ...inWorkspace("events.edit"), handle(async (req, res) => {
  const d = await ownDraft(req, res); if (!d) return;
  if (d.cancel?.status === "cancelled") return fail(res, 409, "CANCELLED", "This event was cancelled");
  if (d.status === "submitted") return fail(res, 409, "IN_REVIEW", "This event is being reviewed. You can edit it again after the review.");
  const ev = await liveEvent(d);
  const before = content.plain(d.content);
  let aud;
  try { aud = await audienceFrom(req.body, before); } catch (e) { return fail(res, 400, "INVALID", e.message, { field: e.field }); }
  // Phase 2: the audience is locked once the live event has registrations
  if (aud && ev && audienceSvc.audienceChanged(ev, aud) && ((ev.registeredCount || 0) > 0 || (await Registration.exists({ eventId: ev._id })))) {
    return fail(res, 409, "AUDIENCE_LOCKED", audienceSvc.LOCKED, { field: "audience" });
  }
  const c = content.cleanContent(req.body || {}, before, { workspaceId: String(req.workspace._id), registeredCount: ev?.registeredCount || 0, audience: aud, paid: await paidCtx(req) });
  if (c.errors.length) return fail(res, 400, "INVALID", c.errors[0], { errors: c.errors });
  const changed = content.changedFields(before, c.value);
  if (!changed.length) return res.json({ draft: draftView(d, ev) });
  d.content = c.value;
  d.version += 1;
  // an approved (live) event being edited becomes a draft again; the live version stays until the edit is approved
  if (d.status === "approved") d.status = "draft";
  pushRevision(d, req.userId, "organizer", "saved", changed);
  await d.save();
  res.json({ draft: draftView(d, ev) });
}));

router.post("/workspaces/:wid/events/:id/submit", ...inWorkspace("events.edit"), handle(async (req, res) => {
  const d = await ownDraft(req, res); if (!d) return;
  if (d.cancel?.status === "cancelled") return fail(res, 409, "CANCELLED", "This event was cancelled");
  if (d.status === "submitted") return res.json({ draft: draftView(d, await liveEvent(d)) });
  if (d.status === "approved" && d.publishedVersion === d.version) return fail(res, 409, "NO_CHANGES", "Nothing changed since it was published");
  const ev = await liveEvent(d);
  if (ev && ev.status === "cancelled") return fail(res, 409, "CANCELLED", "This event was cancelled");
  // a paid draft also needs the Organizer Agreement (published and accepted by the owner)
  const paid = await paidCtx(req);
  if (paid.on) paid.agreement = await agreementSvc.status(req.workspace._id);
  const errs = content.submitErrors(content.plain(d.content), { workspaceId: String(req.workspace._id), registeredCount: ev?.registeredCount || 0, published: !!ev, paid });
  if (errs.length) return fail(res, 400, "INCOMPLETE", errs[0], { errors: errs });
  const regs = ev ? ev.registeredCount || 0 : 0;
  d.sensitiveChanges = d.publishedContent ? content.sensitiveChanges(content.plain(d.publishedContent), content.plain(d.content), regs) : [];
  d.status = "submitted";
  d.submittedAt = new Date();
  d.submittedVersion = d.version;
  pushRevision(d, req.userId, "organizer", "submitted", d.publishedContent ? content.changedFields(content.plain(d.publishedContent), content.plain(d.content)) : []);
  await d.save();
  await audit({ workspaceId: req.workspace._id, actorId: req.userId, actorKind: "organizer", action: "draft.submitted", draftId: d._id, eventId: d.publishedEventId || null, meta: { version: d.version, sensitive: d.sensitiveChanges } });
  res.json({ draft: draftView(d, ev) });
}));

router.post("/workspaces/:wid/events/:id/duplicate", ...inWorkspace("events.edit"), handle(async (req, res) => {
  const d = await ownDraft(req, res); if (!d) return;
  const c = content.plain(d.content);
  const copy = new EventDraft({ workspaceId: req.workspace._id, createdBy: req.userId, status: "draft", content: { ...c, title: `${c.title || "Untitled"} (copy)`.slice(0, 120) }, version: 1, duplicatedFrom: d._id });
  pushRevision(copy, req.userId, "organizer", "duplicated");
  await copy.save();
  res.status(201).json({ draft: draftView(copy) });
}));

router.post("/workspaces/:wid/events/:id/cancel-request", ...inWorkspace("events.cancel"), handle(async (req, res) => {
  const d = await ownDraft(req, res); if (!d) return;
  if (d.cancel?.status === "cancelled") return fail(res, 409, "CANCELLED", "This event is already cancelled");
  const reason = str(req.body?.reason).slice(0, 500);
  if (reason.length < 5) return fail(res, 400, "INVALID", "Tell students why (at least 5 characters)", { field: "reason" });
  d.cancel = { ...(content.plain(d.cancel) || {}), status: "requested", reason, requestedAt: new Date(), requestedBy: req.userId };
  pushRevision(d, req.userId, "organizer", "cancel_requested", [], reason);
  await d.save();
  await audit({ workspaceId: req.workspace._id, actorId: req.userId, actorKind: "organizer", action: "cancel.requested", draftId: d._id, eventId: d.publishedEventId || null, note: reason });
  res.json({ draft: draftView(d, await liveEvent(d)) });
}));

// the second step: the organizer types the event's title back (or an admin confirms from the review queue)
router.post("/workspaces/:wid/events/:id/cancel-confirm", ...inWorkspace("events.cancel"), handle(async (req, res) => {
  const d = await ownDraft(req, res); if (!d) return;
  if (d.cancel?.status === "cancelled") return res.json({ draft: draftView(d, await liveEvent(d)) });
  if (d.cancel?.status !== "requested") return fail(res, 409, "NOT_REQUESTED", "Request the cancellation first");
  const typed = str(req.body?.title).toLowerCase();
  const title = str(d.content?.title).toLowerCase();
  if (!typed || typed !== title) return fail(res, 400, "CONFIRM_TITLE", "Type the event's title to confirm", { field: "title" });
  await publisher.cancel(d._id, { id: req.userId, kind: "organizer" }, d.cancel.reason);
  const fresh = await EventDraft.findById(d._id);
  res.json({ draft: draftView(fresh, await liveEvent(fresh)) });
}));

// ticket status for the organizer: one word per registration (never the codes or links)
const ticketStatusOf = (r) => {
  const t = r.tickets || [];
  if (!t.length) return "pending";
  if (t.some((x) => x.status === "valid")) return "valid";
  if (t.some((x) => x.status === "used")) return "used";
  return "cancelled";
};
router.get("/workspaces/:wid/events/:id/registrations", ...inWorkspace("registrations.view"), handle(async (req, res) => {
  const d = await ownDraft(req, res); if (!d) return;
  if (!d.publishedEventId) return res.json({ items: [], total: 0, page: 1, pages: 0, limit: 25 });
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 25));
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const q = { eventId: d.publishedEventId };
  const uni = str(req.query.university).slice(0, 100);
  if (uni) q.university = new RegExp(uni.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  // only these fields leave the database (no phone, e-mail, student ID, payment or ticket codes / links)
  const rows = await Registration.find(q).select("studentName university createdAt seats tickets.status answers").sort({ createdAt: -1 }).lean();
  const st = str(req.query.ticketStatus);
  const filtered = ["valid", "used", "cancelled", "pending"].includes(st) ? rows.filter((r) => ticketStatusOf(r) === st) : rows;
  const keys = new Set([...(d.content?.questions || []), ...(d.publishedContent?.questions || [])].map((x) => x.key));
  const items = filtered.slice((page - 1) * limit, page * limit).map((r) => ({
    id: String(r._id),
    name: r.studentName || "",
    university: r.university || "",
    registeredAt: r.createdAt,
    seats: r.seats || 1,
    ticketStatus: ticketStatusOf(r),
    answers: Object.fromEntries(Object.entries(r.answers || {}).filter(([k]) => keys.has(k)).map(([k, v]) => [k, Array.isArray(v) ? v.map(String).slice(0, 30) : String(v ?? "").slice(0, 2000)])),
  }));
  const questions = (d.publishedContent?.questions || d.content?.questions || []).map((x) => ({ key: x.key, label: x.label }));
  res.json({ items, total: filtered.length, page, pages: Math.ceil(filtered.length / limit), limit, questions });
}));

router.get("/workspaces/:wid/events/:id/stats", ...inWorkspace("events.view"), handle(async (req, res) => {
  const d = await ownDraft(req, res); if (!d) return;
  const ev = await liveEvent(d);
  if (!ev) return res.json({ views: 0, saves: null, registrations: 0, seatsTaken: 0, seatsLeft: null, published: false });
  const registrations = await Registration.countDocuments({ eventId: d.publishedEventId });
  // saves: the app has no save button for events yet (SavedItem has no event kind), so there's nothing to count
  res.json({ views: ev.viewCount || 0, saves: null, savesNote: "students can't save events in the app yet", registrations, seatsTaken: ev.registeredCount || 0, seatsLeft: ev.capacity == null ? null : Math.max(0, ev.capacity - (ev.registeredCount || 0)), capacity: ev.capacity ?? null, status: ev.status, published: true });
}));

// ── Phase 3a: the team (owner only; eventTeamV1) ────────────────────────────
const OrganizerTeamMember = require("../models/OrganizerTeamMember");
const memberAudit = (req, action, meta, note = "") => audit({ workspaceId: req.workspace._id, actorId: req.userId, actorKind: "organizer", action, note, meta });

router.get("/workspaces/:wid/team", ...inWorkspace("team.manage"), teamGate, handle(async (req, res) => {
  res.json(await teamSvc.teamView(req.workspace._id));
}));

router.post("/workspaces/:wid/team/invites", ...inWorkspace("team.manage"), teamGate, handle(async (req, res) => {
  const b = req.body || {};
  const { invite, url } = await teamSvc.createInvite({ workspaceId: req.workspace._id, by: req.userId, email: b.email, role: str(b.role), draftIds: b.draftIds });
  await memberAudit(req, "team.invited", { inviteId: String(invite._id), role: invite.role, events: (invite.draftIds || []).length });
  // the invitation e-mail (normal priority); the owner also gets the link, to send it another way
  let emailed = false;
  try {
    const { sendMail } = require("../utils/mailer");
    const roleLabel = invite.role === "manager" ? "a manager" : "check-in staff";
    const safe = (x) => String(x).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    await sendMail({
      to: invite.email, kind: "organizer_team_invite",
      subject: `Join ${req.workspace.name} on tdc Events`,
      html: `<div style="font-family:Arial,Helvetica,sans-serif;color:#111;max-width:560px;margin:0 auto;padding:24px;background:#FAF8F3"><div style="font-size:22px;font-weight:700">tdc<span style="color:#F9C349">.</span></div><p>${safe(req.workspace.name)} invited you to help run their events as ${roleLabel}.</p><p><a href="${safe(url)}" style="background:#111;color:#FAF8F3;padding:12px 18px;border-radius:10px;text-decoration:none;font-weight:700;display:inline-block">accept the invitation</a></p><p style="font-size:12px;color:#6b6b6b">The link works once and expires in 7 days. If you didn't expect it, ignore this e-mail.</p></div>`,
      text: `${req.workspace.name} invited you to help run their events as ${roleLabel}. Accept: ${url} (works once, expires in 7 days)`,
    });
    emailed = true;
  } catch (e) { console.warn(`[organizer] invite e-mail not sent: ${e.code || ""} ${e.message}`); }
  res.status(201).json({ invite: { id: String(invite._id), email: invite.email, role: invite.role, draftIds: (invite.draftIds || []).map(String), expiresAt: invite.expiresAt }, inviteUrl: url, emailed });
}));

router.delete("/workspaces/:wid/team/invites/:inviteId", ...inWorkspace("team.manage"), teamGate, handle(async (req, res) => {
  const inv = await teamSvc.revokeInvite({ workspaceId: req.workspace._id, inviteId: req.params.inviteId });
  await memberAudit(req, "team.invite_revoked", { inviteId: String(inv._id) });
  res.json({ success: true });
}));

router.patch("/workspaces/:wid/team/members/:memberId", ...inWorkspace("team.manage"), teamGate, handle(async (req, res) => {
  const b = req.body || {};
  const { before, after } = await teamSvc.changeMember({ workspaceId: req.workspace._id, memberId: req.params.memberId, role: b.role ? str(b.role) : undefined, draftIds: b.draftIds });
  await memberAudit(req, "team.role_changed", { memberId: String(after._id), userId: String(after.userId), from: before.role, to: after.role, events: (after.draftIds || []).length });
  res.json(await teamSvc.teamView(req.workspace._id));
}));

router.delete("/workspaces/:wid/team/members/:memberId", ...inWorkspace("team.manage"), teamGate, handle(async (req, res) => {
  const m = await teamSvc.removeMember({ workspaceId: req.workspace._id, memberId: req.params.memberId, by: req.userId });
  await memberAudit(req, "team.removed", { memberId: String(m._id), userId: String(m.userId), role: m.role });
  res.json(await teamSvc.teamView(req.workspace._id));
}));

// ── Phase 3a: invitations (the link) ────────────────────────────────────────
// the inviting workspace's owner must have eventTeamV1 on (else the link is "not found", as with the flag off)
async function liveInvite(token) {
  const r = await teamSvc.inviteByToken(token);
  if (!r.invite) return r;
  const owner = await OrganizerMembership.findOne({ workspaceId: r.invite.workspaceId, role: "owner" }).select("userId").lean();
  const ou = owner ? await User.findById(owner.userId).select("role").lean() : null;
  if (!ou || !flags.isEnabled(TEAM_FLAG, { id: String(owner.userId), role: ou.role })) return { invite: null, reason: "not_found" };
  const ws = await OrganizerWorkspace.findById(r.invite.workspaceId).select("name status").lean();
  if (!ws || ws.status !== "active") return { invite: null, reason: "not_found" };
  return { ...r, workspace: ws };
}
const inviteFail = (res, reason) => fail(res, reason === "not_found" ? 404 : 410, `INVITE_${reason.toUpperCase()}`, teamSvc.INVITE_MESSAGES[reason]);

router.get("/invites/:token", metaLimit, handle(async (req, res) => {
  const r = await liveInvite(req.params.token);
  if (r.reason) return inviteFail(res, r.reason);
  const hasAccount = await User.exists({ email: r.invite.email });
  res.json({ invite: { workspace: r.workspace.name, role: r.invite.role, email: r.invite.email, expiresAt: r.invite.expiresAt }, hasAccount: !!hasAccount });
}));

router.post("/invites/:token/accept", auth, userLimit, handle(async (req, res) => {
  if (!signedIn(req)) return notFound(res);
  const r = await liveInvite(req.params.token);
  if (r.reason) return inviteFail(res, r.reason);
  const me = await User.findById(req.userId).select("email role").lean();
  const { member } = await teamSvc.acceptInvite({ token: req.params.token, user: me });
  await audit({ workspaceId: r.invite.workspaceId, actorId: req.userId, actorKind: "organizer", action: "team.joined", meta: { inviteId: String(r.invite._id), role: member.role } });
  res.json({ success: true, workspace: { id: String(r.invite.workspaceId), name: r.workspace.name }, role: member.role });
}));

// no account yet: an organizer account with the invited e-mail (the portal then logs in and accepts)
router.post("/invites/:token/signup", applyLimit, handle(async (req, res) => {
  const r = await liveInvite(req.params.token);
  if (r.reason) return inviteFail(res, r.reason);
  const b = req.body || {};
  const name = str(b.name).slice(0, 120);
  const password = String(b.password || "");
  const errors = [];
  if (name.length < 2) errors.push(["name", "Add your name"]);
  if (!validPassword(password)) errors.push(["password", "Password: upper and lower case letters and a number (6+ characters)"]);
  if (errors.length) return fieldErrors(res, errors);
  if (await User.exists({ email: r.invite.email })) return fail(res, 409, "EMAIL_IN_USE", "This e-mail already has a tdc account. Log in to accept.", { field: "email" });
  if (await require("./safetyActions.routes").isBlocked({ email: r.invite.email })) return fail(res, 403, "SIGNUP_BLOCKED", "this e-mail can't be used to sign up.");
  await User.create({ name, email: r.invite.email, password: await bcrypt.hash(password, 10), role: "organizer", status: "Not Verified" });
  res.status(201).json({ success: true, email: r.invite.email, next: "login_then_accept" });
}));

// ── Phase 3a: check-in (owner, manager; check-in staff for their events) ────
async function checkinDraft(req, res) {
  if (!isId(req.params.id) || !teamSvc.canCheckInDraft(req.access, req.params.id)) { notFound(res); return null; }
  const d = await EventDraft.findOne({ _id: req.params.id, workspaceId: req.workspace._id, publishedEventId: { $ne: null } }).select("publishedEventId content.title").lean();
  if (!d) { notFound(res); return null; }
  const ev = await Event.findById(d.publishedEventId).select("title status startAt endAt date").lean();
  if (!ev) { notFound(res); return null; }
  return { draft: d, event: ev };
}
const checkinEventView = async (d, ev, now = new Date()) => {
  const w = checkin.windowOf(ev);
  return { draftId: String(d._id), eventId: String(ev._id), title: ev.title, date: ev.date || "", startAt: ev.startAt || null, endAt: ev.endAt || null, status: ev.status, window: w, open: checkin.inWindow(ev, now), ...(await checkin.counter(ev._id)) };
};

router.get("/workspaces/:wid/checkin/events", ...inWorkspace("checkin"), teamGate, handle(async (req, res) => {
  const q = { workspaceId: req.workspace._id, publishedEventId: { $ne: null } };
  if (req.access.role === "checkin") q._id = { $in: req.access.draftIds.filter(isId) };
  const drafts = await EventDraft.find(q).select("publishedEventId").limit(200).lean();
  const evs = await Event.find({ _id: { $in: drafts.map((d) => d.publishedEventId) }, status: { $in: ["approved", "cancelled"] } }).select("title status startAt endAt date").lean();
  const byId = new Map(evs.map((e) => [String(e._id), e]));
  const items = [];
  for (const d of drafts) { const ev = byId.get(String(d.publishedEventId)); if (ev) items.push(await checkinEventView(d, ev)); }
  items.sort((a, b) => new Date(a.startAt || 0) - new Date(b.startAt || 0));
  res.json({ items, role: req.access.role, canUndo: teamSvc.can(req.access, "checkin.undo"), canOverride: teamSvc.can(req.access, "checkin.override") });
}));

router.get("/workspaces/:wid/checkin/events/:id", ...inWorkspace("checkin"), teamGate, handle(async (req, res) => {
  const c = await checkinDraft(req, res); if (!c) return;
  res.json({ event: await checkinEventView(c.draft, c.event), canUndo: teamSvc.can(req.access, "checkin.undo"), canOverride: teamSvc.can(req.access, "checkin.override") });
}));

router.post("/workspaces/:wid/checkin/events/:id/scan", ...inWorkspace("checkin"), teamGate, handle(async (req, res) => {
  const c = await checkinDraft(req, res); if (!c) return;
  const now = new Date();
  const override = req.body?.override === true;
  if (!checkin.inWindow(c.event, now)) {
    if (!override || !teamSvc.can(req.access, "checkin.override")) return fail(res, 409, "OUTSIDE_WINDOW", "Check-in opens 3 hours before the start and closes 6 hours after the end", { window: checkin.windowOf(c.event), canOverride: teamSvc.can(req.access, "checkin.override") });
  }
  const r = await checkin.scan({ eventId: c.event._id, code: req.body?.code, by: req.userId, now });
  if (override && !checkin.inWindow(c.event, now) && r.result === "valid") await audit({ workspaceId: req.workspace._id, actorId: req.userId, actorKind: "organizer", action: "checkin.override", draftId: c.draft._id, eventId: c.event._id, meta: { code: r.ticket?.code } });
  res.json({ ...r, ...(await checkin.counter(c.event._id)) });
}));

router.post("/workspaces/:wid/checkin/events/:id/undo", ...inWorkspace("checkin.undo"), teamGate, handle(async (req, res) => {
  const c = await checkinDraft(req, res); if (!c) return;
  const r = await checkin.undo({ eventId: c.event._id, code: req.body?.code });
  if (!r.undone) return fail(res, r.reason === "not_checked_in" ? 409 : 404, r.reason.toUpperCase(), r.reason === "not_checked_in" ? "This ticket isn't checked in" : "No such ticket for this event");
  await audit({ workspaceId: req.workspace._id, actorId: req.userId, actorKind: "organizer", action: "checkin.undone", draftId: c.draft._id, eventId: c.event._id, meta: { code: r.ticket.code, registrationId: r.registrationId } });
  res.json({ success: true, ticket: r.ticket, ...(await checkin.counter(c.event._id)) });
}));

// ── Phase 3a: the registrations CSV (owner, manager; 10 an hour; logged) ────
const exportLimit = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: () => Math.max(1, Number(process.env.RATE_LIMIT_ORGANIZER_EXPORT_MAX) || 10),
  standardHeaders: "draft-7", legacyHeaders: false, validate: false,
  keyGenerator: (req) => `organizer-export:${req.userId}`,
  handler: (req, res) => fail(res, 429, "RATE_LIMITED", "You can download 10 exports an hour. Try again later."),
});
// a cell that starts with = + - @ (or a tab / CR) would run as a formula in a spreadsheet: prefixed with '
const csvCell = (v) => {
  let s = v == null ? "" : Array.isArray(v) ? v.map(String).join("; ") : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
// the student's phone / e-mail only when they ticked "share my contact details" ("not provided": the account had none)
const shared = (r, k) => (r.shareContact === true && r[k] && !/^not provided$/i.test(String(r[k])) ? r[k] : "");
router.get("/workspaces/:wid/events/:id/registrations.csv", ...inWorkspace("registrations.export"), teamGate, exportLimit, handle(async (req, res) => {
  const d = await ownDraft(req, res); if (!d) return;
  const questions = (d.publishedContent?.questions || d.content?.questions || []).map((x) => ({ key: x.key, label: x.label }));
  const rows = d.publishedEventId
    ? await Registration.find({ eventId: d.publishedEventId }).select("studentName university createdAt seats tickets.status tickets.usedAt answers shareContact whatsapp email").sort({ createdAt: 1 }).lean()
    : [];
  const header = ["name", "university", "registered at", "seats", "ticket status", "checked in at", ...questions.map((q) => q.label || q.key), "phone (shared)", "e-mail (shared)"];
  const lines = [header.map(csvCell).join(",")];
  for (const r of rows) {
    const used = (r.tickets || []).filter((t) => t.status === "used" && t.usedAt).map((t) => new Date(t.usedAt)).sort((a, b) => a - b);
    lines.push([
      r.studentName || "", r.university || "", r.createdAt ? new Date(r.createdAt).toISOString() : "", r.seats || 1, ticketStatusOf(r),
      used.length ? used[0].toISOString() : "",
      ...questions.map((q) => (r.answers || {})[q.key] ?? ""),
      shared(r, "whatsapp"), shared(r, "email"),
    ].map(csvCell).join(","));
  }
  await audit({ workspaceId: req.workspace._id, actorId: req.userId, actorKind: "organizer", action: "registrations.exported", draftId: d._id, eventId: d.publishedEventId || null, meta: { rows: rows.length, withContact: rows.filter((r) => r.shareContact === true).length } });
  const fileTitle = String(d.content?.title || "event").replace(/[^\w -]/g, "").trim().replace(/\s+/g, "-").slice(0, 60) || "event";
  res.set("Content-Type", "text/csv; charset=utf-8");
  res.set("Content-Disposition", `attachment; filename="${fileTitle}-registrations.csv"`);
  res.set("Cache-Control", "no-store");
  res.send("\uFEFF" + lines.join("\r\n") + "\r\n");
}));

// ── Phase 3b: paid events (owner, manager) ──────────────────────────────────
router.get("/workspaces/:wid/paid", ...inWorkspace("events.view"), paidGate, handle(async (req, res) => {
  res.json({ caps: await paidSvc.capsFor(req.workspace._id), cap: paidSvc.CAP, agreement: await agreementSvc.status(req.workspace._id) });
}));

// the Organizer Agreement: anyone in the workspace (not check-in staff) reads it; only the owner accepts it
router.get("/workspaces/:wid/agreement", ...inWorkspace("events.view"), paidGate, handle(async (req, res) => {
  const a = agreementSvc.current();
  res.json({ ...(await agreementSvc.status(req.workspace._id)), text: a.text, workspace: req.workspace.name });
}));
router.post("/workspaces/:wid/agreement/accept", ...inWorkspace("workspace.edit"), paidGate, handle(async (req, res) => {
  if (req.body?.accept !== true) return fail(res, 400, "INVALID", "Tick the box to accept the agreement", { field: "accept" });
  try {
    const r = await agreementSvc.accept({ workspace: req.workspace, userId: req.userId, version: req.body?.version, ip: clientIp(req) });
    if (r.created) await audit({ workspaceId: req.workspace._id, actorId: req.userId, actorKind: "organizer", action: "agreement.accepted", note: r.acceptance.version, meta: { version: r.acceptance.version, textSha256: r.acceptance.textSha256 } });
    res.status(r.created ? 201 : 200).json({ agreement: await agreementSvc.status(req.workspace._id) });
  } catch (e) {
    if (!(e instanceof agreementSvc.AgreementError)) throw e;
    return fail(res, e.status, e.code, e.message);
  }
}));

const PAY_FILTER = {
  pending: { "payment.status": "pending" }, verified: { "payment.status": "verified" }, rejected: { "payment.status": "rejected" },
  refund_pending: { "refund.status": "refund_pending" }, refunded: { "refund.status": "refunded" },
};
const paymentRow = (r) => ({
  id: String(r._id), name: r.studentName || "", university: r.university || "", seats: r.ticket?.quantity || r.seats || 1,
  amount: r.payment?.amount || 0, method: r.payment?.method || "", transactionId: r.payment?.transactionId || "",
  status: r.payment?.status || "not_required", submittedAt: r.payment?.submittedAt || null, reviewedAt: r.payment?.reviewedAt || null,
  rejectReason: r.payment?.rejectReason || "", hasProof: !!r.payment?.receiptId,
  refund: { status: r.refund?.status || "none", note: r.refund?.note || "", markedAt: r.refund?.markedAt || null },
});
async function paidRegistration(req, res, d) {
  if (!isId(req.params.regId) || !d.publishedEventId) { notFound(res); return null; }
  const reg = await Registration.findOne({ _id: req.params.regId, eventId: d.publishedEventId });
  if (!reg || !reg.payment || reg.payment.status === "not_required") { notFound(res); return null; }
  return reg;
}

router.get("/workspaces/:wid/events/:id/payments", ...inWorkspace("payments.view"), paidGate, handle(async (req, res) => {
  const d = await ownDraft(req, res); if (!d) return;
  if (!d.publishedEventId) return res.json({ items: [], counts: {} });
  const st = str(req.query.status);
  const base = { eventId: d.publishedEventId, "payment.status": { $ne: "not_required" } };
  const q = { ...base, ...(PAY_FILTER[st] || {}) };
  const rows = await Registration.find(q).select("studentName university seats ticket payment refund createdAt").sort({ "payment.submittedAt": 1, createdAt: 1 }).limit(500).lean();
  const all = await Registration.find(base).select("payment.status refund.status").lean();
  const counts = { pending: 0, verified: 0, rejected: 0, refund_pending: 0, refunded: 0 };
  for (const r of all) { if (counts[r.payment?.status] != null) counts[r.payment.status]++; if (counts[r.refund?.status] != null) counts[r.refund.status]++; }
  res.json({ items: rows.map(paymentRow), counts });
}));

router.post("/workspaces/:wid/events/:id/payments/:regId/decide", ...inWorkspace("payments.decide"), paidGate, handle(async (req, res) => {
  const d = await ownDraft(req, res); if (!d) return;
  const reg = await paidRegistration(req, res, d); if (!reg) return;
  const action = str(req.body?.action);
  const reason = str(req.body?.reason).slice(0, 300);
  if (action === "reject" && reason.length < 3) return fail(res, 400, "INVALID", "Tell the student why (they see it)", { field: "reason" });
  try {
    const { registration } = await require("../services/events/payments").decidePayment(reg, action, reason, req.userId);
    await audit({ workspaceId: req.workspace._id, actorId: req.userId, actorKind: "organizer", action: action === "verify" ? "payment.verified" : "payment.rejected", draftId: d._id, eventId: d.publishedEventId, note: reason, meta: { registrationId: String(reg._id), amount: reg.payment?.amount || 0 } });
    res.json({ payment: paymentRow(registration.toObject ? registration.toObject() : registration) });
  } catch (e) {
    if (!(e instanceof require("../services/events/payments").PaymentError)) throw e;
    return fail(res, e.status, e.status === 409 ? "FULL" : "INVALID", e.message);
  }
}));

router.post("/workspaces/:wid/events/:id/payments/:regId/proof-link", ...inWorkspace("payments.view"), paidGate, handle(async (req, res) => {
  const d = await ownDraft(req, res); if (!d) return;
  const reg = await paidRegistration(req, res, d); if (!reg) return;
  if (!reg.payment.receiptId || !(await PaymentProof.exists({ _id: reg.payment.receiptId, registrationId: reg._id }))) return fail(res, 404, "NO_PROOF", "No screenshot for this payment (it may have been deleted 180 days after the event)");
  const link = paidSvc.proofLink(reg.payment.receiptId, req.userId);
  await audit({ workspaceId: req.workspace._id, actorId: req.userId, actorKind: "organizer", action: "payment.proof_viewed", draftId: d._id, eventId: d.publishedEventId, meta: { registrationId: String(reg._id) } });
  res.json({ url: `/api/organizer/proofs/${link.token}`, expiresAt: link.expiresAt });
}));

router.post("/workspaces/:wid/events/:id/payments/:regId/refund", ...inWorkspace("refunds.mark"), paidGate, handle(async (req, res) => {
  const d = await ownDraft(req, res); if (!d) return;
  const reg = await paidRegistration(req, res, d); if (!reg) return;
  const to = str(req.body?.status);
  if (!["refunded", "refund_pending"].includes(to)) return fail(res, 400, "INVALID", "status: refunded or refund_pending");
  if (!reg.refund || reg.refund.status === "none") return fail(res, 409, "NO_REFUND", "Refunds open when a paid event is cancelled");
  const note = str(req.body?.note).slice(0, 300);
  const r = await Registration.findOneAndUpdate({ _id: reg._id, "refund.status": { $in: ["refund_pending", "refunded"] } }, { $set: { "refund.status": to, "refund.note": note, "refund.markedBy": req.userId, "refund.markedAt": new Date() } }, { returnDocument: "after" });
  await audit({ workspaceId: req.workspace._id, actorId: req.userId, actorKind: "organizer", action: "refund.marked", draftId: d._id, eventId: d.publishedEventId, note, meta: { registrationId: String(reg._id), status: to } });
  res.json({ payment: paymentRow(r.toObject ? r.toObject() : r) });
}));

// the proof behind a signed link (5 minutes). The link is the only key: no account header (an <img> can't send one)
router.get("/proofs/:token", metaLimit, handle(async (req, res) => {
  const t = paidSvc.readProofLink(req.params.token);
  if (!t) return fail(res, 410, "LINK_EXPIRED", "This link has expired. Open the payment again.");
  const p = await PaymentProof.findById(t.proofId).select("+data").lean();
  if (!p) return notFound(res);
  res.set("Content-Type", p.mimeType);
  res.set("Content-Disposition", `inline; filename="payment-proof.${paidSvc.PROOF_MIME[p.mimeType] || "bin"}"`);
  res.set("Cache-Control", "no-store, private");
  res.set("X-Content-Type-Options", "nosniff");
  res.set("Referrer-Policy", "no-referrer");
  res.send(Buffer.from(p.data.buffer || p.data));
}));

// ── admin ───────────────────────────────────────────────────────────────────
const admin = (permission) => [auth, userLimit, (req, res, next) => {
  if (!signedIn(req) || !flagOn(req)) return notFound(res);
  if (!adminAccess.isAdminAccount(req.user)) return fail(res, 403, "FORBIDDEN", "Admins only");
  if (!adminAccess.adminCan(req, permission)) return fail(res, 403, "ADMIN_PERMISSION_REQUIRED", "you don't have access to this. ask a super admin.", { permission });
  next();
}];

router.get("/admin/applications", ...admin("organizers.review"), handle(async (req, res) => {
  const st = str(req.query.status) || "pending";
  const q = OrganizerWorkspace.STATUSES.includes(st) ? { status: st } : {};
  const list = await OrganizerWorkspace.find(q).sort({ createdAt: 1 }).limit(300).lean();
  const owners = await OrganizerMembership.find({ workspaceId: { $in: list.map((w) => w._id) } }).lean();
  const users = await User.find({ _id: { $in: owners.map((o) => o.userId) } }).select("name email role createdAt").lean();
  const docs = await OrganizerVerificationDocument.find({ workspaceId: { $in: list.map((w) => w._id) } }).select("workspaceId kind fileName mimeType size createdAt").lean();
  const uById = new Map(users.map((u) => [String(u._id), u]));
  // the Organizer Agreement's current version: who accepted it, and when
  const ag = agreementSvc.current();
  const acc = ag.published ? await require("../models/OrganizerAgreementAcceptance").find({ workspaceId: { $in: list.map((w) => w._id) }, version: ag.version }).lean() : [];
  const accBy = new Map(acc.map((a) => [String(a.workspaceId), a]));
  res.json({
    items: list.map((w) => {
      const o = owners.find((x) => String(x.workspaceId) === String(w._id));
      const u = o ? uById.get(String(o.userId)) : null;
      return {
        ...workspaceView(w),
        paidCap: { lifted: !!w.paidCap?.lifted, reason: w.paidCap?.reason || "", at: w.paidCap?.at || null }, // Phase 3b
        agreement: { version: ag.version, published: ag.published, accepted: accBy.has(String(w._id)), acceptedAt: accBy.get(String(w._id))?.acceptedAt || null, acceptedBy: accBy.get(String(w._id))?.userId ? String(accBy.get(String(w._id)).userId) : null },
        owner: u ? { id: String(u._id), name: u.name || "", email: u.email || "", accountType: u.role, since: u.createdAt } : null,
        verification: { method: w.verification?.method, universityEmail: w.verification?.universityEmail || "", domainMatches: !!w.verification?.domainMatches },
        documents: docs.filter((x) => String(x.workspaceId) === String(w._id)).map((x) => ({ id: String(x._id), kind: x.kind, fileName: x.fileName, mimeType: x.mimeType, size: x.size, uploadedAt: x.createdAt })),
      };
    }),
  });
}));

router.get("/admin/applications/:id/documents/:documentId", ...admin("organizers.review"), handle(async (req, res) => {
  if (!isId(req.params.id) || !isId(req.params.documentId)) return notFound(res);
  const doc = await OrganizerVerificationDocument.findOne({ _id: req.params.documentId, workspaceId: req.params.id }).select("+data").lean();
  if (!doc) return notFound(res);
  require("../services/adminActionLog").recordSafe({ admin: req.userId, action: "organizer.document.view", targetType: "OrganizerVerificationDocument", targetId: String(doc._id), reason: "application review" });
  res.set("Content-Type", doc.mimeType);
  res.set("Content-Disposition", `inline; filename="${String(doc.fileName || "document").replace(/"/g, "")}"`);
  res.set("Cache-Control", "no-store");
  res.set("X-Content-Type-Options", "nosniff");
  res.send(Buffer.from(doc.data.buffer || doc.data));
}));

router.post("/admin/applications/:id/decide", ...admin("organizers.review"), handle(async (req, res) => {
  if (!isId(req.params.id)) return notFound(res);
  const action = str(req.body?.action);
  const reason = str(req.body?.reason).slice(0, 500);
  const to = { approve: "active", reject: "rejected", suspend: "suspended" }[action];
  if (!to) return fail(res, 400, "INVALID", "action: approve, reject or suspend");
  if (to !== "active" && reason.length < 5) return fail(res, 400, "INVALID", "Give a reason (the organizer sees it)", { field: "reason" });
  const from = to === "suspended" ? ["active"] : to === "active" ? ["pending", "rejected", "suspended"] : ["pending"];
  const ws = await OrganizerWorkspace.findOneAndUpdate({ _id: req.params.id, status: { $in: from } }, { $set: { status: to, reason, reviewedBy: req.userId, reviewedAt: new Date() } }, { returnDocument: "after" });
  if (!ws) {
    const cur = await OrganizerWorkspace.findById(req.params.id).select("status").lean();
    return cur ? fail(res, 409, "WRONG_STATUS", `This application is ${cur.status}`) : notFound(res);
  }
  if (to !== "suspended") { // the application is decided: its documents are deleted 90 days from now (TTL index)
    const decidedAt = new Date();
    const deleteAfter = new Date(decidedAt.getTime() + OrganizerVerificationDocument.RETENTION_DAYS * 86400e3);
    await OrganizerVerificationDocument.updateMany({ workspaceId: ws._id, decidedAt: null }, { $set: { decidedAt, deleteAfter } });
  }
  await audit({ workspaceId: ws._id, actorId: req.userId, actorKind: "admin", action: to === "active" ? "application.approved" : to === "rejected" ? "application.rejected" : "workspace.suspended", note: reason });
  // Phase 3a: the owner's e-mail (eventTeamV1 on for them, reviewEmails on; normal priority; never fails the decision)
  if (to !== "suspended") await emails.applicationDecided(ws, to === "active" ? "approved" : "rejected", reason);
  res.json({ workspace: workspaceView(ws) });
}));

function reviewView(d, ws, ev) {
  return {
    ...draftView(d, ev),
    workspace: ws ? { id: String(ws._id), name: ws.name, type: ws.type, universityName: ws.universityName || "", status: ws.status } : null,
    registeredStudents: ev?.registeredCount || 0,
    changedFromLive: d.publishedContent ? content.changedFields(content.plain(d.publishedContent), content.plain(d.content)) : [],
    checklist: content.REVIEW_CHECKLIST,
    reviewChecklist: d.reviewChecklist || null,
  };
}
router.get("/admin/reviews", ...admin("events.review"), handle(async (req, res) => {
  const st = str(req.query.status) || "submitted";
  const q = st === "cancel_requested" ? { "cancel.status": "requested" } : EventDraft.STATUSES.includes(st) ? { status: st } : {};
  const list = await EventDraft.find(q).sort({ submittedAt: 1, updatedAt: -1 }).limit(300).select("-revisions").lean();
  const wss = await OrganizerWorkspace.find({ _id: { $in: list.map((d) => d.workspaceId) } }).lean();
  const evs = await Event.find({ _id: { $in: list.filter((d) => d.publishedEventId).map((d) => d.publishedEventId) } }).select("status registeredCount capacity").lean();
  const w = new Map(wss.map((x) => [String(x._id), x]));
  const e = new Map(evs.map((x) => [String(x._id), x]));
  res.json({ items: list.map((d) => { const v = reviewView({ ...d, revisions: [] }, w.get(String(d.workspaceId)), e.get(String(d.publishedEventId))); delete v.content; delete v.publishedContent; delete v.revisions; return v; }) });
}));
router.get("/admin/reviews/:id", ...admin("events.review"), handle(async (req, res) => {
  if (!isId(req.params.id)) return notFound(res);
  const d = await EventDraft.findById(req.params.id);
  if (!d) return notFound(res);
  const ws = await OrganizerWorkspace.findById(d.workspaceId).lean();
  res.json({ draft: reviewView(d, ws, await liveEvent(d)) });
}));

router.post("/admin/reviews/:id/decide", ...admin("events.review"), handle(async (req, res) => {
  if (!isId(req.params.id)) return notFound(res);
  const action = str(req.body?.action);
  const notes = str(req.body?.notes).slice(0, 2000);
  const d = await EventDraft.findById(req.params.id);
  if (!d) return notFound(res);
  if (!["approve", "request_changes"].includes(action)) return fail(res, 400, "INVALID", "action: approve or request_changes");
  // a retried approve of what is already live: the same event, nothing new
  if (action === "approve" && d.status === "approved" && d.publishedEventId && d.publishedVersion === d.version) return res.json({ draft: draftView(d, await liveEvent(d)), eventId: String(d.publishedEventId), alreadyPublished: true });
  if (d.status !== "submitted") return fail(res, 409, "NOT_IN_REVIEW", "This event isn't waiting for review");
  if (action === "request_changes") {
    if (notes.length < 5) return fail(res, 400, "INVALID", "Tell the organizer what to change", { field: "notes" });
    d.status = "changes_requested";
    d.reviewerNotes = notes;
    d.reviewedBy = req.userId;
    d.reviewedAt = new Date();
    pushRevision(d, req.userId, "admin", "changes_requested", [], notes);
    await d.save();
    await audit({ workspaceId: d.workspaceId, actorId: req.userId, actorKind: "admin", action: "draft.changes_requested", draftId: d._id, eventId: d.publishedEventId || null, note: notes });
    await emails.eventReviewed(d, "changes_requested", notes); // Phase 3a
    return res.json({ draft: draftView(d, await liveEvent(d)) });
  }
  const checklist = req.body?.checklist || {};
  const missing = content.REVIEW_CHECKLIST.filter((c) => checklist[c.key] !== true);
  if (missing.length) return fail(res, 400, "CHECKLIST", `Check: ${missing[0].label}`, { missing: missing.map((m) => m.key) });
  d.reviewerNotes = notes;
  d.reviewedBy = req.userId;
  d.reviewedAt = new Date();
  d.reviewChecklist = Object.fromEntries(content.REVIEW_CHECKLIST.map((c) => [c.key, true]));
  pushRevision(d, req.userId, "admin", "approved", [], notes);
  await d.save();
  await audit({ workspaceId: d.workspaceId, actorId: req.userId, actorKind: "admin", action: "draft.approved", draftId: d._id, note: notes });
  const r = await publisher.publish(d._id, req.userId);
  const fresh = await EventDraft.findById(d._id);
  await emails.eventReviewed(fresh, "approved"); // Phase 3a
  res.json({ draft: draftView(fresh, await liveEvent(fresh)), eventId: r.eventId, republished: r.republished, studentsNotified: r.notice ? r.notice.students : 0 });
}));

router.post("/admin/reviews/:id/cancel", ...admin("events.review"), handle(async (req, res) => {
  if (!isId(req.params.id)) return notFound(res);
  const d = await EventDraft.findById(req.params.id);
  if (!d) return notFound(res);
  const reason = str(req.body?.reason).slice(0, 500) || d.cancel?.reason || "";
  if (reason.length < 5) return fail(res, 400, "INVALID", "Give a reason", { field: "reason" });
  const r = await publisher.cancel(d._id, { id: req.userId, kind: "admin" }, reason);
  const fresh = await EventDraft.findById(d._id);
  res.json({ draft: draftView(fresh, await liveEvent(fresh)), studentsNotified: r.notice ? r.notice.students : 0 });
}));

// ── Phase 3b admin: open refunds, disputes, the new-organizer cap ──────────
router.get("/admin/refunds", ...admin("events.review"), handle(async (req, res) => {
  const rows = await Registration.find({ "refund.status": "refund_pending" }).select("eventId refund.openedAt payment.amount").limit(5000).lean();
  const byEvent = new Map();
  for (const r of rows) {
    const k = String(r.eventId);
    const e = byEvent.get(k) || { eventId: k, open: 0, amount: 0, oldest: null };
    e.open++; e.amount += r.payment?.amount || 0;
    if (r.refund?.openedAt && (!e.oldest || r.refund.openedAt < e.oldest)) e.oldest = r.refund.openedAt;
    byEvent.set(k, e);
  }
  const evs = await Event.find({ _id: { $in: [...byEvent.keys()] } }).select("+ownerMeta title date refundContact cancelledAt").lean();
  const wss = await OrganizerWorkspace.find({ _id: { $in: evs.map((e) => e.ownerMeta?.workspaceId).filter(Boolean) } }).select("name").lean();
  const wsName = new Map(wss.map((w) => [String(w._id), w.name]));
  const items = evs.map((e) => ({ ...byEvent.get(String(e._id)), title: e.title, date: e.date || "", cancelledAt: e.cancelledAt || null, refundContact: e.refundContact || "", workspaceId: e.ownerMeta?.workspaceId ? String(e.ownerMeta.workspaceId) : null, workspace: wsName.get(String(e.ownerMeta?.workspaceId)) || "" }))
    .sort((a, b) => new Date(a.oldest || 0) - new Date(b.oldest || 0));
  res.json({ items, total: rows.length });
}));

async function disputeRow(d, { full = false } = {}) {
  const [reg, ev, ws, user] = await Promise.all([
    Registration.findById(d.registrationId).select("studentName university payment refund seats ticket").lean(),
    Event.findById(d.eventId).select("title date status fee refundContact").lean(),
    OrganizerWorkspace.findById(d.workspaceId).select("name status").lean(),
    full ? User.findById(d.userId).select("name email").lean() : null,
  ]);
  return {
    ...paidSvc.disputeView(d), decisionNote: d.decisionNote || "", paused: !!d.paused,
    event: ev ? { id: String(ev._id), title: ev.title, date: ev.date || "", status: ev.status, price: ev.fee?.amount || 0, refundContact: ev.refundContact || "" } : null,
    workspace: ws ? { id: String(ws._id), name: ws.name, status: ws.status } : null,
    student: { name: reg?.studentName || user?.name || "", university: reg?.university || "", ...(full ? { email: user?.email || "" } : {}) },
    payment: reg ? { status: reg.payment?.status, amount: reg.payment?.amount || 0, method: reg.payment?.method || "", transactionId: full ? reg.payment?.transactionId || "" : undefined, hasProof: !!reg.payment?.receiptId, refund: reg.refund?.status || "none" } : null,
    ...(full ? { upheldForWorkspace: await EventDispute.countDocuments({ workspaceId: d.workspaceId, status: "upheld" }) } : {}),
  };
}
router.get("/admin/disputes", ...admin("events.review"), handle(async (req, res) => {
  const st = ["open", "upheld", "rejected"].includes(str(req.query.status)) ? str(req.query.status) : "open";
  const list = await EventDispute.find({ status: st }).sort({ createdAt: st === "open" ? 1 : -1 }).limit(200).lean();
  res.json({ items: await Promise.all(list.map((d) => disputeRow(d))) });
}));
router.get("/admin/disputes/:id", ...admin("events.review"), handle(async (req, res) => {
  if (!isId(req.params.id)) return notFound(res);
  const d = await EventDispute.findById(req.params.id).lean();
  if (!d) return notFound(res);
  res.json({ dispute: await disputeRow(d, { full: true }) });
}));
// the only way a tdc admin sees a payment proof: from a dispute, logged twice (admin action log + organizer audit)
router.post("/admin/disputes/:id/proof-link", ...admin("events.review"), handle(async (req, res) => {
  if (!isId(req.params.id)) return notFound(res);
  const d = await EventDispute.findById(req.params.id).lean();
  if (!d) return notFound(res);
  const reg = await Registration.findById(d.registrationId).select("payment.receiptId").lean();
  if (!reg?.payment?.receiptId || !(await PaymentProof.exists({ _id: reg.payment.receiptId }))) return fail(res, 404, "NO_PROOF", "No screenshot for this payment (it may have been deleted 180 days after the event)");
  const link = paidSvc.proofLink(reg.payment.receiptId, req.userId);
  require("../services/adminActionLog").recordSafe({ admin: req.userId, action: "organizer.payment_proof.view", targetType: "EventDispute", targetId: String(d._id), reason: "dispute review" });
  await audit({ workspaceId: d.workspaceId, actorId: req.userId, actorKind: "admin", action: "payment.proof_viewed", eventId: d.eventId, meta: { registrationId: String(d.registrationId), disputeId: String(d._id) } });
  res.json({ url: `/api/organizer/proofs/${link.token}`, expiresAt: link.expiresAt });
}));
router.post("/admin/disputes/:id/decide", ...admin("events.review"), handle(async (req, res) => {
  if (!isId(req.params.id)) return notFound(res);
  const outcome = str(req.body?.outcome);
  if (!["upheld", "rejected"].includes(outcome)) return fail(res, 400, "INVALID", "outcome: upheld or rejected");
  const note = str(req.body?.note).slice(0, 1000);
  if (note.length < 5) return fail(res, 400, "INVALID", "Add a note (the student sees it)", { field: "note" });
  const pause = req.body?.pause === true && outcome === "upheld";
  const d = await EventDispute.findOneAndUpdate({ _id: req.params.id, status: "open" }, { $set: { status: outcome, decidedBy: req.userId, decidedAt: new Date(), decisionNote: note, paused: pause } }, { returnDocument: "after" });
  if (!d) {
    const cur = await EventDispute.findById(req.params.id).select("status").lean();
    return cur ? fail(res, 409, "DECIDED", `This dispute is already ${cur.status}`) : notFound(res);
  }
  if (pause) await OrganizerWorkspace.updateOne({ _id: d.workspaceId, status: "active" }, { $set: { status: "suspended", reason: `Paused after a dispute: ${note}`.slice(0, 500), reviewedBy: req.userId, reviewedAt: new Date() } });
  await audit({ workspaceId: d.workspaceId, actorId: req.userId, actorKind: "admin", action: "dispute.decided", eventId: d.eventId, note, meta: { disputeId: String(d._id), outcome, paused: pause } });
  if (pause) await audit({ workspaceId: d.workspaceId, actorId: req.userId, actorKind: "admin", action: "workspace.suspended", note: `dispute ${d._id}` });
  try {
    await require("../models/Notification").create({ recipient: d.userId, title: outcome === "upheld" ? "your report was upheld" : "your report was reviewed", description: note, type: "Event", mood: "urgent", metadata: { kind: "event_dispute", disputeId: String(d._id), eventId: String(d.eventId) } });
  } catch (e) { console.warn("[organizer] dispute notice:", e.message); }
  res.json({ dispute: await disputeRow(d.toObject ? d.toObject() : d, { full: true }) });
}));
router.post("/admin/workspaces/:id/paid-cap", ...admin("organizers.review"), handle(async (req, res) => {
  if (!isId(req.params.id)) return notFound(res);
  const lifted = req.body?.lifted === true;
  const reason = str(req.body?.reason).slice(0, 500);
  if (reason.length < 5) return fail(res, 400, "INVALID", "Give a reason (logged)", { field: "reason" });
  const ws = await OrganizerWorkspace.findOneAndUpdate({ _id: req.params.id }, { $set: { paidCap: { lifted, by: req.userId, at: new Date(), reason } } }, { returnDocument: "after" });
  if (!ws) return notFound(res);
  await audit({ workspaceId: ws._id, actorId: req.userId, actorKind: "admin", action: "paid_cap.changed", note: reason, meta: { lifted } });
  require("../services/adminActionLog").recordSafe({ admin: req.userId, action: lifted ? "organizer.paid_cap.lift" : "organizer.paid_cap.restore", targetType: "OrganizerWorkspace", targetId: String(ws._id), reason });
  res.json({ caps: await paidSvc.capsFor(ws._id) });
}));

// admin permissions (Phase A): checked inside each handler too (admin(...) above), the map tags them for the
// coverage test and the shadow / enforce modes
require("../middleware/adminAccess").applyPermissions(router, {
  "GET /admin/applications": "organizers.review",
  "GET /admin/applications/:id/documents/:documentId": "organizers.review",
  "POST /admin/applications/:id/decide": "organizers.review",
  "GET /admin/reviews": "events.review",
  "GET /admin/reviews/:id": "events.review",
  "POST /admin/reviews/:id/decide": "events.review",
  "POST /admin/reviews/:id/cancel": "events.review",
  "GET /admin/refunds": "events.review",
  "GET /admin/disputes": "events.review",
  "GET /admin/disputes/:id": "events.review",
  "POST /admin/disputes/:id/proof-link": "events.review",
  "POST /admin/disputes/:id/decide": "events.review",
  "POST /admin/workspaces/:id/paid-cap": "organizers.review",
}, "organizer.routes");

module.exports = router;
