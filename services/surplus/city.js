// services/surplus/city.js
// A city as people type it: "Karachi", " karachi ", "Karachi, Pakistan" and "Karāchi" are the same city. Branch
// cities and profile locations are free text, so they're compared this way (the student's list, new-box pushes).
// The rule now lives in services/place/city.js (one city normalizer for every place push); unchanged here.
const { cityName, cityFilter } = require("../place/city");

module.exports = { cityName, cityFilter };
