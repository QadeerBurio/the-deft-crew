// services/admissions/importer.js — the admissions CSV / Excel bulk import (feat/admissions), in the style of the
// scholarship import: one row = one university + intake + call (+ level, + programme). Every new row is a DRAFT:
// nothing reaches the app until an admin with admissions.review publishes it.
//   skipped, with the row number and the reason: a university that isn't on the list (add it first), a country that
//   doesn't match the university's, a link that isn't official, an unreadable date, a duplicate (university + intake +
//   call + level + programme; already saved, or twice in the file)
//   dryRun: the same checks and the same report, nothing saved
const Admission = require("../../models/Admission");
const University = require("../../models/University");
const { getVal, formatDate } = require("../../utils/importRows");
const { keyOf } = require("../universities");
const { cleanFields } = require("./fields");

const HEADERS = [
  "University", "Country", "City", "Intake", "Call", "Level", "Programme", "Opens", "Deadline", "Deadline Time", "Timezone",
  "Fee Amount", "Fee Currency", "No Fee", "English Tests", "MOI Accepted", "Min CGPA", "CGPA Scale", "CGPA Applies To",
  "Extra Steps", "Documents", "Apply URL", "Source URL", "Is Estimate", "Notes",
];
// a made-up example row (the template): never real data
const EXAMPLE = {
  University: "University of Example", Country: "IT", City: "Example City", Intake: "2027/28", Call: "first", Level: "master",
  Programme: "", Opens: "2027-01-15", Deadline: "2027-03-31", "Deadline Time": "13:00", Timezone: "Europe/Rome",
  "Fee Amount": "30", "Fee Currency": "EUR", "No Fee": "", "English Tests": "IELTS 6.0; TOEFL_iBT 80", "MOI Accepted": "yes",
  "Min CGPA": "2.8", "CGPA Scale": "4", "CGPA Applies To": "PK",
  "Extra Steps": "universitaly|https://www.universitaly.it/|2027-04-30; dsu", "Documents": "Transcript; Degree certificate; Passport",
  "Apply URL": "https://apply.example.it/", "Source URL": "https://www.example.it/admissions", "Is Estimate": "no", Notes: "",
};

const csvCell = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
const templateCsv = () => `${HEADERS.map(csvCell).join(",")}\n${HEADERS.map((h) => csvCell(EXAMPLE[h] ?? "")).join(",")}\n`;

const yes = (s) => /^(y|yes|true|1)$/i.test(String(s || "").trim());
const split = (s) => String(s || "").split(/;|\n/).map((x) => x.trim()).filter(Boolean);

/** a CSV row → the editor's field shape (cleanFields checks it) */
function rowToInput(row, date1904) {
  const date = (...k) => { const raw = getVal(row, ...k); return raw ? formatDate(raw, date1904) : ""; };
  const tests = split(getVal(row, "English Tests", "English")).map((t) => {
    const m = /^(.*?)[\s:=]+([\d.,]+)$/.exec(t);
    return m ? { test: m[1].trim(), min: m[2] } : { test: t, min: "" };
  });
  const cgpaMin = getVal(row, "Min CGPA", "CGPA");
  const steps = split(getVal(row, "Extra Steps")).map((s) => {
    const [kind, url = "", deadline = ""] = s.split("|").map((x) => x.trim());
    return { kind, url, deadline: deadline ? formatDate(deadline, date1904) : "" };
  });
  return {
    city: getVal(row, "City"),
    intake: getVal(row, "Intake"),
    call: getVal(row, "Call"),
    level: getVal(row, "Level", "Degree"),
    programme: getVal(row, "Programme", "Program"),
    opens: date("Opens", "Opens On", "Application Start"),
    deadline: date("Deadline", "Application Deadline"),
    deadlineTime: getVal(row, "Deadline Time"),
    timezone: getVal(row, "Timezone", "Time Zone"),
    fee: { none: yes(getVal(row, "No Fee")), amount: getVal(row, "Fee Amount", "Application Fee"), currency: getVal(row, "Fee Currency", "Currency") },
    english: { tests, moiAccepted: getVal(row, "MOI Accepted", "MOI") || "unknown" },
    cgpa: cgpaMin ? [{ min: cgpaMin, scale: getVal(row, "CGPA Scale") || 4, appliesTo: getVal(row, "CGPA Applies To") || "all" }] : [],
    extraSteps: steps,
    documents: split(getVal(row, "Documents")),
    applyUrl: getVal(row, "Apply URL", "Application URL"),
    sourceUrl: getVal(row, "Source URL", "Source"),
    isEstimate: yes(getVal(row, "Is Estimate", "Estimate")),
    notes: getVal(row, "Notes"),
  };
}

/** every approved university (any country), with the keys its name, short name and aliases match */
async function universityIndex() {
  const rows = await University.find({ status: "approved" }).select("name shortName city country aliases officialDomains").lean();
  const byKey = new Map();
  for (const u of rows) for (const k of [u.name, u.shortName, ...(u.aliases || [])].map(keyOf).filter(Boolean)) if (!byKey.has(k)) byKey.set(k, u);
  return byKey;
}

const dupKey = (v) => [String(v.university), v.intake, v.call, v.level, v.programmeKey || "", v.isEstimate ? 1 : 0].join("|");

/**
 * rows: the sheet's rows; → { created, skipped, totalRows, dryRun, createdRows: [{ row, university, intake, call, level, programme }], skippedRows: [{ row, university, reason }] }
 */
async function importRows(rows, { date1904, by = null, dryRun = false } = {}) {
  const unis = await universityIndex();
  const seen = new Set();
  const createdRows = [];
  const skippedRows = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const rowNum = (row.__rowNum__ ?? i + 1) + 1;
    const name = getVal(row, "University", "Institution");
    const skip = (reason) => skippedRows.push({ row: rowNum, university: name || "N/A", reason });
    if (!name) { skip("University is required"); continue; }
    const uni = unis.get(keyOf(name));
    if (!uni) { skip(`"${name}" isn't on the university list (add it, with its country and official domains, first)`); continue; }
    const country = getVal(row, "Country").toUpperCase();
    const uniCountry = String(uni.country || "PK").toUpperCase();
    if (country && country !== uniCountry) { skip(`Country ${country} doesn't match ${uni.name} (${uniCountry})`); continue; }
    const { value, errors } = cleanFields(rowToInput(row, date1904), uni);
    if (errors.length) { skip(errors.map((e) => e.message).join("; ")); continue; }
    const key = dupKey(value);
    if (seen.has(key)) { skip("Duplicate of an earlier row in this file (university + intake + call + level + programme)"); continue; }
    seen.add(key);
    const existing = await Admission.findOne({ university: value.university, intake: value.intake, call: value.call, level: value.level, programmeKey: value.programmeKey || "", isEstimate: !!value.isEstimate }).select("_id state").lean();
    if (existing) { skip(`Already saved (${existing.state}): university + intake + call + level + programme`); continue; }
    if (!dryRun) {
      try {
        await Admission.create({ ...value, state: "draft", source: "import", createdBy: by });
      } catch (e) {
        if (e?.code === 11000) { skip("Already saved: university + intake + call + level + programme"); continue; }
        throw e;
      }
    }
    createdRows.push({ row: rowNum, university: uni.name, intake: value.intake, call: value.call, level: value.level, programme: value.programme || "" });
  }
  return { created: createdRows.length, skipped: skippedRows.length, totalRows: rows.length, dryRun: !!dryRun, createdRows, skippedRows };
}

module.exports = { importRows, rowToInput, templateCsv, HEADERS, EXAMPLE };
