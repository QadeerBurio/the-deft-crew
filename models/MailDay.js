// models/MailDay.js: e-mails sent per UTC day (utils/mailer.js), so the daily sending quota is shared by every server
// and survives a redeploy. One document per day; kept 30 days.
const mongoose = require("mongoose");

const mailDaySchema = new mongoose.Schema({
  _id: { type: String, required: true }, // "YYYY-MM-DD" (UTC)
  sent: { type: Number, default: 0 }, // accepted by the provider
  critical: { type: Number, default: 0 }, // of those: codes, resets, security notices
  normal: { type: Number, default: 0 },
  deferred: { type: Number, default: 0 }, // normal mail not sent to keep the reserve for codes
  quotaHits: { type: Number, default: 0 }, // provider said the quota is used up (429)
  alertedAt: { type: Date, default: null }, // the admins were told (once a day)
  createdAt: { type: Date, default: Date.now },
});
mailDaySchema.index({ createdAt: 1 }, { expireAfterSeconds: 30 * 24 * 3600 });

module.exports = mongoose.models.MailDay || mongoose.model("MailDay", mailDaySchema);
