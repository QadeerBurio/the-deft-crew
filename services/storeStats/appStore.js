// services/storeStats/appStore.js: App Store Connect analytics reports (feat/app-growth).
// One ONGOING analyticsReportRequest for the app (creating it needs an Admin API key, once; reading needs Sales and
// Reports, Finance or Admin). Apple makes the first data 1-2 days after the request, then daily; each daily instance is
// kept 35 days. Reports used (standard versions):
//   "App Store Downloads": Date, Download Type (First-time Download | Redownload | updates, restores), Territory, Counts
//   "App Store Installations and Deletions": Date, Event (Install | Delete), Territory, Counts
//     (only users who share analytics with developers, and only when 5+ users: deletions are an undercount)
// Every daily instance still available is read and added up per day + territory, then those days are replaced.
//   config(env) → { ok, missing, issuer, keyId, key, appId }
//   fetchRows({ cfg, fetchImpl, now }) → { rows, files, message? }   (message: "requested, data in 1-2 days" etc.)
//   rowsFromReports({ downloads: [buffers], installs: [buffers], appId }) → rows (exported for tests)
const jwt = require("jsonwebtoken");
const { decode, parse, col, num, isoDay } = require("./table");

const VARS = ["APPSTORE_CONNECT_ISSUER_ID", "APPSTORE_CONNECT_KEY_ID", "APPSTORE_CONNECT_PRIVATE_KEY", "APPSTORE_APP_ID"];
const API = "https://api.appstoreconnect.apple.com";
const DOWNLOADS = /^app (store )?downloads standard$/i;
const INSTALLS = /^app (store )?installations? and deletions? standard$/i;

// the .p8 file's text, or base64 of it
function readKey(v) {
  const s = String(v || "").trim();
  const text = s.includes("BEGIN PRIVATE KEY") ? s : Buffer.from(s, "base64").toString("utf8");
  if (!text.includes("BEGIN PRIVATE KEY")) throw new Error("APPSTORE_CONNECT_PRIVATE_KEY isn't a .p8 key (or base64 of one)");
  return text.replace(/\\n/g, "\n");
}

function config(env = process.env) {
  const missing = VARS.filter((k) => !String(env[k] || "").trim());
  if (missing.length) return { ok: false, missing };
  return { ok: true, missing: [], issuer: String(env.APPSTORE_CONNECT_ISSUER_ID).trim(), keyId: String(env.APPSTORE_CONNECT_KEY_ID).trim(), key: () => readKey(env.APPSTORE_CONNECT_PRIVATE_KEY), appId: String(env.APPSTORE_APP_ID).trim() };
}

// ES256, 15 minutes (Apple refuses more than 20 for these endpoints)
function token(cfg, now = new Date()) {
  const iat = Math.floor(now.getTime() / 1000);
  return jwt.sign({ iss: cfg.issuer, iat, exp: iat + 15 * 60, aud: "appstoreconnect-v1" }, cfg.key(), { algorithm: "ES256", header: { alg: "ES256", kid: cfg.keyId, typ: "JWT" } });
}

function rowsFromReports({ downloads = [], installs = [], appId = "" }) {
  const by = new Map(); // day|territory → row
  const at = (day, territory) => {
    const k = `${day}|${territory}`;
    if (!by.has(k)) by.set(k, { platform: "ios", day, country: territory, downloads: 0, firstTime: 0, redownloads: 0, uninstalls: 0, updates: null, source: "App Store Connect analytics" });
    return by.get(k);
  };
  const forApp = (row) => { const id = col(row, "App Apple Identifier"); return !appId || id === undefined || String(id).trim() === "" || String(id).trim() === appId; };
  for (const buf of downloads) {
    for (const row of parse(decode(buf))) {
      const day = isoDay(col(row, "Date"));
      if (!day || !forApp(row)) continue;
      const type = String(col(row, "Download Type") || "").trim().toLowerCase();
      const n = num(col(row, "Counts"));
      const r = at(day, String(col(row, "Territory") || "ZZ").trim().toUpperCase() || "ZZ");
      if (type === "first-time download") r.firstTime += n;
      else if (type === "redownload") r.redownloads += n;
    }
  }
  for (const buf of installs) {
    for (const row of parse(decode(buf))) {
      const day = isoDay(col(row, "Date"));
      if (!day || !forApp(row)) continue;
      if (String(col(row, "Event") || "").trim().toLowerCase() !== "delete") continue;
      at(day, String(col(row, "Territory") || "ZZ").trim().toUpperCase() || "ZZ").uninstalls += num(col(row, "Counts"));
    }
  }
  return [...by.values()].map((r) => ({ ...r, downloads: r.firstTime + r.redownloads }));
}

