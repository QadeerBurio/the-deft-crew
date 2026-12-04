// services/events/organizerTeam.js — Event Creator Phase 3a (flag eventTeamV1): who may do what in a workspace.
//   roleIn(userId, workspaceId, { team })  "owner" (OrganizerMembership) | the active team row's role | null. With the
//                                          flag off (team false) only the owner counts, exactly as in Phase 1.
//   can(access, ability)                   what a role may do (ABILITIES below); check-in staff also need the event
//   createInvite / acceptInvite / revokeInvite / changeMember / removeMember
// Every request resolves the role again from the database: a removed member's next call fails.
const crypto = require("crypto");
const OrganizerMembership = require("../../models/OrganizerMembership");
const OrganizerTeamMember = require("../../models/OrganizerTeamMember");
const OrganizerInvite = require("../../models/OrganizerInvite");
const EventDraft = require("../../models/EventDraft");

const ABILITIES = {
  //                 workspace settings, team, cancelling an event and the check-in window override stay with the owner
  owner: ["workspace.view", "workspace.edit", "team.manage", "events.view", "events.edit", "events.cancel", "registrations.view", "registrations.export", "checkin", "checkin.undo", "checkin.override", "activity.view", "payments.view", "payments.decide", "refunds.mark"],
  // Phase 3b (eventPaidV1): owner and manager review payments and mark refunds; check-in staff never see payments
  manager: ["workspace.view", "events.view", "events.edit", "registrations.view", "registrations.export", "checkin", "checkin.undo", "activity.view", "payments.view", "payments.decide", "refunds.mark"],
  checkin: ["checkin"],
};
const MAX_TEAM = 20; // active members + pending invites per workspace
const MAX_INVITES_PER_HOUR = 20;
const PORTAL_BASE_URL = () => (process.env.PORTAL_BASE_URL || "https://gettdc.pk").replace(/\/$/, "");

class TeamError extends Error {
  constructor(status, code, message, field) { super(message); this.status = status; this.code = code; this.field = field; }
}

const sha256 = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const isId = (v) => /^[a-f0-9]{24}$/i.test(String(v || ""));
const newToken = () => crypto.randomBytes(32).toString("base64url");
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const inviteUrl = (token) => `${PORTAL_BASE_URL()}/event-creator/invite/${token}`;

/** → { role, draftIds } | null */
async function roleIn(userId, workspaceId, { team = false } = {}) {
  if (!isId(userId) || !isId(workspaceId)) return null;
  const owner = await OrganizerMembership.findOne({ userId, workspaceId }).select("role").lean();
  if (owner && owner.role === "owner") return { role: "owner", draftIds: [] };
  if (!team) return null;
  const m = await OrganizerTeamMember.findOne({ userId, workspaceId, status: "active" }).select("role draftIds").lean();
  return m ? { role: m.role, draftIds: (m.draftIds || []).map(String) } : null;
}

const can = (access, ability) => !!access && (ABILITIES[access.role] || []).includes(ability);
/** check-in staff: only their assigned events; owner and manager: every event of the workspace */
const canCheckInDraft = (access, draftId) => can(access, "checkin") && (access.role !== "checkin" || access.draftIds.includes(String(draftId)));

// the drafts given for check-in staff must be this workspace's own
async function ownDraftIds(workspaceId, ids) {
  const list = [...new Set((Array.isArray(ids) ? ids : []).map(String).filter(isId))].slice(0, 50);
  if (!list.length) return [];
  const found = await EventDraft.find({ _id: { $in: list }, workspaceId }).select("_id").lean();
  if (found.length !== list.length) throw new TeamError(400, "INVALID", "Pick events from this workspace", "draftIds");
  return found.map((d) => d._id);
}
function cleanRole(role, draftIds) {
  if (!OrganizerTeamMember.ROLES.includes(role)) throw new TeamError(400, "INVALID", "Role: manager or check-in staff", "role");
  if (role === "checkin" && !(Array.isArray(draftIds) && draftIds.length)) throw new TeamError(400, "INVALID", "Check-in staff need at least one event", "draftIds");
}

