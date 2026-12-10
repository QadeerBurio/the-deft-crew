// Deleting an account from the web page gettdc.pk/delete-account, signed out (feat/delete-account):
//   POST /api/auth/delete-account/request-code  { email }
//   POST /api/auth/delete-account/confirm       { email, code, confirmText: "delete my account" }
// Run as a guest through the REAL server (server.js: its whole middleware stack, the guest-writes guard, the routers
// in their order), on in-memory data. Checks:
//   1. request a code: the same reply whether or not the account exists (and for an admin); the e-mail is sent only to
//      a real account, critical priority, with a 6-digit code; a malformed e-mail: the route's own 400
//   2. wrong code, unknown e-mail, missing "delete my account", expired code: nothing deleted; one reply for every bad code
//   3. the right code: the account and its data are gone, audit entry (self-delete, via web), confirmation e-mail;
//      the code can't be used again
//   4. the same result as the app's DELETE /api/auth/delete-account (same counts for the same data)
//   5. employer and organizer accounts: the same flow, the same server steps as in the app
//   6. rate limits: 5 an hour per address and 5 an hour per e-mail, on both routes
//   7. the guard: both routes pass signed out (every kind of guest); the app's DELETE still needs a sign-in
//   8. suspended and banned accounts can delete (web and app); only their e-mail and phone stay, hashed, so they can't
//      sign up again (a ban: no time limit; a suspension: until it would have ended)
//   node tests/web-delete-account/run.js [serverDir]
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || "test-only-not-a-key";
const path = require("path");
const http = require("http");
const Module = require("module");
const h = require("../hiring-fixes/harness")(process.argv[2], { models: ["Post", "SavedItem", "Confession", "Chat", "Resume", "AdminAuditLog", "OtpCode"] });
const { check, oid, user, fake, coll, reqS, SERVER, same, token } = h;
process.env.MONGO_URI = "mongodb://127.0.0.1:1/test-only-never-connected";
process.env.BACKEND_MONGO_URI = "mongodb://127.0.0.1:1/test-only-never-connected";
process.env.PORT = "0";
process.env.BACKGROUND_JOBS = "off";
delete process.env.RATE_LIMIT_WEB_DELETE_MAX;
process.env.FLAG_ACCOUNT_STATUS_ENFORCE = "on"; // suspended / banned accounts are locked out (they can still delete: section 8)

// e-mails: recorded (the harness's stub sends nothing and keeps nothing)
const mails = [];
const prevLoad = Module._load;
Module._load = function (request, parent, isMain) {
  const from = parent?.filename || "";
  if (request === "./config/db" && from === path.join(SERVER, "server.js")) return async () => {};
  if (/chat-service[\\/]dist[\\/]config[\\/]db$/.test(request) || request === "./chat-service/dist/config/db") return { connectDB: async () => {} };
  const resolved = (() => { try { return Module._resolveFilename(request, parent, isMain); } catch { return ""; } })();
  if (resolved.endsWith(path.join("utils", "mailer.js"))) return { sendMail: async (m) => { mails.push(m); return { sent: true }; }, logMailerStatus: () => {}, mailProvider: "test" };
  return prevLoad.apply(this, arguments);
};
let server = null;
const realCreate = http.createServer;
http.createServer = function (...a) { const s = realCreate.apply(this, a); if (!server) server = s; return s; };
reqS("./server.js");
http.createServer = realCreate;

