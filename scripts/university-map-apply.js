// scripts/university-map-apply.js — applies the owner-reviewed university map (reports/university-map.csv, git-ignored)
// with the SAME code as the portal's "match to…" and "add as new" (services/universityAdmin.js): a match moves the
// students, offers and confessions and keeps the old spelling as an alias; an add makes the typed name an approved
// university with the reviewed name and city. Each write logs one AdminActionLog row, actor "script", reason
// "owner-approved university map". No merge logic of its own.
//
// The CSV: typed_name,target,note
//   target = the exact name of an APPROVED university  → match the typed (unmatched) name into it
//   target = ADD:<name>|<city>                          → add the typed name as a new approved university
// Order: every ADD row first, then the matches (so a follow-up like "City School" → "The City School" finds it).
// Skipped and listed, never guessed: a typed name that isn't an unmatched entry; a target that isn't an approved
// university by exact name (or is ambiguous); an ADD with a blank city or a name another entry already has; anything
// touching the four campuses kept separate (COMSATS Lahore, Bahria University Islamabad, Bahria College Karachi,
// Dow Medical College). Idempotent: a row already done is reported as done and not written again.
// Prints counts and university names only: never a student's name, e-mail, phone, id, nor the database address.
//   railway run node -r ./scripts/preload-dns.js scripts/university-map-apply.js            # dry run (default)
//   railway run node -r ./scripts/preload-dns.js scripts/university-map-apply.js --apply    # writes
//   --csv <path>   another CSV (default reports/university-map.csv)
// Needs MONGO_URI (it refuses to run without it).
const fs = require("fs");
const path = require("path");

const REASON = "owner-approved university map";
const SCRIPT = { actor: "script" };
// campuses the owner keeps apart: never merged into, nor merged away, by this script
const KEEP_SEPARATE = [
  ["COMSATS Lahore", /\bcomsats\b.*\blahore\b/i],
  ["Bahria University Islamabad", /\bbahria university\b.*\bislamabad\b/i],
  ["Bahria College Karachi", /\bbahria college\b/i],
  ["Dow Medical College campus", /\bdow medical college\b/i],
];
const NUST = "National University of Sciences & Technology";

