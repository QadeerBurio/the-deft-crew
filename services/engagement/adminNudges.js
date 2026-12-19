// services/engagement/adminNudges.js
// The Push Center's "send to all" for win-back and streak warnings, done on the server over EVERY matching student
// (the portal used to loop in the browser over the first 100 of the 500 profiles it had loaded).
//   win_back: students not active for 3+ days (or never: no profile / no last activity). Sent with
//             inactivity.sendWinBack(user, days): its own rules apply (pushCopyV2, real facts only)
//   streak:   profiles with a streak of 2+ that haven't acted today (Karachi day). Sent with the streak_warning copy
// list(kind)  → { total, items } (items: the first `limit`, most urgent first, for the table)
// sendAll(kind) → { total, sent, skipped, failed, reasons } (services/engagement/pushTally.js); one run per kind at a time
const User = require("../../models/User");
const EngagementProfile = require("../../models/EngagementProfile");
const { dayKey } = require("../../utils/karachiTime");
const pushTally = require("./pushTally");

const KINDS = ["win_back", "streak"];
const INACTIVE_DAYS = 3;
const NEVER = 999; // "never active": the same value the portal and sendWinBack already use
const DAY_MS = 24 * 60 * 60 * 1000;
const PAGE = 1000;

const running = new Set();

function profileView(p) {
  return {
    lastActiveAt: p?.stats?.lastActiveAt || null,
    points: p?.points?.balance || 0,
    streakCount: p?.streak?.count || 0,
    streakBest: p?.streak?.best || 0,
    streakLastAction: p?.streak?.lastActionDay || null,
    freezesLeft: p?.streak?.freezesLeft ?? 1,
  };
}

/** every student with no activity for INACTIVE_DAYS+ days, most inactive first */
async function inactiveStudents(now) {
  const out = [];
  let last = null;
  for (;;) {
    const q = { role: "student", ...(last ? { _id: { $gt: last } } : {}) };
    const users = await User.find(q).select("_id name email role").sort({ _id: 1 }).limit(PAGE).lean();
    if (!users.length) break;
    last = users[users.length - 1]._id;
    const profiles = await EngagementProfile.find({ user: { $in: users.map((u) => u._id) } })
      .select("user stats.lastActiveAt points.balance streak").lean();
    const byUser = new Map(profiles.map((p) => [String(p.user), p]));
    for (const u of users) {
      const p = byUser.get(String(u._id));
      const lastActive = p?.stats?.lastActiveAt ? new Date(p.stats.lastActiveAt).getTime() : null;
      const days = lastActive ? Math.floor((now.getTime() - lastActive) / DAY_MS) : NEVER;
      if (days >= INACTIVE_DAYS) out.push({ _id: u._id, name: u.name, email: u.email, role: u.role, daysSinceActive: days, profile: profileView(p) });
    }
    if (users.length < PAGE) break;
  }
  return out.sort((a, b) => b.daysSinceActive - a.daysSinceActive);
}

/** every profile with a streak of 2+ not kept today, longest streak first */
async function streaksAtRisk(now) {
  const today = dayKey(now);
  const profiles = await EngagementProfile.find({ "streak.count": { $gte: 2 }, "streak.lastActionDay": { $ne: today } })
    .select("user points.balance streak stats.lastActiveAt").lean();
  if (!profiles.length) return [];
  const users = await User.find({ _id: { $in: profiles.map((p) => p.user) } }).select("_id name email role").lean();
  const byId = new Map(users.map((u) => [String(u._id), u]));
  return profiles
    .filter((p) => byId.has(String(p.user)))
    .map((p) => {
      const u = byId.get(String(p.user));
      return { _id: u._id, name: u.name, email: u.email, role: u.role, profile: profileView(p) };
    })
    .sort((a, b) => b.profile.streakCount - a.profile.streakCount);
}

function check(kind) {
  if (!KINDS.includes(kind)) {
    const e = new Error(`kind must be one of: ${KINDS.join(", ")}`);
    e.status = 400;
    throw e;
  }
}

const targets = (kind, now) => (kind === "win_back" ? inactiveStudents(now) : streaksAtRisk(now));

async function list(kind, { limit = 50, now = new Date() } = {}) {
  check(kind);
  const all = await targets(kind, now);
  const n = Math.max(0, Math.min(Number(limit) || 50, 500));
  return { kind, total: all.length, items: all.slice(0, n) };
}

async function sendOne(kind, t) {
  if (kind === "win_back") return require("./inactivity").sendWinBack(t._id, t.daysSinceActive);
  return require("./pushGateway").sendFromCopy(
    t._id, "streak_warning", "streaks", { count: t.profile.streakCount }, { route: "Home", params: {} },
  );
}

async function sendAll(kind, { now = new Date(), concurrency = 5 } = {}) {
  check(kind);
  if (running.has(kind)) {
    const e = new Error("This send is already running. Wait for it to finish.");
    e.status = 409;
    throw e;
  }
  running.add(kind);
  try {
    const all = await targets(kind, now);
    const result = await pushTally.runAll(all, (t) => sendOne(kind, t), { concurrency });
    return { kind, ...result };
  } finally {
    running.delete(kind);
  }
}

module.exports = { list, sendAll, KINDS, INACTIVE_DAYS, _test: { running } };
