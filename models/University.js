// models/University.js — the one list of universities for signup, student verification, profiles, admin lists,
// filters and metrics (feat/universities). Additive: entries made before this have only `name` (made by signup
// from whatever was typed) and no `status`; they are "unmatched" until an admin matches, merges or approves them.
//   status   approved (searchable) | pending (a student's request) | hidden (not offered: merged, rejected, closed)
//            missing = an old signup entry, unmatched
//   key      the name normalised for matching (lower case, "&" = "and", no punctuation / "the" / campus words)
//   country  ISO code; blank = Pakistan. officialDomains: its own web domains (admissions links, feat/admissions)
//   type     university | college | school; blank = not set (feat/university-type: set by an admin, or by
//            scripts/university-type-apply.js on blank entries only). "sector" is a separate, older field.
//   source   seed (HEC list, scripts/seed-universities.js) | admin | student (a request) | signup (old entries)
// Students point at it with User.university (+ User.universityName, the name shown). Matching never reads it.
const mongoose = require("mongoose");

const universitySchema = new mongoose.Schema({
  name: { type: String, required: true, unique: true, trim: true },
  shortName: { type: String, default: "", trim: true },
  city: { type: String, default: "", trim: true },
  province: { type: String, default: "", trim: true },
  // feat/admissions (additive): blank = Pakistan (every entry before this). Signup, a student's university and the
  // app / portal dropdowns list Pakistan only; foreign universities are for the admissions tracker.
  country: { type: String, default: "", uppercase: true, trim: true },
  // the university's own web domains (e.g. "unibo.it"): admissions links must be on one of them (or a government one)
  officialDomains: { type: [String], default: [] },
  sector: { type: String, default: "", trim: true },
  // feat/university-type (additive): blank = not set (every entry before this)
  type: { type: String, enum: ["", "university", "college", "school"], default: "" },
  aliases: { type: [String], default: [] },
  key: { type: String, default: "", index: true },
  status: { type: String, enum: ["approved", "pending", "hidden"] },
  source: { type: String, enum: ["seed", "admin", "student", "signup"] },
  requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  rejectReason: { type: String, default: "", trim: true },
  mergedInto: { type: mongoose.Schema.Types.ObjectId, ref: "University", default: null },
  studentCount: { type: Number, default: 0 },
  hec: {
    page: { type: String, default: "" },
    discipline: { type: String, default: "" },
    charteredBy: { type: String, default: "" },
  },
}, { timestamps: true });

universitySchema.index({ status: 1, name: 1 });

universitySchema.statics.TYPES = ["university", "college", "school"];

module.exports = mongoose.models.University || mongoose.model("University", universitySchema);
