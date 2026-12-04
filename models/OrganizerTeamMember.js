// models/OrganizerTeamMember.js
// Event Creator Phase 3a (flag eventTeamV1): the people an owner invited into their workspace. The owner stays in
// OrganizerMembership (one owner per workspace, unchanged); this collection holds the team, so the owner's unique
// index never has to change.
//   manager   create, edit and submit events; registrations, export, check-in (and undo)
//   checkin   only the check-in screen, and only for the events in draftIds (no list, no export, no answers)
// Removal sets status "removed": every request checks an active row, so the next API call fails.
const mongoose = require("mongoose");
const { ObjectId } = mongoose.Schema.Types;

const ROLES = ["manager", "checkin"];
const schema = new mongoose.Schema({
  workspaceId: { type: ObjectId, ref: "OrganizerWorkspace", required: true },
  userId: { type: ObjectId, ref: "User", required: true, index: true },
  role: { type: String, enum: ROLES, required: true },
  // check-in staff: the events (EventDraft ids, as the portal lists them) they may check in; managers: ignored
  draftIds: { type: [ObjectId], default: [] },
  status: { type: String, enum: ["active", "removed"], default: "active" },
  invitedBy: { type: ObjectId, ref: "User", required: true },
  inviteId: { type: ObjectId, ref: "OrganizerInvite", default: null },
  removedAt: { type: Date, default: null },
  removedBy: { type: ObjectId, ref: "User", default: null },
}, { timestamps: true });

schema.index({ workspaceId: 1, userId: 1 }, { unique: true }); // re-adding someone re-activates their row
schema.index({ workspaceId: 1, status: 1 });

schema.statics.ROLES = ROLES;
module.exports = mongoose.models.OrganizerTeamMember || mongoose.model("OrganizerTeamMember", schema);
