// services/place/city.js — one place for "which city is this?" (push targeting phase 3, place-core).
// Cities are free text everywhere (a student's profile, a branch, a university, an event), so they are compared here:
//   cityName(s)            "Karachi", " karachi ", "Karachi, Pakistan", "Karāchi" → "Karachi" / "karachi" (as typed,
//                          trimmed, accents and the part after a comma dropped). The surprise-box rule since 2026-11.
//   cityFilter(name)       a MongoDB filter for that city written any of those ways (text, never a pattern)
//   exactCityRegex(c)      the push audience's rule: the same letters, any case, spaces around allowed
//   strictCityRegex(c)     the saved-group rule: the same letters, any case, nothing around
//   canonicalCity(s)       the alias list on top: "Isb" → "Islamabad", "pindi" → "Rawalpindi"; others as cityName
//   sameCity(a, b)         canonicalCity(a) and canonicalCity(b) are the same city (any case)
//   spellings(city)        every way the alias list knows to write that city ("Islamabad", "isb", "ict", …)
// The effective city of a student (owner decision, phase 3): their own city, else their university's city, else none.
// A place push with its flag on goes to students whose effective city is one of the push's cities, and to every
// student with no effective city at all ("else everyone").
//   effectiveCity(user, uniCity)      → { city, source: "own" | "university" | "none" } (canonicalCity applied)
//   effectiveCityFilter(cities)       → a User filter for those students (reads University for the university part)
//   effectiveCityFilter(cities, { noPlace: false })  the same without the students who have no place at all
//                                       (a push campaign's city filter: that city only)
// The aliases and the effective city are used only by the place flags (off by default); the surprise-box and push
// audience rules above are exactly what they were before this file (tests/place-core).
const mongoose = require("mongoose");

const cityName = (s) => String(s || "").split(",")[0].normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim().slice(0, 60);
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A MongoDB filter matching that city written any of those ways (text, never a pattern) */
const cityFilter = (name) => ({ $regex: `^\\s*${escapeRe(name).replace(/ /g, "\\s+")}\\s*(,.*)?$`, $options: "i" });
const cityRegex = (name) => new RegExp(`^\\s*${escapeRe(cityName(name)).replace(/ /g, "\\s+")}\\s*(,.*)?$`, "i");
const exactCityRegex = (c) => new RegExp(`^\\s*${escapeRe(c)}\\s*$`, "i");
const strictCityRegex = (c) => new RegExp(`^${escapeRe(c)}$`, "i");
// what a typed city may look like (the push audience's input check)
const CITY_RE = /^[A-Za-z][A-Za-z .'-]{1,59}$/;

// short and old names people type for a city → the city (lower case keys, after cityName)
const ALIASES = {
  Islamabad: ["isb", "ict", "islamabad capital territory"],
  Rawalpindi: ["rwp", "pindi", "rawal pindi"],
  Lahore: ["lhr"],
  Karachi: ["khi"],
  Faisalabad: ["fsd", "lyallpur"],
  Hyderabad: ["hyd"],
};
const BY_KEY = new Map();
for (const [city, list] of Object.entries(ALIASES)) for (const k of [city.toLowerCase(), ...list]) BY_KEY.set(k, city);

const cityKey = (s) => cityName(s).toLowerCase();
/** "Isb" → "Islamabad"; a city the list doesn't know stays as cityName wrote it; nothing → "" */
function canonicalCity(s) {
  const k = cityKey(s);
  if (!k) return "";
  return BY_KEY.get(k) || cityName(s);
}
const sameCity = (a, b) => !!canonicalCity(a) && canonicalCity(a).toLowerCase() === canonicalCity(b).toLowerCase();
/** every spelling of the city the alias list knows (the city itself first) */
function spellings(city) {
  const c = canonicalCity(city);
  if (!c) return [];
  const list = ALIASES[c] ? [c, ...ALIASES[c]] : [c];
  return [...new Set(list)];
}

/** a student's effective city: own, else the university's, else none */
function effectiveCity(user, uniCity = "") {
  const own = canonicalCity(user && user.city);
  if (own) return { city: own, source: "own" };
  const uni = canonicalCity(uniCity);
  if (uni) return { city: uni, source: "university" };
  return { city: "", source: "none" };
}

const BLANK = { $or: [{ city: { $exists: false } }, { city: null }, { city: /^\s*$/ }] };
/**
 * Students whose effective city is one of `cities`, or who have none. Only the city part: the caller adds the role,
 * tokens and the rest. Nothing (no city given) → null (the caller sends to everyone, as before).
 */
async function effectiveCityFilter(cities, { University = null, noPlace = true } = {}) {
  const wanted = new Set((cities || []).map((c) => canonicalCity(c).toLowerCase()).filter(Boolean));
  const res = [...new Set([...wanted].flatMap(spellings))].map(cityRegex);
  if (!res.length) return null;
  const Uni = University || mongoose.models.University || require("../../models/University");
  // universities are few (hundreds): their cities are read once and compared here, aliases included
  const unis = await Uni.find({ city: { $exists: true, $nin: [null, ""] } }).select("_id city").lean();
  const unisWithCity = []; const unisIn = [];
  for (const u of unis) {
    const c = canonicalCity(u.city).toLowerCase();
    if (!c) continue;
    unisWithCity.push(u._id);
    if (wanted.has(c)) unisIn.push(u._id);
  }
  return {
    $or: [
      { city: { $in: res } },
      { $and: [BLANK, { university: { $in: unisIn } }] },
      ...(noPlace ? [{ $and: [BLANK, { university: { $nin: unisWithCity } }] }] : []),
    ],
  };
}

module.exports = {
  cityName, cityFilter, cityRegex, exactCityRegex, strictCityRegex, escapeRe, CITY_RE,
  ALIASES, canonicalCity, sameCity, spellings, effectiveCity, effectiveCityFilter,
};
