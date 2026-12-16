// routes/promoCode.routes.js
const express = require("express");
const mongoose = require("mongoose");
const router = express.Router();
const PromoCode = require("../models/PromoCode");
const Offer = require("../models/Offer");
const User = require("../models/User");
const Notification = require("../models/Notification");
const { recordSafe } = require("../services/domainEvents");
const loyalty = require("../services/loyalty");
const auth = require("../middleware/auth.middleware");
const storeCodes = require("../services/storeCodes");
const { live } = require("../utils/liveRedemptions"); // reversed store orders aren't redemptions (fix/store-reversals)
const BrandStoreConnection = require("../models/BrandStoreConnection");
const wooStore = require("../services/wooStore");

// What the student is told about where a code works (the app words it from this):
// connected = the code really exists on that store ("use code X at <store>"); otherwise the brand checks
// it by hand ("show this code to <brand>").
function onlineStoreOf(promo, brand, storeUrls) {
  const ext = promo.externalProvider;
  const connected = ext === "woocommerce" || ext === "shopify" || ext === "custom";
  const brandId = String(brand?._id || brand || "");
  return {
    platform: connected ? ext : ["woocommerce", "shopify", "custom"].includes(brand?.platform) ? brand.platform : "none",
    storeUrl: connected ? storeUrls.get(`${ext}:${brandId}`) || "" : "",
    connected,
  };
}
// store addresses for a set of brands: "<platform>:<id>" -> URL (the connection; the older Shopify link as a fallback)
async function storeUrlsFor(brands) {
  const map = new Map();
  const ids = brands.map((b) => b?._id).filter(Boolean);
  for (const b of brands) {
    if (b?.shopifyStoreUrl) map.set(`shopify:${b._id}`, `https://${String(b.shopifyStoreUrl).replace(/^https?:\/\//, "").replace(/\/$/, "")}`);
  }
  for (const c of await BrandStoreConnection.find({ brand: { $in: ids }, status: "connected" }).select("brand platform storeUrl shopDomain").lean()) {
    map.set(`${c.platform || "woocommerce"}:${c.brand}`, c.storeUrl || (c.shopDomain ? `https://${c.shopDomain}` : ""));
  }
  return map;
}

// ============================================================
// HELPERS
// ============================================================


// ============================================================
// CACHE (Redis, with in-memory fallback)
// ============================================================
// Shared with offer.routes.js, so clearing "offers:claimed:<id>" here
// really refreshes My Discounts.
const cache = require("../utils/cache");
const { karachiDay, offerEnded } = require("../utils/offerDates");
const { firstName, brandStudent, brandStudentPopulate } = require("../utils/brandStudent");
const GENERIC_500 = "Something went wrong. Please try again."; // 500s never send internal error text to the client

// ============================================================
// GENERATE PROMO CODE
// ============================================================
// One code at a time per student and offer (fix/rewards-batch-a): a RedemptionGuard row (its key is unique) works as a
// lock for the whole generation, so two taps at once can't both pass the "already have an active code" check and
// create two codes. The lock frees itself after 60 s if the server stops mid-way.
const RedemptionGuard = require("../models/RedemptionGuard");
async function lockPromoGeneration(key) {
  try {
    await RedemptionGuard.findOneAndUpdate({ key, count: 0 }, { $set: { count: 1, expiresAt: new Date(Date.now() + 60000) } }, { upsert: true });
    return true;
  } catch (err) {
    if (err?.code === 11000) return false; // the row exists with count 1: another request holds the lock
    throw err;
  }
}
const unlockPromoGeneration = (key) => RedemptionGuard.updateOne({ key }, { $set: { count: 0 } }).catch(() => {});

// a code past its expiry date is expired, whatever its stored status says (the status changes when it is next used)
const shownStatus = (code, now = new Date()) => code.status === "active" && code.expiresAt && new Date(code.expiresAt) <= now ? "expired" : code.status;

router.post("/generate", auth, async (req, res) => {
  const offerId = req.body?.offerId;
  const key = offerId && mongoose.isValidObjectId(String(offerId)) ? `promo-gen:${offerId}:${req.userId}` : null;
  try {
    if (key && !(await lockPromoGeneration(key))) {
      return res.status(409).json({ success: false, message: "Your code is already being created. Try again in a moment." });
    }
  } catch (err) {
    console.error("[promo generate lock]", err?.message || err);
    return res.status(500).json({ success: false, message: GENERIC_500 });
  }
  try {
    await generatePromoCode(req, res);
  } finally {
    if (key) await unlockPromoGeneration(key);
  }
});

