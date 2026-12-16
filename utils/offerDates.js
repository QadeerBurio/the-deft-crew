// utils/offerDates.js: Karachi-time dates for brand offers and student caps (fix/rewards-batch-a).
// Pakistan has no daylight saving, so Karachi is always UTC+5.
//   karachiDay(date)        "YYYY-MM-DD" of that moment in Karachi (a daily cap resets at Karachi midnight,
//                           not at the server's midnight, which is UTC on Railway = 05:00 in Karachi)
//   parseValidUntil(raw)    an offer's "valid until" from the brand form: "YYYY-MM-DD" (or an ISO date-time) →
//                           the end of that day in Karachi (23:59:59.999 +05:00). "" / null / undefined → null (no
//                           end date). Throws a TypeError (shown to the brand) for an unreadable date or a day that
//                           has already ended in Karachi.
//   offerEnded(offer, now)  true once an offer's validUntil has passed (it is archived by services/offerExpiry.js
//                           within a minute; routes also check it directly, so nothing slips through in between)
//   notEndedQuery(now)      the query part for "validUntil not passed" (no validUntil = no end)
const { dayKey } = require("./karachiTime");

const karachiDay = (date = new Date()) => dayKey(date);

function parseValidUntil(raw, now = new Date()) {
  if (raw == null) return null;
  const value = String(raw).trim();
  if (!value || value === "null" || value === "undefined") return null;
  const day = /^\d{4}-\d{2}-\d{2}$/.test(value) ? value
    : /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value)) ? karachiDay(new Date(value)) : null;
  const end = day ? new Date(`${day}T23:59:59.999+05:00`) : null;
  if (!end || !Number.isFinite(end.getTime()) || karachiDay(end) !== day) {
    throw new TypeError("Enter a valid end date for the offer.");
  }
  if (end <= now) throw new TypeError("The offer end date has already passed. Choose today or a later day.");
  return end;
}

const offerEnded = (offer, now = new Date()) => !!offer?.validUntil && new Date(offer.validUntil) <= now;

const notEndedQuery = (now = new Date()) => ({ validUntil: { $not: { $lte: now } } });

module.exports = { karachiDay, parseValidUntil, offerEnded, notEndedQuery };
