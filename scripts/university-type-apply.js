// scripts/university-type-apply.js — sets University.type (university | college | school) where it is still blank
// (feat/university-type). Never overwrites a type that is set; never touches "sector".
// Which type, in this order (the first that applies wins):
//   1. the owner's decisions (DECISIONS below), by exact name (case, accents, "&" and punctuation ignored)
//   2. name rules: "University", or "Institute of … Technology / Sciences" → university; "School" → school
//      "College" with neither → left blank and listed for the owner
//      (a "School" from the HEC list, source "seed", follows the rule but is listed too: those award degrees)
//   anything else → left blank
// Only entries on the list (approved, pending, or hidden but not merged away); typed names nobody has matched yet
// (unmatched) and merged-away entries are left alone. The rows the university map added (reports/university-map.csv,
// ADD rows) that still end up blank are listed by name.
// The dry run (default) writes nothing to the database and writes reports/university-type-review.csv
// (name, current, proposed, why) for the owner to check. --apply writes: through the portal's own code
// (services/universityAdmin.js), one "university.edit" log row per entry, actor "script", reason
// "owner-approved university types". Running it again changes nothing.
// Prints counts and university names only: never a student, an id or the database address.
//   railway run node -r ./scripts/preload-dns.js scripts/university-type-apply.js            # dry run (default)
//   railway run node -r ./scripts/preload-dns.js scripts/university-type-apply.js --apply    # writes
//   --review <path>  where the review CSV goes (default reports/university-type-review.csv)
//   --map <path>     the university map (default reports/university-map.csv; skipped if missing)
// Needs MONGO_URI (it refuses to run without it).
const fs = require("fs");
const path = require("path");
const { parseCsv, writeError } = require("./university-map-apply");

const REASON = "owner-approved university types";
const SCRIPT = { actor: "script" };
// the owner's decisions (they override the name rules); "if it exists": a name that isn't on the list is listed
const DECISIONS = [
  ["Liaquat College of Medicine & Dentistry", "university"],
  ["Dow International Medical College", "university"],
  ["Jinnah Medical & Dental College", "university"],
  ["Ziauddin Medical College", "university"],
  ["Nixor College", "college"],
  ["Cedar College", "college"],
  ["Alpha College", "college"],
  ["Adamjee Government Science College", "college"],
  ["DJ Sindh Government Science College", "college"],
  ["Meritorious College", "college"],
  ["COMMECS College", "college"],
  ["Tabani's School & College", "college"],
  ["The Millennium Universal College (TMUC)", "college"],
  ["Aga Khan Higher Secondary School", "school"],
  ["The City School", "school"],
  ["Beaconhouse", "school"],
  ["Roots Millennium Schools and Colleges", "school"],
];

// the same name, whatever the case, accents, "&" / "and" and punctuation
const same = (s) => String(s || "").toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/&/g, " and ")
  .replace(/[^a-z0-9]+/g, " ").trim();

// the name rules: { type, why } or { type: "", why } (blank, with or without a reason to list it)
function byName(name) {
  const n = String(name || "");
  if (/\buniversit(y|ies)\b/i.test(n)) return { type: "university", why: 'name rule: "University"' };
  if (/\binstitute of\b.*\b(technology|sciences)\b/i.test(n)) return { type: "university", why: 'name rule: "Institute of … Technology / Sciences"' };
  if (/\bschools?\b/i.test(n)) return { type: "school", why: 'name rule: "School"' };
  if (/\bcolleges?\b/i.test(n)) return { type: "", why: '"College" only: left blank for the owner', check: true };
  return { type: "", why: "no rule" };
}

