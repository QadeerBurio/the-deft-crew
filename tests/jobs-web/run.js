// The jobs site's server side (feat/jobs-public-api, routes/jobsWeb.routes.js), through the REAL server.js (its whole
// middleware stack: cors, the guest-writes guard, the routers in order) on in-memory data.
//   1. jobsSiteV1 off: every /api/jobs-web route 404
//   2. public lists: the app's jobs (live, Pakistan, not held), listed fields only, filters, nothing counted; one job
//      (open / closed / gone), a company page, the filter counts
//   3. log in: only through the jobs site (secret, Origin, x-tdc-jobs); students only (others: "Please use the
//      partner portal"); the cookie (httpOnly, Secure, SameSite=Lax, path, 30 days); the web token is never an app
//      token and an app token is never a web cookie
//   4. apply: with the tdc resume (a copy the employer opens), with a PDF (checked, size limit), not twice, not an
//      imported job, not a closed one; the employer's notice without the applicant's e-mail; my applications
//   5. report this job: one per person, 3 people hide it (app and site), an admin restores it with a reason (logged)
//   6. log out; the student deletes their account: the resume copy goes, their report stays without them
//   node tests/jobs-web/run.js [serverDir]
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || "test-only-not-a-key";
const path = require("path");
const http = require("http");
const Module = require("module");
const h = require("../hiring-fixes/harness")(process.argv[2], { models: ["AdminAuditLog", "AdminActionLog", "OtpCode", "Post", "Chat"] });
const { check, oid, user, fake, coll, reqS, SERVER, same, token } = h;
process.env.MONGO_URI = "mongodb://127.0.0.1:1/test-only-never-connected";
process.env.BACKEND_MONGO_URI = "mongodb://127.0.0.1:1/test-only-never-connected";
process.env.PORT = "0";
process.env.BACKGROUND_JOBS = "off";
const SECRET = "jobs-proxy-secret-for-tests-only";
process.env.JOBS_PROXY_SECRET = SECRET;
process.env.PUBLIC_BASE_URL = "https://api.test.local";
process.env.JOBS_WEB_APPLY_PER_MINUTE = "50"; // the 5-a-minute limit is checked at the end of section 4

const prevLoad = Module._load;
Module._load = function (request, parent, isMain) {
  const from = parent?.filename || "";
  if (request === "./config/db" && from === path.join(SERVER, "server.js")) return async () => {};
  if (/chat-service[\\/]dist[\\/]config[\\/]db$/.test(request) || request === "./chat-service/dist/config/db") return { connectDB: async () => {} };
  return prevLoad.apply(this, arguments);
};
// the resume store (Cloudinary in production): keeps the bytes it was given
const stored = [];
const cloud = reqS("./config/cloudinary");
cloud.resumeStorage = {
  _handleFile(req, file, cb) {
    const chunks = [];
    file.stream.on("data", (c) => chunks.push(c));
    file.stream.on("end", () => { const buf = Buffer.concat(chunks); stored.push(buf); cb(null, { path: `https://res.cloudinary.com/testcloud/raw/upload/r${stored.length}.pdf`, filename: `TDC_Resumes/r${stored.length}`, size: buf.length }); });
  },
  _removeFile(req, file, cb) { cb(null); },
};
let server = null;
const realCreate = http.createServer;
http.createServer = function (...a) { const s = realCreate.apply(this, a); if (!server) server = s; return s; };
reqS("./server.js");
http.createServer = realCreate;
const bcrypt = reqS("bcryptjs");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const C = (name) => coll(name);
const rows = (name, f = () => true) => (fake.STORE.get(name) || []).filter(f);
const R = (model, f) => rows(C(model), f);
const DAY = 864e5;
const now = Date.now();
const ago = (d) => new Date(now - d * DAY), ahead = (d) => new Date(now + d * DAY);

