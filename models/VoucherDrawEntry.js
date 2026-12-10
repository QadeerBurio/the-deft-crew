const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  campaign: { type: mongoose.Schema.Types.ObjectId, required: true, ref: 'VoucherCampaign' },
  user: { type: mongoose.Schema.Types.ObjectId, required: true, ref: 'User' },
  order: { type: String, required: true },
  status: { type: String, enum: ['entered', 'won', 'closed'], default: 'entered' },
}, { timestamps: true });

schema.index({ campaign: 1, user: 1 }, { unique: true });
schema.index({ campaign: 1, status: 1, order: 1 });
module.exports = mongoose.model('VoucherDrawEntry', schema);
