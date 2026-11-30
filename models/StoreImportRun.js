// models/StoreImportRun.js: one row per store per nightly import run (feat/app-growth), so the "app growth" page can say
// when each store was last imported, or that it isn't connected. No secrets, no personal data.
//   status: ok | not_connected (its Railway variables aren't set) | error (message says what failed)
const mongoose = require("mongoose");

const storeImportRunSchema = new mongoose.Schema({
  store: { type: String, enum: ["play", "appstore"], required: true },
  status: { type: String, enum: ["ok", "not_connected", "error"], required: true },
  startedAt: { type: Date, default: Date.now },
  finishedAt: { type: Date, default: null },
  rows: { type: Number, default: 0 },           // StoreStat rows written
  firstDay: { type: String, default: "" },
  lastDay: { type: String, default: "" },
  missing: { type: [String], default: [] },     // variable NAMES that aren't set (never values)
  message: { type: String, default: "" },
});
storeImportRunSchema.index({ store: 1, startedAt: -1 });
// keep a year of run history
storeImportRunSchema.index({ startedAt: 1 }, { expireAfterSeconds: 366 * 24 * 3600 });

module.exports = mongoose.models.StoreImportRun || mongoose.model("StoreImportRun", storeImportRunSchema);
