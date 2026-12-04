// scripts/event-audience-university-dry-run.js
// READ ONLY (Phase 2: event audience + My Campus). Before university events are used, shows how many students' saved
// university resolves to the directory with the server's own rule (services/events/audience.matchUniversity: the stored
// id of an approved row, or an exact name / alias), how many don't, and the 30 most common unmatched names with the
// directory university they probably mean (services/universityMatch.suggest, the same suggestions the admin's
// "unmatched universities" page shows). It changes nothing: fixing a name is the admin's call (merge / approve in the
// admin portal, or the student updates their profile).
//
// It never writes, never prints MONGO_URI (only host and database), and prints no student's name, e-mail or phone:
// only counts and the university names students typed.
//   MONGO_URI=<the database> node scripts/event-audience-university-dry-run.js
// (run by the owner; with a .env in the server folder, dotenv reads MONGO_URI from it as the server does)
const mongoose = require("mongoose");
const { matchUniversity, norm } = require("../services/events/audience");
const matcher = require("../services/universityMatch");

const TOP = 30;

/** The report, read only. User / University: the mongoose models. */
async function report(User, University) {
  const rows = await University.find({}).select("name shortName city aliases status mergedInto").lean();
  const byIdMap = new Map(rows.map((u) => [String(u._id), u]));
  const byId = (id) => byIdMap.get(String(id)) || null;
  const approved = rows.filter((u) => u.status === "approved");
  const out = { students: 0, matched: 0, matchedById: 0, matchedByName: 0, unmatched: 0, noUniversity: 0 };
  const unmatched = new Map(); // normalised name → { name, students }
  const cursor = User.find({ $or: [{ role: "student" }, { role: { $exists: false } }, { role: null }] }).select("university universityName").lean().cursor();
  for await (const u of cursor) {
    out.students++;
    const m = matchUniversity(u, byId, approved);
    if (m.id) { out.matched++; if (m.how === "id") out.matchedById++; else out.matchedByName++; continue; }
    if (!m.typed) { out.noUniversity++; continue; }
    out.unmatched++;
    const k = norm(m.typed);
    if (!unmatched.has(k)) unmatched.set(k, { name: m.typed, students: 0 });
    unmatched.get(k).students++;
  }
  out.topUnmatched = [...unmatched.values()].sort((a, b) => b.students - a.students || a.name.localeCompare(b.name)).slice(0, TOP).map((x) => {
    const s = matcher.suggest(x.name, approved);
    return { name: x.name, students: x.students, suggestion: s.match ? s.match.name : null, confidence: s.confidence };
  });
  out.distinctUnmatchedNames = unmatched.size;
  return out;
}

async function main() {
  require("dotenv").config();
  if (!process.env.MONGO_URI) { console.error("Refusing to run: MONGO_URI is not set."); process.exit(1); }
  const where = (() => { try { const u = new URL(process.env.MONGO_URI); return `${u.hostname}${u.pathname}`; } catch { return "(unreadable MONGO_URI)"; } })();
  console.log(`database: ${where} (read only, nothing is changed)`);
  await mongoose.connect(process.env.MONGO_URI);
  try {
    const r = await report(require("../models/User"), require("../models/University"));
    const pct = (n) => (r.students ? ` (${Math.round((n / r.students) * 1000) / 10}%)` : "");
    console.log(`students: ${r.students}`);
    console.log(`  matched to the directory: ${r.matched}${pct(r.matched)}  (by saved id ${r.matchedById}, by exact name ${r.matchedByName})`);
    console.log(`  not matched (a name that isn't exactly one approved university): ${r.unmatched}${pct(r.unmatched)}, ${r.distinctUnmatchedNames} different names`);
    console.log(`  no university saved: ${r.noUniversity}${pct(r.noUniversity)}`);
    console.log(`top ${TOP} unmatched names (students → suggested directory university, confidence):`);
    for (const x of r.topUnmatched) console.log(`  ${String(x.students).padStart(5)}  ${x.name}  →  ${x.suggestion || "(no suggestion)"}  [${x.confidence}]`);
    console.log("nothing was changed. To fix a name: merge or approve it on the admin portal's universities page.");
  } finally {
    await mongoose.disconnect();
  }
  process.exit(0);
}

if (require.main === module) main().catch((e) => { console.error(`failed: ${e.name}`); process.exit(1); });

module.exports = { report, TOP };
