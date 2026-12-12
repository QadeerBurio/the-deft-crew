const CITIES = [
  "karachi", "lahore", "islamabad", "rawalpindi", "faisalabad", "multan", "peshawar", "quetta", "sialkot", "gujranwala",
  "hyderabad", "abbottabad", "sargodha", "bahawalpur", "sukkur", "larkana", "gujrat", "sheikhupura", "jhelum", "sahiwal",
];

const escapeRe = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const citySlugOf = (value) => {
  const matches = CITIES.filter((city) => new RegExp(`\\b${city}\\b`, "i").test(String(value || "")));
  return matches.length === 1 ? matches[0] : "";
};
const cityChoices = CITIES.map((value) => ({ value, label: value[0].toUpperCase() + value.slice(1) }));

function cityFilter(city) {
  const otherCities = CITIES.filter((value) => value !== city).join("|");
  return { $or: [
    { citySlug: city },
    { citySlug: { $exists: false }, location: { $regex: `\\b${city}\\b`, $options: "i", $not: new RegExp(`\\b(?:${otherCities})\\b`, "i") } },
  ] };
}

function searchFilter(search) {
  if (typeof search !== "string" || !search.trim()) return null;
  const re = { $regex: escapeRe(search.trim().slice(0, 100)), $options: "i" };
  return { $or: ["title", "department", "category", "skills", "companyName", "location", "citySlug"].map((field) => ({ [field]: re })) };
}

module.exports = { CITIES, cityChoices, citySlugOf, cityFilter, searchFilter, escapeRe };
