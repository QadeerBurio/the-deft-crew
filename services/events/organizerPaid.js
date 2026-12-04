// services/events/organizerPaid.js — Event Creator Phase 3b (flag eventPaidV1): paid organizer events.
// The organizer collects the money on their own JazzCash / Easypaisa / bank account and verifies each payment in the
// portal; tdc never holds money and charges no fee. This file holds the rules around that:
//   paidOn(user) / ownerPaidOn(workspaceId)  the flag (a paid draft needs it on for the workspace's owner)
//   capsFor(workspaceId)        the new-organizer cap: PKR 3,000 a ticket and 100 paid seats an event, until 3 completed
//                               events with no upheld dispute; an admin can lift it per workspace (logged by the route)
//   cleanPaid / paidSubmitErrors / paidEventFields   the draft's fee, accounts, refund policy and refund contact
//   storeProof / ownUnattachedProof / attachProof    the student's proof: private bytes (models/PaymentProof.js)
//   proofLink / readProofLink   a short-lived signed link (5 minutes) to open one proof; nothing else opens it
//   moveRetention(eventId, ev)  proofs are deleted 180 days after the event ends (moved when the time changes)
//   openRefunds(eventId)        a cancelled paid event: every paid (or paying) registration → refund_pending
//   selfCancelBlocked           a student can't delete a paid organizer registration (the money is with the organizer)
//   studentDispute / openDispute / disputeView        the student's report and the admin queue's rows
const crypto = require("crypto");
const { Event, Registration } = require("../../models/Event");
const EventDraft = require("../../models/EventDraft");
const OrganizerWorkspace = require("../../models/OrganizerWorkspace");
const OrganizerMembership = require("../../models/OrganizerMembership");
const PaymentProof = require("../../models/PaymentProof");
const EventDispute = require("../../models/EventDispute");
const flags = require("../../config/featureFlags");
const { validateAccounts, MAX_PKR } = require("./eventValidation");

const FLAG = "eventPaidV1";
const CAP = { maxPrice: 3000, maxSeats: 100, eventsNeeded: 3 };
const LINK_TTL_MS = 5 * 60 * 1000;
const PROOF_MIME = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "application/pdf": "pdf" };
const isId = (v) => /^[a-f0-9]{24}$/i.test(String(v || ""));
const str = (v) => (v == null ? "" : String(v)).trim();

const paidOn = (user) => !!user && flags.isEnabled(FLAG, { id: String(user.id || user._id), role: user.role });
async function ownerPaidOn(workspaceId) {
  const m = await OrganizerMembership.findOne({ workspaceId, role: "owner" }).select("userId").lean();
  if (!m) return false;
  const u = await require("../../models/User").findById(m.userId).select("role").lean();
  return !!u && paidOn({ id: m.userId, role: u.role });
}

// ── the new-organizer cap ───────────────────────────────────────────────────
async function capsFor(workspaceId, now = new Date()) {
  const ws = await OrganizerWorkspace.findById(workspaceId).select("paidCap").lean();
  const upheld = await EventDispute.countDocuments({ workspaceId, status: "upheld" });
  const drafts = await EventDraft.find({ workspaceId, publishedEventId: { $ne: null } }).select("publishedEventId cancel").lean();
  const ids = drafts.filter((d) => d.cancel?.status !== "cancelled").map((d) => d.publishedEventId);
  const completed = ids.length ? await Event.countDocuments({ _id: { $in: ids }, status: "approved", endAt: { $lt: now } }) : 0;
  const lifted = !!ws?.paidCap?.lifted;
  const capped = !lifted && (completed < CAP.eventsNeeded || upheld > 0);
  return { capped, lifted, completedEvents: completed, upheldDisputes: upheld, maxPrice: capped ? CAP.maxPrice : null, maxSeats: capped ? CAP.maxSeats : null, eventsNeeded: CAP.eventsNeeded };
}

// ── the draft's paid fields ─────────────────────────────────────────────────
const feeOf = (c) => Number(c?.fee?.amount || 0);
/**
 * A save's paid fields onto out. paid: { on, caps } (null / on false: free events only, as in Phase 1).
 * Returns the errors.
 */
