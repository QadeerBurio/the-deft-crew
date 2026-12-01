// models/Admission.js — one admission call (feat/admissions, flag admissionsV1): a university's call for one intake,
// level and (optionally) programme. A new collection (additive).
//   one row = university + intake + call + level + programme (blank = the general call), and confirmed and estimated
//   rows are kept apart (isEstimate in the key), so next year's estimate and the confirmed call can both exist
//   opens / deadline   "YYYY-MM-DD" (a date, no time zone shift) or null; deadlineTime "HH:MM" in `timezone`
//   state              draft (not shown) | published (in the app) | archived (kept, not shown)
//   status (upcoming / open / closing soon / closed / expected) is never stored: services/admissions/status.js
// Changes to a published row go through the review queue (models/AdmissionChange.js).
const mongoose = require("mongoose");
const C = require("../config/admissions");

const testSchema = new mongoose.Schema({ test: { type: String, enum: C.TESTS, required: true }, min: { type: Number, required: true } }, { _id: false });
const cgpaSchema = new mongoose.Schema({
  min: { type: Number, required: true },
  scale: { type: Number, enum: C.CGPA_SCALES, default: 4 },
  appliesTo: { type: String, default: "all" }, // "all" or a country code ("PK": for students from Pakistan)
}, { _id: false });
const stepSchema = new mongoose.Schema({
  kind: { type: String, enum: C.STEP_KINDS, required: true },
  label: { type: String, default: "" },
  url: { type: String, default: "" },
  deadline: { type: String, default: null },
}, { _id: false });

const admissionSchema = new mongoose.Schema({
  university: { type: mongoose.Schema.Types.ObjectId, ref: "University", required: true },
  universityName: { type: String, required: true, trim: true },
  country: { type: String, required: true, uppercase: true, trim: true },
  city: { type: String, default: "", trim: true },
  intake: { type: String, required: true, match: /^\d{4}\/\d{2}$/ },
  call: { type: String, enum: C.CALLS, required: true },
  level: { type: String, enum: C.LEVELS, required: true },
  programme: { type: String, default: "", trim: true },
  programmeKey: { type: String, default: "" }, // programme, normalised (part of the duplicate key)
  opens: { type: String, default: null },
  deadline: { type: String, default: null },
  deadlineTime: { type: String, default: "" },
  timezone: { type: String, default: C.DEFAULT_TZ },
  fee: {
    none: { type: Boolean, default: false },
    amount: { type: Number, default: null },
    currency: { type: String, default: "" },
  },
  english: {
    tests: { type: [testSchema], default: [] },
    moiAccepted: { type: String, enum: C.MOI, default: "unknown" },
  },
  cgpa: { type: [cgpaSchema], default: [] },
  extraSteps: { type: [stepSchema], default: [] },
  documents: { type: [String], default: [] },
  applyUrl: { type: String, required: true },
  sourceUrl: { type: String, required: true },
  notes: { type: String, default: "" },
  lastVerifiedAt: { type: Date, default: null },
  verifiedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  isEstimate: { type: Boolean, default: false },
  estimatedFrom: { type: mongoose.Schema.Types.ObjectId, ref: "Admission", default: null },
  state: { type: String, enum: C.STATES, default: "draft", index: true },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  source: { type: String, enum: ["editor", "import", "estimate"], default: "editor" },
  publishedAt: { type: Date, default: null },
  publishedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
}, { timestamps: true });

admissionSchema.index({ university: 1, intake: 1, call: 1, level: 1, programmeKey: 1, isEstimate: 1 }, { unique: true });
admissionSchema.index({ state: 1, country: 1, deadline: 1 });

module.exports = mongoose.models.Admission || mongoose.model("Admission", admissionSchema);
