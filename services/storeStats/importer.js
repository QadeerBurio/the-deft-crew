// services/storeStats/importer.js: the nightly store import (feat/app-growth). Daily at 02:00 Karachi (JobLock: one
// server runs it), and from tests / a manual run with runImport().
//   Google Play: the current and previous month's installs CSVs (rewritten by Google as days are added)
//   App Store:   every daily analytics instance still available (35 days)
// Each day read is REPLACED (its rows deleted, then written again): running it twice gives the same StoreStat rows.
// A store whose Railway variables aren't set is "not connected" (a StoreImportRun row says so, no error).
// One log line per run, e.g. "[store-import] play ok 62 rows 2026-10-01..2026-11-27; appstore not connected (4 variables)".
// Never logs a secret: variable NAMES only, never values.
const StoreStat = require("../../models/StoreStat");
const StoreImportRun = require("../../models/StoreImportRun");
const play = require("./play");
const appStore = require("./appStore");
const { dayKey } = require("../../utils/karachiTime");

const STORES = { play, appstore: appStore };

/** "YYYYMM" for this month and the one before, in Karachi */
function recentMonths(now = new Date()) {
  const [y, m] = dayKey(now).split("-").map(Number);
  const prev = m === 1 ? [y - 1, 12] : [y, m - 1];
  return [`${prev[0]}${String(prev[1]).padStart(2, "0")}`, `${y}${String(m).padStart(2, "0")}`];
}

/** replace the given days of one platform with these rows (summed per day + country) */
async function replaceDays(platform, rows, now = new Date()) {
  const merged = new Map();
  for (const r of rows) {
    const k = `${r.day}|${r.country}`;
    const cur = merged.get(k);
    if (!cur) { merged.set(k, { ...r, platform, importedAt: now }); continue; }
    for (const f of ["downloads", "uninstalls", "firstTime", "redownloads", "updates"]) if (r[f] != null) cur[f] = (cur[f] || 0) + r[f];
  }
  const days = [...new Set([...merged.values()].map((r) => r.day))].sort();
  for (const day of days) {
    await StoreStat.deleteMany({ platform, day });
    await StoreStat.insertMany([...merged.values()].filter((r) => r.day === day));
  }
  return { rows: merged.size, firstDay: days[0] || "", lastDay: days[days.length - 1] || "" };
}

async function runStore(name, { env, fetchImpl, now }) {
  const mod = STORES[name];
  const cfg = mod.config(env);
  const startedAt = new Date();
  if (!cfg.ok) {
    await StoreImportRun.create({ store: name, status: "not_connected", startedAt, finishedAt: new Date(), missing: cfg.missing, message: "not connected" });
    return { store: name, status: "not_connected", missing: cfg.missing };
  }
  try {
    const got = name === "play"
      ? await mod.fetchRows({ cfg, months: recentMonths(now), fetchImpl, now })
      : await mod.fetchRows({ cfg, fetchImpl, now });
    const w = await replaceDays(name === "play" ? "android" : "ios", got.rows, now);
    const message = got.message || (got.files.length ? "" : "no report files yet");
    await StoreImportRun.create({ store: name, status: "ok", startedAt, finishedAt: new Date(), rows: w.rows, firstDay: w.firstDay, lastDay: w.lastDay, message });
    return { store: name, status: "ok", ...w, message };
  } catch (err) {
    const message = String(err?.message || err).slice(0, 300);
    await StoreImportRun.create({ store: name, status: "error", startedAt, finishedAt: new Date(), message });
    return { store: name, status: "error", message };
  }
}

const line = (r) => r.status === "not_connected" ? `${r.store} not connected (${r.missing.length} variable${r.missing.length === 1 ? "" : "s"} missing)`
  : r.status === "error" ? `${r.store} error: ${r.message}`
  : `${r.store} ok ${r.rows} rows${r.firstDay ? ` ${r.firstDay}..${r.lastDay}` : ""}${r.message ? ` (${r.message})` : ""}`;

/** both stores, one log line; returns the per-store results */
async function runImport({ env = process.env, fetchImpl = globalThis.fetch, now = new Date(), log = console.log } = {}) {
  const results = [];
  for (const name of Object.keys(STORES)) results.push(await runStore(name, { env, fetchImpl, now }));
  log(`[store-import] ${results.map(line).join("; ")}`);
  return results;
}

/** for the page: each store connected or not (variable names only) and its last run */
async function status(env = process.env) {
  const out = {};
  for (const [name, mod] of Object.entries(STORES)) {
    const cfg = mod.config(env);
    const last = await StoreImportRun.findOne({ store: name }).sort({ startedAt: -1 }).lean();
    const lastOk = await StoreImportRun.findOne({ store: name, status: "ok" }).sort({ startedAt: -1 }).lean();
    out[name] = {
      connected: cfg.ok,
      missing: cfg.missing,
      lastRun: last ? { at: last.finishedAt || last.startedAt, status: last.status, message: last.message, rows: last.rows } : null,
      lastImported: lastOk ? { at: lastOk.finishedAt, firstDay: lastOk.firstDay, lastDay: lastOk.lastDay } : null,
    };
  }
  return out;
}

let started = false;
function start() {
  if (started) return;
  started = true;
  const cron = require("node-cron");
  const JobLock = require("../../models/JobLock");
  cron.schedule("0 2 * * *", async () => {
    try {
      await JobLock.create({ _id: `store_import:${dayKey()}`, lockedAt: new Date(), owner: process.env.HOSTNAME || "local" });
    } catch (err) {
      if (err?.code === 11000) return; // another server ran it today
      console.error("[store-import] lock failed:", err.message);
      return;
    }
    await runImport().catch((err) => console.error("[store-import] failed:", err.message));
  }, { timezone: "Asia/Karachi" });
}

module.exports = { runImport, status, start, replaceDays, recentMonths };
