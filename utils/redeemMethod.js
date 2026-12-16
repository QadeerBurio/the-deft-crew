// How a student redeems a reward or an offer (feat/redeem-method). Derived from what is already stored, so every
// existing reward, code and offer keeps working exactly as it does today; nothing is migrated.
//   reward / held code: a QR brand voucher (voucher.version 2) can only be scanned at the counter → "qr";
//                       everything else is a code the brand looks up → "code"
//   offer:              in-store → "qr" (the student scans the brand's offer QR), online → "code" (a promo code)
const LABELS = { qr: "QR at counter", code: "Promo code" };
const METHODS = Object.keys(LABELS);

const isQrVoucher = (voucher) => Number(voucher?.version) === 2;

// ---------- one or both methods (feat/redeem-methods) ----------
// A reward and a claimed code can each redeem by "qr", "code" or both. Stored as redeemMethods on new rewards and
// copied into the claim's snapshot; anything made before has none and keeps today's behaviour: a QR brand voucher
// (voucher.version 2) ["qr"], everything else ["code"]. Nothing is migrated.

/** ["qr"], ["code"], ["qr", "code"] from an array or one of "qr" / "code" / "both"; null if it isn't one of those */
function normalizeMethods(raw) {
  const list = raw === "both" ? METHODS : Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : null;
  if (!list || !list.length || list.some((m) => !METHODS.includes(m))) return null;
  return METHODS.filter((m) => list.includes(m));
}

/** a Reward document: its stored methods, else today's */
function rewardRedeemMethods(reward) {
  return normalizeMethods(reward?.redeemMethods) || [isQrVoucher(reward?.voucher) ? "qr" : "code"];
}

/** a RewardRedemption: the methods copied at claim, else today's from what was issued (its snapshot), else the reward */
function redemptionRedeemMethods(redemption) {
  const stored = normalizeMethods(redemption?.snapshot?.redeemMethods);
  if (stored) return stored;
  if (redemption?.snapshot && Object.hasOwn(redemption.snapshot, "voucher")) return [isQrVoucher(redemption.snapshot.voucher) ? "qr" : "code"];
  return rewardRedeemMethods(redemption?.reward);
}

/** the methods every reward in a list shares (a wallet campaign's pool); at least one, else today's voucher default */
function sharedMethods(rewards) {
  const all = (rewards || []).map(rewardRedeemMethods);
  const shared = METHODS.filter((m) => all.length && all.every((ms) => ms.includes(m)));
  return shared.length ? shared : ["qr"];
}

// the single method older clients read (redeemMethod): "qr" when a QR is possible, else "code"
const primaryMethod = (methods) => (methods.includes("qr") ? "qr" : "code");

/** a Reward document (or anything with .voucher): its primary method, for older clients */
function rewardRedeemMethod(reward) {
  return primaryMethod(rewardRedeemMethods(reward));
}

/** a RewardRedemption: its primary method, for older clients */
function redemptionRedeemMethod(redemption) {
  return primaryMethod(redemptionRedeemMethods(redemption));
}

/** an Offer: one or both methods, in a fixed order */
function offerRedeemMethods(offer) {
  return [offer?.isInStore && "qr", offer?.isOnline && "code"].filter(Boolean);
}

const redeemLabel = (method) => LABELS[method] || "";

module.exports = { LABELS, METHODS, isQrVoucher, normalizeMethods, rewardRedeemMethods, redemptionRedeemMethods, sharedMethods, primaryMethod, rewardRedeemMethod, redemptionRedeemMethod, offerRedeemMethods, redeemLabel };
