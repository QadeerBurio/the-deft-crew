// models/UniversityChangeRequest.js (feat/university-rules): a student's change of university while a university rule
// applies to the old or the new one waits for an admin (owner, 17 Dec 2026). Signup is never held.
//   from / to   directory rows (to: an approved row); fromName / toName as shown then
//   status      pending | approved (the change is made then) | declined
const mongoose = require("mongoose");

const universityChangeRequestSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
  from: { type: mongoose.Schema.Types.ObjectId, ref: "University", default: null },
  fromName: { type: String, default: "", trim: true },
  to: { type: mongoose.Schema.Types.ObjectId, ref: "University", required: true },
  toName: { type: String, default: "", trim: true },
  via: { type: String, default: "", trim: true }, // "profile" | "audience-prompt"
  status: { type: String, enum: ["pending", "approved", "declined"], default: "pending", index: true },
  decidedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  decidedAt: { type: Date, default: null },
  reason: { type: String, default: "", trim: true, maxlength: 500 },
}, { timestamps: true });

module.exports = mongoose.models.UniversityChangeRequest || mongoose.model("UniversityChangeRequest", universityChangeRequestSchema);
