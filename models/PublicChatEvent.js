const mongoose = require("mongoose");

const schema = new mongoose.Schema({
  sessionId: { type: String, required: true },
  kind: { type: String, enum: ["open", "prompt"], required: true },
  source: { type: String, enum: ["typed", "suggested"] },
  topic: String,
  answered: Boolean,
  createdAt: { type: Date, default: Date.now, expires: 90 * 24 * 60 * 60 },
}, { versionKey: false });

module.exports = mongoose.models.PublicChatEvent || mongoose.model("PublicChatEvent", schema);
