// models/DeferredPush.js — a push that couldn't go during quiet hours (23:00–09:00 Karachi), held for the next morning
// (services/push/deferred.js, job JOB_DEFERRED_PUSHES). Only what to send, never who: a kind and the id it is about.
//   kind "new_event"            ref = the Event (services/events/newEventPush.js)
//   kind "new_offer_approval"   ref = the brand (User) whose approval push waits (routes/brandApproval.routes.js)
// One row per kind + ref (unique): deferring the same thing twice keeps one row.
const mongoose = require("mongoose");

const DeferredPushSchema = new mongoose.Schema(
  {
    kind: { type: String, enum: ["new_event", "new_offer_approval"], required: true },
    ref: { type: mongoose.Schema.Types.ObjectId, required: true },
    dueAt: { type: Date, required: true },
    status: { type: String, enum: ["pending", "sending", "sent", "dropped"], default: "pending", index: true },
    lockedUntil: { type: Date, default: null },
    attempts: { type: Number, default: 0 },
    result: { type: mongoose.Schema.Types.Mixed, default: null }, // counts and a reason only
  },
  { timestamps: true }
);
DeferredPushSchema.index({ kind: 1, ref: 1 }, { unique: true });
DeferredPushSchema.index({ status: 1, dueAt: 1 });

module.exports = mongoose.models.DeferredPush || mongoose.model("DeferredPush", DeferredPushSchema);
