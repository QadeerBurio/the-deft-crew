// services/storeStats/table.js: read a store report file into rows (feat/app-growth).
//   decode(buffer)   gzip is unpacked (Apple's segments may be gzipped); UTF-16 (Google Play's CSVs) or UTF-8 text
//   parse(text)      comma- or tab-separated (whichever the header uses), quoted fields, → [{ header: value }]
//   num(v)           "1,234" / "" / undefined → a number (0 when empty)
//   isoDay(v)        "2026-11-20" | "11/20/2026" | "20261120" → "2026-11-20" (null if not a date)
const zlib = require("zlib");

function decode(buf) {
  let b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || "");
  if (b.length > 2 && b[0] === 0x1f && b[1] === 0x8b) b = zlib.gunzipSync(b);
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) return b.subarray(2).toString("utf16le");
  if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) { const s = Buffer.from(b.subarray(2)); s.swap16(); return s.toString("utf16le"); }
  if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return b.subarray(3).toString("utf8");
  // UTF-16LE without a byte-order mark: every other byte of plain text is zero
  if (b.length >= 4 && b[1] === 0 && b[3] === 0) return b.toString("utf16le");
  return b.toString("utf8");
}

function splitLine(line, sep) {
  const out = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c;
    } else if (c === '"') q = true;
    else if (c === sep) { out.push(cur); cur = ""; } else cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

function parse(text) {
  const lines = String(text || "").replace(/^﻿/, "").split(/\r?\n/).filter((l) => l.trim() !== "");
  if (!lines.length) return [];
  const sep = lines[0].includes("\t") ? "\t" : ",";
  const head = splitLine(lines[0], sep);
  return lines.slice(1).map((l) => {
    const cells = splitLine(l, sep);
    return Object.fromEntries(head.map((h, i) => [h, cells[i] ?? ""]));
  });
}

/** a row's value by column name, ignoring case and spacing ("Daily Device Installs" = "daily device installs") */
function col(row, ...names) {
  const want = names.map((n) => n.toLowerCase().replace(/\s+/g, " ").trim());
  for (const [k, v] of Object.entries(row)) if (want.includes(k.toLowerCase().replace(/\s+/g, " ").trim())) return v;
  return undefined;
}

const num = (v) => { const n = Number(String(v ?? "").replace(/,/g, "").trim()); return Number.isFinite(n) ? n : 0; };

function isoDay(v) {
  const s = String(v || "").trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) return `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  m = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  return null;
}

module.exports = { decode, parse, col, num, isoDay };
