// models/MetaSheetAb.js
// The Meta consent sheet A/B test (feat/meta-sheet-ab): one row per student who was shown the sheet while in the test
// (POST /api/app/meta-sheet, routes/appFlags.routes.js). The row keeps the account (only to count each student once),
// the group, when it was shown and the first answer. Admins only ever see counts per group (GET
// /api/app/meta-sheet/results): never an id, a name or a time per student. Nothing here goes to Meta.
const mongoose = require("mongoose");

const schema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  group: { type: String, enum: ["A", "B"], required: true },
  shownAt: { type: Date, default: Date.now },
  answer: { type: String, enum: ["yes", "not_now", null], default: null },
  answeredAt: { type: Date, default: null },
});
schema.index({ user: 1 }, { unique: true });
schema.index({ group: 1, answer: 1 });

module.exports = mongoose.models.MetaSheetAb || mongoose.model("MetaSheetAb", schema);
