const { CITIES, cityChoices, citySlugOf, cityFilter, searchFilter, escapeRe } = require("../services/jobs/jobCities");
const express = require("express");
const router = express.Router();

// feat/account-suspension: a suspended employer's jobs are left out of what students see (lists, the feed,
// recommendations, similar jobs; one job → 404). Replies are filtered by job id, whatever their shape; the paged public
// lists also leave them out in the query. Nothing changes while nobody is suspended.
const STUDENT_JOB_READS = /^\/(public\/all|public\/tdc|public\/job\/[^/]+|feed|recommendations(\/[^/]+)?|similar\/[^/]+|bookmarks)\/?$/;
router.use(async (req, res, next) => {
  if (req.method !== "GET" || !STUDENT_JOB_READS.test(req.path)) return next();
  let ids;
  try { ids = await require("../services/suspension").hiddenJobIds(); } catch { return next(); }
  if (!ids.size) return next();
  const jobIdOf = (j) => String(j?._id || j?.jobId?._id || j?.jobId || j?.job?._id || j?.job || j?.id || "");
  const keep = (list) => list.filter((j) => !ids.has(jobIdOf(j)));
  const json = res.json.bind(res);
  res.json = (body) => {
    if (body && typeof body === "object" && !Array.isArray(body)) {
      if (/^\/public\/job\//.test(req.path) && ids.has(String(body._id || ""))) return res.status(404) && json({ message: "Job not found" });
      const out = { ...body };
      for (const k of ["jobs", "recommendations", "bookmarks"]) if (Array.isArray(out[k])) out[k] = keep(out[k]);
      if (req.path.replace(/\/$/, "") === "/bookmarks" && Array.isArray(out.bookmarks) && typeof out.total === "number") out.total = out.bookmarks.length; // suspension batch 2
      return json(out);
    }
    return json(Array.isArray(body) ? keep(body) : body);
  };
  next();
});
const multer = require("multer");
const path = require("path");
const mongoose = require("mongoose");
const Job = require("../models/Job");
const { archiveJob } = require('../services/jobArchive');
const JobApplication = require("../models/JobApplication");
const Notification = require("../models/Notification");
const User = require("../models/User");
const { uploadResume, cloudinary } = require("../config/cloudinary");
const { generateJobEmbedding } = require('../services/jobEmbeddingService');
const { getHybridRecommendations, getSimilarJobs } = require('../services/recommendationService');
const { analyseSkillGap, validateApplication } = require('../services/skillGapService');
const { importJobsFromFile } = require("../services/jobs/csvJobImporter");
// a job's skills: at most 15 tags of at most 40 characters (services/jobs/skills.js)
const jobSkills = require("../services/jobs/skills");
const badSkills = (res, errors) => res.status(400).json({ error: jobSkills.skillsMessage(errors), code: "INVALID_SKILLS", limits: { maxSkills: jobSkills.MAX_SKILLS, maxLength: jobSkills.MAX_SKILL_LENGTH } });
const { track } = require('../services/engagement');
const careerLegacy = require('../services/career/legacyAdapter'); // FLAG_CAREER_TIMELINE pilot
// free trial and hiring plans: after the trial, an employer posts only within a plan (403 POSTING_LOCKED)
const hiringAccess = require('../services/career/hiringAccessService');
const lockReply = (res, e) => res.status(e.status || 403).json({ error: e.message, message: e.message, code: e.code, ...(e.extra || {}) });
const isEmployer = (req) => req.user?.role === "employee";
// company verification before posting: an unverified company's new job waits (not live) until tdc approves it
const jobStatus = require('../services/jobs/jobStatus');
const PENDING_MESSAGE = "Your job goes live once your company is verified by tdc.";
// what a new job by this user starts as: live, or waiting for verification (admins never wait)
async function liveOrPending(req) {
    if (!isEmployer(req)) return { active: true, pendingVerification: false };
    return (await jobStatus.companyVerified(req.userId)) ? { active: true, pendingVerification: false } : { active: false, pendingVerification: true };
}
// the company on a new job: what the form says, else the poster's own profile
const profileCompany = (req) => String(req.user?.companyName || req.user?.brandName || "").trim();
const profileLogo = (req) => String(req.user?.logo || "").trim();
async function tellAdmins(req, job) {
    const admins = await User.find({ role: "admin" }).select("_id").lean();
    for (const admin of admins) {
        await Notification.create({
            recipient: admin._id,
            title: job.pendingVerification ? "New job waiting for company verification" : "New Job Posted! 🎯",
            description: job.pendingVerification ? `${req.user.name} posted: ${job.title}. It goes live once their company is verified.` : `${req.user.name} posted: ${job.title}`,
            type: "Job Posting",
            icon: "briefcase",
            metadata: { jobId: job._id, pendingVerification: !!job.pendingVerification }
        });
    }
}
const DAY_MS = 24 * 60 * 60 * 1000;
// an employer may post n jobs now (trial, or counted against their plan); null reply = refused (already sent)
async function postingHold(req, res, n = 1) {
    if (!isEmployer(req)) return { via: "admin", release: async () => {} };
    try {
        return await hiringAccess.reserve(req.userId, n);
    } catch (e) {
        if (e.code === "POSTING_LOCKED") { lockReply(res, e); return null; }
        throw e;
    }
}
// may this user manage this job's applicants? an admin, or the job's own poster. An imported job has no
// poster: only an admin (before, job.postedBy.toString() crashed with a 500 on those)
const ownsJob = (req, job) => adminCan(req, "jobs.manage") || (!!job?.postedBy && String(job.postedBy) === String(req.userId));
// PUT /update never changes these (owner, archive state, counters, ids); employers also can't change the import fields
const PROTECTED_JOB_FIELDS = new Set(["_id", "id", "__v", "postedBy", "archivedAt", "archivedReason", "archivedBy", "totalApplications", "views", "createdAt", "updatedAt", "embedding", "embeddingUpdatedAt", "pendingVerification", "publishedAt", "closedAt", "closedReason"]);
const ADMIN_ONLY_JOB_FIELDS = new Set(["isExternal", "externalUrl", "externalId", "source", "sourceFile", "importBatch", "batchExpiresAt", "lastFetchedAt", "featured"]);
// the fields a duplicate copies (a new posting: new deadline, no counters, active)
const DUPLICATE_FIELDS = ["title", "department", "category", "location", "citySlug", "locationType", "type", "salary", "salaryMin", "salaryMax", "currency", "email", "description", "requirements", "responsibilities", "benefits", "experienceLevel", "minExperience", "education", "skills", "urgent", "companyName", "companyLogo", "companyWebsite"];

// Configure Multer for Job CSV & XLSX files
const uploadJobCsvMulter = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const allowedExts = ['.csv', '.xlsx', '.xls'];
    const allowedMimetypes = [
      'text/csv',
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/octet-stream',
      'application/csv'
    ];

    if (allowedExts.includes(ext) || allowedMimetypes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('INVALID_FILE_TYPE'), false);
    }
  }
});

// Auth middleware
const { adminCan, isAdminAccount } = require("../services/adminAccess"); // Phase A

const authMiddleware = async (req, res, next) => {
    try {
        const token = req.headers.authorization?.split(" ")[1];
        if (!token) return res.status(401).json({ message: "No token provided" });

        const jwt = require("jsonwebtoken");
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        req.userId = decoded.id;
        req.userRole = decoded.role;
        req.user = await User.findById(req.userId);
        // suspended / banned accounts (P0-6, flag accountStatusEnforce), as in middleware/auth.middleware.js: this route
        // file signs in on its own and missed it
        const lock = require("../services/accountStatus").lockOf(req.user);
        if (lock.locked) return res.status(require("../services/accountStatus").lockStatus(req, 401)).json(require("../services/accountStatus").lockBody(lock, req));
        // Phase A (adminSessionsV1): an admin token needs a live session, as in middleware/auth.middleware.js
        const session = await require("../services/adminSessions").check(decoded, req.user);
        if (!session.ok) return res.status(401).json({ code: session.code, message: session.message });
        next();
    } catch (err) {
        res.status(401).json({ message: "Invalid token" });
    }
};

const isAdminOrEmployee = async (req, res, next) => {
    if (!isAdminAccount(req.user) && req.user?.role !== "employee") { // the role gate; the permission: applyPermissions below
        return res.status(403).json({ message: "Admin or Employee access required" });
    }
    next();
};

// ==================== JOB MANAGEMENT ====================

// Create a new job
router.post("/add", authMiddleware, isAdminOrEmployee, async (req, res) => {
    try {
        const {
            title, department, category, location, locationType, type, salary,
            salaryMin, salaryMax, currency, email, description, requirements,
            responsibilities, benefits, experienceLevel, minExperience,
            education, skills, active, featured, urgent, applicationDeadline,
            companyName, companyWebsite, companyLogo
        } = req.body || {}; // Express 5: no body = undefined

        const citySlug = req.body?.citySlug ?? citySlugOf(location);
        if (citySlug !== "" && !CITIES.includes(citySlug)) return res.status(400).json({ error: "Choose a supported city" });

        if (!title || !department || !location || !type || !salary || !email || !description) {
            return res.status(400).json({ error: "Missing required job fields" });
        }
        const sk = jobSkills.cleanSkills(skills);
        if (sk.errors.length) return badSkills(res, sk.errors);
        const company = String(companyName || "").trim() || profileCompany(req);
        if (!company) return res.status(400).json({ error: "Enter the company name", code: "COMPANY_NAME_REQUIRED", field: "companyName" });
        const hold = await postingHold(req, res);
        if (!hold) return;
        const start = await liveOrPending(req);

        const newJob = new Job({
            title, department, category, citySlug, location, locationType, type, salary,
            salaryMin: salaryMin || 0, salaryMax: salaryMax || 0, currency: currency || "PKR",
            email, description, requirements: requirements || [],
            responsibilities: responsibilities || [], benefits: benefits || [],
            experienceLevel: experienceLevel || "Mid Level",
            minExperience: minExperience || 0, education: education || "Bachelor's Degree",
            skills: sk.skills, active: start.pendingVerification ? false : active !== undefined ? active : true,
            pendingVerification: start.pendingVerification,
            featured: adminCan(req, "jobs.manage") ? !!featured : false, urgent: urgent || false, // featuring is tdc's call
            applicationDeadline: applicationDeadline || new Date(+new Date() + 30*24*60*60*1000),
            postedBy: req.userId,
            companyName: company,
            companyLogo: String(companyLogo || "").trim() || profileLogo(req),
            companyWebsite: companyWebsite || '',
            // TDC internal jobs are NEVER from the external pipeline
            isExternal: false,
            source: 'manual'
        });

        try {
            await newJob.save();
        } catch (e) {
            await hold.release();
            throw e;
        }
        // the trial's 60 days start with the first job that goes live
        if (isEmployer(req) && !newJob.pendingVerification) await hiringAccess.afterPost(req.userId);
        await tellAdmins(req, newJob);

        // 🧠 Fire-and-forget: generate embedding for semantic search
        setImmediate(() => generateJobEmbedding(newJob._id.toString()));
        // FLAG_CAREER_MATCHING: tell pilot students whose skills strongly match (services/career/jobAlerts.js; never throws)
        if (newJob.active) require("../services/career/jobAlerts").onJobLive(newJob.toObject());
        
        res.status(201).json({
            message: newJob.pendingVerification ? `Job saved. ${PENDING_MESSAGE}` : "Job posted successfully",
            data: { ...newJob.toObject(), status: jobStatus.statusOf(newJob) },
            ...(newJob.pendingVerification ? { pendingVerification: true, code: "PENDING_COMPANY_VERIFICATION" } : {}),
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: require("../utils/safeError")(err) });
    }
});