const port = () => server.address().port;
function call(method, url, { body, auth, ip = "203.0.113.1" } = {}) {
  return new Promise((resolve) => {
    const data = body != null ? JSON.stringify(body) : "{}";
    const hd = { "content-type": "application/json", "content-length": Buffer.byteLength(data), "x-forwarded-for": ip };
    if (auth !== undefined) hd.authorization = auth;
    const q = http.request({ host: "127.0.0.1", port: port(), method, path: url, headers: hd, timeout: 20000 }, (res) => {
      let t = ""; res.on("data", (c) => (t += c)); res.on("end", () => { let j = null; try { j = JSON.parse(t); } catch {} resolve({ status: res.statusCode, json: j, text: t }); });
    });
    q.on("timeout", () => { q.destroy(); resolve({ status: 0, text: "timeout" }); });
    q.on("error", (e) => resolve({ status: 0, text: String(e) }));
    q.write(data);
    q.end();
  });
}
const REQ = "/api/auth/delete-account/request-code";
const CONFIRM = "/api/auth/delete-account/confirm";
const PHRASE = "delete my account";
const blockedByGuard = (r) => r.status === 401 && r.json?.code === "SIGN_IN_REQUIRED";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const rows = (model, f = () => true) => (fake.STORE.get(coll(model)) || []).filter(f);
const exists = (id) => rows("User", (u) => same(u._id, id)).length === 1;
const mailsTo = (email, kind) => mails.filter((m) => m.to === email && (!kind || m.kind === kind));
async function codeFor(email, before) {
  for (let i = 0; i < 60; i++) {
    const m = mailsTo(email, "account_delete_code").slice(before);
    if (m.length) return (String(m[m.length - 1].html).match(/>(\d{6})</) || [])[1] || null;
    await wait(25);
  }
  return null;
}

// ---------- data: two students with the same kinds of data, an employer, an organizer, an admin ----------
const ids = { A: oid(), B: oid(), C: oid(), D: oid(), E: oid(), O: oid(), ADM: oid(), BAN: oid(), SUS: oid(), SUSAPP: oid() };
const SUS_END = new Date(Date.now() + 30 * 864e5);
const now = new Date();
fake.seed(coll("User"), [
  user(ids.A, "student", "Amna Web"), user(ids.B, "student", "Bilal App"), user(ids.C, "student", "Chat Friend"), user(ids.D, "student", "Other Friend"),
  user(ids.E, "employee", "Hiring Co"), user(ids.O, "organizer", "Code Club"), user(ids.ADM, "admin", "Site Admin"),
  user(ids.BAN, "student", "Banned Bob", { accountStatus: "banned", phone: "0300 111 2223" }),
  user(ids.SUS, "student", "Paused Pia", { accountStatus: "suspended", suspensionExpiry: SUS_END, phone: "03004445556" }),
  user(ids.SUSAPP, "student", "Paused Pat", { accountStatus: "suspended", suspensionExpiry: null, phone: "03007778889" }),
]);
const Chat = reqS("./models/Chat");
for (const [me, friend] of [[ids.A, ids.C], [ids.B, ids.D]]) {
  const conv = oid();
  fake.seed(coll("Post"), [{ _id: oid(), author: me, content: "my post", likes: [], comments: [], createdAt: now }]);
  fake.seed(coll("Confession"), [{ _id: oid(), authorId: me, text: "my confession", likedBy: [], comments: [], createdAt: now }]);
  fake.seed(coll("SavedItem"), [{ _id: oid(), user: me, kind: "offer", itemId: "x1", createdAt: now }]);
  fake.seed(coll("Resume"), [{ _id: oid(), user: me, title: "cv", createdAt: now }]);
  fake.seed(coll("Notification"), [{ _id: oid(), recipient: me, title: "hi", description: "x", type: "System", createdAt: now }]);
  fake.seed(Chat.Conversation.collection.collectionName, [{ _id: conv, participants: [me, friend], createdAt: now }]);
  fake.seed(Chat.Message.collection.collectionName, [{ _id: oid(), conversationId: conv, sender: me, text: "hello", createdAt: now }, { _id: oid(), conversationId: conv, sender: friend, text: "hi back", createdAt: now }]);
}
fake.seed(coll("Notification"), [{ _id: oid(), recipient: ids.E, title: "e", description: "x", type: "System", createdAt: now }]);
const email = (id) => rows("User", (u) => same(u._id, id))[0]?.email;
const EMAIL = { A: email(ids.A), B: email(ids.B), E: email(ids.E), O: email(ids.O), ADM: email(ids.ADM) };
const leaksPerson = (r) => /@test\.local|Amna|Bilal|Hiring|Code Club|Site Admin/.test(r.text) || Object.values(ids).some((x) => r.text.includes(String(x)));