async function fetchRows({ cfg, fetchImpl = fetch, now = new Date() }) {
  const headers = { authorization: `Bearer ${token(cfg, now)}` };
  const get = async (pathOrUrl) => {
    const r = await fetchImpl(pathOrUrl.startsWith("http") ? pathOrUrl : `${API}${pathOrUrl}`, { headers });
    if (r.status === 401) throw new Error("App Store Connect refused the key (401): check the issuer ID, key ID and .p8 key");
    if (!r.ok) throw new Error(`App Store Connect ${r.status} for ${pathOrUrl.replace(API, "").split("?")[0]}`);
    return r.json();
  };
  const all = async (path) => { const out = []; let next = path; while (next) { const j = await get(next); out.push(...(j.data || [])); next = j.links?.next || null; } return out; };

  // the ONGOING request (made once, with an Admin key)
  const requests = await all(`/v1/apps/${encodeURIComponent(cfg.appId)}/analyticsReportRequests`);
  let request = requests.find((x) => x.attributes?.accessType === "ONGOING" && !x.attributes?.stoppedDueToInactivity);
  if (!request) {
    const r = await fetchImpl(`${API}/v1/analyticsReportRequests`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ data: { type: "analyticsReportRequests", attributes: { accessType: "ONGOING" }, relationships: { app: { data: { type: "apps", id: cfg.appId } } } } }),
    });
    if (r.status === 403) throw new Error("the App Store Connect key needs the Admin role once, to create the report request (then a Sales and Reports key is enough)");
    if (!r.ok) throw new Error(`App Store Connect couldn't create the report request (${r.status})`);
    return { rows: [], files: [], message: "report request created: Apple makes the first data in 1-2 days" };
  }
  const reports = await all(`/v1/analyticsReportRequests/${request.id}/reports?limit=200`);
  const pick = (re) => reports.find((x) => re.test(String(x.attributes?.name || "")));
  const dl = pick(DOWNLOADS);
  const ins = pick(INSTALLS);
  if (!dl && !ins) return { rows: [], files: [], message: "no reports yet: Apple makes the first data 1-2 days after the request" };
  const files = [];
  const read = async (report) => {
    if (!report) return [];
    const bufs = [];
    for (const inst of await all(`/v1/analyticsReports/${report.id}/instances?filter[granularity]=DAILY&limit=200`)) {
      for (const seg of await all(`/v1/analyticsReportInstances/${inst.id}/segments`)) {
        const url = seg.attributes?.url;
        if (!url) continue;
        const r = await fetchImpl(url); // a signed download link: no Authorization header
        if (!r.ok) throw new Error(`App Store report segment download failed (${r.status})`);
        bufs.push(Buffer.from(await r.arrayBuffer()));
        files.push(`${report.attributes?.name} ${inst.attributes?.processingDate || inst.id}`);
      }
    }
    return bufs;
  };
  const rows = rowsFromReports({ downloads: await read(dl), installs: await read(ins), appId: cfg.appId });
  return { rows, files, message: !ins ? "the installations and deletions report isn't available yet" : !dl ? "the downloads report isn't available yet" : "" };
}

module.exports = { VARS, config, fetchRows, rowsFromReports, token };
