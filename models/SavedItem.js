// models/SavedItem.js
const mongoose = require('mongoose');

const savedSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    kind: { type: String, enum: ['scholarship', 'trip', 'confession', 'admission'], required: true }, // confession: P4b (confessionsV2); admission: feat/admissions
    refId: { type: mongoose.Schema.Types.ObjectId, required: true },
    deadline: { type: Date, default: null },
    // feat/admissions: deadline reminders already sent, "<deadline YYYY-MM-DD>:<days>" (a moved deadline re-arms them)
    remindersSent: { type: [String], default: [] },
  },
  { timestamps: true }
);

savedSchema.index({ user: 1, kind: 1, refId: 1 }, { unique: true });

module.exports = mongoose.model('SavedItem', savedSchema);