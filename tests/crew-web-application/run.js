// The campus ambassador form on the public website (/ambassador) → the admin Crew Inbox and the HR mailbox
//   POST /api/crew/web-applications (public, 5 an hour per address): the form's rules, a hidden bot field, nothing
//   about the applicant in the answer; kept in AmbassadorWebApplication; an e-mail to hr@gettdc.pk (CREW_HR_EMAIL)
//   with Reply-To the applicant; the application is kept when the e-mail fails; the same e-mail while pending
//   updates the first (no second row, no second e-mail within the hour)
//   GET /api/admin/crew/inbox lists them (kind web_application); POST /api/admin/crew/web-applications/:id/review
//   records the decision and an internal note (admins only)
//   utils/mailer.js: replyTo reaches Resend (reply_to) and Brevo (replyTo)
//   node tests/crew-web-application/run.js [serverDir]
const path = require("path");
const fs = require("fs");
const Module = require("module");
const h = require("../hiring-fixes/harness")(process.argv[2], {
  extraRoutes: [["/api/crew", "./routes/crew.routes"], ["/api/admin/crew", "./routes/adminCrew.routes"]],
  models: ["EngagementProfile", "PartnerApplication", "PartnerPost", "AmbassadorWebApplication", "University"],
});
const { call, check, oid, user, token, fake, coll, rows } = h;
const SERVER = path.resolve(process.argv[2] || path.join(__dirname, "..", ".."));

// the HR e-mails: one stub for every require of utils/mailer.js (the harness's returns a new one each time)
const mails = [];
let mailFails = false;
const mailStub = {
  sendMail: async (m) => {
    if (mailFails) { const e = new Error("quota"); e.code = "EMAIL_DEFERRED"; throw e; }
    mails.push(m); return { ok: true };
  },
  logMailerStatus: () => {}, mailProvider: () => "test",
};
const load = Module._load;
Module._load = function (request, parent, isMain) {
  const resolved = (() => { try { return Module._resolveFilename(request, parent, isMain); } catch { return ""; } })();
  if (resolved.endsWith(path.join("utils", "mailer.js"))) return mailStub;
  return load.apply(this, arguments);
};

const ADMIN = oid(); const S = oid();
fake.seed(coll("User"), [user(ADMIN, "admin", "Ada Admin"), user(S, "student", "Sana Student")]);
const T = { admin: token(ADMIN, "admin"), S: token(S, "student") };
const tick = () => new Promise((r) => setTimeout(r, 40));
const apps = () => rows("AmbassadorWebApplication");
const FORM = {
  name: "Hina Raza", email: "Hina.Raza@Example.com", phone: "0300 1234567", institute: "IoBM", level: "university",
  city: "Karachi", program: "BBA, 2nd year", instagram: "@hina", why: "i run the entrepreneurship society and two events a term",
};

