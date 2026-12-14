// models/PushTokenProblem.js: the app could not get a push token from Expo (pushReachV1). One row per student per Karachi
// day: the kind, a short error code (never the message, never a token), the platform. Deleted after 180 days.
const mongoose = require("mongoose");

const pushTokenProblemSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
  day: { type: String, required: true },                 // Karachi day (YYYY-MM-DD)
  kind: { type: String, enum: ["fetch_failed"], required: true },
  errorType: { type: String, default: "unknown", maxlength: 60 },
  platform: { type: String, enum: ["ios", "android", "unknown"], default: "unknown" },
  at: { type: Date, default: Date.now },
});
pushTokenProblemSchema.index({ user: 1, day: 1 }, { unique: true });
pushTokenProblemSchema.index({ at: 1 }, { expireAfterSeconds: 180 * 24 * 60 * 60 });

module.exports = mongoose.models.PushTokenProblem || mongoose.model("PushTokenProblem", pushTokenProblemSchema);
