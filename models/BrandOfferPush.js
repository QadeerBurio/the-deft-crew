// models/BrandOfferPush.js — the new-offer push, once per brand per 7 days (services/engagement/newOfferPush.js).
//   lastAt      when the brand's last new-offer push went out (a 7-day window starts here)
//   lastOffer   the offer it was about
//   approvalAt  when a push went out because an admin approved the brand (that happens once per brand)
// One row per brand; counts and dates only.
const mongoose = require("mongoose");

const schema = new mongoose.Schema(
  {
    brand: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, unique: true },
    lastAt: { type: Date, default: null },
    lastOffer: { type: mongoose.Schema.Types.ObjectId, ref: "Offer", default: null },
    approvalAt: { type: Date, default: null },
  },
  { timestamps: true }
);

module.exports = mongoose.models.BrandOfferPush || mongoose.model("BrandOfferPush", schema);
