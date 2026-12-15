// models/EventPushDay.js — a student got a "new event near you" push on this Karachi day (at most one a day:
// services/events/newEventPush.js). Unique on student + day; rows older than 14 days are removed by MongoDB.
const mongoose = require("mongoose");

const EventPushDaySchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    day: { type: String, required: true }, // YYYY-MM-DD, Karachi
    event: { type: mongoose.Schema.Types.ObjectId, ref: "Event", default: null },
    createdAt: { type: Date, default: Date.now, expires: 14 * 24 * 3600 },
  }
);
EventPushDaySchema.index({ user: 1, day: 1 }, { unique: true });

module.exports = mongoose.models.EventPushDay || mongoose.model("EventPushDay", EventPushDaySchema);