async function generatePromoCode(req, res) {
  let newPromoCode = null;
  try {
    const { offerId } = req.body;
    const studentId = req.userId;

    if (!offerId) {
      return res
        .status(400)
        .json({ success: false, message: "offerId is required" });
    }

    const student = await User.findById(studentId).lean();
    if (!student) {
      return res
        .status(404)
        .json({ success: false, message: "Student not found" });
    }

    const offer = await Offer.findById(offerId)
      .populate("brand", "name brandName logo shopifyStoreUrl websiteUrl platform")
      .lean();

    if (!offer) {
      return res
        .status(404)
        .json({ success: false, message: "Offer not found" });
    }
    if (offer.status === "archived" || offerEnded(offer)) {
      return res.status(410).json({ success: false, message: "This offer has ended" });
    }

    const hasClaimed = (offer.claimedBy || []).some(
      (id) => id.toString() === studentId.toString()
    );
    if (!hasClaimed) {
      return res
        .status(403)
        .json({ success: false, message: "You must claim this offer first" });
    }

    if (!offer.isOnline) {
      return res
        .status(400)
        .json({
          success: false,
          message: "This offer is not available online.",
        });
    }

    // One active code per (student, offer). A code past its expiry date no longer counts: it is marked expired
    // here, so the student can get a new one (fix/rewards-batch-a)
    const now = new Date();
    await PromoCode.updateMany(
      { offer: offerId, student: studentId, status: "active", expiresAt: { $lte: now } },
      { $set: { status: "expired" } }
    );
    const existingActive = await PromoCode.findOne({
      offer: offerId,
      student: studentId,
      status: "active",
      expiresAt: { $gt: now },
    });
    if (existingActive) {
      return res
        .status(400)
        .json({
          success: false,
          message: "You already have an active promo code",
        });
    }

    // Daily redemption cap (2 per day per student per offer)
    const today = karachiDay(); // Karachi day, not the server's (fix/rewards-batch-a)
    const todayRedemptions = live(offer.redemptions).filter((r) => {
      const d = new Date(r.redeemedAt);
      return (
        r.student?.toString() === studentId &&
        karachiDay(d) === today
      );
    });
    if (todayRedemptions.length >= 2) {
      return res
        .status(400)
        .json({
          success: false,
          message: "You have already used this discount 2 times today.",
        });
    }

    // Lifetime cap (2 total per student per offer)
    const totalRedemptions = live(offer.redemptions).filter(
      (r) => r.student?.toString() === studentId
    );
    if (totalRedemptions.length >= 2) {
      return res
        .status(400)
        .json({
          success: false,
          message: "You have already used this offer the maximum of 2 times.",
        });
    }

    // Prefix from brand name
    const brandDisplayName = offer.brand?.brandName || offer.brand?.name || "";
    const brandPrefix = brandDisplayName.substring(0, 3).toUpperCase() || "TDC";

    const promoCode = await PromoCode.generateUniqueCode(brandPrefix);

    newPromoCode = await PromoCode.create({
      code: promoCode,
      offer: offerId,
      student: studentId,
      brand: offer.brand._id,
      discountPercentage: offer.discountPercentage,
      offerTitle: offer.title,
      brandName: brandDisplayName || "Brand",
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      generatedAt: new Date(),
      maxUses: 1,
      externalProvider: "none",
    });

    // Track on the offer
    await Offer.findByIdAndUpdate(offerId, {
      $push: { promoCodesGenerated: newPromoCode._id },
    });

    // A waiting % loyalty reward goes into this code (feat/loyalty-control): the store coupon carries the offer and
    // the reward together (on top, or the bigger one), and the reward is used when the order is confirmed. One code
    // at a time carries it. PKR-off and free-item rewards are used at the counter (a store coupon here is a %).
    let rewardIncluded = null;
    try {
      const ready = await loyalty.readyRewardFor({ brandId: offer.brand._id, studentId, offerPct: offer.discountPercentage });
      if (ready && ready.kind === "percent") {
        const LoyaltyReward = require("../models/LoyaltyReward");
        const current = await LoyaltyReward.findById(ready.id).select("promoCodeId").lean();
        const busy = current?.promoCodeId && (await PromoCode.exists({ _id: current.promoCodeId, status: "active" }));
        if (!busy) {
          const offerPct = Number(offer.discountPercentage) || 0;
          const pct = ready.combine === "replace" ? Math.max(offerPct, Number(ready.value)) : Math.min(100, offerPct + Number(ready.value));
          const reserved = await LoyaltyReward.findOneAndUpdate({ _id: ready.id, status: "available" }, { $set: { promoCodeId: newPromoCode._id, reservedOfferPct: offerPct } }, { returnDocument: 'after' }).lean();
          if (reserved) {
            newPromoCode.discountPercentage = pct;
            await PromoCode.updateOne({ _id: newPromoCode._id }, { $set: { discountPercentage: pct } });
            rewardIncluded = { id: ready.id, label: ready.label, combine: ready.combine, offerPct, totalPct: pct };
          }
        }
      }
    } catch (err) {
      console.error("[loyalty] putting the reward into the code failed:", err.message); // the code works without it
    }

    // ------- THE BRAND'S CONNECTED STORE (feat/store-connect) -------
    // Shopify, WooCommerce or a custom website: the code is created there (one retry). If the store still refuses
    // it, the code is not issued: the student is asked to try again and the brand sees a warning in Store Connect.
    const brandUser = await User.findById(offer.brand._id).select("shopifyStoreUrl platform").lean();
    const stored = await storeCodes.createInStore(newPromoCode, { description: `tdc student discount: ${offer.title}`.slice(0, 200) });
    if (!stored.ok) {
      newPromoCode = null; // kept as a failed code for the brand's retry; not cleaned up below
      return res.status(502).json({
        success: false,
        code: "STORE_CODE_FAILED",
        message: `We couldn't create your code on ${brandDisplayName || "the brand"}'s store. Please try again in a few minutes.`,
      });
    }

    // ------- CACHE -------
    try {
      if (cache && typeof cache.del === "function") {
        await cache.del(`offers:claimed:${studentId}`);
        await cache.del(`promo:student:${studentId}`);
      }
    } catch (cacheErr) {
      console.log("[cache] clear warning:", cacheErr.message);
    }

    // ------- NOTIFY -------
    await Notification.create({
      recipient: studentId,
      title: "🎉 Promo Code Generated!",
      description: `Your promo code ${promoCode} for ${offer.title} is ready.`,
      type: "System",
      icon: "ticket-outline",
      data: { promoCodeId: newPromoCode._id },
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
        qrData: newPromoCode.qrData,
        externalProvider: newPromoCode.externalProvider,
        onlineStore: onlineStoreOf(newPromoCode, brandUser ? { ...brandUser, _id: offer.brand._id } : offer.brand, await storeUrlsFor([{ ...(brandUser || {}), _id: offer.brand._id }])),
        // the loyalty reward this code carries ("your 25% reward is included"), or null
        rewardIncluded,
      },
    });
  } catch (err) {
    console.error("Error generating promo code:", err);

    // Best-effort cleanup
    if (newPromoCode?._id) {
      try {
        await PromoCode.findByIdAndDelete(newPromoCode._id);
      } catch {}
    }

    res.status(500).json({ success: false, message: GENERIC_500 });
  }
}

