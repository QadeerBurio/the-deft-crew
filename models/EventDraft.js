// models/EventDraft.js
// Event Creator Portal (Phase 1, flag eventCreatorV1): an organizer's event before (and while) it is live. Private:
// never in the Events feed, never readable by students or guests; only the workspace's owner (routes/organizer.routes.js)
// and admins with events.review see it.
//   status   draft → submitted → approved | changes_requested (→ edited → submitted again …)
//   content  the event as the organizer wrote it (free, public events only: no fee, tiers or payment accounts)
//   publishedEventId  the ONE Event this draft publishes into (services/events/organizerPublish.js). Reserved before the
//            Event is written, so a retried publish updates the same Event and never makes a second one.
//   publishedContent  what students see now: stays live while an edit is under review
//   revisions  each save / submit / decision, newest last (capped), with the fields that changed
const mongoose = require("mongoose");
const { ObjectId } = mongoose.Schema.Types;

const STATUSES = ["draft", "submitted", "changes_requested", "approved"];

const QuestionSchema = new mongoose.Schema({
  key: { type: String, required: true, maxlength: 40 },
  label: { type: String, default: "", maxlength: 80 },
  type: { type: String, required: true },
  required: { type: Boolean, default: false },
  options: [{ type: String, maxlength: 60 }],
  helpText: { type: String, default: "", maxlength: 200 },
}, { _id: false });

const ContentSchema = new mongoose.Schema({
  category: { type: String, default: "General", maxlength: 60 }, // a template name (config/eventCategories.js)
  title: { type: String, default: "", trim: true, maxlength: 120 },
  description: { type: String, default: "", maxlength: 5000 },
  image: { type: String, default: "", maxlength: 500 }, // the organizer-scoped Cloudinary upload
  venue: { type: String, default: "", trim: true, maxlength: 200 },
  onlineLink: { type: String, default: "", trim: true, maxlength: 500 },
  city: { type: String, default: "", trim: true, maxlength: 80 },
  startAt: { type: Date, default: null },
  endAt: { type: Date, default: null },
  registrationCloses: { type: Date, default: null },
  capacity: { type: Number, default: null, min: 1 },
  questions: { type: [QuestionSchema], default: [] },
  details: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
  // Phase 2: who sees it (services/events/audience.js): public, or one directory university (My Campus)
  audience: { type: String, enum: ["public", "university"], default: "public" },
  audienceUniversity: { type: mongoose.Schema.Types.ObjectId, ref: "University", default: null },
  audienceUniversityName: { type: String, default: "", trim: true, maxlength: 200 },
  // Phase 3b (eventPaidV1): a paid event. The organizer's own accounts (never public: GET /api/events/:id/payment-info),
  // the refund policy students read before paying, and where students ask for a refund
  fee: { amount: { type: Number, default: 0, min: 0 }, currency: { type: String, default: "PKR" } },
  paymentAccounts: { type: [mongoose.Schema.Types.Mixed], default: [] },
  refundPolicy: { type: String, default: "", maxlength: 2000 },
  refundContact: { type: String, default: "", trim: true, maxlength: 200 },
}, { _id: false, minimize: false });

const RevisionSchema = new mongoose.Schema({
  n: { type: Number, required: true },
  at: { type: Date, required: true },
  by: { type: ObjectId, ref: "User", required: true },
  byKind: { type: String, enum: ["organizer", "admin"], required: true },
  action: { type: String, required: true, maxlength: 40 }, // created, saved, submitted, approved, changes_requested, ...
  changed: [{ type: String, maxlength: 40 }],
  note: { type: String, default: "", maxlength: 1000 },
}, { _id: false });

const schema = new mongoose.Schema({
  workspaceId: { type: ObjectId, ref: "OrganizerWorkspace", required: true, index: true },
  createdBy: { type: ObjectId, ref: "User", required: true },
  status: { type: String, enum: STATUSES, default: "draft", index: true },
  content: { type: ContentSchema, default: () => ({}) },
  version: { type: Number, default: 1 }, // +1 on every saved change
  submittedAt: { type: Date, default: null },
  submittedVersion: { type: Number, default: null },
  // what the reviewer said last (the inbox shows it), and the checklist they ticked
  reviewerNotes: { type: String, default: "", maxlength: 2000 },
  reviewChecklist: { type: mongoose.Schema.Types.Mixed, default: null },
  reviewedBy: { type: ObjectId, ref: "User", default: null },
  reviewedAt: { type: Date, default: null },
  // the submitted edit of a live event: which sensitive fields changed (time, venue, capacity, questions)
  sensitiveChanges: [{ type: String, maxlength: 40 }],
  publishedEventId: { type: ObjectId, ref: "Event", default: null },
  publishedVersion: { type: Number, default: null },
  publishedAt: { type: Date, default: null },
  publishedContent: { type: ContentSchema, default: null },
  cancel: {
    status: { type: String, enum: ["none", "requested", "cancelled"], default: "none" },
    reason: { type: String, default: "", maxlength: 500 },
    requestedAt: { type: Date, default: null },
    requestedBy: { type: ObjectId, ref: "User", default: null },
    cancelledAt: { type: Date, default: null },
    cancelledBy: { type: ObjectId, ref: "User", default: null },
  },
  duplicatedFrom: { type: ObjectId, default: null },
  revisions: { type: [RevisionSchema], default: [] },
}, { timestamps: true, minimize: false });

schema.index({ workspaceId: 1, updatedAt: -1 });
schema.index({ status: 1, submittedAt: 1 });
schema.index({ publishedEventId: 1 }, { unique: true, partialFilterExpression: { publishedEventId: { $type: "objectId" } } });

schema.statics.STATUSES = STATUSES;
module.exports = mongoose.models.EventDraft || mongoose.model("EventDraft", schema);
