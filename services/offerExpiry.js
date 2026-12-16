// services/offerExpiry.js: a brand offer whose "valid until" day has ended (Karachi time) is archived, exactly like an
// offer replaced by a newer one: hidden from students, closed to new claims, codes and scans; its claims and
// redemptions stay in revenue, savings and the brand's history (fix/rewards-batch-a).
//   archiveEndedOffers(now)  one pass → the number archived now (idempotent: only offers not yet archived)
//   start()                  a pass 15 s after start, then every minute (job "offerExpiry", config/featureFlags.js)
// Routes also treat an offer past its validUntil as ended (utils/offerDates.offerEnded), so the minute between
// passes never lets a claim, code or scan through.
const Offer = require("../models/Offer");
const { clearOfferCaches } = require("../utils/cache");

async function archiveEndedOffers(now = new Date()) {
  const ended = await Offer.find({ status: { $ne: "archived" }, validUntil: { $ne: null, $lte: now } }).select("_id brand").lean();
  let archived = 0;
  for (const offer of ended) {
    const r = await Offer.updateOne({ _id: offer._id, status: { $ne: "archived" } }, { $set: { status: "archived", archivedAt: now } });
    if (r.modifiedCount) {
      archived++;
      await clearOfferCaches({ brandId: String(offer.brand) });
    }
  }
  if (archived) console.log(`[offers] archived ${archived} offer(s) past their end date`);
  return archived;
}

let timer = null;
function start() {
  if (timer) return;
  const run = () => archiveEndedOffers().catch((err) => console.error("[offers] end-date pass failed:", err?.message || err));
  setTimeout(run, 15000).unref?.();
  timer = setInterval(run, 60000);
  timer.unref?.();
}

module.exports = { archiveEndedOffers, start };
