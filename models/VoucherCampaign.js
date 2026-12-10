const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  title: { type: String, required: true },
  description: String,
  active: { type: Boolean, default: false },
  strategy: { type: String, enum: ['fixed', 'choose', 'equal', 'weighted', 'stock'], default: 'fixed' },
  pool: [{ _id: false, reward: { type: mongoose.Schema.Types.ObjectId, ref: 'Reward' }, weight: Number }],
  audience: {
    students: [mongoose.Schema.Types.ObjectId], universities: [mongoose.Schema.Types.ObjectId],
    genders: [String], cities: [String],
  },
  groups: [{ type: mongoose.Schema.Types.ObjectId, ref: 'VoucherGroup' }],
  issueLimit: Number,
  startsAt: Date,
  endsAt: Date,
}, { timestamps: true });

module.exports = mongoose.model('VoucherCampaign', schema);