(async () => {
  const server = h.start();
  process.env.RATE_LIMIT_WEB_APPLICATION_MAX = "1000";
  delete process.env.CREW_HR_EMAIL;

  console.log("-- the form's rules");
  let r = await call("POST", "/api/crew/web-applications", { body: { ...FORM, name: "H", email: "nope", phone: "123", institute: "", why: "short" } });
  check("invalid: 400 with every wrong field", r.status === 400 && ["name", "email", "phone", "institute", "why"].every((f) => r.json.fields.includes(f)), JSON.stringify(r.json));
  check("…nothing kept, nothing e-mailed", apps().length === 0 && mails.length === 0);
  r = await call("POST", "/api/crew/web-applications", { body: [] });
  check("no body: 400", r.status === 400);

  console.log("-- the hidden bot field");
  r = await call("POST", "/api/crew/web-applications", { body: { ...FORM, website: "http://spam" } });
  await tick();
  check("filled: answered as if it worked", r.status === 201 && r.json.success === true);
  check("…but nothing kept or e-mailed", apps().length === 0 && mails.length === 0);

  console.log("-- a real application");
  r = await call("POST", "/api/crew/web-applications", { body: FORM });
  await tick();
  check("201 received", r.status === 201 && r.json.data.received === true);
  check("the answer says nothing about the applicant (no id, no e-mail)", !/hina|example|[0-9a-f]{24}/i.test(JSON.stringify(r.json)), JSON.stringify(r.json));
  const a = apps()[0];
  check("kept: one, pending", apps().length === 1 && a.status === "pending");
  check("e-mail lower case, phone without spaces", a.email === "hina.raza@example.com" && a.phone === "03001234567");
  check("every field kept", a.institute === "IoBM" && a.level === "university" && a.city === "Karachi" && a.program === "BBA, 2nd year" && a.instagram === "@hina" && /entrepreneurship/.test(a.why));
  check("one e-mail, to hr@gettdc.pk", mails.length === 1 && mails[0].to === "hr@gettdc.pk");
  check("…Reply-To the applicant", mails[0].replyTo === "hina.raza@example.com");
  check("…subject names the applicant and institute", /ambassador application: Hina Raza, IoBM/.test(mails[0].subject));
  check("…every field in the text", ["03001234567", "IoBM (university)", "Karachi", "BBA, 2nd year", "@hina", "entrepreneurship"].every((x) => mails[0].text.includes(x)));
  check("…normal priority (not the codes' reserve)", mails[0].priority === undefined && mails[0].kind === "crew_web_application");
  check("hrEmail recorded as sent", apps()[0].hrEmail?.sent === true && !!apps()[0].hrEmail?.at);

  console.log("-- the same e-mail again while pending");
  r = await call("POST", "/api/crew/web-applications", { body: { ...FORM, email: "hina.raza@example.com", program: "BBA, 3rd year" } });
  await tick();
  check("201, the same answer", r.status === 201 && r.json.data.received === true);
  check("no second row: the first updated", apps().length === 1 && apps()[0].program === "BBA, 3rd year" && apps()[0].submissions === 2);
  check("no second e-mail within the hour", mails.length === 1);

  console.log("-- HTML in the form can't reach the e-mail as HTML");
  r = await call("POST", "/api/crew/web-applications", { body: { ...FORM, email: "x@y.pk", name: "<b>Bad</b>", why: "<script>alert(1)</script> and more words here" } });
  await tick();
  const last = mails[mails.length - 1];
  check("escaped in the HTML", r.status === 201 && !last.html.includes("<script>") && last.html.includes("&lt;script&gt;") && !last.html.includes("<b>Bad</b>"));

  console.log("-- the e-mail fails: the application is still kept");
  mailFails = true;
  r = await call("POST", "/api/crew/web-applications", { body: { ...FORM, email: "nomail@y.pk" } });
  await tick();
  mailFails = false;
  const nm = apps().find((x) => x.email === "nomail@y.pk");
  check("201 and kept", r.status === 201 && !!nm);
  check("…hrEmail: not sent, the code recorded", nm.hrEmail?.sent === false && nm.hrEmail?.error === "EMAIL_DEFERRED");
  r = await call("POST", "/api/crew/web-applications", { body: { ...FORM, email: "nomail@y.pk" } });
  await tick();
  check("sent again later: the e-mail is tried again (the last one didn't go)", mails.some((m) => m.replyTo === "nomail@y.pk" && /^updated /.test(m.subject)));

  console.log("-- CREW_HR_EMAIL");
  process.env.CREW_HR_EMAIL = "crew-hr@gettdc.pk";
  await call("POST", "/api/crew/web-applications", { body: { ...FORM, email: "other@y.pk" } });
  await tick();
  check("the HR address can be set", mails[mails.length - 1].to === "crew-hr@gettdc.pk");
  delete process.env.CREW_HR_EMAIL;

  console.log("-- the admin Crew Inbox");
  r = await call("GET", "/api/admin/crew/inbox", { tok: T.admin });
  const web = (r.json || []).filter((i) => i.kind === "web_application");
  check("listed (kind web_application), one per applicant", r.status === 200 && web.length === 4, String(web.length));
  const hina = web.find((i) => i.email === "hina.raza@example.com");
  check("…with every field for the review", hina && hina.name === "Hina Raza" && hina.phone === "03001234567" && hina.institute === "IoBM" && hina.city === "Karachi" && hina.level === "university" && hina.program === "BBA, 3rd year" && hina.instagram === "@hina" && /entrepreneurship/.test(hina.why));
  check("…FROM shows the name, the source is the website", hina.user?.name === "Hina Raza" && hina.source === "website" && hina.submissions === 2 && hina.hrEmailSent === true);
  r = await call("GET", "/api/admin/crew/inbox", { tok: T.S });
  check("a student can't read the Inbox", r.status === 403);

  console.log("-- review");
  r = await call("POST", `/api/admin/crew/web-applications/${hina._id}/review`, { tok: T.S, body: { status: "approved" } });
  check("a student can't review", r.status === 403 && apps().find((x) => x.email === "hina.raza@example.com").status === "pending");
  r = await call("POST", `/api/admin/crew/web-applications/${hina._id}/review`, { tok: T.admin, body: { status: "maybe" } });
  check("a wrong status: 400", r.status === 400);
  r = await call("POST", `/api/admin/crew/web-applications/${oid()}/review`, { tok: T.admin, body: { status: "approved" } });
  check("an unknown id: 404", r.status === 404);
  r = await call("POST", "/api/admin/crew/web-applications/not-an-id/review", { tok: T.admin, body: { status: "approved" } });
  check("not an id: 404", r.status === 404);
  r = await call("POST", `/api/admin/crew/web-applications/${hina._id}/review`, { tok: T.admin, body: { status: "approved", note: "  called her, starts monday  " } });
  const done = apps().find((x) => x.email === "hina.raza@example.com");
  check("approved: status, note, who and when", r.status === 200 && done.status === "approved" && done.reviewNote === "called her, starts monday" && String(done.reviewedBy) === String(ADMIN) && !!done.reviewedAt);
  check("…no account made, no partner profile", rows("EngagementProfile").length === 0 && rows("PartnerApplication").length === 0);
  r = await call("GET", "/api/admin/crew/inbox", { tok: T.admin });
  check("…gone from the Inbox", !(r.json || []).some((i) => String(i._id) === String(hina._id)));
  const x = apps().find((y) => y.email === "x@y.pk");
  r = await call("POST", `/api/admin/crew/web-applications/${x._id}/review`, { tok: T.admin, body: { status: "rejected" } });
  check("rejected", r.status === 200 && apps().find((y) => y.email === "x@y.pk").status === "rejected");
  r = await call("POST", "/api/crew/web-applications", { body: { ...FORM, email: "x@y.pk" } });
  await tick();
  check("after a decision the same e-mail can apply again: a new row", apps().filter((y) => y.email === "x@y.pk").length === 2);

  console.log("-- the in-app applications are as before");
  const P = oid();
  fake.seed(coll("PartnerApplication"), [{ _id: P, user: S, university: "NED", why: "in-app application text", status: "pending", createdAt: new Date() }]);
  r = await call("GET", "/api/admin/crew/inbox", { tok: T.admin });
  const inApp = (r.json || []).find((i) => String(i._id) === String(P));
  check("an in-app application still listed as kind application", inApp && inApp.kind === "application" && inApp.summary === "partner application");

  console.log("-- 5 an hour per address");
  process.env.RATE_LIMIT_WEB_APPLICATION_MAX = "1";
  const before = apps().length;
  r = await call("POST", "/api/crew/web-applications", { body: { ...FORM, email: "late@y.pk" } });
  check("over the limit: 429, nothing kept", r.status === 429 && r.json.code === "RATE_LIMITED" && apps().length === before);
  const src = fs.readFileSync(path.join(SERVER, "routes", "crew.routes.js"), "utf8");
  check("the default is 5 an hour", /RATE_LIMIT_WEB_APPLICATION_MAX\) \|\| 5\)/.test(src) && /windowMs: 60 \* 60 \* 1000,\s*limit: \(\) => Math\.max\(1, Number\(process\.env\.RATE_LIMIT_WEB_APPLICATION_MAX/.test(src));

  console.log("-- signed out, through the server's guest-write guard (as on the live server)");
  {
    process.env.RATE_LIMIT_WEB_APPLICATION_MAX = "1000";
    const express = h.reqS("express");
    const http = require("http");
    const gapp = express();
    gapp.use(express.json());
    gapp.use("/api", h.reqS("./middleware/rejectGuestWrites"));
    gapp.use("/api/crew", h.reqS("./routes/crew.routes"));
    const gs = gapp.listen(0);
    const gcall = (method, p, body, auth) => new Promise((resolve) => {
      const data = JSON.stringify(body || {});
      const headers = { "content-type": "application/json", "content-length": Buffer.byteLength(data), ...(auth ? { authorization: auth } : {}) };
      const q = http.request({ host: "127.0.0.1", port: gs.address().port, method, path: p, headers }, (res) => { let t = ""; res.on("data", (c) => (t += c)); res.on("end", () => { let j = null; try { j = JSON.parse(t); } catch {} resolve({ status: res.statusCode, json: j }); }); });
      q.on("error", (e) => resolve({ status: 0, json: { e: String(e) } }));
      q.write(data); q.end();
    });
    const n = apps().length;
    for (const [what, auth] of [["no header", undefined], ["the app's guest token", "Bearer guest-token-2024"], ["Bearer undefined", "Bearer undefined"]]) {
      const g = await gcall("POST", "/api/crew/web-applications", { ...FORM, email: `guest-${what.length}@y.pk` }, auth);
      check(`a signed-out visitor (${what}) can send the form: 201, not SIGN_IN_REQUIRED`, g.status === 201 && g.json?.success === true, `${g.status} ${JSON.stringify(g.json)}`);
    }
    await tick();
    check("…kept for the Inbox", apps().length === n + 3);
    const g = await gcall("POST", "/api/crew/applications", { why: "x" });
    check("the in-app application still needs sign-in: 401 SIGN_IN_REQUIRED", g.status === 401 && g.json?.code === "SIGN_IN_REQUIRED");
    gs.close();
  }

  console.log("-- utils/mailer.js: replyTo");
  const axios = h.reqS("axios");
  const posted = [];
  const savedPost = axios.post;
  axios.post = async (url, body) => { posted.push({ url, body }); return { data: { id: "x", messageId: "y" } }; };
  const mfile = path.join(SERVER, "utils", "mailer.js");
  const real = (env) => {
    const keep = {};
    for (const k of ["RESEND_API_KEY", "BREVO_API_KEY", "EMAIL_HOST", "EMAIL_USER", "EMAIL_FROM"]) { keep[k] = process.env[k]; delete process.env[k]; }
    Object.assign(process.env, env);
    const m = new Module(mfile, null);
    m.filename = mfile; m.paths = Module._nodeModulePaths(path.dirname(mfile));
    m._compile(fs.readFileSync(mfile, "utf8"), mfile);
    return { mod: m.exports, restore: () => { for (const k of Object.keys(keep)) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; } } };
  };
  let m = real({ RESEND_API_KEY: "test-key", EMAIL_FROM: "noreply@test.pk" });
  await m.mod.sendMail({ to: "hr@test.pk", subject: "s", html: "<p>h</p>", replyTo: "a@b.pk", priority: "critical" });
  await m.mod.sendMail({ to: "hr@test.pk", subject: "s2", html: "<p>h</p>", priority: "critical" });
  m.restore();
  check("Resend: reply_to set", posted[0]?.body?.reply_to === "a@b.pk");
  check("…and left out when not given", posted[1] && !("reply_to" in posted[1].body));
  m = real({ BREVO_API_KEY: "test-key", EMAIL_FROM: "noreply@test.pk" });
  await m.mod.sendMail({ to: "hr@test.pk", subject: "s3", html: "<p>h</p>", replyTo: "a@b.pk", priority: "critical" });
  m.restore();
  check("Brevo: replyTo { email }", posted[2]?.body?.replyTo?.email === "a@b.pk");
  axios.post = savedPost;

  h.finish(server);
})().catch((e) => { console.error(e); process.exit(1); });
