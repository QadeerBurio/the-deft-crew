// services/appVersion.js
// The app version policy (models/AppVersionPolicy.js): what the app needs to decide "update required" / "update
// recommended", and the admin's change of it (logged in AdminActionLog as app.version.update).
//   policy()  → { minimum, recommended, message, stores: { android, ios }, updatedAt }   cached 60 s
//   update({ minimum, recommended, message, reason }, adminId) → the new policy; VersionError (400) when not valid
//   compare(a, b) → -1 | 0 | 1 for "x.y.z" versions
const AppVersionPolicy = require("../models/AppVersionPolicy");

const VERSION_RE = /^\d{1,3}\.\d{1,3}\.\d{1,3}$/;
// the same store pages the app links to (app/src/components/Points.js)
const STORES = {
  android: "https://play.google.com/store/apps/details?id=com.aqkhan110.tdc",
  ios: "https://apps.apple.com/app/id6765877675",
};
const CACHE_MS = 60 * 1000;

class VersionError extends Error {
  constructor(message, code = "INVALID_VERSION") {
    super(message);
    this.status = 400;
    this.code = code;
  }
}

function compare(a, b) {
  const pa = String(a).split(".").map(Number);
  const pb = String(b).split(".").map(Number);
  for (let i = 0; i < 3; i += 1) {
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
  }
  return 0;
}

const view = (doc) => ({
  minimum: doc?.minimum || "",
  recommended: doc?.recommended || "",
  message: doc?.message || "",
  stores: STORES,
  updatedAt: doc?.updatedAt || null,
});

let cached = null;
let cachedAt = 0;

async function policy({ fresh = false } = {}) {
  if (!fresh && cached && Date.now() - cachedAt < CACHE_MS) return cached;
  const doc = await AppVersionPolicy.findOne({ key: "app" }).lean();
  cached = view(doc);
  cachedAt = Date.now();
  return cached;
}

function clean(v, what) {
  const s = String(v ?? "").trim();
  if (s && !VERSION_RE.test(s)) throw new VersionError(`${what} must look like 1.3.6 (or stay empty)`);
  return s;
}

async function update({ minimum, recommended, message, reason } = {}, adminId) {
  const next = {
    minimum: clean(minimum, "minimum"),
    recommended: clean(recommended, "recommended"),
    message: String(message ?? "").trim(),
  };
  if (next.message.length > 200) throw new VersionError("message: 200 characters at most");
  if (next.minimum && next.recommended && compare(next.minimum, next.recommended) > 0) {
    throw new VersionError("minimum can't be above recommended");
  }
  const before = await AppVersionPolicy.findOne({ key: "app" }).lean();
  await AppVersionPolicy.updateOne({ key: "app" }, { $set: { ...next, updatedBy: adminId } }, { upsert: true });
  try {
    await require("../models/AdminActionLog").create({
      admin: adminId,
      action: "app.version.update",
      targetType: "AppVersionPolicy",
      targetId: "app",
      before: before ? { minimum: before.minimum || "", recommended: before.recommended || "", message: before.message || "" } : null,
      after: next,
      reason: String(reason || "").trim().slice(0, 500),
    });
  } catch (e) {
    console.error("[appVersion] log", e?.message);
  }
  cached = null;
  return policy({ fresh: true });
}

module.exports = { policy, update, compare, VersionError, STORES, VERSION_RE, _reset: () => { cached = null; } };
