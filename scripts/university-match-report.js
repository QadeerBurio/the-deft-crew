// scripts/university-match-report.js (fix/university-match-contact)
// How students' saved universities match the shared directory, with the server's own rule for My Campus
// (services/events/audience.matchUniversity): the stored id of an approved row (or a row an admin merged into one), else
// the saved name equal to exactly one approved university's name or alias (case, spaces, "&"/"and" and punctuation
// don't matter; a short or partial name never matches).
//
// DRY RUN (default; reads only):
//   per university: students matched by id, by exact name, by alias
//   "alias after seeding": students who match only an alias that is in seeds/universities-pk.json but not yet in the
//     database (run `node scripts/seed-universities.js --apply` first; this script never writes aliases)
//   the top 50 unmatched saved values (the name the student saved) with how many students
//   MUET (Mehran University of Engineering & Technology) on its own: exact counts
// --apply: for students matched by EXACT NAME or ALIAS against the database (not seed-only aliases), saves the matched
//   university's id on the account (user.university); the saved name (universityName) is kept. Idempotent: a second
//   run finds them matched by id. Never touches a student matched by id, an unmatched student, or anything else.
//
// Prints counts and university names only: never a student's name, e-mail, phone or id; never MONGO_URI (host only).
//   railway run node -r ./scripts/preload-dns.js scripts/university-match-report.js            # dry run
//   railway run node -r ./scripts/preload-dns.js scripts/university-match-report.js --apply    # writes
const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
const { matchUniversity, norm } = require("../services/events/audience");

const TOP = 50;
const MUET = "Mehran University of Engineering & Technology";
const SEED = path.join(__dirname, "..", "seeds", "universities-pk.json");

function seedAliases(file = SEED) {
  try {
    const seed = JSON.parse(fs.readFileSync(file, "utf8"));
    return new Map(seed.universities.map((u) => [u.name, u.aliases || []]));
  } catch {
    return new Map();
  }
}

/** { report, toApply: Map(universityId → [userId]) }. models: { User, University } */
async function analyse({ User, University }, { seed = seedAliases() } = {}) {
  const rows = await University.find({}).select("name shortName aliases status mergedInto").lean();
  const byIdMap = new Map(rows.map((u) => [String(u._id), u]));
  const byId = (id) => byIdMap.get(String(id)) || null;
  const approved = rows.filter((u) => u.status === "approved");
  // the same rows with the seed's aliases too (what matches once seed-universities --apply has run)
  const approvedSeeded = approved.map((u) => ({ ...u, aliases: [...new Set([...(u.aliases || []), ...(seed.get(u.name) || [])])] }));
  const per = new Map(); // id → { name, byId, byName, byAlias, byAliasAfterSeeding }
  const slot = (id) => {
    if (!per.has(id)) per.set(id, { id, name: byId(id)?.name || id, byId: 0, byName: 0, byAlias: 0, byAliasAfterSeeding: 0 });
    return per.get(id);
  };
  const unmatched = new Map(); // norm(saved) → { saved, students }
  const toApply = new Map();
  const total = { students: 0, byId: 0, byName: 0, byAlias: 0, byAliasAfterSeeding: 0, unmatched: 0, noUniversity: 0 };
  const students = await User.find({ $or: [{ role: "student" }, { role: { $exists: false } }, { role: null }] }).select("university universityName").lean();
  for (const s of students) {
    total.students++;
    const m = matchUniversity(s, byId, approved);
    if (m.id && m.how === "id") { slot(m.id).byId++; total.byId++; continue; }
    if (m.id) {
      // the text matchUniversity compared: the saved name, else the name of the (unapproved) row the account points to
      const typed = s.universityName || byId(s.university)?.name || "";
      if (norm(typed) === norm(m.name)) { slot(m.id).byName++; total.byName++; } else { slot(m.id).byAlias++; total.byAlias++; }
      if (!toApply.has(m.id)) toApply.set(m.id, []);
      toApply.get(m.id).push(s._id);
      continue;
    }
    const later = m.typed ? matchUniversity(s, byId, approvedSeeded) : { id: null };
    if (later.id) { slot(later.id).byAliasAfterSeeding++; total.byAliasAfterSeeding++; continue; }
    if (!m.typed) { total.noUniversity++; continue; }
    total.unmatched++;
    const k = norm(m.typed);
    if (!unmatched.has(k)) unmatched.set(k, { saved: m.typed, students: 0 });
    unmatched.get(k).students++;
  }
  const universities = [...per.values()].sort((a, b) => (b.byId + b.byName + b.byAlias + b.byAliasAfterSeeding) - (a.byId + a.byName + a.byAlias + a.byAliasAfterSeeding) || a.name.localeCompare(b.name));
  const muetRow = approved.find((u) => u.name === MUET);
  const muetUnmatched = [...unmatched.values()].filter((x) => /mehran|muet/i.test(x.saved));
  const muet = muetRow
    ? { ...(per.get(String(muetRow._id)) || { byId: 0, byName: 0, byAlias: 0, byAliasAfterSeeding: 0 }), name: MUET, unmatchedMentioningMehran: muetUnmatched.reduce((n, x) => n + x.students, 0), unmatchedValues: muetUnmatched }
    : null;
  return {
    report: { total, universities, topUnmatched: [...unmatched.values()].sort((a, b) => b.students - a.students || a.saved.localeCompare(b.saved)).slice(0, TOP), distinctUnmatched: unmatched.size, muet },
    toApply,
  };
}

