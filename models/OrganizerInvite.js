// models/OrganizerInvite.js
// Event Creator Phase 3a (flag eventTeamV1): an owner's invitation to join their workspace. The link carries a random
// token; only its SHA-256 is stored. Single use (status accepted), expires 7 days after it was sent, and the owner can
// revoke it. Accepting needs a tdc account with the invited e-mail (the existing login, or a new organizer account made
// from the invitation).
const mongoose = require("mongoose");
const { ObjectId } = mongoose.Schema.Types;

const TTL_DAYS = 7;
const schema = new mongoose.Schema({
  workspaceId: { type: ObjectId, ref: "OrganizerWorkspace", required: true, index: true },
  email: { type: String, required: true, trim: true, lowercase: true, maxlength: 200 },
  role: { type: String, enum: ["manager", "checkin"], required: true },
  draftIds: { type: [ObjectId], default: [] },
  tokenHash: { type: String, required: true },
  status: { type: String, enum: ["pending", "accepted", "revoked"], default: "pending" },
  expiresAt: { type: Date, required: true },
  invitedBy: { type: ObjectId, ref: "User", required: true },
  acceptedBy: { type: ObjectId, ref: "User", default: null },
  acceptedAt: { type: Date, default: null },
  revokedAt: { type: Date, default: null },
}, { timestamps: true });

schema.index({ tokenHash: 1 }, { unique: true });
schema.index({ workspaceId: 1, status: 1, createdAt: -1 });

schema.statics.TTL_DAYS = TTL_DAYS;
module.exports = mongoose.models.OrganizerInvite || mongoose.model("OrganizerInvite", schema);