// ============================================================
// LOYALTY REWARD ON A PROMO-CODE BILL (feat/loyalty-control)
// The reward to apply: the one the brand ticked (applyRewardId), or the one an online code carries (its % already
// includes the reward, so the breakdown starts from the offer's own %). null: none. Throws LoyaltyError.
// ============================================================
async function promoRewardPlan({ applyRewardId, promoCodeDoc, offer, studentId, bill, codePct }) {
  const LoyaltyReward = require("../models/LoyaltyReward");
  const carried = await LoyaltyReward.findOne({ promoCodeId: promoCodeDoc._id, status: "available" }).select("_id reservedOfferPct").lean();
  const rewardId = applyRewardId || carried?._id || null;
  if (!rewardId) return null;
  const offerPct = carried && String(carried._id) === String(rewardId) && carried.reservedOfferPct != null ? carried.reservedOfferPct : codePct;
  return loyalty.planReward({ rewardId, brandId: offer.brand, studentId, bill, offerPct });
}
// a promo code marked used by a request whose reward then couldn't be applied: the code goes back to active
const giveCodeBack = (code) => PromoCode.updateOne({ _id: code._id, status: "used" }, { $set: { status: "active", usedAt: null, usedBy: null }, $inc: { usedCount: -1 } }).catch(() => {});
const duplicateReply = (earlier) => ({ success: true, duplicate: true, message: "Already recorded: this reward was applied to that bill.", data: { transaction: { billAmount: earlier.billAmount, savedAmount: earlier.savedAmount }, breakdown: earlier.breakdown, redemptionId: earlier.redemptionId } });

// ============================================================
// VERIFY PROMO CODE (brand dashboard, in-person)
// NOTE: This endpoint DOES change state (marks code as used,
// adds redemption to offer). But the engagement hook was
// removed from here to avoid double-counting when the frontend
// also calls /confirm-redemption. Only /confirm-redemption
// awards points now.
// ============================================================
router.post("/verify", auth, async (req, res) => {
  try {
    const { promoCode, offerId, billAmount } = req.body;
    const brandId = req.userId;

    if (!promoCode || !offerId || !billAmount) {
      return res
        .status(400)
        .json({
          success: false,
          message: "Missing required fields: promoCode, offerId, billAmount",
        });
    }

    const brand = await User.findById(brandId).lean();
    if (!brand || brand.role !== "brand") {
      return res
        .status(403)
        .json({ success: false, message: "Only brands can verify promo codes" });
    }

    const promoCodeDoc = await PromoCode.findOne({
      code: promoCode.toUpperCase().trim(),
    });
    if (!promoCodeDoc) {
      return res
        .status(404)
        .json({
          success: false,
          message: "Invalid promo code. Please check and try again.",
        });
    }

    if (promoCodeDoc.brand.toString() !== brandId) {
      return res
        .status(403)
        .json({
          success: false,
          message: "This promo code does not belong to your brand",
        });
    }

    if (promoCodeDoc.status !== "active") {
      const statusMap = {
        used: "This promo code has already been used",
        expired: "This promo code has expired",
        cancelled: "This promo code has been cancelled",
      };
      return res
        .status(400)
        .json({
          success: false,
          message:
            statusMap[promoCodeDoc.status] ||
            "This promo code is no longer valid",
        });
    }

    if (new Date() > promoCodeDoc.expiresAt) {
      await PromoCode.findByIdAndUpdate(promoCodeDoc._id, {
        status: "expired",
      });
      return res
        .status(400)
        .json({ success: false, message: "This promo code has expired" });
    }

    if (promoCodeDoc.usedCount >= promoCodeDoc.maxUses) {
      await PromoCode.findByIdAndUpdate(promoCodeDoc._id, { status: "used" });
      return res
        .status(400)
        .json({
          success: false,
          message: "This promo code has already been used",
        });
    }

    const offer = await Offer.findById(offerId);
    if (!offer) {
      return res
        .status(404)
        .json({ success: false, message: "Offer not found" });
    }

    if (offer._id.toString() !== promoCodeDoc.offer.toString()) {
      return res
        .status(400)
        .json({
          success: false,
          message: "This promo code is not valid for this offer",
        });
    }

    const studentId = promoCodeDoc.student;
    // feat/account-suspension: a suspended student's codes are paused (kept, usable again once the suspension ends)
    const paused = await require("../services/suspension").pausedStudent(studentId);
    if (paused) return res.status(403).json({ success: false, ...paused });
    const today = karachiDay(); // Karachi day, not the server's (fix/rewards-batch-a)

    const todayRedemptions = live(offer.redemptions).filter((r) => {
      const d = new Date(r.redeemedAt);
      return (
        r.student.toString() === studentId.toString() &&
        karachiDay(d) === today
      );
    });

    if (todayRedemptions.length >= 2) {
      return res.status(400).json({
        success: false,
        message: "This student has already used this discount 2 times today",
        redemptionsUsed: todayRedemptions.length,
        maxRedemptions: 2,
      });
    }

    // Loyalty (FLAG_LOYALTY_V2): the student's tier % replaces the code's
    const quote = await loyalty.quoteFor({ brandId: offer.brand, studentId, offerId: offer._id });
    const loyaltyPct = quote.applies ? quote.discountPct : promoCodeDoc.discountPercentage;
    // a loyalty reward on this bill (the brand's choice, or the one the code carries): the breakdown's total
    let rewardPlan = null;
    try {
      rewardPlan = await promoRewardPlan({ applyRewardId: req.body.applyRewardId, promoCodeDoc, offer, studentId, bill: Number(billAmount), codePct: loyaltyPct });
    } catch (err) {
      if (err.code === "ALREADY_USED" && err.earlier) return res.json(duplicateReply(err.earlier));
      if (err instanceof loyalty.LoyaltyError) return res.status(err.status).json({ success: false, message: err.message, code: err.code });
      throw err;
    }
    const savedAmount = rewardPlan ? rewardPlan.breakdown.totalDiscount : Math.round((Number(billAmount) * loyaltyPct) / 100);
    const finalAmount = Number(billAmount) - savedAmount;

    // only one verification wins: the code is marked used only if it is still active, and the
    // redemption is written only by the request that marked it
    const won = await PromoCode.findOneAndUpdate(
      { _id: promoCodeDoc._id, status: "active" },
      { $set: { status: "used", usedAt: new Date(), usedBy: studentId }, $inc: { usedCount: 1 } },
      { returnDocument: 'after' }
    );
    if (!won) {
      return res.status(409).json({ success: false, message: "This promo code has already been used" });
    }

    const redemptionId = new mongoose.Types.ObjectId();
    const redemption = { _id: redemptionId, student: studentId, billAmount: Number(billAmount), savedAmount, redeemedAt: new Date(), promoCode: promoCodeDoc.code, promoCodeId: promoCodeDoc._id };
    let usedReward = null;
    if (rewardPlan) {
      try {
        usedReward = await loyalty.redeemWithReward(rewardPlan, { offerId, redemption, actor: req.userId });
      } catch (err) {
        await giveCodeBack(promoCodeDoc);
        if (err.code === "ALREADY_USED" && err.earlier) return res.json(duplicateReply(err.earlier));
        if (err instanceof loyalty.LoyaltyError) return res.status(err.status).json({ success: false, message: err.message, code: err.code });
        throw err;
      }
    } else {
      await Offer.findByIdAndUpdate(offerId, { $push: { redemptions: redemption } });
    }
    await recordSafe("promo.redeemed", String(promoCodeDoc._id), {
      actor: req.userId, subject: { kind: "PromoCode", id: promoCodeDoc._id },
      data: { offer: String(offerId), student: String(studentId), billAmount: Number(billAmount), savedAmount },
    });

    const student = await User.findById(studentId).select("name");

    await Notification.create({
      recipient: studentId,
      title: "✅ Promo Code Used!",
      description: `Your promo code was successfully used at ${offer.title}! You saved Rs. ${savedAmount}.`,
      type: "System",
      icon: "checkmark-circle",
    });

    await Notification.create({
      recipient: brandId,
      title: "💰 Promo Code Redeemed!",
      description: `${student ? firstName(student.name) : "A student"} used promo code ${
        promoCodeDoc.code
      } at ${offer.title}. Savings: Rs. ${savedAmount}`,
      type: "System",
      icon: "cash-outline",
    });

    // 🚫 engagement hook removed here — only /confirm-redemption awards points
    // one loyalty visit for this verified redemption
    // every verified redemption goes to the counter (it decides: daily limit, offer outside the program, ...)
    const loyaltyResult = await loyalty.creditSafe(redemptionId, { source: "promo-verify", actor: req.userId, discountPct: quote.applies ? loyaltyPct : null });
    const loyaltyOutcome = loyalty.outcomeOf(loyaltyResult);
    if (usedReward) await loyalty.afterRewardUsed(usedReward, rewardPlan.breakdown, req.userId);

    res.json({
      success: true,
      message: "Promo code verified and applied successfully!",
      data: {
        student: { id: studentId, name: student ? firstName(student.name) : "Student" },
        offer: {
          id: offer._id,
          title: offer.title,
          discountPercentage: rewardPlan ? rewardPlan.breakdown.offerPct : loyaltyPct,
        },
        billAmount: Number(billAmount),
        savedAmount,
        finalAmount,
        promoCode: promoCodeDoc.code,
        redemptionId: String(redemptionId),
        breakdown: rewardPlan ? rewardPlan.breakdown : loyalty.breakdownOf({ bill: Number(billAmount), offerPct: loyaltyPct }),
        ...(usedReward ? { rewardUsed: { id: String(usedReward._id), label: usedReward.label, kind: usedReward.kind } } : {}),
        // loyalty: what this redemption did ({ credited, reason, message: "visit counted" / "visit already counted today" / ...})
        ...(quote.applies ? { loyalty: { ...loyaltyOutcome, discountPct: loyaltyPct, tierName: quote.tierName } }
          : loyaltyOutcome && !["no-program", "not-enabled"].includes(loyaltyResult?.reason) ? { loyalty: { ...loyaltyOutcome, mode: quote.mode || null } } : {}),
      },
    });
  } catch (err) {
    console.error("Error verifying promo code:", err);
    res
      .status(500)
      .json({
        success: false,
        message: err.message || "Failed to verify promo code",
      });
  }
});