function cleanPaid(input, out, existing, ctx = {}) {
  const errors = [];
  const has = (k) => Object.prototype.hasOwnProperty.call(input, k);
  const paid = ctx.paid;
  const wantsPaid = (has("fee") && Number(input.fee?.amount ?? input.fee) > 0) || (has("paymentAccounts") && Array.isArray(input.paymentAccounts) && input.paymentAccounts.length > 0);
  if (!paid?.on) {
    if (wantsPaid || (has("refundPolicy") && str(input.refundPolicy)) || (has("refundContact") && str(input.refundContact))) errors.push("Only free events can be created here (no fee, tickets, payment details or outside registration links)");
    return errors;
  }
  if (has("fee")) {
    const raw = input.fee === null || input.fee === "" ? 0 : typeof input.fee === "object" ? input.fee.amount : input.fee;
    const n = Number(raw ?? 0);
    if (!Number.isInteger(n) || n < 0 || n > MAX_PKR) errors.push("The ticket price must be a whole number of rupees (0 or more)");
    else if (paid.caps?.capped && n > CAP.maxPrice) errors.push(`New organizers can charge up to PKR ${CAP.maxPrice.toLocaleString("en-US")} a ticket`);
    else if (ctx.registeredCount > 0 && n !== feeOf(existing)) errors.push("The price can't change after students have registered");
    else out.fee = { amount: n, currency: "PKR" };
  }
  if (has("paymentAccounts")) {
    if (input.paymentAccounts == null) out.paymentAccounts = [];
    else {
      const r = validateAccounts(input.paymentAccounts);
      if (r.errors?.length) errors.push(...r.errors);
      else if ((r.value || []).length > 3) errors.push("At most 3 payment accounts");
      else out.paymentAccounts = r.value || [];
    }
  }
  if (has("refundPolicy")) {
    const t = String(input.refundPolicy ?? "").trim();
    if (t.length > 2000) errors.push("The refund policy can be at most 2000 characters");
    else out.refundPolicy = t;
  }
  if (has("refundContact")) {
    const t = str(input.refundContact);
    if (t.length > 200) errors.push("The refund contact can be at most 200 characters");
    else out.refundContact = t;
  }
  if (paid.caps?.capped && feeOf(out) > 0 && out.capacity != null && out.capacity > CAP.maxSeats) errors.push(`New organizers can sell up to ${CAP.maxSeats} paid seats an event`);
  return errors;
}

/** before review (and before publishing): a paid event's fields are complete and within the cap */
function paidSubmitErrors(c, ctx = {}) {
  const errors = [];
  if (feeOf(c) <= 0) return errors;
  const paid = ctx.paid;
  if (!paid?.on) return ["Paid events aren't open for your account yet: set the price to 0"];
  // the Organizer Agreement: only on the organizer's submit (ctx.paid.agreement); tdc's publish doesn't re-check it
  const agreementBlock = paid.agreement ? require("./organizerAgreement").submitError(paid.agreement) : null;
  if (agreementBlock) errors.push(agreementBlock);
  if (!(c.paymentAccounts || []).length) errors.push("Add where students pay you (JazzCash, Easypaisa or a bank account)");
  if (String(c.refundPolicy || "").trim().length < 30) errors.push("Write your refund policy (at least 30 characters): students read it before they pay");
  if (!str(c.refundContact)) errors.push("Add a refund contact (a phone number or e-mail students can reach about refunds)");
  if (paid.caps?.capped) {
    if (feeOf(c) > CAP.maxPrice) errors.push(`New organizers can charge up to PKR ${CAP.maxPrice.toLocaleString("en-US")} a ticket`);
    if (c.capacity == null) errors.push(`Set the number of seats (new organizers: up to ${CAP.maxSeats} paid seats)`);
    else if (c.capacity > CAP.maxSeats) errors.push(`New organizers can sell up to ${CAP.maxSeats} paid seats an event`);
  }
  return errors;
}

