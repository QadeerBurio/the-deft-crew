// models/AppVersionPolicy.js
// Which app versions may still be used (one document, key "app"), set by an admin (Feature switches → app version).
//   minimum      below it the app shows a full "update required" screen (empty: nobody is blocked)
//   recommended  below it the app shows a banner the student can close (empty: no banner)
//   message      optional extra line on both (what's new)
// Read by the app at GET /api/app/version-policy (services/appVersion.js).
const mongoose = require("mongoose");

const appVersionPolicySchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, default: "app" },
    minimum: { type: String, default: "", trim: true, maxlength: 20 },
    recommended: { type: String, default: "", trim: true, maxlength: 20 },
    message: { type: String, default: "", trim: true, maxlength: 200 },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true }
);

module.exports = mongoose.models.AppVersionPolicy || mongoose.model("AppVersionPolicy", appVersionPolicySchema);
