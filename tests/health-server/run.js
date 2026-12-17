// fix/health-server: the server items from the health check, on in-memory data.
//   #5  /api/resume loads and works without OPENAI_API_KEY; its AI routes answer 503 AI_UNAVAILABLE
//   #6  one DELETE /api/social/posts/comment/:postId/:commentId (the one that ran: it removes the replies too); no
//       method + path is defined twice anywhere in the API
//   #11 GET /api/jobs-web/me signed out → 200 { user: null }; signed in → the user; a suspended account → 401 (the site
//       shows why)
//   #4  every environment variable the server reads is listed in .env.example (names only, no secret values)
//   #14 no root tsconfig.json
//   node tests/health-server/run.js [serverDir]
const path = require("path");
const fs = require("fs");
delete process.env.OPENAI_API_KEY;
const SECRET = "jobs-proxy-secret-for-tests-only";
process.env.JOBS_PROXY_SECRET = SECRET;
const h = require("../hiring-fixes/harness")(process.argv[2], {
  extraRoutes: [["/api/resume", "./routes/resume.routes"], ["/api/social", "./routes/social.routes"], ["/api/jobs-web", "./routes/jobsWeb.routes"]],
  models: ["Resume", "Post", "BlockedUser", "OtpCode", "University"],
});
const { SERVER, reqS, call, check, oid, user, token, fake, coll, rows } = h;
const id = { a: oid(), b: oid(), s: oid(), post: oid(), c1: oid(), c2: oid(), reply: oid() };
fake.seed(coll("User"), [user(id.a, "student", "Author A"), user(id.b, "student", "Other B"), { ...user(id.s, "student", "Susp S"), accountStatus: "suspended" }]);
fake.seed(coll("Post"), [{ _id: id.post, author: id.a, content: "hi", likes: [], createdAt: new Date(), comments: [
  { _id: id.c1, user: id.a, text: "first", createdAt: new Date() },
  { _id: id.reply, user: id.b, text: "a reply", parentComment: id.c1, createdAt: new Date() },
  { _id: id.c2, user: id.b, text: "second", createdAt: new Date() },
] }]);
const T = { a: token(id.a, "student"), b: token(id.b, "student"), s: token(id.s, "student") };
const SITE = { origin: "https://jobs.gettdc.pk", "x-tdc-jobs": "1", "x-tdc-jobs-proxy": SECRET, "x-tdc-visitor-ip": "203.0.113.7" };

