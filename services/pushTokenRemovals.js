// services/pushTokenRemovals.js: remember each push token removed for DeviceNotRegistered (feat/app-growth), so the
// "app growth" page can count them by day as an uninstall estimate. One PushTokenRemoval row per token: its owner and
// platform, never the token. Never throws: a failed record must not stop the token being removed.
//   recordRemovals(tokens, { userId, source, reason, exceptUserId })   call BEFORE the token is pulled (to find its owner)
//   reason: "DeviceNotRegistered" (the default: Expo said the app is gone), "logout", "other_account" (the phone signed
//   in to another account; exceptUserId = that account). Only "DeviceNotRegistered" counts as an uninstall.
const REASONS = ["DeviceNotRegistered", "logout", "other_account"];
const NOT_UNINSTALL = ["logout", "other_account"];
const User = require("../models/User");
const PushTokenRemoval = require("../models/PushTokenRemoval");

async function recordRemovals(tokens, { userId = null, source = "", reason = "DeviceNotRegistered", exceptUserId = null } = {}) {
  const list = [...new Set((tokens || []).filter(Boolean).map(String))];
  if (!list.length) return 0;
  try {
    if (!REASONS.includes(reason)) reason = "DeviceNotRegistered";
    const filter = userId ? { _id: userId } : { "pushTokens.token": { $in: list }, ...(exceptUserId ? { _id: { $ne: exceptUserId } } : {}) };
    const owners = await User.find(filter).select("+pushTokens").lean();
    const rows = [];
    for (const token of list) {
      const owner = owners.find((u) => (u.pushTokens || []).some((t) => t.token === token));
      if (!owner || (exceptUserId && String(owner._id) === String(exceptUserId))) continue; // already gone / the same account
      const entry = owner.pushTokens.find((t) => t.token === token);
      rows.push({ user: owner._id, platform: entry?.platform || "unknown", reason, source, at: new Date() });
    }
    if (rows.length) await PushTokenRemoval.insertMany(rows);
    return rows.length;
  } catch (err) {
    console.warn("[push] recording removed tokens failed:", err.message);
    return 0;
  }
}

module.exports = { recordRemovals, REASONS, NOT_UNINSTALL };
