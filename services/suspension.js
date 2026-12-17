// services/suspension.js
// feat/account-suspension: an admin suspends a student, brand or employer account (portal: Suspend on the profile),
// extends or lifts it early; the minute job lifts it when its time is up (services/suspensionExpiry.js).
//   suspend(targetId, { duration, date, code, note, notify }, ctx)   duration: 1d | 3d | 7d | 30d | custom | permanent
//   extend(targetId, { duration, date, code, note }, ctx)            a later end (or permanent), with a note
//   lift(targetId, { note, via }, ctx)                               ends it now (via: admin | appeal)
//   autoLift(now)                                                    the job's pass (only suspensions made here)
//   sendLiftNotices(now)                                             "your account is active again", once each
//   hiddenOwners() / ownerNin(field) / dropHidden(list, idOf)        content of locked accounts, out of feeds
//   pausedStudent(studentId)                                         a locked student's codes can't be used
// Rules: never an admin account (their admin access is paused on the team page instead), never yourself; a reason
// code and a note are required; a custom end is the end of that day in Karachi. Each change writes the account's
// history (last 50), the admin action log, clears the caches and drops the account's live sockets.
// Accounts nobody suspends here are never written (no status = active). Older suspensions (report flows, no
// User.suspension) are left to their own end; an admin may still lift or extend them here.
const mongoose = require("mongoose");
const User = require("../models/User");
const accountStatus = require("./accountStatus");
const actionLog = require("./adminActionLog");
const { dayKey } = require("../utils/karachiTime");

const DAY = 864e5;
const DURATIONS = Object.freeze({ "1d": 1, "3d": 3, "7d": 7, "30d": 30 });
const CODES = Object.keys(accountStatus.REASONS);
const ROLES = ["student", "brand", "employee", "traveler"];
const ROLE_WORD = { student: "student", traveler: "student", brand: "brand", employee: "employer" };
const HISTORY_MAX = 50;