/** the Event fields a paid draft adds when it's published (free drafts: fee 0, no accounts, as before) */
function paidEventFields(c) {
  const amount = feeOf(c);
  return {
    fee: { amount, currency: "PKR" },
    paymentAccounts: amount > 0 ? (c.paymentAccounts || []) : [],
    refundPolicy: amount > 0 ? String(c.refundPolicy || "") : "",
    refundContact: amount > 0 ? str(c.refundContact) : "",
  };
}

// ── the private proof ───────────────────────────────────────────────────────
const looksLike = (buf, mime) => {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
  if (mime === "application/pdf") return buf.slice(0, 5).toString("latin1") === "%PDF-";
  if (mime === "image/jpeg") return buf[0] === 0xff && buf[1] === 0xd8;
  if (mime === "image/png") return buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (mime === "image/webp") return buf.slice(0, 4).toString("latin1") === "RIFF" && buf.slice(8, 12).toString("latin1") === "WEBP";
  return false;
};
/** → { proof } | { status, error } */
async function storeProof({ eventId, userId, file }) {
  const ev = await Event.findById(eventId).select("+ownerMeta status endAt startAt fee").lean();
  if (!ev || !ev.ownerMeta?.workspaceId || feeOf(ev) <= 0) return { status: 404, error: "Event not found" };
  if (!file) return { status: 400, error: "Choose a screenshot of your payment" };
  if (!PROOF_MIME[file.mimetype] || !looksLike(file.buffer, file.mimetype)) return { status: 400, error: "Upload a JPEG, PNG or WebP screenshot (or a PDF)" };
  const recent = await PaymentProof.countDocuments({ userId, eventId, createdAt: { $gte: new Date(Date.now() - 3600e3) } });
  if (recent >= 10) return { status: 429, error: "Too many uploads. Try again later." };
  const proof = await PaymentProof.create({ userId, eventId, mimeType: file.mimetype, size: file.size, sha256: crypto.createHash("sha256").update(file.buffer).digest("hex"), data: file.buffer, deleteAfter: PaymentProof.deleteAfterFor(ev) });
  return { proof };
}
async function ownUnattachedProof(id, userId, eventId) {
  if (!isId(id)) return null;
  const p = await PaymentProof.findOne({ _id: id, userId, eventId, registrationId: null }).select("_id").lean();
  return p ? p._id : null;
}
async function attachProof(proofId, registrationId) {
  try { await PaymentProof.updateOne({ _id: proofId, registrationId: null }, { $set: { registrationId } }); } catch (e) { console.warn("[paid] attach proof:", e.message); }
}
async function moveRetention(eventId, ev) {
  try { await PaymentProof.updateMany({ eventId }, { $set: { deleteAfter: PaymentProof.deleteAfterFor(ev) } }); } catch (e) { console.warn("[paid] proof retention:", e.message); }
}

// a signed link: proof id, viewer, expiry; HMAC with the server's secret. Opened by GET /api/organizer/proofs/:token
const secret = () => process.env.PROOF_LINK_SECRET || process.env.JWT_SECRET || "dev-proof-secret";
const b64 = (s) => Buffer.from(s).toString("base64url");
function proofLink(proofId, viewerId, now = Date.now()) {
  const exp = now + LINK_TTL_MS;
  const body = b64(JSON.stringify({ p: String(proofId), v: String(viewerId), e: exp }));
  const sig = crypto.createHmac("sha256", secret()).update(body).digest("base64url");
  return { token: `${body}.${sig}`, expiresAt: new Date(exp) };
}
/** → { proofId, viewerId } | null (forged, broken or expired) */
function readProofLink(token, now = Date.now()) {
  const [body, sig] = String(token || "").split(".");
  if (!body || !sig) return null;
  const want = crypto.createHmac("sha256", secret()).update(body).digest("base64url");
  const a = Buffer.from(sig); const b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let p;
  try { p = JSON.parse(Buffer.from(body, "base64url").toString("utf8")); } catch { return null; }
  if (!p || !isId(p.p) || typeof p.e !== "number" || p.e < now) return null;
  return { proofId: p.p, viewerId: p.v };
}

