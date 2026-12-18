// Every route meant for signed-out callers, run as a guest through the REAL server (server.js: its whole middleware
// stack, cors, body parsers, feature-access wait, the guest-writes guard, rate limits, the routers in their order),
// on in-memory data (fix/organizer-apply-guest).
//   1. the Events portal sign-up end to end, signed out: apply → the account → log in → the document for the pending
//      application → the pending status (GET /organizer/me); the invitation sign-up link
//   2. brand and employer sign-up (code by e-mail → verify) and log in, as the portal does
//   3. every public write: sign-in codes, password reset, deleting an account from the web page, admin codes and invitations, invite opens, app install and
//      build reports, guest app events, store webhooks, the Shopify app, the signed order API, the safety e-mail link
//      → never the guard's 401 SIGN_IN_REQUIRED (each route answers for itself: a bad signature, a missing field ...)
//   4. public reads answer a guest; a private write is still refused by the guard
//   5. every allowlist entry is exercised here (a new public route must be added to this test too)
//   node tests/guest-public-routes/run.js [serverDir]
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || "test-only-not-a-key";
const path = require("path");
const http = require("http");
const Module = require("module");
const h = require("../hiring-fixes/harness")(process.argv[2]);
const { check, oid, user, fake, coll, reqS, SERVER } = h;
// the chat service checks these are set (after the harness, which clears them) when it loads; nothing connects (the database modules are replaced below)
process.env.MONGO_URI = "mongodb://127.0.0.1:1/test-only-never-connected";
process.env.BACKEND_MONGO_URI = "mongodb://127.0.0.1:1/test-only-never-connected";

// boot server.js itself: no database connection (the harness's in-memory one), no background jobs, a free port
process.env.PORT = "0";
process.env.BACKGROUND_JOBS = "off";
process.env.FLAG_EVENT_CREATOR_V1 = "on";
process.env.FLAG_EVENT_TEAM_V1 = "on";
const prevLoad = Module._load;
Module._load = function (request, parent, isMain) {
  const from = parent?.filename || "";
  if (request === "./config/db" && from === path.join(SERVER, "server.js")) return async () => {};
  if (/chat-service[\\/]dist[\\/]config[\\/]db$/.test(request) || request === "./chat-service/dist/config/db") return { connectDB: async () => {} };
  return prevLoad.apply(this, arguments);
};
let server = null;
const realCreate = http.createServer;
http.createServer = function (...a) { const s = realCreate.apply(this, a); if (!server) server = s; return s; };
reqS("./server.js");
http.createServer = realCreate;
const guard = reqS("./middleware/rejectGuestWrites");

