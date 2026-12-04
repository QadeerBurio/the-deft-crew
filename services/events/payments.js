// services/events/payments.js — seats and the manual payment review, shared by the admin routes (routes/event.routes.js)
// and, for paid organizer events (Event Creator Phase 3b, flag eventPaidV1), the organizer's portal
// (routes/organizer.routes.js). Moved here unchanged from routes/event.routes.js:
//   reserveSeats(eventId, qty, tier)   ONE atomic update checks the capacity (and the tier) and takes the seats
//   releaseSeats(eventId, qty, tier)   gives seats back, never below zero
//   fullMessage(eventId, tier)         why reserveSeats said no
//   decidePayment(reg, action, reason, reviewerId)
//                                      verify: pending / rejected → verified (a rejected one takes its seats again),
//                                      the tickets are issued once; reject: → rejected, the seats go back and the
//                                      tickets are cancelled (the student can send proof again). The student is told.
const { Event, Registration } = require("../../models/Event");
const Notification = require("../../models/Notification");
const tickets = require("./tickets");

class PaymentError extends Error {
  constructor(status, message, extra = {}) { super(message); this.status = status; this.extra = extra; }
}

async function reserveSeats(eventId, qty, tierName) {
  const filter = {
    _id: eventId,
    status: "approved",
    isExpired: { $ne: true },
    $or: [
      { capacity: null },
      { $expr: { $lte: [{ $add: [{ $ifNull: ["$registeredCount", 0] }, qty] }, "$capacity"] } },
    ],
  };
  const update = { $inc: { registeredCount: qty } };
  if (tierName) {
    filter.ticketTiers = { $elemMatch: { name: tierName, remaining: { $gte: qty } } };
    update.$inc["ticketTiers.$.remaining"] = -qty;
    update.$inc["ticketTiers.$.sold"] = qty;
  }
  return Event.findOneAndUpdate(filter, update, { returnDocument: "after" });
}

async function releaseSeats(eventId, qty, tierName) {
  if (!qty) return;
  try {
    const filter = { _id: eventId, registeredCount: { $gte: qty } };
    const update = { $inc: { registeredCount: -qty } };
    if (tierName) {
      filter.ticketTiers = { $elemMatch: { name: tierName, sold: { $gte: qty } } };
      update.$inc["ticketTiers.$.remaining"] = qty;
      update.$inc["ticketTiers.$.sold"] = -qty;
    }
    await Event.updateOne(filter, update);
  } catch (e) {
    console.warn("[events] seat release failed:", e.message);
  }
}

async function fullMessage(eventId, tierName) {
  const ev = await Event.findById(eventId);
  if (!ev || ev.status !== "approved" || ev.isExpired) return "Registration for this event is closed.";
  if (tierName) {
    const t = (ev.ticketTiers || []).find((x) => x.name === tierName);
    if (t && t.remaining < 1) return `${tierName} tickets are sold out.`;
    if (t) return `Only ${t.remaining} ${tierName} tickets left.`;
  }
  return "This event is full.";
}

/** → { registration, issued }; throws PaymentError(400 | 409, message) */
async function decidePayment(reg, action, reason, reviewerId) {
  if (action !== "verify" && action !== "reject") throw new PaymentError(400, 'action must be "verify" or "reject"');
  const status = reg.payment?.status || "not_required";
  if (status === "not_required") throw new PaymentError(400, "This registration has no payment.");
  if (action === "verify" && status === "verified") throw new PaymentError(400, "Already verified.");
  if (action === "reject" && status === "rejected") throw new PaymentError(400, "Already rejected.");
  const why = String(reason || "").trim().slice(0, 300);

  const qty = reg.ticket?.quantity || 1;
  if (action === "verify" && status === "rejected") {
    const ok = await reserveSeats(reg.eventId, qty, reg.ticket?.tier);
    if (!ok) throw new PaymentError(409, await fullMessage(reg.eventId, reg.ticket?.tier), { full: true });
    reg.seats = qty;
  }

  reg.payment.status = action === "verify" ? "verified" : "rejected";
  reg.payment.reviewedBy = reviewerId;
  reg.payment.reviewedAt = new Date();
  reg.payment.rejectReason = action === "reject" ? why || undefined : undefined;
  const release = action === "reject" ? reg.seats || 0 : 0;
  if (action === "reject") reg.seats = 0;
  // reject cancels the tickets; verifying again brings the same tickets back
  tickets.applyPaymentToTickets(reg, action);
  await reg.save();
  if (release) await releaseSeats(reg.eventId, release, reg.ticket?.tier);

  // first verify: the tickets are issued (once) and their "ticket is ready" notification replaces the plain one
  let issued = false;
  if (action === "verify") issued = (await tickets.issueAndDeliver(reg._id)).issued;

  try {
    const event = issued ? null : await Event.findById(reg.eventId).select("title");
    const title = event?.title || "your event";
    if (!issued) await Notification.create({
      recipient: reg.userId,
      title: action === "verify" ? "payment verified" : "payment not accepted",
      description: action === "verify"
        ? `your payment for ${title} is verified. you're in.`
        : `your payment for ${title} wasn't accepted${why ? `: ${why}` : "."} open the event to send the correct transaction id.`,
      type: "Payment",
      mood: action === "verify" ? "excited" : "urgent",
      metadata: { eventId: String(reg.eventId), registrationId: String(reg._id), paymentStatus: reg.payment.status },
    });
  } catch (e) {
    console.warn("[events] payment notification failed:", e.message);
  }
  const fresh = issued ? (await Registration.findById(reg._id)) || reg : reg;
  return { registration: fresh, issued };
}

module.exports = { reserveSeats, releaseSeats, fullMessage, decidePayment, PaymentError };
