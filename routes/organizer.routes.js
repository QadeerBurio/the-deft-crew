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
// ADMIN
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
const { audit, PublishError } = publisher;

const router = express.Router();
const FLAG = "eventCreatorV1";
const PARTNER_ROLES = ["brand", "employee", "organizer"];
const isId = (v) => /^[a-f0-9]{24}$/i.test(String(v || ""));
const str = (v) => (v == null ? "" : String(v)).trim();
const fail = (res, status, code, message, extra = {}) => res.status(status).json({ success: false, code, message, error: message, ...extra });
const notFound = (res) => fail(res, 404, "NOT_FOUND", "Not found");
const handle = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((err) => {
  if (err instanceof PublishError || err instanceof cover.CoverError) return fail(res, err.status, err.code, err.message);
  if (err?.code === 11000) return fail(res, 409, "DUPLICATE", "That already exists");
  if (err?.name === "ValidationError" || err?.name === "CastError") return fail(res, 400, "INVALID", "Check the details and try again");
  console.error("[organizer]", err?.message);
  return fail(res, 500, "SERVER_ERROR", "Something went wrong. Try again.");
});
const signedIn = (req) => !req.isGuest && req.user && isId(req.userId);
const flagOn = (req) => flags.isEnabled(FLAG, signedIn(req) ? { id: String(req.userId), role: req.userRole } : null);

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
    ...(owner ? { contact: { email: w.contact?.email || "", phone: w.contact?.phone || "" }, notificationPrefs: { reviewEmails: w.notificationPrefs?.reviewEmails !== false, registrationDigest: w.notificationPrefs?.registrationDigest !== false } } : {}),
    verification: { method: w.verification?.method, universityEmail: owner ? w.verification?.universityEmail || "" : undefined, documents: (w.verification?.documentIds || []).length },
    createdAt: w.createdAt, reviewedAt: w.reviewedAt || null,
  };
}

router.get("/me", ...partner, handle(async (req, res) => {
  const ms = await OrganizerMembership.find({ userId: req.userId }).lean();
  const wss = await OrganizerWorkspace.find({ _id: { $in: ms.map((m) => m.workspaceId) } }).lean();
  const byId = new Map(wss.map((w) => [String(w._id), w]));
  const memberships = ms.map((m) => ({ role: m.role, workspace: workspaceView(byId.get(String(m.workspaceId))) })).filter((m) => m.workspace);
  res.json({ memberships, canApply: !memberships.some((m) => m.workspace.status === "pending") && memberships.length < 5 });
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
  const doc = await OrganizerVerificationDocument.create({ userId: req.userId, workspaceId: ws._id, kind, fileName, mimeType: file.mimetype, size: file.size, sha256: crypto.createHash("sha256").update(file.buffer).digest("hex"), data: file.buffer });
  await OrganizerWorkspace.updateOne({ _id: ws._id }, { $push: { "verification.documentIds": doc._id } });
  res.status(201).json({ success: true, document: { id: String(doc._id), kind, fileName, mimeType: file.mimetype, size: file.size, uploadedAt: doc.createdAt } });
}));

// ── workspace (active membership + ownership) ──────────────────────────────
const member = [...partner, (req, res, next) => (async () => {
  if (!isId(req.params.wid)) return notFound(res);
  const m = await OrganizerMembership.findOne({ userId: req.userId, workspaceId: req.params.wid }).lean();
  if (!m || m.role !== "owner") return notFound(res);
  const ws = await OrganizerWorkspace.findById(req.params.wid);
  if (!ws || ws.status !== "active") return notFound(res);
  req.workspace = ws;
  next();
})().catch(() => fail(res, 500, "SERVER_ERROR", "Something went wrong. Try again."))];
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

