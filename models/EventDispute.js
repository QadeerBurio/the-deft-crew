// models/EventDispute.js — Event Creator Phase 3b (flag eventPaidV1): a student's report about a paid organizer event
// (not refunded, the event didn't happen, wrong charge, other). One open dispute per registration. tdc admins decide:
// upheld counts against the organizer (the new-organizer cap stays on; an admin can pause the workspace), rejected
// doesn't. Kept with the registration's ids only (the student's details are read live).
const mongoose = require("mongoose");
const { ObjectId } = mongoose.Schema.Types;

const REASONS = ["not_refunded", "event_didnt_happen", "wrong_charge", "other"];
const schema = new mongoose.Schema({
  registrationId: { type: ObjectId, ref: "Registration", required: true, index: true },
  eventId: { type: ObjectId, ref: "Event", required: true },
  workspaceId: { type: ObjectId, ref: "OrganizerWorkspace", required: true, index: true },
  userId: { type: ObjectId, ref: "User", required: true },
  reason: { type: String, enum: REASONS, required: true },
  details: { type: String, default: "", maxlength: 1000 },
  status: { type: String, enum: ["open", "upheld", "rejected"], default: "open", index: true },
  decidedBy: { type: ObjectId, ref: "User", default: null },
  decidedAt: { type: Date, default: null },
  decisionNote: { type: String, default: "", maxlength: 1000 },
  paused: { type: Boolean, default: false }, // the admin paused the workspace with this decision
}, { timestamps: true });
// one open dispute per registration (a decided one can be followed by a new report)
schema.index({ registrationId: 1 }, { unique: true, partialFilterExpression: { status: "open" }, name: "one_open_per_registration" });
schema.index({ status: 1, createdAt: 1 });

schema.statics.REASONS = REASONS;
schema.statics.REASON_LABEL = { not_refunded: "not refunded", event_didnt_happen: "the event didn't happen", wrong_charge: "wrong charge", other: "other" };
module.exports = mongoose.models.EventDispute || mongoose.model("EventDispute", schema);
