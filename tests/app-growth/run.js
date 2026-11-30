// App growth (feat/app-growth): the store import (Google Play CSVs, App Store analytics) on fixed sample files,
// idempotent re-runs, "not connected", the anonymous first open, app_open / ai_chat_used meta, User.verifiedAt,
// PushTokenRemoval, dated offer claims, and the admin "app growth" figures (downloads, uninstalls, funnel, accounts,
// active, retention, features, uninstall signal) with Karachi day boundaries and test accounts left out; admin only.
//   node tests/app-growth/run.js [serverDir]
const path = require("path");
const fs = require("fs");
const zlib = require("zlib");
const crypto = require("crypto");
const SERVER = path.resolve(process.argv[2] || path.join(__dirname, "..", ".."));
process.env.METRICS_TEST_EMAIL_DOMAINS = "tdc.test";
const h = require("../hiring-fixes/harness")(SERVER, {
  extraRoutes: [["/api/app", "./routes/appInstall.routes"], ["/api/analytics", "./routes/analytics.routes"], ["/api/engagement", "./routes/engagement.routes"], ["/api/auth", "./routes/auth.routes"], ["/api/offers", "./routes/offer.routes"]],
  models: ["StoreStat", "StoreImportRun", "AppInstall", "PushTokenRemoval", "EngagementEvent", "Offer", "SurplusOrder", "Confession", "Post", "LoyaltyLedger", "PromoCode", "RedemptionArchive", "JobLock"],
});
const { reqS, call, check, rows, oid, user, token, fake, coll } = h;
const jwt = reqS("jsonwebtoken");
const FIX = path.join(__dirname, "fixtures");
const fx = (f) => fs.readFileSync(path.join(FIX, f));
const play = reqS("./services/storeStats/play");
const appStore = reqS("./services/storeStats/appStore");
const importer = reqS("./services/storeStats/importer");
const growth = reqS("./services/analytics/appGrowth");
const StoreStat = reqS("./models/StoreStat");
const EngagementEvent = reqS("./models/EngagementEvent");
const DomainEvent = reqS("./models/DomainEvent");

// keys made for this run only
const google = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const apple = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const SA = { type: "service_account", client_email: "reports@tdc-test.iam.gserviceaccount.com", private_key: google.privateKey.export({ type: "pkcs8", format: "pem" }), token_uri: "https://oauth2.googleapis.com/token" };
const P8 = apple.privateKey.export({ type: "pkcs8", format: "pem" });
const PLAY_ENV = { GOOGLE_PLAY_REPORTS_BUCKET: "gs://pubsite_prod_rev_0123456789/stats/installs/", GOOGLE_PLAY_PACKAGE_NAME: "com.aqkhan110.tdc", GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: Buffer.from(JSON.stringify(SA)).toString("base64") };
const APPLE_ENV = { APPSTORE_CONNECT_ISSUER_ID: "57246542-96fe-1a63-e053-0824d011072a", APPSTORE_CONNECT_KEY_ID: "2X9R4HXF34", APPSTORE_CONNECT_PRIVATE_KEY: P8, APPSTORE_APP_ID: "6765877675" };
const NOW = new Date("2026-11-20T10:00:00+05:00");

