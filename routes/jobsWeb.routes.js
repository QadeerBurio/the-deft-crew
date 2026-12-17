// routes/jobsWeb.routes.js — /api/jobs-web: the jobs site (jobs-portal: jobs.gettdc.pk), feat/jobs-public-api.
// Behind jobsSiteV1 (global "on" only): off = 404 for every route here. The site forwards /api/* to this server
// (vercel.json + its middleware), so it is one site for the browser and the login cookie is first-party there.
//
// Public (signed out):
//   GET  /jobs                 the app's jobs, listed fields only (services/jobsWeb/publicJobs.js): ?q&city&kind&
//                              category&remote&paid&posted&page&limit. Nothing counted.
//   GET  /jobs/:id             one job (open or closed; 404 when deleted, held after reports or awaiting verification)
//   GET  /companies/:slug      a company's name, logo, website and open jobs
//   GET  /facets               counts for the filters (cities, categories, internships, remote)
//   GET  /config               the upload limit and the app store links
//   POST /jobs/:id/report      { reason, note } "report this job": 5 an hour per visitor, one per person per job;
//                              3 from different people hide the job until an admin decides (adminJobReports)
// Students (the tdc_jobs cookie: services/jobsWeb/session.js):
//   POST /login                { email, password } → the cookie (30 days). Students only: any other account gets
//                              403 PARTNER_ACCOUNT "Please use the partner portal". No sign-up here (the tdc app).
//   POST /logout               clears the cookie
//   GET  /me                   name, email, phone, city, university
//   GET  /resumes              the student's tdc resumes (to pick one when applying)
//   POST /apply/:jobId         multipart: phone, city, coverLetter, and a PDF (resume) or tdcResumeId. Runs the app's
//                              own apply step (routes/jobs.routes.js applyHandler). A tdc resume is kept as a copy the
//                              employer opens (models/JobApplicationResumeCopy.js). 5 a minute, 20 a day per student.
//   GET  /my-applications      the student's applications and statuses (the same rows the app shows)
// Every write needs the jobs site: its forwarder's JOBS_PROXY_SECRET, an Origin of the site and x-tdc-jobs: 1
// (403 NOT_FROM_JOBS_SITE otherwise); the cookie routes need the forwarder too. Rate limits count the visitor's
// address the forwarder passes (services/clientAddress.js), never Vercel's.
const express = require("express");
const crypto = require("crypto");
const multer = require("multer");
const { Readable } = require("stream");
const bcrypt = require("bcryptjs");
const { rateLimit } = require("express-rate-limit");
const { isEnabled } = require("../config/featureFlags");
const session = require("../services/jobsWeb/session");
const publicJobs = require("../services/jobsWeb/publicJobs");
const { visitorAddress, fromJobsSite } = require("../services/clientAddress");
const loginGuard = require("../services/loginGuard");
const accountStatus = require("../services/accountStatus");
const User = require("../models/User");
const Job = require("../models/Job");
const JobApplication = require("../models/JobApplication");
const JobReport = require("../models/JobReport");
const JobApplicationResumeCopy = require("../models/JobApplicationResumeCopy");

const router = express.Router();
const PARTNER_PORTAL = "https://gettdc.pk/login";
// the app's store pages (as the app itself and services/confessionShare.js link them) and the smart link
const STORE = { android: "https://play.google.com/store/apps/details?id=com.aqkhan110.tdc", ios: "https://apps.apple.com/app/id6765877675", app: "https://go.gettdc.pk" };
const maxUploadMb = () => Math.min(10, Math.max(1, Number(process.env.JOBS_WEB_MAX_UPLOAD_MB) || 10));
const fail = (res, status, code, message, extra = {}) => res.status(status).json({ code, message, ...extra });

// ---------- gates ----------
router.use((req, res, next) => (isEnabled("jobsSiteV1") ? next() : fail(res, 404, "JOBS_SITE_OFF", "not found")));