// Skills to fix (admins, read-only): jobs whose stored skills look broken (over 40 characters, unbalanced brackets),
// or that list more than 15 skills, so they can be fixed by hand in the job form. Reads only: no write of any kind.
//   GET /admin/skills-report → { checked, jobs: [{ id, title, companyName, active, archived, skillCount, problems:
//                                [{ skill, reasons }] }], limits }
router.get("/admin/skills-report", authMiddleware, async (req, res) => {
    try {
        if (!isAdminAccount(req.user)) return res.status(403).json({ message: "Admin access required" }); // permission: applyPermissions below
        const all = await Job.find({}).select("title companyName skills active archivedAt").lean();
        const jobs = [];
        for (const j of all) {
            const list = Array.isArray(j.skills) ? j.skills : [];
            const problems = list.map((skill) => ({ skill: String(skill), reasons: jobSkills.skillProblems(skill) })).filter((p) => p.reasons.length);
            if (list.length > jobSkills.MAX_SKILLS) problems.push({ skill: null, reasons: [`${list.length} skills (max ${jobSkills.MAX_SKILLS})`] });
            if (problems.length) jobs.push({ id: String(j._id), title: j.title || "", companyName: j.companyName || "", active: !!j.active, archived: !!j.archivedAt, skillCount: list.length, problems });
        }
        jobs.sort((a, b) => Number(a.archived) - Number(b.archived) || Number(b.active) - Number(a.active) || a.title.localeCompare(b.title));
        res.json({ checked: all.length, jobs, limits: { maxSkills: jobSkills.MAX_SKILLS, maxLength: jobSkills.MAX_SKILL_LENGTH } });
    } catch (err) {
        console.error("[skills-report]", err.message);
        res.status(500).json({ message: "Couldn't build the report" });
    }
});

// Admin CSV/XLSX Job Importer Endpoint
router.post('/admin/import-csv', authMiddleware, isAdminOrEmployee, async (req, res, next) => {
  // an employer after the trial: refused before the file is read (within a plan, each new job is counted below)
  if (isEmployer(req)) {
    try {
      const st = await hiringAccess.status(req.userId);
      if (!st.canPost) return lockReply(res, hiringAccess.lockError(st));
    } catch (e) {
      return res.status(500).json({ success: false, message: 'Something went wrong' });
    }
  }
  next();
}, (req, res, next) => {
  uploadJobCsvMulter.single('file')(req, res, (err) => {
    if (err) {
      if (err.message === 'INVALID_FILE_TYPE' || err.code === 'LIMIT_UNEXPECTED_FILE') {
        return res.status(400).json({ success: false, message: 'Invalid file type. Only .csv and .xlsx files are allowed.' });
      }
      return res.status(400).json({ success: false, message: err.message || 'File upload failed.' });
    }
    next();
  });
}, async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'No file uploaded. Please attach a .csv or .xlsx file.' });
    }

    // an employer's upload: the jobs are theirs (they manage them and get the applicants); tdc's upload: unowned
    const owner = adminCan(req, "jobs.manage") ? null : { userId: req.userId, email: req.user?.email || "", companyName: profileCompany(req), companyLogo: profileLogo(req) };
    const pending = owner ? !(await jobStatus.companyVerified(req.userId)) : false;
    // on the trial: as many rows as the file has; within a plan: each new job is counted, rows past the plan's
    // limit aren't saved (listed in "rejected"); an updated job keeps its deadline unless on the trial
    let opts = { owner, pendingVerification: pending };
    if (owner) {
      const st = await hiringAccess.status(req.userId);
      if (!st.canPost) return lockReply(res, hiringAccess.lockError(st));
      if (st.enforced && st.trial.status !== "active") {
        opts = {
          owner, pendingVerification: pending, extendDeadline: false, limitReason: "your plan's job posts are used: not saved",
          beforeCreate: async () => { try { await hiringAccess.reserve(req.userId, 1); return true; } catch (e) { if (e.code === "POSTING_LOCKED") return false; throw e; } },
        };
      }
    }
    const result = await importJobsFromFile(req.file.buffer, req.file.originalname, opts);
    if (owner && result.created > 0 && !pending) await hiringAccess.afterPost(req.userId);

    return res.status(200).json({
      success: true,
      created: result.created,
      updated: result.updated,
      skipped: result.skipped,
      // rows not saved because of their skills: { row (spreadsheet row number), title, company, reason }
      rejected: result.rejected || [],
      // an unverified company: the new jobs wait until tdc verifies it
      ...(pending ? { pendingVerification: true, message: PENDING_MESSAGE } : {})
    });
  } catch (err) {
    console.error('❌ Error in /admin/import-csv endpoint:', err);
    return res.status(500).json({ success: false, message: require("../utils/safeError")(err) || 'Internal server error' });
  }
});

// Get all jobs with advanced filters
router.get("/all", authMiddleware, isAdminOrEmployee, async (req, res) => {
    try {
        const { status, department, category, type, locationType, experienceLevel, search, sort } = req.query;
        let query = {};

        if (status === "active") query.active = true;
        if (status === "inactive") query.active = false;
        if (department) query.department = department;
        if (category) query.category = category;
        if (type) query.type = type;
        if (locationType) query.locationType = locationType;
        if (experienceLevel) query.experienceLevel = experienceLevel;
        if (search) {
            query.$or = [
                { title: { $regex: search, $options: 'i' } },
                { department: { $regex: search, $options: 'i' } },
                { description: { $regex: search, $options: 'i' } },
                { companyName: { $regex: search, $options: 'i' } }
            ];
        }

        let sortOption = { createdAt: -1 };
        if (sort === "recent") sortOption = { createdAt: -1 };
        if (sort === "oldest") sortOption = { createdAt: 1 };
        if (sort === "applications") sortOption = { totalApplications: -1 };
        if (sort === "views") sortOption = { views: -1 };

        const jobs = await Job.find({ ...query, archivedAt: null }).sort(sortOption).populate('postedBy', 'name email'); // archived = deleted
        
        const jobsWithCounts = await Promise.all(jobs.map(async (job) => {
            const appCount = await JobApplication.countDocuments({ jobId: job._id });
            return { ...job.toObject(), totalApplications: appCount, status: jobStatus.statusOf(job) };
        }));

        res.json(jobsWithCounts);
    } catch (err) {
        res.status(500).json({ error: require("../utils/safeError")(err) });
    }
});

// Get jobs posted by employee - MOVED BEFORE /:id routes
router.get("/my-jobs", authMiddleware, async (req, res) => {
    try {
        const jobs = await Job.find({ postedBy: req.userId, archivedAt: null }).sort({ createdAt: -1 }); // archived = deleted
        const jobsWithCounts = await Promise.all(jobs.map(async (job) => {
            const appCount = await JobApplication.countDocuments({ jobId: job._id });
            return { ...job.toObject(), totalApplications: appCount, status: jobStatus.statusOf(job) };
        }));
        res.json(jobsWithCounts);
    } catch (err) {
        res.status(500).json({ error: require("../utils/safeError")(err) });
    }
});

// Update job - MOVED AFTER /my-jobs
router.put("/update/:id", authMiddleware, isAdminOrEmployee, async (req, res) => {
    try {
        const job = await Job.findById(req.params.id);
        if (!job) return res.status(404).json({ message: "Job not found" });
        
        if (!ownsJob(req, job)) {
            return res.status(403).json({ message: "You can only edit your own jobs" });
        }
        if (job.archivedAt) return res.status(410).json({ message: "This job was deleted" });

        // only the job's own fields: never its owner, archive state, counters or the import pipeline's fields
        const changes = { ...(req.body || {}) };
        for (const k of Object.keys(changes)) if (k.startsWith("$") || PROTECTED_JOB_FIELDS.has(k) || (!adminCan(req, "jobs.manage") && ADMIN_ONLY_JOB_FIELDS.has(k))) delete changes[k];
        if (changes.citySlug !== undefined && changes.citySlug !== "" && !CITIES.includes(changes.citySlug)) {
            return res.status(400).json({ error: "Choose a supported city" });
        }
        if (changes.citySlug === undefined && changes.location && changes.location !== job.location) {
            changes.citySlug = citySlugOf(changes.location);
        }
        if (isEmployer(req) && job.pendingVerification) delete changes.active; // goes live once the company is verified
        // switching a closed job on through the form = reopening: the trial / plan lock, a fresh deadline if needed
        const closedNow = jobStatus.statusOf(job) === "closed";
        const reopen = closedNow && changes.active === true && !job.active;
        if (reopen) {
            if (isEmployer(req)) { try { await hiringAccess.canRepost(req.userId); } catch (e) { if (e.code === "POSTING_LOCKED") return lockReply(res, e); throw e; } }
            const next = changes.applicationDeadline ? new Date(changes.applicationDeadline) : job.applicationDeadline;
            if (!next || Number.isNaN(new Date(next).getTime()) || new Date(next) < new Date()) changes.applicationDeadline = new Date(Date.now() + 30 * DAY_MS);
            changes.closedAt = null; changes.closedReason = "";
        }
        // after the trial (and without a plan), an employer can't extend a deadline: that would be a new posting
        if (isEmployer(req) && changes.applicationDeadline && !reopen) {
            const next = new Date(changes.applicationDeadline);
            const cur = job.applicationDeadline ? new Date(job.applicationDeadline) : null;
            if (!Number.isNaN(next.getTime()) && (!cur || next > cur)) {
                try { await hiringAccess.canRepost(req.userId); } catch (e) { if (e.code === "POSTING_LOCKED") return lockReply(res, e); throw e; }
            }
        }
        if (Object.prototype.hasOwnProperty.call(changes, "skills")) {
            const sk = jobSkills.cleanSkills(changes.skills);
            if (sk.errors.length) return badSkills(res, sk.errors);
            changes.skills = sk.skills;
        }
        const updatedJob = await Job.findByIdAndUpdate(
            req.params.id,
            { ...changes, updatedAt: Date.now() },
            { returnDocument: 'after', runValidators: true }
        );

        res.json({ message: "Job updated successfully", data: updatedJob });
    } catch (err) {
        res.status(500).json({ error: require("../utils/safeError")(err) });
    }
});

