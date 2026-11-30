// models/StoreStat.js: daily store figures, one row per platform + day + country (feat/app-growth). Written only by the
// nightly import (services/storeStats/importer.js), which replaces a day's rows each time it reads them (idempotent).
//   android: Google Play installs CSVs (stats/installs/installs_<package>_<YYYYMM>_country.csv)
//            downloads = Daily Device Installs, uninstalls = Daily Device Uninstalls, updates = Daily Device Upgrades
//   ios:     App Store Connect analytics ("App Store Downloads", "App Store Installations and Deletions")
//            firstTime / redownloads from Download Type, downloads = firstTime + redownloads,
//            uninstalls = Event "Delete" (only users who share analytics with developers, 5+ users)
// day is the date as the store reports it (YYYY-MM-DD; neither store states a time zone for these files).
// No personal data: totals only.
const mongoose = require("mongoose");

const storeStatSchema = new mongoose.Schema({
  platform: { type: String, enum: ["android", "ios"], required: true },
  day: { type: String, required: true },          // YYYY-MM-DD
  country: { type: String, default: "ZZ" },       // ISO 3166 alpha-2 as the store gives it; ZZ = unknown
  downloads: { type: Number, default: 0 },
  firstTime: { type: Number, default: null },     // iOS only
  redownloads: { type: Number, default: null },   // iOS only
  uninstalls: { type: Number, default: 0 },
  updates: { type: Number, default: null },       // Android only
  source: { type: String, default: "" },          // the file / report it came from
  importedAt: { type: Date, default: Date.now },
});
storeStatSchema.index({ platform: 1, day: 1, country: 1 }, { unique: true });
storeStatSchema.index({ day: 1 });

module.exports = mongoose.models.StoreStat || mongoose.model("StoreStat", storeStatSchema);
