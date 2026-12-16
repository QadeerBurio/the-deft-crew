const express = require("express");
const mongoose = require("mongoose");
const multer = require("multer");
const Offer = require("../models/Offer");
const User = require("../models/User");
const RedemptionGuard = require("../models/RedemptionGuard");
const { recordSafe } = require("../services/domainEvents");
const loyalty = require("../services/loyalty");
const offerCheckout = require("../services/engagement/offerCheckout");
const Branch = require("../models/Branch");
// archived offers (replaced by a newer one) are hidden from students and closed to new claims, codes
// and scans; they stay in revenue, savings and the brand's history. No status = active (older offers).
// An offer past its "valid until" day (Karachi) counts as archived at once (services/offerExpiry.js archives it
// within a minute; utils/offerDates.js).
const { parseValidUntil, offerEnded, notEndedQuery, karachiDay } = require("../utils/offerDates");
const { firstName, brandStudent, brandStudentPopulate, universityOf } = require("../utils/brandStudent");
const notArchived = () => ({ status: { $ne: "archived" }, ...notEndedQuery() });
const isArchived = (offer) => offer?.status === "archived" || offerEnded(offer);
// an offer needs a way to redeem it: in-store (QR at the counter) and / or online (a promo code)
const NO_REDEEM_METHOD = "Choose how students redeem this offer: in-store (QR at the counter), online (promo code), or both.";
const auth = require("../middleware/auth.middleware");
const Notification = require("../models/Notification");
const Slider = require("../models/Slider");
const router = express.Router();
const { live } = require("../utils/liveRedemptions"); // reversed store orders aren't redemptions (fix/store-reversals)
const { uploadOffer } = require("../config/cloudinary");

// Shared cache (same instance as promoCode.routes.js, so clears reach both)
const cache = require("../utils/cache");
const { clearOfferCaches } = require("../utils/cache");
const { getBrandCitiesMap } = require("../utils/brandCities");
const { myClaimedOfferIds, withMyClaim, offerForStudent } = require("../utils/myClaims");
const { geocodeInBackground } = require("../services/geo/geocoder");
const RedemptionArchive = require("../models/RedemptionArchive");
const { TOTAL_KEYS } = require("../services/brandRevenue");
const brandSales = require("../services/brandSales"); // one sale per bill (store orders once), deleted / test accounts left out
const { onlineStoresFor } = require("../services/storeStatus");

// Offers/claims change all the time, never let a phone or proxy cache them
router.use((req, res, next) => {
  if (req.method === "GET") res.set("Cache-Control", "no-store");
  next();
});

// ?fresh=1 skips the server cache (pull-to-refresh)
const wantsFresh = (req) => req.query.fresh === "1" || req.query.fresh === "true";

const CACHE_TTL = 120;

// Pending scans live in the PendingScan collection (models/PendingScan.js, removed after 30 minutes)
const PendingScan = require("../models/PendingScan");
const GENERIC_500 = "Something went wrong. Please try again."; // 500s never send internal error text to the client

async function clearBrandCaches(brandId, userId) {
  await clearOfferCaches({ brandId: brandId?.toString(), userId: userId?.toString() });
}