// Toggle job status
router.patch("/toggle/:id", authMiddleware, isAdminOrEmployee, async (req, res) => {
    try {
        const job = await Job.findById(req.params.id);
        if (!job) return res.status(404).json({ message: "Job not found" });
        
        if (!ownsJob(req, job)) {
            return res.status(403).json({ message: "You can only toggle your own jobs" });
        }
        if (job.archivedAt) return res.status(410).json({ message: "This job was deleted" });

        // waiting for company verification: it goes live when tdc approves the company
        if (!job.active && job.pendingVerification) return res.status(409).json({ error: PENDING_MESSAGE, message: PENDING_MESSAGE, code: "PENDING_COMPANY_VERIFICATION" });
        // reopening a closed job (past its deadline): follows the trial / plan lock, and gets 30 more days
        const reopening = !job.active && jobStatus.statusOf(job) === "closed";
        if (reopening && isEmployer(req)) {
            try { await hiringAccess.canRepost(req.userId); } catch (e) { if (e.code === "POSTING_LOCKED") return lockReply(res, e); throw e; }
        }
        job.active = !job.active;
        if (reopening) {
            if (!job.applicationDeadline || new Date(job.applicationDeadline) < new Date()) job.applicationDeadline = new Date(Date.now() + 30 * DAY_MS);
            job.closedAt = null;
            job.closedReason = "";
        }
        await job.save();
        // switched on: pilot students whose skills strongly match hear about it (never twice for the same job)
        if (job.active) require("../services/career/jobAlerts").onJobLive(job.toObject());
        
        res.json({ message: reopening ? "Job reopened for 30 days" : `Job ${job.active ? 'activated' : 'deactivated'}`, active: job.active, status: jobStatus.statusOf(job), applicationDeadline: job.applicationDeadline });
    } catch (err) {
        res.status(500).json({ error: require("../utils/safeError")(err) });
    }
});

// Duplicate a job: a new posting from one of your jobs (also a deleted or closed one), live for 30 days
router.post("/duplicate/:id", authMiddleware, isAdminOrEmployee, async (req, res) => {
    try {
        if (!mongoose.Types.ObjectId.isValid(String(req.params.id))) return res.status(404).json({ message: "Job not found" });
        const job = await Job.findById(req.params.id).lean();
        if (!job || !ownsJob(req, job) || (!adminCan(req, "jobs.manage") && job.isExternal)) return res.status(404).json({ message: "Job not found" });
        const hold = await postingHold(req, res);
        if (!hold) return;
        const copy = Object.fromEntries(DUPLICATE_FIELDS.filter((k) => job[k] !== undefined).map((k) => [k, job[k]]));
        const start = await liveOrPending(req);
        const newJob = new Job({
            ...copy,
            title: String(req.body?.title || job.title).slice(0, 200),
            active: start.active, pendingVerification: start.pendingVerification, featured: false,
            applicationDeadline: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
            postedBy: adminCan(req, "jobs.manage") ? job.postedBy || null : req.userId,
            isExternal: false, source: "manual",
        });
        try {
            await newJob.save();
        } catch (e) {
            await hold.release();
            throw e;
        }
        setImmediate(() => generateJobEmbedding(newJob._id.toString()));
        if (newJob.pendingVerification) {
            await tellAdmins(req, newJob);
        } else {
            if (isEmployer(req)) await hiringAccess.afterPost(req.userId);
            require("../services/career/jobAlerts").onJobLive(newJob.toObject());
        }
        res.status(201).json({ message: newJob.pendingVerification ? `Job duplicated. ${PENDING_MESSAGE}` : "Job duplicated", data: { ...newJob.toObject(), status: jobStatus.statusOf(newJob) }, ...(newJob.pendingVerification ? { pendingVerification: true, code: "PENDING_COMPANY_VERIFICATION" } : {}) });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: require("../utils/safeError")(err) });
    }
});

// Delete job
router.delete("/delete/:id", authMiddleware, isAdminOrEmployee, async (req, res) => {
    try {
        const job = await Job.findById(req.params.id);
        if (!job) return res.status(404).json({ message: "Job not found" });
        
        // String(): an imported job has no postedBy
        if (!adminCan(req, "jobs.manage") && String(job.postedBy) !== String(req.userId)) {
            return res.status(403).json({ message: "You can only delete your own jobs" });
        }
        
        // Archived, not deleted: the job leaves every list, but it and its applications (and the
        // applicants' resume files) stay for the hiring history
        await archiveJob(req.params.id, req.userId);
        res.json({ message: "Job deleted successfully" });
    } catch (err) {
        res.status(500).json({ error: require("../utils/safeError")(err) });
    }
});

// ==================== PUBLIC JOB ROUTES ====================

// Get all active EXTERNAL jobs with advanced search (General Jobs feed)
router.get("/public/cities", (_req, res) => res.json({ cities: cityChoices }));

router.get("/public/all", async (req, res) => {
    try {
        const { 
            search, department, category, type, locationType, experienceLevel,
            location, minSalary, maxSalary, page = 1, limit = 20
        } = req.query;
        
        const now = new Date();
        let query = {
            active: true,
            reportHold: { $ne: true }, // held after 3 reports on the jobs site (models/JobReport.js)
            applicationDeadline: { $gte: now },
            $or: [
                { batchExpiresAt: { $gte: now } },
                { batchExpiresAt: { $exists: false } }
            ],
        };

        if (req.query.isExternal !== undefined) {
            query.isExternal = req.query.isExternal === 'true';
        }

        const searchClause = searchFilter(search);
        const city = req.query.city;
        const pakistanScope = { $or: [{ citySlug: { $in: CITIES } }, { location: { $regex: 'pakistan|karachi|lahore|islamabad|rawalpindi|faisalabad|multan|peshawar|quetta|sialkot|gujranwala|hyderabad|abbottabad|sargodha|bahawalpur|sukkur|larkana|gujrat|sheikhupura|jhelum|sahiwal|pk|remote', $options: 'i' } }] };
        const clauses = [pakistanScope, searchClause, CITIES.includes(city) ? cityFilter(city) : null].filter(Boolean);
        if (clauses.length) query.$and = clauses;
        if (department) query.department = department;
        if (category) query.category = category;
        if (type && type !== 'All') query.type = type;
        if (locationType) query.locationType = locationType;
        if (experienceLevel) query.experienceLevel = experienceLevel;
        if (typeof location === 'string' && location.trim()) {
            query.$and = query.$and || [];
            query.$and.push({ location: { $regex: escapeRe(location.trim().slice(0, 100)), $options: 'i' } });
        }
        if (minSalary) query.salaryMin = { $gte: parseInt(minSalary) };
        if (maxSalary) query.salaryMax = { $lte: parseInt(maxSalary) };

        Object.assign(query, await require("../services/suspension").ownerNin("postedBy")); // feat/account-suspension
        const skip = (parseInt(page) - 1) * parseInt(limit);
        
        const [jobs, total] = await Promise.all([
            Job.find(query)
                .select("-email") // contact email: employer and admin only
                .sort({ featured: -1, urgent: -1, createdAt: -1, _id: 1 })
                .skip(skip)
                .limit(parseInt(limit)).lean(),
            Job.countDocuments(query)
        ]);

        // Increment view count
        if (jobs.length > 0) {
            await Job.updateMany({ _id: { $in: jobs.map(j => j._id) } }, { $inc: { views: 1 } });
        }

        res.json({
            jobs: jobs.map((job) => ({ ...job, citySlug: job.citySlug ?? citySlugOf(job.location) })),
            total,
            page: parseInt(page),
            totalPages: Math.ceil(total / parseInt(limit)),
            scope: 'pakistan'
        });
    } catch (err) {
        console.error("Error in public/all:", err);
        res.status(500).json({ error: require("../utils/safeError")(err) });
    }
});

// Get single job details
// The job's contact email (Job.email) is never in a public / student reply: only the employer who posted it
// (/my-jobs) and admins (/all) read it. Same for the lists and fallbacks below (.select("-email")).
router.get("/public/job/:id", async (req, res) => {
    try {
        const job = await Job.findById(req.params.id).select("-email");
        if (!job || job.archivedAt || job.pendingVerification || job.reportHold) return res.status(404).json({ message: "Job not found" });

        const now = new Date();
        const isExpired = !job.active || (job.applicationDeadline && new Date(job.applicationDeadline) < now);

        await Job.findByIdAndUpdate(req.params.id, { $inc: { views: 1 } });
        res.json({ ...job.toObject(), isExpired });
    } catch (err) {
        res.status(500).json({ error: require("../utils/safeError")(err) });
    }
});

// Get filter options
router.get("/public/filters", async (req, res) => {
    try {
        const departments = await Job.distinct("department", { active: true });
        const categories = await Job.distinct("category", { active: true });
        const types = await Job.distinct("type", { active: true });
        const locations = await Job.distinct("location", { active: true });
        const locationTypes = await Job.distinct("locationType", { active: true });
        const experienceLevels = await Job.distinct("experienceLevel", { active: true });
        
        res.json({ departments, categories, types, locations, locationTypes, experienceLevels });
    } catch (err) {
        res.status(500).json({ error: require("../utils/safeError")(err) });
    }
});

// ==================== TDC CAREERS FEED ====================
// Get all active TDC internal job openings (isExternal: false)
router.get("/public/tdc", async (req, res) => {
    try {
        const {
            search, department, category, type, locationType, experienceLevel,
            page = 1, limit = 20
        } = req.query;

        // Only TDC internal jobs — never external pipeline jobs
        // Strictly restrict to Pakistan
        let query = {
            active: true,
            reportHold: { $ne: true }, // held after 3 reports on the jobs site
            isExternal: false,
            applicationDeadline: { $gte: new Date() },
        };

        const searchClause = searchFilter(search);
        const city = req.query.city;
        const pakistanScope = { $or: [{ citySlug: { $in: CITIES } }, { location: { $regex: 'pakistan|karachi|lahore|islamabad|rawalpindi|faisalabad|multan|peshawar|quetta|sialkot|gujranwala|hyderabad|abbottabad|sargodha|bahawalpur|sukkur|larkana|gujrat|sheikhupura|jhelum|sahiwal|pk|remote', $options: 'i' } }] };
        const clauses = [pakistanScope, searchClause, CITIES.includes(city) ? cityFilter(city) : null].filter(Boolean);
        if (clauses.length) query.$and = clauses;
        if (department) query.department = department;
        if (category) query.category = category;
        if (type) query.type = type;
        if (locationType) query.locationType = locationType;
        if (experienceLevel) query.experienceLevel = experienceLevel;

        Object.assign(query, await require("../services/suspension").ownerNin("postedBy")); // feat/account-suspension
        const skip = (parseInt(page) - 1) * parseInt(limit);

        const [jobs, total] = await Promise.all([
            Job.find(query)
                .select("-email") // contact email: employer and admin only
                .sort({ featured: -1, urgent: -1, createdAt: -1, _id: 1 })
                .skip(skip)
                .limit(parseInt(limit)).lean(),
            Job.countDocuments(query)
        ]);

        if (jobs.length > 0) {
            await Job.updateMany({ _id: { $in: jobs.map(j => j._id) } }, { $inc: { views: 1 } });
        }

        res.json({
            jobs: jobs.map((job) => ({ ...job, citySlug: job.citySlug ?? citySlugOf(job.location) })),
            total,
            page: parseInt(page),
            totalPages: Math.ceil(total / parseInt(limit))
        });
    } catch (err) {
        console.error('Error in public/tdc:', err);
        res.status(500).json({ error: require("../utils/safeError")(err) });
    }
});