// ============================================================
// GET STUDENT'S PROMO CODES
// ============================================================
router.get("/my-codes", auth, async (req, res) => {
  try {
    const studentId = req.userId;
    const promoCodes = await PromoCode.find({ student: studentId })
      .populate("offer", "title discountPercentage image category")
      .populate("brand", "name brandName logo platform shopifyStoreUrl")
      .sort({ createdAt: -1 })
      .lean();
    const storeUrls = await storeUrlsFor(promoCodes.map((c) => c.brand));

    res.json({
      success: true,
      count: promoCodes.length,
      promoCodes: promoCodes.map((code) => ({
        id: code._id,
        code: code.code,
        offerTitle: code.offerTitle,
        brandName: code.brandName,
        discountPercentage: code.discountPercentage,
        status: shownStatus(code),
        expiresAt: code.expiresAt,
        usedAt: code.usedAt,
        generatedAt: code.generatedAt,
        qrData: code.qrData,
        externalProvider: code.externalProvider,
        onlineStore: onlineStoreOf(code, code.brand, storeUrls),
        offer: code.offer,
      })),
    });
  } catch (err) {
    console.error("Error fetching promo codes:", err);
    res.status(500).json({ success: false, message: GENERIC_500 });
  }
});

// ============================================================
// GET BRAND'S PROMO CODES
// ============================================================
router.get("/brand-codes", auth, async (req, res) => {
  try {
    const brandId = req.userId;
    const brand = await User.findById(brandId).lean();
    if (!brand || brand.role !== "brand") {
      return res
        .status(403)
        .json({ success: false, message: "Only brands can view this" });
    }

    const promoCodes = await PromoCode.find({ brand: brandId })
      .populate(brandStudentPopulate("student"))
      .populate("offer", "title discountPercentage")
      .sort({ createdAt: -1 })
      .lean();

    const activeCount = promoCodes.filter((p) => p.status === "active").length;
    const usedCount = promoCodes.filter((p) => p.status === "used").length;
    const expiredCount = promoCodes.filter(
      (p) => p.status === "expired"
    ).length;

    res.json({
      success: true,
      stats: {
        total: promoCodes.length,
        active: activeCount,
        used: usedCount,
        expired: expiredCount,
      },
      promoCodes: promoCodes.map((code) => ({
        id: code._id,
        code: code.code,
        // first name and university only (feat/brand-privacy)
        student: { id: code.student?._id, ...(brandStudent(code.student) || { name: "Unknown", university: null }) },
        offerTitle: code.offerTitle,
        discountPercentage: code.discountPercentage,
        status: shownStatus(code),
        generatedAt: code.generatedAt,
        usedAt: code.usedAt,
        expiresAt: code.expiresAt,
        externalProvider: code.externalProvider,
      })),
    });
  } catch (err) {
    console.error("Error fetching brand promo codes:", err);
    res.status(500).json({ success: false, message: GENERIC_500 });
  }
});

