// services/crew/ambassadorPopup.js (feat/ambassador-popup, flag ambassadorPopupV1, needs ambassadorV2)
// The one-time "become a tdc ambassador" popup for a student who just signed up. The app shows it only on the phone the
// account was made on, after the onboarding tour and the permission asks (one at a time); the server decides whether
// this student may see it at all, and remembers the answer, so a reinstall never shows it again.
//   eligibility(userId, now)  → { show: true } | { show: false, reason }
//       a student; not suspended; account made in the last NEW_DAYS days; not an ambassador; never applied; the popup
//       not answered; the older invitation (P2-1) not answered "more" / "never"
//   record(userId, event)     shown | apply | not_now | started (the application screen opened from the popup)
//       apply / not_now: the first answer counts, the popup is then never shown again
//   stats()                   counts only: shown, apply taps, applications started, submitted, not now
const EngagementProfile = require("../../models/EngagementProfile");
const PartnerApplication = require("../../models/PartnerApplication");
const User = require("../../models/User");

const DAY = 24 * 3600e3;
const NEW_DAYS = 14;
const EVENTS = ["shown", "apply", "not_now", "started"];

class PopupError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

/** suspended / banned now (by the rules alone, as services/suspension.suspendedNow) */
function suspendedNow(u, now) {
  if (u.accountStatus === "banned") return true;
  if (u.accountStatus !== "suspended") return false;
  return !u.suspensionExpiry || new Date(u.suspensionExpiry) > now;
}

async function eligibility(userId, now = new Date()) {
  const user = await User.findById(userId).select("role createdAt accountStatus suspensionExpiry").lean();
  if (!user || (user.role || "student") !== "student") return { show: false, reason: "not_student" };
  if (suspendedNow(user, now)) return { show: false, reason: "suspended" };
  if (!user.createdAt || now - new Date(user.createdAt) > NEW_DAYS * DAY) return { show: false, reason: "not_new" };
  const profile = await EngagementProfile.findOne({ user: userId }).select("partner ambassadorInvite ambassadorPopup").lean();
  if (profile?.partner?.type && profile.partner.type !== "none") return { show: false, reason: "already_partner" };
  if (await PartnerApplication.exists({ user: userId })) return { show: false, reason: "already_applied" };
  if (profile?.ambassadorPopup?.answer) return { show: false, reason: "answered" };
  if (["more", "never"].includes(profile?.ambassadorInvite?.answer)) return { show: false, reason: "invite_answered" };
  return { show: true };
}

async function record(userId, event, now = new Date()) {
  if (!EVENTS.includes(event)) throw new PopupError(400, "BAD_EVENT", `event: ${EVENTS.join(" | ")}`);
  if (event === "shown") {
    await EngagementProfile.updateOne({ user: userId }, { $inc: { "ambassadorPopup.shows": 1 } }, { upsert: true });
    await EngagementProfile.updateOne({ user: userId, "ambassadorPopup.shownAt": { $exists: false } }, { $set: { "ambassadorPopup.shownAt": now } }); // the first time
  } else if (event === "apply" || event === "not_now") {
    // the first answer only (an answered popup never changes)
    const r = await EngagementProfile.updateOne({ user: userId, "ambassadorPopup.answer": { $exists: false } },
      { $set: { "ambassadorPopup.answer": event, "ambassadorPopup.answeredAt": now } });
    if (!r.matchedCount) {
      const has = await EngagementProfile.exists({ user: userId });
      if (!has) await EngagementProfile.updateOne({ user: userId }, { $set: { "ambassadorPopup.answer": event, "ambassadorPopup.answeredAt": now } }, { upsert: true });
    }
  } else if (event === "started") {
    await EngagementProfile.updateOne({ user: userId, "ambassadorPopup.answer": "apply", "ambassadorPopup.startedAt": { $exists: false } }, { $set: { "ambassadorPopup.startedAt": now } });
  }
  const p = await EngagementProfile.findOne({ user: userId }).select("ambassadorPopup").lean();
  return { answer: p?.ambassadorPopup?.answer || null };
}

/** counts only (the admin crew page) */
async function stats() {
  const shown = await EngagementProfile.countDocuments({ "ambassadorPopup.shownAt": { $exists: true } });
  const applyRows = await EngagementProfile.find({ "ambassadorPopup.answer": "apply" }).select("user ambassadorPopup").lean();
  const notNow = await EngagementProfile.countDocuments({ "ambassadorPopup.answer": "not_now" });
  const started = applyRows.filter((p) => p.ambassadorPopup?.startedAt).length;
  const apps = applyRows.length ? await PartnerApplication.find({ user: { $in: applyRows.map((p) => p.user) } }).select("user appliedAt createdAt").lean() : [];
  const tappedAt = new Map(applyRows.map((p) => [String(p.user), new Date(p.ambassadorPopup.answeredAt || 0)]));
  const submitted = apps.filter((a) => new Date(a.appliedAt || a.createdAt || 0) >= (tappedAt.get(String(a.user)) || new Date(8.64e15))).length;
  return { shown, applyTaps: applyRows.length, started, submitted, notNow };
}

module.exports = { eligibility, record, stats, PopupError, NEW_DAYS, EVENTS };