// ==================== APPLICATION ROUTES ====================

// Apply for a job with resume upload to Cloudinary
// ==================== APPLICATION ROUTES ====================

// Apply for a job with resume upload to Cloudinary
// the apply step itself, shared by the app's route below and the jobs site (routes/jobsWeb.routes.js, which signs in with
// its cookie and checks the file first). req.afterApplicationSaved(application), when a caller sets it, runs right after
// the application is saved (the jobs site keeps its resume copy there).
async function applyHandler(req, res) {
    try {
        const { jobId } = req.params;
        const {
            fullName, email, phone, address, city, country, coverLetter, portfolioUrl,
            linkedInUrl, githubUrl, currentCompany, currentPosition,
            yearsOfExperience, expectedSalary, noticePeriod, availableFrom, workAuthorization
        } = req.body || {}; // Express 5: no body = undefined

        const job = await Job.findOne({ _id: jobId, active: true });
        if (!job) return res.status(404).json({ message: "Job not found" });
        // past its deadline: closed (the public list already hides it; the app shows "Closed")
        if (job.applicationDeadline && new Date(job.applicationDeadline).getTime() < Date.now()) {
            return res.status(410).json({ message: "This job is closed: its application deadline has passed", code: "JOB_CLOSED" });
        }

        const existingApplication = await JobApplication.findOne({ jobId, userId: req.userId });
        if (existingApplication) {
            return res.status(400).json({ message: "You have already applied for this position" });
        }

        const applicationData = {
            jobId, 
            userId: req.userId, 
            fullName, 
            email, 
            phone, 
            address: address || "",
            city: city || "",
            country: country || "",
            coverLetter, 
            portfolioUrl: portfolioUrl || "",
            linkedInUrl: linkedInUrl || "",
            githubUrl: githubUrl || "",
            currentCompany: currentCompany || "",
            currentPosition: currentPosition || "",
            yearsOfExperience: parseInt(yearsOfExperience) || 0,
            expectedSalary: expectedSalary || "",
            noticePeriod: noticePeriod || "",
            availableFrom: availableFrom ? new Date(availableFrom) : null,
            workAuthorization: workAuthorization || "Citizen", 
            status: "pending",
        };

        if (req.file) {
            applicationData.resumeUrl = req.file.path.startsWith('http')
                ? req.file.path
                : `${req.protocol}://${req.get('host')}/uploads/resumes/${req.file.filename}`;
            applicationData.resumePublicId = req.file.filename;
            applicationData.resumeFileName = req.file.originalname;
        }

        // P3d (owner #10): "my tdc resume": which resume and template went with it, read from the student's own resume now
        // (never what the app says the template is). A wrong or foreign id is ignored: never a failed application.
        const tdcResumeId = String(req.body?.tdcResumeId || "");
        if (/^[0-9a-f]{24}$/i.test(tdcResumeId)) {
            try {
                const own = await require("../models/Resume").findOne({ _id: tdcResumeId, user: req.userId }).select("template").lean();
                if (own) applicationData.resumeSource = { kind: "tdc_resume", resumeId: own._id, templateId: require("../utils/resumeRender").templateOf(own.template).id, at: new Date() };
            } catch (e) { console.warn("[apply] resume snapshot skipped:", e.message); }
        }
        const application = new JobApplication(applicationData);
        await application.save();
        if (typeof req.afterApplicationSaved === "function") await req.afterApplicationSaved(application);
        await careerLegacy.recordApplied(application._id); // FLAG_CAREER_TIMELINE pilot only
        await Job.findByIdAndUpdate(jobId, { $inc: { totalApplications: 1 } });

        // Log apply interaction
        try {
            const JobInteraction = require('../models/JobInteraction');
            await JobInteraction.findOneAndUpdate(
                { userId: req.userId, jobId, interactionType: 'apply' },
                { userId: req.userId, jobId, interactionType: 'apply', createdAt: new Date() },
                { upsert: true }
            );
        } catch (interErr) {
            console.error('Error logging apply interaction:', interErr.message);
        }

        // ✅ FIX: Send notification to job poster ONLY
        if (job.postedBy) {
            await Notification.create({
                recipient: job.postedBy, // Only the job poster gets this notification
                title: "New Job Application! 🎯",
                description: `${fullName} applied for ${job.title}`,
                type: "Job Application",
                icon: "briefcase",
                metadata: { 
                    jobId: job._id, 
                    applicationId: application._id,
                    applicantName: fullName
                }
            });
        }

        // ✅ FIX: Send confirmation to applicant ONLY
        await Notification.create({
            recipient: req.userId, // Only the applicant gets this notification
            title: "Application Submitted! ✅",
            description: `Your application for "${job.title}" has been submitted successfully.`,
            type: "Application Status",
            icon: "checkmark-circle",
            metadata: { 
                jobId: job._id, 
                applicationId: application._id,
                status: "pending"
            }
        });
try {
  await track(req.userId, 'job_applied', {
    meta: { jobId, applicationId: application._id.toString() },
    dedupeKey: `job_apply:${req.userId}:${jobId}`,
  });
} catch (e) {
  console.error('[engagement] job_applied hook failed:', e.message);
}
        res.status(201).json({ 
            message: "Application submitted successfully", 
            application 
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: require("../utils/safeError")(err) });
    }
}
router.post("/apply/:jobId", authMiddleware, uploadResume.single('resume'), applyHandler);
router.applyHandler = applyHandler; // the jobs site (routes/jobsWeb.routes.js)

// Update application status
router.patch("/application/:id/status", authMiddleware, async (req, res) => {
    try {
        const { status, notes, interviewDate, interviewNotes, rating } = req.body || {}; // Express 5: no body = undefined
        const application = await JobApplication.findById(req.params.id).populate('jobId');
        
        if (!application) return res.status(404).json({ message: "Application not found" });
        
        const job = await Job.findById(application.jobId?._id);
        if (!job) return res.status(404).json({ message: "Job not found" });
        if (!ownsJob(req, job)) {
            return res.status(403).json({ message: "Only the job poster can update application status" });
        }
        // FLAG_CAREER_TIMELINE: a pilot application changes through its timeline ("hired" only on a verified hire)
        if (careerLegacy.managed(job, application)) {
            const r = await careerLegacy.statusChange({ applicationId: application._id, actorId: req.userId, status, note: notes });
            if (!r.ok) return res.status(r.status).json({ message: r.message, code: r.code });
            return res.json({ message: "Application status updated", application: await JobApplication.findById(application._id) });
        }
        
        application.status = status;
        if (notes) application.notes = notes;
        if (interviewDate) application.interviewDate = new Date(interviewDate);
        if (interviewNotes) application.interviewNotes = interviewNotes;
        if (rating) application.rating = rating;
        application.reviewedAt = Date.now();
        application.lastUpdated = Date.now();
        
        await application.save();
        
        let statusMessage = "";
        let icon = "information-circle";
        switch(status) {
            case "shortlisted":
                statusMessage = "Congratulations! You've been shortlisted. We'll contact you soon for an interview.";
                icon = "trophy";
                break;
            case "interview":
                statusMessage = `Interview scheduled for ${new Date(interviewDate).toLocaleDateString()}. ${interviewNotes || "Please check your email for details."}`;
                icon = "calendar";
                break;
            case "rejected":
                statusMessage = "Thank you for your interest. We've decided to move forward with other candidates.";
                icon = "alert-circle";
                break;
            case "hired":
                statusMessage = "Congratulations! Welcome to the team! HR will contact you with onboarding details.";
                icon = "checkmark-circle";
                break;
            default:
                statusMessage = `Your application status has been updated to ${status}`;
        }
        
        // ✅ FIX: Only send notification to the applicant
        await Notification.create({
            recipient: application.userId, // Only the applicant gets this notification
            title: `Application Update - ${application.jobId.title}`,
            description: statusMessage,
            type: "Application Status",
            icon: icon,
            metadata: { 
                jobId: job._id, 
                applicationId: application._id,
                status: status,
                previousStatus: application.status
            }
        });
        
        res.json({ message: "Application status updated", application });
    } catch (err) {
        res.status(500).json({ error: require("../utils/safeError")(err) });
    }
});

// Get my applications
router.get("/my-applications", authMiddleware, async (req, res) => {
    try {
        const applications = await JobApplication.find({ userId: req.userId })
            .populate('jobId', 'title department location type salary companyName companyLogo')
            .sort({ appliedAt: -1 });
        res.json(applications);
    } catch (err) {
        res.status(500).json({ error: require("../utils/safeError")(err) });
    }
});

// Get resume download URL from Cloudinary
router.get("/resume/:applicationId", authMiddleware, async (req, res) => {
    try {
        const application = await JobApplication.findById(req.params.applicationId);
        if (!application) return res.status(404).json({ message: "Application not found" });
        
        const job = await Job.findById(application.jobId);
        if (!ownsJob(req, job) && application.userId.toString() !== req.userId) {
            return res.status(403).json({ message: "Access denied" });
        }
        
        if (!application.resumeUrl) return res.status(404).json({ message: "No resume uploaded" });
        
        // Return the Cloudinary URL
        res.json({ resumeUrl: application.resumeUrl, fileName: application.resumeFileName });
    } catch (err) {
        res.status(500).json({ error: require("../utils/safeError")(err) });
    }
});

// Get applications for a job
router.get("/job/:jobId/applications", authMiddleware, async (req, res) => {
    try {
        const job = await Job.findById(req.params.jobId);
        if (!job) return res.status(404).json({ message: "Job not found" });
        
        if (!ownsJob(req, job)) {
            return res.status(403).json({ message: "Access denied" });
        }
        
        const applications = await JobApplication.find({ jobId: req.params.jobId })
            .populate('userId', 'name email profileImage')
            .sort({ appliedAt: -1 });
        
        res.json(applications);
    } catch (err) {
        res.status(500).json({ error: require("../utils/safeError")(err) });
    }
});

// (PATCH /application/:id/status is defined once, above)

// ==================== INTERVIEW MANAGEMENT ROUTES ====================

// Get all interviews (Admin/Employer)
router.get("/interviews/all", authMiddleware, async (req, res) => {
    try {
        let query = {};
        
        // If not admin, only show interviews for their jobs
        if (!adminCan(req, "hiring.manage")) {
            const myJobs = await Job.find({ postedBy: req.userId }).select('_id');
            const jobIds = myJobs.map(job => job._id);
            query = { jobId: { $in: jobIds } };
        }
        
        const interviews = await JobApplication.find({ 
            ...query, 
            interviewDate: { $exists: true, $ne: null }
        })
        .populate('jobId', 'title department location companyName')
        .sort({ interviewDate: 1 });
        
        res.json(interviews);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: require("../utils/safeError")(err) });
    }
});

