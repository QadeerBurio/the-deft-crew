// utils/importRows.js — helpers for CSV / Excel bulk imports (shared by the exchange / scholarship import in
// routes/admin.routes.js and the admissions import, services/admissions/importer.js).
//   readSheet(buffer)              → { rows, date1904 } the first sheet's rows (header row = keys), or throws a 400
//   getVal(row, ...names)          the first non-blank cell among these headers (exact, then any case), trimmed
//   formatDate(val, date1904)      an Excel date number or a date text → "YYYY-MM-DD"; unreadable text is returned as is
//   parseList(val)                 "a; b, c" or lines → ["a", "b", "c"]
const XLSX = require("xlsx");

function readSheet(buffer) {
  const workbook = XLSX.read(buffer, { type: "buffer", raw: true });
  const sheetName = workbook.SheetNames[0];
  if (!sheetName) throw Object.assign(new Error("Uploaded file has no sheets."), { status: 400 });
  return { rows: XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { defval: "" }), date1904: workbook.Workbook?.WBProps?.date1904 };
}

function getVal(row, ...keys) {
  for (const k of keys) {
    if (row[k] !== undefined && row[k] !== null && String(row[k]).trim() !== "") return String(row[k]).trim();
    const lowerKey = k.toLowerCase();
    for (const rowKey of Object.keys(row)) {
      if (rowKey.toLowerCase() === lowerKey && row[rowKey] !== undefined && row[rowKey] !== null && String(row[rowKey]).trim() !== "") {
        return String(row[rowKey]).trim();
      }
    }
  }
  return "";
}

function formatDate(val, date1904) {
  if (!val) return "";
  if (/^\d{5,7}(?:\.\d+)?$/.test(val)) {
    const parsed = XLSX.SSF.parse_date_code(Number(val), { date1904 });
    if (parsed) return `${String(parsed.y).padStart(4, "0")}-${String(parsed.m).padStart(2, "0")}-${String(parsed.d).padStart(2, "0")}`;
  }
  const date = new Date(val);
  return Number.isNaN(date.getTime()) ? val : date.toISOString().slice(0, 10);
}

function parseList(val) {
  if (!val) return [];
  if (Array.isArray(val)) return val.map((s) => String(s).trim()).filter(Boolean);
  return String(val).split(/;|\n|,/).map((s) => s.trim()).filter(Boolean);
}

module.exports = { readSheet, getVal, formatDate, parseList };