const csvCell = (v) => (/[",\n\r]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
const toCsv = (rows) => ["name,current,proposed,why", ...rows.map((r) => [r.name, r.current, r.proposed, r.why].map(csvCell).join(","))].join("\n") + "\n";

// run({ apply, mapCsvText, log }) → the report (the database must be connected: main() or a test's fake)
async function run({ apply = false, mapCsvText = null, log = console.log } = {}) {
  const admin = require("../services/universityAdmin"); // first: it registers every model this path uses
  const University = require("../models/University");
  const all = await University.find({}).lean();
  const onList = all.filter((u) => u.status && !u.mergedInto);
  const report = { apply, rows: [], set: { university: 0, college: 0, school: 0 }, kept: [], check: [], hecSchool: [], missing: [], ambiguous: [], mapBlank: [], skipped: { unmatched: 0, merged: 0 } };
  report.skipped.unmatched = all.filter((u) => !u.status && !u.mergedInto).length;
  report.skipped.merged = all.filter((u) => u.mergedInto).length;

  // 1. the owner's decisions, by exact name
  const decided = new Map(); // entry id → { type, why }
  for (const [name, type] of DECISIONS) {
    const hits = onList.filter((u) => same(u.name) === same(name));
    if (!hits.length) { report.missing.push(name); continue; }
    if (hits.length > 1) { report.ambiguous.push(name); continue; }
    decided.set(String(hits[0]._id), { type, why: "owner's decision" });
  }

  // 2. every entry on the list: decision, else name rule; never overwrite
  for (const u of [...onList].sort((a, b) => a.name.localeCompare(b.name))) {
    const current = u.type || "";
    const p = decided.get(String(u._id)) || byName(u.name);
    const row = { id: String(u._id), name: u.name, current, proposed: "", why: p.why };
    if (current) {
      row.proposed = current;
      row.why = p.type && p.type !== current ? `already ${current}: kept (would have been ${p.type})` : `already ${current}: kept`;
      if (p.type && p.type !== current) report.kept.push(`${u.name} (${current}; ${p.type} proposed)`);
    } else {
      row.proposed = p.type;
      if (p.check) report.check.push(u.name);
      if (p.type === "school" && u.source === "seed" && !decided.has(String(u._id))) { report.hecSchool.push(u.name); row.why += " (on the HEC list: check)"; }
    }
    row.change = !current && !!p.type;
    report.rows.push(row);
  }

  // the map's ADD rows that stay blank
  if (mapCsvText) {
    const adds = parseCsv(mapCsvText).filter((r) => /^ADD:/i.test(r.target)).map((r) => r.target.slice(4).split("|")[0].trim());
    for (const name of adds) {
      const r = report.rows.find((x) => same(x.name) === same(name));
      if (r && !r.proposed) report.mapBlank.push(name);
      else if (!r && !report.missing.includes(name)) report.mapBlank.push(`${name} (not on the list)`);
    }
  }

  const changes = report.rows.filter((r) => r.change);
  log(`${apply ? "university types — APPLYING" : "[dry run — no database writes] university types"} — ${onList.length} entries on the list (${report.skipped.unmatched} unmatched names and ${report.skipped.merged} merged-away entries left alone)`);
  for (const r of changes) {
    if (apply) {
      try {
        const u = await admin.load(r.id);
        if (u.type) { r.change = false; r.why = `already ${u.type}: kept`; log(`  kept   ${r.name}: already ${u.type}`); continue; } // set meanwhile
        const before = admin.snap(u);
        admin.applyFields(u, { type: r.proposed });
        await u.save();
        await admin.audit(SCRIPT, "university.edit", u, before, admin.snap(u), REASON);
      } catch (e) { r.change = false; r.why = writeError(e); log(`  failed ${r.name}: ${writeError(e)}`); continue; }
    }
    report.set[r.proposed] += 1;
    log(`  ${apply ? "set   " : "would set"} ${r.name} → ${r.proposed} (${r.why})`);
  }

  const n = report.set;
  const total = n.university + n.college + n.school;
  log("");
  log(`${apply ? "written" : "would set"}: ${total} (${n.university} university, ${n.college} college, ${n.school} school); ${report.rows.filter((r) => r.current).length} already set, kept; ${report.rows.filter((r) => !r.current && !r.proposed).length} left blank${apply ? "" : " — nothing written (add --apply to write)"}`);
  const list = (title, names) => { if (names.length) { log(`${title} (${names.length}):`); names.forEach((x) => log(`  ${x}`)); } };
  list('"College" only, left blank: set these yourself', report.check);
  list('"School" on the HEC degree list: set to school by the rule, check these', report.hecSchool);
  list("from the university map, still blank", report.mapBlank);
  list("decided, but no entry with that name on the list", report.missing);
  list("decided, but more than one entry has that name: left blank", report.ambiguous);
  list("already set to something else: kept", report.kept);
  return report;
}

async function main(args = process.argv.slice(2)) {
  const apply = args.includes("--apply");
  const arg = (k, d) => { const i = args.indexOf(k); return path.resolve(i >= 0 && args[i + 1] ? args[i + 1] : d); };
  const reports = path.join(__dirname, "..", "reports");
  const review = arg("--review", path.join(reports, "university-type-review.csv"));
  const map = arg("--map", path.join(reports, "university-map.csv"));
  if (!process.env.MONGO_URI) { console.error("Refusing to run: MONGO_URI is not set."); process.exit(1); }
  const mongoose = require("mongoose");
  await mongoose.connect(process.env.MONGO_URI);
  try {
    const report = await run({ apply, mapCsvText: fs.existsSync(map) ? fs.readFileSync(map, "utf8") : null });
    if (!apply) {
      fs.mkdirSync(path.dirname(review), { recursive: true });
      fs.writeFileSync(review, toCsv(report.rows));
      console.log(`review: ${path.relative(process.cwd(), review) || review} (${report.rows.length} rows)`);
    }
  } finally { await mongoose.disconnect(); }
}

if (require.main === module) main().catch((e) => { console.error(`failed: ${writeError(e)}`); process.exit(1); });
module.exports = { main, run, byName, toCsv, same, DECISIONS, REASON };
