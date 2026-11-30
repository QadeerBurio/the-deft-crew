// services/analytics/cityClean.js: a student's city as a clean name from the app's list, read at query time only
// (feat/admin-breakdown). Nothing is written back to User.city.
//   cleanCity(raw)        → { key, label }  "Karachi" for "karachi ", "Karachi, Pakistan", "KHI", "Karachi, Sindh";
//                           { key: "not_set" } for empty; { key: "other", raw } when it isn't a city on the list
//   studentCity(user)     → the same, plus the bucket "karachi_old_default": "Karachi" on an account made before
//                           2026-11-24 14:20 (Karachi time, when new accounts stopped getting it automatically) that the
//                           student never confirmed (no cityConfirmedAt): it may not be where they are
//   BUCKETS               the labels of the buckets that aren't a city
const { CITIES, SHORT } = require("../../config/pkCities");

// release r4 (upgrade/p3b-coach) reached main: new student accounts start with no city from here on
const OLD_DEFAULT_UNTIL = new Date("2026-11-24T14:20:54+05:00");
const BUCKETS = { not_set: "not set", other: "other", karachi_old_default: "Karachi (old default, unconfirmed)" };

const norm = (s) => String(s || "")
  .normalize("NFKD").replace(/[̀-ͯ]/g, "")
  .toLowerCase()
  .replace(/[.]/g, "")
  .replace(/[^a-z0-9, ]+/g, " ")
  .replace(/\s+/g, " ")
  .trim();
const compact = (s) => s.replace(/[\s,]/g, "");
// every way a listed city is matched: its name with and without spaces ("Mirpur Khas" = "Mirpurkhas": the first wins)
const BY_KEY = new Map();
for (const c of CITIES) for (const k of [norm(c), compact(norm(c))]) if (!BY_KEY.has(k)) BY_KEY.set(k, c);
for (const [k, c] of Object.entries(SHORT)) if (c) for (const kk of [norm(k), compact(norm(k))]) if (!BY_KEY.has(kk)) BY_KEY.set(kk, c);

const COUNTRY = /\s*,?\s*\b(pakistan|pk|pak)\s*$/;
const PROVINCE = /\s*,\s*(sindh|punjab|kpk|kp|khyber pakhtunkhwa|balochistan|baluchistan|gilgit baltistan|gb|ajk|azad kashmir|ict|islamabad capital territory)\s*$/;

function lookup(text) {
  if (!text) return null;
  return BY_KEY.get(text) || BY_KEY.get(compact(text)) || null;
}

/** a typed / picked city → a city on the list, or "not_set" / "other" */
function cleanCity(raw) {
  let s = norm(raw);
  if (!s) return { key: "not_set", label: BUCKETS.not_set };
  for (let i = 0; i < 2; i++) s = s.replace(COUNTRY, "").replace(PROVINCE, "").trim();
  const hit = lookup(s) || lookup(s.split(",")[0].trim());
  if (hit) return { key: hit, label: hit };
  return { key: "other", label: BUCKETS.other, raw: String(raw).replace(/\s+/g, " ").trim().slice(0, 60) };
}

/** the student's own city, with the old automatic "Karachi" kept apart */
function studentCity(u) {
  const c = cleanCity(u?.city);
  // the automatic value was exactly "Karachi" (a student who typed "Karachi, Pakistan" chose it). Before the cut-off, a
  // student who picked Karachi stored the same value, so the two can't be told apart: hence "unconfirmed"
  if (String(u?.city || "").trim() === "Karachi" && !u?.cityConfirmedAt && u?.createdAt && new Date(u.createdAt) < OLD_DEFAULT_UNTIL) return { key: "karachi_old_default", label: BUCKETS.karachi_old_default };
  return c;
}

module.exports = { cleanCity, studentCity, BUCKETS, OLD_DEFAULT_UNTIL };
