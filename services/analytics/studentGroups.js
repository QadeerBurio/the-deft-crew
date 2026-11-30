// services/analytics/studentGroups.js: which university and city each student counts under (feat/admin-breakdown).
// Read only. The same "who counts" as every admin figure (accountRules: test accounts never; a deleted account has no
// record, so it isn't here).
//   studentIndex(rule)   → { byId: Map(id → { university: { key, label, name }, city, campusCity, active }), universities }
//     university: the shared list's entry (short name where there is one, e.g. MUET); "unmatched" = an old typed name
//                 not matched yet (admin → universities → unmatched names); "none" = no university on the account
//     city:       the student's own city, cleaned (cityClean.studentCity: a city on the list, "not set", "other",
//                 "Karachi (old default, unconfirmed)")
//     campusCity: the city of the student's university (the shared list's), "not set" when there is none
//     active:     not suspended / banned / deactivated (the "students" count, as on the dashboard)
//   scopeOf(query, index) → null | { ids: Set, university?, city?, label }   (400 on a value that isn't one)
const mongoose = require("mongoose");
const User = require("../../models/User");
const { realUserFilter, NOT_ACTIVE } = require("./accountRules");
const { cleanCity, studentCity, BUCKETS } = require("./cityClean");

const UNI_BUCKETS = { unmatched: "unmatched names", none: "none" };

async function studentIndex(rule) {
  const University = mongoose.models.University || require("../../models/University");
  const unis = new Map((await University.find({}).select("name shortName city status mergedInto").lean()).map((u) => [String(u._id), u]));
  const resolve = (id) => {
    let u = id ? unis.get(String(id)) : null;
    for (let i = 0; u && u.mergedInto && i < 3; i++) u = unis.get(String(u.mergedInto)) || u; // a merged entry: its target
    if (!u) return { key: "none", label: UNI_BUCKETS.none, name: UNI_BUCKETS.none, uni: null };
    if (!u.status) return { key: "unmatched", label: UNI_BUCKETS.unmatched, name: UNI_BUCKETS.unmatched, uni: null };
    return { key: String(u._id), label: u.shortName || u.name, name: u.name, uni: u };
  };
  const students = await User.find({ role: "student", ...realUserFilter(rule) }).select("_id university city cityConfirmedAt createdAt accountStatus").lean();
  const byId = new Map();
  for (const s of students) {
    const university = resolve(s.university);
    const campus = university.uni ? cleanCity(university.uni.city) : { key: "not_set", label: BUCKETS.not_set };
    byId.set(String(s._id), {
      id: String(s._id),
      university: { key: university.key, label: university.label, name: university.name },
      city: studentCity(s),
      campusCity: campus.key === "other" ? { key: "other", label: BUCKETS.other } : { key: campus.key, label: campus.label },
      active: !NOT_ACTIVE.includes(s.accountStatus),
      createdAt: s.createdAt,
    });
  }
  return { byId, universities: unis };
}

const bad = (m) => Object.assign(new Error(m), { status: 400, code: "INVALID_FILTER" });
/** the students a ?university= / ?city= filter keeps (both = both); null without a filter */
function scopeOf(q = {}, index) {
  const university = q.university != null && q.university !== "" ? String(q.university) : null;
  const city = q.city != null && q.city !== "" ? String(q.city) : null;
  if (!university && !city) return null;
  if (university && !["none", "unmatched"].includes(university) && !/^[0-9a-f]{24}$/i.test(university)) throw bad("university must be a university id, none or unmatched");
  if (city && city.length > 60) throw bad("city is too long");
  const ids = new Set();
  let uniLabel = null;
  let cityLabel = null;
  for (const s of index.byId.values()) {
    if (university && s.university.key !== university) continue;
    if (city && s.city.key !== city) continue;
    ids.add(s.id);
    if (university) uniLabel = s.university.label;
    if (city) cityLabel = s.city.label;
  }
  if (university && !uniLabel) {
    const u = index.universities.get(university);
    uniLabel = UNI_BUCKETS[university] || (u ? u.shortName || u.name : null);
    if (!uniLabel) throw bad("no such university");
  }
  if (city && !cityLabel) cityLabel = BUCKETS[city] || city;
  return { ids, university, city, label: [uniLabel, cityLabel].filter(Boolean).join(" · ") };
}

module.exports = { studentIndex, scopeOf, UNI_BUCKETS };
