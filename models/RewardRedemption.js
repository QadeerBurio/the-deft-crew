// models/RewardRedemption.js
const mongoose = require('mongoose');

const redemptionSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    reward: { type: mongoose.Schema.Types.ObjectId, ref: 'Reward', required: true, index: true },

    // ✅ snapshot of the reward's brand at redemption time
    // (so if admin edits the reward later, we still know which brand it belonged to)
    rewardBrand: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },

    brandStockSlot: Number,
    voucherProfile: { university: mongoose.Schema.Types.ObjectId, gender: String, city: String, verified: Boolean },
    voucherUniversity: mongoose.Schema.Types.ObjectId,
    universityStockSlot: Number,
    voucherClaimDay: String,
    dailyStockSlot: Number,
    voucherUserSlot: Number,
    voucherCampaign: { type: mongoose.Schema.Types.ObjectId, ref: 'VoucherCampaign' },
    campaignUserSlot: Number,
    campaignIssueSlot: Number,
    usedBranch: mongoose.Schema.Types.ObjectId,
    code: { type: String, required: true, unique: true, index: true },
    costPoints: { type: Number, required: true, min: 0 },

    status: {
      type: String,
      enum: ['active', 'used', 'expired', 'cancelled'],
      default: 'active',
      index: true,
    },

    expiresAt: { type: Date, required: true, index: true },
    usedAt: { type: Date, default: null },

    // ✅ which brand marked it used (audit trail)
    usedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },

    cancelledAt: { type: Date, default: null },

    offerRedemptionId: { type: mongoose.Schema.Types.ObjectId, default: undefined },
    bill: { billAmount: Number, discountAmount: Number, amountDue: Number },

    snapshot: {
      title: String,
      benefit: { kind: String, value: Number, item: String, minBillAmount: Number, maxDiscountAmount: Number, maxBillAmount: Number },
      description: String,
      terms: String,
      voucher: {
        type: new mongoose.Schema({
          version: Number, blackoutDates: [String], minimumOrder: Number, branchIds: [mongoose.Schema.Types.ObjectId], weekdays: [Number], startTime: String, endTime: String, dineInOnly: Boolean,
        }, { _id: false }), default: undefined,
      },
      kind: String,
      brand: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      brands: { type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }], default: undefined },
    },

    promoCode: { type: String, default: null },
    note: { type: String, default: '' },
  },
  { timestamps: true }
);

redemptionSchema.index({ 'snapshot.brands': 1, createdAt: -1 });
redemptionSchema.index({ user: 1, reward: 1, status: 1 });

redemptionSchema.index({ reward: 1, rewardBrand: 1, brandStockSlot: 1 }, {
  unique: true, partialFilterExpression: { brandStockSlot: { $exists: true } },
});

redemptionSchema.index({ reward: 1, voucherUniversity: 1, universityStockSlot: 1 }, {
  unique: true, partialFilterExpression: { universityStockSlot: { $exists: true } },
});
redemptionSchema.index({ reward: 1, voucherClaimDay: 1, dailyStockSlot: 1 }, {
  unique: true, partialFilterExpression: { dailyStockSlot: { $exists: true } },
});

redemptionSchema.index({ reward: 1, user: 1, voucherUserSlot: 1 }, {
  unique: true, partialFilterExpression: { voucherUserSlot: { $exists: true } },
});

redemptionSchema.index({ voucherCampaign: 1, user: 1, campaignUserSlot: 1 }, {
  unique: true, partialFilterExpression: { campaignUserSlot: { $exists: true } },
});
redemptionSchema.index({ voucherCampaign: 1, campaignIssueSlot: 1 }, {
  unique: true, partialFilterExpression: { campaignIssueSlot: { $exists: true } },
});

module.exports = mongoose.model('RewardRedemption', redemptionSchema);