(async () => {
  for (let i = 0; i < 100 && (!server || !server.listening); i++) await wait(50);
  check("server.js booted on in-memory data (its own middleware stack)", !!server && server.listening);

  console.log("── 1. request a code, signed out");
  let before = mailsTo(EMAIL.A).length;
  const real = await call("POST", REQ, { body: { email: "  AmnaWeb@TEST.local " }, ip: "198.51.100.1" });
  const unknown = await call("POST", REQ, { body: { email: "nobody.here@example.pk" }, ip: "198.51.100.1" });
  const admin = await call("POST", REQ, { body: { email: EMAIL.ADM }, ip: "198.51.100.1" });
  check("a real account (e-mail in any case, with spaces): 200 and the general reply", real.status === 200 && real.json?.success === true && /If a tdc account uses this email/.test(real.json.message), `${real.status} ${real.text}`);
  check("an e-mail no account uses: exactly the same status and body (no way to tell)", unknown.status === real.status && unknown.text === real.text, unknown.text);
  check("an admin account: the same reply too", admin.status === real.status && admin.text === real.text, admin.text);
  check("the replies name nobody (no id, name or e-mail)", ![real, unknown, admin].some(leaksPerson));
  let code = await codeFor(EMAIL.A, before);
  const sent = mailsTo(EMAIL.A, "account_delete_code").slice(-1)[0];
  check("the code e-mail went to the account's address, critical priority (like sign-up codes), 6 digits", !!code && sent?.priority === "critical" && /delete your tdc account/i.test(sent.html) && /^Your tdc account deletion code$/.test(sent.subject), JSON.stringify(sent || {}).slice(0, 200));
  await wait(100);
  check("no e-mail for the unknown address or the admin", mailsTo("nobody.here@example.pk").length === 0 && mailsTo(EMAIL.ADM).length === 0);
  check("the code is stored hashed (never the code itself), for 10 minutes", rows("OtpCode", (o) => same(o.user, ids.A) && o.purpose === "web-delete").every((o) => o.codeHash !== code && o.codeHash.length === 64 && new Date(o.expiresAt) - Date.now() > 9 * 60e3));
  let r = await call("POST", REQ, { body: { email: "not-an-email" }, ip: "198.51.100.2" });
  check("a malformed e-mail: the route's own 400, not the guard", r.status === 400 && r.json?.code === "INVALID_EMAIL", `${r.status} ${r.text}`);

  console.log("── 2. bad tries delete nothing");
  const wrong = code === "000000" ? "111111" : "000000";
  r = await call("POST", CONFIRM, { body: { email: EMAIL.A, code: wrong, confirmText: PHRASE }, ip: "198.51.100.3" });
  check("wrong code → 400 BAD_CODE, the account is still there", r.status === 400 && r.json?.code === "BAD_CODE" && exists(ids.A), `${r.status} ${r.text}`);
  const badText = r.text;
  check("…the wrong try is counted on the code (5 wrong tries burn it)", rows("OtpCode", (o) => same(o.user, ids.A) && o.purpose === "web-delete")[0]?.attempts === 1);
  r = await call("POST", CONFIRM, { body: { email: "nobody.here@example.pk", code, confirmText: PHRASE }, ip: "198.51.100.3" });
  check("an e-mail no account uses → exactly the same reply as a wrong code", r.status === 400 && r.text === badText, r.text);
  r = await call("POST", CONFIRM, { body: { email: EMAIL.A, code, confirmText: "delete" }, ip: "198.51.100.3" });
  check('without "delete my account" → 400 CONFIRM_TEXT, nothing deleted, the code still unused', r.status === 400 && r.json?.code === "CONFIRM_TEXT" && exists(ids.A) && rows("OtpCode", (o) => same(o.user, ids.A) && o.purpose === "web-delete").length === 1, `${r.status} ${r.text}`);
  r = await call("POST", CONFIRM, { body: { email: "short.code@example.pk", code: "12", confirmText: PHRASE }, ip: "198.51.100.3" });
  check("a code that isn't 6 digits → 400", r.status === 400 && exists(ids.A), r.text);
  // expired: the code from 1 has its time moved 11 minutes back
  for (const o of fake.STORE.get(coll("OtpCode"))) if (same(o.user, ids.A) && o.purpose === "web-delete") o.expiresAt = new Date(Date.now() - 60e3);
  r = await call("POST", CONFIRM, { body: { email: EMAIL.A, code, confirmText: PHRASE }, ip: "198.51.100.4" });
  check("the right code after it expired → the same BAD_CODE reply, the account is still there, the code is gone", r.status === 400 && r.text === badText && exists(ids.A) && rows("OtpCode", (o) => same(o.user, ids.A) && o.purpose === "web-delete").length === 0, `${r.status} ${r.text}`);

  console.log("── 3. the right code deletes the account");
  before = mailsTo(EMAIL.A, "account_delete_code").length;
  r = await call("POST", REQ, { body: { email: EMAIL.A }, auth: "Bearer guest-token-2024", ip: "198.51.100.5" });
  code = await codeFor(EMAIL.A, before);
  check("a new code (asked with the app's guest token: past the guard)", r.status === 200 && !!code, `${r.status} ${r.text}`);
  r = await call("POST", CONFIRM, { body: { email: EMAIL.A.toUpperCase(), code: ` ${code.slice(0, 3)} ${code.slice(3)} `, confirmText: "  Delete My Account " }, ip: "198.51.100.5" });
  check("the right code + \"delete my account\" (any case) → 200, deleted", r.status === 200 && r.json?.success === true && /has been deleted/.test(r.json.message), `${r.status} ${r.text}`);
  check("the account is gone", !exists(ids.A));
  const left = ["Post", "Confession", "SavedItem", "Resume", "Notification"].map((m) => [m, rows(m, (d) => [d.author, d.authorId, d.user, d.recipient].some((v) => same(v, ids.A))).length]).filter(([, n]) => n);
  check("their posts, confessions, saved items, resume and notifications are gone", left.length === 0, JSON.stringify(left));
  const convs = (fake.STORE.get(Chat.Conversation.collection.collectionName) || []).filter((c) => (c.participants || []).some((p) => same(p, ids.A)));
  const msgs = (fake.STORE.get(Chat.Message.collection.collectionName) || []).filter((m) => same(m.sender, ids.A));
  check("their chats are gone (for both people) and their messages", convs.length === 0 && msgs.length === 0, `${convs.length} ${msgs.length}`);
  const auditA = rows("AdminAuditLog", (a) => same(a.targetId, ids.A))[0];
  check("audit entry: self-delete, via web, no admin, done, with counts", auditA?.action === "self-delete" && auditA.via === "web" && auditA.adminId == null && auditA.status === "done" && auditA.counts?.posts?.deleted === 1, JSON.stringify(auditA || {}).slice(0, 300));
  check("the audit entry holds no name or e-mail", !/Amna|@test\.local/.test(JSON.stringify(auditA || {})));
  await wait(50);
  const bye = mailsTo(EMAIL.A, "account_deleted")[0];
  check("a confirmation e-mail to the old address, critical priority", bye?.priority === "critical" && /was deleted/.test(bye.html), JSON.stringify(bye || {}).slice(0, 160));
  r = await call("POST", CONFIRM, { body: { email: EMAIL.A, code, confirmText: PHRASE }, ip: "198.51.100.6" });
  check("the same code again → the same BAD_CODE reply (nothing left to delete)", r.status === 400 && r.text === badText, r.text);

  console.log("── 4. the same result as the app's delete");
  r = await call("DELETE", "/api/auth/delete-account", { auth: `Bearer ${token(ids.B, "student")}`, ip: "198.51.100.7" });
  const auditB = rows("AdminAuditLog", (a) => same(a.targetId, ids.B))[0];
  check("the app's DELETE /api/auth/delete-account → 200, same reply as before", r.status === 200 && r.json?.success === true && r.json?.message === "Account deleted successfully" && !exists(ids.B), `${r.status} ${r.text}`);
  check("…audit via app", auditB?.action === "self-delete" && auditB.via === "app" && auditB.status === "done");
  check("web and app deletions of the same data: the same counts, collection by collection", JSON.stringify(auditA?.counts) === JSON.stringify(auditB?.counts), `${JSON.stringify(auditA?.counts)} vs ${JSON.stringify(auditB?.counts)}`);

  console.log("── 5. employer and organizer accounts");
  for (const [label, key, role] of [["employer", "E", "employee"], ["organizer", "O", "organizer"]]) {
    before = mailsTo(EMAIL[key], "account_delete_code").length;
    r = await call("POST", REQ, { body: { email: EMAIL[key] }, ip: `198.51.100.${key === "E" ? 8 : 9}` });
    const c = await codeFor(EMAIL[key], before);
    r = await call("POST", CONFIRM, { body: { email: EMAIL[key], code: c, confirmText: PHRASE }, ip: `198.51.100.${key === "E" ? 8 : 9}` });
    const a = rows("AdminAuditLog", (x) => same(x.targetId, ids[key]))[0];
    check(`${label}: code, then deleted (200), the full steps (feat/partner-delete), audit via web`, r.status === 200 && !exists(ids[key]) && a?.role === role && a.via === "web" && a.status === "done" && a.counts?.users?.deleted === 1, `${r.status} ${r.text} ${JSON.stringify(a || {}).slice(0, 200)}`);
  }
  check("the employer's notifications went too (same as the app's steps)", rows("Notification", (n) => same(n.recipient, ids.E)).length === 0);

  console.log("── 8. suspended and banned accounts can delete (owner, 10 Dec 2026)");
  const Blocklist = reqS("./models/Blocklist");
  const blocked = () => fake.STORE.get(Blocklist.collection.collectionName) || [];
  check("no ban record for the active accounts deleted above", blocked().length === 0, JSON.stringify(blocked()));
  const banEmail = email(ids.BAN), susEmail = email(ids.SUS);
  for (const [key, mail, ip] of [["BAN", banEmail, "198.51.100.20"], ["SUS", susEmail, "198.51.100.21"]]) {
    before = mailsTo(mail, "account_delete_code").length;
    await call("POST", REQ, { body: { email: mail }, ip });
    const c = await codeFor(mail, before);
    r = await call("POST", CONFIRM, { body: { email: mail, code: c, confirmText: PHRASE }, ip });
    check(`${key === "BAN" ? "a banned" : "a suspended"} account deletes itself on the web → 200, gone`, r.status === 200 && !exists(ids[key]), `${r.status} ${r.text}`);
  }
  const sha = (v) => require("crypto").createHash("sha256").update(v).digest("hex");
  const rec = (kind, v) => blocked().find((b) => b.kind === kind && b.hash === sha(v));
  check("banned: its e-mail and phone kept as hashes only (no account id, no e-mail or number), with no time limit", !!rec("email", banEmail) && !!rec("phone", "03001112223") && rec("email", banEmail).expiresAt == null && rec("phone", "03001112223").expiresAt == null && blocked().every((b) => !b.user && !/@|0300/.test(JSON.stringify(b))), JSON.stringify(blocked()));
  check("suspended: kept until the suspension would have ended (then the TTL index removes it)", same(new Date(rec("email", susEmail)?.expiresAt).getTime(), SUS_END.getTime()) && same(new Date(rec("phone", "03004445556")?.expiresAt).getTime(), SUS_END.getTime()));
  check("the records are marked as from a deleted account", blocked().every((b) => b.source === "deleted-account"));
  r = await call("POST", "/api/auth/signup", { body: { email: banEmail, password: "Secret12", role: "student", phone: "03009990000", fullName: "Bob Again" }, ip: "198.51.100.22" });
  check("signing up again with the banned e-mail → 403 SIGNUP_BLOCKED", r.status === 403 && r.json?.code === "SIGNUP_BLOCKED", `${r.status} ${r.text}`);
  r = await call("POST", "/api/auth/signup", { body: { email: "new.bob@example.pk", password: "Secret12", role: "student", phone: "+92 300 1112223", fullName: "Bob Again" }, ip: "198.51.100.22" });
  check("…or with its phone number written another way → 403", r.status === 403 && r.json?.code === "SIGNUP_BLOCKED", `${r.status} ${r.text}`);
  r = await call("DELETE", "/api/auth/delete-account", { auth: `Bearer ${token(ids.SUSAPP, "student")}`, ip: "198.51.100.23" });
  check("the app: a suspended account (signed in) deletes itself → 200 (was 401 locked)", r.status === 200 && !exists(ids.SUSAPP), `${r.status} ${r.text}`);
  check("…a suspension with no end date: kept with no time limit", rec("phone", "03007778889")?.expiresAt == null && !!rec("phone", "03007778889"));
  const susAudit = rows("AdminAuditLog", (a) => same(a.targetId, ids.SUSAPP))[0];
  check("…audit via app, done", susAudit?.via === "app" && susAudit.status === "done");

  console.log("── 6. rate limits");
  // per e-mail: 5 code requests an hour from five different addresses; the 6th is refused
  const target = "limit.target@example.pk";
  const perEmail = [];
  for (let i = 0; i < 6; i++) perEmail.push(await call("POST", REQ, { body: { email: target }, ip: `192.0.2.${10 + i}` }));
  check("request-code: 5 an hour per e-mail (6th from a new address → 429)", perEmail.slice(0, 5).every((x) => x.status === 200) && perEmail[5].status === 429 && perEmail[5].json?.code === "RATE_LIMITED", perEmail.map((x) => x.status).join(","));
  const perIp = [];
  for (let i = 0; i < 6; i++) perIp.push(await call("POST", REQ, { body: { email: `ip.limit.${i}@example.pk` }, ip: "192.0.2.99" }));
  check("request-code: 5 an hour per address (6th with a new e-mail → 429)", perIp.slice(0, 5).every((x) => x.status === 200) && perIp[5].status === 429, perIp.map((x) => x.status).join(","));
  const cEmail = [];
  for (let i = 0; i < 6; i++) cEmail.push(await call("POST", CONFIRM, { body: { email: "guess.target@example.pk", code: String(100000 + i), confirmText: PHRASE }, ip: `192.0.2.${40 + i}` }));
  check("confirm: 5 an hour per e-mail (code guessing from many addresses → 429)", cEmail.slice(0, 5).every((x) => x.status === 400) && cEmail[5].status === 429, cEmail.map((x) => x.status).join(","));
  const cIp = [];
  for (let i = 0; i < 6; i++) cIp.push(await call("POST", CONFIRM, { body: { email: `guess.${i}@example.pk`, code: "123456", confirmText: PHRASE }, ip: "192.0.2.98" }));
  check("confirm: 5 an hour per address → 429", cIp.slice(0, 5).every((x) => x.status === 400) && cIp[5].status === 429, cIp.map((x) => x.status).join(","));

  console.log("── 7. the guest-writes guard");
  const GUESTS = [["no header", undefined], ["Bearer undefined", "Bearer undefined"], ["Bearer null", "Bearer null"], ["the app's guest token", "Bearer guest-token-2024"]];
  let i = 0;
  for (const [label, auth] of GUESTS) {
    const a = await call("POST", REQ, { auth, body: { email: "bad" }, ip: `192.0.2.${150 + i}` });
    const b = await call("POST", CONFIRM, { auth, body: { email: "bad" }, ip: `192.0.2.${150 + i++}` });
    check(`${label}: both routes answer for themselves (400), not the guard's 401`, !blockedByGuard(a) && !blockedByGuard(b) && a.status === 400 && b.status === 400, `${a.status} ${b.status}`);
  }
  r = await call("DELETE", "/api/auth/delete-account", { ip: "192.0.2.160" });
  check("the app's DELETE /api/auth/delete-account signed out: still refused by the guard", blockedByGuard(r), `${r.status} ${r.text}`);
  r = await call("POST", "/api/auth/delete-account", { ip: "192.0.2.160" });
  check("POST /api/auth/delete-account (not on the allowlist): refused by the guard", blockedByGuard(r), `${r.status} ${r.text}`);
  check("still here: the other students and the admin", exists(ids.C) && exists(ids.D) && exists(ids.ADM));

  server.close();
  const failed = h.results.filter((x) => !x).length;
  console.log(`\n${h.results.length - failed}/${h.results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error("FATAL", e); process.exit(2); });