// Get upcoming interviews
router.get("/interviews/upcoming", authMiddleware, async (req, res) => {
    try {
        let query = { 
            interviewDate: { $gte: new Date(), $exists: true, $ne: null }
        };
        
        // If not admin, only show interviews for their jobs
        if (!adminCan(req, "hiring.manage")) {
            const myJobs = await Job.find({ postedBy: req.userId }).select('_id');
            const jobIds = myJobs.map(job => job._id);
            query.jobId = { $in: jobIds };
        }
        
        const classic = await JobApplication.find(query)
            .populate('jobId', 'title department location companyName')
            .sort({ interviewDate: 1 })
            .limit(10)
            .lean();
        // the hiring timeline's interviews (invited, accepted, new time asked), in the same shape
        const CareerInterview = require('../models/CareerInterview');
        const tq = { active: true, startsAt: { $gte: new Date() }, status: { $in: ["invited", "accepted", "reschedule_requested"] } };
        if (!adminCan(req, "hiring.manage")) tq.employer = req.userId;
        const timeline = await CareerInterview.find(tq).sort({ startsAt: 1 }).limit(10).lean();
        const tApps = new Map((await JobApplication.find({ _id: { $in: timeline.map((i) => i.application) } }).select("fullName jobId").populate('jobId', 'title department location companyName').lean()).map((a) => [String(a._id), a]));
        const fromTimeline = timeline.map((i) => {
            const a = tApps.get(String(i.application)) || {};
            return { _id: a._id || i.application, applicationId: String(i.application), interviewId: String(i._id), fullName: a.fullName || "", jobId: a.jobId || null, interviewDate: i.startsAt, meetingLink: i.mode === "online" ? i.meetingLink : "", location: i.mode === "in-person" ? i.location : "", mode: i.mode, interviewStatus: i.status, source: "timeline" };
        });
        // once each: an application with a timeline interview shows that one
        const seen = new Set(fromTimeline.map((x) => x.applicationId));
        const merged = [...fromTimeline, ...classic.filter((c) => !seen.has(String(c._id))).map((c) => ({ ...c, applicationId: String(c._id), source: "classic" }))]
            .sort((a, b) => new Date(a.interviewDate) - new Date(b.interviewDate))
            .slice(0, 10);
        res.json(merged);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: require("../utils/safeError")(err) });
    }
});

// Schedule an interview
router.post("/interviews/schedule", authMiddleware, async (req, res) => {
    try {
        const { applicationId, interviewDate, interviewNotes, meetingLink } = req.body || {}; // Express 5: no body = undefined
        
        if (!applicationId || !interviewDate) {
            return res.status(400).json({ message: "Application ID and interview date are required" });
        }
        
        const application = await JobApplication.findById(applicationId).populate('jobId');
        if (!application) {
            return res.status(404).json({ message: "Application not found" });
        }
        
        // Check permission
        const job = await Job.findById(application.jobId?._id);
        if (!job) return res.status(404).json({ message: "Job not found" });
        if (!ownsJob(req, job)) {
            return res.status(403).json({ message: "You don't have permission to schedule interviews for this job" });
        }
        // FLAG_CAREER_TIMELINE: pilot applications use the new interview scheduler (/api/career)
        if (careerLegacy.managed(job, application)) return res.status(409).json(careerLegacy.interviewRefusal);
        
        // Update application with interview details
        application.interviewDate = new Date(interviewDate);
        application.interviewNotes = interviewNotes || "";
        application.status = "interview";
        application.lastUpdated = Date.now();
        
        // Add meeting link if provided
        if (meetingLink) {
            application.meetingLink = meetingLink;
        }
        
        await application.save();
        
        // Send notification to candidate
        await Notification.create({
            recipient: application.userId,
            title: "Interview Scheduled! 🎯",
            description: `Your interview for ${application.jobId.title} has been scheduled for ${new Date(interviewDate).toLocaleString()}. ${interviewNotes || "Please check your email for details."}`,
            type: "Interview",
            icon: "calendar",
            metadata: { 
                jobId: application.jobId._id, 
                applicationId: application._id,
                interviewDate: interviewDate
            }
        });
        
        res.json({ 
            message: "Interview scheduled successfully", 
            application 
        });
    } catch (err) {
        console.error("Error scheduling interview:", err);
        res.status(500).json({ error: require("../utils/safeError")(err) });
    }
});

// Reschedule an interview
router.put("/interviews/reschedule/:id", authMiddleware, async (req, res) => {
    try {
        const { interviewDate, interviewNotes, meetingLink } = req.body || {}; // Express 5: no body = undefined
        const application = await JobApplication.findById(req.params.id).populate('jobId');
        
        if (!application) {
            return res.status(404).json({ message: "Application not found" });
        }
        
        if (!interviewDate) {
            return res.status(400).json({ message: "Interview date is required" });
        }
        
        // Check permission
        const job = await Job.findById(application.jobId?._id);
        if (!job) return res.status(404).json({ message: "Job not found" });
        if (!ownsJob(req, job)) {
            return res.status(403).json({ message: "You don't have permission to reschedule this interview" });
        }
        // FLAG_CAREER_TIMELINE: pilot applications use the new interview scheduler (/api/career)
        if (careerLegacy.managed(job, application)) return res.status(409).json(careerLegacy.interviewRefusal);
        
        application.interviewDate = new Date(interviewDate);
        if (interviewNotes) application.interviewNotes = interviewNotes;
        if (meetingLink) application.meetingLink = meetingLink;
        application.lastUpdated = Date.now();
        
        await application.save();
        
        // Send notification about reschedule
        await Notification.create({
            recipient: application.userId,
            title: "Interview Rescheduled 🔄",
            description: `Your interview for ${application.jobId.title} has been rescheduled to ${new Date(interviewDate).toLocaleString()}.`,
            type: "Interview",
            icon: "calendar",
            metadata: { 
                jobId: application.jobId._id, 
                applicationId: application._id,
                interviewDate: interviewDate
            }
        });
        
        res.json({ 
            message: "Interview rescheduled successfully", 
            application 
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: require("../utils/safeError")(err) });
    }
});

// Cancel an interview
router.delete("/interviews/cancel/:id", authMiddleware, async (req, res) => {
    try {
        const application = await JobApplication.findById(req.params.id).populate('jobId');
        
        if (!application) {
            return res.status(404).json({ message: "Application not found" });
        }
        
        // Check permission
        const job = await Job.findById(application.jobId?._id);
        if (!job) return res.status(404).json({ message: "Job not found" });
        if (!ownsJob(req, job)) {
            return res.status(403).json({ message: "You don't have permission to cancel this interview" });
        }
        // FLAG_CAREER_TIMELINE: pilot applications use the new interview scheduler (/api/career)
        if (careerLegacy.managed(job, application)) return res.status(409).json(careerLegacy.interviewRefusal);
        
        const oldInterviewDate = application.interviewDate;
        
        // Remove interview details
        application.interviewDate = null;
        application.interviewNotes = "";
        application.status = "reviewed";
        application.lastUpdated = Date.now();
        
        await application.save();
        
        // Send notification about cancellation
        await Notification.create({
            recipient: application.userId,
            title: "Interview Cancelled ❌",
            description: `Your interview for ${application.jobId.title} scheduled for ${oldInterviewDate ? new Date(oldInterviewDate).toLocaleString() : "the scheduled time"} has been cancelled.`,
            type: "Interview",
            icon: "alert-circle",
            // the app opens this job (JobDetails) from the push / notification
            metadata: { jobId: application.jobId?._id || application.jobId, applicationId: application._id }
        });
        
        res.json({ message: "Interview cancelled successfully" });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: require("../utils/safeError")(err) });
    }
});

// Mark interview as completed
router.patch("/interviews/complete/:id", authMiddleware, async (req, res) => {
    try {
        const { feedback, rating } = req.body || {}; // Express 5: no body = undefined
        const application = await JobApplication.findById(req.params.id).populate('jobId');
        
        if (!application) {
            return res.status(404).json({ message: "Application not found" });
        }
        
        // Check permission
        const job = await Job.findById(application.jobId?._id);
        if (!job) return res.status(404).json({ message: "Job not found" });
        if (!ownsJob(req, job)) {
            return res.status(403).json({ message: "You don't have permission to complete this interview" });
        }
        // FLAG_CAREER_TIMELINE: pilot applications use the new interview scheduler (/api/career)
        if (careerLegacy.managed(job, application)) return res.status(409).json(careerLegacy.interviewRefusal);
        
        application.interviewNotes = feedback || application.interviewNotes;
        if (rating) application.rating = rating;
        application.status = "reviewed";
        application.lastUpdated = Date.now();
        
        await application.save();
        
        res.json({ message: "Interview marked as completed", application });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: require("../utils/safeError")(err) });
    }
});

// ==================== CANDIDATE MANAGEMENT ROUTES ====================

// Get all candidates with filters
router.get("/candidates/all", authMiddleware, async (req, res) => {
    try {
        const { status, jobId, search, sort, page } = req.query;
        const paginated = page !== undefined;
        const limit = Math.min(paginated ? 100 : 1000, Math.max(1, parseInt(req.query.limit, 10) || 50));
        const requestedPage = Math.max(1, parseInt(page, 10) || 1);
        if (jobId !== undefined && (typeof jobId !== "string" || !mongoose.Types.ObjectId.isValid(jobId))) {
            return res.status(400).json({ message: "Invalid job filter" });
        }

        const canReadAll = adminCan(req, "hiring.manage");
        const jobScope = canReadAll ? {} : { postedBy: req.userId };
        if (jobId) jobScope._id = jobId;
        const searchTerm = typeof search === "string" ? search.trim().slice(0, 120) : "";
        const restrictJobs = !canReadAll || !!jobId;
        const jobs = restrictJobs || searchTerm ? await Job.find(jobScope).select("_id title").lean() : [];
        const scope = restrictJobs ? { jobId: { $in: jobs.map(job => job._id) } } : {};
        const query = { ...scope };
        if (typeof status === "string" && status !== "all") query.status = status;
        if (searchTerm) {
            const pattern = new RegExp(searchTerm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
            query.$or = [
                { fullName: pattern },
                { email: pattern },
                { phone: pattern },
                { jobId: { $in: jobs.filter(job => pattern.test(job.title)).map(job => job._id) } },
            ];
        }

        const order = new Map([
            ["oldest", { appliedAt: 1, _id: 1 }],
            ["name", { fullName: 1, _id: 1 }],
            ["experience", { yearsOfExperience: -1, _id: -1 }],
        ]).get(sort) || { appliedAt: -1, _id: -1 };
        const list = JobApplication.find(query)
            .populate("jobId", "title department location companyName salary")
            .sort(order)
            .limit(limit);
        if (!paginated) return res.json(await list);

        const [total, groups] = await Promise.all([
            JobApplication.countDocuments(query),
            JobApplication.aggregate([{ $match: scope }, { $group: { _id: "$status", count: { $sum: 1 } } }]),
        ]);
        const totalPages = Math.max(1, Math.ceil(total / limit));
        const currentPage = Math.min(requestedPage, totalPages);
        const candidates = await list.skip((currentPage - 1) * limit);
        const counts = Object.fromEntries(groups.map(group => [group._id, group.count]));
        counts.total = groups.reduce((sum, group) => sum + group.count, 0);
        res.json({ candidates, total, page: currentPage, totalPages, counts });
    } catch (err) {
        console.error("Error fetching candidates:", err);
        res.status(500).json({ error: require("../utils/safeError")(err) });
    }
});

// Bulk update candidate statuses
router.patch("/candidates/bulk-status", authMiddleware, async (req, res) => {
    try {
        const { candidateIds, status, notes } = req.body || {}; // Express 5: no body = undefined
        
        if (!candidateIds || !candidateIds.length) {
            return res.status(400).json({ message: "No candidates selected" });
        }
        
        const applications = await JobApplication.find({ _id: { $in: candidateIds } }).populate('jobId');
        
        // Check permissions for each application
        const pilot = new Set(); // FLAG_CAREER_TIMELINE applications: through their timelines
        for (const app of applications) {
            const job = await Job.findById(app.jobId?._id);
            if (!job) return res.status(404).json({ message: `The job of candidate ${app.fullName} no longer exists` });
            if (!ownsJob(req, job)) {
                return res.status(403).json({ message: `You don't have permission to update candidate ${app.fullName}` });
            }
            if (careerLegacy.managed(job, app)) pilot.add(String(app._id));
        }
        for (const id of pilot) {
            const r = await careerLegacy.statusChange({ applicationId: id, actorId: req.userId, status, note: notes });
            if (!r.ok) return res.status(r.status).json({ message: r.message, code: r.code });
        }
        const others = applications.filter((a) => !pilot.has(String(a._id)));
        
        // Update all applications
        await JobApplication.updateMany(
            { _id: { $in: others.map((a) => a._id) } },
            {
                status: status, 
                notes: notes || "",
                reviewedAt: Date.now(),
                lastUpdated: Date.now()
            }
        );
        
        // Send notifications to candidates (pilot ones are notified by the timeline)
        for (const app of others) {
            let statusMessage = "";
            switch(status) {
                case "shortlisted":
                    statusMessage = "Congratulations! You've been shortlisted for the position.";
                    break;
                case "rejected":
                    statusMessage = "Thank you for your interest. After careful review, we've decided to move forward with other candidates.";
                    break;
                case "hired":
                    statusMessage = "Congratulations! You've been selected for the position. HR will contact you soon.";
                    break;
                default:
                    statusMessage = `Your application status has been updated to ${status}`;
            }
            
            await Notification.create({
                recipient: app.userId,
                title: `Application Status Update - ${app.jobId.title}`,
                description: statusMessage,
                type: "Application Status",
                icon: status === "shortlisted" ? "trophy" : "information-circle",
                // the app opens this job (JobDetails) from the push / notification
                metadata: { jobId: app.jobId?._id || app.jobId, applicationId: app._id }
            });
        }
        
        res.json({ message: `${applications.length} candidates updated successfully` });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: require("../utils/safeError")(err) });
    }
});

