// scripts/fix-referred-by.js (fix/referral-count): finds referral links stored in a shape the counts can't match, and
// (with --apply) rewrites them as signup writes them: User.referredBy = the referrer's ObjectId.
// Signup has always written an ObjectId, so normally there is nothing to fix; the crew screen's counts already accept an
// id stored as a string (services/engagement/referral.js). This is for anything an old import or script left behind:
//   a string holding a user id          → that id as an ObjectId (when the user exists)
//   a string holding a referral code    → the ObjectId of the student with that code
//   anything else (or nobody found)     → reported, never changed
// It also reports, read-only, referrers whose stored counter (User.referralCount, set at signup) differs from the
// students who point at them now (deleted accounts make it larger); the counter is never changed here.
// Safe to run again: only non-ObjectId values are touched, so a second --apply changes nothing.
//   node scripts/fix-referred-by.js            # dry run (default): prints what would change, writes NOTHING
//   node scripts/fix-referred-by.js --apply    # writes, one log line per change
//   With Railway's variables (from the server folder):
//   railway run node -r ./scripts/preload-dns.js scripts/fix-referred-by.js
// Needs MONGO_URI. Prints ids and counts only (no names, e-mails or codes).
const mongoose = require("mongoose");
const User = require("../models/User");

const HEX24 = /^[0-9a-fA-F]{24}$/;

/** { scanned, ok, fixes: [{ id, from, to, how }], unresolved: [{ id, why }], counters: [{ id, stored, joined }] } */
async function plan({ apply = false, say = console.log, coll = User.collection } = {}) {
  const out = { scanned: 0, ok: 0, fixes: [], unresolved: [], counters: [] };
  // every referral link that isn't an ObjectId (BSON type 7); null / missing means "no referrer"
  const odd = await coll.find({ referredBy: { $exists: true, $ne: null, $not: { $type: "objectId" } } }, { projection: { _id: 1, referredBy: 1 } }).toArray();
  out.scanned = await coll.countDocuments({ referredBy: { $exists: true, $ne: null } });
  out.ok = out.scanned - odd.length;
  for (const doc of odd) {
    const raw = doc.referredBy;
    const s = typeof raw === "string" ? raw.trim() : "";
    let to = null; let how = "";
    if (HEX24.test(s) && (await coll.countDocuments({ _id: new mongoose.Types.ObjectId(s) }, { limit: 1 }))) { to = new mongoose.Types.ObjectId(s); how = "id as string"; }
    else if (/^[A-Za-z0-9]{4,12}$/.test(s)) {
      const byCode = await coll.find({ referralCode: s.toUpperCase() }, { projection: { _id: 1 } }).limit(2).toArray();
      if (byCode.length === 1) { to = byCode[0]._id; how = "referral code"; }
    }
    if (!to) { out.unresolved.push({ id: String(doc._id), why: typeof raw === "string" ? "no user with that id or code" : `a ${typeof raw}, not a string` }); continue; }
    if (String(to) === String(doc._id)) { out.unresolved.push({ id: String(doc._id), why: "points at itself" }); continue; }
    out.fixes.push({ id: String(doc._id), from: typeof raw, to: String(to), how });
    if (apply) {
      // only if it's still the value read (idempotent, and never overwrites a change made meanwhile)
      await coll.updateOne({ _id: doc._id, referredBy: raw }, { $set: { referredBy: to } });
      say(`[fix-referred-by] ${doc._id}: referredBy (${how}) → ObjectId ${to}`);
    }
  }
  // read-only: stored counters that differ from who points at each referrer now
  const counted = await coll.aggregate([{ $match: { referredBy: { $type: "objectId" } } }, { $group: { _id: "$referredBy", joined: { $sum: 1 } } }]).toArray();
  const joinedOf = new Map(counted.map((c) => [String(c._id), c.joined]));
  const withCounter = await coll.find({ referralCount: { $gt: 0 } }, { projection: { _id: 1, referralCount: 1 } }).toArray();
  for (const u of withCounter) {
    const joined = joinedOf.get(String(u._id)) || 0;
    if (joined !== u.referralCount) out.counters.push({ id: String(u._id), stored: u.referralCount, joined });
  }
  say(`[fix-referred-by] ${apply ? "APPLY" : "dry run (nothing written)"}: ${out.scanned} referral links, ${out.ok} already ObjectIds, ${out.fixes.length} ${apply ? "fixed" : "to fix"}, ${out.unresolved.length} left as they are`);
  for (const f of out.fixes) say(`  fix  ${f.id}: ${f.how} → ${f.to}`);
  for (const u of out.unresolved) say(`  skip ${u.id}: ${u.why}`);
  if (out.counters.length) {
    say(`[fix-referred-by] ${out.counters.length} referrer(s) whose stored referralCount differs from the students pointing at them (not changed; deleted accounts make the counter larger):`);
    for (const c of out.counters.slice(0, 50)) say(`  ${c.id}: counter ${c.stored}, pointing now ${c.joined}`);
  }
  return out;
}

module.exports = { plan };

if (require.main === module) {
  (async () => {
    require("dotenv").config();
    const connectDB = require("../config/db");
    const { useServerDns } = require("../config/dns");
    if (typeof useServerDns === "function") useServerDns();
    await connectDB();
    try {
      await plan({ apply: process.argv.includes("--apply") });
    } catch (err) {
      console.error("stopped:", err.message);
      process.exitCode = 1;
    } finally {
      await mongoose.disconnect();
    }
  })();
}