// ============================================================
// CANCEL PROMO CODE
// ============================================================
router.post("/cancel/:codeId", auth, async (req, res) => {
  try {
    const { codeId } = req.params;
    const studentId = req.userId;

    const promoCode = await PromoCode.findById(codeId);
    if (!promoCode) {
      return res
        .status(404)
        .json({ success: false, message: "Promo code not found" });
    }

    if (promoCode.student.toString() !== studentId) {
      return res
        .status(403)
        .json({
          success: false,
          message: "You can only cancel your own promo codes",
        });
    }

    if (promoCode.status !== "active") {
      return res
        .status(400)
        .json({
          success: false,
          message: `Cannot cancel a ${promoCode.status} promo code`,
        });
    }

    await PromoCode.findByIdAndUpdate(codeId, { status: "cancelled" });

    // a WooCommerce coupon made for this code goes too (best effort)
    if (promoCode.externalProvider === "woocommerce" && promoCode.externalDiscountId) {
      const store = await wooStore.connectedStore(promoCode.brand);
      if (store) await wooStore.deleteCoupon(store, promoCode.externalDiscountId);
    }

    // Note: we do NOT delete the Shopify discount — merchant can clean up
    // in Shopify Admin if needed. This avoids an extra Remix round-trip.

    res.json({ success: true, message: "Promo code cancelled successfully" });
  } catch (err) {
    console.error("Error cancelling promo code:", err);
    res.status(500).json({ success: false, message: GENERIC_500 });
  }
});

// ============================================================
// GET PROMO CODE DETAILS
// ============================================================
router.get("/:code", auth, async (req, res, next) => {
  // GET /brand-stats is registered further down: without this it never ran (fix/store-reversals)
  if (req.params.code === "brand-stats") return next();
  try {
    const { code } = req.params;
    const userId = req.userId;

    const promoCode = await PromoCode.findOne({
      code: code.toUpperCase().trim(),
    })
      .populate("offer", "title description discountPercentage image category")
      .populate("brand", "name brandName logo")
      .populate("student", "name email")
      .lean();

    if (!promoCode) {
      return res
        .status(404)
        .json({ success: false, message: "Promo code not found" });
    }

    // a deleted student's used codes keep a placeholder id that no account has (populate gives null)
    const isStudent = String(promoCode.student?._id || "") === String(userId);
    const isBrand = String(promoCode.brand?._id || "") === String(userId);

    if (!isStudent && !isBrand) {
      return res
        .status(403)
        .json({
          success: false,
          message: "You are not authorized to view this promo code",
        });
    }

    res.json({
      success: true,
      promoCode: {
        id: promoCode._id,
        code: promoCode.code,
        offerTitle: promoCode.offerTitle,
        brandName: promoCode.brandName,
        discountPercentage: promoCode.discountPercentage,
        status: shownStatus(promoCode),
        expiresAt: promoCode.expiresAt,
        generatedAt: promoCode.generatedAt,
        usedAt: promoCode.usedAt,
        qrData: promoCode.qrData,
        externalProvider: promoCode.externalProvider,
        offer: promoCode.offer,
        brand: promoCode.brand,
        student: isStudent
          ? {
              id: promoCode.student._id,
              name: promoCode.student.name,
              email: promoCode.student.email,
            }
          : undefined,
      },
    });
  } catch (err) {
    console.error("Error fetching promo code:", err);
    res.status(500).json({ success: false, message: GENERIC_500 });
  }
});

// ============================================================
// BULK VERIFY (brand admin)
// ============================================================
router.post("/bulk-verify", auth, async (req, res) => {
  try {
    const { promoCodes } = req.body;
    const brandId = req.userId;

    if (!Array.isArray(promoCodes) || promoCodes.length === 0) {
      return res
        .status(400)
        .json({
          success: false,
          message: "Please provide an array of promo codes",
        });
    }

    const brand = await User.findById(brandId).lean();
    if (!brand || brand.role !== "brand") {
      return res
        .status(403)
        .json({ success: false, message: "Only brands can verify promo codes" });
    }

    const results = [];
    const errors = [];

    for (const code of promoCodes) {
      try {
        const trimmedCode = String(code).toUpperCase().trim();
        const promoCodeDoc = await PromoCode.findOne({ code: trimmedCode });

        if (!promoCodeDoc) {
          errors.push({ code: trimmedCode, error: "Not found" });
          continue;
        }
        if (promoCodeDoc.brand.toString() !== brandId) {
          errors.push({
            code: trimmedCode,
            error: "Not owned by this brand",
          });
          continue;
        }
        if (promoCodeDoc.status !== "active") {
          errors.push({
            code: trimmedCode,
            error: `Status: ${promoCodeDoc.status}`,
          });
          continue;
        }
        if (new Date() > promoCodeDoc.expiresAt) {
          errors.push({ code: trimmedCode, error: "Expired" });
          continue;
        }

        if (await require("../services/suspension").pausedStudent(promoCodeDoc.student)) {
          errors.push({ code: trimmedCode, error: "Student account paused" }); // feat/account-suspension
          continue;
        }
        results.push({
          code: trimmedCode,
          valid: true,
          student: promoCodeDoc.student,
          discountPercentage: promoCodeDoc.discountPercentage,
          offerTitle: promoCodeDoc.offerTitle,
        });
      } catch (err) {
        errors.push({ code, error: err.message });
      }
    }

    res.json({
      success: true,
      valid: results.length,
      invalid: errors.length,
      results,
      errors,
    });
  } catch (err) {
    console.error("Error in bulk verify:", err);
    res.status(500).json({ success: false, message: GENERIC_500 });
  }
});

