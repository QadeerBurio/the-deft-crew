// models/BrandStoreConnection.js
// A brand's online store connection: ONE per brand (unique index on brand, unchanged), on one platform at a time
// (feat/store-connect). To switch platform the brand disconnects first.
//   woocommerce  wc-auth / manual REST keys (keyEnc, secretEnc, order webhook), or the "tdc for WooCommerce" plugin
//                (connectMethod "plugin": the plugin signs orders with apiKey + apiSecretEnc, like a custom website)
//   shopify      linked through the tdc Shopify app (shopDomain). The Shopify token stays in the Shopify app; the
//                server never stores it. User.shopifyStoreUrl is kept in sync for now (backward compat).
//   custom       a brand's own website: public key + secret (apiKey, apiSecretEnc), signed order API (/api/v1/store)
// Credentials are sealed with utils/secretBox (AES-256-GCM, STORE_CREDENTIALS_KEY) and never selected unless a query
// asks for them by name; toJSON drops them anyway, so no route can send them to a client by accident.
const mongoose = require("mongoose");

const SECRET_FIELDS = ["keyEnc", "secretEnc", "webhookSecretEnc", "stateHash", "apiSecretEnc"];
const PLATFORMS = ["woocommerce", "shopify", "custom"];

const brandStoreConnectionSchema = new mongoose.Schema(
  {
    brand: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, unique: true, index: true },
    platform: { type: String, enum: PLATFORMS, default: "woocommerce" },
    // https origin + path of the store, no trailing slash (WooCommerce / custom); https://<shop> for Shopify
    storeUrl: { type: String, default: "" },
    // Shopify only: <store>.myshopify.com
    shopDomain: { type: String, default: "", lowercase: true, trim: true },
    // pending: waiting (WooCommerce keys, the Shopify install, a custom site's first signed order); connected; error
    status: { type: String, enum: ["pending", "connected", "error", "disconnected"], default: "pending", index: true },
    connectMethod: { type: String, enum: ["wc-auth", "manual", "migrated", "plugin", "shopify-app", "api-key"], default: "wc-auth" },

    keyEnc: { type: String, default: "", select: false },
    secretEnc: { type: String, default: "", select: false },
    wcKeyId: { type: Number, default: null }, // WooCommerce's id for the key (to revoke it there)
    keyPermissions: { type: String, default: "" },

    webhookId: { type: Number, default: null },
    webhookSecretEnc: { type: String, default: "", select: false },
    webhookStatus: { type: String, enum: ["none", "active", "error"], default: "none" },

    // signed order API (custom website and the WooCommerce plugin): the public key, and the secret, sealed
    apiKey: { type: String, default: undefined },
    apiSecretEnc: { type: String, default: "", select: false },
    apiSecretSetAt: { type: Date, default: null },

    // one-time state for the wc-auth callback (sha256 of the random value), and when it stops working
    stateHash: { type: String, default: "", select: false },
    stateExpiresAt: { type: Date, default: null },

    lastCheckAt: { type: Date, default: null },
    lastEventAt: { type: Date, default: null }, // the last order event that reached us (any platform)
    lastSyncAt: { type: Date, default: null }, // the last code created on the store
    lastError: { type: String, default: "" }, // short, never a key or secret
    // the last refused requests (bad signature, old timestamp ...): shown in the event log, newest last, max 20
    rejections: { type: [{ at: Date, reason: String, _id: false }], default: [] },
    connectedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    connectedAt: { type: Date, default: null },
    disconnectedAt: { type: Date, default: null },
    disconnectedBy: { type: String, default: "" }, // "brand" | "admin" | "shopify-uninstall"
  },
  {
    timestamps: true,
    toJSON: {
      transform: (doc, ret) => {
        for (const f of SECRET_FIELDS) delete ret[f];
        return ret;
      },
    },
  }
);

// new (additive): find a connection by its public API key (documents without a key are not in it), or by shop
brandStoreConnectionSchema.index({ apiKey: 1 }, { name: "unique_store_api_key", unique: true, partialFilterExpression: { apiKey: { $type: "string" } } });
brandStoreConnectionSchema.index({ shopDomain: 1 }, { name: "store_shop_domain" });

module.exports = mongoose.models.BrandStoreConnection || mongoose.model("BrandStoreConnection", brandStoreConnectionSchema);
module.exports.SECRET_FIELDS = SECRET_FIELDS;
module.exports.PLATFORMS = PLATFORMS;
