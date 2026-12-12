// models/ResumeSpellCache.js
// coach v3 round 2 (owner, 13 Dec): the AI spelling check of a resume text, cached by the text's sha256 so the chat's
// score, GET /api/resume/ai/quality and the builder all use the same result (services/resumeCoach.js spelling). Only
// the misspelled words and their suggestions are kept, never the text. Rows remove themselves after 30 days.
const mongoose = require("mongoose");

const schema = new mongoose.Schema(
  {
    key: { type: String, required: true, maxlength: 64 }, // sha256 hex of the checked text
    words: [{ _id: false, word: { type: String, maxlength: 40 }, suggestion: { type: String, maxlength: 40 } }],
    at: { type: Date, default: () => new Date() },
  },
  { timestamps: false }
);
schema.index({ key: 1 }, { unique: true });
schema.index({ at: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60 });

module.exports = mongoose.models.ResumeSpellCache || mongoose.model("ResumeSpellCache", schema);