async function createInvite({ workspaceId, by, email, role, draftIds, now = new Date() }) {
  const em = String(email || "").trim().toLowerCase();
  if (!/^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(em)) throw new TeamError(400, "INVALID", "Enter a valid e-mail", "email");
  cleanRole(role, draftIds);
  const drafts = role === "checkin" ? await ownDraftIds(workspaceId, draftIds) : [];
  const active = await OrganizerTeamMember.countDocuments({ workspaceId, status: "active" });
  const pending = await OrganizerInvite.countDocuments({ workspaceId, status: "pending", expiresAt: { $gt: now } });
  if (active + pending >= MAX_TEAM) throw new TeamError(409, "TEAM_FULL", `A workspace can have ${MAX_TEAM} members and invitations`);
  if ((await OrganizerInvite.countDocuments({ workspaceId, createdAt: { $gte: new Date(now.getTime() - 3600e3) } })) >= MAX_INVITES_PER_HOUR) throw new TeamError(429, "TOO_MANY_INVITES", "Too many invitations this hour. Try again later.");
  // the owner, or someone already on the team, isn't invited again
  const User = require("../../models/User");
  const u = await User.findOne({ email: em }).select("_id role").lean();
  if (u) {
    if (await OrganizerMembership.exists({ workspaceId, userId: u._id })) throw new TeamError(409, "ALREADY_OWNER", "That's the workspace owner", "email");
    if (await OrganizerTeamMember.exists({ workspaceId, userId: u._id, status: "active" })) throw new TeamError(409, "ALREADY_MEMBER", "They're already on the team. Change their role instead.", "email");
    if (["student", "admin", "traveler"].includes(u.role)) throw new TeamError(409, "WRONG_ACCOUNT", "That e-mail belongs to an account that can't join an organizer team", "email");
  }
  // an older pending invitation to the same e-mail is replaced (its link stops working)
  await OrganizerInvite.updateMany({ workspaceId, email: em, status: "pending" }, { $set: { status: "revoked", revokedAt: now } });
  const token = newToken();
  const invite = await OrganizerInvite.create({ workspaceId, email: em, role, draftIds: drafts, tokenHash: sha256(token), expiresAt: new Date(now.getTime() + OrganizerInvite.TTL_DAYS * 86400e3), invitedBy: by });
  return { invite, token, url: inviteUrl(token) };
}

/** the invitation behind a link, or a reason: not_found | revoked | accepted | expired */
async function inviteByToken(token, now = new Date()) {
  if (!TOKEN_RE.test(String(token || ""))) return { invite: null, reason: "not_found" };
  const invite = await OrganizerInvite.findOne({ tokenHash: sha256(token) }).lean();
  if (!invite) return { invite: null, reason: "not_found" };
  if (invite.status === "revoked") return { invite, reason: "revoked" };
  if (invite.status === "accepted") return { invite, reason: "accepted" };
  if (invite.expiresAt <= now) return { invite, reason: "expired" };
  return { invite, reason: null };
}
const INVITE_MESSAGES = {
  not_found: "This invitation link isn't valid",
  revoked: "This invitation was cancelled by the workspace owner",
  accepted: "This invitation was already used",
  expired: "This invitation has expired. Ask the owner for a new one.",
};

/** single use: the one update that flips pending → accepted wins; a second accept (or a revoke first) fails */
async function acceptInvite({ token, user, now = new Date() }) {
  const { invite, reason } = await inviteByToken(token, now);
  if (reason) throw new TeamError(reason === "not_found" ? 404 : 410, `INVITE_${reason.toUpperCase()}`, INVITE_MESSAGES[reason]);
  if (!user || String(user.email || "").toLowerCase() !== invite.email) throw new TeamError(403, "WRONG_EMAIL", `This invitation is for ${invite.email}. Log in with that e-mail.`);
  if (!["brand", "employee", "organizer"].includes(user.role)) throw new TeamError(403, "WRONG_ACCOUNT", "This account can't join an organizer team");
  if (await OrganizerMembership.exists({ workspaceId: invite.workspaceId, userId: user._id })) throw new TeamError(409, "ALREADY_OWNER", "You own this workspace");
  const won = await OrganizerInvite.findOneAndUpdate(
    { _id: invite._id, status: "pending", expiresAt: { $gt: now } },
    { $set: { status: "accepted", acceptedBy: user._id, acceptedAt: now } },
    { returnDocument: "after" },
  );
  if (!won) throw new TeamError(410, "INVITE_ACCEPTED", INVITE_MESSAGES.accepted);
  const member = await OrganizerTeamMember.findOneAndUpdate(
    { workspaceId: invite.workspaceId, userId: user._id },
    { $set: { role: invite.role, draftIds: invite.draftIds || [], status: "active", invitedBy: invite.invitedBy, inviteId: invite._id, removedAt: null, removedBy: null } },
    { upsert: true, returnDocument: "after", setDefaultsOnInsert: true },
  );
  return { invite: won, member };
}