// Export candidates data
router.get("/candidates/export", authMiddleware, async (req, res) => {
    try {
        let query = {};
        
        if (!adminCan(req, "hiring.manage")) {
            const myJobs = await Job.find({ postedBy: req.userId }).select('_id');
            const jobIds = myJobs.map(job => job._id);
            query.jobId = { $in: jobIds };
        }
        
        const candidates = await JobApplication.find(query)
            .populate('jobId', 'title department location')
            .sort({ appliedAt: -1 });
        
        // Format for CSV export
        const exportData = candidates.map(c => ({
            'Full Name': c.fullName,
            'Email': c.email,
            'Phone': c.phone,
            'Position': c.jobId?.title,
            'Department': c.jobId?.department,
            'Experience': c.yearsOfExperience,
            'Current Company': c.currentCompany,
            'Status': c.status,
            'Applied Date': new Date(c.appliedAt).toLocaleDateString(),
            'Cover Letter': c.coverLetter?.substring(0, 100)
        }));
        
        res.json(exportData);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: require("../utils/safeError")(err) });
    }
});

// Get single candidate details
router.get("/candidates/:id", authMiddleware, async (req, res) => {
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(404).json({ message: "Candidate not found" });
        const candidate = await JobApplication.findById(req.params.id)
            .populate('jobId', 'title department location companyName salary description requirements');

        if (!candidate) {
            return res.status(404).json({ message: "Candidate not found" });
        }

        // Check permission
        const job = await Job.findById(candidate.jobId?._id);
        if (!ownsJob(req, job) && candidate.userId.toString() !== req.userId) {
            return res.status(403).json({ message: "Access denied" });
        }

        res.json(candidate);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: require("../utils/safeError")(err) });
    }
});

// ==================== STATISTICS ROUTE ====================

// Get statistics - FIXED duplicate route issue
router.get("/stats", authMiddleware, async (req, res) => {
    try {
        let query = {};
        
        // If not admin, only show stats for their jobs
        if (!adminCan(req, "hiring.manage")) {
            const myJobs = await Job.find({ postedBy: req.userId }).select('_id');
            const jobIds = myJobs.map(job => job._id);
            query = { jobId: { $in: jobIds } };
        }
        
        // jobs (not deleted): live = active and not past its deadline; closed = past its deadline or closed by the
        // expiry job; pending = waiting for company verification
        const mine = adminCan(req, "hiring.manage") ? { archivedAt: null } : { postedBy: req.userId, archivedAt: null };
        const nowStats = new Date();
        const totalJobs = await Job.countDocuments(mine);
        const activeJobs = await Job.countDocuments({ ...mine, active: true, $or: [{ applicationDeadline: null }, { applicationDeadline: { $gte: nowStats } }] });
        const closedJobs = await Job.countDocuments({ ...mine, pendingVerification: { $ne: true }, $or: [{ closedAt: { $ne: null }, active: false }, { applicationDeadline: { $lt: nowStats } }] });
        const pendingJobs = await Job.countDocuments({ ...mine, pendingVerification: true });
        const totalApplications = await JobApplication.countDocuments(query);
        const pendingApplications = await JobApplication.countDocuments({ ...query, status: "pending" });
        const shortlistedApplications = await JobApplication.countDocuments({ ...query, status: "shortlisted" });
        const hiredApplications = await JobApplication.countDocuments({ ...query, status: "hired" });
        
        // Get total interviews (applications with interview date)
        const totalInterviews = await JobApplication.countDocuments({ 
            ...query, 
            interviewDate: { $exists: true, $ne: null } 
        });
        
        // Get upcoming interviews (future interviews)
        const upcomingInterviews = await JobApplication.countDocuments({ 
            ...query, 
            interviewDate: { $gte: new Date(), $exists: true, $ne: null } 
        });
        
        const last7Days = [];
        for (let i = 6; i >= 0; i--) {
            const date = new Date();
            date.setDate(date.getDate() - i);
            date.setHours(0, 0, 0, 0);
            const nextDate = new Date(date);
            nextDate.setDate(nextDate.getDate() + 1);
            
            const count = await JobApplication.countDocuments({
                ...query,
                appliedAt: { $gte: date, $lt: nextDate }
            });
            
            last7Days.push({ date: date.toLocaleDateString('en-US', { weekday: 'short' }), count });
        }
        
        const jobsByDepartment = adminCan(req, "hiring.manage") 
            ? await Job.aggregate([{ $group: { _id: "$department", count: { $sum: 1 } } }])
            : await Job.aggregate([{ $match: { postedBy: req.user._id } }, { $group: { _id: "$department", count: { $sum: 1 } } }]);
        
        res.json({
            totalJobs, 
            activeJobs,
            closedJobs,
            pendingJobs,
            totalApplications, 
            pendingApplications,
            shortlistedApplications, 
            hiredApplications,
            totalInterviews,
            upcomingInterviews,
            weeklyApplications: last7Days,
            jobsByDepartment, 
            userRole: req.user.role
        });
    } catch (err) {
        console.error("Stats error:", err);
        res.status(500).json({ error: require("../utils/safeError")(err) });
    }
});


// Helper function
function getStatusColor(status) {
    const colors = {
        pending: "#f59e0b",
        reviewed: "#3b82f6",
        shortlisted: "#10b981",
        interview: "#8b5cf6",
        rejected: "#ef4444",
        hired: "#059669"
    };
    return colors[status] || "#6b7280";
}

// routes/job.routes.js - Add these routes to your existing job routes

// ==================== RESUME-BASED JOB RECOMMENDATIONS ====================

// Get job recommendations based on user's primary resume (hybrid AI engine)
router.get("/recommendations", authMiddleware, async (req, res) => {
  const startTime = Date.now();
  try {
    const { limit = 10, page = 1 } = req.query;
    console.log(`[${new Date().toISOString()}] 🔍 Fetching job recommendations for user: ${req.userId}`);

    const Resume = require('../models/Resume');
    // Use isPrimary first, fallback to most recent
    let resume = await Resume.findOne({ user: req.userId, isPrimary: true });
    if (!resume) resume = await Resume.findOne({ user: req.userId }).sort({ updatedAt: -1 });

    if (!resume) {
      console.log(`[${new Date().toISOString()}] ℹ️ No resume found for user: ${req.userId}. Falling back to featured jobs.`);
      // Fallback: featured external internships only, strictly Pakistan
      const featuredJobs = await Job.find({ active: true, type: 'Internship', featured: true, isExternal: true, location: { $regex: 'pakistan|karachi|lahore|islamabad|rawalpindi|faisalabad|multan|peshawar|quetta|sialkot|gujranwala|hyderabad|abbottabad|sargodha|bahawalpur|sukkur|larkana|gujrat|sheikhupura|jhelum|sahiwal|pk|remote', $options: 'i' } }).select("-email")
        .sort({ createdAt: -1 }).limit(parseInt(limit));
      
      console.log(`[${new Date().toISOString()}] 🚀 Sent ${featuredJobs.length} fallback featured jobs in ${Date.now() - startTime}ms`);
      return res.json({
        recommendations: featuredJobs.map(j => ({
          ...j.toObject(), matchPercentage: 50, isRecommended: false, matchReasons: ['Featured job']
        })),
        total: featuredJobs.length,
        hasResume: false,
        engine: 'featured_fallback',
        message: 'Create a resume to get personalized recommendations'
      });
    }

    console.log(`[${new Date().toISOString()}] 📄 User resume found (ID: ${resume._id}). Calculating hybrid recommendations...`);
    const startIndex = (parseInt(page) - 1) * parseInt(limit);
    
    // students with FLAG_CAREER_MATCHING: the skill-evidence matcher (services/career/recommendations.js), same reply
    if (await require("../services/career/recommendations").isPilotStudent(req.userId)) {
      const r = await require("../services/career/recommendations").recommend(req.userId, { resumeId: resume._id, limit: 0, isExternal: true });
      return res.json({ recommendations: r.recommendations.slice(startIndex, startIndex + parseInt(limit)), total: r.recommendations.length, page: parseInt(page), totalPages: Math.ceil(r.recommendations.length / parseInt(limit)), hasResume: true, engine: "skill-evidence-1", isEnriched: false });
    }
    const recsStart = Date.now();
    const allRecs = await getHybridRecommendations(resume._id.toString(), req.userId, {
      limit: startIndex + parseInt(limit) + 10,  // fetch a bit extra for pagination
      isExternal: true  // General Jobs recommendations: external jobs only
    });
    console.log(`[${new Date().toISOString()}] 🟢 Hybrid recommendations computed: found ${allRecs.length} total candidates in ${Date.now() - recsStart}ms`);

    const result = {
      recommendations: allRecs.slice(startIndex, startIndex + parseInt(limit)),
      total: allRecs.length,
      page: parseInt(page),
      totalPages: Math.ceil(allRecs.length / parseInt(limit)),
      hasResume: true,
      engine: resume.careerProfile?.isEnriched ? 'hybrid_vector' : 'hybrid_skill',
      isEnriched: !!resume.careerProfile?.isEnriched
    };

    console.log(`[${new Date().toISOString()}] 🚀 Recommendations response sent. Total request duration: ${Date.now() - startTime}ms`);
    res.json(result);
  } catch (error) {
    console.error(`[${new Date().toISOString()}] ❌ Recommendations error after ${Date.now() - startTime}ms:`, error);
    res.status(500).json({ error: require("../utils/safeError")(error), recommendations: [], message: 'Failed to get recommendations' });
  }
});

