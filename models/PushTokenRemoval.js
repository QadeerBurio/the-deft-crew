// models/PushTokenRemoval.js: a push token removed because Expo said DeviceNotRegistered (feat/app-growth). The "app
// growth" page counts these as an estimate of uninstalls on our side (an uninstall, a reinstall, or a phone that stopped
// accepting pushes all look the same). The token itself is never stored.
const mongoose = require("mongoose");

const pushTokenRemovalSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null, index: true },
  platform: { type: String, enum: ["ios", "android", "web", "unknown"], default: "unknown" },
  reason: { type: String, default: "DeviceNotRegistered" },
  source: { type: String, default: "" },   // "send" (right after sending) or "receipts" (the receipt check)
  at: { type: Date, default: Date.now, index: true },
});

module.exports = mongoose.models.PushTokenRemoval || mongoose.model("PushTokenRemoval", pushTokenRemovalSchema);
