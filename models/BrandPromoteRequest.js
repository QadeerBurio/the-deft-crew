// models/BrandPromoteRequest.js — "promote my offer" (push targeting phase 3, flag brandPromoteV1, per brand).
// A brand asks for a push about one of its active offers to students in some cities and / or universities on a date;
// a super admin approves (it becomes a normal PushCampaign, source "brand_request"), edits or declines it (a reason).
// Status: pending → approved (campaign set) | declined (declineReason) | cancelled (by the brand, while pending).
// No student is ever stored here: the audience is cities and university ids; counts only.
const mongoose = require("mongoose");
const id = mongoose.Schema.Types.ObjectId;

const schema = new mongoose.Schema(
  {
    brand: { type: id, ref: "User", required: true, index: true },
    offer: { type: id, ref: "Offer", required: true },
    cities: { type: [String], default: [] },
    universityIds: { type: [id], default: [] },
    date: { type: String, required: true }, // YYYY-MM-DD, Karachi: the day the brand wants it sent
    status: { type: String, enum: ["pending", "approved", "declined", "cancelled"], default: "pending", index: true },
    title: { type: String, default: "", maxlength: 65 }, // the fixed template; an admin may edit it
    body: { type: String, default: "", maxlength: 178 },
    reachableAtRequest: { type: Number, default: null },
    declineReason: { type: String, default: "", maxlength: 300 },
    decidedBy: { type: id, ref: "User", default: null },
    decidedAt: { type: Date, default: null },
    editedBy: { type: id, ref: "User", default: null },
    campaign: { type: id, ref: "PushCampaign", default: null },
  },
  { timestamps: true }
);

module.exports = mongoose.models.BrandPromoteRequest || mongoose.model("BrandPromoteRequest", schema);