// ---------- a fake Google + Apple over fetch ----------
let playFile = fx("installs_com.aqkhan110.tdc_202611_country.csv");
const appleState = { requests: [], createStatus: 201, seenAuth: [] };
const resp = (body, status = 200) => new Response(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body), { status, headers: { "content-type": Buffer.isBuffer(body) ? "application/octet-stream" : "application/json" } });
async function fakeFetch(url, opts = {}) {
  const u = new URL(url);
  const auth = opts.headers?.authorization || "";
  if (u.host === "oauth2.googleapis.com") {
    const assertion = new URLSearchParams(opts.body).get("assertion");
    const claims = jwt.verify(assertion, google.publicKey, { algorithms: ["RS256"], clockTimestamp: Math.floor(NOW.getTime() / 1000) });
    if (claims.iss !== SA.client_email || claims.scope !== "https://www.googleapis.com/auth/devstorage.read_only") return resp({ error: "bad" }, 400);
    return resp({ access_token: "google-test-token", expires_in: 3600 });
  }
  if (u.host === "storage.googleapis.com") {
    if (auth !== "Bearer google-test-token") return resp({}, 401);
    if (!u.pathname.startsWith("/storage/v1/b/pubsite_prod_rev_0123456789/o/")) return resp({}, 404);
    const name = decodeURIComponent(u.pathname.split("/o/")[1]);
    return name === "stats/installs/installs_com.aqkhan110.tdc_202611_country.csv" ? resp(playFile) : resp({}, 404);
  }
  if (u.host === "api.appstoreconnect.apple.com") {
    const tok = auth.replace("Bearer ", "");
    const head = JSON.parse(Buffer.from(tok.split(".")[0], "base64url").toString());
    const claims = jwt.verify(tok, apple.publicKey, { algorithms: ["ES256"], audience: "appstoreconnect-v1", clockTimestamp: Math.floor(NOW.getTime() / 1000) });
    appleState.seenAuth.push({ kid: head.kid, alg: head.alg, iss: claims.iss, life: claims.exp - claims.iat });
    const p = u.pathname;
    if (p === "/v1/apps/6765877675/analyticsReportRequests") return resp({ data: appleState.requests });
    if (p === "/v1/analyticsReportRequests" && opts.method === "POST") {
      if (appleState.createStatus !== 201) return resp({ errors: [{ status: "403" }] }, appleState.createStatus);
      const body = JSON.parse(opts.body);
      appleState.requests.push({ id: "R1", type: "analyticsReportRequests", attributes: { accessType: body.data.attributes.accessType, stoppedDueToInactivity: false } });
      return resp({ data: appleState.requests[0] }, 201);
    }
    if (p === "/v1/analyticsReportRequests/R1/reports") return resp({ data: [
      { id: "D", attributes: { name: "App Downloads Standard", category: "COMMERCE" } },
      { id: "I", attributes: { name: "App Store Installation and Deletion Standard", category: "APP_USAGE" } },
      { id: "X", attributes: { name: "App Store Discovery and Engagement Standard", category: "APP_STORE_ENGAGEMENT" } },
    ] });
    // two pages of instances for the downloads report (paging is followed)
    if (p === "/v1/analyticsReports/D/instances" && !u.searchParams.get("cursor")) return resp({ data: [{ id: "D1", attributes: { processingDate: "2026-11-12", granularity: "DAILY" } }], links: { next: "https://api.appstoreconnect.apple.com/v1/analyticsReports/D/instances?cursor=2" } });
    if (p === "/v1/analyticsReports/D/instances") return resp({ data: [], links: {} });
    if (p === "/v1/analyticsReports/I/instances") return resp({ data: [{ id: "I1", attributes: { processingDate: "2026-11-13", granularity: "DAILY" } }] });
    if (p === "/v1/analyticsReportInstances/D1/segments") return resp({ data: [{ id: "S1", attributes: { url: "https://apple-reports.example/d1.gz", checksum: "x" } }] });
    if (p === "/v1/analyticsReportInstances/I1/segments") return resp({ data: [{ id: "S2", attributes: { url: "https://apple-reports.example/i1.tsv" } }] });
    return resp({}, 404);
  }
  if (u.host === "apple-reports.example") {
    if (auth) return resp({}, 400); // a signed link: our Authorization must not be sent
    return u.pathname === "/d1.gz" ? resp(zlib.gzipSync(fx("appstore-downloads.tsv"))) : resp(fx("appstore-installs.tsv"));
  }
  return resp({}, 404);
}

const ids = { admin: oid(), brand: oid(), s1: oid(), s2: oid(), s3: oid(), s4: oid(), s5: oid(), s6: oid(), s7: oid(), s8: oid(), t1: oid(), b2: oid() };
const at = (s) => new Date(s);
fake.seed(coll("User"), [
  user(ids.admin, "admin", "Admin One"),
  user(ids.brand, "brand", "Brand One"),
  // signed up in the range (2026-11-11 .. 2026-11-17, Karachi)
  user(ids.s1, "student", "S One", { email: "s1@x.pk", createdAt: at("2026-11-11T05:00:00Z"), status: "Verified", verifiedAt: at("2026-11-11T06:00:00Z"), universityName: "Institute of Business Management", city: "Karachi" }),
  user(ids.s2, "student", "S Two", { email: "s2@x.pk", createdAt: at("2026-11-12T05:00:00Z"), status: "Not Verified" }),
  user(ids.s3, "student", "S Three", { email: "s3@x.pk", createdAt: at("2026-11-12T06:00:00Z"), status: "Verified" }),
  // 23:59:59 on the 10th in Karachi: the previous period; 00:00:00 on the 11th: this one
  user(ids.s4, "student", "S Four", { email: "s4@x.pk", status: "Not Verified", createdAt: at("2026-11-10T18:59:59Z") }),
  user(ids.s5, "student", "S Five", { email: "s5@x.pk", status: "Not Verified", createdAt: at("2026-11-10T19:00:00Z"), city: "Lahore" }),
  user(ids.s6, "student", "S Six", { email: "s6@x.pk", status: "Not Verified", createdAt: at("2026-11-13T05:00:00Z") }),
  user(ids.s7, "student", "S Seven", { email: "s7@x.pk", status: "Not Verified", createdAt: at("2026-11-13T07:00:00Z") }),
  user(ids.s8, "student", "S Eight", { email: "s8@x.pk", createdAt: at("2026-10-01T05:00:00Z"), accountStatus: "suspended" }),
  // a test account and a brand made in the range: never counted
  user(ids.t1, "student", "Test One", { email: "qa@tdc.test", createdAt: at("2026-11-12T05:00:00Z"), status: "Verified" }),
  user(ids.b2, "brand", "Brand Two", { email: "b2@x.pk", createdAt: at("2026-11-12T05:00:00Z") }),
]);
const tok = { admin: token(ids.admin, "admin"), s1: token(ids.s1, "student"), brand: token(ids.brand, "brand") };

