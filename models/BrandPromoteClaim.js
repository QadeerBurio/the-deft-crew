// models/BrandPromoteClaim.js — one row per brand: when it last asked for a promotion (services/push/brandPromote.js).
// One request per brand per 14 days, claimed atomically (unique brand; lastAt compared and set in one update).
const mongoose = require("mongoose");

const schema = new mongoose.Schema({
  brand: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, unique: true },
  lastAt: { type: Date, default: null },
});

module.exports = mongoose.models.BrandPromoteClaim || mongoose.model("BrandPromoteClaim", schema);
