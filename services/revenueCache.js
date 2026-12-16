// services/revenueCache.js
// A 60 s cache for brand revenue figures (services/brandRevenue.js), cleared whenever a sale is written. The models
// that hold sales (Offer, LoyaltyReward, SurplusOrder, RewardRedemption) call touch() from a save / update hook, so a
// brand never waits a minute to see a bill it just confirmed. Numbers only: nothing here is written to the database.
const TTL_MS = 60_000;
const MAX = 500;
let version = 0;
const store = new Map();

function touch() { version += 1; store.clear(); }

/** the cached value for key, else compute() (a promise), kept for 60 s or until the next touch() */
async function cached(key, compute, now = Date.now()) {
  const hit = store.get(key);
  if (hit && hit.version === version && now - hit.at < TTL_MS) return hit.value;
  const startedAt = version;
  const value = await compute();
  if (startedAt === version) {
    if (store.size >= MAX) store.delete(store.keys().next().value);
    store.set(key, { value, at: now, version });
  }
  return value;
}

/** attach to a schema: any write clears the cache */
function hookSchema(schema) {
  const clear = () => touch();
  schema.post("save", clear);
  for (const op of ["updateOne", "updateMany", "findOneAndUpdate", "deleteOne", "deleteMany", "insertMany", "replaceOne"]) schema.post(op, clear);
}

module.exports = { touch, cached, hookSchema, TTL_MS };
