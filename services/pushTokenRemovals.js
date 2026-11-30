// services/pushTokenRemovals.js: remember each push token removed for DeviceNotRegistered (feat/app-growth), so the
// "app growth" page can count them by day as an uninstall estimate. One PushTokenRemoval row per token: its owner and
// platform, never the token. Never throws: a failed record must not stop the token being removed.
//   recordRemovals(tokens, { userId, source })   call BEFORE the token is pulled from the user (to find its owner)
const User = require("../models/User");
const PushTokenRemoval = require("../models/PushTokenRemoval");

async function recordRemovals(tokens, { userId = null, source = "" } = {}) {
  const list = [...new Set((tokens || []).filter(Boolean).map(String))];
  if (!list.length) return 0;
  try {
    const filter = userId ? { _id: userId } : { "pushTokens.token": { $in: list } };
    const owners = await User.find(filter).select("+pushTokens").lean();
    const rows = [];
    for (const token of list) {
      const owner = owners.find((u) => (u.pushTokens || []).some((t) => t.token === token));
      if (!owner) continue; // already gone: nothing removed, nothing to count
      const entry = owner.pushTokens.find((t) => t.token === token);
      rows.push({ user: owner._id, platform: entry?.platform || "unknown", reason: "DeviceNotRegistered", source, at: new Date() });
    }
    if (rows.length) await PushTokenRemoval.insertMany(rows);
    return rows.length;
  } catch (err) {
    console.warn("[push] recording removed tokens failed:", err.message);
    return 0;
  }
}

module.exports = { recordRemovals };