const limiter = (name, perWindow, windowMs, key = (req) => visitorAddress(req)) => rateLimit({
  windowMs,
  limit: typeof perWindow === "function" ? perWindow : () => perWindow,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  validate: false,
  keyGenerator: (req) => `jobs-web:${name}:${key(req)}`,
  handler: (req, res) => fail(res, 429, "RATE_LIMITED", "too many requests. try again in a minute."),
});
const readLimit = limiter("read", Math.max(1, Number(process.env.JOBS_WEB_READS_PER_MINUTE) || 120), 60e3);
const reportLimit = limiter("report", 5, 3600e3);
const applyMinute = limiter("apply", () => Math.max(1, Number(process.env.JOBS_WEB_APPLY_PER_MINUTE) || 5), 60e3, (req) => req.userId);

// a write (or a cookie route) through the jobs site's forwarder, from the jobs site
function fromSite({ write = true } = {}) {
  return (req, res, next) => {
    if (!fromJobsSite(req)) return fail(res, 403, "NOT_FROM_JOBS_SITE", "use jobs.gettdc.pk");
    if (write && (!session.jobsOrigin(req.headers.origin) || req.headers["x-tdc-jobs"] !== "1")) return fail(res, 403, "NOT_FROM_JOBS_SITE", "use jobs.gettdc.pk");
    next();
  };
}

const ME_FIELDS = "name email phone role university location emailVerified accountStatus suspensionExpiry suspensionReason";
function meOf(user) {
  return {
    id: String(user._id),
    name: user.name || "",
    email: user.email || "",
    phone: user.phone || "",
    city: typeof user.location === "string" ? user.location : user.location?.city || "",
    university: user.university?.name || "",
  };
}

// the signed-in student, from the cookie (signature, the account, still a student, not locked)
async function student(req, res, next) {
  try {
    const t = session.fromCookie(req);
    if (!t) return fail(res, 401, "SIGNED_OUT", "log in to continue");
    const user = await User.findById(t.id).select(ME_FIELDS).populate("university", "name").lean();
    const lock = user ? accountStatus.lockOf(user) : null;
    if (!user || user.role !== "student" || lock?.locked) {
      session.clearCookie(res);
      return lock?.locked ? res.status(401).json(accountStatus.lockBody(lock, req)) : fail(res, 401, "SIGNED_OUT", "log in to continue");
    }
    req.user = user;
    req.userId = String(user._id);
    req.userRole = "student";
    req.isGuest = false;
    next();
  } catch (err) {
    console.error("[jobs-web] session:", err.message);
    fail(res, 500, "SERVER_ERROR", "something went wrong");
  }
}

const wrap = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    console.error("[jobs-web]", err.message);
    if (!res.headersSent) fail(res, 500, "SERVER_ERROR", "something went wrong");
  }
};

// ---------- public ----------
router.get("/config", readLimit, (req, res) => res.json({ maxUploadMb: maxUploadMb(), store: STORE, partnerPortal: PARTNER_PORTAL }));
router.get("/jobs", readLimit, wrap(async (req, res) => res.json(await publicJobs.list(req.query))));
router.get("/jobs/:id", readLimit, wrap(async (req, res) => {
  const job = await publicJobs.one(req.params.id);
  if (!job) return fail(res, 404, "JOB_NOT_FOUND", "this job isn't available");
  res.json({ job });
}));
router.get("/companies/:slug", readLimit, wrap(async (req, res) => {
  const c = await publicJobs.company(req.params.slug);
  if (!c) return fail(res, 404, "COMPANY_NOT_FOUND", "no open jobs from this company");
  res.json(c);
}));
router.get("/facets", readLimit, wrap(async (req, res) => res.json(await publicJobs.facets())));

