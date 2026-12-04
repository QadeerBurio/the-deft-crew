// models/PaymentProof.js — Event Creator Phase 3b (flag eventPaidV1): a student's payment proof for a paid organizer
// event. Private: the bytes are stored here (never on a public file host). Opened only through a short-lived signed
// link (services/events/organizerPaid.js proofLink): the event's owner or a manager, or a tdc admin from a dispute
// (logged). Deleted 180 days after the event ends (deleteAfter + TTL index; moved when the event's time changes).
const mongoose = require("mongoose");
const { ObjectId } = mongoose.Schema.Types;

const schema = new mongoose.Schema({
  userId: { type: ObjectId, ref: "User", required: true, index: true },
  eventId: { type: ObjectId, ref: "Event", required: true, index: true },
  registrationId: { type: ObjectId, ref: "Registration", default: null, index: true }, // set when it's attached
  mimeType: { type: String, enum: ["image/jpeg", "image/png", "image/webp", "application/pdf"], required: true },
  size: { type: Number, required: true, max: 5 * 1024 * 1024 },
  sha256: { type: String, default: "" },
  data: { type: Buffer, required: true, select: false },
  deleteAfter: { type: Date, required: true },
}, { timestamps: true });
schema.index({ deleteAfter: 1 }, { expireAfterSeconds: 0 });

schema.statics.RETENTION_DAYS = 180;
/** the event's end (or start) + 180 days; an event without a date: 180 days from now */
schema.statics.deleteAfterFor = (ev, now = new Date()) => {
  const end = ev?.endAt || ev?.startAt || null;
  const base = end && !Number.isNaN(new Date(end).getTime()) ? new Date(end) : now;
  return new Date(base.getTime() + 180 * 86400e3);
};
module.exports = mongoose.models.PaymentProof || mongoose.model("PaymentProof", schema);
