// services/events/checkin.js — Event Creator Phase 3a (flag eventTeamV1): QR check-in at the door.
// The app's ticket QR holds the ticket code only (TDC-XXXX-XXXX). A scan:
//   valid          the seat is checked in now: student name, seats, tier
//   already        it was checked in before: when and by whom
//   wrong_event    a real ticket for another event (nothing about that event is shown)
//   cancelled      the ticket, its registration's payment or the event was cancelled
//   invalid        not a ticket code, or no such ticket
// One atomic update flips the seat from "valid" to "used" (tickets.$elemMatch): two staff scanning the same ticket at
// once give one check-in and one "already". Undo (owner / manager) flips it back and is logged by the route.
// The door is open from 3 hours before the start to 6 hours after the end; the owner can override.
const { Event, Registration } = require("../../models/Event");

const BEFORE_MS = 3 * 3600e3;
const AFTER_MS = 6 * 3600e3;
const CODE_RE = /^TDC-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/;

/** "tdc-abcd-efgh", a QR with spaces, or a ticket page link: the code, or null */
function normalizeCode(raw) {
  const s = String(raw || "").trim().toUpperCase().replace(/\s+/g, "");
  const m = /TDC-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}/.exec(s);
  return m && CODE_RE.test(m[0]) ? m[0] : null;
}

/** { opensAt, closesAt } or null (no start time known: the window can't be checked, the owner overrides) */
function windowOf(ev) {
  const start = ev?.startAt ? new Date(ev.startAt) : null;
  if (!start || Number.isNaN(start.getTime())) return null;
  const end = ev.endAt && !Number.isNaN(new Date(ev.endAt).getTime()) ? new Date(ev.endAt) : start;
  return { opensAt: new Date(start.getTime() - BEFORE_MS), closesAt: new Date(end.getTime() + AFTER_MS) };
}
const inWindow = (ev, now = new Date()) => { const w = windowOf(ev); return !!w && now >= w.opensAt && now <= w.closesAt; };

const seatOf = (reg, code) => (reg?.tickets || []).find((t) => t.code === code) || null;
const paymentOk = (reg) => ["verified", "not_required", undefined, null].includes(reg?.payment?.status);

async function nameOf(userId) {
  if (!userId) return "";
  const u = await require("../../models/User").findById(userId).select("name").lean();
  return u?.name || "";
}
function seatView(reg, t) {
  return { name: reg.studentName || "", university: reg.university || "", seat: t.seat || 1, seats: t.of || reg.seats || 1, tier: t.tier || null, code: t.code };
}

/**
 * scan({ eventId, code, by, now }) → { result, ticket?, checkedInAt?, checkedInBy? }
 * The caller has already checked the role, the event and the window.
 */
async function scan({ eventId, code: raw, by, now = new Date() }) {
  const code = normalizeCode(raw);
  if (!code) return { result: "invalid" };
  const reg = await Registration.findOne({ "tickets.code": code }).select("eventId studentName university seats tickets payment").lean();
  const t = seatOf(reg, code);
  if (!reg || !t) return { result: "invalid" };
  if (String(reg.eventId) !== String(eventId)) return { result: "wrong_event" };
  const ev = await Event.findById(eventId).select("status").lean();
  if (!ev || ev.status === "cancelled") return { result: "cancelled", ticket: seatView(reg, t), reason: "event" };
  if (t.status === "cancelled" || !paymentOk(reg)) return { result: "cancelled", ticket: seatView(reg, t), reason: "ticket" };
  const won = await Registration.updateOne(
    { _id: reg._id, tickets: { $elemMatch: { code, status: "valid" } } },
    { $set: { "tickets.$.status": "used", "tickets.$.usedAt": now, "tickets.$.usedBy": by } },
  );
  if (won.modifiedCount === 1) return { result: "valid", ticket: seatView(reg, t), checkedInAt: now };
  // someone else got there first (or it was used before): read who and when
  const fresh = await Registration.findById(reg._id).select("tickets").lean();
  const ft = seatOf(fresh, code);
  if (ft?.status === "used") return { result: "already", ticket: seatView(reg, ft), checkedInAt: ft.usedAt || null, checkedInBy: await nameOf(ft.usedBy) };
  if (ft?.status === "cancelled") return { result: "cancelled", ticket: seatView(reg, ft), reason: "ticket" };
  return { result: "invalid" };
}

/** undo({ eventId, code }) → { undone: true, ticket } | { undone: false, reason: invalid | wrong_event | not_checked_in } */
async function undo({ eventId, code: raw }) {
  const code = normalizeCode(raw);
  if (!code) return { undone: false, reason: "invalid" };
  const reg = await Registration.findOne({ "tickets.code": code }).select("eventId studentName university seats tickets").lean();
  const t = seatOf(reg, code);
  if (!reg || !t) return { undone: false, reason: "invalid" };
  if (String(reg.eventId) !== String(eventId)) return { undone: false, reason: "wrong_event" };
  const r = await Registration.updateOne(
    { _id: reg._id, tickets: { $elemMatch: { code, status: "used" } } },
    { $set: { "tickets.$.status": "valid" }, $unset: { "tickets.$.usedAt": "", "tickets.$.usedBy": "" } },
  );
  if (r.modifiedCount !== 1) return { undone: false, reason: "not_checked_in" };
  return { undone: true, ticket: seatView(reg, t), registrationId: String(reg._id) };
}

/** the live counter: checked-in seats / seats with a ticket that can still be used (valid + used) */
async function counter(eventId) {
  const rows = await Registration.find({ eventId }).select("tickets.status payment.status").lean();
  let checkedIn = 0, registered = 0;
  for (const r of rows) {
    if (!paymentOk(r)) continue;
    for (const t of r.tickets || []) {
      if (t.status === "used") { checkedIn++; registered++; } else if (t.status === "valid") registered++;
    }
  }
  return { checkedIn, registered };
}

module.exports = { scan, undo, counter, windowOf, inWindow, normalizeCode, BEFORE_MS, AFTER_MS };