const SITE = "https://jobs.gettdc.pk";
const ip = (n) => `203.0.113.${n}`;
// a request as the jobs site's forwarder sends it
function call(method, url, { body, raw, contentType, cookie, auth, site = true, origin = SITE, jobsHeader = true, visitor = ip(10) } = {}) {
  return new Promise((resolve) => {
    const data = raw != null ? raw : body != null ? Buffer.from(JSON.stringify(body)) : method === "GET" ? null : Buffer.from("{}");
    const hd = {};
    if (data != null) { hd["content-type"] = contentType || "application/json"; hd["content-length"] = data.length; }
    if (site) { hd["x-tdc-jobs-proxy"] = SECRET; hd["x-tdc-visitor-ip"] = visitor; }
    if (origin) hd.origin = origin;
    if (jobsHeader) hd["x-tdc-jobs"] = "1";
    if (cookie) hd.cookie = cookie;
    if (auth) hd.authorization = auth;
    const q = http.request({ host: "127.0.0.1", port: server.address().port, method, path: url, headers: hd, timeout: 20000 }, (res) => {
      let t = ""; res.on("data", (c) => (t += c)); res.on("end", () => { let j = null; try { j = JSON.parse(t); } catch {} resolve({ status: res.statusCode, json: j, text: t, headers: res.headers }); });
    });
    q.on("timeout", () => { q.destroy(); resolve({ status: 0, text: "timeout" }); });
    q.on("error", (e) => resolve({ status: 0, text: String(e) }));
    if (data != null) q.write(data);
    q.end();
  });
}
function multipart(fields, file) {
  const b = "----tdcjobs" + Math.random().toString(16).slice(2);
  const parts = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  if (file) parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="resume"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`), file.data, Buffer.from("\r\n"));
  parts.push(Buffer.from(`--${b}--\r\n`));
  return { raw: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${b}` };
}

// ---------- data ----------
const ids = { S: oid(), S2: oid(), EMP: oid(), ADM: oid() };
const PASSWORD = "Secret123";
const hash = bcrypt.hashSync(PASSWORD, 4);
fake.seed(C("User"), [
  user(ids.S, "student", "Sana Student", { password: hash, emailVerified: true }),
  user(ids.S2, "student", "Saad Student", { password: hash, emailVerified: false }),
  user(ids.EMP, "employee", "Hire Co", { password: hash }),
  user(ids.ADM, "admin", "Site Admin", { password: hash }),
]);
const J = { open: oid(), intern: oid(), unpaid: oid(), ext: oid(), closed: oid(), gone: oid(), pending: oid(), held: oid(), abroad: oid(), lahore: oid() };
const job = (id, extra) => ({ _id: id, title: "Analyst", department: "Ops", category: "Technology", location: "Karachi, Pakistan", locationType: "On-site", type: "Full-time", salary: "60,000 - 90,000 PKR", salaryMin: 60000, salaryMax: 90000, currency: "PKR", email: "hr@hireco.pk", description: "Do things.", requirements: ["Excel"], responsibilities: [], benefits: [], experienceLevel: "Entry Level", education: "Bachelor's Degree", skills: ["Excel"], active: true, featured: false, urgent: false, applicationDeadline: ahead(20), totalApplications: 0, views: 5, postedBy: ids.EMP, companyName: "Hire Co", companyLogo: "", companyWebsite: "https://hireco.pk", source: "manual", sourceFile: "secret.csv", importBatch: "b1", isExternal: false, archivedAt: null, pendingVerification: false, createdAt: ago(2), updatedAt: ago(2), ...extra });
fake.seed(C("Job"), [
  job(J.open, { title: "Data Analyst" }),
  job(J.intern, { title: "Design Intern (paid)", type: "Internship", category: "Design", locationType: "Remote", salary: "25,000 stipend", salaryMin: 25000, salaryMax: 25000, createdAt: ago(10) }),
  job(J.unpaid, { title: "Marketing Intern", type: "Internship", category: "Marketing", salary: "Unpaid", salaryMin: 0, salaryMax: 0, createdAt: ago(40) }),
  job(J.ext, { title: "Imported Role", isExternal: true, externalUrl: "https://pk.indeed.com/viewjob?jk=1", postedBy: null, companyName: "Other Co", location: "Lahore, Pakistan", salary: "Competitive", salaryMin: 0, salaryMax: 0 }),
  job(J.closed, { title: "Closed Role", applicationDeadline: ago(1) }),
  job(J.gone, { title: "Deleted Role", active: false, archivedAt: ago(1) }),
  job(J.pending, { title: "Waiting Role", active: false, pendingVerification: true }),
  job(J.held, { title: "Held Role", reportHold: true }),
  job(J.abroad, { title: "London Role", location: "London, UK" }),
  job(J.lahore, { title: "Sales Exec (C++)", category: "Sales", location: "Lahore", companyName: "Hire Co" }),
]);
const RES = oid();
fake.seed(C("Resume"), [{ _id: RES, user: ids.S, name: "Sana – Analyst", template: "modern", personalInfo: { firstName: "Sana", lastName: "Student", email: "sana@test.local", phone: "03001234567", title: "Analyst" }, skills: [{ name: "Excel" }], education: [], workExperience: [], isPrimary: true, updatedAt: ago(1) }]);
const PDF = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(2000, 32), Buffer.from("\n%%EOF")]);