// ============================================================
// BRAND VERIFY PROMO CODE (dry-run, no state change)
// ============================================================
router.post("/brand-verify", auth, async (req, res) => {
  try {
    const { promoCode, offerId, billAmount } = req.body;
    const brandId = req.userId;

    if (!promoCode || !offerId || !billAmount) {
      return res
        .status(400)
        .json({
          success: false,
          message: "Missing required fields: promoCode, offerId, billAmount",
        });
    }

    const brand = await User.findById(brandId).lean();
    if (!brand || brand.role !== "brand") {
      return res
        .status(403)
        .json({ success: false, message: "Only brands can verify promo codes" });
    }

    const promoCodeDoc = await PromoCode.findOne({
      code: promoCode.toUpperCase().trim(),
    });
    if (!promoCodeDoc) {
      return res
        .status(404)
        .json({
          success: false,
          message: "Invalid promo code. Please check and try again.",
        });
    }

    if (promoCodeDoc.brand.toString() !== brandId) {
      return res
        .status(403)
        .json({
          success: false,
          message: "This promo code does not belong to your brand",
          brandMismatch: true,
        });
    }

    if (promoCodeDoc.status !== "active") {
      const statusMap = {
        used: "This promo code has already been used",
        expired: "This promo code has expired",
        cancelled: "This promo code has been cancelled",
      };
      return res
        .status(400)
        .json({
          success: false,
          message:
            statusMap[promoCodeDoc.status] ||
            "This promo code is no longer valid",
          status: promoCodeDoc.status,
        });
    }

    if (new Date() > promoCodeDoc.expiresAt) {
      await PromoCode.findByIdAndUpdate(promoCodeDoc._id, {
        status: "expired",
      });
      return res
        .status(400)
        .json({
          success: false,
          message: "This promo code has expired",
          status: "expired",
        });
    }

    if (promoCodeDoc.usedCount >= promoCodeDoc.maxUses) {
      await PromoCode.findByIdAndUpdate(promoCodeDoc._id, { status: "used" });
      return res
        .status(400)
        .json({
          success: false,
          message: "This promo code has already been used",
          status: "used",
        });
    }

    const offer = await Offer.findById(offerId);
    if (!offer) {
      return res
        .status(404)
        .json({ success: false, message: "Offer not found" });
    }

    if (offer._id.toString() !== promoCodeDoc.offer.toString()) {
      return res
        .status(400)
        .json({
          success: false,
          message: "This promo code is not valid for this offer",
        });
    }

    const studentId = promoCodeDoc.student;
    // feat/account-suspension: a suspended student's codes are paused (kept, usable again once the suspension ends)
    const paused = await require("../services/suspension").pausedStudent(studentId);
    if (paused) return res.status(403).json({ success: false, ...paused });
    const today = karachiDay(); // Karachi day, not the server's (fix/rewards-batch-a)

    const todayRedemptions = live(offer.redemptions).filter((r) => {
      const d = new Date(r.redeemedAt);
      return (
        r.student.toString() === studentId.toString() &&
        karachiDay(d) === today
      );
    });

    if (todayRedemptions.length >= 2) {
      return res.status(400).json({
        success: false,
        message: "This student has already used this discount 2 times today",
        redemptionsUsed: todayRedemptions.length,
        maxRedemptions: 2,
      });
    }

    const student = await User.findById(studentId).select("name university universityName").populate("university", "name").lean();
    // Loyalty (FLAG_LOYALTY_V2): the tier % confirm-redemption will apply
    const quote = await loyalty.quoteFor({ brandId: offer.brand, studentId, offerId: offer._id });
    const loyaltyPct = quote.applies ? quote.discountPct : promoCodeDoc.discountPercentage;
    const discountAmount =
      (Number(billAmount) * loyaltyPct) / 100;
    const savedAmount = Math.round(discountAmount);
    const finalAmount = Number(billAmount) - savedAmount;
    // a waiting loyalty reward, shown BEFORE confirming ("apply reward to this bill"), with its breakdown; a code
    // that carries the reward (made online) applies it on confirm (carried: true)
    let readyReward = null;
    try {
      const plan = await promoRewardPlan({ applyRewardId: null, promoCodeDoc, offer, studentId, bill: Number(billAmount), codePct: loyaltyPct });
      if (plan) readyReward = { id: String(plan.reward._id), kind: plan.reward.kind, value: plan.reward.value, item: plan.reward.item, label: plan.reward.label, combine: plan.breakdown.combine || loyalty.combineOf(plan.program), carried: true, breakdown: plan.breakdown };
    } catch { readyReward = null; }
    if (!readyReward) readyReward = await loyalty.readyRewardFor({ brandId: offer.brand, studentId, bill: Number(billAmount), offerPct: loyaltyPct });

    // 🚫 engagement hook removed here — this is a DRY-RUN endpoint

    res.json({
      success: true,
      verified: true,
      message: "Promo code verified successfully!",
      data: {
        // first name and university only (feat/brand-privacy)
        student: { id: studentId, name: brandStudent(student)?.name || "Student", university: brandStudent(student)?.university || "N/A" },
        offer: {
          id: offer._id,
          title: offer.title,
          discountPercentage: loyaltyPct,
        },
        promoCode: {
          code: promoCodeDoc.code,
          expiresAt: promoCodeDoc.expiresAt,
          generatedAt: promoCodeDoc.generatedAt,
        },
        transaction: {
          billAmount: Number(billAmount),
          savedAmount,
          finalAmount,
          discountPercentage: loyaltyPct,
        },
        ...(quote.applies ? { loyalty: { tierName: quote.tierName, discountPct: quote.discountPct, visits: quote.visits, nextVisitNumber: quote.nextVisitNumber, nextTier: quote.nextTier, visitsBeforeNextTier: quote.visitsBeforeNextTier, countsAsVisit: quote.countsAsVisit } } : {}),
        readyReward,
      },
    });
  } catch (err) {
    console.error("Error verifying promo code:", err);
    res
      .status(500)
      .json({
        success: false,
        message: err.message || "Failed to verify promo code",
      });
  }
});

