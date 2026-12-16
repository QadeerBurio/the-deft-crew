// models/AccountAppeal.js
// feat/account-suspension: a suspended account's appeal (POST /api/account/appeal), reviewed by an admin with
// students.suspend on the Suspended accounts page (lift: the suspension ends now · keep: it stays, with a reply).
// One open appeal per account at a time (partial unique index + a check in the route).
const mongoose = require("mongoose");

const accountAppealSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    role: { type: String, maxlength: 20 },
    // which suspension it is about (User.suspension.at when sent; null for one from the older report flows)
    suspensionAt: { type: Date, default: null },
    text: { type: String, required: true, maxlength: 1000 },
    status: { type: String, enum: ["open", "lifted", "kept"], default: "open" },
    reply: { type: String, maxlength: 1000, default: "" },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    reviewedAt: { type: Date, default: null },
  },
  { timestamps: true }
);
accountAppealSchema.index({ user: 1 }, { unique: true, partialFilterExpression: { status: "open" } });
accountAppealSchema.index({ status: 1, createdAt: -1 });
accountAppealSchema.index({ user: 1, createdAt: -1 });

module.exports = mongoose.model("AccountAppeal", accountAppealSchema);
