// models/JobReport.js — "report this job" from the jobs site (feat/jobs-public-api). One row per report: why, a short
// note, who (a signed-in student, or a visitor's salted address hash: never the address), when, and the admin's
// decision. 3 reports from different people hide the job (Job.reportHold) until an admin restores or removes it
// (routes/adminJobReports.routes.js). Rows go 1 year after the decision (TTL on purgeAt).
const mongoose = require("mongoose");
const { ObjectId } = mongoose.Schema.Types;

const REASONS = ["scam", "fake", "asks_for_money", "wrong_details", "offensive", "other"];
const schema = new mongoose.Schema({
  jobId: { type: ObjectId, ref: "Job", required: true },
  reason: { type: String, enum: REASONS, required: true },
  note: { type: String, default: "", maxlength: 500 },
  reporterId: { type: ObjectId, ref: "User", default: null }, // a signed-in student
  reporterKey: { type: String, required: true, maxlength: 80 }, // "user:<id>" or "ip:<salted hash>": one report per person per job
  status: { type: String, enum: ["open", "restored", "taken_down"], default: "open" },
  decidedBy: { type: ObjectId, ref: "User", default: null },
  decidedAt: { type: Date, default: null },
  purgeAt: { type: Date, default: undefined },
  at: { type: Date, default: () => new Date() },
}, { minimize: false });
schema.index({ jobId: 1, reporterKey: 1 }, { unique: true });
schema.index({ status: 1, at: -1 });
schema.index({ purgeAt: 1 }, { expireAfterSeconds: 0 });
schema.statics.REASONS = REASONS;
module.exports = mongoose.models.JobReport || mongoose.model("JobReport", schema);
