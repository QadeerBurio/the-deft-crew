// scripts/push-audience-backfill.js — push targeting, step 1. DRY RUN by default (reads only, prints what it would do).
//   1. links students to the universities list by the name they typed (services/push/audienceData): exact name or
//      alias (the My Campus rule), plus two safe close rules (the same letters without spaces; the short name of exactly
//      one university). Anything else that looks close goes to a review list and is NEVER linked.
//   2. repoints a stored university that was merged into an approved one to that university (owner, 14 Dec 2026).
//      A stored one with no approved target (pending, hidden/rejected, an old build's unmatched name, missing) is never
//      touched: it goes to the review list.
//   3. fills a missing city from the matched university's city.
// Never overwrites otherwise: a stored approved university is kept; a city is filled only when the account has none.
// --apply writes, in batches of 500 (only rows still empty at that moment), and prints the counts written.
// The review list (typed name, students, candidate universities) goes to reports/push-backfill-review-<time>.csv
// (reports/ is git-ignored: never committed); a name only one student typed, or one that looks like an e-mail or phone,
// is never in it.
// Prints counts and university names only: never a name, e-mail, phone, token, user id, nor the database address.
//   railway run node -r ./scripts/preload-dns.js scripts/push-audience-backfill.js            # dry run
//   railway run node -r ./scripts/preload-dns.js scripts/push-audience-backfill.js --apply    # writes
//   --no-report   don't write the review CSV
// Needs MONGO_URI (it refuses to run without it).
const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");

const csvCell = (v) => { const s = String(v ?? ""); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
function reviewCsv(r) {
  return ["name,students,why,candidates", ...r.review.map((x) => [x.name, x.count, x.status || "", (x.candidates || []).join(" | ")].map(csvCell).join(","))].join("\n") + "\n";
}

function format(r, reportPath = null) {
  const u = r.university; const c = r.city;
  return [
    `${r.apply ? "push audience backfill — APPLIED" : "[dry run — no database writes] push audience backfill"} — ${r.at}`,
    `students: ${r.students}`,
    "",
    "university",
    `  link by exact name / alias:        ${u.exact}`,
    `  link by the name without spaces:   ${u.compact}`,
    `  link by a unique short name:       ${u.short}`,
    `  already stored, approved (kept):   ${u.kept}`,
    `  stored, merged → repoint:          ${u.repoint || 0}`,
    `  stored, no approved target (review, never touched): ${u.storedReview || 0}`,
    `  typed name, not linked (review):   ${u.review}`,
    `  nothing typed:                     ${u.nothingTyped}`,
    `  → ${r.plan.students} students to ${r.plan.universities} universities; ${r.plan.repointStudents || 0} repointed`,
    "",
    "city",
    `  fill from the university:          ${c.fill}`,
    `  already set (kept as is):          ${c.keptSet}`,
    `  no city known:                     ${c.noCityKnown}`,
    `  → ${r.plan.cityStudents} students, ${r.plan.cities} cities`,
    "",
    `review list (2+ students, never linked): ${r.review.length} names`,
    ...r.review.slice(0, 30).map((x) => `  ${String(x.count).padStart(5)}  ${x.name}${x.status && x.status !== "typed, not linked" ? `  [${x.status}]` : ""}${x.candidates?.length ? `  → maybe: ${x.candidates.join(" | ")}` : ""}`),
    ...(r.review.length > 30 ? [`  … ${r.review.length - 30} more in the CSV`] : []),
    `  names typed by one student only (not listed): ${r.reviewSingletons}`,
    `  values that look like an e-mail or phone (not listed): ${r.reviewPersonalLooking}`,
    ...(reportPath ? [`  review CSV: ${reportPath}`] : []),
    "",
    r.apply ? `written: ${r.written.university} universities, ${r.written.repointed || 0} repointed, ${r.written.city} cities, in ${r.written.batches} batches` : "nothing written (add --apply to write)",
  ].join("\n");
}

async function main() {
  require("dotenv").config();
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  if (!process.env.MONGO_URI) { console.error("Refusing to run: MONGO_URI is not set."); process.exit(1); }
  await mongoose.connect(process.env.MONGO_URI);
  try {
    const { backfill } = require("../services/push/audienceData");
    const r = await backfill({ apply });
    let reportPath = null;
    if (!args.includes("--no-report") && r.review.length) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      reportPath = path.join("reports", `push-backfill-review-${apply ? "" : "dryrun-"}${stamp}.csv`);
      fs.mkdirSync(path.dirname(reportPath), { recursive: true });
      fs.writeFileSync(reportPath, reviewCsv(r));
    }
    console.log(format(r, reportPath));
  } finally {
    await mongoose.disconnect();
  }
  process.exit(0);
}

if (require.main === module) main().catch((e) => { console.error(`failed: ${e?.name || "Error"}`); process.exit(1); });
module.exports = { format, reviewCsv };