// (registered before /recommendations/:resumeId, which would otherwise take "top" as a resume id)
// Get top recommended jobs for dashboard (hybrid AI engine)
router.get("/recommendations/top", authMiddleware, async (req, res) => {
  try {
    const { limit = 5 } = req.query;

    const Resume = require('../models/Resume');
    let resume = await Resume.findOne({ user: req.userId, isPrimary: true });
    if (!resume) resume = await Resume.findOne({ user: req.userId }).sort({ updatedAt: -1 });

    if (!resume) {
      const featuredJobs = await Job.find({ active: true, type: 'Internship', featured: true, location: { $regex: 'pakistan|karachi|lahore|islamabad|rawalpindi|faisalabad|multan|peshawar|quetta|sialkot|gujranwala|hyderabad|abbottabad|sargodha|bahawalpur|sukkur|larkana|gujrat|sheikhupura|jhelum|sahiwal|pk|remote', $options: 'i' } }).select("-email")
        .limit(parseInt(limit)).sort({ createdAt: -1 });
      return res.json({
        recommendations: featuredJobs.map(j => ({ ...j.toObject(), matchPercentage: 50, isRecommended: false })),
        total: featuredJobs.length,
        hasResume: false
      });
    }

    // students with FLAG_CAREER_MATCHING: the skill-evidence matcher, same reply
    if (await require("../services/career/recommendations").isPilotStudent(req.userId)) {
      const r = await require("../services/career/recommendations").recommend(req.userId, { resumeId: resume._id, limit: parseInt(limit) });
      return res.json({ recommendations: r.recommendations, total: r.recommendations.length, hasResume: true, engine: "skill-evidence-1" });
    }
    const recs = await getHybridRecommendations(resume._id.toString(), req.userId, { limit: parseInt(limit) });
    res.json({
      recommendations: recs,
      total: recs.length,
      hasResume: true,
      engine: resume.careerProfile?.isEnriched ? 'hybrid_vector' : 'hybrid_skill'
    });
  } catch (error) {
    console.error('Top recommendations error:', error);
    res.status(500).json({ error: require("../utils/safeError")(error) });
  }
});

// Get recommendations for a specific resume (hybrid AI engine)
router.get("/recommendations/:resumeId", authMiddleware, async (req, res) => {
  try {
    const { resumeId } = req.params;
    const { limit = 10, page = 1 } = req.query;
    const cityInput = typeof req.query.city === "string" ? req.query.city.trim().slice(0, 80) : "";
    const city = citySlugOf(cityInput);

    const Resume = require('../models/Resume');
    const resume = await Resume.findOne({ _id: resumeId, user: req.userId }).select('_id careerProfile');
    if (!resume) {
      return res.status(404).json({ recommendations: [], message: 'Resume not found' });
    }

    if (cityInput && !city) return res.json({ recommendations: [], total: 0, page: 1, totalPages: 0 });

    const startIndex = (parseInt(page) - 1) * parseInt(limit);
    // students with FLAG_CAREER_MATCHING: the skill-evidence matcher, same reply
    if (await require("../services/career/recommendations").isPilotStudent(req.userId)) {
      const r = await require("../services/career/recommendations").recommend(req.userId, { resumeId, limit: 0, city });
      return res.json({ recommendations: r.recommendations.slice(startIndex, startIndex + parseInt(limit)), total: r.recommendations.length, page: parseInt(page), totalPages: Math.ceil(r.recommendations.length / parseInt(limit)), engine: "skill-evidence-1", isEnriched: false });
    }
    const allRecs = await getHybridRecommendations(resumeId, req.userId, {
      limit: startIndex + parseInt(limit) + 10,
      city
    });

    res.json({
      recommendations: allRecs.slice(startIndex, startIndex + parseInt(limit)),
      total: allRecs.length,
      page: parseInt(page),
      totalPages: Math.ceil(allRecs.length / parseInt(limit)),
      engine: resume.careerProfile?.isEnriched ? 'hybrid_vector' : 'hybrid_skill',
      isEnriched: !!resume.careerProfile?.isEnriched
    });
  } catch (error) {
    console.error('Recommendations error:', error);
    res.status(500).json({ error: require("../utils/safeError")(error), recommendations: [], message: 'Failed to get recommendations' });
  }
});


// ==================== PERSONALISED JOB FEED ====================

// GET /api/jobs/feed
// Full personalised job feed: primary resume hybrid recommendations + filters
router.get('/feed', authMiddleware, async (req, res) => {
  try {
    const { limit = 20, page = 1, type, locationType, experienceLevel, category, department, search } = req.query;
    const Resume = require('../models/Resume');

    let resume = await Resume.findOne({ user: req.userId, isPrimary: true });
    if (!resume) resume = await Resume.findOne({ user: req.userId }).sort({ updatedAt: -1 });

    if (!resume) {
      // No resume: return quality-sorted active jobs with basic filters, strictly Pakistan
      const baseQuery = { active: true, type: 'Internship', applicationDeadline: { $gte: new Date() }, location: { $regex: 'pakistan|karachi|lahore|islamabad|rawalpindi|faisalabad|multan|peshawar|quetta|sialkot|gujranwala|hyderabad|abbottabad|sargodha|bahawalpur|sukkur|larkana|gujrat|sheikhupura|jhelum|sahiwal|pk|remote', $options: 'i' } };
      if (locationType)   baseQuery.locationType = locationType;
      if (experienceLevel) baseQuery.experienceLevel = experienceLevel;

      const jobs = await Job.find(baseQuery)
        .select("-email") // contact email: employer and admin only
        .sort({ featured: -1, urgent: -1, createdAt: -1 })
        .skip((parseInt(page) - 1) * parseInt(limit))
        .limit(parseInt(limit))
        .lean();

      const total = await Job.countDocuments(baseQuery);
      return res.json({
        jobs: jobs.map(j => ({ ...j, matchPercentage: 50, isRecommended: false })),
        total,
        page: parseInt(page),
        totalPages: Math.ceil(total / parseInt(limit)),
        hasResume: false,
        engine: 'featured_fallback'
      });
    }

    // With resume: use hybrid engine (students with FLAG_CAREER_MATCHING: every open job in skill-evidence order,
    // highest estimate first, nothing hidden; the same filters and paging below)
    const pageNum = parseInt(page);
    const pageSize = parseInt(limit);
    const pilotFeed = await require("../services/career/recommendations").isPilotStudent(req.userId);
    const allRecs = pilotFeed
      ? (await require("../services/career/recommendations").recommend(req.userId, { resumeId: resume._id, limit: 0, all: true })).recommendations
      : await getHybridRecommendations(resume._id.toString(), req.userId, {
      limit: pageNum * pageSize + 20
    });

    // Apply optional client-side filters on top of recommendations
    let filtered = allRecs;
    if (locationType)    filtered = filtered.filter(j => j.locationType === locationType);
    if (experienceLevel) filtered = filtered.filter(j => j.experienceLevel === experienceLevel);
    if (category)        filtered = filtered.filter(j => j.category === category);
    if (department)      filtered = filtered.filter(j => j.department === department);
    if (search) {
      const searchRegex = new RegExp(search, 'i');
      filtered = filtered.filter(j => 
        searchRegex.test(j.title) || 
        searchRegex.test(j.companyName) || 
        searchRegex.test(j.department) || 
        searchRegex.test(j.category) || 
        (j.skills && j.skills.some(s => searchRegex.test(s)))
      );
    }

    const startIdx = (pageNum - 1) * pageSize;
    res.json({
      jobs: filtered.slice(startIdx, startIdx + pageSize),
      total: filtered.length,
      page: pageNum,
      totalPages: Math.ceil(filtered.length / pageSize),
      hasResume: true,
      engine: pilotFeed ? "skill-evidence-1" : resume.careerProfile?.isEnriched ? 'hybrid_vector' : 'hybrid_skill',
      isEnriched: pilotFeed ? false : !!resume.careerProfile?.isEnriched
    });
  } catch (err) {
    console.error('[Feed] error:', err);
    res.status(500).json({ error: require("../utils/safeError")(err) });
  }
});

// GET /api/jobs/similar/:jobId
// Return semantically similar jobs to the given job (for job detail screen)
router.get('/similar/:jobId', authMiddleware, async (req, res) => {
  try {
    const { jobId } = req.params;
    const { limit = 6 } = req.query;

    const similar = await getSimilarJobs(jobId, parseInt(limit));
    res.json({ success: true, jobs: similar, total: similar.length });
  } catch (err) {
    console.error('[SimilarJobs] error:', err);
    res.status(500).json({ error: require("../utils/safeError")(err) });
  }
});
module.exports = router;

// ==================== JOB BOOKMARKS ====================

// GET /api/jobs/bookmarks — Get all saved/bookmarked jobs for the authenticated user
router.get('/bookmarks', authMiddleware, async (req, res) => {
    try {
        const user = await User.findById(req.userId)
            .populate({
                path: 'savedJobs.jobId',
                select: 'title companyName location locationType type salary experienceLevel category featured urgent applicationDeadline active createdAt'
            })
            .select('savedJobs');

        if (!user) return res.status(404).json({ message: 'User not found' });

        const now = new Date();
        const bookmarks = user.savedJobs
            .filter(b => b.jobId !== null)
            .map(b => {
                const jobObj = b.jobId.toObject ? b.jobId.toObject() : b.jobId;
                const isExpired = !jobObj.active || (jobObj.applicationDeadline && new Date(jobObj.applicationDeadline) < now);
                return {
                    job: { ...jobObj, isExpired },
                    savedAt: b.savedAt,
                    tag: b.tag || ''
                };
            });

        res.json({ success: true, bookmarks, total: bookmarks.length });
    } catch (err) {
        console.error('Get bookmarks error:', err);
        res.status(500).json({ error: require("../utils/safeError")(err) });
    }
});

