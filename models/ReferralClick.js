// models/ReferralClick.js — one open of an invite link (routes/invites.routes.js: the invite page, or the portal's
// go.gettdc.pk redirect for Android). code, the referrer, the channel (?c=), the platform (from the user agent:
// android / ios / desktop), the user agent, a salted hash of the address (never the address itself) and when.
// Kept 90 days (fix/invite-links): a TTL index on `at`, set up by ensureTtl() at server start (it converts the plain
// `at` index older deployments created; MongoDB allows one index per key, so the schema doesn't declare it).
const mongoose = require('mongoose');

const KEEP_DAYS = 90;
const TTL_SECONDS = KEEP_DAYS * 24 * 60 * 60;

const referralClickSchema = new mongoose.Schema(
  {
    code: { type: String, required: true, index: true },
    referrer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    channel: {
      type: String,
      enum: ['ig', 'wa', 'tt', 'copy', 'image', 'direct', 'unknown'],
      default: 'unknown',
    },
    platform: {
      type: String,
      enum: ['android', 'ios', 'desktop', 'unknown'],
      default: 'unknown',
    },
    userAgent: { type: String, default: '' },
    ip: { type: String, default: '' }, // a salted hash, never the address
    at: { type: Date, default: Date.now }, // TTL: ensureTtl()
  },
  { timestamps: true }
);

referralClickSchema.index({ referrer: 1, at: -1 });
referralClickSchema.index({ code: 1, at: -1 });

const ReferralClick = mongoose.model('ReferralClick', referralClickSchema);

/** the platform of a user agent: android | ios | desktop (anything that isn't a phone) */
function platformOf(userAgent) {
  const ua = String(userAgent || '');
  if (!ua) return 'unknown';
  if (/android/i.test(ua)) return 'android';
  if (/iphone|ipad|ipod/i.test(ua)) return 'ios';
  return 'desktop';
}

/**
 * Clicks expire after 90 days: make the `at` index a TTL index (convert an existing plain one with collMod, or create
 * it). Never throws; returns what it did: "ok" | "converted" | "created" | "failed".
 */
async function ensureTtl(model = ReferralClick) {
  try {
    const coll = model.collection;
    const indexes = await coll.indexes().catch((e) => (e && e.codeName === 'NamespaceNotFound' ? [] : Promise.reject(e)));
    const at = (indexes || []).find((i) => i && i.key && Object.keys(i.key).length === 1 && i.key.at === 1);
    if (at && at.expireAfterSeconds === TTL_SECONDS) return 'ok';
    if (at) {
      await model.db.db.command({ collMod: coll.collectionName, index: { keyPattern: { at: 1 }, expireAfterSeconds: TTL_SECONDS } });
      console.log(`[invites] clicks now expire after ${KEEP_DAYS} days (index converted)`);
      return 'converted';
    }
    await coll.createIndex({ at: 1 }, { expireAfterSeconds: TTL_SECONDS });
    console.log(`[invites] clicks expire after ${KEEP_DAYS} days (index created)`);
    return 'created';
  } catch (e) {
    console.error(`[invites] click expiry not set up: ${e.message}`);
    return 'failed';
  }
}

module.exports = ReferralClick;
module.exports.platformOf = platformOf;
module.exports.ensureTtl = ensureTtl;
module.exports.KEEP_DAYS = KEEP_DAYS;
module.exports.TTL_SECONDS = TTL_SECONDS;
