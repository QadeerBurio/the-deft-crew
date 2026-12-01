// models/AdmissionChange.js — the review queue for published admissions (feat/admissions). A new collection.
// An edit to a published row is never applied directly: it is stored here (the fields that change, old and new) and
// applied only when an admin with admissions.review approves it. Drafts (new rows, imports, estimates) are reviewed by
// publishing them; they aren't stored here.
//   source   editor (an admin's edit) | checker (later phase: an official page changed; never applied on its own)
const mongoose = require("mongoose");

const admissionChangeSchema = new mongoose.Schema({
  admission: { type: mongoose.Schema.Types.ObjectId, ref: "Admission", required: true, index: true },
  changes: { type: mongoose.Schema.Types.Mixed, default: {} }, // { field: { from, to } }
  source: { type: String, enum: ["editor", "checker"], default: "editor" },
  note: { type: String, default: "" },
  proposedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  status: { type: String, enum: ["pending", "approved", "rejected", "superseded"], default: "pending", index: true },
  reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  reviewedAt: { type: Date, default: null },
  reviewNote: { type: String, default: "" },
}, { timestamps: true });

module.exports = mongoose.models.AdmissionChange || mongoose.model("AdmissionChange", admissionChangeSchema);
