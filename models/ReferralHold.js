// models/ReferralHold.js — a referral whose points were held back (fix/invite-links): the referrer already had
// REFERRAL_DAILY_CAP (default 20) referrals credited that day (Karachi), so this one waits for an admin.
// One per new student (referee). status: held → released (paid in full by the admin) or dismissed (never paid).
const mongoose = require("mongoose");

const referralHoldSchema = new mongoose.Schema(
  {
    referrer: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    referee: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, unique: true },
    day: { type: String, required: true }, // Karachi day "YYYY-MM-DD" the cap was reached
    reason: { type: String, enum: ["daily_cap"], default: "daily_cap" },
    creditedThatDay: { type: Number, default: 0 }, // referrals already credited that day when this one came
    status: { type: String, enum: ["held", "released", "dismissed"], default: "held", index: true },
    decidedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    decidedAt: { type: Date, default: null },
    note: { type: String, default: "" },
  },
  { timestamps: true }
);
referralHoldSchema.index({ referrer: 1, day: 1 });

module.exports = mongoose.models.ReferralHold || mongoose.model("ReferralHold", referralHoldSchema);
