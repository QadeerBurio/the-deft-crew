// models/OrganizerAgreementAcceptance.js — an owner's acceptance of the Organizer Agreement for a workspace
// (services/events/organizerAgreement.js). One per workspace and version; a new version needs a new acceptance.
// ipHash: an HMAC of the request's IP (never the IP itself); textSha256: the exact text that was shown.
const mongoose = require("mongoose");

const schema = new mongoose.Schema({
  workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: "OrganizerWorkspace", required: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  version: { type: String, required: true, maxlength: 20 },
  textSha256: { type: String, required: true, maxlength: 64 },
  workspaceName: { type: String, maxlength: 200, default: "" }, // "I accept on behalf of <workspace>", as shown
  ipHash: { type: String, maxlength: 64, default: "" },
  acceptedAt: { type: Date, required: true },
  // set only when the organizer deleted their account (services/partnerDeletion.js): kept without them for 6 years
  // (proof of the terms), then deleted by the TTL index below. Rows of live accounts have none and never expire.
  retainUntil: { type: Date, default: undefined },
}, { timestamps: true });
schema.index({ workspaceId: 1, version: 1 }, { unique: true });
schema.index({ retainUntil: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.models.OrganizerAgreementAcceptance || mongoose.model("OrganizerAgreementAcceptance", schema);
