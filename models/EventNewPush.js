// models/EventNewPush.js — "new event near you" was sent for this event (services/events/newEventPush.js, flag
// placePushEvents). One row per event (unique): claimed before sending, so an event is announced once.
const mongoose = require("mongoose");

const EventNewPushSchema = new mongoose.Schema(
  {
    event: { type: mongoose.Schema.Types.ObjectId, ref: "Event", required: true, unique: true },
    at: { type: Date, default: null },
  },
  { timestamps: true }
);

module.exports = mongoose.models.EventNewPush || mongoose.model("EventNewPush", EventNewPushSchema);
