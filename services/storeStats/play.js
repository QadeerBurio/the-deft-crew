// services/storeStats/play.js: Google Play installs statistics (feat/app-growth).
// Google writes monthly CSVs to the developer's private Cloud Storage bucket, captured daily and posted within 3 to 7
// days: gs://<bucket>/stats/installs/installs_<package>_<YYYYMM>_country.csv. Read with a service account that was
// invited in Play Console (Users and permissions, "View app information" Global), OAuth scope devstorage.read_only.
// Columns used: Date, Country, Daily Device Installs, Daily Device Uninstalls, Daily Device Upgrades.
//   config(env)                         → { ok, missing: [variable names], bucket, pkg, sa }
//   fetchRows({ cfg, months, fetchImpl, now }) → { rows: [StoreStat fields], files: [names read] }
//   rowsFromCsv(buffer, source)         → the rows of one file (exported for tests)
const jwt = require("jsonwebtoken");
const { decode, parse, col, num, isoDay } = require("./table");

const VARS = ["GOOGLE_PLAY_REPORTS_BUCKET", "GOOGLE_PLAY_PACKAGE_NAME", "GOOGLE_PLAY_SERVICE_ACCOUNT_JSON"];

// the key as JSON text, or base64 of it (a Railway variable can't always hold the raw JSON's newlines)
function readKey(v) {
  const s = String(v || "").trim();
  if (!s) return null;
  const text = s.startsWith("{") ? s : Buffer.from(s, "base64").toString("utf8");
  const k = JSON.parse(text);
  if (!k.client_email || !k.private_key) throw new Error("GOOGLE_PLAY_SERVICE_ACCOUNT_JSON has no client_email / private_key");
  return k;
}

function config(env = process.env) {
  const missing = VARS.filter((k) => !String(env[k] || "").trim());
  if (missing.length) return { ok: false, missing };
  // "gs://pubsite_prod_rev_123/stats/installs/" or just the bucket name
  const bucket = String(env.GOOGLE_PLAY_REPORTS_BUCKET).trim().replace(/^gs:\/\//, "").split("/")[0];
  return { ok: true, missing: [], bucket, pkg: String(env.GOOGLE_PLAY_PACKAGE_NAME).trim(), sa: () => readKey(env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON) };
}

async function accessToken(sa, fetchImpl, now = new Date()) {
  const iat = Math.floor(now.getTime() / 1000);
  const assertion = jwt.sign(
    { iss: sa.client_email, scope: "https://www.googleapis.com/auth/devstorage.read_only", aud: sa.token_uri || "https://oauth2.googleapis.com/token", iat, exp: iat + 3600 },
    sa.private_key,
    { algorithm: "RS256" }
  );
  const r = await fetchImpl(sa.token_uri || "https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `grant_type=${encodeURIComponent("urn:ietf:params:oauth:grant-type:jwt-bearer")}&assertion=${encodeURIComponent(assertion)}`,
  });
  if (!r.ok) throw new Error(`Google sign-in failed (${r.status}): check the service account key`);
  return (await r.json()).access_token;
}

function rowsFromCsv(buf, source) {
  const out = [];
  for (const row of parse(decode(buf))) {
    const day = isoDay(col(row, "Date"));
    if (!day) continue;
    out.push({
      platform: "android",
      day,
      country: String(col(row, "Country") || "ZZ").trim().toUpperCase() || "ZZ",
      downloads: num(col(row, "Daily Device Installs")),
      uninstalls: num(col(row, "Daily Device Uninstalls")),
      updates: num(col(row, "Daily Device Upgrades")),
      firstTime: null,
      redownloads: null,
      source,
    });
  }
  return out;
}

async function fetchRows({ cfg, months, fetchImpl = fetch, now = new Date() }) {
  const token = await accessToken(cfg.sa(), fetchImpl, now);
  const auth = { authorization: `Bearer ${token}` };
  const rows = [];
  const files = [];
  for (const ym of months) {
    const name = `stats/installs/installs_${cfg.pkg}_${ym}_country.csv`;
    const r = await fetchImpl(`https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(cfg.bucket)}/o/${encodeURIComponent(name)}?alt=media`, { headers: auth });
    if (r.status === 404) continue; // not posted yet (a new month) or no data that month
    if (r.status === 401 || r.status === 403) throw new Error(`Google Play bucket refused access (${r.status}): invite the service account in Play Console (Users and permissions, View app information: Global); it can take up to a day`);
    if (!r.ok) throw new Error(`Google Play report download failed (${r.status}) for ${name}`);
    rows.push(...rowsFromCsv(Buffer.from(await r.arrayBuffer()), name));
    files.push(name);
  }
  return { rows, files };
}

module.exports = { VARS, config, fetchRows, rowsFromCsv, accessToken };