async function revokeInvite({ workspaceId, inviteId, now = new Date() }) {
  if (!isId(inviteId)) throw new TeamError(404, "NOT_FOUND", "Not found");
  const r = await OrganizerInvite.findOneAndUpdate({ _id: inviteId, workspaceId, status: "pending" }, { $set: { status: "revoked", revokedAt: now } }, { returnDocument: "after" });
  if (!r) {
    const cur = await OrganizerInvite.findOne({ _id: inviteId, workspaceId }).select("status").lean();
    throw cur ? new TeamError(409, "NOT_PENDING", `This invitation is already ${cur.status}`) : new TeamError(404, "NOT_FOUND", "Not found");
  }
  return r;
}

async function changeMember({ workspaceId, memberId, role, draftIds }) {
  if (!isId(memberId)) throw new TeamError(404, "NOT_FOUND", "Not found");
  const cur = await OrganizerTeamMember.findOne({ _id: memberId, workspaceId, status: "active" }).lean();
  if (!cur) throw new TeamError(404, "NOT_FOUND", "Not found");
  const nextRole = role || cur.role;
  const nextDrafts = draftIds !== undefined ? draftIds : (cur.draftIds || []).map(String);
  cleanRole(nextRole, nextDrafts);
  const drafts = nextRole === "checkin" ? await ownDraftIds(workspaceId, nextDrafts) : [];
  const after = await OrganizerTeamMember.findOneAndUpdate({ _id: memberId, workspaceId, status: "active" }, { $set: { role: nextRole, draftIds: drafts } }, { returnDocument: "after" });
  return { before: cur, after };
}

async function removeMember({ workspaceId, memberId, by, now = new Date() }) {
  if (!isId(memberId)) throw new TeamError(404, "NOT_FOUND", "Not found");
  const r = await OrganizerTeamMember.findOneAndUpdate({ _id: memberId, workspaceId, status: "active" }, { $set: { status: "removed", removedAt: now, removedBy: by } }, { returnDocument: "after" });
  if (!r) throw new TeamError(404, "NOT_FOUND", "Not found");
  return r;
}

/** the team page: members (name, e-mail, role, events) and pending invitations (never the token) */
async function teamView(workspaceId, now = new Date()) {
  const User = require("../../models/User");
  const members = await OrganizerTeamMember.find({ workspaceId, status: "active" }).sort({ createdAt: 1 }).lean();
  const users = await User.find({ _id: { $in: members.map((m) => m.userId) } }).select("name email").lean();
  const byId = new Map(users.map((u) => [String(u._id), u]));
  const invites = await OrganizerInvite.find({ workspaceId, status: "pending", expiresAt: { $gt: now } }).sort({ createdAt: -1 }).lean();
  return {
    members: members.map((m) => ({ id: String(m._id), userId: String(m.userId), name: byId.get(String(m.userId))?.name || "", email: byId.get(String(m.userId))?.email || "", role: m.role, draftIds: (m.draftIds || []).map(String), since: m.createdAt })),
    invites: invites.map((i) => ({ id: String(i._id), email: i.email, role: i.role, draftIds: (i.draftIds || []).map(String), sentAt: i.createdAt, expiresAt: i.expiresAt })),
    limit: MAX_TEAM,
  };
}

module.exports = { ABILITIES, MAX_TEAM, TeamError, roleIn, can, canCheckInDraft, createInvite, inviteByToken, acceptInvite, revokeInvite, changeMember, removeMember, teamView, inviteUrl, INVITE_MESSAGES, _test: { sha256, TOKEN_RE } };
