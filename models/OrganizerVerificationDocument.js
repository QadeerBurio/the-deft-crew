// models/OrganizerVerificationDocument.js
// Event Creator Portal (Phase 1): the letter or ID card an organizer uploads instead of a university e-mail.
// PDF, JPEG, PNG or WebP, at most 5 MB. Private: the bytes are stored here (never on a public file host); only an admin
// with organizers.review opens them (GET /api/organizer/admin/applications/:id/documents/:documentId, logged).
// Kept 90 days after the application decision (approve / reject), and at most 180 days after upload while the
// application is never decided (owner, 10 Dec 2026): deleteAfter is set at upload (upload + 180 days) and moved to
// decision + 90 days when the application is decided; a TTL index removes the document (MongoDB's TTL sweep runs about
// once a minute). backfillRetention() dates the documents uploaded before this rule (run once at start).
const mongoose = require("mongoose");
const { ObjectId } = mongoose.Schema.Types;

const KINDS = ["society_letter", "university_id_card", "company_letter", "other"];
const schema = new mongoose.Schema({
  userId: { type: ObjectId, ref: "User", required: true, index: true },
  workspaceId: { type: ObjectId, ref: "OrganizerWorkspace", required: true, index: true },
  kind: { type: String, enum: KINDS, required: true },
  fileName: { type: String, default: "", maxlength: 200 },
  mimeType: { type: String, enum: ["application/pdf", "image/jpeg", "image/png", "image/webp"], required: true },
  size: { type: Number, required: true, max: 5 * 1024 * 1024 },
  sha256: { type: String, default: "" },
  data: { type: Buffer, required: true, select: false },
  deleteAfter: { type: Date, default: null }, // upload + PENDING_DAYS, then decision + RETENTION_DAYS
  decidedAt: { type: Date, default: null }, // when the application was decided (approve / reject); null while pending
}, { timestamps: true });
schema.index({ deleteAfter: 1 }, { expireAfterSeconds: 0 });

schema.statics.KINDS = KINDS;
schema.statics.RETENTION_DAYS = 90;
schema.statics.PENDING_DAYS = 180;
schema.statics.pendingDeleteAfter = (uploadedAt = new Date()) => new Date(new Date(uploadedAt).getTime() + 180 * 86400e3);
/** Documents from before the 180-day rule: undecided ones get upload + 180 days (already past: removed at the next TTL
 * sweep), decided ones get their decidedAt (deleteAfter - 90 days) so a later decision doesn't move them. Idempotent. */
schema.statics.backfillRetention = async function backfillRetention() {
  let dated = 0, decided = 0;
  for (const d of await this.find({ deleteAfter: null }).select("_id createdAt").lean()) {
    const r = await this.updateOne({ _id: d._id, deleteAfter: null }, { $set: { deleteAfter: this.pendingDeleteAfter(d.createdAt || new Date()) } });
    dated += r.modifiedCount || 0;
  }
  for (const d of await this.find({ deleteAfter: { $ne: null }, decidedAt: null }).select("_id deleteAfter createdAt").lean()) {
    // before this rule a set deleteAfter meant "decided": decision + 90 days (an undecided one dated just above has
    // deleteAfter = upload + 180 days exactly: left pending)
    if (Math.abs(new Date(d.deleteAfter) - this.pendingDeleteAfter(d.createdAt)) < 1000) continue;
    const r = await this.updateOne({ _id: d._id, decidedAt: null }, { $set: { decidedAt: new Date(new Date(d.deleteAfter).getTime() - 90 * 86400e3) } });
    decided += r.modifiedCount || 0;
  }
  return { dated, decided };
};
module.exports = mongoose.models.OrganizerVerificationDocument || mongoose.model("OrganizerVerificationDocument", schema);