// ============================================================
// CONFIRM REDEMPTION (state-changing, brand dashboard)
// THIS is the ONLY endpoint that awards deal_redeemed points.
// ============================================================
router.post("/confirm-redemption", auth, async (req, res) => {
  try {
    const { promoCode, offerId, billAmount } = req.body;
    const brandId = req.userId;

    if (!promoCode || !offerId || !billAmount) {
      return res
        .status(400)
        .json({ success: false, message: "Missing required fields" });
    }

    const brand = await User.findById(brandId).lean();
    if (!brand || brand.role !== "brand") {
      return res
        .status(403)
        .json({
          success: false,
          message: "Only brands can confirm redemption",
        });
    }

    const promoCodeDoc = await PromoCode.findOne({
      code: promoCode.toUpperCase().trim(),
    });
    if (!promoCodeDoc) {
      return res
        .status(404)
        .json({ success: false, message: "Promo code not found" });
    }

    if (promoCodeDoc.brand.toString() !== brandId) {
      return res
        .status(403)
        .json({
          success: false,
          message: "This promo code does not belong to your brand",
        });
    }

    if (promoCodeDoc.status !== "active") {
      return res
        .status(400)
        .json({
          success: false,
          message: "This promo code is no longer valid",
        });
    }

    const studentId = promoCodeDoc.student;
    // feat/account-suspension: a suspended student's codes are paused (kept, usable again once the suspension ends)
    const paused = await require("../services/suspension").pausedStudent(studentId);
    if (paused) return res.status(403).json({ success: false, ...paused });
    const offer = await Offer.findById(offerId);
    if (!offer) {
      return res
        .status(404)
        .json({ success: false, message: "Offer not found" });
    }
    // the code's own offer, of this brand (the redemption is written into this offer)
    if (String(offer._id) !== String(promoCodeDoc.offer) || String(offer.brand) !== String(brandId)) {
      return res.status(403).json({ success: false, message: "This promo code is not valid for this offer" });
    }

    // Loyalty (FLAG_LOYALTY_V2): the student's tier % replaces the code's (brand-verify showed the same)
    const quote = await loyalty.quoteFor({ brandId: offer.brand, studentId, offerId: offer._id });
    const loyaltyPct = quote.applies ? quote.discountPct : promoCodeDoc.discountPercentage;
    // a loyalty reward on this bill (the brand ticked "apply reward", or the code carries one)
    let rewardPlan = null;
    try {
      rewardPlan = await promoRewardPlan({ applyRewardId: req.body.applyRewardId, promoCodeDoc, offer, studentId, bill: Number(billAmount), codePct: loyaltyPct });
    } catch (err) {
      if (err.code === "ALREADY_USED" && err.earlier) return res.json(duplicateReply(err.earlier));
      if (err instanceof loyalty.LoyaltyError) return res.status(err.status).json({ success: false, message: err.message, code: err.code });
      throw err;
    }
    const savedAmount = rewardPlan ? rewardPlan.breakdown.totalDiscount : Math.round((Number(billAmount) * loyaltyPct) / 100);

    // only one confirmation wins (see /verify)
    const won = await PromoCode.findOneAndUpdate(
      { _id: promoCodeDoc._id, status: "active" },
      { $set: { status: "used", usedAt: new Date(), usedBy: studentId, externalAmount: Number(billAmount) }, $inc: { usedCount: 1 } },
      { returnDocument: 'after' }
    );
    if (!won) {
      return res.status(409).json({ success: false, message: "This promo code has already been used", status: "used" });
    }

    const redemptionId = new mongoose.Types.ObjectId();
    const redemption = { _id: redemptionId, student: studentId, billAmount: Number(billAmount), savedAmount, redeemedAt: new Date(), promoCode: promoCodeDoc.code, promoCodeId: promoCodeDoc._id };
    let usedReward = null;
    if (rewardPlan) {
      try {
        usedReward = await loyalty.redeemWithReward(rewardPlan, { offerId, redemption, actor: req.userId });
      } catch (err) {
        await giveCodeBack(promoCodeDoc);
        if (err.code === "ALREADY_USED" && err.earlier) return res.json(duplicateReply(err.earlier));
        if (err instanceof loyalty.LoyaltyError) return res.status(err.status).json({ success: false, message: err.message, code: err.code });
        throw err;
      }
    } else {
      await Offer.findByIdAndUpdate(offerId, { $push: { redemptions: redemption } });
    }
    await recordSafe("promo.redeemed", String(promoCodeDoc._id), {
      actor: req.userId, subject: { kind: "PromoCode", id: promoCodeDoc._id },
      data: { offer: String(offerId), student: String(studentId), billAmount: Number(billAmount), savedAmount },
    });

    const student = await User.findById(studentId).select("name");

    await Notification.create({
      recipient: studentId,
      title: "✅ Promo Code Used!",
      description: `Your promo code was successfully used at ${offer.title}! You saved Rs. ${savedAmount}.`,
      type: "System",
      icon: "checkmark-circle",
    });

    await Notification.create({
      recipient: brandId,
      title: "💰 Promo Code Redeemed!",
      description: `${student ? firstName(student.name) : "A student"} used promo code ${
        promoCodeDoc.code
      } at ${offer.title}. Savings: Rs. ${savedAmount}`,
      type: "System",
      icon: "cash-outline",
    });

    // 🎯 engagement hook — the ONLY place this fires
    // Uses promoCodeDoc._id in the dedupe key so retries are idempotent.
    try {
      const { track } = require("../services/engagement");
      await track(studentId.toString(), "deal_redeemed", {
        meta: { offerId: offer._id.toString(), savedAmount },
        dedupeKey: `deal:${studentId}:${offer._id}:${promoCodeDoc._id}`,
      });
    } catch (e) {
      console.error("[engagement] promo deal hook failed:", e.message);
    }

    // one loyalty visit for this verified redemption
    // every verified redemption goes to the counter (it decides: daily limit, offer outside the program, ...)
    const loyaltyResult = await loyalty.creditSafe(redemptionId, { source: "promo-confirm", actor: req.userId, discountPct: quote.applies ? loyaltyPct : null });
    const loyaltyOutcome = loyalty.outcomeOf(loyaltyResult);
    if (usedReward) await loyalty.afterRewardUsed(usedReward, rewardPlan.breakdown, req.userId);

    res.json({
      success: true,
      message: "Promo code redeemed successfully!",
      data: {
        student: { id: studentId, name: student ? firstName(student.name) : "Student" },
        offer: { id: offer._id, title: offer.title },
        transaction: {
          billAmount: Number(billAmount),
          savedAmount,
          promoCode: promoCodeDoc.code,
        },
        redemptionId: String(redemptionId),
        breakdown: rewardPlan ? rewardPlan.breakdown : loyalty.breakdownOf({ bill: Number(billAmount), offerPct: loyaltyPct }),
        ...(usedReward ? { rewardUsed: { id: String(usedReward._id), label: usedReward.label, kind: usedReward.kind } } : {}),
        // loyalty: what this redemption did ({ credited, reason, message: "visit counted" / "visit already counted today" / ...})
        ...(quote.applies ? { loyalty: { ...loyaltyOutcome, discountPct: loyaltyPct, tierName: quote.tierName } }
          : loyaltyOutcome && !["no-program", "not-enabled"].includes(loyaltyResult?.reason) ? { loyalty: { ...loyaltyOutcome, mode: quote.mode || null } } : {}),
      },
    });
  } catch (err) {
    console.error("Error confirming redemption:", err);
    res
      .status(500)
      .json({
        success: false,
        message: err.message || "Failed to confirm redemption",
      });
  }
});

