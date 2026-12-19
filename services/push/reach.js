// services/push/reach.js
// Push reach report (feat/push-reach-report): who can get a push at all, per role. Counts only, never a user.
//   reachable    a usable Expo token on this EAS project (d14cdf3a) or one sent before projects were recorded,
//                and notifications not turned off
//   noToken      no usable token: never signed in on the app, said no to notifications, uninstalled, signed out
//   oldBuild     only tokens of the old EAS project (112506b0, the old iOS build): update the app to reach them
//   pushOff      the phone's notifications are off (the app reported "denied") or the student chose quiet mode
// The same rules the campaign audience count uses (services/push/audience.js: projectOf, pushOff).
const audience = require("./audience");

const ROLES = ["student", "brand", "employee", "organizer", "traveler", "admin"];
const PAGE = 1000;

function emptyRow(role) {
  return { role, total: 0, reachable: 0, noToken: 0, oldBuild: 0, pushOff: 0 };
}

async function report({ batch = PAGE } = {}) {
  const User = require("../../models/User");
  const EngagementProfile = require("../../models/EngagementProfile");
  const rows = new Map(ROLES.map((r) => [r, emptyRow(r)]));
  let last = null;
  for (;;) {
    const page = await User.find(last ? { _id: { $gt: last } } : {}).select("_id role +pushTokens").sort({ _id: 1 }).limit(batch).lean();
    if (!page.length) break;
    last = page[page.length - 1]._id;
    const profiles = await EngagementProfile.find({ user: { $in: page.map((u) => u._id) } }).select("user osPushPermission notifPrefs").lean();
    const prof = new Map(profiles.map((p) => [String(p.user), p]));
    for (const u of page) {
      const role = ROLES.includes(u.role) ? u.role : "other";
      if (!rows.has(role)) rows.set(role, emptyRow(role));
      const row = rows.get(role);
      row.total += 1;
      const project = audience.projectOf(u.pushTokens || []);
      if (!project) row.noToken += 1;
      else if (project === "otherProject") row.oldBuild += 1;
      else if (audience.pushOff(u, prof.get(String(u._id)), { important: true })) row.pushOff += 1; // denied or quiet mode
      else row.reachable += 1;
    }
    if (page.length < batch) break;
  }
  const byRole = [...rows.values()].filter((r) => r.total > 0 || ROLES.includes(r.role));
  const all = byRole.reduce((t, r) => {
    for (const k of ["total", "reachable", "noToken", "oldBuild", "pushOff"]) t[k] += r[k];
    return t;
  }, emptyRow("all"));
  return { at: new Date().toISOString(), all, byRole };
}

module.exports = { report, ROLES };