const port = () => server.address().port;
function call(method, url, { body, tok, auth, headers = {}, raw } = {}) {
  return new Promise((resolve) => {
    const data = raw != null ? raw : body != null ? JSON.stringify(body) : method === "GET" ? null : "{}";
    const hd = { ...headers };
    if (data != null) { if (raw == null && !hd["content-type"]) hd["content-type"] = "application/json"; hd["content-length"] = Buffer.byteLength(data); }
    if (tok) hd.authorization = `Bearer ${tok}`;
    if (auth !== undefined) hd.authorization = auth;
    const q = http.request({ host: "127.0.0.1", port: port(), method, path: url, headers: hd, timeout: 20000 }, (res) => {
      let t = ""; res.on("data", (c) => (t += c)); res.on("end", () => { let j = null; try { j = JSON.parse(t); } catch {} resolve({ status: res.statusCode, json: j, text: t }); });
    });
    q.on("timeout", () => { q.destroy(); resolve({ status: 0, text: "timeout" }); });
    q.on("error", (e) => resolve({ status: 0, text: String(e) }));
    if (data != null) q.write(data);
    q.end();
  });
}
const blockedByGuard = (r) => r.status === 401 && r.json?.code === "SIGN_IN_REQUIRED";
const exercised = []; // [method, path] sent as a guest, for the allowlist coverage check
const guest = async (method, url, opts = {}) => { exercised.push([method, url.replace(/^\/api/, "").split("?")[0]]); return call(method, url, opts); };
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const multipart = (fields, file) => {
  const b = "----tdcguest" + Math.random().toString(16).slice(2);
  const parts = Object.entries(fields).map(([k, v]) => Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`), file.data, Buffer.from(`\r\n--${b}--\r\n`));
  return { raw: Buffer.concat(parts), headers: { "content-type": `multipart/form-data; boundary=${b}` } };
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  for (let i = 0; i < 100 && (!server || !server.listening); i++) await wait(50);
  check("server.js booted on in-memory data (its own middleware stack)", !!server && server.listening);
  const GUESTS = [["no header", undefined], ["Bearer undefined", "Bearer undefined"], ["Bearer null", "Bearer null"], ["the app's guest token", "Bearer guest-token-2024"]];

  console.log("── 1. Events portal sign-up, signed out");
  let r = await guest("GET", "/api/organizer/meta");
  check("the sign-up page sees the Events portal open (GET /organizer/meta)", r.status === 200 && Array.isArray(r.json?.categories), `${r.status} ${r.text.slice(0, 120)}`);
  // the invitation sign-up link and the application share one limit: 5 a minute per address (applyLimit)
  r = await guest("POST", `/api/organizer/invites/${"t".repeat(43)}/signup`, { body: { name: "New Staff", password: "Secret12" } });
  check("the invitation sign-up link, signed out: the route answers (an unknown link: 404), not the guard", !blockedByGuard(r) && r.status === 404 && r.json?.code === "INVITE_NOT_FOUND", `${r.status} ${r.text.slice(0, 120)}`);
  const APPLY = { organizationName: "Karachi Code Club", type: "company", phone: "03001234567", city: "Karachi", verificationMethod: "document", email: "events.owner@example.pk", password: "Secret12" };
  r = await guest("POST", "/api/organizer/apply", { body: APPLY });
  check("POST /organizer/apply as a guest: 201, the account and a pending application (not 'Sign in to do this.')", r.status === 201 && r.json?.workspace?.status === "pending" && r.json.next === "upload_document", `${r.status} ${r.text.slice(0, 160)}`);
  const wid = r.json?.workspace?.id;
  r = await guest("POST", "/api/organizer/apply", { body: { ...APPLY, email: "x" } });
  check("…a bad application still gets the route's own 400 (field errors)", r.status === 400 && r.json?.field === "email", `${r.status} ${r.text.slice(0, 120)}`);
  for (const [label, auth] of GUESTS.slice(1, 3)) {
    r = await guest("POST", "/api/organizer/apply", { auth, body: { ...APPLY, email: "x" } });
    check(`…also with ${label}: the route answers, not the guard`, !blockedByGuard(r) && r.status === 400, `${r.status} ${r.text.slice(0, 100)}`);
  }
  r = await guest("POST", "/api/organizer/apply", { auth: GUESTS[3][1], body: { ...APPLY, email: "x" } });
  check("…the 6th try in a minute from one address (the app's guest token): the route's 429, so the 5/min limit still holds", r.status === 429 && r.json?.code === "RATE_LIMITED", `${r.status} ${r.text.slice(0, 100)}`);
  r = await guest("POST", "/api/auth/login", { body: { email: APPLY.email, password: APPLY.password } });
  const tok = r.json?.token;
  check("log in right after (as the sign-up page does): a token for the organizer", r.status === 200 && !!tok && r.json.user?.role === "organizer", `${r.status} ${r.text.slice(0, 160)}`);
  const up = multipart({ kind: "company_letter" }, { name: "certificate.png", type: "image/png", data: PNG });
  r = await call("POST", `/api/organizer/applications/${wid}/documents`, { tok, raw: up.raw, headers: up.headers });
  check("the pending applicant uploads the document with that token", r.status === 201 || r.status === 200, `${r.status} ${r.text.slice(0, 160)}`);
  r = await guest("POST", `/api/organizer/applications/${wid}/documents`, { raw: up.raw, headers: up.headers });
  check("…the same upload signed out: refused (the guard)", blockedByGuard(r), `${r.status} ${r.text.slice(0, 100)}`);
  r = await call("GET", "/api/organizer/me", { tok });
  const m = (r.json?.memberships || [])[0];
  check("the status screen: the pending application with its document", r.status === 200 && m?.workspace?.status === "pending" && m.workspace.verification?.documents === 1, `${r.status} ${r.text.slice(0, 200)}`);

  console.log("── 2. brand and employer sign-up");
  for (const [role, extra] of [["brand", { brandName: "Chai Spot", category: "Food" }], ["employee", { fullName: "Hiring Co" }]]) {
    const email = `${role}.new@example.pk`;
    r = await guest("POST", "/api/auth/signup", { body: { name: `New ${role}`, email, password: "Secret12", phone: "03007654321", role, city: "Karachi", ...extra } });
    check(`${role} sign-up as a guest: accepted by the route`, !blockedByGuard(r) && r.status >= 200 && r.status < 300, `${r.status} ${r.text.slice(0, 160)}`);
    r = await guest("POST", "/api/auth/signup/resend-otp", { body: { email } });
    check(`…resend the code: the route answers`, !blockedByGuard(r) && r.status < 500, `${r.status} ${r.text.slice(0, 120)}`);
    r = await guest("POST", "/api/auth/signup/verify-otp", { body: { email, otp: "000000" } });
    check(`…a wrong code: the route's own answer (400 / 401 from the route), not the guard`, !blockedByGuard(r) && r.status < 500, `${r.status} ${r.text.slice(0, 120)}`);
  }

  console.log("── 3. every other public write, as a guest");
  const id = String(oid());
  const PUBLIC = [
    ["POST", "/api/auth/login", { email: "nobody@example.pk", password: "Wrong123" }],
    ["POST", "/api/auth/forgot-password", { email: "nobody@example.pk" }],
    ["POST", "/api/auth/resend-otp", { email: "nobody@example.pk" }],
    ["POST", "/api/auth/verify-otp", { email: "nobody@example.pk", otp: "000000" }],
    ["POST", "/api/auth/reset-password", { email: "nobody@example.pk", otp: "000000", newPassword: "Secret12" }],
    // feat/delete-account: gettdc.pk/delete-account, signed out (the full flow: tests/web-delete-account)
    ["POST", "/api/auth/delete-account/request-code", { email: "nobody@example.pk" }],
    ["POST", "/api/auth/delete-account/confirm", { email: "nobody@example.pk", code: "000000", confirmText: "delete my account" }],
    ["POST", "/api/auth/admin/verify-code", { challenge: "x", code: "000000" }],
    ["POST", "/api/auth/admin/accept-invite", { token: "x", password: "Secret12" }],
    ["POST", "/api/invites/ABC123/open", {}],
    ["POST", "/api/app/meta-build", { build: "1.0.0" }],
    ["POST", "/api/app/first-open", { installId: "00000000-0000-4000-8000-000000000000", platform: "android", appVersion: "1.0.0" }],
    ["POST", "/api/engagement/events", { type: "app_open" }],
    // the public chatbot's usage events (allowlisted in e964ee42; an empty body: the route's own 400)
    ["POST", "/api/analytics/public-chat", {}],
    ["POST", "/api/engagement/streak/expiry-warnings/send", {}],
    ["POST", `/api/webhooks/woocommerce/${id}`, {}],
    ["POST", "/api/webhooks/confirm", {}],
    ["POST", "/api/webhooks/shopify/confirm", {}],
    ["POST", "/api/brand/store/woocommerce/callback", {}],
    ["POST", "/api/shopify-app/link-shop", {}],
    ["POST", "/api/shopify-app/link-shop/start", {}],
    ["POST", "/api/shopify-app/discount", {}],
    ["POST", "/api/shopify-app/order-webhook", {}],
    ["POST", "/api/shopify-app/uninstalled", {}],
    ["POST", "/api/shopify-app/compliance", {}],
    ["POST", "/api/v1/store/orders", {}],
    ["POST", `/api/safety/action/${"s".repeat(32)}`, {}],
    // feat/jobs-public-api: the jobs site's log in / log out and "report this job" (the full flow: tests/jobs-web)
    ["POST", "/api/jobs-web/login", { email: "nobody@example.pk", password: "Wrong123" }],
    ["POST", "/api/jobs-web/logout", {}],
    ["POST", `/api/jobs-web/jobs/${"a".repeat(24)}/report`, { reason: "scam" }],
    // fix/web-application-guest: the gettdc.pk/ambassador form, signed out (an empty form: the route's own 400; the
    // full flow: tests/crew-web-application)
    ["POST", "/api/crew/web-applications", {}],
  ];
  for (const [method, url, body] of PUBLIC) {
    r = await guest(method, url, { body });
    check(`${method} ${url.replace(id, ":id")}: past the guard (${r.status})`, !blockedByGuard(r) && r.status !== 0, `${r.status} ${r.text.slice(0, 120)}`);
  }

  console.log("── 4. public reads, and the guard still closes private writes");
  for (const url of ["/api/events/latest", "/api/events/feed", "/api/universities", "/api/app/flags", "/api/organizer/meta"]) {
    r = await guest("GET", url);
    check(`GET ${url} as a guest: answered (${r.status})`, r.status === 200, `${r.status} ${r.text.slice(0, 100)}`);
  }
  for (const [method, url] of [["POST", `/api/jobs-web/apply/${"a".repeat(24)}`], ["POST", "/api/events/register"], ["POST", "/api/organizer/request-access"], ["POST", `/api/organizer/workspaces/${id}/events`], ["POST", "/api/social/create-post"], ["POST", "/api/notification/send"]]) {
    for (const [label, auth] of GUESTS) {
      r = await call(method, url, { auth, body: {} });
      if (!blockedByGuard(r)) { check(`${method} ${url} (${label}): still refused by the guard`, false, `${r.status} ${r.text.slice(0, 100)}`); break; }
    }
    check(`${method} ${url}: refused by the guard for every kind of guest`, true);
  }

  console.log("── 5. the allowlist is all exercised here");
  const unexercised = guard.ALLOW.filter(([meth, re]) => !String(re).includes("knowledge") && !exercised.some(([em, ep]) => em === meth && re.test(ep)));
  check("every allowlisted route was called as a guest in this test (the chat knowledge search is the chat service's)", unexercised.length === 0, unexercised.map(([mm, re]) => `${mm} ${re}`).join(" | "));

  server.close();
  const failed = h.results.filter((x) => !x).length;
  console.log(`\n${h.results.length - failed}/${h.results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error("FATAL", e); process.exit(2); });
