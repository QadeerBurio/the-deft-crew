// models/PushLog.js
const mongoose = require('mongoose');

const pushLogSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    type: { type: String, required: true, index: true },
    priority: { type: Number, default: 0 },
    title: { type: String, default: '' },
    body: { type: String, default: '' },
    // Mood icon key (used to build the icon URL)
    mood: { type: String, default: 'sorted', index: true },

    dayKey: { type: String, index: true },
    weekKey: { type: String, index: true },
    sentAt: { type: Date, default: Date.now, index: true },
    deliveredAt: { type: Date, default: null },
    openedAt: { type: Date, default: null },

    // Indexed once below (sparse), so no `index: true` here
    ticketId: { type: String, default: null },
    receiptStatus: {
      type: String,
      enum: ['pending', 'ok', 'error', 'unknown'],
      default: 'pending',
    },
    receiptError: { type: String, default: null },

    tokens: [{ type: String }],
    status: {
      type: String,
      enum: ['queued', 'sent', 'failed'],
      default: 'queued',
      index: true,
    },
    data: { type: mongoose.Schema.Types.Mixed, default: {} },
    // N-6 (pushOpenTracking): true on rows whose id travels in the push (opens and receipts are recorded);
    // sender: "gateway" (engagement) or "send" (any other sender). Missing on older rows.
    tracked: { type: Boolean },
    sender: { type: String },
    // push targeting phase 2: the campaign this push belongs to (models/PushCampaign.js). Only on campaign pushes.
    campaign: { type: mongoose.Schema.Types.ObjectId, ref: 'PushCampaign' },
  },
  { timestamps: true }
);

pushLogSchema.index({ user: 1, createdAt: -1 });
pushLogSchema.index({ ticketId: 1 }, { sparse: true });
pushLogSchema.index({ campaign: 1 }, { sparse: true });

module.exports = mongoose.model('PushLog', pushLogSchema);