router.get("/workspaces/:wid", ...member, (req, res) => res.json({ workspace: workspaceView(req.workspace) }));
router.put("/workspaces/:wid", ...member, handle(async (req, res) => {
  const b = req.body || {};
  const set = {};
  if (b.name !== undefined) { const n = str(b.name).slice(0, 120); if (n.length < 2) return fail(res, 400, "INVALID", "Add the organizer name", { field: "name" }); set.name = n; }
  if (b.city !== undefined) set.city = str(b.city).slice(0, 80);
  if (b.publicContact !== undefined) set.publicContact = str(b.publicContact).slice(0, 200);
  if (b.phone !== undefined) { const p = str(b.phone).replace(/[\s-]/g, ""); if (!validPhone(p)) return fail(res, 400, "INVALID", "Phone: 11 digits, starting with 0", { field: "phone" }); set["contact.phone"] = p; }
  if (b.notificationPrefs && typeof b.notificationPrefs === "object") {
    for (const k of ["reviewEmails", "registrationDigest"]) if (typeof b.notificationPrefs[k] === "boolean") set[`notificationPrefs.${k}`] = b.notificationPrefs[k];
  }
  await OrganizerWorkspace.updateOne({ _id: req.workspace._id }, { $set: set });
  // the organizer name on its live events follows the profile at the next publish (an admin reviews each publish)
  res.json({ workspace: workspaceView(await OrganizerWorkspace.findById(req.workspace._id).lean()) });
}));

const activityView = (a) => ({ action: a.action, at: a.at, actorKind: a.actorKind, draftId: a.draftId ? String(a.draftId) : null, eventId: a.eventId ? String(a.eventId) : null, note: a.actorKind === "admin" || a.action === "cancel.requested" ? a.note || "" : "" });
router.get("/workspaces/:wid/activity", ...member, handle(async (req, res) => {
  const rows = await OrganizerAuditLog.find({ workspaceId: req.workspace._id }).sort({ at: -1 }).limit(50).lean();
  res.json({ items: rows.map(activityView) });
}));