// CREATE: Create new offer
router.post("/", auth, uploadOffer.single("image"), async (req, res) => {
  try {
    const user = await User.findById(req.userId).lean().select('role');
    
    if (!user || user.role !== "brand") {
      return res.status(403).json({ message: "Only brands allowed" });
    }

    let validUntil;
    try {
      validUntil = parseValidUntil(req.body.validUntil);
    } catch (e) {
      return res.status(400).json({ message: e.message });
    }
    if (req.body.isOnline !== "true" && req.body.isInStore !== "true") {
      return res.status(400).json({ message: NO_REDEEM_METHOD });
    }

    const offerData = {
      title: req.body.title,
      description: req.body.description,
      discountPercentage: req.body.discountPercentage,
      category: req.body.category,
      redeemInstructions: req.body.redeemInstructions,
      location: req.body.location,
      isOnline: req.body.isOnline === "true",
      isInStore: req.body.isInStore === "true",
      validUntil,
      brand: req.userId,
    };

    if (req.file) {
      offerData.image = req.file.path || req.file.secure_url || req.file.filename;
    }

    const offer = await Offer.create(offerData);

    // One active offer per brand: the previous one is archived, not deleted (it holds the brand's
    // claims and redemptions, so revenue, savings and history stay). Only after the new offer is saved, so a
    // failed save never leaves the brand with no live offer; only older ones (two saves at once keep the newest).
    await Offer.updateMany(
      { brand: req.userId, status: { $ne: "archived" }, _id: { $lt: offer._id } },
      { $set: { status: "archived", archivedAt: new Date() } }
    );

    await clearBrandCaches(req.userId);
// ✅ Broadcast new offer to students (fire-and-forget)
setImmediate(async () => {
  try {
    const pushGateway = require('../services/engagement/pushGateway');
    const result = await pushGateway.broadcastNewOffer(offer);
    console.log('[offer] broadcast:', result);
  } catch (e) {
    console.error('[offer] broadcast failed:', e.message);
  }
});
    res.json({
      message: "Offer created successfully. Old offers removed.",
      offer,
    });

    // "near me": map point for the offer address, after the response (never blocks the save)
    if (offer.isInStore && offer.location) {
      // the brand's city is added to the address and checked against the match
      geocodeInBackground(Offer, offer._id, [offer.location], { brandId: offer.brand });
    }
  } catch (err) {
    console.error("❌ Error creating offer:", err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// UPDATE: Modify existing offer
router.put("/:offerId", auth, uploadOffer.single("image"), async (req, res) => {
  try {
    const offer = await Offer.findById(req.params.offerId);

    if (!offer) return res.status(404).json({ message: "Offer not found" });
    if (isArchived(offer)) return res.status(410).json({ message: "This offer has ended" });
    
    if (offer.brand.toString() !== req.userId) {
      return res.status(403).json({ message: "Unauthorized" });
    }

    const locationBefore = offer.location || "";
    const updateData = {
      title: req.body.title || offer.title,
      description: req.body.description || offer.description,
      discountPercentage: req.body.discountPercentage || offer.discountPercentage,
      location: req.body.location || offer.location,
      redeemInstructions: req.body.redeemInstructions || offer.redeemInstructions,
      isOnline: req.body.isOnline !== undefined ? req.body.isOnline === "true" : offer.isOnline,
      isInStore: req.body.isInStore !== undefined ? req.body.isInStore === "true" : offer.isInStore,
    };
    if (!updateData.isOnline && !updateData.isInStore) return res.status(400).json({ message: NO_REDEEM_METHOD });
    if (req.body.validUntil !== undefined) {
      try {
        updateData.validUntil = parseValidUntil(req.body.validUntil);
      } catch (e) {
        return res.status(400).json({ message: e.message });
      }
    }

    if (req.file) {
      updateData.image = req.file.path || req.file.secure_url || req.file.filename;
    }

    Object.assign(offer, updateData);
    await offer.save();
    await clearBrandCaches(req.userId);

    res.json({ message: "Offer updated successfully", offer });

    // Retry missing coordinates on save, including when in-store is enabled.
    if ((offer.location || "") !== locationBefore || (offer.isInStore && !offer.geo?.coordinates?.length)) {
      geocodeInBackground(Offer, offer._id, offer.isInStore ? [offer.location] : [], { brandId: offer.brand, clearOnFail: true });
    }
  } catch (err) {
    console.error("❌ Error updating offer:", err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// READ: Get all offers belonging to the logged-in brand
router.get("/my-offers", auth, async (req, res) => {
  try {
    const user = await User.findById(req.userId).lean().select('role');
    
    if (!user || user.role !== "brand") {
      return res.status(403).json({ message: "Only brands allowed" });
    }

    const offers = await Offer.find({ brand: req.userId, ...notArchived() })
      .sort({ createdAt: -1 })
      .lean()
      .exec();

    res.json(offers);
  } catch (err) {
    console.error("[offer.routes.js]", err?.message || err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// CLAIM: Add offer to "My Discounts" - FIXED
router.post("/claim/:offerId", auth, async (req, res) => {
  try {
    const offer = await Offer.findById(req.params.offerId);
    if (!offer) return res.status(404).json({ message: "Offer not found" });
    if (isArchived(offer)) return res.status(410).json({ message: "This offer has ended" });

    // Check if already claimed
    if (offer.claimedBy.includes(req.userId)) {
      return res.status(400).json({ 
        message: "Voucher already in your 'My Discounts'",
        alreadyClaimed: true 
      });
    }

    offer.claimedBy.push(req.userId);
    await offer.save();
    // feat/app-growth: when it was claimed (claimedBy has no dates); once per student per offer, never throws
    await recordSafe("offer.claimed", `${offer._id}:${req.userId}`, { actor: req.userId, subject: { kind: "Offer", id: offer._id } });

    // Clear this student's claimed list AND the brand/summary lists (claimedBy changed)
    await clearBrandCaches(offer.brand, req.userId);

    res.json({ 
      message: "Discount added to your profile!", 
      offer,
      claimed: true
    });
  } catch (err) {
    console.error("Error claiming offer:", err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// GET: Student's active vouchers with redemption info - FIXED
router.get("/claimed", auth, async (req, res) => {
  try {
    const cacheKey = `offers:claimed:${req.userId}`;
    
    // Try cache first (skipped on ?fresh=1)
    if (!wantsFresh(req)) {
      const cached = await cache.get(cacheKey);
      if (cached) {
        return res.json(JSON.parse(cached));
      }
    }

    const claimedOffers = await Offer.find({ claimedBy: req.userId, ...notArchived() })
      .populate("brand", "name brandName logo websiteUrl city address isOnline isInStore")
      .lean()
      .exec();

    // Cities per brand (brand city + branch cities) for the city filter in the app
    const brandDocs = claimedOffers.map((o) => o.brand).filter((b) => b && b._id);
    const citiesMap = await getBrandCitiesMap(brandDocs);
    
    // Add redemption info to each offer
    const offersWithInfo = claimedOffers.map(offer => {
      const today = karachiDay(); // Karachi day, not the server's (fix/rewards-batch-a)
      
      const todayRedemptions = live(offer.redemptions).filter(r => {
        const redeemDate = new Date(r.redeemedAt);
        return r.student?.toString() === req.userId && karachiDay(redeemDate) === today;
      }) || [];
      
      // Only my own claim and redemptions; never other students' ids, bills or promo codes
      const { claimedBy, redemptions, promoCodesGenerated, ...offerFields } = offer;
      return {
        ...offerFields,
        claimedBy: [String(req.userId)],
        redemptions: live(redemptions).filter((r) => r.student?.toString() === String(req.userId)),
        redemptionsToday: todayRedemptions.length,
        maxRedemptionsPerDay: 2,
        canRedeem: todayRedemptions.length < 2,
        brandCities: offer.brand?._id
          ? citiesMap.get(offer.brand._id.toString()) || ["Karachi"]
          : ["Karachi"],
        isClaimed: true // Explicit flag
      };
    });
    
    // Cache for 30 seconds
    await cache.set(cacheKey, JSON.stringify(offersWithInfo), 30);
    
    res.json(offersWithInfo);
  } catch (err) {
    console.error("Error fetching claimed offers:", err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// UNCLAIM: Remove offer from "My Discounts"
// routes/offers.js - UNCLAIM with fixed Mongoose option
router.post("/unclaim/:offerId", auth, async (req, res) => {
  try {
    const offer = await Offer.findById(req.params.offerId);
    if (!offer) return res.status(404).json({ message: "Offer not found" });

    // ✅ FIXED: Use returnDocument: 'after' instead of new: true
    await Offer.findByIdAndUpdate(
      req.params.offerId,
      { $pull: { claimedBy: req.userId } },
      { returnDocument: 'after' } // ✅ Fixed deprecation
    );

    // Clear this student's claimed list AND the brand/summary lists
    await clearBrandCaches(offer.brand, req.userId);

    res.json({ message: "Offer unclaimed successfully" });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

router.post('/checkout-quote', auth, async (req, res) => {
  try {
    const { offerId, userId, billAmount, includeLoyaltyItem } = req.body || {};
    if (req.userRole !== 'brand') return res.status(403).json({ message: 'Only the brand can quote checkout' });
    if (![offerId, userId].every(id => mongoose.isObjectIdOrHexString(id))) {
      return res.status(400).json({ message: 'Invalid offer or student' });
    }
    const [offer, student] = await Promise.all([Offer.findById(offerId), User.exists({ _id: userId, role: 'student' })]);
    if (!offer || !student) return res.status(404).json({ message: 'Offer or student not found' });
    if (String(offer.brand) !== String(req.userId)) return res.status(403).json({ message: 'This offer belongs to another brand' });
    if (isArchived(offer)) return res.status(410).json({ message: 'This offer has ended' });
    const quote = await loyalty.quoteFor({ brandId: offer.brand, studentId: userId, offerId });
    const pointsRewards = await offerCheckout.readyRewards(offer.brand, userId);
    if (billAmount === undefined) return res.json({ loyalty: quote, pointsRewards });
    const checkout = await offerCheckout.quoteCheckout({ offer, studentId: userId, quote, bill: Number(billAmount), includeLoyaltyItem: includeLoyaltyItem === true, pointsRewards });
    const scan = await PendingScan.findOne({ student: userId, brand: offer.brand, offer: offer._id, status: 'pending', expiresAt: { $gt: new Date() } }).select('_id').lean();
    return res.json({
      loyalty: quote, pointsRewards, breakdown: checkout.breakdown,
      confirmation: {
        id: String(scan?._id || new mongoose.Types.ObjectId()), source: checkout.source,
        rewardId: checkout.rewardId, saved: checkout.breakdown.totalDiscount, bill: checkout.breakdown.bill,
      },
    });
  } catch (err) {
    if (err instanceof loyalty.LoyaltyError) return res.status(err.status).json({ message: err.message, code: err.code });
    console.error('[checkout-quote]', err);
    return res.status(500).json({ message: 'Could not calculate this checkout' });
  }
});

// REDEEM: Finalize payment and remove from active claims
router.post('/redeem-payment', auth, async (req, res) => {
  try {
    // only the brand that owns the offer (or an admin) can record a redemption on it
    const requester = await User.findById(req.userId).select('role').lean();
    if (!requester || !['brand', 'admin'].includes(requester.role)) {
      return res.status(403).json({ message: 'Only the brand can redeem' });
    }

    const { offerId, userId, billAmount } = req.body;
    if (!offerId || !userId || !billAmount) {
      return res.status(400).json({ message: 'Missing required fields' });
    }
    if (!mongoose.Types.ObjectId.isValid(String(offerId)) || !mongoose.Types.ObjectId.isValid(String(userId))) {
      return res.status(400).json({ message: 'Invalid offer or student' });
    }
    // feat/account-suspension: a suspended student's discounts are paused
    const paused = await require("../services/suspension").pausedStudent(userId);
    if (paused) return res.status(403).json(paused);

    const offer = await Offer.findById(offerId);
    if (!offer) return res.status(404).json({ message: 'Offer not found' });
    if (!(await require("../services/adminAccess").allowedFor(req.userId, "offers.manage", "POST /api/offers/redeem-payment")) && String(offer.brand) !== String(req.userId)) {
      return res.status(403).json({ message: 'This offer belongs to another brand' });
    }
    if (isArchived(offer)) return res.status(410).json({ message: "This offer has ended" });

    // optional branch: it must be one of the offer's brand's branches (brand A can't record at brand B's)
    const branchId = req.body.branchId || null;
    if (branchId && (!mongoose.Types.ObjectId.isValid(String(branchId)) || !(await Branch.exists({ _id: branchId, brand: offer.brand })))) {
      return res.status(403).json({ message: 'This branch belongs to another brand' });
    }

    const { confirmation, includeLoyaltyItem, applyRewardId } = req.body;
    if (confirmation && !mongoose.isObjectIdOrHexString(confirmation.id)) {
      return res.status(400).json({ message: 'Calculate the discount again before confirming.' });
    }
    const checkoutId = confirmation ? new mongoose.Types.ObjectId(confirmation.id) : new mongoose.Types.ObjectId();
    const duplicate = confirmation && live(offer.redemptions).find(r =>
      String(r._id) === String(checkoutId) && String(r.student) === String(userId) && r.checkoutBreakdown);
    if (duplicate) {
      return res.json({ message: 'Checkout already recorded.', duplicate: true, redemptionId: String(duplicate._id), savedAmount: duplicate.savedAmount, breakdown: duplicate.checkoutBreakdown });
    }

    const quote = await loyalty.quoteFor({ brandId: offer.brand, studentId: userId, offerId: offer._id, branchId });
    const discount = quote.applies ? quote.discountPct : Number(offer.discountPercentage) || 0;
    const bill = Number(billAmount);
    let checkout;
    try {
      checkout = await offerCheckout.quoteCheckout({
        offer, studentId: userId, quote, bill, includeLoyaltyItem: includeLoyaltyItem === true, legacyLoyaltyId: applyRewardId,
      });
    } catch (err) {
      if (err.code === 'ALREADY_USED' && err.earlier && String(err.earlier.student) === String(userId)) {
        return res.json({ message: 'Already recorded: this reward was applied to that bill.', duplicate: true, redemptionId: err.earlier.redemptionId, savedAmount: err.earlier.savedAmount, breakdown: err.earlier.breakdown });
      }
      if (err instanceof loyalty.LoyaltyError) return res.status(err.status).json({ message: err.message, code: err.code });
      throw err;
    }
    const breakdown = checkout.breakdown;
    const computedSaved = breakdown.totalDiscount;
    if (confirmation && (confirmation.source !== checkout.source || confirmation.rewardId !== checkout.rewardId || confirmation.saved !== computedSaved || confirmation.bill !== bill)) {
      return res.status(409).json({ code: 'DISCOUNT_CHANGED', message: 'The available discount changed. Calculate it again before confirming.' });
    }

    // Daily cap (Karachi day)
    const { dayKey } = require('../utils/karachiTime');
    const today = dayKey();

    const todayRedemptions = live(offer.redemptions).filter((r) => {
      const k = dayKey(new Date(r.redeemedAt));
      return r.student.toString() === userId && k === today;
    });

    const capMessage = 'You have already used this discount 2 times today. Please try again tomorrow.';
    if (todayRedemptions.length >= 2) {
      return res.status(400).json({ message: capMessage });
    }
    const holdUntil = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
    const checkoutKey = confirmation ? `checkout:${offer._id}:${userId}:${checkoutId}` : null;
    if (checkoutKey && !(await RedemptionGuard.takeSlot(checkoutKey, 1, 0, holdUntil))) {
      return res.status(409).json({ message: 'This checkout is already being recorded. Try again in a moment.' });
    }

    const capKey = `pay:${userId}:${offer._id}:${today}`;
    let gotSlot = false;
    let updated;
    let usedReward = null;
    let usedPointsReward = null;
    const redemptionId = checkoutId;
    const redemption = {
      _id: redemptionId, student: userId, billAmount: bill, savedAmount: computedSaved,
      redeemedAt: new Date(), checkoutBreakdown: breakdown,
    };
    try {
      gotSlot = await RedemptionGuard.takeSlot(capKey, 2, todayRedemptions.length, holdUntil);
      if (!gotSlot) {
        if (checkoutKey) await RedemptionGuard.releaseSlot(checkoutKey);
        return res.status(400).json({ message: capMessage });
      }
      if (checkout.source === 'loyalty') {
        usedReward = await loyalty.redeemWithReward(checkout.plan, { offerId: offer._id, redemption, actor: req.userId });
        updated = await Offer.findById(offer._id);
      } else if (checkout.source === 'points') {
        usedPointsReward = await offerCheckout.redeemPointsReward(checkout, { offer, studentId: userId, redemption, actor: req.userId });
        updated = await Offer.findById(offer._id);
      } else {
        updated = await Offer.findOneAndUpdate(
          { _id: offer._id, ...notArchived() },
          { $push: { redemptions: redemption } }, { returnDocument: 'after' }
        );
        if (!updated) throw new loyalty.LoyaltyError(410, 'OFFER_ENDED', 'This offer has ended');
      }
    } catch (err) {
      const recorded = await Offer.exists({ _id: offer._id, 'redemptions._id': redemptionId });
      if (!recorded) {
        if (gotSlot) await RedemptionGuard.releaseSlot(capKey);
        if (checkoutKey) await RedemptionGuard.releaseSlot(checkoutKey);
      }
      if (err.code === 'ALREADY_USED' && err.earlier && String(err.earlier.student) === String(userId)) {
        return res.json({ message: 'Already recorded: this reward was applied to that bill.', duplicate: true, redemptionId: err.earlier.redemptionId, savedAmount: err.earlier.savedAmount, breakdown: err.earlier.breakdown });
      }
      if (err instanceof loyalty.LoyaltyError) return res.status(err.status).json({ message: err.message, code: err.code });
      throw err;
    }

    const totalRedemptions = live(updated.redemptions).filter(
      (r) => String(r.student) === String(userId)
    );
    if (totalRedemptions.length >= 2) {
      await Offer.updateOne({ _id: offer._id }, { $pull: { claimedBy: userId } });
    }
    await recordSafe("offer.redeemed", String(redemptionId), {
      actor: req.userId, subject: { kind: "Offer", id: offer._id },
      data: { student: String(userId), billAmount: bill, savedAmount: computedSaved },
    });
    // one loyalty visit for this verified redemption (exactly once; never fails the redemption)
    // (reward mode: the visit counts as a stamp; the offer's own % applied, so no loyalty % is recorded)
    // every verified redemption goes to the counter (it decides: daily limit, offer / branch outside the program, ...)
    const loyaltyResult = await loyalty.creditSafe(redemptionId, { source: 'redeem-payment', branchId, actor: req.userId, discountPct: quote.applies ? discount : null });
    const loyaltyOutcome = loyalty.outcomeOf(loyaltyResult);
    if (usedReward) await loyalty.afterRewardUsed(usedReward, breakdown, req.userId);

    // Redemption changes claimedBy + redemptions → clear every list that shows them
    await clearBrandCaches(offer.brand, userId);

    // Close the student's pending scan at this brand
    try {
      await PendingScan.updateOne(
        { student: userId, brand: offer.brand, offer: offer._id, status: 'pending' },
        { $set: { status: 'processed', processedAt: new Date() } }
      );
    } catch (err) {
      console.error('Error marking scan as processed:', err.message);
    }

    // 🎯 Engagement hook — fires ONCE per (student, offer) using a stable dedupe key
    try {
      const { track } = require('../services/engagement');
      await track(userId.toString(), 'deal_redeemed', {
        meta: { offerId: offer._id.toString(), savedAmount: computedSaved },
        dedupeKey: `deal:${userId}:${offer._id}`,
      });
    } catch (e) {
      console.error('[engagement] deal_redeemed hook failed:', e.message);
    }

    // Notification (copy follows brand rules — lowercase, full stop, no emoji)
    await Notification.create({
      recipient: userId,
      title: 'payment successful.',
      description: checkout.source !== 'offer'
        ? `you saved rs ${computedSaved} at ${offer.title}. ${loyalty.breakdownText(breakdown)}.`
        : `you saved rs ${computedSaved} at ${offer.title}.`,
      type: 'System',
      icon: 'checkmark-circle',
      // push data: lets the student's app report this redemption once (ids only)
      metadata: {
        pushType: 'redemption',
        redemptionId: redemptionId ? String(redemptionId) : undefined,
        offerId: String(offer._id),
        ...(usedReward ? { breakdown, rewardId: String(usedReward._id) } : {}),
        ...(usedPointsReward ? { event: 'points_reward_used', route: 'Rewards', recipientId: String(userId), params: { usedRedemptionId: String(usedPointsReward._id) } } : {}),
      },
    }).catch(() => {});

    return res.json({
      message: 'Redemption successful! Voucher used.',
      offer: updated,
      redemptionsUsed: totalRedemptions.length,
      redemptionsRemaining: 2 - totalRedemptions.length,
      savedAmount: computedSaved,
      redemptionId: String(redemptionId),
      // the discount on the original bill: offer, reward, total, pay (and "give: <item>" for a free item)
      breakdown,
      ...(usedPointsReward ? { rewardUsed: { id: String(usedPointsReward._id), label: breakdown.reward.label, kind: breakdown.reward.kind } } : {}),
      ...(usedReward ? { rewardUsed: { id: String(usedReward._id), label: usedReward.label, kind: usedReward.kind } } : {}),
      // loyalty: what this redemption did ({ credited, reason, message: "visit counted" / "visit already counted today" / ...})
      ...(quote.applies ? { loyalty: { ...loyaltyOutcome, discountPct: discount, tierName: quote.tierName } }
        : loyaltyOutcome && loyaltyResult?.reason !== 'no-program' && loyaltyResult?.reason !== 'not-enabled' ? { loyalty: { ...loyaltyOutcome, mode: quote.mode || null } } : {}),
    });
  } catch (err) {
    console.error('Error in redeem-payment:', err);
    return res.status(500).json({ message: GENERIC_500 });
  }
});

// GET: View specific brand's offers
// A brand's offers. Admins and the brand itself get every claim and redemption (dashboards);
// students and guests get only their own (utils/myClaims offerForStudent), like /claimed.
router.get("/brand/:brandId", auth, async (req, res) => {
  try {
    const cacheKey = `offers:brand:${req.params.brandId}`;
    const seesAll = (await require("../services/adminAccess").allowedFor(req.userId, "brands.view", "GET /api/offers/brand/:brandId")) || (req.userRole === "brand" && String(req.userId) === String(req.params.brandId));
    // feat/account-suspension: a suspended brand's offers are hidden from students (its own portal is blocked anyway)
    const hiddenBrand = !seesAll && await require("../services/suspension").isHidden(req.params.brandId);
    const send = (offers) =>
      res.json(hiddenBrand ? [] : seesAll ? offers : offers.map((o) => offerForStudent(o, req.isGuest ? null : req.userId)));

    if (!wantsFresh(req)) {
      const cached = await cache.get(cacheKey);
      if (cached) {
        return send(JSON.parse(cached));
      }
    }

    const offers = await Offer.find({ brand: req.params.brandId, ...notArchived() })
      .populate("brand", "name logo category websiteUrl")
      .lean()
      .exec();

    await cache.set(cacheKey, JSON.stringify(offers || []), CACHE_TTL);

    send(offers || []);
  } catch (err) {
    res.json([]);
  }
});

// GET: Offers summary
// { brandId: [offer] } for every brand. The shared, cached part has no claims; each response
// adds only the caller's own (claimedBy: [me] or []), never other students' ids.
router.get("/summary", auth, async (req, res) => {
  try {
    const cacheKey = 'offers:summary';
    let summaryMap = null;

    if (!wantsFresh(req)) {
      const cached = await cache.get(cacheKey);
      if (cached) summaryMap = JSON.parse(cached);
    }

    if (!summaryMap) {
      const offers = await Offer.aggregate([
        { $match: notArchived() },
        {
          $group: {
            _id: "$brand",
            offers: {
              $push: {
                _id: "$_id",
                title: "$title",
                discountPercentage: "$discountPercentage",
                category: "$category",
                image: "$image",
                isOnline: "$isOnline",
                isInStore: "$isInStore"
              }
            }
          }
        }
      ]);

      summaryMap = {};
      offers.forEach(item => {
        summaryMap[item._id] = item.offers;
      });

      await cache.set(cacheKey, JSON.stringify(summaryMap), CACHE_TTL);
    }

    const me = req.isGuest ? null : req.userId;
    const mine = await myClaimedOfferIds(me);
    const result = {};
    const hiddenBrands = await require("../services/suspension").hiddenOwners(); // feat/account-suspension: suspended brands' offers are hidden
    for (const [brandId, list] of Object.entries(summaryMap)) {
      if (hiddenBrands.has(String(brandId))) continue;
      result[brandId] = (list || []).map((o) => withMyClaim(o, mine, me));
    }

    res.json(result);
  } catch (err) {
    console.error("[offer.routes.js]", err?.message || err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// STATS: Total student savings
router.get("/my-total-savings", auth, async (req, res) => {
  try {
    // Aggregations don't cast: req.userId is a string, redemptions.student an ObjectId.
    // Not a valid id (e.g. a guest token) → nothing to count.
    if (!mongoose.Types.ObjectId.isValid(req.userId)) {
      return res.json({ totalSaved: 0, redemptionCount: 0 });
    }
    const uid = new mongoose.Types.ObjectId(req.userId);

    // First $match uses the redemptions.student index (only offers I redeemed), then the
    // second keeps only my own redemptions inside them. Was $unwind over every offer first.
    const result = await Offer.aggregate([
      { $match: { "redemptions.student": uid } },
      { $unwind: "$redemptions" },
      { $match: { "redemptions.student": uid } },
      {
        // a reversed store order (refunded after it counted: reversedAt set) saved nothing and is no redemption
        $group: {
          _id: null,
          totalSaved: { $sum: { $cond: [{ $ifNull: ["$redemptions.reversedAt", false] }, 0, "$redemptions.savedAmount"] } },
          redemptionCount: { $sum: { $cond: [{ $ifNull: ["$redemptions.reversedAt", false] }, 0, 1] } }
        }
      }
    ]);

    const stats = result[0] || { totalSaved: 0, redemptionCount: 0 };

    // redemptions at brands whose account was deleted still count
    // (rows without an offer are a deleted brand's older promo-code sales, kept for revenue only: not counted here, as before)
    const archived = (await RedemptionArchive.find({ kind: "redemption", student: uid }).select("savedAmount offerId").lean()).filter((r) => r.offerId);

    res.json({
      totalSaved: stats.totalSaved + archived.reduce((s, r) => s + (r.savedAmount || 0), 0),
      redemptionCount: stats.redemptionCount + archived.length
    });
  } catch (err) {
    console.error("[offer.routes.js]", err?.message || err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// The signed-in user's OWN recorded redemptions (brand scan or promo code), newest first.
// Only { redemptionId, offerId, redeemedAt } and, when one is stored, savedAmount (the PKR the student saved: their
// own number, Meta's Purchase value on the phone after their consent); no bill, offer details or user data. A 0 or
// missing amount is left out (the archive's default is 0). Older app builds ignore the extra field.
// ?since=<ISO date> narrows it; never more than 30 days back. Used by the app to report
// tdc_discount_redeemed to Meta (with the student's consent, checked on the phone).
const MY_REDEMPTIONS_MAX_DAYS = 30;
// { savedAmount } only for a stored positive number (PKR, rounded to paisa); otherwise nothing
const savedOf = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? { savedAmount: Math.round(v * 100) / 100 } : {});
const MY_REDEMPTIONS_LIMIT = 100;
router.get("/my-redemptions", auth, async (req, res) => {
  try {
    // auth lets guests through (no header, "guest-token-2024"); this route needs a real account
    if (req.isGuest || !mongoose.Types.ObjectId.isValid(req.userId)) {
      return res.status(401).json({ message: "Sign in to see your redemptions" });
    }
    const uid = String(req.userId);

    const floor = new Date(Date.now() - MY_REDEMPTIONS_MAX_DAYS * 24 * 60 * 60 * 1000);
    const since = req.query.since ? new Date(String(req.query.since)) : null;
    const from = since && !Number.isNaN(since.getTime()) && since > floor ? since : floor;

    const offers = await Offer.find({ "redemptions.student": req.userId })
      .select("_id redemptions._id redemptions.student redemptions.redeemedAt redemptions.reversedAt redemptions.savedAmount")
      .lean();

    const redemptions = [];
    for (const offer of offers) {
      for (const r of offer.redemptions || []) {
        if (!r?._id || String(r.student) !== uid) continue; // someone else's redemption of the same offer
        if (r.reversedAt) continue; // a store order cancelled / refunded after it counted
        const at = new Date(r.redeemedAt);
        if (Number.isNaN(at.getTime()) || at < from) continue;
        redemptions.push({ redemptionId: String(r._id), offerId: String(offer._id), redeemedAt: at.toISOString(), ...savedOf(r.savedAmount) });
      }
    }
    // redemptions at brands whose account was deleted: same ids as before the deletion
    const archived = await RedemptionArchive.find({ kind: "redemption", student: req.userId, redeemedAt: { $gte: from } })
      .select("redemptionId offerId redeemedAt savedAmount")
      .lean();
    for (const r of archived) {
      if (!r.redemptionId || !r.offerId) continue;
      redemptions.push({ redemptionId: String(r.redemptionId), offerId: String(r.offerId), redeemedAt: new Date(r.redeemedAt).toISOString(), ...savedOf(r.savedAmount) });
    }
    redemptions.sort((a, b) => (a.redeemedAt < b.redeemedAt ? 1 : -1));
    res.json({ redemptions: redemptions.slice(0, MY_REDEMPTIONS_LIMIT) });
  } catch (err) {
    console.error("Error in my-redemptions:", err.message);
    res.status(500).json({ message: "Could not load redemptions" });
  }
});

// REPORT: Brand's list of students who claimed offers
// one row of the brand's claims: first name and university only (feat/brand-privacy)
function claimRow(offer, student) {
  const studentRedemptions = live(offer.redemptions).filter((r) => r.student.toString() === student._id.toString());
  const shown = brandStudent(student);
  return {
    _id: student._id,
    name: shown.name,
    universityName: shown.university || "N/A",
    offerId: offer._id.toString(),
    offerTitle: offer.title || 'Offer',
    discountPercentage: offer.discountPercentage || 0,
    claimedAt: offer.createdAt,
    redemptionsCount: studentRedemptions.length,
    totalSaved: studentRedemptions.reduce((sum, r) => sum + r.savedAmount, 0),
  };
}

// POST /claimed-users/match (feat/brand-privacy): the brand's manual check. It types the name, roll number and
// university from the student's card; the server compares them and answers with the matching claims (first name +
// university). The brand never receives a roll number or e-mail; 20 checks a minute per brand.
const claimMatchLimit = require("express-rate-limit").rateLimit({
  windowMs: 60_000, limit: 20, keyGenerator: (req) => String(req.userId), standardHeaders: true, legacyHeaders: false,
  message: { message: "Too many checks. Wait a minute and try again." },
});
router.post("/claimed-users/match", auth, claimMatchLimit, async (req, res) => {
  try {
    const user = await User.findById(req.userId).lean().select('role');
    if (!user || user.role !== "brand") return res.status(403).json({ message: "Only brands allowed" });
    const norm = (v) => String(v ?? "").trim().toLowerCase().replace(/\s+/g, " ");
    const want = { name: norm(req.body?.name), rollNo: norm(req.body?.rollNo), university: norm(req.body?.university) };
    if (!want.name || !want.rollNo || !want.university) {
      return res.status(400).json({ message: "Enter the student's name, roll number and university." });
    }
    const offers = await Offer.find({ brand: req.userId })
      .populate({ path: "claimedBy", select: "name rollNo university universityName", populate: { path: "university", select: "name" } })
      .lean();
    const matches = offers.flatMap((offer) => (offer.claimedBy || []).filter((st) => st &&
      norm(st.name) === want.name && norm(st.rollNo) === want.rollNo && norm(universityOf(st)) === want.university)
      .map((st) => claimRow(offer, st)));
    res.json(matches);
  } catch (err) {
    console.error("[offer.routes] claim match:", err?.message || err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

router.get("/claimed-users", auth, async (req, res) => {
  try {
    const user = await User.findById(req.userId).lean().select('role');
    
    if (!user || user.role !== "brand") {
      return res.status(403).json({ message: "Only brands allowed" });
    }

    const offers = await Offer.find({ brand: req.userId })
      .populate(brandStudentPopulate("claimedBy"))
      .lean()
      .exec();

    res.json(offers.flatMap((offer) => (offer.claimedBy || []).filter(Boolean).map((student) => claimRow(offer, student))));
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// REPORT: Brand's total savings/sales report - ENHANCED to include promo codes
router.get("/savings-report", auth, async (req, res) => {
  try {
    // the brand's sales (services/brandSales.js): a store order once (not as a promo use and a redemption), each
    // promo code's own discount, test accounts left out (deleted students kept, without a name)
    // ?from=&to= (YYYY-MM-DD) are Karachi days, worked out here (feat/brand-revenue): the browser's own timezone no
    // longer moves a sale to the next day. Without them: all time, as before.
    const { periodOf } = require("../services/brandRevenue");
    const range = req.query.from || req.query.to ? periodOf({ period: "custom", from: req.query.from || req.query.to, to: req.query.to || req.query.from }) : { from: null, to: null };
    const rows = await brandSales.salesRows({ brandIds: [req.userId], from: range.from, to: range.to, populate: true });
    const brandUser = await User.findById(req.userId).select("platform").lean();
    // where each code was used: the store it was made on, else the brand's platform ("none" = checked by hand)
    const brandPlatform = brandUser?.platform || 'none';
    const out = rows.sort((a, b) => new Date(b.at) - new Date(a.at)).map((r) => ({
      // first name and university only (feat/brand-privacy)
      name: r.student ? firstName(r.student.name) : "N/A",
      university: r.student?.university?.name || r.student?.universityName || "N/A",
      brand: r.offerTitle || 'Brand',
      bill: r.bill,
      saved: r.saved,
      paid: r.paid,
      date: r.at,
      redemptionType: r.redemptionType,
      platform: r.redemptionType === "qr" ? "in-store" : r.provider || brandPlatform,
      promoCode: r.promoCode,
      offerId: r.offerId,
      offerImage: r.offerImage,
      discountPercentage: r.discountPercentage,
      externalOrderId: r.externalOrderId || null,
    }));
    // ?page= (feat/brand-revenue): filtered, sorted and paged here, with the totals of every matching row; without it,
    // every row as before. q (first name, offer, promo code), type (qr | promo), platform, sort (date | bill | saved |
    // name | brand), dir (asc | desc)
    if (req.query.page == null) return res.json(out);
    const q = String(req.query.q || "").trim().toLowerCase();
    let list = out.filter((r) => (!q || [r.name, r.brand, r.promoCode].some((v) => String(v || "").toLowerCase().includes(q)))
      && (!["qr", "promo"].includes(req.query.type) || r.redemptionType === req.query.type)
      && (!req.query.platform || req.query.platform === "all" || r.platform === req.query.platform));
    const key = ["date", "bill", "saved", "name", "brand"].includes(req.query.sort) ? req.query.sort : "date";
    const dir = req.query.dir === "asc" ? 1 : -1;
    const val = (r) => (key === "date" ? new Date(r.date).getTime() : ["bill", "saved"].includes(key) ? Number(r[key]) || 0 : String(r[key] || "").toLowerCase());
    list = [...list].sort((x, y) => (val(x) < val(y) ? -dir : val(x) > val(y) ? dir : 0));
    const pageSize = Math.min(Math.max(parseInt(req.query.pageSize, 10) || 50, 1), 200);
    const pages = Math.max(1, Math.ceil(list.length / pageSize));
    const page = Math.min(Math.max(parseInt(req.query.page, 10) || 1, 1), pages);
    const sum = (k) => list.reduce((t, r) => t + (r[k] || 0), 0);
    const byOffer = new Map();
    for (const r of list) byOffer.set(r.brand, (byOffer.get(r.brand) || 0) + 1);
    const top = [...byOffer.entries()].sort((x, y) => y[1] - x[1])[0];
    res.json({ items: list.slice((page - 1) * pageSize, page * pageSize), total: list.length, page, pages, pageSize,
      totals: { bill: sum("bill"), saved: sum("saved"), paid: sum("paid"), online: list.filter((r) => r.redemptionType === "promo").length,
        inStore: list.filter((r) => r.redemptionType === "qr").length, averageDiscount: list.length ? sum("saved") / list.length : 0, topOffer: top ? top[0] : null } });
  } catch (err) {
    if (err instanceof TypeError) return res.status(400).json({ message: err.message });
    console.error("Error in savings-report:", err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// GET: Fetch offer image
router.get("/:offerId/image", auth, async (req, res) => {
  try {
    const offer = await Offer.findById(req.params.offerId)
      .select('image title brand')
      .lean()
      .exec();

    if (!offer) {
      return res.status(404).json({ message: "Offer not found" });
    }
    
    res.json({
      offerId: offer._id,
      title: offer.title,
      image: offer.image,
      brand: offer.brand
    });
  } catch (err) {
    console.error("[offer.routes.js]", err?.message || err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// GET: Fetch offer images with filters - SHOW ONLY APPROVED BRANDS' OFFERS
router.get("/images/all", auth, async (req, res) => {
  try {
    const { brandId, category, limit = 100 } = req.query;
    
    const filter = {
      image: { $ne: null, $ne: '' },
      ...notArchived(),
    };
    
    if (brandId) filter.brand = brandId;
    if (category) filter.category = category;

    const cacheKey = `offers:images:approved:${JSON.stringify(filter)}`;
    
    // feat/account-suspension: suspended brands' offers are left out after the cache (so a suspension acts at once)
    const sendImages = async (response) => {
      const offers = await require("../services/suspension").dropHidden(response.offers || [], (o) => o.brand?.id);
      if (offers.length === (response.offers || []).length) return res.json(response);
      return res.json({ ...response, count: offers.length, approvedBrandOffers: offers.length, offers });
    };
    const cached = await cache.get(cacheKey);
    if (cached) {
      return sendImages(JSON.parse(cached));
    }

    const offers = await Offer.find(filter)
      .select('_id title image brand discountPercentage category isOnline isInStore')
      .populate({
        path: 'brand',
        select: 'name logo brandApprovalStatus role',
        match: { 
          role: 'brand',
          brandApprovalStatus: 'approved'
        }
      })
      .lean()
      .exec();

    const validOffers = offers.filter(offer => {
      if (!offer.brand || !offer.brand._id) return false;
      if (offer.brand.brandApprovalStatus !== 'approved') return false;
      if (!offer.image || offer.image === null || offer.image === '') return false;
      if (offer.image.includes('via.placeholder.com') || 
          offer.image.includes('placeholder')) return false;
      return true;
    });

    const response = {
      count: validOffers.length,
      totalOffers: offers.length,
      approvedBrandOffers: validOffers.length,
      offers: validOffers.map(offer => ({
        offerId: offer._id,
        title: offer.title || 'Offer',
        image: offer.image,
        brand: {
          id: offer.brand._id,
          name: offer.brand.name || 'Brand',
          logo: offer.brand.logo || null,
          approved: offer.brand.brandApprovalStatus === 'approved'
        },
        discountPercentage: offer.discountPercentage || 0,
        category: offer.category || 'General',
        isOnline: offer.isOnline || false,
        isInStore: offer.isInStore || false
      }))
    };

    await cache.set(cacheKey, JSON.stringify(response), 300);

    await sendImages(response);
  } catch (err) {
    console.error('Error fetching offer images:', err);
    res.status(500).json({ 
      message: GENERIC_500,
      offers: [],
      count: 0,
      totalOffers: 0,
      approvedBrandOffers: 0
    });
  }
});


// ============= QR SCAN ROUTES =============

// POST - Student scans QR and sends data
router.post("/scan-verify", auth, async (req, res) => {
  try {
    // The student is whoever is signed in: their details come from their own account, never from the
    // request body, and the brand comes from the offer (a student can't queue a scan for someone else).
    if (req.isGuest || !mongoose.Types.ObjectId.isValid(String(req.userId))) {
      return res.status(401).json({ success: false, message: "Sign in to use this discount" });
    }
    const { offerId } = req.body;
    if (!offerId || !mongoose.Types.ObjectId.isValid(String(offerId))) {
      return res.status(400).json({ success: false, message: "Missing required student information" });
    }
    const me = await User.findById(req.userId).select("name rollNo email university universityName role").populate("university", "name").lean();
    if (!me || me.role !== "student") {
      return res.status(403).json({ success: false, message: "Only students can scan a discount" });
    }

    const offer = await Offer.findById(offerId);
    if (!offer) {
      return res.status(404).json({ success: false, message: "Offer not found" });
    }
    if (isArchived(offer)) return res.status(410).json({ success: false, message: "This offer has ended" });
    const brandDoc = await User.findById(offer.brand).select("brandName name").lean();
    const studentId = String(me._id);
    const name = me.name;
    const rollNo = me.rollNo;
    const email = me.email;
    const university = me.university;
    const brandId = String(offer.brand);
    const brandName = brandDoc?.brandName || brandDoc?.name;
    const offerTitle = offer.title;
    const discountPercentage = offer.discountPercentage;

    const today = karachiDay(); // Karachi day, not the server's (fix/rewards-batch-a)
    
    const todayRedemptions = live(offer.redemptions).filter(r => {
      const redeemDate = new Date(r.redeemedAt);
      return r.student.toString() === studentId && karachiDay(redeemDate) === today;
    });
    
    if (todayRedemptions.length >= 2) {
      return res.status(400).json({ 
        success: false, 
        message: "You have already used this discount 2 times today. Please try again tomorrow.",
        redemptionsUsed: todayRedemptions.length,
        maxRedemptions: 2
      });
    }
    
    let universityName = '';
    if (typeof university === 'string') {
      universityName = university;
    } else if (university && typeof university === 'object') {
      universityName = university.name || me.universityName || 'University';
    } else {
      universityName = 'University';
    }

    // one pending scan per student per brand (a unique index): a repeat scan, or two at the same
    // moment, gets the scan that is already waiting
    const existingScan = await PendingScan.findOne({ student: studentId, brand: brandId, status: 'pending' });
    if (existingScan) {
      return res.json({
        success: true,
        message: 'Student already scanned',
        scanId: String(existingScan._id),
        student: existingScan.toScan(),
        redemptionsUsed: todayRedemptions.length,
        maxRedemptions: 2
      });
    }

    let scan;
    try {
      scan = await PendingScan.create({
        student: studentId,
        brand: brandId,
        offer: offer._id,
        name: name || 'Student',
        rollNo: rollNo || 'N/A',
        universityName,
        email: email || '',
        offerTitle: offerTitle || 'Offer',
        discountPercentage: discountPercentage || 0,
        brandName: brandName || 'Brand',
        redemptionsUsed: todayRedemptions.length,
        maxRedemptions: 2,
      });
    } catch (err) {
      if (err?.code !== 11000) throw err;
      scan = await PendingScan.findOne({ student: studentId, brand: brandId, status: 'pending' });
      if (!scan) throw err;
      return res.json({
        success: true,
        message: 'Student already scanned',
        scanId: String(scan._id),
        student: scan.toScan(),
        redemptionsUsed: todayRedemptions.length,
        maxRedemptions: 2
      });
    }

    // 🚫 No engagement hook here — /redeem-payment is the only place that awards points

    res.json({
      success: true,
      message: 'Student data received successfully',
      scanId: String(scan._id),
      student: scan.toScan(),
      redemptionsUsed: todayRedemptions.length,
      maxRedemptions: 2
    });
  } catch (err) {
    console.error("Error in scan-verify:", err);
    res.status(500).json({ success: false, message: GENERIC_500 });
  }
});

// GET - Brand checks for pending student scans
router.get("/pending-scans", auth, async (req, res) => {
  try {
    const user = await User.findById(req.userId).lean().select('role');
    
    if (!user || user.role !== "brand") {
      return res.status(403).json({ message: "Only brands allowed" });
    }
    
    const brandScans = (await PendingScan.find({ brand: req.userId, status: 'pending', expiresAt: { $gt: new Date() } })
      .sort({ scannedAt: 1 })
      .limit(50)).map((scan) => scan.toScan());
    
    const formattedScans = brandScans.map(scan => ({
      // first name and university only (feat/brand-privacy); the stored scan is unchanged
      studentId: scan.studentId,
      name: firstName(scan.name),
      university: scan.universityName || scan.university || 'University',
      universityName: scan.universityName || scan.university || 'University',
      offerId: scan.offerId,
      offerTitle: scan.offerTitle,
      discountPercentage: scan.discountPercentage,
      scannedAt: scan.scannedAt,
      status: scan.status,
      redemptionsUsed: scan.redemptionsUsed || 0,
      maxRedemptions: scan.maxRedemptions || 2
    }));

    // Loyalty (FLAG_LOYALTY_V2): show the student's tier and use its % (redeem-payment applies the same)
    const pointsRewards = await offerCheckout.readyRewardsByStudent(req.userId, formattedScans.map(s => s.studentId));
    for (const s of formattedScans) {
      s.pointsRewards = pointsRewards.get(s.studentId) || [];
      const q = await loyalty.quoteFor({ brandId: req.userId, studentId: s.studentId, offerId: s.offerId });
      // reward mode: the offer's usual % stays; show the stamps and any waiting reward
      if (q.mode === "reward") { s.loyalty = { mode: "reward", stamps: q.stamps, needed: q.needed, visitsToReward: q.visitsToReward, reward: q.reward, available: q.available, limitReached: q.limitReached, countsAsVisit: q.countsAsVisit }; continue; }
      if (!q.applies) continue;
      s.offerDiscountPercentage = s.discountPercentage;
      s.discountPercentage = q.discountPct;
      s.loyalty = { tierName: q.tierName, discountPct: q.discountPct, visits: q.visits, nextVisitNumber: q.nextVisitNumber, nextTier: q.nextTier, visitsBeforeNextTier: q.visitsBeforeNextTier, countsAsVisit: q.countsAsVisit };
    }

    res.json(formattedScans);
  } catch (err) {
    console.error("Error fetching pending scans:", err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// POST - Mark scan as processed
router.post("/scan-processed", auth, async (req, res) => {
  try {
    const { studentId } = req.body;
    // only the brand the scan was made for (or an admin) can close it
    const requester = await User.findById(req.userId).select("role").lean();
    if (!requester || !["brand", "admin"].includes(requester.role)) {
      return res.status(403).json({ success: false, message: "Only the brand can close a scan" });
    }
    
    if (!studentId) {
      return res.status(400).json({ success: false, message: "Student ID required" });
    }
    
    if (!mongoose.Types.ObjectId.isValid(String(studentId))) {
      return res.status(404).json({ success: false, message: "Scan not found" });
    }
    const filter = { student: studentId, status: 'pending' };
    if (!(await require("../services/adminAccess").allowedFor(req.userId, "offers.manage", "POST /api/offers/scan-processed"))) filter.brand = req.userId; // a brand closes only its own scans
    const r = await PendingScan.updateMany(filter, { $set: { status: 'processed', processedAt: new Date() } });
    const found = r.modifiedCount > 0;
    
    if (found) {
      res.json({ success: true, message: "Scan marked as processed" });
    } else {
      res.status(404).json({ success: false, message: "Scan not found" });
    }
  } catch (err) {
    console.error("[offer.routes.js]", err?.message || err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// GET - Check if student can scan
router.get("/can-scan/:offerId", auth, async (req, res) => {
  try {
    const { offerId } = req.params;
    const userId = req.userId;
    
    const offer = await Offer.findById(offerId);
    if (!offer) {
      return res.status(404).json({
        canScan: false,
        message: "Offer not found"
      });
    }
    if (isArchived(offer)) return res.json({ canScan: false, message: "This offer has ended" });
    
    const today = karachiDay(); // Karachi day, not the server's (fix/rewards-batch-a)
    
    const todayRedemptions = live(offer.redemptions).filter(r => {
      const redeemDate = new Date(r.redeemedAt);
      return r.student.toString() === userId && karachiDay(redeemDate) === today;
    });
    
    const canScan = todayRedemptions.length < 2;
    
    res.json({
      canScan,
      redemptionsUsed: todayRedemptions.length,
      maxRedemptions: 2,
      remainingRedemptions: 2 - todayRedemptions.length,
      message: canScan ? "You can scan and redeem" : "You have already used this discount 2 times today"
    });
  } catch (err) {
    console.error("[offer.routes.js]", err?.message || err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// GET - Get a specific student by ID
router.get("/student/:studentId", auth, async (req, res) => {
  try {
    // a student's details: their own, or for an admin
    if (String(req.params.studentId) !== String(req.userId)) {
      const requester = mongoose.Types.ObjectId.isValid(String(req.userId)) ? await User.findById(req.userId).select("role").lean() : null;
      if (!(await require("../services/adminAccess").allowedFor(req.userId, "students.view", "GET /api/offers/student/:studentId"))) return res.status(403).json({ message: "Not allowed" });
    }
    const user = await User.findById(req.params.studentId)
      .select('name email rollNo university')
      .populate('university', 'name')
      .lean();
    
    if (!user) {
      return res.status(404).json({ message: "Student not found" });
    }
    
    const universityName = user.university?.name || 'N/A';
    
    res.json({
      _id: user._id,
      name: user.name || 'Student',
      email: user.email || '',
      rollNo: user.rollNo || 'N/A',
      universityName: universityName
    });
  } catch (err) {
    console.error("[offer.routes.js]", err?.message || err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// Public: approved brands with their offers (guest "top discounts" on Home).
// Two queries (was one per brand) and a 120 s shared cache ("brands:" prefix, cleared on offer
// writes and brand approval). Same response shape as before.
const BRANDSS_CACHE_KEY = "brands:brandss";
router.get("/brandss", async (req, res) => {
  try {
    // feat/account-suspension: suspended brands are left out after the cache (so a suspension acts at once)
    const sendBrands = async (body) => {
      const hiddenBrands = await require("../services/suspension").hiddenOwners();
      if (!hiddenBrands.size) return res.type("json").send(body);
      const parsed = JSON.parse(body);
      const brands = (parsed.brands || []).filter((b) => !hiddenBrands.has(String(b._id)));
      return res.json({ ...parsed, count: brands.length, brands });
    };
    const cached = await cache.get(BRANDSS_CACHE_KEY);
    if (cached) return sendBrands(cached);

    const brands = await User.find({ role: "brand", brandApprovalStatus: "approved" })
      .select("name logo category description location")
      .lean()
      .exec();

    const offers = brands.length
      ? await Offer.find({ brand: { $in: brands.map((b) => b._id) }, ...notArchived() })
          .select("brand title description discountPercentage category image isOnline isInStore location createdAt")
          .lean()
          .exec()
      : [];
    const byBrand = new Map();
    for (const { brand, ...offer } of offers) {
      const k = String(brand);
      if (!byBrand.has(k)) byBrand.set(k, []);
      byBrand.get(k).push(offer);
    }

    const brandsWithOffers = brands.map((brand) => {
      const list = byBrand.get(String(brand._id)) || [];
      return { ...brand, offersCount: list.length, offers: list };
    });

    const body = JSON.stringify({
      success: true,
      count: brandsWithOffers.length,
      brands: brandsWithOffers
    });
    await cache.set(BRANDSS_CACHE_KEY, body, CACHE_TTL);
    await sendBrands(body);
  } catch (err) {
    console.error("Error fetching brands:", err);
    res.status(500).json({ 
      success: false, 
      message: GENERIC_500 
    });
  }
});


// ==================== GENERATE PROMO CODE FROM OFFER ====================
router.post("/generate-promo/:offerId", auth, async (req, res) => {
  try {
    const { offerId } = req.params;
    const studentId = req.userId;
    
    const offer = await Offer.findById(offerId)
      .populate('brand', 'name')
      .lean();

    if (!offer || isArchived(offer)) {
      return res.status(offer ? 410 : 404).json({
        success: false,
        message: offer ? "This offer has ended" : "Offer not found"
      });
    }
    
    if (!offer.claimedBy.includes(studentId)) {
      return res.status(403).json({ 
        success: false, 
        message: "You must claim this offer first" 
      });
    }
    
    if (!offer.isOnline) {
      return res.status(400).json({ 
        success: false, 
        message: "This offer is not available online" 
      });
    }
    
    const PromoCode = require("../models/PromoCode");
    const existingActive = await PromoCode.findOne({
      offer: offerId,
      student: studentId,
      status: 'active'
    });
    
    if (existingActive) {
      return res.status(400).json({
        success: false,
        message: "You already have an active promo code for this offer",
        promoCode: existingActive.code
      });
    }
    
    const today = karachiDay(); // Karachi day, not the server's (fix/rewards-batch-a)
    
    const todayRedemptions = live(offer.redemptions).filter(r => {
      const redeemDate = new Date(r.redeemedAt);
      return r.student.toString() === studentId && karachiDay(redeemDate) === today;
    });
    
    if (todayRedemptions.length >= 2) {
      return res.status(400).json({
        success: false,
        message: "You have already used this discount 2 times today",
        redemptionsUsed: todayRedemptions.length,
        maxRedemptions: 2
      });
    }
    
    const brandPrefix = offer.brand?.name?.substring(0, 3).toUpperCase() || 'TDC';
    const random = Math.random().toString(36).substring(2, 8).toUpperCase();
    const promoCode = `${brandPrefix}${random}`;
    
    const newPromoCode = await PromoCode.create({
      code: promoCode,
      offer: offerId,
      student: studentId,
      brand: offer.brand._id,
      discountPercentage: offer.discountPercentage,
      offerTitle: offer.title,
      brandName: offer.brand?.name || 'Brand',
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      maxUses: 1
    });
    
    await Offer.findByIdAndUpdate(offerId, {
      $push: { promoCodesGenerated: newPromoCode._id }
    });
    
    await Notification.create({
      recipient: studentId,
      title: "🎉 Promo Code Generated!",
      description: `Your promo code ${promoCode} for ${offer.title} is ready. Use it at checkout to get ${offer.discountPercentage}% OFF!`,
      type: "System",
      icon: "ticket-outline"
    });
    
    res.json({
      success: true,
      message: "Promo code generated successfully",
      promoCode: {
        code: newPromoCode.code,
        offerTitle: newPromoCode.offerTitle,
        brandName: newPromoCode.brandName,
        discountPercentage: newPromoCode.discountPercentage,
        expiresAt: newPromoCode.expiresAt,
        qrData: newPromoCode.qrData
      }
    });
    
  } catch (err) {
    console.error("Error generating promo from offer:", err);
    res.status(500).json({ 
      success: false, 
      message: GENERIC_500 
    });
  }
});

// ==================== GET OFFER WITH PROMO CODE INFO ====================
router.get("/:offerId/promo-info", auth, async (req, res) => {
  try {
    const { offerId } = req.params;
    const userId = req.userId;
    
    const PromoCode = require("../models/PromoCode");
    
    const offer = await Offer.findById(offerId)
      .populate('brand', 'name logo')
      .lean();
    
    if (!offer) {
      return res.status(404).json({ 
        success: false, 
        message: "Offer not found" 
      });
    }
    
    const hasClaimed = offer.claimedBy.includes(userId);
    
    const activePromo = await PromoCode.findOne({
      offer: offerId,
      student: userId,
      status: 'active'
    }).lean();
    
    const today = karachiDay(); // Karachi day, not the server's (fix/rewards-batch-a)
    
    const todayRedemptions = live(offer.redemptions).filter(r => {
      const redeemDate = new Date(r.redeemedAt);
      return r.student.toString() === userId && karachiDay(redeemDate) === today;
    });
    
    const totalRedemptions = live(offer.redemptions).filter(r => 
      r.student.toString() === userId
    );
    
    res.json({
      success: true,
      offer: {
        id: offer._id,
        title: offer.title,
        discountPercentage: offer.discountPercentage,
        isOnline: offer.isOnline,
        isInStore: offer.isInStore
      },
      userStatus: {
        hasClaimed,
        hasActivePromo: !!activePromo,
        activePromo: activePromo ? {
          code: activePromo.code,
          expiresAt: activePromo.expiresAt,
          qrData: activePromo.qrData
        } : null,
        redemptionsToday: todayRedemptions.length,
        maxRedemptionsPerDay: 2,
        totalRedemptions: totalRedemptions.length,
        maxTotalRedemptions: 2,
        canGeneratePromo: hasClaimed && 
                          offer.isOnline && 
                          !activePromo && 
                          todayRedemptions.length < 2 &&
                          totalRedemptions.length < 2
      }
    });
    
  } catch (err) {
    console.error("Error getting promo info:", err);
    res.status(500).json({ 
      success: false, 
      message: GENERIC_500 
    });
  }
});

// GET: Full redemption list for a specific brand (admin view)
router.get("/brand/:brandId/redemptions", auth, async (req, res) => {
  try {
    const { brandId } = req.params;

    const requester = await User.findById(req.userId).lean().select('role');
    if (!requester) {
      return res.status(403).json({ message: "Unauthorized" });
    }
    if (!(await require("../services/adminAccess").allowedFor(req.userId, "brands.view", "GET /api/offers/brand/:brandId/redemptions")) && requester.role !== 'brand') {
      return res.status(403).json({ message: "Only admins or the brand can view this" });
    }
    if (requester.role === 'brand' && req.userId !== brandId) {
      return res.status(403).json({ message: "You can only view your own redemptions" });
    }
    if (!mongoose.Types.ObjectId.isValid(String(brandId))) return res.status(404).json({ message: "Brand not found" });

    // the same sales as the brand's own pages and admin "brand revenue" (services/brandSales.js)
    const rows = await brandSales.salesRows({ brandIds: [brandId], populate: true });
    const brandUser = await User.findById(brandId).select("platform").lean();
    const brandPlatform = brandUser?.platform || 'none';
    const forBrand = requester.role === 'brand'; // feat/brand-privacy: a brand sees first name + university only
    const list = rows.sort((a, b) => new Date(b.at) - new Date(a.at)).map((r) => ({
      studentName: r.student ? (forBrand ? firstName(r.student.name) : r.student.name || "N/A") : "N/A",
      ...(forBrand ? {} : { rollNo: r.student?.rollNo || "N/A", email: r.student?.email || "", phone: r.student?.phone || "" }),
      university: r.student?.university?.name || r.student?.universityName || "N/A",
      offerTitle: r.offerTitle || "Offer",
      offerImage: r.offerImage,
      discountPercentage: r.discountPercentage || 0,
      bill: r.bill,
      saved: r.saved,
      paid: r.paid,
      date: r.at,
      redemptionType: r.redemptionType,
      platform: r.redemptionType === "qr" ? "in-store" : r.provider || brandPlatform,
      promoCode: r.promoCode,
      studentId: r.studentId,
      externalOrderId: r.externalOrderId || null,
    }));
    const f = brandSales.figures(rows);

    res.json({
      success: true,
      redemptions: list,
      stats: {
        totalRedemptions: f.totalRedemptions,
        totalRevenue: f.totalRevenue,
        totalBill: f.totalBill,
        totalSaved: f.totalSaved,
        uniqueStudents: f.uniqueStudents,
        onlineCount: f.promoCount,
        inStoreCount: f.qrCount,
        onlineSaved: f.promoSaved,
        inStoreSaved: f.qrSaved
      }
    });
  } catch (err) {
    console.error("Error fetching brand redemptions:", err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// ============================================================
// GET: All Brands Revenue Summary (Admin view)
// ============================================================
router.get("/admin/brands-revenue", auth, async (req, res) => {
  try {
    const admin = await User.findById(req.userId).lean().select('role');
    if (!(await require("../services/adminAccess").allowedFor(req.userId, "revenue.view", "GET /api/offers/admin/brands-revenue"))) {
      return res.status(403).json({ message: "Only admins allowed" });
    }
    const { testRule, realUserFilter, ruleConfigured } = require("../services/analytics/accountRules");
    const rule = testRule();

    // test brands are left out like test students (services/analytics/accountRules.js)
    const brands = await User.find({ role: 'brand', ...realUserFilter(rule) })
      .select('name brandName logo category brandApprovalStatus platform address phone email websiteUrl isOnline isInStore createdAt')
      .lean();

    // every sale once (services/brandSales.js): store orders once, each promo's own discount, test
    // students left out; deleted brands from their archived redemptions
    const rows = await brandSales.salesRows({ includeArchived: true, rule });
    const byBrand = new Map();
    for (const r of rows) { if (!byBrand.has(r.brand)) byBrand.set(r.brand, []); byBrand.get(r.brand).push(r); }
    const offerCounts = new Map();
    for (const o of await Offer.find({}).select("brand").lean()) offerCounts.set(String(o.brand), (offerCounts.get(String(o.brand)) || 0) + 1);

    // the store each brand really has (platform + connection status), never keys
    const stores = await onlineStoresFor(brands.map((b) => b._id));

    const brandsWithRevenue = brands.map(brand => {
      const brandId = brand._id.toString();
      const figures = { ...brandSales.figures(byBrand.get(brandId) || []), offersCount: offerCounts.get(brandId) || 0 };
      return {
        _id: brand._id,
        name: brand.brandName || brand.name || 'Brand',
        logo: brand.logo || null,
        category: brand.category || 'General',
        approvalStatus: brand.brandApprovalStatus || 'pending',
        platform: stores.get(String(brand._id))?.platform || 'none',
        onlineStore: stores.get(String(brand._id)) || { platform: 'none', status: 'none', storeUrl: '' },
        websiteUrl: brand.websiteUrl || '',
        address: brand.address || '',
        phone: brand.phone || '',
        email: brand.email || '',
        createdAt: brand.createdAt,
        isOnline: brand.isOnline || false,
        isInStore: brand.isInStore || false,

        ...figures,
      };
    });

    brandsWithRevenue.sort((a, b) => b.totalRevenue - a.totalRevenue);

    // brands whose account was deleted: their archived redemptions (by real students), one total
    const deletedRows = byBrand.get("deleted") || [];
    const deletedFigures = brandSales.figures(deletedRows);
    const deletedBrands = { count: new Set(deletedRows.map((r) => r.deletionId)).size };
    for (const k of TOTAL_KEYS) deletedBrands[k] = deletedFigures[k] || 0;
    const byDeletion = new Map();
    for (const r of deletedRows) byDeletion.set(r.deletionId, (byDeletion.get(r.deletionId) || 0) + r.paid);

    // the grand totals from the rows themselves: students who used several brands counted once
    const all = brandSales.figures(rows.filter((r) => r.brand === "deleted" || brandsWithRevenue.some((b) => String(b._id) === r.brand)));
    const brandsWithRevenueCount = brandsWithRevenue.filter(b => b.totalRevenue > 0).length + [...byDeletion.values()].filter((v) => v > 0).length;

    res.json({
      success: true,
      summary: {
        totalBrands: brands.length,
        brandsWithRevenue: brandsWithRevenueCount,
        totalRevenue: all.totalRevenue,
        totalBill: all.totalBill,
        totalSaved: all.totalSaved,
        totalRedemptions: all.totalRedemptions,
        uniqueStudents: all.uniqueStudents,
        averageRevenue: brandsWithRevenueCount > 0
          ? Math.round(all.totalRevenue / brandsWithRevenueCount)
          : 0,
        deletedBrands,
        excluded: { test: ruleConfigured(rule) ? "test accounts (METRICS_TEST_* variables)" : "no test accounts set up" },
        kept: "sales by deleted students (they happened), shown without a name",
      },
      brands: brandsWithRevenue,
    });
  } catch (err) {
    console.error("Error in brands-revenue:", err);
    res.status(500).json({ message: GENERIC_500 });
  }
});

// Phase A: the permission each admin route needs (middleware/adminAccess.js; shadow mode until adminRbacEnforce).
// { inline }: an own-or-admin route; its handler checks the permission itself.
require("../middleware/adminAccess").applyPermissions(router, {
  "GET /admin/brands-revenue": "revenue.view",
  "POST /redeem-payment": {"inline":"offers.manage"},
  "GET /brand/:brandId": {"inline":"brands.view"},
  "POST /scan-processed": {"inline":"offers.manage"},
  "GET /student/:studentId": {"inline":"students.view"},
  "GET /brand/:brandId/redemptions": {"inline":"brands.view"},
}, "offer.routes.js");

module.exports = router;
