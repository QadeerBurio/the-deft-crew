// models/OrganizerMembership.js
// Event Creator Portal (Phase 1): who belongs to an organizer workspace. Phase 1 has one role, "owner", and one owner
// per workspace (the unique index on workspaceId). Team roles are Phase 3. A user may own several workspaces (e.g. a
// brand that also runs a society's events) and switches between them in the portal.
const mongoose = require("mongoose");
const { ObjectId } = mongoose.Schema.Types;

const schema = new mongoose.Schema({
  userId: { type: ObjectId, ref: "User", required: true, index: true },
  workspaceId: { type: ObjectId, ref: "OrganizerWorkspace", required: true },
  role: { type: String, enum: ["owner"], default: "owner" },
}, { timestamps: true });

schema.index({ workspaceId: 1 }, { unique: true }); // one owner per workspace
schema.index({ userId: 1, workspaceId: 1 }, { unique: true });

module.exports = mongoose.models.OrganizerMembership || mongoose.model("OrganizerMembership", schema);
