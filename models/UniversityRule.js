// models/UniversityRule.js (feat/university-rules): a feature switched off for the students of some universities.
//   target        { kind: "group" | "flag", key }: a feature group (utils/featureGroups.js) or one grantable flag
//   universities  approved directory rows (models/University.js); a student matches through the same resolver as
//                 events (services/events/audience.js: the id, merged rows followed, or an exact name / alias)
//   effect        "restrict" (phase 1); "allow" (on only for these universities) comes in phase 2
//   hideExisting  for groups with content (posts, listings): hide what these students made from everyone else while
//                 the rule is on. Nothing is deleted: removing the rule shows it again.
//   active        false once removed (kept for the history: who removed it, when, why)
// Decided in config/featureFlags.js / services/universityRules.js, after the kill switch and the account's own row.
const mongoose = require("mongoose");

const universityRuleSchema = new mongoose.Schema({
  target: {
    kind: { type: String, enum: ["group", "flag"], required: true },
    key: { type: String, required: true, trim: true },
  },
  universities: { type: [{ type: mongoose.Schema.Types.ObjectId, ref: "University" }], default: [] },
  effect: { type: String, enum: ["restrict", "allow"], default: "restrict" },
  hideExisting: { type: Boolean, default: true },
  reason: { type: String, required: true, trim: true, maxlength: 500 },
  setBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  setAt: { type: Date, default: Date.now },
  active: { type: Boolean, default: true },
  removedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  removedAt: { type: Date, default: null },
  removeReason: { type: String, default: "", trim: true, maxlength: 500 },
}, { timestamps: true });

universityRuleSchema.index({ active: 1 });

module.exports = mongoose.models.UniversityRule || mongoose.model("UniversityRule", universityRuleSchema);