// ============================================================
// BRAND STATISTICS
// ============================================================
router.get("/brand-stats", auth, async (req, res) => {
  try {
    const brandId = req.userId;
    const brand = await User.findById(brandId).lean();
    if (!brand || brand.role !== "brand") {
      return res
        .status(403)
        .json({ success: false, message: "Only brands can view this" });
    }

    // the code counts are this endpoint's own; every money / redemption total comes from services/brandSales.js, the
    // same rows as the brand dashboard (GET /api/offers/brand/:brandId/redemptions): reversed store orders, test
    // accounts and promo codes a redemption already counts are handled there once. ?from= / ?to= narrow it: a plain day
    // (YYYY-MM-DD) is a Karachi day, its start / its end (feat/brand-revenue); a full date-time is used as given (as before)
    const plain = (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
    const day = (v, end) => {
      if (plain(v)) return new Date(`${v}T${end ? "23:59:59.999" : "00:00:00"}+05:00`);
      const d = v ? new Date(String(v)) : null;
      return d && Number.isFinite(d.getTime()) ? d : null;
    };
    const from = day(req.query.from, false);
    const to = day(req.query.to, true);
    // fix/revenue-consistency: the money from services/brandRevenue.salesView, the Revenue page's rows and totals
    const [promoCodes, totalOffers, view] = await Promise.all([
      PromoCode.find({ brand: brandId }).select("status").lean(),
      Offer.countDocuments({ brand: brandId }),
      require("../services/brandRevenue").salesView(brandId, from || to ? { fromDate: from, toDate: to } : { period: "all" }),
    ]);
    const t = view.totals;

    res.json({
      success: true,
      stats: {
        totalCodes: promoCodes.length,
        activeCodes: promoCodes.filter((p) => p.status === "active").length,
        usedCodes: promoCodes.filter((p) => p.status === "used").length,
        expiredCodes: promoCodes.filter((p) => p.status === "expired").length,
        totalOffers,
        // the Revenue page's numbers: Discount given, Transactions, Revenue (paid by students), Sales before discount
        totalSavings: t.discount,
        totalRedemptions: t.transactions,
        totalRevenue: t.revenue,
        totalBill: t.sales,
        uniqueStudents: t.uniqueStudents,
      },
      recentRedemptions: view.rows
        .slice(0, 10)
        .map((r) => ({ offerTitle: r.offerTitle, redeemedAt: r.at, billAmount: r.bill, savedAmount: r.discount, paid: r.paid, source: r.source, promoCode: r.promoCode, redemptionType: r.redemptionType, externalOrderId: r.externalOrderId || null })),
    });
  } catch (err) {
    console.error("Error fetching brand stats:", err);
    res.status(500).json({ success: false, message: GENERIC_500 });
  }
});

// ============================================================
// BRAND GET SPECIFIC PROMO CODE
// ============================================================
router.get("/brand/code/:code", auth, async (req, res) => {
  try {
    const { code } = req.params;
    const brandId = req.userId;

    const brand = await User.findById(brandId).lean();
    if (!brand || brand.role !== "brand") {
      return res
        .status(403)
        .json({ success: false, message: "Only brands can view this" });
    }

    const promoCode = await PromoCode.findOne({
      code: code.toUpperCase().trim(),
    })
      .populate(brandStudentPopulate("student"))
      .populate("offer", "title discountPercentage");

    if (!promoCode) {
      return res
        .status(404)
        .json({ success: false, message: "Promo code not found" });
    }

    if (promoCode.brand.toString() !== brandId) {
      return res
        .status(403)
        .json({
          success: false,
          message: "This promo code does not belong to your brand",
        });
    }

    res.json({
      success: true,
      promoCode: {
        code: promoCode.code,
        status: shownStatus(promoCode),
        expiresAt: promoCode.expiresAt,
        generatedAt: promoCode.generatedAt,
        usedAt: promoCode.usedAt,
        discountPercentage: promoCode.discountPercentage,
        offerTitle: promoCode.offerTitle,
        externalProvider: promoCode.externalProvider,
        externalDiscountId: promoCode.externalDiscountId,
        // first name and university only (feat/brand-privacy)
        student: { name: brandStudent(promoCode.student)?.name || "Unknown", university: brandStudent(promoCode.student)?.university || "N/A" },
        offer: promoCode.offer,
      },
    });
  } catch (err) {
    console.error("Error fetching brand promo code:", err);
    res.status(500).json({ success: false, message: GENERIC_500 });
  }
});

module.exports = router;