/** --apply: user.university = the matched id (exact name / alias in the database). → { updated, universities } */
async function apply({ User }, toApply, { recount } = {}) {
  let updated = 0;
  for (const [uniId, ids] of toApply) {
    for (let i = 0; i < ids.length; i += 500) {
      const r = await User.updateMany({ _id: { $in: ids.slice(i, i + 500) } }, { $set: { university: new mongoose.Types.ObjectId(String(uniId)) } });
      updated += r.modifiedCount || 0;
    }
  }
  if (recount && toApply.size) await recount([...toApply.keys()]);
  return { updated, universities: toApply.size };
}

async function main() {
  require("dotenv").config();
  const doApply = process.argv.includes("--apply");
  if (!process.env.MONGO_URI) { console.error("Refusing to run: MONGO_URI is not set."); process.exit(1); }
  const where = (() => { try { const u = new URL(process.env.MONGO_URI); return `${u.hostname}${u.pathname}`; } catch { return "(unreadable MONGO_URI)"; } })();
  console.log(`database: ${where} (${doApply ? "APPLY: saves the matched university id on exact-name / alias matches" : "DRY RUN: nothing is changed"})`);
  await mongoose.connect(process.env.MONGO_URI);
  try {
    const User = require("../models/User");
    const University = require("../models/University");
    const { report: r, toApply } = await analyse({ User, University });
    const t = r.total;
    console.log(`students: ${t.students}`);
    console.log(`  matched by saved id: ${t.byId}`);
    console.log(`  matched by exact name: ${t.byName}   by alias: ${t.byAlias}   (--apply saves the id for these ${t.byName + t.byAlias})`);
    console.log(`  would match an alias once the seed is applied: ${t.byAliasAfterSeeding} (run node scripts/seed-universities.js --apply first)`);
    console.log(`  unmatched: ${t.unmatched} (${r.distinctUnmatched} different saved values)   no university saved: ${t.noUniversity}`);
    console.log("\nper university (id / exact name / alias / alias after seeding):");
    for (const u of r.universities) console.log(`  ${String(u.byId).padStart(6)} ${String(u.byName).padStart(5)} ${String(u.byAlias).padStart(5)} ${String(u.byAliasAfterSeeding).padStart(5)}  ${u.name}`);
    console.log(`\ntop ${TOP} unmatched saved values (students):`);
    for (const x of r.topUnmatched) console.log(`  ${String(x.students).padStart(6)}  ${x.saved}`);
    if (r.muet) {
      const m = r.muet;
      console.log(`\nMUET (${m.name}): by id ${m.byId}, by exact name ${m.byName}, by alias ${m.byAlias}, alias after seeding ${m.byAliasAfterSeeding}; matched now ${m.byId + m.byName + m.byAlias}`);
      console.log(`  unmatched students whose saved value mentions Mehran / MUET: ${m.unmatchedMentioningMehran}`);
      for (const x of m.unmatchedValues.slice(0, 20)) console.log(`    ${String(x.students).padStart(6)}  ${x.saved}`);
    } else console.log(`\nMUET: "${MUET}" is not an approved university in this database`);
    if (doApply) {
      const out = await apply({ User }, toApply, { recount: require("../services/universities").recount });
      console.log(`\nAPPLIED: ${out.updated} account(s) now store their university's id (${out.universities} universities recounted)`);
    } else console.log("\nnothing was changed (add --apply to save the id for exact-name / alias matches)");
  } finally {
    await mongoose.disconnect();
  }
  process.exit(0);
}

if (require.main === module) main().catch((e) => { console.error(`failed: ${e.name}: ${e.message}`); process.exit(1); });

module.exports = { analyse, apply, seedAliases, TOP, MUET };
