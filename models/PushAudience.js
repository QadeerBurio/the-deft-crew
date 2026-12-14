// models/PushAudience.js — push targeting (flag pushTargeting): a saved audience an admin can reuse.
// filters: services/push/audience.clean's shape (checked before saving). Created / edited only through
// routes/adminPush.routes.js; every change is recorded (domain event push.audience.*).
const mongoose = require("mongoose");

const schema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 80 },
  filters: { type: mongoose.Schema.Types.Mixed, default: {} },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
}, { timestamps: true, minimize: false });

schema.index({ createdAt: -1 });

module.exports = mongoose.models.PushAudience || mongoose.model("PushAudience", schema);
