// How a student redeems a reward or an offer (feat/redeem-method). Derived from what is already stored, so every
// existing reward, code and offer keeps working exactly as it does today; nothing is migrated.
//   reward / held code: a QR brand voucher (voucher.version 2) can only be scanned at the counter → "qr";
//                       everything else is a code the brand looks up → "code"
//   offer:              in-store → "qr" (the student scans the brand's offer QR), online → "code" (a promo code)
const LABELS = { qr: "QR at counter", code: "Promo code" };
const METHODS = Object.keys(LABELS);

const isQrVoucher = (voucher) => Number(voucher?.version) === 2;

/** a Reward document (or anything with .voucher) */
function rewardRedeemMethod(reward) {
  return isQrVoucher(reward?.voucher) ? "qr" : "code";
}

/** a RewardRedemption: its own snapshot first (what was issued), then the reward */
function redemptionRedeemMethod(redemption) {
  if (redemption?.snapshot && Object.hasOwn(redemption.snapshot, "voucher")) return isQrVoucher(redemption.snapshot.voucher) ? "qr" : "code";
  return rewardRedeemMethod(redemption?.reward);
}

/** an Offer: one or both methods, in a fixed order */
function offerRedeemMethods(offer) {
  return [offer?.isInStore && "qr", offer?.isOnline && "code"].filter(Boolean);
}

const redeemLabel = (method) => LABELS[method] || "";

module.exports = { LABELS, METHODS, isQrVoucher, rewardRedeemMethod, redemptionRedeemMethod, offerRedeemMethods, redeemLabel };
