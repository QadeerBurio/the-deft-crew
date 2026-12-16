// models/Offer.js - UPDATED
const mongoose = require("mongoose");

const offerSchema = new mongoose.Schema({
  title: String,
  description: String,
  discountPercentage: Number,
  image: String,
  category: { 
    type: String, 
    required: true,
    enum: [
      "Restaurant",
      "Cafe & Coffee",
      "Food & Drinks",
      "Salon",
      "Spa & Wellness",
      "Health & Beauty",
      "Perfumes & Fragrances",
      "Fashion & Clothing",
      "Shoes & Footwear",
      "Bags & Accessories",
      "Electronics & Gadgets",
      "Mobile & Accessories",
      "Education & Institutes",
      "Travel & Tourism",
      "Hotels & Resorts",
      "Gym & Fitness",
      "Sports",
      "Entertainment",
      "Photography",
      "Services",
      "Others"
    ]
  },
  location: String,
  // "near me": map point for `location` (optional). Filled by services/geo/geocoder.js
  // after save, or set by hand (geoSource "manual").
  geo: {
    type: { type: String, enum: ["Point"] },
    coordinates: { type: [Number], default: undefined }, // [lng, lat]
  },
  geoSource: { type: String, enum: ["geocoded", "manual"] },
  // how precise the point is (exact = building/plus code, area = neighbourhood/street)
  geoPrecision: { type: String, enum: ["exact", "area"] },
  geoCity: { type: String }, // city Google matched (geocoded) or the city given by hand
  geoUpdatedAt: { type: Date },
  redeemInstructions: String,
  isOnline: Boolean,
  isInStore: Boolean,
  brand: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User"
  },
  // "archived": replaced by a newer offer of the same brand. Hidden from students and closed to new
  // claims, codes and scans; its claims and redemptions stay and still count in revenue, savings and
  // the brand's history. Offers saved before this field existed have no status: read them as active.
  status: { type: String, enum: ["active", "archived"], default: "active" },
  archivedAt: { type: Date, default: null },
  // the brand's "valid until": the end of that day in Karachi (utils/offerDates.parseValidUntil). After it the offer
  // is archived (services/offerExpiry.js) and routes treat it as ended at once. null = no end date.
  validUntil: { type: Date, default: null },
  
  university: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "University",
    default: null
  },
  // List of users who clicked "Claim" (Interested)
  claimedBy: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: "User"
  }],
  // List of actual purchases (The "Saving Money" part)
  redemptions: [
    {
      student: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      billAmount: Number,
      savedAmount: Number,
      redeemedAt: { type: Date, default: Date.now },
      promoCode: { type: String }, // Track which promo code was used
      promoCodeId: { type: mongoose.Schema.Types.ObjectId, ref: 'PromoCode' },
      // ✅ ADD THIS — Shopify / Woo order ID, for idempotency
    externalOrderId: { type: String, default: "" },
      // a loyalty reward applied to this bill (savedAmount then includes it); the breakdown is on the reward
      pointsRewardId: { type: mongoose.Schema.Types.ObjectId, default: undefined },
      checkoutBreakdown: { type: mongoose.Schema.Types.Mixed, default: undefined },
      loyaltyRewardId: { type: mongoose.Schema.Types.ObjectId, default: undefined },
      // feat/store-connect: a store order cancelled or refunded after it counted; left out of revenue (brandSales)
      reversedAt: { type: Date, default: undefined },
      reversedReason: { type: String, default: undefined },
    }
  ],
  
  // Track promo codes generated for this offer
  promoCodesGenerated: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'PromoCode'
  }]
}, { timestamps: true });

// Indexes
offerSchema.index({ brand: 1, isOnline: 1, isInStore: 1 });
offerSchema.index({ category: 1 });
// the minute end-date pass (services/offerExpiry) reads only offers with a past validUntil; offers without one fall outside the range
offerSchema.index({ validUntil: 1 });
offerSchema.index({ geo: "2dsphere" }, { sparse: true });
offerSchema.index({ 'claimedBy': 1 });
offerSchema.index({ 'redemptions.student': 1 });
offerSchema.index({ "redemptions.promoCodeId": 1 });
offerSchema.index({ "redemptions.externalOrderId": 1 });

// Any change to an offer (claim, redeem, webhook order, edit) clears the
// cached lists, so Brands / OfferScreen / My Discounts never show old data.
function clearOfferListCaches(doc) {
  try {
    const cache = require("../utils/cache");
    const brandId = doc?.brand?._id || doc?.brand;
    Promise.all([
      cache.del("offers:summary"),
      brandId ? cache.del(`offers:brand:${brandId}`) : null,
      cache.delPrefix("offers:claimed:"),
    ]).catch(() => {});
  } catch (e) {}
}

offerSchema.post("save", clearOfferListCaches);
offerSchema.post("findOneAndUpdate", clearOfferListCaches);
offerSchema.post("findOneAndDelete", clearOfferListCaches);
offerSchema.post("deleteOne", { document: true, query: false }, clearOfferListCaches);

// brand revenue (feat/brand-revenue): the revenue query's index, and any write clears the 60 s revenue cache
offerSchema.index({ brand: 1, "redemptions.redeemedAt": 1 });
require("../services/revenueCache").hookSchema(offerSchema);
module.exports = mongoose.model("Offer", offerSchema);