// models/Reward.js
const mongoose = require('mongoose');

const audienceSchema = new mongoose.Schema({
  students: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
  universities: [{ type: mongoose.Schema.Types.ObjectId, ref: 'University' }],
  cities: [String],
  genders: [{ type: String, enum: ["Male", "Female"] }],
}, { _id: false });

const benefitSchema = new mongoose.Schema({
  kind: { type: String, enum: ['percent', 'amount', 'item', 'bogo', 'combo', 'upgrade', 'entry', 'cashback', 'custom'], required: true },
  value: Number,
  minBillAmount: Number,
  maxDiscountAmount: Number,
  maxBillAmount: Number,
  item: String,
  buyQty: Number,
  getQty: Number,
}, { _id: false });

const announcementSchema = new mongoose.Schema({
  status: { type: String, enum: ['draft', 'queued', 'sent', 'cancelled'], required: true },
  recipientStudent: { type: mongoose.Schema.Types.ObjectId, default: null },
  audience: { type: audienceSchema, default: undefined },
  afterStudent: { type: mongoose.Schema.Types.ObjectId, default: null },
  leaseUntil: { type: Date, default: null },
}, { _id: false });

const rewardSchema = new mongoose.Schema(
  {
    title: { type: String, required: true },
    description: { type: String, default: '' },
    brand: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    brands: { type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }], default: undefined },
    voucher: { type: new mongoose.Schema({
      version: Number, poolOnly: Boolean, claimStartsAt: Date, claimEndsAt: Date, hardEndsAt: Date, validHours: Number, blackoutDates: [String], totalStock: Number, dailyCap: Number, weeklyCap: Number,
      genderStock: [{ _id: false, gender: String, stock: Number }],
      branchStock: [{ _id: false, branch: mongoose.Schema.Types.ObjectId, stock: Number }], minimumOrder: Number,
      universityStock: [{ _id: false, university: mongoose.Schema.Types.ObjectId, stock: Number }],
      eligibleItems: [String], excludedItems: [String], branchIds: [mongoose.Schema.Types.ObjectId], weekdays: [Number], startTime: String, endTime: String, dineInOnly: Boolean, regularDiscountPercent: Number, orderModes: [String],
    }, { _id: false }), default: undefined },
    brandTerms: {
      type: [new mongoose.Schema({
        brand: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
        benefit: { type: benefitSchema, default: undefined },
        stock: Number,
        perUserLimit: Number,
        terms: String,
      }, { _id: false })], default: undefined,
    },
    recipientStudent: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    audience: { type: audienceSchema, default: undefined },
    benefit: { type: benefitSchema, default: undefined },
    redemptionMode: { type: String, enum: ['shared', 'per_brand'], default: 'shared' },
    claimMode: { type: String, enum: ['points', 'free'], default: 'points' },
    announcement: { type: announcementSchema, default: undefined },
    image: { type: String, default: '' },
    costPoints: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
    stock: { type: Number, default: null },
    perUserLimit: { type: Number, default: 1 },
    active: { type: Boolean, default: true },
    // how students redeem it (feat/redeem-methods): ["qr"] (QR at counter), ["code"] (promo code) or both. Unset on
    // rewards made before: a QR brand voucher is ["qr"], anything else ["code"] (utils/redeemMethod); never rewritten
    redeemMethods: { type: [String], default: undefined },
    kind: {
      type: String,
      enum: ['promo_code', 'brand_perk', 'tdc_card_discount'],
      default: 'promo_code',
    },
    validDays: { type: Number, default: 30 },
  },
  { timestamps: true }
);

// ✅ Index for fast "rewards for this brand" queries
rewardSchema.index({ brand: 1, active: 1 });
rewardSchema.index({ brands: 1, active: 1 });
rewardSchema.index({ active: 1, recipientStudent: 1, costPoints: 1 });

rewardSchema.index({ 'announcement.status': 1, 'announcement.leaseUntil': 1, createdAt: 1 });

module.exports = mongoose.model('Reward', rewardSchema);