(async () => {
  const server = h.start();
  let r;

  console.log("-- #5 /api/resume without OPENAI_API_KEY");
  r = await call("GET", "/api/resume", { tok: T.a });
  check("the resume routes are mounted and answer (list) without the key", r.status === 200, `${r.status} ${r.text.slice(0, 120)}`);
  for (const [m, u] of [["POST", "/api/resume/enhance-text"], ["POST", "/api/resume/suggest-skills"], ["POST", `/api/resume/${oid()}/tailor`], ["POST", `/api/resume/${oid()}/optimize`], ["POST", `/api/resume/${oid()}/ai-optimize`], ["GET", `/api/resume/${oid()}/ai-pdf`]]) {
    r = await call(m, u, { tok: T.a, body: m === "POST" ? { text: "x" } : undefined });
    check(`${m} ${u.replace(/[0-9a-f]{24}/, ":id")} → 503 AI_UNAVAILABLE`, r.status === 503 && r.json?.code === "AI_UNAVAILABLE", `${r.status} ${r.text.slice(0, 100)}`);
  }
  check("routes/resume.routes.js builds no OpenAI client of its own", !/new OpenAI\(/.test(fs.readFileSync(path.join(SERVER, "routes/resume.routes.js"), "utf8")));

  console.log("-- #6 delete a comment (the one handler)");
  r = await call("DELETE", `/api/social/posts/comment/${id.post}/${id.c2}`, { tok: T.a });
  check("someone else's comment → 403", r.status === 403, r.text);
  r = await call("DELETE", `/api/social/posts/comment/${id.post}/${id.c1}`, { tok: T.a });
  const left = rows("Post", (p) => String(p._id) === String(id.post))[0].comments.map((c) => String(c._id));
  check("own comment → deleted with its reply (the handler that always ran)", r.status === 200 && !left.includes(String(id.c1)) && !left.includes(String(id.reply)) && left.includes(String(id.c2)), JSON.stringify({ s: r.status, left }));
  r = await call("DELETE", `/api/social/posts/comment/${id.post}/${oid()}`, { tok: T.a });
  check("an unknown comment → 404", r.status === 404, r.text);
  const social = fs.readFileSync(path.join(SERVER, "routes/social.routes.js"), "utf8");
  check("defined once", (social.match(/router\.delete\('\/posts\/comment\/:postId\/:commentId'/g) || []).length === 1);
  // no method + path twice anywhere (every route file, as server.js mounts them)
  const srv = fs.readFileSync(path.join(SERVER, "server.js"), "utf8");
  const mounts = {};
  for (const m of srv.matchAll(/app\.use\(\s*["']([^"']+)["']\s*,\s*require\(["']\.\/routes\/([^"']+?)(?:\.js)?["']\)/g)) (mounts[`${m[2]}.js`] = mounts[`${m[2]}.js`] || []).push(m[1]);
  const seen = new Map();
  for (const f of fs.readdirSync(path.join(SERVER, "routes"))) {
    const src = fs.readFileSync(path.join(SERVER, "routes", f), "utf8");
    for (const m of src.matchAll(/^router\.(get|post|put|patch|delete)\(\s*['"]([^'"]+)['"]/gm)) for (const base of mounts[f] || []) {
      const k = `${m[1].toUpperCase()} ${base}${m[2] === "/" ? "" : m[2]}`;
      seen.set(k, (seen.get(k) || 0) + 1);
    }
  }
  const dups = [...seen].filter(([, n]) => n > 1).map(([k]) => k);
  check(`no method + path defined twice (${seen.size} endpoints)`, dups.length === 0, dups.join(" | "));

  console.log("-- #11 /api/jobs-web/me signed out");
  process.env.FLAG_JOBS_SITE_V1 = "on";
  r = await call("GET", "/api/jobs-web/me", { headers: SITE });
  check("signed out → 200 { user: null } (no 401 on every page)", r.status === 200 && r.json && r.json.user === null, `${r.status} ${r.text}`);
  r = await call("GET", "/api/jobs-web/me", { headers: { ...SITE, cookie: "tdc_jobs=not-a-real-session" } });
  check("a cookie that no longer signs in → 200 { user: null }", r.status === 200 && r.json?.user === null, `${r.status} ${r.text}`);
  const session = reqS("./services/jobsWeb/session");
  const cookieFor = (uid) => { const t = session.sign ? session.sign({ id: String(uid) }) : null; return t ? `tdc_jobs=${t}` : null; };
  const ca = cookieFor(id.a);
  if (ca) {
    r = await call("GET", "/api/jobs-web/me", { headers: { ...SITE, cookie: ca } });
    check("signed in → the user", r.status === 200 && r.json?.user?.id === String(id.a), r.text.slice(0, 120));
    process.env.FLAG_ACCOUNT_STATUS_ENFORCE = "on";
    r = await call("GET", "/api/jobs-web/me", { headers: { ...SITE, cookie: cookieFor(id.s) } });
    check("a suspended account → 401 with why (the site shows the message)", r.status === 401 && /ACCOUNT_(SUSPENDED|BANNED)/.test(r.json?.code || ""), r.text.slice(0, 160));
    delete process.env.FLAG_ACCOUNT_STATUS_ENFORCE;
  } else {
    check("(session signer found)", false, Object.keys(session).join(","));
  }
  delete process.env.FLAG_JOBS_SITE_V1;

  console.log("-- #4 .env.example and #14 tsconfig");
  const example = fs.readFileSync(path.join(SERVER, ".env.example"), "utf8");
  const listed = new Set([...example.matchAll(/^([A-Z][A-Z0-9_]+)=/gm)].map((m) => m[1]));
  const used = new Set();
  const walk = (dir) => { for (const f of fs.readdirSync(dir, { withFileTypes: true })) { if (["node_modules", "tests", "dist", ".git", "uploads"].includes(f.name)) continue; const p = path.join(dir, f.name); if (f.isDirectory()) walk(p); else if (f.name.endsWith(".js")) for (const m of fs.readFileSync(p, "utf8").matchAll(/process\.env\.([A-Z][A-Z0-9_]+)/g)) used.add(m[1]); } };
  walk(SERVER);
  const docs = fs.readdirSync(path.join(SERVER, "docs")).filter((f) => f.endsWith(".md")).map((f) => fs.readFileSync(path.join(SERVER, "docs", f), "utf8")).join("\n") + (fs.existsSync(path.join(SERVER, "README.md")) ? fs.readFileSync(path.join(SERVER, "README.md"), "utf8") : "");
  const undocumented = [...used].filter((n) => !listed.has(n) && !new RegExp(`\\b${n}\\b`).test(docs) && !["NODE_ENV", "PORT", "TZ", "CI"].includes(n));
  check(`every variable the server reads is documented (${used.size} names)`, undocumented.length === 0, undocumented.join(" "));
  const withValue = [...example.matchAll(/^([A-Z][A-Z0-9_]+)=(.+)$/gm)].map((m) => m[1]);
  check(".env.example carries no values except the three plain defaults", withValue.every((n) => ["GEOCODER", "JOB_VOUCHER_AUTOMATION", "JOB_REWARD_ANNOUNCEMENTS"].includes(n)), withValue.join(","));
  check("no root tsconfig.json (chat-service keeps its own)", !fs.existsSync(path.join(SERVER, "tsconfig.json")) && fs.existsSync(path.join(SERVER, "chat-service", "tsconfig.json")));

  // the AI routes' 503 is the point here (#5): not a server error
  for (let i = h.responses.length - 1; i >= 0; i--) if (h.responses[i].status === 503 && /AI_UNAVAILABLE/.test(h.responses[i].text)) h.responses.splice(i, 1);
  h.finish(server);
})().catch((e) => { console.error(e); process.exit(1); });
