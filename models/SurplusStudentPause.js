// models/SurplusStudentPause.js
// fix/loyalty-boxes (D1): a student's Surprise Box ordering paused for 7 days after 3 no-shows in 30 days (Karachi
// time). Only new holds / orders are refused; nothing else about the account changes. Made by the sweep when a new
// no-show makes the third (never from data that existed before); an admin can lift it early, with a reason.
// key "<student>:<order ref>" is unique: the same no-show never makes two pauses.
const mongoose = require("mongoose");
const { ObjectId } = mongoose.Schema.Types;
const schema = new mongoose.Schema({
  student: { type: ObjectId, ref: "User", required: true, index: true },
  key: { type: String, required: true, unique: true },
  startsAt: { type: Date, required: true },
  until: { type: Date, required: true },
  reason: { type: String, default: "" },
  refs: { type: [String], default: [] }, // the no-show orders it counts
  liftedAt: { type: Date, default: null },
  liftedBy: { type: ObjectId, ref: "User", default: null },
  liftReason: { type: String, default: "" },
}, { timestamps: true });
schema.index({ student: 1, until: -1 });
module.exports = mongoose.models.SurplusStudentPause || mongoose.model("SurplusStudentPause", schema);