(async () => {
  const server = h.start();
  h.app.set("trust proxy", true);

  console.log("── parsing (fixed sample files)");
  const pr = play.rowsFromCsv(fx("installs_com.aqkhan110.tdc_202611_country.csv"), "f");
  check("Google Play CSV (UTF-16 with a byte-order mark): 4 day rows, the Total line skipped", pr.length === 4 && pr.every((r) => r.platform === "android"), JSON.stringify(pr.map((r) => r.day)));
  const pk11 = pr.find((r) => r.day === "2026-11-11" && r.country === "PK");
  check("…Daily Device Installs / Uninstalls / Upgrades → downloads 10, uninstalls 2, updates 5", pk11.downloads === 10 && pk11.uninstalls === 2 && pk11.updates === 5);
  const utf8 = Buffer.from(fx("installs_com.aqkhan110.tdc_202611_country.csv").subarray(2).toString("utf16le"), "utf8");
  check("…the same file as UTF-8 gives the same rows", JSON.stringify(play.rowsFromCsv(utf8, "f")) === JSON.stringify(pr));
  const ar = appStore.rowsFromReports({ downloads: [zlib.gzipSync(fx("appstore-downloads.tsv"))], installs: [fx("appstore-installs.tsv")], appId: "6765877675" });
  const pk = ar.find((r) => r.day === "2026-11-11" && r.country === "PK");
  const ae = ar.find((r) => r.day === "2026-11-12" && r.country === "AE");
  check("App Store (gzipped, tab-separated): PK 11 Nov first-time 4 + redownload 1 = 5 downloads, 1 deletion; updates and installs ignored", pk && pk.firstTime === 4 && pk.redownloads === 1 && pk.downloads === 5 && pk.uninstalls === 1, JSON.stringify(pk));
  check("…AE 12 Nov: 2 downloads, 1 deletion; another app's rows (Apple ID 999) left out", ae && ae.downloads === 2 && ae.uninstalls === 1 && !ar.some((r) => r.downloads >= 50), JSON.stringify(ar));

  console.log("── not connected");
  const logs = [];
  let res = await importer.runImport({ env: {}, fetchImpl: fakeFetch, now: NOW, log: (l) => logs.push(l) });
  check("no variables: both stores 'not connected', one log line, nothing imported", res.every((x) => x.status === "not_connected") && logs.length === 1 && /play not connected \(3 variables missing\); appstore not connected \(4 variables missing\)/.test(logs[0]) && rows("StoreStat").length === 0, logs[0]);
  check("…the runs say which variable NAMES are missing", rows("StoreImportRun", (r) => r.store === "appstore")[0].missing.join(",") === "APPSTORE_CONNECT_ISSUER_ID,APPSTORE_CONNECT_KEY_ID,APPSTORE_CONNECT_PRIVATE_KEY,APPSTORE_APP_ID");

  console.log("── Google Play import");
  logs.length = 0;
  res = await importer.runImport({ env: PLAY_ENV, fetchImpl: fakeFetch, now: NOW, log: (l) => logs.push(l) });
  const androidRows = () => rows("StoreStat", (r) => r.platform === "android");
  check("signs in with the service account (RS256, read-only scope), reads 2026-11 (October not posted: skipped): 4 rows", res[0].status === "ok" && androidRows().length === 4 && /play ok 4 rows 2026-11-05\.\.2026-11-12/.test(logs[0]), logs[0]);
  const snap = () => JSON.stringify(androidRows().map((r) => [r.day, r.country, r.downloads, r.uninstalls, r.updates]).sort());
  const before = snap();
  await importer.runImport({ env: PLAY_ENV, fetchImpl: fakeFetch, now: NOW, log: () => {} });
  check("running it again changes nothing (idempotent: no doubled numbers)", snap() === before && androidRows().length === 4);
  // Google rewrites the month's file: 12 Nov revised, 13 Nov added
  const text = fx("installs_com.aqkhan110.tdc_202611_country.csv").subarray(2).toString("utf16le").replace("2026-11-12,com.aqkhan110.tdc,PK,517,8,1,3", "2026-11-12,com.aqkhan110.tdc,PK,518,9,1,3") + "2026-11-13,com.aqkhan110.tdc,PK,520,4,1,0,500,722,4,1\r\n";
  playFile = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
  await importer.runImport({ env: PLAY_ENV, fetchImpl: fakeFetch, now: NOW, log: () => {} });
  check("Google updates the file: 12 Nov replaced (9, not 8 + 9), 13 Nov added", rows("StoreStat", (r) => r.platform === "android" && r.day === "2026-11-12")[0].downloads === 9 && rows("StoreStat", (r) => r.day === "2026-11-13").length === 1 && androidRows().length === 5);
  // back to the original numbers for the figures below
  playFile = fx("installs_com.aqkhan110.tdc_202611_country.csv");
  await StoreStat.deleteMany({ platform: "android" });
  await importer.runImport({ env: PLAY_ENV, fetchImpl: fakeFetch, now: NOW, log: () => {} });
  const badKey = await importer.runImport({ env: { ...PLAY_ENV, GOOGLE_PLAY_REPORTS_BUCKET: "pubsite_prod_rev_other" }, fetchImpl: async (u, o) => (String(u).includes("storage.googleapis") ? resp({}, 403) : fakeFetch(u, o)), now: NOW, log: () => {} });
  check("no access to the bucket: an error that says what to do, nothing written", badKey[0].status === "error" && /invite the service account in Play Console/.test(badKey[0].message) && androidRows().length === 4);
  const rawJson = await importer.runImport({ env: { ...PLAY_ENV, GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: JSON.stringify(SA) }, fetchImpl: fakeFetch, now: NOW, log: () => {} });
  check("the key works as raw JSON too (not only base64)", rawJson[0].status === "ok");

  console.log("── App Store import");
  appleState.createStatus = 403;
  res = await importer.runImport({ env: APPLE_ENV, fetchImpl: fakeFetch, now: NOW, log: () => {} });
  check("no report request yet and the key isn't Admin: an error that says so", res[1].status === "error" && /needs the Admin role once/.test(res[1].message), res[1].message);
  appleState.createStatus = 201;
  res = await importer.runImport({ env: APPLE_ENV, fetchImpl: fakeFetch, now: NOW, log: () => {} });
  check("with an Admin key: the ONGOING request is created, 'first data in 1-2 days'", res[1].status === "ok" && appleState.requests.length === 1 && appleState.requests[0].attributes.accessType === "ONGOING" && /1-2 days/.test(res[1].message));
  logs.length = 0;
  res = await importer.runImport({ env: APPLE_ENV, fetchImpl: fakeFetch, now: NOW, log: (l) => logs.push(l) });
  const iosRows = () => rows("StoreStat", (r) => r.platform === "ios");
  check("next run: reports → instances (both pages) → segments (gzipped and plain) → 2 rows", res[1].status === "ok" && iosRows().length === 2 && /appstore ok 2 rows 2026-11-11\.\.2026-11-12/.test(logs[0]), logs[0]);
  check("every call signed ES256 with the key id, issuer and a token life of 15 minutes; no Authorization sent to the signed download links", appleState.seenAuth.every((a) => a.alg === "ES256" && a.kid === "2X9R4HXF34" && a.iss === APPLE_ENV.APPSTORE_CONNECT_ISSUER_ID && a.life === 900));
  const iosBefore = JSON.stringify(iosRows().map((r) => [r.day, r.country, r.downloads, r.uninstalls]).sort());
  await importer.runImport({ env: APPLE_ENV, fetchImpl: fakeFetch, now: NOW, log: () => {} });
  check("App Store re-run: the same rows (idempotent)", JSON.stringify(iosRows().map((r) => [r.day, r.country, r.downloads, r.uninstalls]).sort()) === iosBefore);
  const b64 = await importer.runImport({ env: { ...APPLE_ENV, APPSTORE_CONNECT_PRIVATE_KEY: Buffer.from(P8).toString("base64") }, fetchImpl: fakeFetch, now: NOW, log: (l) => logs.push(l) });
  check("the .p8 key works as base64 too", b64[1].status === "ok");
  const allLogs = logs.join("\n");
  const keyBits = [P8.split("\n")[1], SA.private_key.split("\n")[1], "google-test-token", PLAY_ENV.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON.slice(0, 20)];
  check("the log lines never contain a key or token", keyBits.every((k) => !allLogs.includes(k)) && rows("StoreImportRun").every((r) => keyBits.every((k) => !JSON.stringify(r).includes(k))));
  const st = await importer.status({ ...PLAY_ENV, ...APPLE_ENV });
  check("status: both connected, last import with its days", st.play.connected && st.appstore.connected && st.appstore.lastImported?.lastDay === "2026-11-12" && st.play.lastRun);

  console.log("── first open (anonymous, guests allowed, rate limited)");
  const ip = (n) => ({ "x-forwarded-for": `10.9.0.${n}` });
  const install = "3f1b7c2e-8d4a-4b6e-9f10-2a3b4c5d6e7f";
  let r = await call("POST", "/api/app/first-open", { body: { installId: install, platform: "android", appVersion: "1.2.1", adId: "38400000-8cf0-11bd-b23e-10b96e40000d", deviceName: "Ali's phone", email: "x@y.z" }, headers: ip(1) });
  const inst = rows("AppInstall", (x) => x.installId === install);
  check("signed out: 204, one AppInstall with the Karachi day", r.status === 204 && inst.length === 1 && inst[0].day === reqS("./utils/karachiTime").dayKey(new Date()));
  check("…only install id, platform, app version, day and time are stored (no advertising ID, device name, e-mail or address)", Object.keys(inst[0]).sort().join(",") === ["_id", "appVersion", "at", "day", "installId", "platform"].concat(Object.keys(inst[0]).includes("__v") ? ["__v"] : []).sort().join(","), Object.keys(inst[0]).join(","));
  r = await call("POST", "/api/app/first-open", { body: { installId: install, platform: "android", appVersion: "1.2.2" }, headers: ip(1) });
  check("the same install again: 204, still one row, first open kept", r.status === 204 && rows("AppInstall", (x) => x.installId === install).length === 1 && rows("AppInstall", (x) => x.installId === install)[0].appVersion === "1.2.1");
  r = await call("POST", "/api/app/first-open", { body: { installId: "short", platform: "android" }, headers: ip(1) });
  const r2 = await call("POST", "/api/app/first-open", { body: { installId: install + "x", platform: "windows" }, headers: ip(1) });
  check("a bad id or platform: 400, nothing stored", r.status === 400 && r2.status === 400 && rows("AppInstall").length === 1);
  process.env.RATE_LIMIT_FIRST_OPEN_MAX = "3";
  const codes = [];
  for (let i = 0; i < 4; i++) codes.push((await call("POST", "/api/app/first-open", { body: { installId: `rate-limit-test-install-${i}`, platform: "ios" }, headers: ip(2) })).status);
  check("rate limited per address (RATE_LIMIT_FIRST_OPEN_MAX=3: the 4th gets 429)", codes.join(",") === "204,204,204,429", codes.join(","));
  delete process.env.RATE_LIMIT_FIRST_OPEN_MAX;
  const guard = reqS("./middleware/rejectGuestWrites");
  check("the guest-write guard lets POST /app/first-open through (and nothing else new)", guard.allowed("POST", "/app/first-open") && !guard.allowed("POST", "/app/first-open/extra"));

  console.log("── app_open / ai_chat_used keep only the anonymous fields");
  r = await call("POST", "/api/engagement/events", { tok: tok.s1, body: { name: "app_open", meta: { installId: install, platform: "ios", appVersion: "1.2.1", adId: "38400000-8cf0-11bd-b23e-10b96e40000d", deviceName: "Ali's phone" } } });
  const ao = rows("EngagementEvent", (e) => e.name === "app_open" && String(e.user) === String(ids.s1));
  check("app_open: stored with install id, platform and app version only", r.status === 204 && ao.length === 1 && JSON.stringify(Object.keys(ao[0].meta).sort()) === JSON.stringify(["appVersion", "installId", "platform"]), JSON.stringify(ao[0]?.meta));
  await call("POST", "/api/engagement/events", { tok: tok.s1, body: { name: "app_open", meta: { installId: install, platform: "ios", appVersion: "1.2.1" } } });
  check("…once per Karachi day", rows("EngagementEvent", (e) => e.name === "app_open" && String(e.user) === String(ids.s1)).length === 1);
  r = await call("POST", "/api/engagement/events", { tok: tok.s1, body: { name: "ai_chat_used", meta: { installId: install, platform: "ios", appVersion: "1.2.1", text: "my question" } } });
  check("ai_chat_used is accepted, without anything but the install fields", r.status === 204 && !JSON.stringify(rows("EngagementEvent", (e) => e.name === "ai_chat_used")[0].meta).includes("question"));
  r = await call("POST", "/api/engagement/events", { body: { name: "app_open", meta: { installId: install } } });
  check("a guest's app_open: 204, nothing stored (guests are counted by first open only)", r.status === 204 && rows("EngagementEvent", (e) => e.name === "app_open").length === 1);
  const evMeta = await EngagementEvent.deleteMany({ name: { $in: ["app_open", "ai_chat_used"] } });

  console.log("── User.verifiedAt");
  const pending = oid();
  fake.seed(coll("User"), [user(pending, "student", "Pending P", { email: "p@x.pk", status: "Pending" })]);
  r = await call("POST", `/api/auth/approve-user/${pending}`, { tok: tok.admin, body: {} });
  const v1 = rows("User", (u) => String(u._id) === String(pending))[0];
  check("approve-user: Verified with verifiedAt", r.status === 200 && v1.status === "Verified" && v1.verifiedAt instanceof Date, `${r.status} ${r.text.slice(0, 120)}`);
  const firstAt = new Date(v1.verifiedAt).getTime();
  await new Promise((x) => setTimeout(x, 15));
  await call("POST", `/api/auth/approve-user/${pending}`, { tok: tok.admin, body: {} });
  check("…approving again keeps the first date", new Date(rows("User", (u) => String(u._id) === String(pending))[0].verifiedAt).getTime() === firstAt);
  const User = reqS("./models/User");
  const nu = new User({ name: "New V", email: "nv@x.pk", password: "x", role: "employee", status: "Verified" });
  await nu.save();
  check("a new account saved as Verified gets verifiedAt (save hook)", rows("User", (u) => u.email === "nv@x.pk")[0].verifiedAt instanceof Date);
  r = await call("POST", `/api/auth/approve-user/${pending}`, { tok: tok.s1, body: {} });
  check("students can't approve", r.status === 403);

  console.log("── dead push tokens are remembered (no token text)");
  const pushUser = oid();
  fake.seed(coll("User"), [user(pushUser, "student", "Push P", { email: "push@x.pk", pushTokens: [{ token: "ExponentPushToken[dead-one]", platform: "ios" }, { token: "ExponentPushToken[alive]", platform: "ios" }] })]);
  await reqS("./utils/pushNotification").removeDeadTokens(["ExponentPushToken[dead-one]"], pushUser, "[test]");
  const rem = rows("PushTokenRemoval", (x) => String(x.user) === String(pushUser));
  check("one PushTokenRemoval: the owner, platform ios, reason, source 'send'; the token itself isn't stored", rem.length === 1 && rem[0].platform === "ios" && rem[0].reason === "DeviceNotRegistered" && rem[0].source === "send" && !JSON.stringify(rem[0]).includes("ExponentPushToken"));
  check("…and the token is still removed from the user (the other kept)", JSON.stringify(rows("User", (u) => String(u._id) === String(pushUser))[0].pushTokens.map((t) => t.token)) === JSON.stringify(["ExponentPushToken[alive]"]));
  await reqS("./services/pushTokenRemovals").recordRemovals(["ExponentPushToken[nobody-has-it]"], { source: "receipts" });
  check("a token nobody has: nothing recorded", rows("PushTokenRemoval").length === 1);
  await reqS("./models/PushTokenRemoval").deleteMany({});

  console.log("── offer claims get a date");
  const offerId = oid();
  fake.seed(coll("Offer"), [{ _id: offerId, title: "10% off", category: "Restaurant", brand: ids.brand, status: "active", claimedBy: [], redemptions: [], createdAt: new Date() }]);
  r = await call("POST", `/api/offers/claim/${offerId}`, { tok: tok.s1, body: {} });
  const de = rows("DomainEvent", (e) => e.type === "offer.claimed");
  check("claiming: one offer.claimed DomainEvent (student, offer, time)", r.status === 200 && de.length === 1 && String(de[0].actor) === String(ids.s1) && String(de[0].subject.id) === String(offerId), `${r.status} ${r.text.slice(0, 150)}`);
  r = await call("POST", `/api/offers/claim/${offerId}`, { tok: tok.s1, body: {} });
  check("…claiming again (already claimed): no second event", r.status === 400 && rows("DomainEvent", (e) => e.type === "offer.claimed").length === 1);
  await DomainEvent.deleteMany({});
  await reqS("./models/Offer").deleteMany({ _id: offerId });
  // the students made for the checks above are not part of the figures below
  await User.deleteMany({ _id: { $in: [pending, pushUser] } });

  console.log("── the app growth figures (fixed data, range 11-17 Nov 2026, Karachi)");
  // first opens: 2 android + 1 ios in the range, 1 before, 1 after
  await reqS("./models/AppInstall").deleteMany({});
  fake.seed(coll("AppInstall"), [
    { _id: oid(), installId: "i-0000000000000001", platform: "android", appVersion: "1.2.1", day: "2026-11-11", at: at("2026-11-11T05:00:00Z") },
    { _id: oid(), installId: "i-0000000000000002", platform: "android", appVersion: "1.2.1", day: "2026-11-12", at: at("2026-11-12T05:00:00Z") },
    { _id: oid(), installId: "i-0000000000000003", platform: "ios", appVersion: "1.2.1", day: "2026-11-17", at: at("2026-11-17T05:00:00Z") },
    { _id: oid(), installId: "i-0000000000000004", platform: "ios", appVersion: "1.2.1", day: "2026-11-06", at: at("2026-11-06T05:00:00Z") },
    { _id: oid(), installId: "i-0000000000000005", platform: "ios", appVersion: "1.2.1", day: "2026-11-18", at: at("2026-11-18T05:00:00Z") },
  ]);
  // first actions: s1 claimed an offer, s2 applied to a job; the test account claimed too
  fake.seed(coll("Offer"), [{ _id: oid(), title: "Deal", brand: ids.brand, claimedBy: [ids.s1, ids.t1], redemptions: [], createdAt: at("2026-11-01T00:00:00Z") }]);
  fake.seed(coll("JobApplication"), [{ _id: oid(), userId: ids.s2, job: oid(), appliedAt: at("2026-11-13T05:00:00Z"), createdAt: at("2026-11-13T05:00:00Z") }]);
  // activity (EngagementEvent rows: one per student per event per Karachi day)
  const evs = [[ids.s1, "2026-11-11"], [ids.s1, "2026-11-12"], [ids.s1, "2026-11-18"], [ids.s5, "2026-11-12"], [ids.s2, "2026-11-13"], [ids.s6, "2026-11-14"], [ids.s6, "2026-11-20"], [ids.t1, "2026-11-12"], [ids.s4, "2026-11-05"], [ids.s4, "2026-11-06"]];
  fake.seed(coll("EngagementEvent"), evs.map(([u, d], i) => ({ _id: oid(), user: u, name: "deal_redeemed", dayKey: d, source: "server", dedupeKey: `x${i}`, createdAt: at(`${d}T06:00:00Z`) })));
  fake.seed(coll("EngagementEvent"), [{ _id: oid(), user: ids.s1, name: "ai_chat_used", dayKey: "2026-11-12", source: "client", dedupeKey: "ai1", createdAt: at("2026-11-12T06:00:00Z") }]);
  // dated claims, confessions and posts
  fake.seed(coll("DomainEvent"), [
    { _id: oid(), key: "offer.claimed:a", type: "offer.claimed", actor: ids.s1, at: at("2026-11-12T06:00:00Z") },
    { _id: oid(), key: "offer.claimed:b", type: "offer.claimed", actor: ids.s1, at: at("2026-11-13T06:00:00Z") },
    { _id: oid(), key: "offer.claimed:c", type: "offer.claimed", actor: ids.t1, at: at("2026-11-12T06:00:00Z") },
  ]);
  fake.seed(coll("Confession"), [{ _id: oid(), user: ids.s5, text: "hi", createdAt: at("2026-11-14T06:00:00Z") }]);
  fake.seed(coll("Post"), [{ _id: oid(), user: ids.s5, text: "post", createdAt: at("2026-11-15T06:00:00Z") }]);
  // the uninstall signal
  fake.seed(coll("PushTokenRemoval"), [
    { _id: oid(), user: ids.s1, platform: "android", reason: "DeviceNotRegistered", source: "send", at: at("2026-11-15T06:00:00Z") },
    { _id: oid(), user: ids.s2, platform: "ios", reason: "DeviceNotRegistered", source: "receipts", at: at("2026-11-16T06:00:00Z") },
    { _id: oid(), user: ids.t1, platform: "ios", reason: "DeviceNotRegistered", source: "send", at: at("2026-11-15T06:00:00Z") },
    { _id: oid(), user: ids.s3, platform: "android", reason: "DeviceNotRegistered", source: "send", at: at("2026-11-05T06:00:00Z") },
  ]);
  const g = await growth.appGrowth({ preset: "custom", from: "2026-11-11", to: "2026-11-17" }, { now: NOW, env: { ...PLAY_ENV, ...APPLE_ENV } });
  check("range: Karachi days 2026-11-11..2026-11-17, previous 2026-11-04..2026-11-10", g.range.from === "2026-11-11" && g.range.to === "2026-11-17" && g.range.previous.from === "2026-11-04" && g.range.previous.to === "2026-11-10");
  check("downloads: Android 19 (10 + 1 + 8), iPhone 7 (5 + 2), total 26; previous Android 6", g.downloads.android.value === 19 && g.downloads.ios.value === 7 && g.downloads.total.value === 26 && g.downloads.android.previous === 6 && g.downloads.ios.firstTime === 6 && g.downloads.ios.redownloads === 1, JSON.stringify([g.downloads.android, g.downloads.ios.value]));
  check("…by day (7 days, 11 Nov = 11 + 5) and by country (PK 23, AE 2, US 1)", g.downloads.byDay.length === 7 && g.downloads.byDay[0].total === 16 && g.downloads.byDay[0].android === 11 && g.downloads.byDay[0].ios === 5 && g.downloads.byCountry.map((c) => `${c.country}${c.total}`).join(",") === "PK23,AE2,US1", JSON.stringify(g.downloads.byCountry));
  check("uninstalls: Android 3, iPhone deletions 2, total 5; net 21; uninstall rate 19.2%", g.uninstalls.android.value === 3 && g.uninstalls.ios.value === 2 && g.uninstalls.total.value === 5 && g.uninstalls.net.value === 21 && g.uninstalls.rate.value === 19.2);
  const step = (k) => g.funnel.find((s) => s.key === k);
  check("funnel: downloads 26 → app opened 3 (11.5%) → accounts 6 → verified 2 (33.3%) → first action 2 (100%)", step("downloads").value === 26 && step("first_open").value === 3 && step("first_open").conversion === 11.5 && step("account").value === 6 && step("verified").value === 2 && step("verified").conversion === 33.3 && step("first_action").value === 2 && step("first_action").conversion === 100, JSON.stringify(g.funnel.map((s) => [s.key, s.value, s.conversion])));
  check("…accounts created is a ratio of totals (6 of 3 opens = 200%), labelled as such; verified / first action are the same students", step("account").conversion === 200 && step("account").conversionKind === "ratio" && step("verified").conversionKind === "people");
  check("Karachi day boundaries: 23:59:59 on the 10th is the previous period, 00:00 on the 11th is this one", step("account").previous === 1 && g.accounts.byDay[0].signups === 2);
  check("test accounts and brands never counted (sign-ups, verified, claims, activity, signal)", g.accounts.signups.value === 6 && g.features.find((f) => f.key === "offers_claimed").students === 1);
  check("accounts: 7 students now (suspended left out), by university and by city", g.accounts.totalStudents.value === 7 && g.accounts.byUniversity[0].name === "not set" && g.accounts.byUniversity.some((u) => u.name === "Institute of Business Management" && u.count === 1) && g.accounts.byCity.some((c) => c.name === "Lahore" && c.count === 1), JSON.stringify([g.accounts.totalStudents.value, g.accounts.byCity]));
  check("active: daily average 0.7 (5 student-days / 7), previous 0.3; weekly 4; monthly 5", g.active.dau.value === 0.7 && g.active.dau.previous === 0.3 && g.active.wau.value === 4 && g.active.mau.value === 5, JSON.stringify([g.active.dau.value, g.active.dau.previous, g.active.wau.value, g.active.mau.value]));
  const wk = g.active.retention[0];
  check("retention, sign-up week of Mon 9 Nov (6 students): day 1 66.7% (4 of 6), day 7 33.3% (2 of 6), day 30 not yet", g.active.retention.length === 1 && wk.week === "2026-11-09" && wk.students === 6 && wk.d1.pct === 66.7 && wk.d7.pct === 33.3 && wk.d30.pct === null && wk.d30.note === "not yet", JSON.stringify(wk));
  const small = await growth.retention([{ _id: ids.s1, createdAt: at("2026-11-11T05:00:00Z") }], { from: at("2026-11-10T19:00:00Z"), to: at("2026-11-17T18:59:59Z") }, NOW);
  check("…fewer than 5 students: no percentage, says why", small[0].d1.pct === null && /fewer than 5/.test(small[0].d1.note));
  const f = (k) => g.features.find((x) => x.key === k);
  check("features: offers claimed 1 student / 2 offers; job applications 1 / 1; confessions and posts 1 / 2; AI chat 1 / 1 day", f("offers_claimed").students === 1 && f("offers_claimed").times === 2 && f("job_applications").students === 1 && f("confessions_posts").students === 1 && f("confessions_posts").times === 2 && f("ai_chat").students === 1 && f("ai_chat").times === 1 && f("ai_chat").timesKind === "days", JSON.stringify(g.features.map((x) => [x.key, x.students, x.times])));
  check("…every feature listed (11) with a definition and source tdc", g.features.length === 11 && g.features.every((x) => x.definition && x.source === "tdc"));
  check("uninstall signal: 2 students (1 android, 1 ios), previous 1, labelled an estimate", g.uninstallSignal.students === 2 && g.uninstallSignal.android === 1 && g.uninstallSignal.ios === 1 && g.uninstallSignal.previous === 1 && g.uninstallSignal.estimate === true && /estimate/.test(g.uninstallSignal.definition));
  const all = [g.downloads.total, g.downloads.android, g.downloads.ios, g.uninstalls.total, g.uninstalls.android, g.uninstalls.ios, g.uninstalls.net, g.uninstalls.rate, g.accounts.totalStudents, g.accounts.signups, g.active.dau, g.active.wau, g.active.mau, ...g.funnel];
  check("every number has a definition and a source (Google Play / App Store / tdc)", all.every((x) => x.definition && /Google Play|App Store|tdc/.test(x.source)));
  check("store connection status included", g.stores.play.connected && g.stores.appstore.connected);
  const nc = await growth.appGrowth({ preset: "custom", from: "2026-11-11", to: "2026-11-17" }, { now: NOW, env: {} });
  check("without the variables: 'not connected' for both stores (the page says so)", !nc.stores.play.connected && !nc.stores.appstore.connected && nc.stores.play.missing.length === 3 && !nc.downloads.connected.android);

  console.log("── admin only");
  process.env.NOW_FOR_TEST = "";
  r = await call("GET", "/api/analytics/admin/app-growth?preset=7d");
  const rs = await call("GET", "/api/analytics/admin/app-growth?preset=7d", { tok: tok.s1 });
  const rb = await call("GET", "/api/analytics/admin/app-growth?preset=7d", { tok: tok.brand });
  const ra = await call("GET", "/api/analytics/admin/app-growth?preset=custom&from=2026-11-11&to=2026-11-17", { tok: tok.admin });
  check("signed out 401, student 403, brand 403, admin 200", r.status === 401 && rs.status === 403 && rb.status === 403 && ra.status === 200 && ra.json.data.funnel.length === 5, `${r.status} ${rs.status} ${rb.status} ${ra.status} ${ra.text.slice(0, 120)}`);
  const rbad = await call("GET", "/api/analytics/admin/app-growth?preset=custom&from=2026-11-20&to=2026-11-01", { tok: tok.admin });
  check("a bad range: 400", rbad.status === 400);
  const perms = reqS("./middleware/adminAccess");
  check("its admin permission is analytics.view, like the metrics page", /analytics/.test(String(perms.permissionFor?.("GET", "/api/analytics/admin/app-growth") || fs.readFileSync(path.join(SERVER, "routes", "analytics.routes.js"), "utf8").match(/"GET \/admin\/app-growth": "([a-z.]+)"/)?.[1])));
  void evMeta;

  h.finish(server);
})().catch((e) => { console.error(e); process.exit(1); });
