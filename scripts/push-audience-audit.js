// scripts/push-audience-audit.js — push targeting, step 1 (READ-ONLY; never writes).
// How ready the student base is for targeted pushes:
//   students with a matched university (a stored id of an approved row), stored but not approved (merged / hidden),
//   matchable by the typed name (the backfill can link them), unmatched typed names, none at all
//   students with / without a city, and how many without one could get it from their university
//   reachable: a token of the tdc project (d14cdf3a), a token with no project recorded (shown apart), only tokens of the
//   old project, no token, the phone refused notifications
//   the stored-but-not-approved split: merged into an approved one / into one that isn't, an old build's unmatched name,
//   pending, hidden with no target, the row missing
//   no token: signup not finished, account not active, seen in the app, last active, app version, token history
//   (removed as device gone / had one, no record / no sign of one), platform, permission reported by the app
//   old-project tokens: per project, which Railway variable sends to 112506b0 (its NAME, never the value), active in
//   30 days, a delivered push in 30 days
//   unmatched typed university names, grouped, with how many students (a name only one student typed is counted as a
//   "singleton" and never shown; a value that looks like an e-mail or a phone number is never shown)
// Prints counts and university names only: never a name, e-mail, phone, token, user id, nor the database address.
//   railway run node -r ./scripts/preload-dns.js scripts/push-audience-audit.js
// Needs MONGO_URI (it refuses to run without it).
const mongoose = require("mongoose");

const ORDER = (o, keys) => keys.filter((k) => o[k]).map((k) => [k, o[k]]).concat(Object.entries(o).filter(([k]) => !keys.includes(k)).sort((a, b) => b[1] - a[1]));
const rows = (o, keys, labels = {}) => ORDER(o || {}, keys).map(([k, v]) => `    ${(labels[k] || k).padEnd(34)} ${v}`);
const sendLine = (name) => name === "EXPO_ACCESS_TOKEN" ? "only the shared fallback (EXPO_ACCESS_TOKEN is set)"
  : name ? `yes (${name} is set)` : "no access token set: Expo accepts the send only while Enhanced Push Security is off";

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
    ...(r.storedNotApprovedBy ? [
      "  stored but not approved, by kind",
      ...rows(r.storedNotApprovedBy, ["mergedIntoApproved", "mergedIntoNotApproved", "unmatchedEntry", "pending", "hiddenNoTarget", "missing", "other"], {
        mergedIntoApproved: "merged into an approved one", mergedIntoNotApproved: "merged into one not approved",
        unmatchedEntry: "old build's unmatched name", pending: "pending (student request)", hiddenNoTarget: "hidden/rejected, no target",
        missing: "the row no longer exists", other: "other" }),
      `    (of these, the typed name matches an approved one exactly: ${r.storedNotApprovedNameMatches})`,
    ] : []),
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
    ...(r.noToken ? (() => { const t = r.noToken; return [
      "",
      `no token: ${t.total} students`,
      `  sign-up not finished (e-mail code never entered, can't sign in): ${t.signupNotFinished}`,
      `  account not active (suspended / banned / deactivated): ${t.accountNotActive}`,
      "  signed up on web vs app: not recorded (students can sign up only in the app; admins can add students, unmarked)",
      "  signed up", ...rows(t.signedUp, ["d30", "d90", "older", "unknown"], { d30: "in the last 30 days", d90: "31-90 days ago", older: "more than 90 days ago" }),
      "  any app event on record (400 days)", ...rows(t.seenInApp, ["yes", "no"], { yes: "yes", no: "none (never opened, or not in 400 days)" }),
      "  last active", ...rows(t.lastActive, ["d7", "d30", "d90", "older", "never"], { d7: "7 days", d30: "8-30 days", d90: "31-90 days", older: "more than 90 days", never: "never recorded" }),
      "  last app version seen (app_open, sent since 30 Nov 2026)", ...rows(t.appVersion, [], { notReported: "not reported" }),
      "  token history", ...rows(t.tokenHistory, ["removedDeviceGone", "removedLogout", "removedOtherAccount", "hadOneNoRecord", "noEvidence"], { removedDeviceGone: "removed: device gone (Expo)", removedLogout: "removed: logout", removedOtherAccount: "removed: phone moved to another account", hadOneNoRecord: "had one (pushes sent), removed unrecorded", noEvidence: "no sign one was ever saved" }),
      `  the app reported "token fetch failed": ${t.fetchFailed ? t.fetchFailed.students : 0}`, ...rows(t.fetchFailed?.byErrorType, []),
      "  platform", ...rows(t.platform, ["android", "ios", "unknown"]),
      "  notification permission reported by the app", ...rows(t.permissionReported, ["granted", "denied", "neverReported", "noProfile"], { neverReported: "never reported", noProfile: "no engagement profile" }),
    ]; })() : []),
    ...(r.oldProject ? (() => { const o = r.oldProject; return [
      "",
      `only old-project tokens: ${o.total} students`,
      ...rows(o.byProject, ["112506b0", "other"], { "112506b0": "project 112506b0", other: "another project" }),
      `  server set up to send to 112506b0: ${sendLine(o.sendConfig?.["112506b0"])}`,
      `  (for comparison, d14cdf3a: ${sendLine(o.sendConfig?.d14cdf3a)})`,
      `  active in the last 30 days:         ${o.active30}`,
      `  got a delivered push in 30 days:    ${o.deliveredOk30}`,
      "  last app version seen", ...rows(o.appVersion, [], { notReported: "not reported" }),
    ]; })() : []),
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
