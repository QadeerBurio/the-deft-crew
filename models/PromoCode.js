// models/PromoCode.js
const mongoose = require("mongoose");
const crypto = require("crypto");

function isStudentPromo() {
  return !this.shopifySaveKey;
}

const promoSchema = new mongoose.Schema({
  code: { type: String, required: true, unique: true, uppercase: true, trim: true },
  offer: { type: mongoose.Schema.Types.ObjectId, ref: "Offer", required: isStudentPromo },
  student: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: isStudentPromo },
  brand: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },

  discountPercentage: { type: Number, required: true },
  offerTitle: { type: String, required: true },
  brandName: { type: String, required: true },

  status: { type: String, enum: ['active', 'used', 'expired', 'cancelled'], default: 'active' },
  usedAt: Date,
  usedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  redeemedVia: { type: String, enum: ['manual', 'webhook'], default: 'manual' },
  externalOrderId: { type: String, default: "" },
  externalAmount: { type: Number, default: 0 },

 externalProvider: {
  type: String,
  enum: ['none', 'shopify', 'woocommerce', 'custom'],
  default: 'none',
},
externalDiscountId: { type: String, default: "" },
  // feat/store-connect: the code on the brand's connected store. created = it exists there (or the store checks it
  // with tdc: custom website, WooCommerce plugin); failed = the store refused it twice, so the code was not issued
  // (status cancelled) and the brand can retry it from Store Connect
  // feat/store-connect: an unpaid order on a connected store (the WordPress plugin reports it at checkout) holds the
  // code for that order: other orders and the checkout check see it as in use; it is counted when that order is paid,
  // released if it is cancelled, and a hold older than 48 hours (COD: 7 days) no longer blocks other orders
  storeClaim: {
    orderId: { type: String },
    connection: { type: mongoose.Schema.Types.ObjectId, ref: "BrandStoreConnection" },
    at: { type: Date },
    cod: { type: Boolean }, // a cash-on-delivery order holds the code 7 days (others 48 hours)
  },
  storeSync: {
    status: { type: String, enum: ["created", "failed"] },
    platform: { type: String },
    attempts: { type: Number, default: 0 },
    lastError: { type: String, default: "" },
    at: { type: Date },
  },
  shopifySaveKey: String,
  shopifySaveFingerprint: String,
  shopifyDiscountType: { type: String, enum: ["percentage", "fixed_amount"] },
  shopifyStartsAt: Date,

  expiresAt: { type: Date, required: isStudentPromo, default: () => new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) },
  maxUses: { type: Number, default: 1 },
  usedCount: { type: Number, default: 0 },

  qrData: String,
  generatedAt: { type: Date, default: Date.now },
  ipAddress: String,
  userAgent: String,
}, { timestamps: true });

promoSchema.index({ shopifySaveKey: 1 }, {
  name: "unique_shopify_discount_save",
  unique: true,
  partialFilterExpression: { shopifySaveKey: { $type: "string" } },
});
promoSchema.index({ student: 1, status: 1 });
promoSchema.index({ brand: 1, status: 1 });
promoSchema.index({ offer: 1, student: 1 });
promoSchema.index({ expiresAt: 1 });

// ✅ FIX: call next() — this was the hanging bug
promoSchema.pre('save', function () {
  if (!this.qrData) {
    this.qrData = JSON.stringify({
      code: this.code,
      offerId: this.offer?.toString(),
      studentId: this.student?.toString(),
      brandId: this.brand?.toString(),
      discount: this.discountPercentage,
      generatedAt: this.generatedAt,
    });
  }
});

// Codes use crypto randomness (fix/rewards-batch-a): 6 characters from 32 easy-to-read ones (no I, O, 0, 1)
// after the brand prefix, so a code can't be guessed from another one.
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const randomPart = (length) => Array.from({ length }, () => CODE_ALPHABET[crypto.randomInt(0, CODE_ALPHABET.length)]).join("");

promoSchema.statics.generateUniqueCode = async function (prefix = '') {
  let attempts = 0;
  while (attempts < 20) {
    attempts++;
    const random = randomPart(6);
    const code = prefix ? `${prefix}${random}` : random;
    const existing = await this.findOne({ code }).lean();
    if (!existing) return code;
  }
  throw new Error('Failed to generate a unique promo code');
};

promoSchema.statics.generateFormattedCode = function (brandName) {
  const prefix = brandName.substring(0, 3).toUpperCase();
  return `${prefix}${randomPart(4)}`;
};

module.exports = mongoose.model("PromoCode", promoSchema);