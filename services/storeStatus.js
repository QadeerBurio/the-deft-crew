// services/storeStatus.js
// The online store a brand really has, for admin and brand lists:
//   { platform: "none" | "woocommerce" | "shopify" | "custom", status: "none" | "connected" | "error" | "pending", storeUrl }
// From BrandStoreConnection (one per brand, every platform; feat/store-connect). A brand linked to Shopify before
// Store Connect has only User.shopifyStoreUrl (kept in sync): it counts as a connected Shopify store until
// scripts/migrate-store-platform.js gives it a connection. ShopifyStore (the old install record) is no longer read.
// No keys, ever.
const BrandStoreConnection = require("../models/BrandStoreConnection");
const User = require("../models/User");

async function onlineStoresFor(brandIds) {
  const ids = brandIds.filter(Boolean);
  const out = new Map();
  if (!ids.length) return out;
  const [conns, linked] = await Promise.all([
    BrandStoreConnection.find({ brand: { $in: ids }, status: { $ne: "disconnected" } }).select("brand platform status storeUrl shopDomain").lean(),
    User.find({ _id: { $in: ids }, role: "brand", shopifyStoreUrl: { $gt: "" } }).select("_id shopifyStoreUrl").lean(),
  ]);
  for (const id of ids) out.set(String(id), { platform: "none", status: "none", storeUrl: "" });
  for (const u of linked) out.set(String(u._id), { platform: "shopify", status: "connected", storeUrl: `https://${String(u.shopifyStoreUrl).replace(/^https?:\/\//, "").replace(/\/$/, "")}` });
  for (const c of conns) {
    const storeUrl = c.storeUrl || (c.shopDomain ? `https://${c.shopDomain}` : "");
    out.set(String(c.brand), { platform: c.platform || "woocommerce", status: c.status, storeUrl });
  }
  return out;
}

module.exports = { onlineStoresFor };