class SuspensionError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const bad = (code, message, status = 400) => { throw new SuspensionError(status, code, message); };
const isId = (v) => mongoose.Types.ObjectId.isValid(String(v || "")) && /^[0-9a-f]{24}$/i.test(String(v));
const escapeHtml = (s) => String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/** The end of a suspension: Date, or null for permanently. Throws a SuspensionError for a bad choice. */
function endOf(duration, date, now = new Date()) {
  if (duration === "permanent") return null;
  if (DURATIONS[duration]) return new Date(now.getTime() + DURATIONS[duration] * DAY);
  if (duration === "custom") {
    const day = String(date || "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) bad("INVALID_DATE", "choose the last day of the suspension.");
    const end = new Date(`${day}T23:59:59.999+05:00`); // the end of that day in Karachi
    if (!Number.isFinite(end.getTime()) || dayKey(end) !== day) bad("INVALID_DATE", "choose the last day of the suspension.");
    if (end <= now) bad("DATE_PASSED", "that day has already ended in Karachi. choose today or a later day.");
    return end;
  }
  return bad("INVALID_DURATION", "duration: 1d, 3d, 7d, 30d, custom or permanent.");
}

const cleanNote = (note) => String(note || "").trim().slice(0, 500);
function needNote(note) {
  const n = cleanNote(note);
  if (n.length < 3) bad("NOTE_REQUIRED", "add a note (at least 3 characters).");
  return n;
}

async function loadTarget(targetId, adminId) {
  if (!isId(targetId)) bad("INVALID_ID", "invalid account id.");
  if (String(targetId) === String(adminId || "")) bad("SELF", "you can't suspend your own account.");
  const u = await User.findById(targetId).select("_id role name brandName companyName email accountStatus suspensionExpiry suspensionReason +suspension").lean();
  if (!u) bad("NOT_FOUND", "account not found.", 404);
  if (require("./adminAccess").isAdminAccount(u)) bad("ADMIN_ACCOUNT", "admin accounts can't be suspended here. pause their admin access on the team page.");
  if (!ROLES.includes(u.role)) bad("ROLE", "only student, brand and employer accounts can be suspended.");
  return u;
}

/** Is it suspended now, by the rules alone (the enforcement flag aside)? */
function suspendedNow(u, now = new Date()) {
  if (!u) return false;
  if (u.accountStatus === "banned") return true;
  if (u.accountStatus !== "suspended") return false;
  return !u.suspensionExpiry || new Date(u.suspensionExpiry) > now;
}

const historyRow = (action, { code = null, note = "", until = null, by = null, at }) => ({ action, code, note, until, by, at });
const pushHistory = (row) => ({ $push: { suspensionHistory: { $each: [row], $slice: -HISTORY_MAX } } });

/** After any change: caches, live sockets (io: the socket.io server, when the route has one) */
async function afterChange(u, io, nowState = null) {
  accountStatus.bust(u._id);
  bustHidden();
  if (u.role === "brand") {
    try { await require("../utils/cache").clearOfferCaches({ brandId: String(u._id) }); } catch (e) { console.warn(`[suspension] offer caches: ${e.message}`); }
  }
  if (nowState && accountStatus.lockOf({ ...u, ...nowState }).locked) {
    dropStreams(u._id); // suspension batch 2: live AI chat streams end now (u is the account before the change)
    // fix/loyalty-boxes (S7): a paused student's Surprise Box orders not yet handed over are cancelled (boxes back on sale)
    if (u.role === "student" || !u.role) await require("./surplus/orders").cancelForPausedStudent(u._id).catch((e) => console.warn(`[suspension] surprise box orders: ${e.message}`));
  }
  if (io && typeof io.fetchSockets === "function") {
    try {
      for (const s of await io.fetchSockets()) if (s.data?.verified?.id === String(u._id)) s.disconnect(true);
    } catch (e) { console.warn(`[suspension] sockets: ${e.message}`); }
  }
}

// ---- the other ban / suspend paths (reports, confession safety, the safety queue) ----
const SOURCES = ["admin_safety", "safety_report", "social_report", "confession_strikes", "confession_blacklist"];

/** The fields a status change writes: status "suspended" (until: a date or null = no end), "banned" or "active" (lift) */
function stateOf(status, { until = null, reason = "" } = {}) {
  if (status === "active") return { accountStatus: "active", suspensionExpiry: null, suspensionReason: "" };
  if (status === "banned") return { accountStatus: "banned", suspensionReason: String(reason || "").slice(0, 200) };
  return { accountStatus: "suspended", suspensionExpiry: until || null, suspensionReason: String(reason || "").slice(0, 200) };
}

/**
 * suspension batch 2b: a ban / suspension / lift decided by another path, written the same way as the Suspended
 * accounts page: a history row (with its source), the caches cleared, the account's live sockets and AI chat streams
 * dropped. Each path keeps its own rules: duration and reason (opts.until, opts.reason), its own extra fields
 * (opts.extraSet), its own conditions (opts.filter), its admin rule (checked by the caller as before).
 * opts.session: inside a transaction; then nothing is cleared here: call settle() after the commit.
 * → true when an account was written
 */
async function applyFrom(source, userId, { status, until = null, reason = "", by = null, extraSet = {}, filter = {}, session = null, io = null, now = new Date() } = {}) {
  if (!SOURCES.includes(source)) throw new Error(`suspension.applyFrom: unknown source ${source}`);
  if (!["suspended", "banned", "active"].includes(status)) throw new Error(`suspension.applyFrom: unknown status ${status}`);
  if (!isId(userId)) return false;
  const state = stateOf(status, { until, reason });
  const action = status === "active" ? "lift" : status === "banned" ? "ban" : "suspend";
  const row = { ...historyRow(action, { code: null, note: String(reason || "").slice(0, 500), until: status === "suspended" ? until || null : null, by: isId(by) ? by : null, at: now }), source };
  const r = await User.updateOne({ _id: userId, ...filter }, { $set: { ...state, ...extraSet }, ...pushHistory(row) }, session ? { session } : {});
  const written = !!(r.matchedCount ?? r.n);
  if (written && !session) await settle(userId, state, io);
  return written;
}

/** After applyFrom (or its transaction's commit): caches cleared, live sockets and AI chat streams dropped when locked */
async function settle(userId, state = null, io = null) {
  const u = await User.findById(userId).select("_id role accountStatus suspensionExpiry").lean();
  if (u) await afterChange(u, io, state || u);
}

const nameOf = (u) => u.brandName || u.companyName || u.name || "there";

async function mail(u, subject, paragraphs, kind) {
  if (!u.email) return false;
  try {
    const { sendMail } = require("../utils/mailer");
    const html = `<p>Hi ${escapeHtml(nameOf(u))},</p>${paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join("")}<p>The Deft Crew</p>`;
    const r = await sendMail({ to: u.email, subject, html, priority: "critical", kind });
    return r?.sent !== false;
  } catch (e) {
    console.warn(`[suspension] mail ${kind} failed: ${e.message}`);
    return false;
  }
}

function untilWords(until) {
  return until ? `until ${accountStatus.karachiText(until)} (Karachi time)` : "permanently";
}

async function suspend(targetId, input = {}, ctx = {}) {
  const now = ctx.now || new Date();
  const u = await loadTarget(targetId, ctx.adminId);
  const code = String(input.code || "");
  if (!CODES.includes(code)) bad("REASON_REQUIRED", `choose a reason: ${CODES.join(", ")}.`);
  const note = needNote(input.note);
  const until = endOf(input.duration, input.date, now);
  if (suspendedNow(u, now)) bad("ALREADY_SUSPENDED", "this account is already suspended. extend or lift it instead.", 409);
  const suspension = { code, note, by: ctx.adminId || null, at: now };
  const set = { accountStatus: "suspended", suspensionExpiry: until, suspensionReason: accountStatus.REASONS[code], suspension };
  // only if nobody suspended it in between (a second admin, a report flow)
  const r = await User.updateOne(
    { _id: u._id, role: u.role, accountStatus: u.accountStatus ?? { $exists: false }, ...(u.accountStatus === "suspended" ? { suspensionExpiry: u.suspensionExpiry ?? null } : {}) },
    { $set: set, ...pushHistory(historyRow("suspend", { code, note, until, by: ctx.adminId || null, at: now })) }
  );
  if (!r.modifiedCount && !r.nModified) bad("CHANGED", "this account changed just now. open it again.", 409);
  let emailed = false;
  if (input.notify) {
    emailed = await mail(u, "Your tdc account is suspended",
      [`Your tdc ${ROLE_WORD[u.role]} account is suspended ${untilWords(until)} because of ${accountStatus.REASONS[code]}.`,
        "You can still sign in to see the details, send one appeal, or delete your account."], "account_suspended");
    if (emailed) await User.updateOne({ _id: u._id, "suspension.at": now }, { $set: { "suspension.emailed": true } });
  }
  await actionLog.recordSafe({ admin: ctx.adminId, action: "account.suspend", targetType: "User", targetId: String(u._id),
    before: { accountStatus: u.accountStatus || "active" }, after: { accountStatus: "suspended", until, code, emailed }, reason: note, requestId: ctx.requestId });
  await afterChange(u, ctx.io, set);
  return { id: String(u._id), accountStatus: "suspended", until, permanent: !until, untilText: until ? accountStatus.karachiText(until) : null, code, emailed };
}

async function extend(targetId, input = {}, ctx = {}) {
  const now = ctx.now || new Date();
  const u = await loadTarget(targetId, ctx.adminId);
  if (u.accountStatus === "banned") bad("PERMANENT", "this account is permanently suspended already.", 409);
  if (!suspendedNow(u, now)) bad("NOT_SUSPENDED", "this account isn't suspended.", 409);
  const note = needNote(input.note);
  const code = input.code ? String(input.code) : u.suspension?.code || null;
  if (code && !CODES.includes(code)) bad("REASON_REQUIRED", `choose a reason: ${CODES.join(", ")}.`);
  const until = endOf(input.duration, input.date, now);
  const current = u.suspensionExpiry ? new Date(u.suspensionExpiry) : null;
  if (!current) bad("PERMANENT", "this account is permanently suspended already.", 409);
  if (until && until <= current) bad("NOT_LATER", `the new end must be after ${accountStatus.karachiText(current)} (Karachi time).`);
  const set = { suspensionExpiry: until };
  if (code) { set.suspensionReason = accountStatus.REASONS[code]; set["suspension.code"] = code; }
  if (!u.suspension) set.suspension = { code, note, by: ctx.adminId || null, at: now }; // an older suspension: from now on it is one of ours
  const r = await User.updateOne({ _id: u._id, accountStatus: "suspended", suspensionExpiry: current },
    { $set: set, ...pushHistory(historyRow("extend", { code, note, until, by: ctx.adminId || null, at: now })) });
  if (!r.modifiedCount && !r.nModified) bad("CHANGED", "this account changed just now. open it again.", 409);
  await actionLog.recordSafe({ admin: ctx.adminId, action: "account.suspension_extend", targetType: "User", targetId: String(u._id),
    before: { until: current }, after: { until, code }, reason: note, requestId: ctx.requestId });
  await afterChange(u, ctx.io);
  return { id: String(u._id), accountStatus: "suspended", until, permanent: !until, untilText: until ? accountStatus.karachiText(until) : null, code };
}

async function lift(targetId, input = {}, ctx = {}) {
  const now = ctx.now || new Date();
  const via = input.via === "appeal" ? "appeal" : "admin";
  const u = await loadTarget(targetId, ctx.adminId);
  if (!suspendedNow(u, now)) bad("NOT_SUSPENDED", "this account isn't suspended.", 409);
  const note = needNote(input.note);
  const r = await User.updateOne({ _id: u._id, accountStatus: u.accountStatus },
    { $set: { accountStatus: "active", suspensionExpiry: null, suspensionReason: "", "suspension.liftedAt": now, "suspension.liftNoticePending": true },
      ...pushHistory(historyRow(via === "appeal" ? "appeal_lift" : "lift", { code: u.suspension?.code || null, note, by: ctx.adminId || null, at: now })) });
  if (!r.modifiedCount && !r.nModified) bad("CHANGED", "this account changed just now. open it again.", 409);
  // an open appeal is answered by the lift
  const AccountAppeal = require("../models/AccountAppeal");
  if (via === "admin") await AccountAppeal.updateMany({ user: u._id, status: "open" }, { $set: { status: "lifted", reviewedBy: ctx.adminId || null, reviewedAt: now } });
  await actionLog.recordSafe({ admin: ctx.adminId, action: via === "appeal" ? "account.appeal_lift" : "account.suspension_lift", targetType: "User", targetId: String(u._id),
    before: { accountStatus: u.accountStatus, until: u.suspensionExpiry || null }, after: { accountStatus: "active" }, reason: note, requestId: ctx.requestId });
  await afterChange(u, ctx.io);
  sendLiftNotices(now).catch(() => {});
  return { id: String(u._id), accountStatus: "active" };
}

/** The job's pass: suspensions made here whose end has passed → active, notice owed. Never an older suspension. */
async function autoLift(now = new Date()) {
  const due = await User.find({ accountStatus: "suspended", "suspension.at": { $exists: true }, suspensionExpiry: { $ne: null, $lte: now } })
    .select("_id role suspensionExpiry +suspension").limit(500).lean();
  let lifted = 0;
  for (const u of due) {
    const r = await User.updateOne({ _id: u._id, accountStatus: "suspended", suspensionExpiry: u.suspensionExpiry },
      { $set: { accountStatus: "active", suspensionExpiry: null, suspensionReason: "", "suspension.liftedAt": now, "suspension.liftNoticePending": true },
        ...pushHistory(historyRow("auto_lift", { code: u.suspension?.code || null, until: u.suspensionExpiry, at: now })) });
    if (r.modifiedCount || r.nModified) {
      lifted++;
      accountStatus.bust(u._id);
      if (u.role === "brand") { try { await require("../utils/cache").clearOfferCaches({ brandId: String(u._id) }); } catch { /* next read rebuilds */ } }
    }
  }
  if (lifted) bustHidden();
  // an appeal still open for a suspension that ended: closed as lifted (nothing left to decide)
  if (lifted) {
    await require("../models/AccountAppeal").updateMany({ user: { $in: due.map((u) => u._id) }, status: "open" }, { $set: { status: "lifted", reviewedAt: now } });
  }
  return lifted;
}

/** "your account is active again": claimed first (so a restart never sends one twice), then the push and e-mail */
async function sendLiftNotices(now = new Date()) {
  const owed = await User.find({ "suspension.liftNoticePending": true }).select("_id role name brandName companyName email").limit(100).lean();
  let sent = 0;
  for (const u of owed) {
    const claim = await User.updateOne({ _id: u._id, "suspension.liftNoticePending": true }, { $set: { "suspension.liftNoticePending": false } });
    if (!claim.modifiedCount && !claim.nModified) continue;
    sent++;
    if (u.role === "student" || u.role === "traveler") {
      try {
        await require("./engagement/pushGateway").sendPushToUser(u._id, { title: "your account is active again", body: "welcome back. your codes and rewards are ready to use.", data: { screen: "Home" }, type: "transactional" });
      } catch (e) { console.warn(`[suspension] lift push: ${e.message}`); }
    }
    await mail(u, "Your tdc account is active again", ["Your tdc account is active again. You can sign in and use everything as before."], "account_reactivated");
  }
  return sent;
}

// ---- content of locked accounts, out of the feeds (phase 1: offers, jobs, posts, confessions, listings) ----
const HIDDEN_TTL = 60_000;
let hidden = { at: 0, ids: new Set(), list: [] };
let hiddenJobs = { at: 0, ids: new Set() };
function bustHidden() { hidden = { at: 0, ids: new Set(), list: [] }; hiddenJobs = { at: 0, ids: new Set() }; hiddenWs = { at: 0, list: [] }; try { require("./jobsWeb/publicJobs")._resetCache(); } catch { /* not loaded */ } }

/** Ids (strings) of accounts locked out now (flag, admins and ended suspensions as in lockOf). Cached 60 s. */
async function hiddenOwners(now = new Date()) {
  const flags = require("../config/featureFlags");
  if (!flags.pilotConfigured("accountStatusEnforce")) return new Set();
  if (hidden.at && Date.now() - hidden.at < HIDDEN_TTL) return hidden.ids;
  const rows = await User.find({ accountStatus: { $in: ["suspended", "banned"] } }).select("_id role accountStatus suspensionExpiry").lean();
  const ids = new Set(rows.filter((u) => accountStatus.lockOf(u, now).locked).map((u) => String(u._id)));
  hidden = { at: Date.now(), ids, list: [...ids].map((id) => new mongoose.Types.ObjectId(id)) };
  return ids;
}

/** A query part keeping a field's owner out when locked: {} when nobody is (queries stay exactly as before) */
async function ownerNin(field) {
  const ids = await hiddenOwners();
  return ids.size ? { [field]: { $nin: hidden.list } } : {};
}

/** A list without the items of locked owners (for cached replies). idOf(item) → owner id */
async function dropHidden(list, idOf) {
  if (!Array.isArray(list)) return list;
  const ids = await hiddenOwners();
  if (!ids.size) return list;
  return list.filter((x) => { const id = idOf(x); return !(id != null && ids.has(String(id?._id || id))); });
}

/** Ids (strings) of jobs posted by locked accounts (for replies of any shape: lists, recommendations). Cached 60 s. */
async function hiddenJobIds() {
  const ids = await hiddenOwners();
  if (!ids.size) return new Set();
  if (hiddenJobs.at && Date.now() - hiddenJobs.at < HIDDEN_TTL) return hiddenJobs.ids;
  const rows = await require("../models/Job").find({ postedBy: { $in: hidden.list } }).select("_id").lean();
  hiddenJobs = { at: Date.now(), ids: new Set(rows.map((r) => String(r._id))) };
  return hiddenJobs.ids;
}

/** Ids of organizer workspaces whose owner is locked out (cached with hiddenOwners). */
let hiddenWs = { at: 0, list: [] };
async function hiddenWorkspaces() {
  const ids = await hiddenOwners();
  if (!ids.size) return [];
  if (hiddenWs.at && Date.now() - hiddenWs.at < HIDDEN_TTL) return hiddenWs.list;
  const rows = await require("../models/OrganizerMembership").find({ userId: { $in: hidden.list } }).select("workspaceId").lean();
  hiddenWs = { at: Date.now(), list: rows.map((r) => r.workspaceId) };
  return hiddenWs.list;
}

/** suspension batch 2: a query part keeping events of locked owners out (the admin creator, or the organizer
 *  workspace's owner): {} when nobody is locked (queries stay exactly as before) */
async function eventNin() {
  const ids = await hiddenOwners();
  if (!ids.size) return {};
  const ws = await hiddenWorkspaces();
  return { creator: { $nin: hidden.list }, ...(ws.length ? { "ownerMeta.workspaceId": { $nin: ws } } : {}) };
}

/** Is this event's owner locked out? (event loaded with +ownerMeta) */
async function eventHidden(event) {
  if (!event) return false;
  const ids = await hiddenOwners();
  if (!ids.size) return false;
  if (event.creator && ids.has(String(event.creator?._id || event.creator))) return true;
  const w = event.ownerMeta?.workspaceId;
  return !!w && (await hiddenWorkspaces()).some((x) => String(x) === String(w));
}

// suspension batch 2: live AI chat streams (chat-service SSE, same process): ended when their account is locked
const streams = new Map(); // userId → Set of end(reason) callbacks
function trackStream(userId, end) {
  const id = String(userId || "");
  if (!id || typeof end !== "function") return () => {};
  if (!streams.has(id)) streams.set(id, new Set());
  streams.get(id).add(end);
  return () => { const set = streams.get(id); if (set) { set.delete(end); if (!set.size) streams.delete(id); } };
}
function dropStreams(userId) {
  const set = streams.get(String(userId || ""));
  if (!set) return 0;
  let n = 0;
  for (const end of [...set]) { try { end(); n++; } catch { /* already closed */ } }
  streams.delete(String(userId));
  return n;
}

/** Is this owner's content hidden now? */
async function isHidden(id) {
  if (id == null) return false;
  const ids = await hiddenOwners();
  return ids.size > 0 && ids.has(String(id?._id || id));
}

/** For a brand checking a student's code: null, or the reply when the student is locked out (codes paused) */
async function pausedStudent(studentId) {
  if (!isId(studentId)) return null;
  const lock = await accountStatus.lockOfId(studentId);
  if (!lock.locked) return null;
  return { code: "STUDENT_PAUSED", message: "This student's account is paused, so their codes can't be used right now." };
}

module.exports = {
  suspend, extend, lift, autoLift, sendLiftNotices, endOf, suspendedNow,
  hiddenOwners, hiddenJobIds, ownerNin, dropHidden, isHidden, bustHidden, pausedStudent,
  eventNin, eventHidden, trackStream, dropStreams, applyFrom, settle, SOURCES,
  SuspensionError, DURATIONS, CODES, ROLES, ROLE_WORD,
};
