// utils/liveRedemptions.js — an offer's redemptions that still stand (fix/store-reversals).
// A store order cancelled or refunded after it counted keeps its redemption, marked reversedAt (services/storeOrders.js
// reverseOrder): it is history, not a sale. Every count, cap, list and total reads redemptions through this, so a
// refunded order frees the student's daily / lifetime cap and drops out of the brand's numbers.
const live = (list) => (Array.isArray(list) ? list.filter((r) => r && !r.reversedAt) : []);

module.exports = { live };