router.get("/workspaces/:wid/dashboard", ...member, handle(async (req, res) => {
  const drafts = await EventDraft.find({ workspaceId: req.workspace._id }).select("-revisions").lean();
  const eventIds = drafts.filter((d) => d.publishedEventId).map((d) => d.publishedEventId);
  const events = eventIds.length ? await Event.find({ _id: { $in: eventIds } }).select("title status registeredCount capacity viewCount startAt date").lean() : [];
  const now = Date.now();
  const live = events.filter((e) => e.status === "approved");
  const upcoming = live.filter((e) => !e.startAt || new Date(e.startAt).getTime() >= now).sort((a, b) => new Date(a.startAt || 0) - new Date(b.startAt || 0)).slice(0, 10)
    .map((e) => ({ eventId: String(e._id), draftId: String(drafts.find((d) => String(d.publishedEventId) === String(e._id))?._id || ""), title: e.title, date: e.date, startAt: e.startAt || null, seatsTaken: e.registeredCount || 0, seatsLeft: e.capacity == null ? null : Math.max(0, e.capacity - (e.registeredCount || 0)) }));
  const activity = await OrganizerAuditLog.find({ workspaceId: req.workspace._id }).sort({ at: -1 }).limit(10).lean();
  res.json({
    workspace: workspaceView(req.workspace),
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
router.post("/workspaces/:wid/uploads/cover", ...member, receive(uploadCover), handle(async (req, res) => {
  const file = req.file;
  if (!file) return fail(res, 400, "FILE_REQUIRED", "Choose an image", { field: "file" });
  if (!cover.MIME[file.mimetype] || !cover.looksLikeImage(file.buffer, file.mimetype)) return fail(res, 400, "INVALID_FILE_TYPE", "Upload a JPEG, PNG or WebP image", { field: "file" });
  const r = await cover.upload(file.buffer, String(req.workspace._id));
  if (!content.isOwnCover(r.url, String(req.workspace._id))) return fail(res, 502, "UPLOAD_FAILED", "The upload didn't work. Try again.");
  res.status(201).json({ success: true, url: r.url });
}));

router.get("/workspaces/:wid/events", ...member, handle(async (req, res) => {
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

router.post("/workspaces/:wid/events", ...member, handle(async (req, res) => {
  if ((await EventDraft.countDocuments({ workspaceId: req.workspace._id, status: "draft" })) >= 50) return fail(res, 429, "TOO_MANY_DRAFTS", "You have 50 drafts. Finish or reuse one first.");
  let aud;
  try { aud = await audienceFrom(req.body); } catch (e) { return fail(res, 400, "INVALID", e.message, { field: e.field }); }
  const c = content.cleanContent({ category: "General", ...(req.body || {}) }, {}, { workspaceId: String(req.workspace._id), audience: aud });
  if (c.errors.length) return fail(res, 400, "INVALID", c.errors[0], { errors: c.errors });
  const d = new EventDraft({ workspaceId: req.workspace._id, createdBy: req.userId, status: "draft", content: c.value, version: 1 });
  pushRevision(d, req.userId, "organizer", "created");
  await d.save();
  res.status(201).json({ draft: draftView(d) });
}));

router.get("/workspaces/:wid/events/:id", ...member, handle(async (req, res) => {
  const d = await ownDraft(req, res); if (!d) return;
  res.json({ draft: draftView(d, await liveEvent(d)) });
}));

router.put("/workspaces/:wid/events/:id", ...member, handle(async (req, res) => {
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
  const c = content.cleanContent(req.body || {}, before, { workspaceId: String(req.workspace._id), registeredCount: ev?.registeredCount || 0, audience: aud });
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

router.post("/workspaces/:wid/events/:id/submit", ...member, handle(async (req, res) => {
  const d = await ownDraft(req, res); if (!d) return;
  if (d.cancel?.status === "cancelled") return fail(res, 409, "CANCELLED", "This event was cancelled");
  if (d.status === "submitted") return res.json({ draft: draftView(d, await liveEvent(d)) });
  if (d.status === "approved" && d.publishedVersion === d.version) return fail(res, 409, "NO_CHANGES", "Nothing changed since it was published");
  const ev = await liveEvent(d);
  if (ev && ev.status === "cancelled") return fail(res, 409, "CANCELLED", "This event was cancelled");
  const errs = content.submitErrors(content.plain(d.content), { workspaceId: String(req.workspace._id), registeredCount: ev?.registeredCount || 0, published: !!ev });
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

router.post("/workspaces/:wid/events/:id/duplicate", ...member, handle(async (req, res) => {
  const d = await ownDraft(req, res); if (!d) return;
  const c = content.plain(d.content);
  const copy = new EventDraft({ workspaceId: req.workspace._id, createdBy: req.userId, status: "draft", content: { ...c, title: `${c.title || "Untitled"} (copy)`.slice(0, 120) }, version: 1, duplicatedFrom: d._id });
  pushRevision(copy, req.userId, "organizer", "duplicated");
  await copy.save();
  res.status(201).json({ draft: draftView(copy) });
}));

router.post("/workspaces/:wid/events/:id/cancel-request", ...member, handle(async (req, res) => {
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
router.post("/workspaces/:wid/events/:id/cancel-confirm", ...member, handle(async (req, res) => {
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
router.get("/workspaces/:wid/events/:id/registrations", ...member, handle(async (req, res) => {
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

router.get("/workspaces/:wid/events/:id/stats", ...member, handle(async (req, res) => {
  const d = await ownDraft(req, res); if (!d) return;
  const ev = await liveEvent(d);
  if (!ev) return res.json({ views: 0, saves: null, registrations: 0, seatsTaken: 0, seatsLeft: null, published: false });
  const registrations = await Registration.countDocuments({ eventId: d.publishedEventId });
  // saves: the app has no save button for events yet (SavedItem has no event kind), so there's nothing to count
  res.json({ views: ev.viewCount || 0, saves: null, savesNote: "students can't save events in the app yet", registrations, seatsTaken: ev.registeredCount || 0, seatsLeft: ev.capacity == null ? null : Math.max(0, ev.capacity - (ev.registeredCount || 0)), capacity: ev.capacity ?? null, status: ev.status, published: true });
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
  res.json({
    items: list.map((w) => {
      const o = owners.find((x) => String(x.workspaceId) === String(w._id));
      const u = o ? uById.get(String(o.userId)) : null;
      return {
        ...workspaceView(w),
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
    const deleteAfter = new Date(Date.now() + OrganizerVerificationDocument.RETENTION_DAYS * 86400e3);
    await OrganizerVerificationDocument.updateMany({ workspaceId: ws._id, deleteAfter: null }, { $set: { deleteAfter } });
  }
  await audit({ workspaceId: ws._id, actorId: req.userId, actorKind: "admin", action: to === "active" ? "application.approved" : to === "rejected" ? "application.rejected" : "workspace.suspended", note: reason });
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
}, "organizer.routes");

module.exports = router;
