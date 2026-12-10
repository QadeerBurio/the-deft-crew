const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  title: { type: String, required: true },
  description: String,
  active: { type: Boolean, default: false },
  distribution: { type: String, enum: ['open', 'promo', 'event_qr', 'auto', 'draw', 'spin'], default: 'open' },
  giftable: Boolean,
  exclusiveGroup: String,
  priority: Number,
  drawAt: Date,
  drawCompletedAt: Date,
  trigger: {
    type: new mongoose.Schema({ kind: String, text: String, number: Number }, { _id: false }), default: undefined,
  },
  automation: {
    cursor: mongoose.Schema.Types.ObjectId,
    birthdayDate: String,
    leaseUntil: Date,
    nextRunAt: Date,
  },
  unlockDigest: { type: String, select: false },
  scope: { type: String, enum: ['single', 'pick_one', 'pass'], default: 'single' },
  strategy: { type: String, enum: ['fixed', 'choose', 'equal', 'weighted', 'stock'], default: 'fixed' },
  pool: [{ _id: false, reward: { type: mongoose.Schema.Types.ObjectId, ref: 'Reward' }, weight: Number, group: { type: mongoose.Schema.Types.ObjectId, ref: 'VoucherGroup' } }],
  audience: {
    students: [mongoose.Schema.Types.ObjectId], universities: [mongoose.Schema.Types.ObjectId],
    genders: [String], cities: [String],
  },
  eligibility: {
    type: new mongoose.Schema({
      match: { type: String, enum: ['all', 'any'] }, excludedStudents: [mongoose.Schema.Types.ObjectId],
      rules: [{ _id: false, metric: String, days: Number, minimum: Number, value: String, date: Date }],
    }, { _id: false }), default: undefined,
  },
  groups: [{ type: mongoose.Schema.Types.ObjectId, ref: 'VoucherGroup' }],
  funding: {
    type: new mongoose.Schema({
      payer: { type: String, enum: ['brand', 'tdc', 'split'] },
      brandPercent: Number, costPerRedemption: Number,
    }, { _id: false }), default: undefined,
  },
  approval: {
    type: new mongoose.Schema({
      internalRequired: Boolean, brandRequired: Boolean,
      internalState: { type: String, enum: ['draft', 'review', 'approved'] },
      requiredBrands: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
      brandApprovals: [{ _id: false, brand: mongoose.Schema.Types.ObjectId, approvedAt: Date }],
      approvedBy: mongoose.Schema.Types.ObjectId, approvedAt: Date,
    }, { _id: false }), default: undefined,
  },
  createdBy: mongoose.Schema.Types.ObjectId,
  excludedGroups: [{ type: mongoose.Schema.Types.ObjectId, ref: 'VoucherGroup' }],
  issueLimit: Number,
  completionPoints: Number,
  usage: {
    type: new mongoose.Schema({ uses: Number, unlimited: Boolean, frequency: String, cooldownDays: Number }, { _id: false }),
    default: undefined,
  },
  startsAt: Date,
  endsAt: Date,
}, { timestamps: true });

module.exports = mongoose.model('VoucherCampaign', schema);
