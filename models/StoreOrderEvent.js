// models/StoreOrderEvent.js (feat/store-connect)
// One order a connected store told us about (Shopify, WooCommerce or a custom website), once per connection +
// order id (unique), so a webhook retry or a resent order never counts twice. Only what ROI needs is kept: the
// codes used, the amounts, the currency, the order's payment state. No customer name, e-mail, address or phone.
//   outcome   counted    a paid order with at least one tdc code: the codes are used, the sales are in brandSales
//             waiting    not paid yet (a later update may count it)
//             no_code    no tdc code of this brand on the order
//             test       a test (sandbox) order: never counted, never in analytics
//             cancelled  cancelled / refunded / voided before it counted
//             reversed   cancelled / refunded AFTER it counted: kept, its redemptions marked reversed (out of revenue)
const mongoose = require("mongoose");

const schema = new mongoose.Schema(
  {
    connection: { type: mongoose.Schema.Types.ObjectId, ref: "BrandStoreConnection", required: true },
    brand: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    platform: { type: String, enum: ["woocommerce", "shopify", "custom"], required: true },
    externalOrderId: { type: String, required: true },
    test: { type: Boolean, default: false },
    codes: { type: [String], default: [] }, // every discount code on the order (upper case)
    countedCodes: { type: [String], default: [] }, // the tdc codes that were counted
    subtotal: { type: Number, default: null },
    total: { type: Number, default: null },
    discountTotal: { type: Number, default: null },
    currency: { type: String, default: "" },
    paymentStatus: { type: String, default: "" }, // the store's own word (paid, processing, pending ...)
    outcome: { type: String, enum: ["counted", "waiting", "no_code", "test", "cancelled", "reversed"], default: "waiting" },
    reversedAt: { type: Date, default: null },
    orderCreatedAt: { type: Date, default: null },
    countedAt: { type: Date, default: null },
    updates: { type: Number }, // how many times the store sent this order ($inc on every delivery; no default)
    raw: { type: mongoose.Schema.Types.Mixed, default: null }, // trimmed: ids, status, totals, codes; no customer data
  },
  { timestamps: true }
);

schema.index({ connection: 1, externalOrderId: 1 }, { name: "unique_store_order", unique: true });
schema.index({ connection: 1, createdAt: -1 });

module.exports = mongoose.models.StoreOrderEvent || mongoose.model("StoreOrderEvent", schema);
