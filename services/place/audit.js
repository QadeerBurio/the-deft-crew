// services/place/audit.js — how students resolve to a city (push targeting phase 3, place-core). READ-ONLY.
//   audit({ batch }) → {
//     students,                                   every student account
//     bySource: { own, university, none },       their effective city comes from their own city / their university /
//                                                 nowhere (services/place/city.js effectiveCity)
//     ownDiffersFromUniversity,                   own city set, university city set, not the same city
//     aliasUsed,                                  own city written as a known alias ("Isb", "pindi")
//     topCities: [{ city, count }],               effective cities, most students first (top 25; 2+ students)
//     unmatched: [{ value, count }],              own city values that aren't a known city (no university has it,
//                                                 the alias list doesn't know it), 2+ students each
//     unmatchedSingletons,                        distinct values typed by one student only (counted, never shown)
//     unmatchedPersonalLooking,                   students whose value looks like an e-mail, a phone or an address
//                                                 with numbers (counted, never shown)
//   }
// Values and counts only: never a name, e-mail, phone, token or id.
const mongoose = require("mongoose");
const { cityName, canonicalCity, effectiveCity } = require("./city");

const model = (name) => mongoose.models[name] || require(`../../models/${name}`);
// a value that may be about a person rather than a city: an @ or any digit (e-mails, phones, addresses)
const PERSONAL = /@|\d/;

async function audit({ batch = 2000 } = {}) {
  const User = model("User");
  const University = model("University");
  const unis = await University.find({}).select("_id city").lean();
  const uniCity = new Map(unis.map((u) => [String(u._id), u.city || ""]));
  const known = new Set();
  for (const u of unis) { const c = canonicalCity(u.city).toLowerCase(); if (c) known.add(c); }
  for (const c of Object.keys(require("./city").ALIASES)) known.add(c.toLowerCase());

  const r = { students: 0, bySource: { own: 0, university: 0, none: 0 }, ownDiffersFromUniversity: 0, aliasUsed: 0 };
  const cities = new Map();
  const typed = new Map();
  let personal = 0;
  let last = null;
  for (;;) {
    const q = { role: "student", ...(last ? { _id: { $gt: last } } : {}) };
    const page = await User.find(q).select("_id city university").sort({ _id: 1 }).limit(batch).lean();
    if (!page.length) break;
    last = page[page.length - 1]._id;
    for (const s of page) {
      r.students += 1;
      const uc = s.university ? uniCity.get(String(s.university)) || "" : "";
      const e = effectiveCity(s, uc);
      r.bySource[e.source] += 1;
      if (e.city) cities.set(e.city, (cities.get(e.city) || 0) + 1);
      const raw = cityName(s.city);
      if (!raw) continue;
      if (canonicalCity(uc) && canonicalCity(uc).toLowerCase() !== e.city.toLowerCase()) r.ownDiffersFromUniversity += 1;
      if (canonicalCity(raw).toLowerCase() !== raw.toLowerCase()) r.aliasUsed += 1;
      if (PERSONAL.test(String(s.city))) { personal += 1; continue; }
      if (known.has(canonicalCity(raw).toLowerCase())) continue;
      const k = raw.toLowerCase();
      const t = typed.get(k) || { value: k, count: 0 };
      t.count += 1;
      typed.set(k, t);
    }
    if (page.length < batch) break;
  }
  r.topCities = [...cities].map(([city, count]) => ({ city, count })).filter((c) => c.count >= 2 && !PERSONAL.test(c.city))
    .sort((a, b) => b.count - a.count || a.city.localeCompare(b.city)).slice(0, 25);
  const all = [...typed.values()];
  r.unmatched = all.filter((t) => t.count >= 2).sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
  r.unmatchedSingletons = all.filter((t) => t.count < 2).length;
  r.unmatchedPersonalLooking = personal;
  return r;
}

function format(r, at = new Date()) {
  const pct = (a) => (r.students ? `${Math.round((a / r.students) * 100)}%` : "0%");
  return [
    `place city audit (read-only) — ${at.toISOString()}`,
    `students: ${r.students}`,
    "",
    "effective city comes from",
    `  their own city:          ${r.bySource.own} (${pct(r.bySource.own)})`,
    `  their university's city: ${r.bySource.university} (${pct(r.bySource.university)})`,
    `  nowhere (gets everything): ${r.bySource.none} (${pct(r.bySource.none)})`,
    `own city differs from their university's: ${r.ownDiffersFromUniversity}`,
    `own city written as a known alias:       ${r.aliasUsed}`,
    "",
    "top cities (effective, 2+ students)",
    ...r.topCities.map((c) => `  ${String(c.count).padStart(6)}  ${c.city}`),
    "",
    `own city values that aren't a known city (2+ students): ${r.unmatched.length}`,
    ...r.unmatched.slice(0, 100).map((t) => `  ${String(t.count).padStart(6)}  ${t.value}`),
    ...(r.unmatched.length > 100 ? [`  … and ${r.unmatched.length - 100} more values`] : []),
    `  values typed by one student only (not shown): ${r.unmatchedSingletons}`,
    `  values with an @ or a digit (not shown):      ${r.unmatchedPersonalLooking}`,
  ].join("\n");
}

module.exports = { audit, format, PERSONAL };
