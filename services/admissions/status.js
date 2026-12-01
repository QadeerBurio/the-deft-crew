// services/admissions/status.js — an admission's status, computed from its dates (never stored, never typed by hand).
//   upcoming      opens after today
//   open          opens on or before today (or blank) and the deadline is more than 14 days away (or blank)
//   closing_soon  0–14 days to the deadline (on the day itself until deadlineTime, when there is one)
//   closed        the deadline has passed
//   expected      an estimate (last cycle's dates rolled forward), whatever its dates say: never shown as confirmed
// "today" is the day in the admission's own time zone (default Europe/Rome).
const C = require("../../config/admissions");

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const isDay = (s) => typeof s === "string" && DAY_RE.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;

/** { day: "YYYY-MM-DD", time: "HH:MM" } now in a time zone (a bad zone falls back to Europe/Rome) */
function nowIn(timezone = C.DEFAULT_TZ, now = new Date()) {
  let parts;
  try {
    parts = new Intl.DateTimeFormat("en-CA", { timeZone: timezone || C.DEFAULT_TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  } catch {
    return nowIn(C.DEFAULT_TZ, now);
  }
  const g = (t) => parts.find((p) => p.type === t)?.value;
  return { day: `${g("year")}-${g("month")}-${g("day")}`, time: `${g("hour")}:${g("minute")}` };
}

/** whole days from day a to day b (b - a) */
function daysBetween(a, b) {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
}

/** the same day one year on (29 Feb → 28 Feb) */
function addYear(day) {
  if (!isDay(day)) return null;
  const [y, m, d] = day.split("-").map(Number);
  const dd = m === 2 && d === 29 ? 28 : d;
  return `${y + 1}-${String(m).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
}

/** "2026/27" → "2027/28" */
function nextIntake(intake) {
  const m = /^(\d{4})\/\d{2}$/.exec(String(intake || ""));
  if (!m) return null;
  const y = Number(m[1]) + 1;
  return `${y}/${String((y + 1) % 100).padStart(2, "0")}`;
}

const LABEL = { upcoming: "upcoming", open: "open", closing_soon: "closing soon", closed: "closed", expected: "expected" };

/**
 * → { code, label, daysLeft (null without a deadline), opensIn (days, upcoming only), confirmed }
 */
function statusOf(a, now = new Date()) {
  const { day, time } = nowIn(a?.timezone, now);
  const deadline = isDay(a?.deadline) ? a.deadline : null;
  const opens = isDay(a?.opens) ? a.opens : null;
  const daysLeft = deadline ? daysBetween(day, deadline) : null;
  const out = (code, extra = {}) => ({ code, label: LABEL[code], daysLeft, confirmed: !a?.isEstimate, ...extra });
  if (a?.isEstimate) return out("expected");
  if (deadline) {
    const pastTime = daysLeft === 0 && /^\d{2}:\d{2}$/.test(a.deadlineTime || "") && time >= a.deadlineTime;
    if (daysLeft < 0 || pastTime) return out("closed");
  }
  if (opens && daysBetween(day, opens) > 0) return out("upcoming", { opensIn: daysBetween(day, opens) });
  if (deadline && daysLeft <= C.CLOSING_SOON_DAYS) return out("closing_soon");
  return out("open");
}

/** open now = open or closing soon (estimates never) */
const isOpen = (s) => s.code === "open" || s.code === "closing_soon";

module.exports = { statusOf, isOpen, nowIn, daysBetween, addYear, nextIntake, isDay, LABEL };