// report this job: one per person per job (a signed-in student, else the visitor's address, salted and hashed)
const reporterSalt = () => crypto.createHmac("sha256", String(process.env.JWT_SECRET || "")).update("jobs-web-report").digest("hex");
const HOLD_AT = 3;
router.post("/jobs/:id/report", fromSite(), reportLimit, wrap(async (req, res) => {
  const reason = String(req.body?.reason || "");
  if (!JobReport.REASONS.includes(reason)) return fail(res, 400, "INVALID_REASON", "pick a reason");
  const job = await publicJobs.one(req.params.id);
  if (!job) return fail(res, 404, "JOB_NOT_FOUND", "this job isn't available");
  const who = session.fromCookie(req);
  const reporterKey = who ? `user:${who.id}` : `ip:${crypto.createHash("sha256").update(`${reporterSalt()}:${visitorAddress(req)}`).digest("hex").slice(0, 40)}`;
  if (await JobReport.exists({ jobId: job.id, reporterKey })) return res.json({ ok: true, already: true });
  try {
    await JobReport.create({ jobId: job.id, reason, note: String(req.body?.note || "").trim().slice(0, 500), reporterId: who ? who.id : null, reporterKey });
  } catch (e) {
    if (e?.code === 11000) return res.json({ ok: true, already: true });
    throw e;
  }
  const open = await JobReport.countDocuments({ jobId: job.id, status: "open" });
  if (open >= HOLD_AT) await Job.updateOne({ _id: job.id }, { $set: { reportHold: true } });
  res.status(201).json({ ok: true });
}));

// ---------- signing in ----------
// loginGuard counts by address: here the visitor's (the forwarder's), never Vercel's shared one
const guardReq = (req) => ({ headers: { "x-forwarded-for": visitorAddress(req) }, socket: {} });

router.post("/login", fromSite(), wrap(async (req, res) => {
  const email = String(req.body?.email || "").trim();
  const password = String(req.body?.password || "");
  const g = guardReq(req);
  const lock = loginGuard.check(g, email);
  if (lock.locked) return loginGuard.reply(res, lock);
  if (!email || !password) return fail(res, 400, "MISSING_FIELDS", "enter your email and password");
  const user = await User.findOne({ email }).select(`+password ${ME_FIELDS}`).populate("university", "name");
  const match = user ? await bcrypt.compare(password, user.password || "") : false;
  if (!match) { loginGuard.fail(g, email); return fail(res, 401, "WRONG_LOGIN", "wrong email or password"); }
  loginGuard.success(g, email);
  // after the password check, so a wrong password never reveals what kind of account it is
  if (user.role !== "student") return fail(res, 403, "PARTNER_ACCOUNT", "Please use the partner portal", { url: PARTNER_PORTAL });
  const held = accountStatus.lockOf(user);
  if (held.locked) return res.status(403).json(accountStatus.lockBody(held, req));
  if (user.emailVerified === false) return fail(res, 403, "VERIFY_IN_APP", "confirm your email in the tdc app first, then log in here.");
  session.setCookie(res, session.sign(user));
  res.json({ user: meOf(user) });
}));

router.post("/logout", fromSite(), (req, res) => {
  session.clearCookie(res);
  res.json({ ok: true });
});

// fix/health-server (#11): a signed-out visitor (no cookie, or one that no longer signs in) is not an error: 200
// { user: null }, so the site's every page doesn't log a 401. A suspended / banned account still gets its 401 (the
// site shows why); a signed-in student gets { user }.
router.get("/me", fromSite({ write: false }), async (req, res, next) => {
  try {
    const t = session.fromCookie(req);
    if (!t) return res.json({ user: null });
    const user = await User.findById(t.id).select(ME_FIELDS).populate("university", "name").lean();
    const lock = user ? accountStatus.lockOf(user) : null;
    if (lock?.locked) { session.clearCookie(res); return res.status(401).json(accountStatus.lockBody(lock, req)); }
    if (!user || user.role !== "student") { session.clearCookie(res); return res.json({ user: null }); }
    return res.json({ user: meOf(user) });
  } catch (err) { return next(err); }
});