// ── refunds after a cancellation ────────────────────────────────────────────
/** every registration that paid (or sent a payment that's still pending) → refund_pending; → how many */
async function openRefunds(eventId, now = new Date()) {
  const r = await Registration.updateMany(
    { eventId, "payment.status": { $in: ["verified", "pending"] }, "refund.status": { $nin: ["refund_pending", "refunded"] } },
    { $set: { "refund.status": "refund_pending", "refund.openedAt": now } },
  );
  return r.modifiedCount || 0;
}
async function selfCancelBlocked(eventId, userId) {
  if (!isId(eventId)) return null;
  const reg = await Registration.findOne({ eventId, userId }).select("payment.status").lean();
  if (!reg || !["pending", "verified"].includes(reg.payment?.status)) return null;
  const ev = await Event.findById(eventId).select("+ownerMeta refundContact").lean();
  if (!ev?.ownerMeta?.workspaceId) return null;
  return { message: `You paid the organizer for this event. Ask them about a refund${ev.refundContact ? `: ${ev.refundContact}` : ""}.`, refundContact: ev.refundContact || "" };
}

// ── disputes ────────────────────────────────────────────────────────────────
const disputeView = (d) => d && ({ id: String(d._id), reason: d.reason, reasonLabel: EventDispute.REASON_LABEL[d.reason], details: d.details || "", status: d.status, createdAt: d.createdAt, decidedAt: d.decidedAt || null, decisionNote: d.status === "open" ? "" : d.decisionNote || "" });
async function eligible(registrationId, userId, role) {
  if (!isId(registrationId)) return { status: 404, error: "Registration not found" };
  if (!paidOn({ id: userId, role: role || "student" })) return { status: 404, error: "Not found" };
  const reg = await Registration.findOne({ _id: registrationId, userId }).select("eventId payment.status refund").lean();
  if (!reg) return { status: 404, error: "Registration not found" };
  const ev = await Event.findById(reg.eventId).select("+ownerMeta title").lean();
  if (!ev?.ownerMeta?.workspaceId || !reg.payment || reg.payment.status === "not_required") return { status: 404, error: "You can report a problem with a paid organizer event only" };
  return { reg, ev };
}
async function studentDispute(registrationId, userId, role) {
  const e = await eligible(registrationId, userId, role);
  if (e.status) return e;
  const d = await EventDispute.findOne({ registrationId }).sort({ createdAt: -1 }).lean();
  return { dispute: disputeView(d), refund: { status: e.reg.refund?.status || "none" }, reasons: EventDispute.REASONS.map((k) => ({ key: k, label: EventDispute.REASON_LABEL[k] })) };
}
async function openDispute({ registrationId, userId, role, reason, details }) {
  const e = await eligible(registrationId, userId, role);
  if (e.status) return e;
  const why = str(reason);
  if (!EventDispute.REASONS.includes(why)) return { status: 400, error: "Choose what went wrong" };
  const text = String(details ?? "").trim().slice(0, 1000);
  if (why === "other" && text.length < 10) return { status: 400, error: "Tell us what happened (at least 10 characters)" };
  try {
    const d = await EventDispute.create({ registrationId, eventId: e.ev._id, workspaceId: e.ev.ownerMeta.workspaceId, userId, reason: why, details: text });
    await require("./organizerPublish").audit({ workspaceId: e.ev.ownerMeta.workspaceId, actorId: userId, actorKind: "student", action: "dispute.opened", eventId: e.ev._id, meta: { disputeId: String(d._id), reason: why } });
    return { dispute: disputeView(d) };
  } catch (err) {
    if (err?.code === 11000) return { status: 409, error: "You already reported this. tdc is looking into it.", code: "ALREADY_OPEN" };
    throw err;
  }
}

module.exports = {
  FLAG, CAP, LINK_TTL_MS, PROOF_MIME, paidOn, ownerPaidOn, capsFor, cleanPaid, paidSubmitErrors, paidEventFields, feeOf,
  storeProof, ownUnattachedProof, attachProof, moveRetention, proofLink, readProofLink, openRefunds, selfCancelBlocked,
  studentDispute, openDispute, disputeView,
};
