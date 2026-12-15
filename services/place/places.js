// services/place/places.js — where a push's content is (push targeting phase 3). Cities come back as canonicalCity
// names (services/place/city.js); an empty list means "everyone" (no place, online, remote, or not known).
//   brandCities(brand)       the brand's own city and its active branches' cities; [] for an online-only brand
//   eventCities(event)       the event's city, else the city of the university it names
//   jobCities(job)           a Remote job: []; else the job's city (citySlug, else the one city its location names)
//   dropPlace(drop)          → { place, cities } for a daily drop, by its content: an offer or a brand → brandCities,
//                            an event → eventCities, a job / internship → jobCities, anything else (poll, confession,
//                            listing, scholarship, no content) → everyone
// Reads only; never throws for a missing row (a deleted offer / event / job: everyone, as before).
const mongoose = require("mongoose");
const { cityName, canonicalCity, CITY_RE } = require("./city");

const model = (name, file = name) => mongoose.models[name] || require(`../../models/${file}`);
const isId = (v) => !!v && mongoose.isObjectIdOrHexString(v);

/** canonical cities, once each (any case), only values that look like a city */
function cities(raw) {
  const seen = new Map();
  for (const v of raw) {
    const name = cityName(v);
    if (!name || !CITY_RE.test(name)) continue;
    const c = canonicalCity(name);
    if (!seen.has(c.toLowerCase())) seen.set(c.toLowerCase(), c);
  }
  return [...seen.values()];
}

async function brandCities(brand) {
  if (!brand) return [];
  if (brand.isOnline && !brand.isInStore) return [];
  const Branch = model("Branch");
  return cities([brand.city, ...(await Branch.distinct("city", { brand: brand._id, isActive: { $ne: false } }))]);
}

async function eventCities(event) {
  if (!event) return [];
  const own = cities([event.city]);
  if (own.length) return own;
  const uni = String(event.university || "").trim();
  if (!uni) return [];
  const esc = uni.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const row = await model("University").findOne({ name: new RegExp(`^\\s*${esc}\\s*$`, "i") }).select("city").lean();
  return cities([row && row.city]);
}

function jobCities(job) {
  if (!job || job.locationType === "Remote") return [];
  const { citySlugOf } = require("../jobs/jobCities");
  return cities([job.citySlug || citySlugOf(job.location)]);
}

async function dropPlace(drop) {
  const ref = (drop && drop.contentRef) || {};
  const kind = ref.kind;
  if (!isId(ref.id)) return { place: "everyone", cities: [] };
  try {
    if (kind === "offer" || kind === "brand") {
      const offer = await model("Offer").findById(ref.id).select("brand").lean();
      const brand = await model("User").findOne({ _id: offer?.brand || ref.id, role: "brand" }).select("city isOnline isInStore").lean();
      const c = await brandCities(brand);
      return { place: c.length ? "brand" : "everyone", cities: c };
    }
    if (kind === "event") {
      const { Event } = require("../../models/Event");
      const c = await eventCities(await Event.findById(ref.id).select("city university").lean());
      return { place: c.length ? "event" : "everyone", cities: c };
    }
    if (kind === "job" || kind === "internship") {
      const c = jobCities(await model("Job").findById(ref.id).select("citySlug location locationType").lean());
      return { place: c.length ? "job" : "everyone", cities: c };
    }
  } catch (e) {
    console.error(`[place] drop place failed: ${e?.name || "Error"}`);
  }
  return { place: "everyone", cities: [] };
}

/**
 * The place of a social push (posts and skillshare listings; never confessions): each item's author's effective city
 * (own → university). Listings have no city of their own (models/Listing.js), so a listing is its author's place too.
 * One item with no place (an author with no city) → everyone; a group of items → every item's city.
 */
async function socialPlace(items) {
  const ids = [...new Set((items || []).map((i) => String(i.authorId)).filter(isId))];
  if (!ids.length) return { place: "everyone", cities: [] };
  const authors = await model("User").find({ _id: { $in: ids } }).select("city university").lean();
  if (authors.length < ids.length) return { place: "everyone", cities: [] };
  const uniIds = authors.map((a) => a.university).filter(Boolean);
  const unis = uniIds.length ? await model("University").find({ _id: { $in: uniIds } }).select("city").lean() : [];
  const uniCity = new Map(unis.map((u) => [String(u._id), u.city]));
  const { effectiveCity } = require("./city");
  const found = [];
  for (const a of authors) {
    const e = effectiveCity(a, uniCity.get(String(a.university)) || "");
    if (!e.city) return { place: "everyone", cities: [] };
    found.push(e.city);
  }
  const c = cities(found);
  return { place: c.length ? "author" : "everyone", cities: c };
}

/**
 * Which of these students a place push skips (contentOf: { place, cities }, or a function giving it). Per student: the flag on for them (pilot ids, or on) and their effective
 * city (own → university → none) not one of the content's cities; a student with no effective city is never skipped,
 * nor is anyone when the content has no place. The flag configured nowhere: null, and nothing is read (today's path).
 *   → null | { skip: Set<string>, place, cities: <how many>, pilot: <students with the flag>, skipped: <how many> }
 */
async function placeSkips(flag, contentOf, userIds) {
  const flags = require("../../config/featureFlags");
  if (!flags.pilotConfigured(flag)) return null;
  const pilot = userIds.map(String).filter((id) => flags.isEnabled(flag, { id, role: "student" }));
  const content = typeof contentOf === "function" ? await contentOf() : contentOf; // read only when the flag is set
  const out = { skip: new Set(), place: content.place, cities: content.cities.length, pilot: pilot.length, skipped: 0 };
  if (!pilot.length || !content.cities.length) return out;
  const { effectiveCityFilter } = require("./city");
  const inPlace = await model("User").find({ $and: [{ _id: { $in: pilot } }, await effectiveCityFilter(content.cities)] }).select("_id").lean();
  const keep = new Set(inPlace.map((u) => String(u._id)));
  for (const id of pilot) if (!keep.has(id)) out.skip.add(id);
  out.skipped = out.skip.size;
  return out;
}
/** the log line for a place push: counts only (never a person or a city) */
const placeLog = (what, p) => `[place] ${what}: place=${p.place} cities=${p.cities} pilot=${p.pilot} skipped=${p.skipped}`;

module.exports = { brandCities, eventCities, jobCities, dropPlace, socialPlace, cities, placeSkips, placeLog };