router.get("/resumes", fromSite({ write: false }), student, wrap(async (req, res) => {
  const Resume = require("../models/Resume");
  const rows = await Resume.find({ user: req.userId }).select("name template isPrimary updatedAt personalInfo.firstName personalInfo.lastName personalInfo.title").sort({ isPrimary: -1, updatedAt: -1 }).limit(20).lean();
  res.json({
    resumes: rows.map((r) => ({
      id: String(r._id),
      name: r.name || [r.personalInfo?.firstName, r.personalInfo?.lastName].filter(Boolean).join(" ") || "my resume",
      title: r.personalInfo?.title || "",
      primary: !!r.isPrimary,
      updatedAt: r.updatedAt || null,
    })),
  });
}));

// ---------- applying ----------
// the uploaded file: read into memory (the limit), checked to be a real PDF (its first bytes), then stored exactly as
// the app's uploads are (config/cloudinary.js resumeStorage: Cloudinary, or the disk without it)
function pdfStorage() {
  const { resumeStorage } = require("../config/cloudinary");
  return {
    _handleFile(req, file, cb) {
      const chunks = [];
      let size = 0;
      file.stream.on("data", (c) => { size += c.length; chunks.push(c); });
      file.stream.on("error", cb);
      file.stream.on("end", () => {
        const buf = Buffer.concat(chunks, size);
        if (buf.subarray(0, 5).toString("latin1") !== "%PDF-") return cb(Object.assign(new Error("only PDF files"), { code: "NOT_A_PDF" }));
        resumeStorage._handleFile(req, { ...file, mimetype: "application/pdf", stream: Readable.from(buf) }, cb);
      });
    },
    _removeFile(req, file, cb) { resumeStorage._removeFile(req, file, cb); },
  };
}
const uploadPdf = () => multer({ storage: pdfStorage(), limits: { fileSize: maxUploadMb() * 1024 * 1024, files: 1, fields: 20 } }).single("resume");

const PUBLIC_BASE = () => String(process.env.PUBLIC_BASE_URL || "https://the-deft-crew-production.up.railway.app").replace(/\/+$/, "");
const COPY_YEARS = 2;

router.post("/apply/:jobId", fromSite(), student, applyMinute, wrap(async (req, res) => {
  // before any upload: the job takes applications here, and not twice
  const jobId = String(req.params.jobId || "");
  if (!/^[0-9a-f]{24}$/i.test(jobId)) return fail(res, 404, "JOB_NOT_FOUND", "this job isn't available");
  const job = await publicJobs.one(jobId);
  if (!job) return fail(res, 404, "JOB_NOT_FOUND", "this job isn't available");
  if (job.external) return fail(res, 409, "APPLY_ON_COMPANY_SITE", "apply for this job on the company's site", { url: job.applyUrl });
  if (job.status !== "open") return fail(res, 410, "JOB_CLOSED", "this job is closed");
  if (await JobApplication.exists({ jobId, userId: req.userId })) return fail(res, 409, "ALREADY_APPLIED", "you've already applied for this job");
  const today = await JobApplication.countDocuments({ userId: req.userId, appliedAt: { $gte: new Date(Date.now() - 864e5) } });
  if (today >= 20) return fail(res, 429, "DAILY_LIMIT", "you can apply for 20 jobs a day. try again tomorrow.");

  await new Promise((resolve) => uploadPdf()(req, res, (err) => {
    if (!err) return resolve();
    if (err.code === "LIMIT_FILE_SIZE") fail(res, 413, "FILE_TOO_BIG", `the PDF can be up to ${maxUploadMb()} MB`, { maxUploadMb: maxUploadMb() });
    else if (err.code === "NOT_A_PDF") fail(res, 415, "NOT_A_PDF", "upload your resume as a PDF");
    else fail(res, 400, "UPLOAD_FAILED", "the file couldn't be uploaded. try again.");
    resolve();
  }));
  if (res.headersSent) return;

  const b = req.body || {};
  const phone = String(b.phone || "").trim().slice(0, 30);
  const coverLetter = String(b.coverLetter || "").trim().slice(0, 4000);
  const tdcResumeId = String(b.tdcResumeId || "");
  let tdcResume = null;
  if (!req.file && /^[0-9a-f]{24}$/i.test(tdcResumeId)) tdcResume = await require("../models/Resume").findOne({ _id: tdcResumeId, user: req.userId }).lean();
  const missing = [!phone && "phone", coverLetter.length < 20 && "coverLetter", !req.file && !tdcResume && "resume"].filter(Boolean);
  if (missing.length) {
    // the file just stored isn't used: removed again (never a failure for the student)
    if (req.file?.filename) require("../config/cloudinary").deleteFromCloudinary(req.file.filename, "raw").catch(() => {});
    return fail(res, 400, "MISSING_FIELDS", "fill in your phone, a short note to the company (20+ characters) and your resume", { missing });
  }

  // exactly what the app's form sends: name and email from the account; what the student typed
  req.body = {
    fullName: req.user.name || req.user.email,
    email: req.user.email,
    phone,
    city: String(b.city || "").trim().slice(0, 60),
    country: "Pakistan",
    coverLetter,
    ...(tdcResume ? { tdcResumeId: String(tdcResume._id) } : {}),
  };
  req.afterApplicationSaved = async (application) => {
    application.channel = "web";
    if (tdcResume) {
      const html = require("../services/jobsWeb/resumeCopy").html(tdcResume);
      const token = crypto.randomBytes(32).toString("hex");
      await JobApplicationResumeCopy.create({ applicationId: application._id, userId: req.userId, resumeId: tdcResume._id, token, html, retainUntil: new Date(Date.now() + COPY_YEARS * 365 * 864e5) });
      application.resumeUrl = `${PUBLIC_BASE()}/api/application-resume/${token}`;
      application.resumeFileName = `${(req.user.name || "resume").slice(0, 60)} - tdc resume`;
    }
    await application.save();
  };
  return require("./jobs.routes").applyHandler(req, res);
}));