// POST /api/jobs/bookmarks/:jobId — Save/bookmark a job
router.post('/bookmarks/:jobId', authMiddleware, async (req, res) => {
    try {
        const { jobId } = req.params;
        const { tag = '' } = req.body || {};

        const mongoose = require('mongoose');
        if (!mongoose.Types.ObjectId.isValid(jobId)) {
            return res.status(400).json({ message: 'Invalid job ID format' });
        }

        // Verify job exists
        const job = await Job.findById(jobId).select('_id title active');
        if (!job) return res.status(404).json({ message: 'Job not found' });

        const user = await User.findById(req.userId).select('savedJobs');
        if (!user) return res.status(404).json({ message: 'User not found' });

        // Check if already bookmarked
        const alreadyBookmarked = (user.savedJobs || []).some(
            b => b.jobId && b.jobId.toString() === jobId
        );
        if (alreadyBookmarked) {
            return res.status(409).json({ message: 'Job already bookmarked', alreadyBookmarked: true });
        }

        await User.findByIdAndUpdate(
            req.userId,
            { $push: { savedJobs: { jobId: new mongoose.Types.ObjectId(jobId), savedAt: new Date(), tag } } },
            { returnDocument: 'after' }
        );

        // Log save interaction
        try {
            const JobInteraction = require('../models/JobInteraction');
            await JobInteraction.findOneAndUpdate(
                { userId: req.userId, jobId, interactionType: 'save' },
                { userId: req.userId, jobId, interactionType: 'save', createdAt: new Date() },
                { upsert: true }
            );
        } catch (interErr) {
            console.error('Error logging save interaction:', interErr.message);
        }
try {
  await track(req.userId, 'job_saved', {
    meta: { jobId },
    dedupeKey: `job_save:${req.userId}:${jobId}`,
  });
} catch (e) {
  console.error('[engagement] job_saved hook failed:', e.message);
}
        res.json({ success: true, message: `"${job.title}" saved to bookmarks`, jobId, tag });
    } catch (err) {
        console.error('Bookmark job error:', err);
        res.status(500).json({ error: require("../utils/safeError")(err) });
    }
});

// DELETE /api/jobs/bookmarks/:jobId — Remove a bookmarked job
router.delete('/bookmarks/:jobId', authMiddleware, async (req, res) => {
    try {
        const { jobId } = req.params;

        const mongoose = require('mongoose');
        if (!mongoose.Types.ObjectId.isValid(jobId)) {
            return res.status(400).json({ message: 'Invalid job ID format' });
        }

        await User.findByIdAndUpdate(
            req.userId,
            { $pull: { savedJobs: { jobId: new mongoose.Types.ObjectId(jobId) } } }
        );

        // Log remove bookmark (delete interaction)
        try {
            const JobInteraction = require('../models/JobInteraction');
            await JobInteraction.deleteOne({ userId: req.userId, jobId, interactionType: 'save' });
        } catch (interErr) {
            console.error('Error deleting save interaction:', interErr.message);
        }

        res.json({ success: true, message: 'Job removed from bookmarks', jobId });
    } catch (err) {
        console.error('Remove bookmark error:', err);
        res.status(500).json({ error: require("../utils/safeError")(err) });
    }
});

// POST /api/jobs/:jobId/interactions
// Log interaction events like view, ignore, dismiss
router.post('/:jobId/interactions', authMiddleware, async (req, res) => {
    try {
        const { jobId } = req.params;
        const { interactionType } = req.body || {}; // Express 5: no body = undefined

        if (!['view', 'ignore', 'dismiss'].includes(interactionType)) {
            return res.status(400).json({ message: 'Invalid interaction type' });
        }

        const job = await Job.findById(jobId).select('_id');
        if (!job) return res.status(404).json({ message: 'Job not found' });

        const JobInteraction = require('../models/JobInteraction');
        await JobInteraction.findOneAndUpdate(
            { userId: req.userId, jobId, interactionType },
            { userId: req.userId, jobId, interactionType, createdAt: new Date() },
            { upsert: true, returnDocument: 'after' }
        );
try {
  await track(req.userId, 'job_applied', {
    meta: { jobId, applicationId: application._id.toString() },
    dedupeKey: `job_apply:${req.userId}:${jobId}`,
  });
} catch (e) {
  console.error('[engagement] job_applied hook failed:', e.message);
}
        res.json({ success: true, message: `Logged "${interactionType}" interaction for job ${jobId}` });
    } catch (err) {
        console.error('Log interaction error:', err);
        res.status(500).json({ error: require("../utils/safeError")(err) });
    }
});

// ==================== SKILL INTELLIGENCE ENDPOINTS ====================

// GET /api/jobs/:jobId/skill-gap
// Analyse skill gap between the user's primary resume and a specific job.
// Returns cached result if available (24h TTL). Runs AI analysis on first request.
router.get('/:jobId/skill-gap', authMiddleware, async (req, res) => {
  try {
    const { jobId } = req.params;
    const { resumeId } = req.query; // optional: specific resume; defaults to primary

    const Resume = require('../models/Resume');

    // Resolve which resume to use
    let targetResumeId = resumeId;
    if (!targetResumeId) {
      let r = await Resume.findOne({ user: req.userId, isPrimary: true }).select('_id');
      if (!r) r = await Resume.findOne({ user: req.userId }).sort({ updatedAt: -1 }).select('_id');
      if (!r) {
        return res.status(404).json({
          success: false,
          error: 'No resume found. Please create a resume first to see skill gap analysis.'
        });
      }
      targetResumeId = r._id.toString();
    }

    // Verify ownership
    const resumeExists = await Resume.exists({ _id: targetResumeId, user: req.userId });
    if (!resumeExists) {
      return res.status(403).json({ success: false, error: 'Access denied to this resume' });
    }

    const analysis = await analyseSkillGap(targetResumeId, jobId);

    res.json({
      success: true,
      fromCache: analysis.fromCache || false,
      data: analysis
    });
  } catch (err) {
    console.error('[SkillGap] error:', err);
    res.status(500).json({ success: false, error: require("../utils/safeError")(err) });
  }
});

// POST /api/jobs/:jobId/skill-gap/refresh
// Force-refresh the skill gap analysis (bypasses 24h cache)
router.post('/:jobId/skill-gap/refresh', authMiddleware, async (req, res) => {
  try {
    const { jobId } = req.params;
    const { resumeId } = req.body || {}; // Express 5: no body = undefined

    const Resume = require('../models/Resume');
    let targetResumeId = resumeId;
    if (!targetResumeId) {
      let r = await Resume.findOne({ user: req.userId, isPrimary: true }).select('_id');
      if (!r) r = await Resume.findOne({ user: req.userId }).sort({ updatedAt: -1 }).select('_id');
      if (!r) return res.status(404).json({ success: false, error: 'No resume found' });
      targetResumeId = r._id.toString();
    }

    const resumeExists = await Resume.exists({ _id: targetResumeId, user: req.userId });
    if (!resumeExists) return res.status(403).json({ success: false, error: 'Access denied' });

    const analysis = await analyseSkillGap(targetResumeId, jobId, true); // forceRefresh=true

    res.json({ success: true, fromCache: false, data: analysis });
  } catch (err) {
    console.error('[SkillGap Refresh] error:', err);
    res.status(500).json({ success: false, error: require("../utils/safeError")(err) });
  }
});

// POST /api/jobs/:jobId/validate-application
// "Should I apply?" — returns a clear verdict with action items.
// Also returns ATS score, weeks-to-ready, and cover letter hints.
router.post('/:jobId/validate-application', authMiddleware, async (req, res) => {
  try {
    const { jobId } = req.params;
    const { resumeId } = req.body || {}; // Express 5: no body = undefined

    const Resume = require('../models/Resume');
    let targetResumeId = resumeId;
    if (!targetResumeId) {
      let r = await Resume.findOne({ user: req.userId, isPrimary: true }).select('_id');
      if (!r) r = await Resume.findOne({ user: req.userId }).sort({ updatedAt: -1 }).select('_id');
      if (!r) {
        return res.status(404).json({
          success: false,
          error: 'No resume found. Please create a resume first.',
          verdict: 'no_resume'
        });
      }
      targetResumeId = r._id.toString();
    }

    const resumeExists = await Resume.exists({ _id: targetResumeId, user: req.userId });
    if (!resumeExists) return res.status(403).json({ success: false, error: 'Access denied' });

    const validation = await validateApplication(targetResumeId, jobId);

    res.json({
      success: true,
      resumeId: targetResumeId,
      jobId,
      ...validation
    });
  } catch (err) {
    console.error('[ValidateApplication] error:', err);
    res.status(500).json({ success: false, error: require("../utils/safeError")(err) });
  }
});

// GET /api/jobs/:jobId/ats-score
// Quick ATS compatibility score — lightweight, uses cache or runs minimal analysis
router.get('/:jobId/ats-score', authMiddleware, async (req, res) => {
  try {
    const { jobId } = req.params;
    const Resume = require('../models/Resume');

    let r = await Resume.findOne({ user: req.userId, isPrimary: true }).select('_id');
    if (!r) r = await Resume.findOne({ user: req.userId }).sort({ updatedAt: -1 }).select('_id');
    if (!r) return res.status(404).json({ success: false, error: 'No resume found' });

    const analysis = await analyseSkillGap(r._id.toString(), jobId);

    res.json({
      success: true,
      jobId,
      resumeId: r._id,
      atsScore:       analysis.atsCompatibilityScore,
      matchScore:     analysis.overallMatchScore,
      shouldApply:    analysis.shouldApply,
      matchedCount:   (analysis.matchedSkills || []).length,
      missingCount:   (analysis.missingSkills || []).length,
      fromCache:      analysis.fromCache || false
    });
  } catch (err) {
    console.error('[ATS Score] error:', err);
    res.status(500).json({ success: false, error: require("../utils/safeError")(err) });
  }
});

// ==================== JOB INGESTION ROUTE ====================

// POST /api/jobs/ingest/trigger
// Manually triggers job ingestion from external sources (Remotive, JSearch).
// Protected: Admin or Employee only.
router.post('/ingest/trigger', authMiddleware, isAdminOrEmployee, async (req, res) => {
  try {
    const jobIngestionService = require('../services/jobIngestionService');
    const stats = await jobIngestionService.ingestJobs();

    res.json({
      success: true,
      message: 'External job ingestion completed successfully',
      data: stats
    });
  } catch (err) {
    console.error('Job ingestion trigger error:', err);
    res.status(500).json({
      success: false,
      error: err.message || 'Job Ingestion failed'
    });
  }
});


// Phase A: the permission each admin route needs (middleware/adminAccess.js; shadow mode until adminRbacEnforce).
// { inline }: an own-or-admin route; its handler checks the permission itself.
require("../middleware/adminAccess").applyPermissions(router, {
  "POST /add": "jobs.manage",
  "POST /admin/import-csv": "jobs.manage",
  "GET /all": "jobs.manage",
  "PUT /update/:id": "jobs.manage",
  "PATCH /toggle/:id": "jobs.manage",
  "POST /duplicate/:id": "jobs.manage",
  "DELETE /delete/:id": "jobs.manage",
  "POST /ingest/trigger": "jobs.manage",
  "GET /admin/skills-report": "analytics.view",
  "GET /interviews/all": {"inline":"hiring.manage"},
  "GET /interviews/upcoming": {"inline":"hiring.manage"},
  "GET /candidates/all": {"inline":"hiring.manage"},
  "GET /candidates/export": {"inline":"hiring.manage"},
  "GET /stats": {"inline":"hiring.manage"},
}, "jobs.routes.js");

module.exports = router;