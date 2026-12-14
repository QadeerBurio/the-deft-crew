// scripts/push-audience-audit.js — push targeting, step 1 (READ-ONLY; never writes).
// How ready the student base is for targeted pushes:
//   students with a matched university (a stored id of an approved row), stored but not approved (merged / hidden),
//   matchable by the typed name (the backfill can link them), unmatched typed names, none at all
//   students with / without a city, and how many without one could get it from their university
//   reachable: a token of the tdc project (d14cdf3a), a token with no project recorded (shown apart), only tokens of the
//   old project, no token, the phone refused notifications
//   unmatched typed university names, grouped, with how many students (a name only one student typed is counted as a
//   "singleton" and never shown; a value that looks like an e-mail or a phone number is never shown)
// Prints counts and university names only: never a name, e-mail, phone, token, user id, nor the database address.
//   railway run node -r ./scripts/preload-dns.js scripts/push-audience-audit.js
// Needs MONGO_URI (it refuses to run without it).
const mongoose = require("mongoose");

function format(r) {
  const pct = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : "0%");
  const u = r.university; const c = r.city; const p = r.reach; const s = r.students;
  const lines = [
    `push audience audit (read-only) — ${r.at}`,
    `students: ${s}`,
    "",
    "university",
    `  matched (stored, approved):           ${u.storedApproved} (${pct(u.storedApproved, s)})`,
    `  stored but not approved (merged/hidden): ${u.storedNotApproved}`,
    `  matchable by the typed name (backfill): ${u.matchableByName}`,
    `  typed name, no match:                 ${u.unmatchedTyped}`,
    `  none:                                 ${u.none}`,
    "",
    "city",
    `  with a city:                          ${c.with} (${pct(c.with, s)})`,
    `  without:                              ${c.without}`,
    `  without, fillable from the university: ${c.fillableFromUniversity}`,
    "",
    "reachable by push",
    `  token on the tdc project (d14cdf3a):  ${p.d14cdf3a}`,
    `  token with no project recorded:       ${p.noProject}`,
    `  reachable (both):                     ${p.d14cdf3a + p.noProject} (${pct(p.d14cdf3a + p.noProject, s)})`,
    `  only old-project tokens:              ${p.otherProject}`,
    `  phone refused notifications:          ${p.pushRefused}`,
    `  no token:                             ${p.noToken}`,
    "",
    `unmatched typed university names (2+ students): ${r.unmatchedNames.length}`,
    ...r.unmatchedNames.slice(0, 100).map((x) => `  ${String(x.count).padStart(5)}  ${x.name}`),
    ...(r.unmatchedNames.length > 100 ? [`  … and ${r.unmatchedNames.length - 100} more names`] : []),
    `  names typed by one student only (not shown): ${r.unmatchedSingletons}`,
    `  values that look like an e-mail or phone (not shown): ${r.unmatchedPersonalLooking}`,
  ];
  return lines.join("\n");
}

async function main() {
  require("dotenv").config();
  if (!process.env.MONGO_URI) { console.error("Refusing to run: MONGO_URI is not set."); process.exit(1); }
  await mongoose.connect(process.env.MONGO_URI);
  try {
    const { audit } = require("../services/push/audienceData");
    console.log(format(await audit()));
  } finally {
    await mongoose.disconnect();
  }
  process.exit(0);
}

if (require.main === module) main().catch((e) => { console.error(`failed: ${e?.name || "Error"}`); process.exit(1); });
module.exports = { format };
