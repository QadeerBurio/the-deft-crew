// models/OrganizerAuditLog.js
// Event Creator Portal (Phase 1): one row per application decision, submission, review decision, publish and cancel.
// Append-only (the hooks refuse updates and deletes). No personal data: ids, actions, statuses and short notes only.
// The owner sees their own workspace's rows as "recent activity"; admins see all of them.
const mongoose = require("mongoose");
const { ObjectId } = mongoose.Schema.Types;

const ACTIONS = [
  "application.submitted", "application.approved", "application.rejected", "workspace.suspended",
  "draft.submitted", "draft.changes_requested", "draft.approved", "event.published", "event.republished",
  "cancel.requested", "event.cancelled", "event.students_notified",
  // Phase 3a (eventTeamV1): the team, check-in and export
  "team.invited", "team.invite_revoked", "team.joined", "team.role_changed", "team.removed",
  "checkin.undone", "checkin.override", "registrations.exported",
  // Phase 3b (eventPaidV1): payments, refunds, the new-organizer cap, disputes
  "payment.verified", "payment.rejected", "payment.proof_viewed", "refund.marked", "refunds.opened",
  "agreement.accepted", // the Organizer Agreement (services/events/organizerAgreement.js)
  "paid_cap.changed", "dispute.opened", "dispute.decided",
];
const schema = new mongoose.Schema({
  workspaceId: { type: ObjectId, ref: "OrganizerWorkspace", required: true },
  actorId: { type: ObjectId, ref: "User", required: true },
  actorKind: { type: String, enum: ["organizer", "admin", "student"], required: true }, // student: Phase 3b disputes
  action: { type: String, enum: ACTIONS, required: true },
  draftId: { type: ObjectId, default: null },
  eventId: { type: ObjectId, default: null },
  note: { type: String, default: "", maxlength: 500 },
  meta: { type: mongoose.Schema.Types.Mixed, default: null },
  at: { type: Date, required: true, default: () => new Date() },
}, { timestamps: false, minimize: false });
schema.index({ workspaceId: 1, at: -1 });
schema.index({ action: 1, at: -1 });

const refuse = function () { throw new Error("OrganizerAuditLog is append-only"); };
for (const op of ["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete", "findOneAndReplace"]) {
  schema.pre(op, { document: false, query: true }, refuse);
}
schema.pre(["updateOne", "deleteOne"], { document: true, query: false }, refuse);
schema.pre("save", function () { if (!this.isNew) throw new Error("OrganizerAuditLog is append-only"); });

schema.statics.ACTIONS = ACTIONS;
module.exports = mongoose.models.OrganizerAuditLog || mongoose.model("OrganizerAuditLog", schema);
