// models/AppInstall.js: the first time an app install opened (feat/app-growth), from POST /api/app/first-open.
// Anonymous on purpose: a random id the app made for itself, the platform, the app version and the Karachi day.
// No user, no advertising ID, no device name, no IP address. Reinstalling makes a new id (a new install).
const mongoose = require("mongoose");

const appInstallSchema = new mongoose.Schema({
  installId: { type: String, required: true, unique: true },
  platform: { type: String, enum: ["ios", "android"], required: true },
  appVersion: { type: String, default: "" },
  day: { type: String, required: true, index: true },   // Karachi day of the first open (YYYY-MM-DD)
  at: { type: Date, default: Date.now },
});

module.exports = mongoose.models.AppInstall || mongoose.model("AppInstall", appInstallSchema);
