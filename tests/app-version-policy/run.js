// feat/app-version-policy: the lowest app version allowed and the one recommended
//   GET /api/app/version-policy               public: { minimum, recommended, message, stores }; empty = nothing shown
//   GET / PUT /api/admin/features/app-version  features.manage; x.y.z or empty; minimum ≤ recommended; logged
//   POST /api/admin/engagement/broadcast/app-update  carries the recommended version when none is given
//   node tests/app-version-policy/run.js [serverDir]
const h = require("../hiring-fixes/harness")(process.argv[2], {
  extraRoutes: [
    ["/api/app", "./routes/appFlags.routes"],
    ["/api/admin/features", "./routes/adminFeatures.routes"],
    ["/api/admin/engagement", "./routes/adminEngagement.routes"],
  ],
  models: ["AppVersionPolicy", "AdminActionLog", "EngagementProfile", "PushLog"],
});
const { call, check, oid, user, token, fake, coll, rows, reqS } = h;

const ADMIN = oid(); const STU = oid();
fake.seed(coll("User"), [user(ADMIN, "admin", "Ada Admin"), user(STU, "student", "Sam Student")]);
const T = { admin: token(ADMIN, "admin"), stu: token(STU, "student") };
const appVersion = reqS("./services/appVersion");

// the broadcast's sends are replaced: no push leaves the test, the data it would carry is kept
const gateway = reqS("./services/engagement/pushGateway");
let lastBroadcast = null;
gateway.broadcastToAll = async (msg) => { lastBroadcast = msg; return { total: 0, sent: 0, skipped: 0, failed: 0, reasons: {} }; };

(async () => {
  const server = h.start();

  console.log("-- before anything is set");
  let r = await call("GET", "/api/app/version-policy", {});
  check("public, no sign-in: empty policy (no screen, no banner) with both store links", r.status === 200 && r.json?.minimum === "" && r.json?.recommended === "" && /play\.google\.com.*com\.aqkhan110\.tdc/.test(r.json?.stores?.android) && /apps\.apple\.com\/app\/id6765877675/.test(r.json?.stores?.ios), `${r.status} ${r.text.slice(0, 160)}`);
  check("…cached briefly by phones and proxies (60 s)", /max-age=60/.test(r.headers?.["cache-control"] || r.headers?.get?.("cache-control") || ""));

  console.log("-- admin");
  r = await call("GET", "/api/admin/features/app-version", {});
  check("signed out: 401", r.status === 401);
  r = await call("GET", "/api/admin/features/app-version", { tok: T.stu });
  check("a student: 403", r.status === 403);
  for (const [what, body] of [
    ["minimum not x.y.z", { minimum: "1.3" }],
    ["recommended with letters", { recommended: "1.3.6-beta" }],
    ["minimum above recommended", { minimum: "1.4.0", recommended: "1.3.9" }],
    ["a message over 200 characters", { message: "x".repeat(201) }],
  ]) {
    r = await call("PUT", "/api/admin/features/app-version", { tok: T.admin, body });
    check(`${what}: 400, nothing saved`, r.status === 400 && rows("AppVersionPolicy").length === 0, `${r.status} ${r.text.slice(0, 120)}`);
  }
  r = await call("PUT", "/api/admin/features/app-version", { tok: T.stu, body: { minimum: "1.0.0" } });
  check("a student can't change it: 403", r.status === 403 && rows("AppVersionPolicy").length === 0);
  r = await call("PUT", "/api/admin/features/app-version", { tok: T.admin, body: { minimum: " 1.3.5 ", recommended: "1.3.10", message: "  new: push sounds  ", reason: "old builds lose pushes" } });
  check("saved (spaces trimmed)", r.status === 200 && r.json?.data?.minimum === "1.3.5" && r.json?.data?.recommended === "1.3.10" && r.json?.data?.message === "new: push sounds", `${r.status} ${r.text.slice(0, 160)}`);
  const log = rows("AdminActionLog", (l) => l.action === "app.version.update")[0];
  check("…logged with who, before, after and why", log && String(log.admin) === String(ADMIN) && log.before === null && log.after?.minimum === "1.3.5" && log.reason === "old builds lose pushes");
  r = await call("GET", "/api/app/version-policy", {});
  check("the app sees it at once (the cache is cleared on save)", r.json?.minimum === "1.3.5" && r.json?.recommended === "1.3.10" && r.json?.message === "new: push sounds");
  r = await call("PUT", "/api/admin/features/app-version", { tok: T.admin, body: { minimum: "", recommended: "1.3.10" } });
  check("minimum emptied: nobody is blocked any more", r.status === 200 && r.json?.data?.minimum === "" && rows("AppVersionPolicy").length === 1);
  check("…the second change logs its before", rows("AdminActionLog", (l) => l.action === "app.version.update").length === 2);
  r = await call("GET", "/api/admin/features/app-version", { tok: T.admin });
  check("admin read: the saved policy", r.status === 200 && r.json?.data?.recommended === "1.3.10");

  console.log("-- compare");
  check("1.3.10 is newer than 1.3.9 (numbers, not text)", appVersion.compare("1.3.10", "1.3.9") === 1);
  check("2.0.0 > 1.99.99, equal is 0", appVersion.compare("2.0.0", "1.99.99") === 1 && appVersion.compare("1.3.6", "1.3.6") === 0 && appVersion.compare("1.3.5", "1.3.6") === -1);

  console.log("-- the app-update push");
  r = await call("POST", "/api/admin/engagement/broadcast/app-update", { tok: T.admin, body: {} });
  check("no version given: the recommended one goes in the push", r.status === 200 && lastBroadcast?.data?.version === "1.3.10" && lastBroadcast?.copyKey === "app_update", `${r.status} ${JSON.stringify(lastBroadcast?.data)}`);
  r = await call("POST", "/api/admin/engagement/broadcast/app-update", { tok: T.admin, body: { version: "1.3.11" } });
  check("a version given: that one", lastBroadcast?.data?.version === "1.3.11");

  console.log("-- a database problem never blocks the app");
  const Model = reqS("./models/AppVersionPolicy");
  const orig = Model.findOne;
  Model.findOne = () => ({ lean: async () => { throw new Error("db down"); } });
  appVersion._reset();
  const quiet = console.error; console.error = () => {};
  r = await call("GET", "/api/app/version-policy", {});
  console.error = quiet;
  Model.findOne = orig;
  check("…answers an empty policy (200), not an error", r.status === 200 && r.json?.minimum === "" && r.json?.recommended === "");

  h.finish(server);
})();