const STATUS_LABEL = { pending: "applied", reviewed: "reviewed", shortlisted: "shortlisted", interview: "interview", rejected: "not selected", hired: "hired" };
router.get("/my-applications", fromSite({ write: false }), student, wrap(async (req, res) => {
  const apps = await JobApplication.find({ userId: req.userId })
    .select("jobId status appliedAt lastUpdated interviewDate resumeFileName channel")
    .populate("jobId", "title companyName companyLogo location type isExternal archivedAt")
    .sort({ appliedAt: -1 }).limit(200).lean();
  res.json({
    applications: apps.map((a) => ({
      id: String(a._id),
      job: a.jobId ? { id: String(a.jobId._id), title: a.jobId.title, company: a.jobId.companyName || "", companySlug: publicJobs.slugify(a.jobId.companyName), logo: a.jobId.companyLogo || "", location: a.jobId.location || "", type: a.jobId.type, removed: !!a.jobId.archivedAt } : null,
      status: a.status,
      statusLabel: STATUS_LABEL[a.status] || a.status,
      interviewDate: a.status === "interview" ? a.interviewDate || null : null,
      appliedAt: a.appliedAt,
      updatedAt: a.lastUpdated || a.appliedAt,
    })),
  });
}));

// ---------- the resume copies employers open (not behind jobsSiteV1: an application keeps its resume) ----------
const copyRouter = express.Router();
const copyLimit = rateLimit({ windowMs: 60e3, limit: 60, standardHeaders: "draft-7", legacyHeaders: false, validate: false, keyGenerator: (req) => `resume-copy:${visitorAddress(req)}` });
copyRouter.get("/:token", copyLimit, async (req, res) => {
  try {
    const token = String(req.params.token || "");
    const row = /^[0-9a-f]{64}$/.test(token) ? await JobApplicationResumeCopy.findOne({ token }).select("html").lean() : null;
    res.set({ "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store" });
    if (!row) return res.status(404).type("html").send("<!doctype html><title>not found</title><p>this resume isn't available.</p>");
    res.type("html").send(row.html);
  } catch (err) {
    console.error("[resume-copy]", err.message);
    res.status(500).type("html").send("<!doctype html><p>something went wrong.</p>");
  }
});

module.exports = router;
module.exports.copyRouter = copyRouter;
module.exports.meOf = meOf;
