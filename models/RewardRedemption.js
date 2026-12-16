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
    voucherEligibility: [{ _id: false, metric: String, matched: Boolean, observed: mongoose.Schema.Types.Mixed }],
    voucherUniversity: mongoose.Schema.Types.ObjectId,
    universityStockSlot: Number,
    voucherClaimDay: String,
    dailyStockSlot: Number,
    weeklyStockSlot: Number,
    voucherClaimWeek: String,
    voucherGender: String,
    genderStockSlot: Number,
    branchStockSlot: Number,
    voucherUserSlot: Number,
    voucherOwner: mongoose.Schema.Types.ObjectId,
    voucherConflictGroup: String,
    voucherConflictOwner: mongoose.Schema.Types.ObjectId,
    voucherGiftable: Boolean,
    giftVersion: Number,
    giftInvite: {
      type: new mongoose.Schema({ tokenDigest: String, emailDigest: String, expiresAt: Date }, { _id: false }),
      default: undefined, select: false,
    },
    giftedAt: Date,
    voucherCampaign: { type: mongoose.Schema.Types.ObjectId, ref: 'VoucherCampaign' },
    campaignUserSlot: Number,
    campaignIssueSlot: Number,
    voucherIssueSource: String,
    voucherReminderAt: Date,
    voucherFirstShownAt: Date,
    cashbackAwardedAt: Date,
    voucherAutoIssued: Boolean,
    voucherIssuedNotifiedAt: Date,
    walletId: mongoose.Schema.Types.ObjectId,
    walletUseKey: String,
    walletLockUntil: Date,
    wallet: {
      type: new mongoose.Schema({
        mode: { type: String, enum: ['pick_one', 'pass', 'repeat'] },
        completionPoints: Number,
        usage: { uses: Number, unlimited: Boolean, frequency: String, cooldownDays: Number },
        entries: [{ _id: false, reward: mongoose.Schema.Types.ObjectId, brand: mongoose.Schema.Types.ObjectId,
          brandName: String, title: String, description: String, benefit: mongoose.Schema.Types.Mixed,
          rules: mongoose.Schema.Types.Mixed,
        }],
      }, { _id: false }), default: undefined,
    },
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
    bill: { billAmount: Number, discountAmount: Number, amountDue: Number, regularDiscountAmount: Number, voucherDiscountAmount: Number },

    snapshot: {
      title: String,
      benefit: { kind: String, value: Number, item: String, buyQty: Number, getQty: Number, minBillAmount: Number, maxDiscountAmount: Number, maxBillAmount: Number },
      description: String,
      terms: String,
      voucher: {
        type: new mongoose.Schema({
          version: Number, blackoutDates: [String], minimumOrder: Number, branchStock: [{ _id: false, branch: mongoose.Schema.Types.ObjectId, stock: Number }], eligibleItems: [String], excludedItems: [String], branchIds: [mongoose.Schema.Types.ObjectId], weekdays: [Number], startTime: String, endTime: String, dineInOnly: Boolean, regularDiscountPercent: Number, orderModes: [String],
        }, { _id: false }), default: undefined,
      },
      kind: String,
      // how this code can be redeemed, copied from the reward at claim (feat/redeem-methods): ["qr"], ["code"] or
      // ["qr", "code"]. Codes issued before it have none: utils/redeemMethod derives today's behaviour for them
      redeemMethods: { type: [String], default: undefined },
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

redemptionSchema.index({ walletId: 1, walletUseKey: 1 }, {
  unique: true, partialFilterExpression: { walletUseKey: { $exists: true } },
});

redemptionSchema.index({ voucherCampaign: 1, voucherOwner: 1 }, {
  unique: true, partialFilterExpression: { voucherOwner: { $exists: true } },
});
redemptionSchema.index({ 'giftInvite.tokenDigest': 1 }, {
  unique: true, partialFilterExpression: { 'giftInvite.tokenDigest': { $exists: true } },
});

redemptionSchema.index({ user: 1, voucherConflictGroup: 1 }, {
  unique: true, partialFilterExpression: { voucherConflictGroup: { $exists: true } },
});
redemptionSchema.index({ voucherConflictOwner: 1, voucherConflictGroup: 1 }, {
  unique: true, partialFilterExpression: { voucherConflictGroup: { $exists: true } },
});

redemptionSchema.index({ reward: 1, voucherClaimWeek: 1, weeklyStockSlot: 1 }, {
  unique: true, partialFilterExpression: { weeklyStockSlot: { $exists: true } },
});
redemptionSchema.index({ reward: 1, voucherGender: 1, genderStockSlot: 1 }, {
  unique: true, partialFilterExpression: { genderStockSlot: { $exists: true } },
});
redemptionSchema.index({ reward: 1, usedBranch: 1, branchStockSlot: 1 }, {
  unique: true, partialFilterExpression: { branchStockSlot: { $exists: true } },
});

// brand revenue (feat/brand-revenue): the revenue query's index, and any write clears the 60 s revenue cache
redemptionSchema.index({ usedBy: 1, status: 1, usedAt: 1 });
require("../services/revenueCache").hookSchema(redemptionSchema);
module.exports = mongoose.model('RewardRedemption', redemptionSchema);