(async () => {
  for (let i = 0; i < 100 && (!server || !server.listening); i++) await wait(50);
  check("server.js booted on in-memory data", !!server && server.listening);

  console.log("── 1. jobsSiteV1 off");
  for (const [m, u] of [["GET", "/api/jobs-web/jobs"], ["GET", `/api/jobs-web/jobs/${J.open}`], ["POST", "/api/jobs-web/login"], ["GET", "/api/jobs-web/me"]]) {
    const r = await call(m, u, { body: m === "POST" ? { email: "x", password: "y" } : undefined });
    check(`${m} ${u.replace(String(J.open), ":id")} → 404 while off`, r.status === 404 && r.json?.code === "JOBS_SITE_OFF", `${r.status} ${r.text.slice(0, 100)}`);
  }
  process.env.FLAG_JOBS_SITE_V1 = "on";

  console.log("── 2. public lists");
  let r = await call("GET", "/api/jobs-web/jobs?limit=50", { site: false, origin: null, jobsHeader: false });
  const titles = (r.json?.jobs || []).map((j) => j.title).sort();
  check("the app's jobs: live, Pakistan, not held/closed/deleted/pending (works without the forwarder: public)", r.status === 200 && JSON.stringify(titles) === JSON.stringify(["Data Analyst", "Design Intern (paid)", "Imported Role", "Marketing Intern", "Sales Exec (C++)"]), `${r.status} ${titles}`);
  const flat = r.text;
  check("listed fields only: no contact email, poster, import bookkeeping, views", !/hr@hireco|postedBy|sourceFile|secret\.csv|importBatch|"views"|totalApplications/.test(flat) && !flat.includes(String(ids.EMP)), flat.slice(0, 200));
  check("nothing counted (views unchanged)", R("Job").every((j) => j.views === 5));
  const ext = r.json.jobs.find((j) => j.title === "Imported Role");
  check("an imported job: external, applyUrl = the source link", ext?.external === true && ext.applyUrl === "https://pk.indeed.com/viewjob?jk=1");
  const q = async (s) => ((await call("GET", `/api/jobs-web/jobs?${s}`)).json?.jobs || []).map((j) => j.title).sort().join("|");
  for (const feed of ["all", "tdc"]) {
    const matched = await call("GET", `/api/jobs/public/${feed}?city=lahore&search=C%2B%2B&limit=1`, { site: false });
    check(`${feed}: city and literal search combine before pagination`,
      matched.json.total === 1 && matched.json.jobs?.[0]?.title === "Sales Exec (C++)");
    const unmatched = await call("GET", `/api/jobs/public/${feed}?city=karachi&search=C%2B%2B`, { site: false });
    check(`${feed}: the same search excludes a different city`, unmatched.json.total === 0);
  }
  check("city=lahore", (await q("city=lahore")) === "Imported Role|Sales Exec (C++)");
  check("kind=internship / kind=job", (await q("kind=internship")) === "Design Intern (paid)|Marketing Intern" && (await q("kind=job")) === "Data Analyst|Imported Role|Sales Exec (C++)");
  check("category=Design, remote=1", (await q("category=Design")) === "Design Intern (paid)" && (await q("remote=1")) === "Design Intern (paid)");
  check("paid=1 leaves out unpaid and 'Competitive'", (await q("paid=1")) === "Data Analyst|Design Intern (paid)|Sales Exec (C++)", await q("paid=1"));
  check("posted=7 / posted=30", (await q("posted=7")) === "Data Analyst|Imported Role|Sales Exec (C++)" && !(await q("posted=30")).includes("Marketing Intern"));
  check("search text is literal: 'C++' and '(' don't break it", (await q("q=C%2B%2B")) === "Sales Exec (C++)" && (await call("GET", "/api/jobs-web/jobs?q=(((")).status === 200);
  r = await call("GET", `/api/jobs-web/jobs/${J.open}`);
  check("one job: full details, status open, paid, city karachi, company slug", r.status === 200 && r.json.job.status === "open" && r.json.job.paid === "paid" && r.json.job.city === "karachi" && r.json.job.company.slug === "hire-co" && r.json.job.description === "Do things." && !/hr@hireco/.test(r.text));
  r = await call("GET", `/api/jobs-web/jobs/${J.closed}`);
  check("a closed job: still shown, status closed", r.status === 200 && r.json.job.status === "closed");
  for (const k of ["gone", "pending", "held", "abroad"]) {
    r = await call("GET", `/api/jobs-web/jobs/${J[k]}`);
    check(`a ${k} job → 404`, r.status === 404);
  }
  r = await call("GET", "/api/jobs-web/companies/hire-co");
  check("company page: Hire Co's open jobs, website", r.status === 200 && r.json.company.name === "Hire Co" && r.json.company.website === "https://hireco.pk" && r.json.jobs.length === 4, `${r.status} ${r.text.slice(0, 200)}`);
  check("unknown company → 404", (await call("GET", "/api/jobs-web/companies/nobody-here")).status === 404);
  r = await call("GET", "/api/jobs-web/facets");
  check("facets: total 5, 2 internships, 1 remote, karachi 3 / lahore 2", r.status === 200 && r.json.total === 5 && r.json.internships === 2 && r.json.remote === 1 && r.json.cities.find((c) => c.value === "karachi")?.count === 3 && r.json.cities.find((c) => c.value === "lahore")?.count === 2, r.text.slice(0, 300));
  r = await call("GET", "/api/jobs-web/config");
  check("config: upload limit 10 MB, the app's store links", r.json?.maxUploadMb === 10 && /com\.aqkhan110\.tdc/.test(r.json.store.android) && /id6765877675/.test(r.json.store.ios));

  console.log("── 3. log in");
  const login = (body, o = {}) => call("POST", "/api/jobs-web/login", { body, ...o });
  r = await login({ email: "sanastudent@test.local", password: PASSWORD }, { site: false });
  check("without the jobs site's forwarder → 403", r.status === 403 && r.json?.code === "NOT_FROM_JOBS_SITE");
  r = await login({ email: "sanastudent@test.local", password: PASSWORD }, { origin: "https://evil.example" });
  check("from another site's Origin → 403", r.status === 403 && r.json?.code === "NOT_FROM_JOBS_SITE");
  r = await login({ email: "sanastudent@test.local", password: PASSWORD }, { jobsHeader: false });
  check("without x-tdc-jobs → 403", r.status === 403);
  r = await login({ email: "sanastudent@test.local", password: "nope" });
  check("wrong password → 401 (no cookie)", r.status === 401 && r.json?.code === "WRONG_LOGIN" && !r.headers["set-cookie"]);
  r = await login({ email: "nobody@test.local", password: PASSWORD });
  check("unknown e-mail → the same 401", r.status === 401 && r.json?.code === "WRONG_LOGIN");
  r = await login({ email: "hireco@test.local", password: PASSWORD });
  check("an employer → 403 'Please use the partner portal' with the link, no cookie", r.status === 403 && r.json?.code === "PARTNER_ACCOUNT" && r.json.message === "Please use the partner portal" && /gettdc\.pk\/login/.test(r.json.url) && !r.headers["set-cookie"]);
  r = await login({ email: "siteadmin@test.local", password: PASSWORD });
  check("an admin → the same 403", r.status === 403 && r.json?.code === "PARTNER_ACCOUNT");
  r = await login({ email: "saadstudent@test.local", password: PASSWORD });
  check("a student who never confirmed their e-mail → 403 VERIFY_IN_APP", r.status === 403 && r.json?.code === "VERIFY_IN_APP");
  r = await login({ email: "sanastudent@test.local", password: PASSWORD }, { origin: "https://jobs-portal-abc123-abdul-qadeers-projects-04dc2951.vercel.app" });
  const sc = String((r.headers["set-cookie"] || [])[0] || "");
  check("a student (from a Vercel preview) → 200 and the cookie: httpOnly, Secure, SameSite=Lax, /api/jobs-web, 30 days, no Domain", r.status === 200 && r.json?.user?.email === "sanastudent@test.local" && /^tdc_jobs=[^;]+; Path=\/api\/jobs-web; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000$/.test(sc), `${r.status} ${sc}`);
  const cookie = sc.split(";")[0];
  const webToken = decodeURIComponent(cookie.split("=")[1]);
  r = await call("GET", "/api/jobs/my-applications", { auth: `Bearer ${webToken}`, site: false });
  check("the web token is not an app token (401 on the app's routes)", r.status === 401, `${r.status}`);
  r = await call("GET", "/api/jobs-web/me", { cookie: `tdc_jobs=${token(ids.S, "student")}` });
  // fix/health-server (#11): /me treats "not signed in" as 200 { user: null } (not an error on every page)
  check("an app token in the cookie → not signed in (200 { user: null })", r.status === 200 && r.json?.user === null, `${r.status} ${r.text}`);
  r = await call("GET", "/api/jobs-web/me", { cookie, site: false });
  check("the cookie without the forwarder → 403", r.status === 403);
  r = await call("GET", "/api/jobs-web/me", { cookie });
  check("me: name, email, phone", r.status === 200 && r.json.user.name === "Sana Student" && r.json.user.phone === "03001234567");
  r = await call("GET", "/api/jobs-web/resumes", { cookie });
  check("resumes: the tdc resume to pick", r.status === 200 && r.json.resumes.length === 1 && r.json.resumes[0].id === String(RES) && r.json.resumes[0].primary === true);

  console.log("── 4. apply");
  let m = multipart({ phone: "03001234567", city: "Karachi", coverLetter: "I'd love to join Hire Co as an analyst.", tdcResumeId: String(RES) });
  r = await call("POST", `/api/jobs-web/apply/${J.open}`, { cookie, ...m });
  const a1 = R("JobApplication", (a) => same(a.jobId, J.open) && same(a.userId, ids.S))[0];
  check("with the tdc resume → 201 (past the guard with only the cookie)", r.status === 201 && !!a1, `${r.status} ${r.text.slice(0, 200)}`);
  check("the application: name and email from the account, channel web, resume = the copy's link", a1?.fullName === "Sana Student" && a1.email === "sanastudent@test.local" && a1.channel === "web" && /^https:\/\/api\.test\.local\/api\/application-resume\/[0-9a-f]{64}$/.test(a1.resumeUrl) && a1.resumeSource?.kind === "tdc_resume", JSON.stringify(a1 || {}).slice(0, 300));
  const copyPath = a1?.resumeUrl?.replace("https://api.test.local", "");
  r = await call("GET", copyPath, { site: false, origin: null, jobsHeader: false });
  check("the employer opens the copy: the resume, noindex, a print button", r.status === 200 && /Sana/.test(r.text) && /noindex/.test(r.headers["x-robots-tag"]) && /save as PDF/.test(r.text));
  check("a wrong copy token → 404", (await call("GET", `/api/application-resume/${"0".repeat(64)}`, { site: false })).status === 404);
  const note = R("Notification", (n) => same(n.recipient, ids.EMP))[0];
  check("the employer is told, without the applicant's e-mail in the notice", !!note && !JSON.stringify(note).includes("sanastudent@test.local"), JSON.stringify(note || {}).slice(0, 200));
  r = await call("POST", `/api/jobs-web/apply/${J.open}`, { cookie, ...multipart({ phone: "0300", coverLetter: "again again again again", tdcResumeId: String(RES) }) });
  check("not twice → 409 ALREADY_APPLIED", r.status === 409 && r.json?.code === "ALREADY_APPLIED");
  r = await call("POST", `/api/jobs-web/apply/${J.ext}`, { cookie, ...multipart({ phone: "0300", coverLetter: "please consider me for it", tdcResumeId: String(RES) }) });
  check("an imported job → 409 APPLY_ON_COMPANY_SITE with the link", r.status === 409 && r.json?.code === "APPLY_ON_COMPANY_SITE" && /indeed/.test(r.json.url));
  r = await call("POST", `/api/jobs-web/apply/${J.closed}`, { cookie, ...multipart({ phone: "0300", coverLetter: "please consider me for it", tdcResumeId: String(RES) }) });
  check("a closed job → 410", r.status === 410 && r.json?.code === "JOB_CLOSED");
  r = await call("POST", `/api/jobs-web/apply/${J.intern}`, { cookie, ...multipart({ phone: "0300", coverLetter: "please consider me for it" }, { name: "cv.docx", type: "application/pdf", data: Buffer.from("PK\u0003\u0004 not a pdf") }) });
  check("a file that isn't a PDF (whatever its type says) → 415, nothing applied", r.status === 415 && r.json?.code === "NOT_A_PDF" && !R("JobApplication", (a) => same(a.jobId, J.intern)).length);
  r = await call("POST", `/api/jobs-web/apply/${J.intern}`, { cookie, ...multipart({ phone: "0300", coverLetter: "short" }, { name: "cv.pdf", type: "application/pdf", data: PDF }) });
  check("a cover note under 20 characters → 400 MISSING_FIELDS", r.status === 400 && r.json?.missing?.includes("coverLetter"));
  process.env.JOBS_WEB_MAX_UPLOAD_MB = "1";
  r = await call("POST", `/api/jobs-web/apply/${J.intern}`, { cookie, ...multipart({ phone: "0300", coverLetter: "please consider me for it" }, { name: "cv.pdf", type: "application/pdf", data: Buffer.concat([PDF, Buffer.alloc(1100 * 1024)]) }) });
  check("over the limit (1 MB here) → 413 with the limit", r.status === 413 && r.json?.code === "FILE_TOO_BIG" && r.json.maxUploadMb === 1);
  delete process.env.JOBS_WEB_MAX_UPLOAD_MB;
  const before = stored.length;
  r = await call("POST", `/api/jobs-web/apply/${J.intern}`, { cookie, ...multipart({ phone: "03001234567", city: "Karachi", coverLetter: "please consider me for the design internship" }, { name: "cv.pdf", type: "application/pdf", data: PDF }) });
  const a2 = R("JobApplication", (a) => same(a.jobId, J.intern))[0];
  check("with a PDF → 201; the file stored as the app's are", r.status === 201 && stored.length === before + 1 && stored[stored.length - 1].equals(PDF) && /res\.cloudinary\.com/.test(a2?.resumeUrl || ""), `${r.status} ${r.text.slice(0, 200)}`);
  r = await call("GET", "/api/jobs-web/my-applications", { cookie });
  check("my applications: both, 'applied', newest first, the job's title and company", r.status === 200 && r.json.applications.length === 2 && r.json.applications.every((x) => x.statusLabel === "applied") && r.json.applications.some((x) => x.job.title === "Data Analyst" && x.job.company === "Hire Co"), r.text.slice(0, 300));
  r = await call("GET", "/api/jobs/my-applications", { auth: `Bearer ${token(ids.S, "student")}`, site: false });
  check("the app sees the same applications", r.status === 200 && Array.isArray(r.json) && r.json.length === 2);
  process.env.JOBS_WEB_APPLY_PER_MINUTE = "5";
  r = await call("POST", `/api/jobs-web/apply/${J.unpaid}`, { cookie, ...multipart({ phone: "0300", coverLetter: "please consider me for it" }) });
  check("more than 5 applies a minute → 429", r.status === 429 && r.json?.code === "RATE_LIMITED");

  console.log("── 5. report this job");
  const report = (visitor, body = { reason: "scam", note: "asks for a fee" }, o = {}) => call("POST", `/api/jobs-web/jobs/${J.lahore}/report`, { body, visitor, ...o });
  r = await report(ip(21), { reason: "nonsense" });
  check("an unknown reason → 400", r.status === 400);
  r = await report(ip(21), undefined, { site: false });
  check("not through the jobs site → 403", r.status === 403);
  r = await report(ip(21));
  check("a visitor reports → 201", r.status === 201);
  r = await report(ip(21));
  check("the same visitor again → counted once", r.status === 200 && r.json.already === true && R("JobReport").length === 1);
  check("the visitor's address isn't stored (a salted hash)", !JSON.stringify(R("JobReport")).includes(ip(21)));
  await report(ip(22));
  check("2 reports: still listed", ((await call("GET", "/api/jobs-web/jobs?city=lahore")).json.jobs || []).some((j) => j.title === "Sales Exec (C++)"));
  r = await report(ip(23), { reason: "asks_for_money" }, { cookie });
  check("a signed-in student's report: stored with them", r.status === 201 && R("JobReport", (x) => same(x.reporterId, ids.S)).length === 1);
  check("3 people → hidden on the site and in the app", !((await call("GET", "/api/jobs-web/jobs?city=lahore")).json.jobs || []).some((j) => j.title === "Sales Exec (C++)") && (await call("GET", `/api/jobs-web/jobs/${J.lahore}`)).status === 404 && !((await call("GET", "/api/jobs/public/all?limit=50", { site: false })).json.jobs || []).some((j) => j.title === "Sales Exec (C++)"));
  const ADM = `Bearer ${token(ids.ADM, "admin")}`;
  r = await call("GET", "/api/admin/job-reports", { auth: ADM, site: false });
  const g = r.json?.data?.jobs?.[0];
  check("admin: the reported job, 3 reports, hidden; reporters not shown", r.status === 200 && g?.count === 3 && g.job.hidden === true && !JSON.stringify(r.json).includes("reporterKey") && !JSON.stringify(r.json).includes(String(ids.S)), r.text.slice(0, 300));
  check("a student can't see the queue", (await call("GET", "/api/admin/job-reports", { auth: `Bearer ${token(ids.S, "student")}`, site: false })).status === 403);
  r = await call("POST", `/api/admin/job-reports/${J.lahore}/decide`, { auth: ADM, site: false, body: { action: "restore", reason: "ok" } });
  check("restore without a 10-character reason → 400", r.status === 400);
  r = await call("POST", `/api/admin/job-reports/${J.lahore}/decide`, { auth: ADM, site: false, body: { action: "restore", reason: "checked the company, it's real" } });
  const log = R("AdminActionLog", (x) => x.action === "job.report.restore")[0];
  check("restore with a reason → listed again; the reports closed; in the admin action log", r.status === 200 && r.json.data.reportsClosed === 3 && ((await call("GET", "/api/jobs-web/jobs?city=lahore")).json.jobs || []).some((j) => j.title === "Sales Exec (C++)") && R("JobReport").every((x) => x.status === "restored" && x.purgeAt) && log?.reason === "checked the company, it's real", r.text.slice(0, 200));

  console.log("── 6. log out, delete the account");
  r = await call("POST", "/api/jobs-web/logout", { cookie });
  check("log out: the cookie is cleared", r.status === 200 && /^tdc_jobs=; Path=\/api\/jobs-web; HttpOnly; Secure; SameSite=Lax; Max-Age=0$/.test(String((r.headers["set-cookie"] || [])[0])));
  r = await call("DELETE", "/api/auth/delete-account", { auth: `Bearer ${token(ids.S, "student")}`, site: false });
  check("the student deletes their account (app) → 200", r.status === 200, `${r.status} ${r.text.slice(0, 200)}`);
  check("the resume copy is gone; the link answers 404", R("JobApplicationResumeCopy").length === 0 && (await call("GET", copyPath, { site: false })).status === 404);
  check("their report stays, without them", R("JobReport").length === 3 && !JSON.stringify(R("JobReport")).includes(String(ids.S)));
  r = await call("GET", "/api/jobs-web/me", { cookie });
  check("their old cookie → not signed in (account gone: 200 { user: null }, the cookie cleared)", r.status === 200 && r.json?.user === null && /tdc_jobs=;/.test(String((r.headers["set-cookie"] || [])[0] || "")), `${r.status} ${r.text}`);

  server.close();
  const failed = h.results.filter((x) => !x).length;
  console.log(`\n${h.results.length - failed}/${h.results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