// CSV with quoted cells ("a, b" and "" inside quotes)
function parseCsv(text) {
  const rows = []; let row = []; let cell = ""; let q = false;
  const s = String(text || "").replace(/^﻿/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === '"' && s[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c; continue; }
    if (c === '"') q = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && s[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += c;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  const [head = [], ...body] = rows.filter((r) => r.some((x) => String(x).trim() !== ""));
  const at = (k) => head.map((h) => h.trim().toLowerCase()).indexOf(k);
  const [iT, iG, iN] = [at("typed_name"), at("target"), at("note")];
  if (iT < 0 || iG < 0) throw new Error("the CSV needs the columns typed_name,target");
  return body.map((r, n) => ({ line: n + 2, typed: String(r[iT] || "").trim(), target: String(r[iG] || "").trim(), note: iN >= 0 ? String(r[iN] || "").trim() : "" }));
}

function plan(rows) {
  const out = rows.map((r) => {
    if (/^ADD:/i.test(r.target)) {
      const [name, city = ""] = r.target.slice(4).split("|");
      return { ...r, kind: "add", name: name.trim(), city: city.trim() };
    }
    return { ...r, kind: "match", name: r.target };
  });
  return [...out.filter((r) => r.kind === "add"), ...out.filter((r) => r.kind === "match")];
}

const keptSeparate = (...names) => { for (const n of names) for (const [label, re] of KEEP_SEPARATE) if (re.test(n || "")) return label; return null; };
// the service's own refusals are plain words; anything else: its kind only (a database error can name the server)
// a model that isn't loaded: its name only (mongoose's message names the model, nothing else)
const missingModel = (e) => (/model "([A-Za-z0-9_]{1,60})"/.exec(String(e?.message || "")) || [])[1] || "?";
const writeError = (e) => (e?.status ? `refused: ${e.message}`
  : e?.code === 11000 ? "refused: that name is taken"
    : e?.name === "MissingSchemaError" ? `failed (MissingSchemaError: the model "${missingModel(e)}" isn't loaded)`
      : `failed (${e?.name || "Error"})`);
const students_ = (n) => `${n} student${n === 1 ? "" : "s"}`;
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// run({ csvText, apply, log }) → the report; the database must be connected (main() or a test's fake)
async function run({ csvText, apply = false, log = console.log } = {}) {
  const admin = require("../services/universityAdmin"); // first: it registers every model this path uses
  const University = require("../models/University");
  const unis = require("../services/universities");
  const rows = plan(parseCsv(csvText));
  const report = { apply, rows: [], done: { add: 0, match: 0, students: 0 }, would: { add: 0, match: 0, students: 0 }, already: 0, skipped: [] };
  const planned = new Map(); // dry run: the names the ADD rows above would create
  const students = async (id) => (await unis.countsFor([id])).get(String(id)) || 0;

  const findTarget = async (name) => {
    // dry run: an ADD row above makes this name approved (it may exist now as the unmatched entry being added)
    if (!apply && planned.has(name)) return { planned: planned.get(name) };
    const exact = await University.find({ name }).lean();
    if (exact.length === 1) return exact[0].status === "approved" ? { u: exact[0] } : { why: `"${name}" is on the list but not approved (${exact[0].status || "unmatched"})` };
    const nearby = await University.find({ name: new RegExp(`^${escapeRe(name)}$`, "i") }).select("name status").lean();
    if (nearby.length > 1) return { why: `"${name}" is ambiguous (${nearby.length} entries differ only in case)` };
    if (nearby.length === 1) return { why: `no university named exactly "${name}" (closest: "${nearby[0].name}")` };
    return { why: name === NUST ? `NUST: "${NUST}" isn't an approved university on the list` : `no approved university named "${name}"` };
  };
  const skip = (r, why) => { report.skipped.push({ line: r.line, typed: r.typed, target: r.target, why }); report.rows.push({ ...r, result: "skipped", why }); log(`  skip   line ${r.line}  ${r.typed}  → ${r.target}: ${why}`); };
  const done = (r, text) => { report.already += 1; report.rows.push({ ...r, result: "already done" }); log(`  done   line ${r.line}  ${r.typed}: ${text} (nothing to do)`); };

  log(`${apply ? "university map — APPLYING" : "[dry run — no database writes] university map"} — ${rows.length} rows (ADD rows first)`);
  for (const r of rows) {
    const sep = keptSeparate(r.typed, r.name);
    if (sep) { skip(r, `kept separate (${sep}): never merged`); continue; }
    if (!r.typed) { skip(r, "no typed name"); continue; }
    const src = await University.findOne({ name: r.typed }).lean();

    if (r.kind === "add") {
      if (!r.city) { skip(r, "ADD with a blank city: add the city in the CSV first"); continue; }
      if (!r.name || r.name.length < 3) { skip(r, "ADD without a name"); continue; }
      const existing = await University.findOne({ name: r.name }).lean();
      if (!src || src.status) {
        if (existing && existing.status === "approved" && (existing.city || "") === r.city && (!src || String(src._id) === String(existing._id) || String(src.mergedInto || "") === String(existing._id))) { done(r, `"${r.name}" (${r.city}) is on the list`); continue; }
        skip(r, !src ? "the typed name isn't in the database" : `the typed name is already ${src.mergedInto ? "merged" : `on the list (${src.status})`}`);
        continue;
      }
      if (existing && String(existing._id) !== String(src._id)) { skip(r, `"${r.name}" already exists (${existing.status || "unmatched"}): match into it instead`); continue; }
      const n = await students(src._id);
      if (!apply) { planned.set(r.name, { city: r.city }); report.would.add += 1; report.would.students += n; report.rows.push({ ...r, result: "would add", students: n }); log(`  add    line ${r.line}  ${r.typed}  → new "${r.name}" (${r.city}): ${students_(n)}`); continue; }
      try { await admin.addUnmatched(SCRIPT, src._id, { name: r.name, city: r.city }, { reason: REASON }); } catch (e) { skip(r, writeError(e)); continue; }
      report.done.add += 1; report.done.students += n;
      report.rows.push({ ...r, result: "added", students: n });
      log(`  added  line ${r.line}  ${r.typed}  → "${r.name}" (${r.city}): ${students_(n)}`);
      continue;
    }

    // a match
    const t = await findTarget(r.name);
    if (src && src.mergedInto) {
      if (t.u && String(src.mergedInto) === String(t.u._id)) { done(r, `already matched into "${r.name}"`); continue; }
      const into = await University.findById(src.mergedInto).select("name").lean();
      skip(r, `the typed name was already merged into "${into?.name || "another university"}"`); continue;
    }
    if (!src) { skip(r, "the typed name isn't in the database"); continue; }
    if (src.status) { skip(r, `the typed name is on the list itself (${src.status}): not an unmatched name`); continue; }
    if (t.why) { skip(r, t.why); continue; }
    const n = await students(src._id);
    if (!apply) {
      report.would.match += 1; report.would.students += n;
      report.rows.push({ ...r, result: "would match", students: n });
      log(`  match  line ${r.line}  ${r.typed}  → "${r.name}"${t.planned ? " (added above)" : ""}: ${students_(n)}`);
      continue;
    }
    let m;
    try { m = await admin.matchUnmatched(SCRIPT, src._id, t.u._id, { reason: REASON }); } catch (e) { skip(r, writeError(e)); continue; }
    const moved = m?.moved?.students ?? n;
    report.done.match += 1; report.done.students += moved;
    report.rows.push({ ...r, result: "matched", students: moved });
    log(`  matched line ${r.line}  ${r.typed}  → "${r.name}": ${students_(moved)} moved`);
  }

  log("");
  if (apply) log(`written: ${report.done.add} added, ${report.done.match} matched, ${report.done.students} students; ${report.already} already done; ${report.skipped.length} skipped`);
  else log(`would write: ${report.would.add} added, ${report.would.match} matched, ${report.would.students} students; ${report.already} already done; ${report.skipped.length} skipped — nothing written (add --apply to write)`);
  if (report.skipped.length) { log("skipped (fix in the CSV or on the list, then run again):"); for (const s of report.skipped) log(`  line ${s.line}  ${s.typed}  → ${s.target}: ${s.why}`); }
  return report;
}

async function main(args = process.argv.slice(2)) {
  const apply = args.includes("--apply");
  const i = args.indexOf("--csv");
  const file = path.resolve(i >= 0 && args[i + 1] ? args[i + 1] : path.join(__dirname, "..", "reports", "university-map.csv"));
  if (!fs.existsSync(file)) { console.error(`no CSV at ${file}`); process.exit(1); }
  if (!process.env.MONGO_URI) { console.error("Refusing to run: MONGO_URI is not set."); process.exit(1); }
  const mongoose = require("mongoose");
  await mongoose.connect(process.env.MONGO_URI);
  try { await run({ csvText: fs.readFileSync(file, "utf8"), apply }); } finally { await mongoose.disconnect(); }
}

if (require.main === module) main().catch((e) => { console.error(`failed: ${writeError(e)}`); process.exit(1); });
module.exports = { main, run, parseCsv, plan, writeError, KEEP_SEPARATE, REASON };
