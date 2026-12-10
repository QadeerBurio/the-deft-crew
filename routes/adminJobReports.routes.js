// routes/adminJobReports.routes.js — /api/admin/job-reports: "report this job" from the jobs site (feat/jobs-public-api).
// Admins only (jobs.manage). 3 reports from different people hide a job (Job.reportHold) from the app and the site.
//   GET  /                  ?status=open (default) | restored | taken_down | all: reported jobs, most reports first,
//                           each with the job, the reasons and notes, whether it is hidden. Reporters aren't shown.
//   POST /:jobId/decide     { action: restore | take_down, reason (10+ characters) }: restore = visible again (if it
//                           was hidden), take_down = archived like a deleted job (its applications stay). Every open
//                           report on the job is closed with the decision; the reports go 1 year later. In the admin
//                           action log ("job.report.restore" / "job.report.take_down").
const express = require("express");
const mongoose = require("mongoose");
const auth = require("../middleware/auth.middleware");
const User = require("../models/User");
const Job = require("../models/Job");
const JobReport = require("../models/JobReport");

const router = express.Router();
const isId = (v) => mongoose.Types.ObjectId.isValid(String(v || ""));
const REASON_MIN = 10;
const KEEP_DAYS = 365;

async function requireAdmin(req, res, next) {
  try {
    if (req.isGuest || !isId(req.userId)) return res.status(401).json({ code: "SIGN_IN", message: "Sign in first" });
    const u = await User.findById(req.userId).select("role").lean();
    if (!require("../services/adminAccess").isAdminAccount(u)) return res.status(403).json({ code: "FORBIDDEN", message: "Admins only" });
    next();
  } catch (err) {
    console.error("[job-reports]", err.message);
    res.status(500).json({ code: "SERVER_ERROR", message: "Something went wrong" });
  }
}

router.get("/", auth, requireAdmin, async (req, res) => {
  try {
    const status = ["open", "restored", "taken_down", "all"].includes(req.query.status) ? req.query.status : "open";
    const rows = await JobReport.find(status === "all" ? {} : { status }).select("jobId reason note status at decidedAt").sort({ at: -1 }).limit(1000).lean();
    const byJob = new Map();
    for (const r of rows) {
      const k = String(r.jobId);
      if (!byJob.has(k)) byJob.set(k, { jobId: k, reports: [] });
      byJob.get(k).reports.push({ id: String(r._id), reason: r.reason, note: r.note, status: r.status, at: r.at });
    }
    const jobs = await Job.find({ _id: { $in: [...byJob.keys()] } }).select("title companyName location postedBy isExternal active reportHold archivedAt").lean();
    const out = [...byJob.values()].map((g) => {
      const j = jobs.find((x) => String(x._id) === g.jobId);
      return {
        ...g,
        count: g.reports.length,
        job: j ? { title: j.title, company: j.companyName || "", location: j.location || "", external: !!j.isExternal, hidden: !!j.reportHold, removed: !!j.archivedAt, postedBy: j.postedBy ? String(j.postedBy) : null } : null,
      };
    }).sort((a, b) => b.count - a.count);
    res.json({ success: true, data: { status, jobs: out } });
  } catch (err) {
    console.error("[job-reports]", err.message);
    res.status(500).json({ success: false, error: { code: "SERVER_ERROR", message: "Something went wrong" } });
  }
});

router.post("/:jobId/decide", auth, requireAdmin, async (req, res) => {
  try {
    const action = String(req.body?.action || "");
    const reason = String(req.body?.reason || "").trim().slice(0, 500);
    if (!["restore", "take_down"].includes(action)) return res.status(400).json({ success: false, error: { code: "INVALID_ACTION", message: "restore or take_down" } });
    if (reason.length < REASON_MIN) return res.status(400).json({ success: false, error: { code: "REASON_REQUIRED", message: `give a reason (at least ${REASON_MIN} characters)` } });
    if (!isId(req.params.jobId)) return res.status(404).json({ success: false, error: { code: "NOT_FOUND", message: "job not found" } });
    const job = await Job.findById(req.params.jobId).select("title reportHold archivedAt").lean();
    if (!job) return res.status(404).json({ success: false, error: { code: "NOT_FOUND", message: "job not found" } });
    const now = new Date();
    if (action === "take_down") await require("../services/jobArchive").archiveJob(job._id, req.userId);
    await Job.updateOne({ _id: job._id }, { $set: { reportHold: false } });
    const closed = await JobReport.updateMany({ jobId: job._id, status: "open" }, { $set: { status: action === "restore" ? "restored" : "taken_down", decidedBy: req.userId, decidedAt: now, purgeAt: new Date(now.getTime() + KEEP_DAYS * 864e5) } });
    await require("../services/adminActionLog").record({ admin: req.userId, action: `job.report.${action}`, targetType: "Job", targetId: String(job._id), before: { hidden: !!job.reportHold, removed: !!job.archivedAt }, after: { hidden: false, removed: action === "take_down" || !!job.archivedAt, reportsClosed: closed.modifiedCount || 0 }, reason });
    res.json({ success: true, data: { action, reportsClosed: closed.modifiedCount || 0 } });
  } catch (err) {
    console.error("[job-reports]", err.message);
    res.status(500).json({ success: false, error: { code: "SERVER_ERROR", message: "Something went wrong" } });
  }
});

// Phase A: the permission each admin route needs (middleware/adminAccess.js)
require("../middleware/adminAccess").applyPermissions(router, {
  "GET /": "jobs.manage",
  "POST /:jobId/decide": "jobs.manage",
}, "adminJobReports.routes.js");

module.exports = router;
