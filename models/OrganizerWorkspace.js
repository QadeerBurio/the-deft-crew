// models/OrganizerWorkspace.js
// Event Creator Portal (Phase 1, flag eventCreatorV1): an organizer's workspace (a university society, a company or an
// independent organizer). One owner per workspace (models/OrganizerMembership.js). Created "pending" by an application;
// an admin with organizers.review approves (active) or rejects it, and can suspend it later.
// The verification is a university e-mail or an uploaded letter / ID card (models/OrganizerVerificationDocument.js),
// reviewed by an admin either way. Contact details are private (admins and the owner); the public contact is what the
// owner chooses to show (not shown to students in Phase 1).
const mongoose = require("mongoose");
const { ObjectId } = mongoose.Schema.Types;

const TYPES = ["university_society", "company", "independent"];
const STATUSES = ["pending", "active", "suspended", "rejected"];

const schema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 120 },
  type: { type: String, enum: TYPES, required: true },
  // a society's university, from the directory (services/universities.js); the name is kept for display
  universityId: { type: ObjectId, ref: "University", default: null },
  universityName: { type: String, default: "", maxlength: 200 },
  city: { type: String, default: "", trim: true, maxlength: 80 },
  contact: {
    email: { type: String, default: "", trim: true, lowercase: true, maxlength: 200 },
    phone: { type: String, default: "", trim: true, maxlength: 20 },
  },
  publicContact: { type: String, default: "", trim: true, maxlength: 200 },
  verification: {
    method: { type: String, enum: ["university_email", "document"], required: true },
    universityEmail: { type: String, default: "", trim: true, lowercase: true, maxlength: 200 },
    // true when the e-mail's domain is one of the university's own domains (a hint for the reviewer, not a decision)
    domainMatches: { type: Boolean, default: false },
    documentIds: [{ type: ObjectId }],
  },
  notificationPrefs: {
    reviewEmails: { type: Boolean, default: true },
    registrationDigest: { type: Boolean, default: true },
    // Phase 3a (eventTeamV1): the daily registration summary e-mail, opt-in (Settings)
    dailySummary: { type: Boolean, default: false },
  },
  status: { type: String, enum: STATUSES, default: "pending", index: true },
  // Phase 3b: the new-organizer cap on paid events (PKR 3,000 a ticket, 100 paid seats) until 3 completed events
  // with no upheld dispute; an admin can lift it (logged)
  paidCap: {
    lifted: { type: Boolean, default: false },
    by: { type: ObjectId, ref: "User", default: null },
    at: { type: Date, default: null },
    reason: { type: String, default: "", maxlength: 500 },
  },
  reason: { type: String, default: "", maxlength: 500 }, // the reviewer's reason (rejected / suspended)
  reviewedBy: { type: ObjectId, ref: "User", default: null },
  reviewedAt: { type: Date, default: null },
  createdBy: { type: ObjectId, ref: "User", required: true, index: true },
}, { timestamps: true });

schema.index({ status: 1, createdAt: -1 });

schema.statics.TYPES = TYPES;
schema.statics.STATUSES = STATUSES;
module.exports = mongoose.models.OrganizerWorkspace || mongoose.model("OrganizerWorkspace", schema);
