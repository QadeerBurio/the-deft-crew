// services/surplus/noShows.js
// fix/loyalty-boxes (D1): no-shows in the last 30 days (by the end of the pickup window):
//   2  → a friendly warning in the app (listings and the hold reply say so)
//   3  → Surprise Box orders paused for 7 days (models/SurplusStudentPause), with the end date in Karachi time;
//        nothing else on the account is blocked. An admin can lift it early.
// A no-show counts while its order is NO_SHOW (or disputed from one), unless its support case was upheld
// (noShowExcused). A pause is only ever made by the sweep after a NEW no-show (afterNoShow): data from before never
// makes one by itself.
const SurplusOrder = require("../../models/SurplusOrder");
const SurplusStudentPause = require("../../models/SurplusStudentPause");

const WINDOW_DAYS = 30;
const WARN_AT = 2;
const PAUSE_AT = 3;
const PAUSE_DAYS = 7;
const DAY = 864e5;

const karachiText = (d) => new Date(d).toLocaleString("en-GB", { timeZone: "Asia/Karachi", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });

/** the no-show orders that count for this student now (newest first) */
async function recent(studentId, now = new Date()) {
  const since = new Date(now.getTime() - WINDOW_DAYS * DAY);
  return SurplusOrder.find({
    student: studentId,
    $or: [{ state: "NO_SHOW" }, { state: "DISPUTED", stateBeforeDispute: "NO_SHOW" }],
    noShowExcused: { $ne: true },
    pickupEnd: { $gte: since, $lte: now },
  }).select("ref pickupEnd").sort({ pickupEnd: -1 }).lean();
}

/** the pause in force now, or null */
async function activePause(studentId, now = new Date()) {
  return SurplusStudentPause.findOne({ student: studentId, liftedAt: null, until: { $gt: now } }).sort({ until: -1 }).lean();
}

const pauseMessage = (p) => `Surprise Box orders are paused until ${karachiText(p.until)} (Karachi time) after 3 boxes weren't collected in 30 days. Everything else on tdc works as usual.`;

/** what the app shows: { count, warning, paused: { until, untilText, message } | null } */
async function standing(studentId, now = new Date()) {
  const [list, pause] = await Promise.all([recent(studentId, now), activePause(studentId, now)]);
  const count = list.length;
  return {
    count,
    windowDays: WINDOW_DAYS,
    warning: !pause && count >= WARN_AT
      ? `You didn't collect ${count} boxes in the last ${WINDOW_DAYS} days. One more and Surprise Box orders pause for ${PAUSE_DAYS} days. If you can't make it, cancel up to 30 minutes before pickup starts.`
      : null,
    paused: pause ? { until: pause.until, untilText: `${karachiText(pause.until)} (Karachi time)`, message: pauseMessage(pause) } : null,
  };
}

/** after the sweep recorded a NEW no-show: the third in 30 days starts a 7-day pause (once per triggering order) */
async function afterNoShow(order, now = new Date()) {
  const list = await recent(order.student, now);
  if (list.length < PAUSE_AT) return null;
  if (await activePause(order.student, now)) return null;
  try {
    return (await SurplusStudentPause.create({
      student: order.student, key: `${order.student}:${order.ref}`, startsAt: now, until: new Date(now.getTime() + PAUSE_DAYS * DAY),
      reason: `${list.length} boxes not collected in ${WINDOW_DAYS} days`, refs: list.slice(0, 10).map((o) => o.ref),
    })).toObject();
  } catch (err) {
    if (err?.code === 11000) return null;
    throw err;
  }
}

/** an admin lifts a pause early (reason required) */
async function lift(adminId, pauseId, reason, now = new Date()) {
  const why = String(reason || "").trim();
  if (why.length < 3) throw Object.assign(new Error("Write why the pause is lifted"), { status: 400, code: "REASON_REQUIRED" });
  const p = await SurplusStudentPause.findOneAndUpdate({ _id: pauseId, liftedAt: null }, { $set: { liftedAt: now, liftedBy: adminId, liftReason: why.slice(0, 300) } }, { returnDocument: "after" }).lean();
  if (!p) throw Object.assign(new Error("This pause isn't active"), { status: 409, code: "NOT_ACTIVE" });
  return p;
}

module.exports = { recent, activePause, standing, afterNoShow, lift, pauseMessage, karachiText, WINDOW_DAYS, WARN_AT, PAUSE_AT, PAUSE_DAYS };
