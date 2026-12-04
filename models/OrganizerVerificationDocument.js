// models/OrganizerVerificationDocument.js
// Event Creator Portal (Phase 1): the letter or ID card an organizer uploads instead of a university e-mail.
// PDF, JPEG, PNG or WebP, at most 5 MB. Private: the bytes are stored here (never on a public file host); only an admin
// with organizers.review opens them (GET /api/organizer/admin/applications/:id/documents/:documentId, logged).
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
}, { timestamps: true });

schema.statics.KINDS = KINDS;
module.exports = mongoose.models.OrganizerVerificationDocument || mongoose.model("OrganizerVerificationDocument", schema);
