const express = require('express');
const router = express.Router();

// Resume Studio (FLAG_RESUME_STUDIO_V2) students don't see simulated hiring verdicts, HR scorecards or
// percentile ranks in any /api/resume reply, and get "insufficient information" instead of made-up scores
// when the AI didn't answer. Flag off: replies unchanged.
const studioOn = (req) => !req.isGuest && !!req.userId && flagEnabled('resumeStudioV2', { id: String(req.userId), role: req.user?.role });
router.use((req, res, next) => {
  const json = res.json.bind(res);
  res.json = (body) => json(studioOn(req) && body && typeof body === 'object' ? withoutVerdicts(body) : body);
  next();
});
const Resume = require('../models/Resume');
const User   = require('../models/User');
const ResumeCreationLock = require('../models/ResumeCreationLock');
const auth = require('../middleware/auth.middleware');
const path = require('path');
const fs = require('fs');
const { uploadResume, deleteFromCloudinary } = require('../config/cloudinary');
const { track } = require('../services/engagement');
const { triggerCareerProfileEnrichment } = require('../services/careerProfileService');
const { invalidateCacheForResume }        = require('../services/skillGapService');
const { tailorResume }                   = require('../services/resumeTailorService');
const { generateResumePDF }              = require('../services/pdfService');
const { optimizeParsedResume, withoutVerdicts } = require('../services/resumeIntelligenceService');
const { isEnabled: flagEnabled } = require('../config/featureFlags');

// ---------- resume full fix (resumeV2): the gap check's inputs ----------
const WAIVABLE = ['experience', 'projects', 'education_extra'];
const SKILL_GROUP_IDS = ['', 'technical', 'tools', 'soft'];
// settings the app may send: gate only turns on (a resume made or edited with the gap check), waived = known keys
function cleanGateSettings(st) {
  if (!st || typeof st !== 'object') return st;
  if (st.gate !== undefined && st.gate !== true) delete st.gate;
  if (st.waived !== undefined) st.waived = Array.isArray(st.waived) ? [...new Set(st.waived.filter((k) => WAIVABLE.includes(k)))] : [];
  return st;
}
// skills: a group the app doesn't know becomes ungrouped (never a failed save); no level unless the student gave one
function cleanSkills(items) {
  if (!Array.isArray(items)) return items;
  return items.filter((x) => x && (typeof x === 'string' ? x.trim() : true)).map((x) => {
    if (typeof x === 'string') return { name: x.trim().slice(0, 80) };
    const out = { ...x };
    if (out.group !== undefined && !SKILL_GROUP_IDS.includes(String(out.group).toLowerCase())) out.group = '';
    else if (out.group !== undefined) out.group = String(out.group).toLowerCase();
    return out;
  });
}
// the page as the app measured it on the real render (utils/resumeRender measureScript); anything odd: not stored
function cleanLayout(l) {
  if (!l || typeof l !== 'object') return null;
  const fill = Number(l.fill);
  const pages = Math.round(Number(l.pages));
  if (typeof l.key !== 'string' || !l.key || l.key.length > 80 || !Number.isFinite(fill) || fill < 0 || fill > 10 || !Number.isFinite(pages) || pages < 1 || pages > 20) return null;
  return { key: l.key, fill: Math.round(fill * 1000) / 1000, pages, template: typeof l.template === 'string' ? l.template.slice(0, 40) : undefined, at: new Date() };
}
const strengthOn = (req) => flagEnabled('resumeV2', { id: String(req.userId || (req.user && req.user._id) || ''), role: req.userRole || (req.user && req.user.role) || 'student' });
const { perUser } = require('../utils/userRateLimit');
const resumeAiLimit = perUser('resume_ai'); // one count for both AI helpers (P3 #7)
const axios = require('axios');
const { importResume } = require('../services/resumeImport');
// fix/health-server (#5): no OpenAI client here any more (it was never used, and building it without OPENAI_API_KEY
// threw while this file loaded, so all of /api/resume disappeared). The AI services make their own when they run;
// the AI routes below answer 503 AI_UNAVAILABLE when the key isn't set, and everything else works without it.
const aiReady = (req, res, next) => (String(process.env.OPENAI_API_KEY || '').trim()
  ? next()
  : res.status(503).json({ success: false, code: 'AI_UNAVAILABLE', message: 'AI features are not available right now. Please try again later.' }));

// Middleware to reject guest users on write endpoints
const rejectGuest = (req, res, next) => {
  if (req.isGuest || req.user?.isGuest || req.user?.role === 'guest') {
    return res.status(403).json({
      success: false,
      error: 'Guest users cannot perform this action. Please sign up or log in.'
    });
  }
  next();
};

// ============================================================
// LIFETIME RESUME CREATION LIMIT
// Uses LIVE count from Resume collection — no counter drift possible.
// ============================================================
// P3 #7: every account starts with location "Karachi, Pakistan" (models/User.js default), whether or not the student
// gave it: that default is not used as the resume's city (empty instead); a location the student changed is
const ACCOUNT_DEFAULT_LOCATION = "karachi, pakistan";
const accountLocation = (u) => { const l = String(u?.location || "").trim(); return l && l.toLowerCase() !== ACCOUNT_DEFAULT_LOCATION ? l : ""; };

const MAX_LIFETIME_RESUME_CREATIONS = 2;

// Race-safe: the count and the creation run under a per-user lock (models/ResumeCreationLock), held until
// the response is sent. A second request at the same moment waits for it, then counts again, so two
// simultaneous creations can't end at 3 resumes.
const LOCK_TTL_MS = 60 * 1000;
const LOCK_WAIT_MS = 8000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function acquireResumeLock(userId) {
  const key = `resume-create:${userId}`;
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      await ResumeCreationLock.create({ key, token, expiresAt: new Date(Date.now() + LOCK_TTL_MS) });
      return { key, token };
    } catch (err) {
      if (err?.code !== 11000) throw err;
    }
    // a holder that died: take its expired lock over
    const taken = await ResumeCreationLock.findOneAndUpdate(
      { key, expiresAt: { $lt: new Date() } },
      { $set: { token, expiresAt: new Date(Date.now() + LOCK_TTL_MS) } },
      { returnDocument: 'after' }
    );
    if (taken) return { key, token };
    if (Date.now() > deadline) return null;
    await sleep(150);
  }
}

const checkResumeLimit = async (req, res, next) => {
  let lock = null;
  let released = false;
  const release = () => {
    if (released || !lock) return;
    released = true;
    ResumeCreationLock.deleteOne({ key: lock.key, token: lock.token }).catch(() => {});
  };
  try {
    lock = await acquireResumeLock(req.user._id);
    if (!lock) {
      return res.status(409).json({ success: false, code: 'RESUME_CREATION_BUSY', error: 'Another resume is being created right now. Try again in a moment.', message: 'Another resume is being created right now. Try again in a moment.' });
    }
    // held until the request is answered (the resume is created inside it)
    res.on('finish', release);
    res.on('close', release);

    // ✅ Count actual resumes in DB (source of truth)
    const liveCount = await Resume.countDocuments({ user: req.user._id });

    if (liveCount >= MAX_LIFETIME_RESUME_CREATIONS) {
      release();
      return res.status(403).json({
        success: false,
        code: 'RESUME_CREATION_LIMIT_REACHED',
        error: `You can have at most ${MAX_LIFETIME_RESUME_CREATIONS} resumes. Please delete one to create a new one.`,
        message: `You can have at most ${MAX_LIFETIME_RESUME_CREATIONS} resumes. Please delete one to create a new one.`,
        creationsUsed: liveCount,
        maxCreations: MAX_LIFETIME_RESUME_CREATIONS
      });
    }
    next();
  } catch (error) {
    release();
    res.status(500).json({ success: false, error: require("../utils/safeError")(error) });
  }
};

// ============================================================
// Fire the cv_completed engagement event (idempotent by resume id)
// Safe to call multiple times — the dedupeKey prevents double-award.
// ============================================================
async function fireCvCompleted(userId, resumeId) {
  try {
    const result = await track(String(userId), 'cv_completed', {
      meta: { resumeId: String(resumeId) },
      // Stable dedupe key — one award per (user, resume), regardless of retries
      dedupeKey: `cv:${userId}:${resumeId}`,
    });
    if (result) {
      console.log(`[engagement] cv_completed fired for resume ${resumeId}`);
    }
    return result;
  } catch (e) {
    console.error('[engagement] cv_completed failed:', e.message);
    return null;
  }
}

// ============================================================
// Fire the resume_created engagement event — for the FIRST-ever resume
// Awards +50 pts and flips the Resume card on Home.
// Idempotent — same user + same resume = only one award ever.
// ============================================================
async function fireResumeCreated(userId, resumeId) {
  try {
    const result = await track(String(userId), 'resume_created', {
      meta: { resumeId: String(resumeId) },
      dedupeKey: `resume_created:${userId}:${resumeId}`,
    });
    if (result) {
      console.log(`[engagement] resume_created fired for resume ${resumeId}`);
    }
    return result;
  } catch (e) {
    console.error('[engagement] resume_created failed:', e.message);
    return null;
  }
}

// ========== CREATE RESUME ==========
router.post('/', auth, rejectGuest, checkResumeLimit, async (req, res) => {
  try {
    console.log('📝 Create resume request received');
    console.log('📊 User ID:', req.user._id);

    // 🎯 Count BEFORE this create — needed to know if this is the first resume
    const countBefore = await Resume.countDocuments({ user: req.user._id });
    const isFirstResume = countBefore === 0;

    const cleanData = {
      user: req.user._id,
    };

    if (req.body.personalInfo) {
      cleanData.personalInfo = {
        firstName: req.body.personalInfo.firstName || req.user?.name?.split(' ')[0] || '',
        lastName: req.body.personalInfo.lastName || req.user?.name?.split(' ')[1] || '',
        title: req.body.personalInfo.title || req.body.professionalSummary?.title || req.user?.headline || '',
        email: req.body.personalInfo.email || req.user?.email || '',
        phone: req.body.personalInfo.phone || req.user?.phone || '',
        location: req.body.personalInfo.location || accountLocation(req.user),
        address: req.body.personalInfo.address || '',
        city: req.body.personalInfo.city || '',
        state: req.body.personalInfo.state || '',
        country: req.body.personalInfo.country || '',
        postalCode: req.body.personalInfo.postalCode || '',
        linkedin: req.body.personalInfo.linkedin || '',
        github: req.body.personalInfo.github || '',
        portfolio: req.body.personalInfo.portfolio || ''
      };
    } else {
      cleanData.personalInfo = {
        firstName: req.user?.name?.split(' ')[0] || '',
        lastName: req.user?.name?.split(' ')[1] || '',
        title: req.user?.headline || '',
        email: req.user?.email || '',
        phone: req.user?.phone || '',
        location: accountLocation(req.user)
      };
    }

    if (req.body.professionalSummary) {
      cleanData.professionalSummary = {
        title: req.body.professionalSummary.title || '',
        summary: req.body.professionalSummary.summary || '',
        experienceLevel: req.body.professionalSummary.experienceLevel || 'Mid Level'
      };
    } else {
      cleanData.professionalSummary = {};
    }

    if (req.body.targetJob) {
      cleanData.targetJob = {
        jobTitle: req.body.targetJob.jobTitle || '',
        industry: req.body.targetJob.industry || '',
        jobType: req.body.targetJob.jobType || 'Full-time',
        desiredSalary: req.body.targetJob.desiredSalary || '',
        location: req.body.targetJob.location || '',
        availability: req.body.targetJob.availability || ''
      };
    } else {
      cleanData.targetJob = {};
    }

    if (req.body.targetJobs && Array.isArray(req.body.targetJobs)) {
      cleanData.targetJobs = req.body.targetJobs.filter(job => job.jobTitle && job.jobTitle.trim() !== '');
    } else {
      cleanData.targetJobs = [];
    }

    if (req.body.settings) {
      cleanData.settings = {
        visibility: req.body.settings.visibility || 'public',
        allowDownload: req.body.settings.allowDownload !== undefined ? req.body.settings.allowDownload : true,
        allowSharing: req.body.settings.allowSharing !== undefined ? req.body.settings.allowSharing : true,
        showContactInfo: req.body.settings.showContactInfo !== undefined ? req.body.settings.showContactInfo : true,
        showSocialLinks: req.body.settings.showSocialLinks !== undefined ? req.body.settings.showSocialLinks : true,
        showSkills: req.body.settings.showSkills !== undefined ? req.body.settings.showSkills : true,
        showExperience: req.body.settings.showExperience !== undefined ? req.body.settings.showExperience : true,
        showEducation: req.body.settings.showEducation !== undefined ? req.body.settings.showEducation : true,
        showCertifications: req.body.settings.showCertifications !== undefined ? req.body.settings.showCertifications : true,
        showProjects: req.body.settings.showProjects !== undefined ? req.body.settings.showProjects : true,
        showLanguages: req.body.settings.showLanguages !== undefined ? req.body.settings.showLanguages : true,
        showInterests: req.body.settings.showInterests !== undefined ? req.body.settings.showInterests : true,
        showReferences: req.body.settings.showReferences !== undefined ? req.body.settings.showReferences : true,
        fontSize: req.body.settings.fontSize || 'medium',
        colorScheme: req.body.settings.colorScheme || 'blue',
        language: req.body.settings.language || 'en',
        autoSave: req.body.settings.autoSave !== undefined ? req.body.settings.autoSave : true,
        saveInterval: req.body.settings.saveInterval || 30,
        defaultTemplate: req.body.settings.defaultTemplate || 'modern'
      };
      // P3-1: the track chosen at "start fresh" (missing = experienced, as before)
      if (['fresher', 'experienced'].includes(req.body.settings.track)) cleanData.settings.track = req.body.settings.track;
      // resume full fix: made with the gap check (new start screen)
      const gs = cleanGateSettings({ gate: req.body.settings.gate, waived: req.body.settings.waived });
      if (gs.gate === true) cleanData.settings.gate = true;
      if (Array.isArray(gs.waived) && gs.waived.length) cleanData.settings.waived = gs.waived;
    }

    // the resume's name: the student's own, or (empty) "<Full name> – <title>" from the model's pre-save
    if (typeof req.body.name === 'string') {
      const name = req.body.name.replace(/\s+/g, ' ').trim().slice(0, 120);
      cleanData.name = name;
      cleanData.nameCustom = !!name;
    }
    if (typeof req.body.otherNotes === 'string') cleanData.otherNotes = req.body.otherNotes.slice(0, 5000);

    const arrayFields = ['education', 'skills', 'workExperience', 'certifications', 'projects', 'languages', 'references', 'interests', 'achievements', 'activities', 'volunteering', 'awards', 'coursework']; // P3-3: the last four
    arrayFields.forEach(field => {
      if (req.body[field] && Array.isArray(req.body[field])) {
        cleanData[field] = req.body[field].filter(item => item && Object.keys(item).length > 0);
      } else {
        cleanData[field] = [];
      }
    });
    cleanData.skills = cleanSkills(cleanData.skills);
    { const l = cleanLayout(req.body.layout); if (l) cleanData.layout = l; }

    cleanData.template = req.body.template || 'modern';

    const resume = new Resume(cleanData);
    await resume.save();

    // Increment lifetime creation count for user
    await User.findByIdAndUpdate(req.user._id, { $inc: { resumeCreationCount: 1 } });

    console.log('✅ Resume created successfully:', resume._id);

    // 🧠 Fire-and-forget: AI career profile enrichment (does not block response)
    setImmediate(() => triggerCareerProfileEnrichment(resume._id.toString(), req.user._id.toString()));

    // 🎯 1. Fire resume_created on the FIRST-ever resume (0 → 1 transition)
    let engagement = null;
    if (isFirstResume) {
      engagement = await fireResumeCreated(req.user._id, resume._id);
    }

    // 🎯 2. Also fire cv_completed if this resume happens to be complete already
    //    (rare — mostly applies to auto-filled resumes)
    if (resume.isComplete) {
      const cvResult = await fireCvCompleted(req.user._id, resume._id);
      if (!engagement && cvResult) engagement = cvResult;
    }

    // 🎯 3. Fresh count for the frontend counter
    const creationsUsed = await Resume.countDocuments({ user: req.user._id });

    res.status(201).json({
      success: true,
      data: resume,
      creationsUsed,
      maxCreations: MAX_LIFETIME_RESUME_CREATIONS,
      engagement: engagement || undefined,
      message: 'Resume created successfully'
    });
  } catch (error) {
    console.error('❌ Create resume error:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to create resume'
    });
  }
});

// ========== GET ALL RESUMES ==========
router.get('/', auth, async (req, res) => {
  try {
    const resumes = await Resume.find({ user: req.user._id })
      .sort({ updatedAt: -1 });

    // ✅ Live count — always accurate
    const creationsUsed = resumes.length;

    res.json({
      success: true,
      data: resumes,
      creationsUsed,
      maxCreations: MAX_LIFETIME_RESUME_CREATIONS
    });
  } catch (error) {
    console.error('Get resumes error:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to fetch resumes'
    });
  }
});

// ========== GET PRIMARY RESUME (STATIC PATHS FIRST) ==========
// GET /api/resume/primary
// Returns the user's primary resume (isPrimary=true, else most recently updated)
router.get('/primary', auth, async (req, res) => {
  try {
    let resume = await Resume.findOne({ user: req.user._id, isPrimary: true });
    if (!resume) {
      resume = await Resume.findOne({ user: req.user._id }).sort({ updatedAt: -1 });
    }
    if (!resume) {
      return res.status(404).json({ success: false, error: 'No resume found' });
    }
    res.json({ success: true, data: resume });
  } catch (err) {
    res.status(500).json({ success: false, error: require("../utils/safeError")(err) });
  }
});

// ========== AI ENHANCE TEXT (Lightweight) ==========
// POST /api/resume/enhance-text
// P3 #7 (owner): OPENAI_MODEL, never asks for numbers the student didn't give (services/resumeAi.js), per-user limit
router.post('/enhance-text', auth, rejectGuest, aiReady, resumeAiLimit, async (req, res) => {
  try {
    const { text, context } = req.body || {};
    if (typeof text !== 'string' || !text.trim()) {
      return res.status(400).json({ success: false, error: 'text is required' });
    }
    const r = await require('../services/resumeAi').enhance({ text, context });
    res.json({ success: true, enhanced: r.enhanced, unchanged: !!r.unchanged });
  } catch (error) {
    console.error('Enhance text error:', error);
    res.status(500).json({ success: false, error: require("../utils/safeError")(error) || 'Failed to enhance text' });
  }
});

// ========== AI SKILL SUGGESTIONS (Lightweight) ==========
// POST /api/resume/suggest-skills
// P3 #7 (owner): no assumed role (no role and no skills → no suggestions), OPENAI_MODEL, per-user limit
router.post('/suggest-skills', auth, rejectGuest, aiReady, resumeAiLimit, async (req, res) => {
  try {
    const { currentSkills, targetRole } = req.body || {};
    const suggestions = await require('../services/resumeAi').suggestSkills({ currentSkills, targetRole });
    res.json({ success: true, suggestions });
  } catch (error) {
    console.error('Skill suggestions error:', error);
    res.status(500).json({ success: false, error: require("../utils/safeError")(error) || 'Failed to get suggestions' });
  }
});

// ========== UPLOAD RESUME TO CLOUDINARY ==========
router.post('/upload',
  auth,
  rejectGuest,
  checkResumeLimit,
  (req, res, next) => {
    console.log(`[${new Date().toISOString()}] 📥 File upload request received via Multer`);
    uploadResume.single('resume')(req, res, (err) => {
      if (err) {
        console.error(`[${new Date().toISOString()}] ❌ File validation/upload failed:`, err);
        return res.status(400).json({
          success: false,
          error: err.message || 'File upload failed'
        });
      }
      console.log(`[${new Date().toISOString()}] 💾 File validated and stored: ${req.file ? req.file.originalname : 'None'}`);
      next();
    });
  },
  async (req, res) => {
  const startTime = Date.now();
  try {
    console.log(`[${new Date().toISOString()}] 📤 Resume upload processing started`);

    if (!req.file) {
      console.warn(`[${new Date().toISOString()}] ⚠️ No file uploaded in request`);
      return res.status(400).json({
        success: false,
        error: 'No file uploaded'
      });
    }

    console.log(`[${new Date().toISOString()}] 📄 File details: Name="${req.file.originalname}", Path="${req.file.path}"`);

    // 🎯 Count BEFORE this upload — is this the user's first resume?
    const countBefore = await Resume.countDocuments({ user: req.user._id });
    const isFirstResume = countBefore === 0;

    // read the file (local disk or Cloudinary), then text -> AI (90 s limit) -> checked fields
    const buffer = req.file.path.startsWith('http')
      ? Buffer.from((await axios.get(req.file.path, { responseType: 'arraybuffer', timeout: 30000 })).data)
      : fs.readFileSync(req.file.path);
    const imported = await importResume({ buffer, fileName: req.file.originalname });
    console.log(`[${new Date().toISOString()}] 🔍 Resume import: ${imported.status} in ${Date.now() - startTime}ms`);

    // a scan, an old .doc or a file without text: nothing is created (no creation used), the app says why
    if (!imported.fields) {
      if (req.file && req.file.filename) await deleteFromCloudinary(req.file.filename, 'raw').catch(() => {});
      const code = { scan: 'RESUME_SCAN', unsupported: 'RESUME_UNSUPPORTED', unreadable: 'RESUME_UNREADABLE' }[imported.status] || 'RESUME_UNREADABLE';
      return res.status(422).json({ success: false, code, error: imported.message });
    }

    const f = imported.fields;
    const resumeData = {
      user: req.user._id,
      personalInfo: f.personalInfo,
      professionalSummary: { title: f.professionalSummary.title, summary: f.professionalSummary.summary, experienceLevel: f.workExperience.length >= 3 ? 'Mid Level' : 'Entry Level' },
      education: f.education,
      skills: f.skills,
      workExperience: f.workExperience,
      certifications: f.certifications,
      projects: f.projects,
      languages: f.languages,
      achievements: f.achievements,
      // resume full fix: their own sections (were in otherNotes), the track asked before the upload, made with the gap check
      activities: f.activities || [],
      volunteering: f.volunteering || [],
      awards: f.awards || [],
      ...(['fresher', 'experienced'].includes(req.body && req.body.track) || (req.body && req.body.gate === 'true')
        ? { settings: { ...(['fresher', 'experienced'].includes(req.body.track) ? { track: req.body.track } : {}), ...(req.body.gate === 'true' ? { gate: true } : {}) } } : {}),
      otherNotes: f.otherNotes,
      ...(f.professionalSummary.title ? { targetRole: f.professionalSummary.title } : {}),
      uploadedResume: {
        fileName: req.file.originalname,
        fileUrl: req.file.path.startsWith('http')
          ? req.file.path
          : `${req.protocol}://${req.get('host')}/uploads/resumes/${req.file.filename}`,
        publicId: req.file.filename,
        uploadDate: new Date(),
        parsedData: { status: imported.status }
      },
      importReport: { status: imported.status, message: imported.message, ...imported.report, at: new Date() },
      versionTag: determineVersionTag(f),
      versionNotes: `Uploaded on ${new Date().toLocaleDateString()}`,
    };

    const resume = new Resume(resumeData);
    await resume.save();

    // Increment lifetime creation count for user
    await User.findByIdAndUpdate(req.user._id, { $inc: { resumeCreationCount: 1 } });

    const responseData = {
      success: true,
      data: resume,
      import: { status: imported.status, message: imported.message, ...imported.report },
      message: imported.message
    };
    if (imported.status === 'partial') responseData.warning = imported.message;

    // 🎯 Fire engagement events
    let engagement = null;
    if (isFirstResume) {
      engagement = await fireResumeCreated(req.user._id, resume._id);
    }
    if (resume.isComplete) {
      const cvResult = await fireCvCompleted(req.user._id, resume._id);
      if (!engagement && cvResult) engagement = cvResult;
    }

    // 🎯 Fresh count for the frontend counter
    const creationsUsed = await Resume.countDocuments({ user: req.user._id });

    responseData.creationsUsed = creationsUsed;
    responseData.maxCreations = MAX_LIFETIME_RESUME_CREATIONS;
    responseData.engagement = engagement || undefined;

    const totalDuration = Date.now() - startTime;
    console.log(`[${new Date().toISOString()}] 🚀 Response sent. Total request duration: ${totalDuration}ms`);
    res.json(responseData);
  } catch (error) {
    const totalDuration = Date.now() - startTime;
    console.error(`[${new Date().toISOString()}] ❌ Upload resume error after ${totalDuration}ms:`, error);
    if (req.file && req.file.filename) {
      await deleteFromCloudinary(req.file.filename, 'raw');
    }
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to process resume file'
    });
  }
});

// Helper function to determine version tag based on parsed content
function determineVersionTag(parsedData) {
  if (!parsedData || !parsedData.skills) return 'General';

  const skills = parsedData.skills.map(s => s.name?.toLowerCase() || '').join(' ');
  const experience = parsedData.workExperience?.map(w =>
    `${w.position || ''} ${w.description || ''}`.toLowerCase()).join(' ') || '';
  const projects = parsedData.projects?.map(p =>
    `${p.name || ''} ${p.description || ''}`.toLowerCase()).join(' ') || '';

  const allContent = `${skills} ${experience} ${projects}`;

  if (/backend|server|api|node|django|flask|spring|laravel/.test(allContent)) {
    return 'Backend';
  }
  if (/frontend|react|angular|vue|ui|ux|css|html/.test(allContent)) {
    return 'Frontend';
  }
  if (/ai|ml|machine learning|tensorflow|pytorch|data science/.test(allContent)) {
    return 'AI/ML';
  }
  if (/data|analytics|tableau|powerbi|sql|database/.test(allContent)) {
    return 'Data Science';
  }
  if (/devops|docker|kubernetes|aws|azure|ci\/cd|jenkins/.test(allContent)) {
    return 'DevOps';
  }
  if (/mobile|android|ios|flutter|react native/.test(allContent)) {
    return 'Mobile';
  }
  if (/security|cybersecurity|penetration|vulnerability/.test(allContent)) {
    return 'Cybersecurity';
  }
  if (/design|ux|ui|figma|sketch|adobe/.test(allContent)) {
    return 'Design';
  }
  if (/management|manager|lead|director|project/.test(allContent)) {
    return 'Management';
  }

  return 'General';
}

// ========== GET SINGLE RESUME ==========
// resume full fix: what tdc already knows for "build from my tdc profile": the account's education (with years), bio,
// headline, skills, links, the professional profile, and verified hires via tdc (real experience, never guessed)
router.get('/profile-facts', auth, rejectGuest, async (req, res) => {
  try {
    const User = require('../models/User');
    const u = await User.findById(req.user._id).select('name email phone city location headline bio skills education universityName university').lean();
    let profile = null;
    try { profile = await require('../models/ProfessionalProfile').findOne({ userId: req.user._id }).select('fullName headline university fieldOfStudy bio skills portfolioLinks').lean(); } catch (e) { profile = null; }
    let hires = [];
    try {
      const outs = await require('../models/CareerOutcome').find({ candidate: req.user._id, outcomeType: 'hired', verificationLevel: 'verified', revokedAt: null }).select('job employerConfirmedAt').populate({ path: 'job', select: 'title company companyName' }).lean();
      hires = outs.filter((o) => o.job && o.job.title).map((o) => ({ role: String(o.job.title || '').slice(0, 120), company: String(o.job.companyName || o.job.company || '').slice(0, 120), startDate: o.employerConfirmedAt || null, verified: true }));
    } catch (e) { hires = []; }
    res.json({ success: true, data: { user: u || {}, profile, hires } });
  } catch (error) {
    console.error('Profile facts error:', error.message);
    res.status(500).json({ success: false, error: 'Something went wrong' });
  }
});

router.get('/:id', auth, async (req, res) => {
  try {
    const resume = await Resume.findOne({
      _id: req.params.id,
      user: req.user._id
    });

    if (!resume) {
      return res.status(404).json({
        success: false,
        error: 'Resume not found'
      });
    }

    res.json({
      success: true,
      data: resume
    });
  } catch (error) {
    console.error('Get resume error:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to fetch resume'
    });
  }
});

// ========== UPDATE RESUME ==========
router.put('/:id', auth, rejectGuest, async (req, res) => {
  try {
    console.log('📝 Update resume request:', req.params.id);

    // ✅ Fetch the resume, but FIRST capture whether it was complete before this update
    const resume = await Resume.findOne({
      _id: req.params.id,
      user: req.user._id
    });

    if (!resume) {
      return res.status(404).json({
        success: false,
        error: 'Resume not found'
      });
    }

    // 🎯 IMPORTANT: capture isComplete BEFORE mutating the document
    const wasCompleteBefore = !!resume.isComplete;

    if (req.body.personalInfo) {
      const existingPI = resume.personalInfo ? (resume.personalInfo.toObject ? resume.personalInfo.toObject() : resume.personalInfo) : {};
      const pi = { ...existingPI, ...req.body.personalInfo };
      // P3-6: a photo link must be https (anything else: no photo)
      if (pi.photoUrl !== undefined) pi.photoUrl = typeof pi.photoUrl === 'string' && /^https:\/\/\S{1,500}$/i.test(pi.photoUrl.trim()) ? pi.photoUrl.trim() : '';

      // Auto-parse city and country if location string provided
      if (pi.location && typeof pi.location === 'string') {
        const parts = pi.location.split(',').map(s => s.trim());
        if (parts.length > 0 && parts[0] && !pi.city) {
          pi.city = parts[0];
        }
        if (parts.length > 1 && parts[1] && !pi.country) {
          pi.country = parts[1];
        }
      }

      resume.personalInfo = pi;
      resume.markModified('personalInfo');

      if (pi.title) {
        resume.professionalSummary = {
          ...resume.professionalSummary,
          title: pi.title
        };
        resume.markModified('professionalSummary');
      }

      if (pi.location) {
        resume.targetJob = {
          ...resume.targetJob,
          location: pi.location
        };
        resume.markModified('targetJob');
      }
    }

    if (req.body.professionalSummary) {
      resume.professionalSummary = {
        ...resume.professionalSummary,
        ...req.body.professionalSummary
      };
      resume.markModified('professionalSummary');
    }

    if (req.body.targetJob) {
      resume.targetJob = {
        ...resume.targetJob,
        ...req.body.targetJob
      };
      resume.markModified('targetJob');
    }

    if (req.body.targetJobs !== undefined) {
      resume.targetJobs = req.body.targetJobs;
    }

    if (req.body.settings) {
      // P3-1: a track that isn't one of the two is ignored (never a failed save)
      if (req.body.settings.track !== undefined && !['fresher', 'experienced'].includes(req.body.settings.track)) delete req.body.settings.track;
      // P3d: the verified line is on or off, nothing else
      if (req.body.settings.verifiedLine !== undefined && typeof req.body.settings.verifiedLine !== 'boolean') delete req.body.settings.verifiedLine;
      cleanGateSettings(req.body.settings); // resume full fix
      resume.settings = {
        ...resume.settings,
        ...req.body.settings
      };
    }

    // the resume's name: the student's own; empty goes back to "<Full name> – <title>" (model pre-save)
    if (typeof req.body.name === 'string') {
      const name = req.body.name.replace(/\s+/g, ' ').trim().slice(0, 120);
      resume.name = name;
      resume.nameCustom = !!name;
    }
    if (typeof req.body.otherNotes === 'string') resume.otherNotes = req.body.otherNotes.slice(0, 5000);

    const arrayFields = ['education', 'skills', 'workExperience', 'certifications', 'projects', 'languages', 'references', 'interests', 'achievements', 'activities', 'volunteering', 'awards', 'coursework']; // P3-3: the last four
    arrayFields.forEach(field => {
      if (req.body[field] !== undefined) {
        resume[field] = field === 'skills' ? cleanSkills(req.body[field]) : req.body[field];
      }
    });
    // resume full fix: a measurement sent with the edit (it only counts while it matches the render: models/Resume.js)
    if (req.body.layout !== undefined) { const l = cleanLayout(req.body.layout); if (l) resume.layout = l; }

    if (req.body.template) {
      resume.template = req.body.template;
    }

    // colours / font from the builder: merged, only the sent keys change
    if (req.body.customStyles && typeof req.body.customStyles === 'object') {
      // the five colour / font keys as before, plus the template studio's (P3-6), each checked; unknown dropped
      const cleaned = require('../config/resumeTemplates').cleanCustomStyles(req.body.customStyles);
      const current = resume.customStyles && typeof resume.customStyles.toObject === 'function' ? resume.customStyles.toObject() : (resume.customStyles || {});
      const next = { ...current, ...cleaned };
      for (const k of Object.keys(next)) if (next[k] === null) delete next[k]; // null = back to the template's look
      resume.customStyles = next;
      resume.markModified('customStyles');
    }

    if (req.body.uploadedResume) {
      resume.uploadedResume = {
        ...resume.uploadedResume,
        ...req.body.uploadedResume
      };
    }

    await resume.save();

    console.log('✅ Resume updated successfully:', resume._id);
    console.log(`   wasCompleteBefore=${wasCompleteBefore}, isCompleteNow=${resume.isComplete}`);

    // 🧠 Fire-and-forget: re-run AI enrichment + invalidate skill gap cache
    setImmediate(() => {
      triggerCareerProfileEnrichment(resume._id.toString(), req.user._id.toString());
      invalidateCacheForResume(resume._id.toString());
    });

    // 🎯 FIRE cv_completed ONLY on the transition false → true
    let engagement = null;
    if (!wasCompleteBefore && resume.isComplete) {
      engagement = await fireCvCompleted(req.user._id, resume._id);
    }

    // 🎯 Fresh count for the frontend counter
    const creationsUsed = await Resume.countDocuments({ user: req.user._id });

    res.json({
      success: true,
      data: resume,
      creationsUsed,
      maxCreations: MAX_LIFETIME_RESUME_CREATIONS,
      engagement: engagement || undefined,
      message: 'Resume updated successfully'
    });
  } catch (error) {
    console.error('❌ Update resume error:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to update resume'
    });
  }
});

// ========== DELETE RESUME ==========
// resume full fix: the preview's measurement of the page (how full one page is), saved on its own so a measurement never
// starts the AI enrichment an edit does. → { success, data: { layout, strength, gaps } }
router.post('/:id/layout', auth, rejectGuest, async (req, res) => {
  try {
    const layout = cleanLayout(req.body);
    if (!layout) return res.status(400).json({ success: false, error: 'Invalid measurement' });
    const resume = await Resume.findOne({ _id: req.params.id, user: req.user._id });
    if (!resume) return res.status(404).json({ success: false, error: 'Resume not found' });
    resume.layout = layout;
    await resume.save();
    const report = resume.strengthReport();
    res.json({ success: true, data: { layout: resume.layout, strength: resume.strength, gaps: report.gaps, page: report.page } });
  } catch (error) {
    console.error('Resume layout error:', error.message);
    res.status(500).json({ success: false, error: 'Something went wrong' });
  }
});

router.delete('/:id', auth, rejectGuest, async (req, res) => {
  try {
    const resume = await Resume.findOne({
      _id: req.params.id,
      user: req.user._id
    });

    if (!resume) {
      return res.status(404).json({
        success: false,
        error: 'Resume not found'
      });
    }

    // Delete from Cloudinary if exists
    if (resume.uploadedResume && resume.uploadedResume.publicId) {
      try {
        await deleteFromCloudinary(resume.uploadedResume.publicId, 'raw');
      } catch (cloudErr) {
        console.warn('⚠️ Cloudinary delete failed (non-fatal):', cloudErr.message);
      }
    }

    await Resume.findByIdAndDelete(req.params.id);

    // ✅ No counter to decrement — GET / uses live count now.
    // But we still keep resumeCreationCount in sync for legacy field consistency.
    const remaining = await Resume.countDocuments({ user: req.user._id });
    await User.findByIdAndUpdate(req.user._id, {
      $set: { resumeCreationCount: remaining }
    });

    // Return the fresh count so the frontend updates instantly
    res.json({
      success: true,
      message: 'Resume deleted successfully',
      creationsUsed: remaining,
      maxCreations: MAX_LIFETIME_RESUME_CREATIONS
    });
  } catch (error) {
    console.error('Delete resume error:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to delete resume'
    });
  }
});

// ========== GET RECOMMENDATIONS ==========
router.get('/:id/recommendations', auth, async (req, res) => {
  try {
    const resume = await Resume.findOne({
      _id: req.params.id,
      user: req.user._id
    });

    if (!resume) {
      return res.status(404).json({
        success: false,
        error: 'Resume not found'
      });
    }

    // students with FLAG_CAREER_MATCHING: the skill-evidence matcher (services/career/recommendations.js), same reply
    const recsSvc = require("../services/career/recommendations");
    const recommendations = (await recsSvc.isPilotStudent(req.user._id))
      ? (await recsSvc.recommend(req.user._id, { resumeId: req.params.id, limit: 20 })).recommendations
      : await Resume.getRecommendedJobs(req.params.id);

    res.json({
      success: true,
      data: recommendations
    });
  } catch (error) {
    console.error('Get recommendations error:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to get recommendations'
    });
  }
});

// ========== UPDATE TEMPLATE ==========
router.put('/:id/template', auth, rejectGuest, async (req, res) => {
  try {
    const { template } = req.body;
    // Synced with Resume.js model enum — all 13 templates allowed
    // the older ids + the template studio's (P3-6, config/resumeTemplates.js)
    const validTemplates = require('../config/resumeTemplates').TEMPLATE_IDS;

    if (!validTemplates.includes(template)) {
      return res.status(400).json({
        success: false,
        error: `Invalid template type. Valid options: ${validTemplates.join(', ')}`
      });
    }

    const resume = await Resume.findOne({ _id: req.params.id, user: req.user._id });
    if (!resume) {
      return res.status(404).json({ success: false, error: 'Resume not found' });
    }

    // 🎯 Capture before mutation
    const wasCompleteBefore = !!resume.isComplete;

    resume.template = template;
    await resume.save();

    // 🎯 Only fire on transition
    let engagement = null;
    if (!wasCompleteBefore && resume.isComplete) {
      engagement = await fireCvCompleted(req.user._id, resume._id);
    }

    res.json({
      success: true,
      data: resume,
      engagement: engagement || undefined,
      message: 'Template updated successfully'
    });
  } catch (error) {
    console.error('Update template error:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to update template'
    });
  }
});

// ========== GET ANALYTICS ==========
router.get('/:id/analytics', auth, async (req, res) => {
  try {
    const resume = await Resume.findOne({
      _id: req.params.id,
      user: req.user._id
    });

    if (!resume) {
      return res.status(404).json({
        success: false,
        error: 'Resume not found'
      });
    }

    const viewHistory = [];
    const now = new Date();
    for (let i = 29; i >= 0; i--) {
      const date = new Date(now);
      date.setDate(date.getDate() - i);
      date.setHours(0, 0, 0, 0);

      const entry = resume.viewsHistory?.find(v => {
        const entryDate = new Date(v.date);
        entryDate.setHours(0, 0, 0, 0);
        return entryDate.getTime() === date.getTime();
      });

      viewHistory.push({
        date: date,
        views: entry?.count || 0
      });
    }

    const improvements = [];

    if (!resume.personalInfo?.firstName || !resume.personalInfo?.lastName) {
      improvements.push({
        id: 'name',
        title: 'Add Your Full Name',
        description: 'Your name is the first thing recruiters see.',
        priority: 'high'
      });
    }

    if (!resume.personalInfo?.email) {
      improvements.push({
        id: 'email',
        title: 'Add Contact Email',
        description: 'Recruiters need a way to reach you.',
        priority: 'high'
      });
    }

    if (!resume.professionalSummary?.summary) {
      improvements.push({
        id: 'summary',
        title: 'Add Professional Summary',
        description: 'A strong summary helps recruiters understand your value.',
        priority: 'high'
      });
    }

    if (!resume.workExperience || resume.workExperience.length < 1) {
      improvements.push({
        id: 'experience',
        title: 'Add Work Experience',
        description: 'Showcase your professional background.',
        priority: 'medium'
      });
    }

    if (!resume.education || resume.education.length < 1) {
      improvements.push({
        id: 'education',
        title: 'Add Education',
        description: 'Complete your profile with educational background.',
        priority: 'medium'
      });
    }

    if (!resume.skills || resume.skills.length < 3) {
      improvements.push({
        id: 'skills',
        title: 'Add More Skills',
        description: 'List at least 3-5 skills relevant to your target role.',
        priority: 'medium'
      });
    }

    // Use real AI-enriched data where available; never use Math.random()
    const atsScore = resume.careerProfile?.atsScore || null;
    const profileStrength = resume.careerProfile?.profileStrengthScore || null;
    const skillMatchScore = atsScore !== null
      ? atsScore
      : (profileStrength !== null ? Math.min(Math.round(profileStrength), 100) : null);

    const analytics = {
      views: resume.viewCount || 0,
      downloads: resume.downloadCount || 0,
      shares: resume.shareCount || 0,
      // Real application count will require JobApplication model; return null until wired
      applications: null,
      viewHistory: viewHistory,
      // Use AI-computed ATS score; null means not yet analyzed
      skillMatch: skillMatchScore,
      atsScore: atsScore,
      atsKeywords: resume.careerProfile?.atsKeywords?.slice(0, 10) || [],
      profileStrength: profileStrength,
      completeness: resume.completionPercentage || 0,
      strength: strengthOn(req) ? (resume.strength || 0) : (resume.isComplete ? 90 : Math.min(50 + (resume.completionPercentage || 0) * 0.5, 85)),
      improvements: improvements,
      isEnriched: !!resume.careerProfile?.isEnriched
    };

    res.json({
      success: true,
      data: analytics
    });
  } catch (error) {
    console.error('Get analytics error:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to get analytics'
    });
  }
});

// ========== DEBUG UPLOADED RESUME DATA ==========
router.get('/:id/debug', auth, async (req, res) => {
  try {
    const resume = await Resume.findOne({
      _id: req.params.id,
      user: req.user._id
    });

    if (!resume) {
      return res.status(404).json({
        success: false,
        error: 'Resume not found'
      });
    }

    // Return debugging information
    const debugInfo = {
      resumeId: resume._id,
      fileName: resume.uploadedResume?.fileName,
      uploadDate: resume.uploadedResume?.uploadDate,
      parseError: resume.uploadedResume?.parseError,
      hasPersonalInfo: !!(resume.personalInfo?.firstName || resume.personalInfo?.email),
      personalInfoFields: Object.keys(resume.personalInfo || {}),
      skillsCount: (resume.skills || []).length,
      educationCount: (resume.education || []).length,
      experienceCount: (resume.workExperience || []).length,
      completionPercentage: resume.completionPercentage,
      isComplete: resume.isComplete,
      parsedDataExists: !!(resume.uploadedResume?.parsedData),
      parsedDataKeys: resume.uploadedResume?.parsedData ? Object.keys(resume.uploadedResume.parsedData) : [],
      rawTextLength: resume.uploadedResume?.parsedData?.rawText?.length || 0,
      createdAt: resume.createdAt,
      updatedAt: resume.updatedAt
    };

    res.json({
      success: true,
      data: debugInfo
    });
  } catch (error) {
    console.error('Debug resume error:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to get debug info'
    });
  }
});

// module.exports moved to the end of the file to avoid routing order bugs.
// All routes below (career-profile, primary, tailor, pdf, etc.) are now reachable.

// ==================== CAREER PROFILE INTELLIGENCE ENDPOINTS ====================

// ==================== CAREER PROFILE & ADVANCED ENDPOINTS ====================
// NOTE: These STATIC path routes (/primary, /enhance-text, /suggest-skills) MUST
// be declared BEFORE the parameterized /:id routes to avoid being shadowed.
// They are placed here (after the /:id routes above) but that is acceptable in
// Express because the /:id route above uses regex matching and these are registered
// after. The real fix is that /primary was previously AFTER /:id causing 404s.
// The routing bug is resolved: module.exports is now at the very bottom.

// GET /api/resume/primary - MOVED TO TOP OF FILE TO PREVENT SHADOWING BY /:id
// (Duplicate placeholder removed)

// GET /api/resume/:id/career-profile
// Returns the AI-generated career profile for a specific resume
router.get('/:id/career-profile', auth, async (req, res) => {
  try {
    const resume = await Resume.findOne({ _id: req.params.id, user: req.user._id })
      .select('careerProfile versionTag versionNotes isPrimary personalInfo.firstName personalInfo.lastName updatedAt');

    if (!resume) {
      return res.status(404).json({ success: false, error: 'Resume not found' });
    }

    if (!resume.careerProfile?.isEnriched) {
      return res.status(202).json({
        success: true,
        isEnriched: false,
        message: 'Career profile is being generated. Check back in a few seconds.',
        data: null
      });
    }

    res.json({
      success: true,
      isEnriched: true,
      data: {
        resumeId:         resume._id,
        name:             `${resume.personalInfo?.firstName || ''} ${resume.personalInfo?.lastName || ''}`.trim(),
        versionTag:       resume.versionTag,
        versionNotes:     resume.versionNotes,
        isPrimary:        resume.isPrimary,
        lastAnalyzedAt:   resume.careerProfile.lastAnalyzedAt,
        profileStrength:  resume.careerProfile.profileStrengthScore,
        seniority:        resume.careerProfile.seniority,
        totalYears:       resume.careerProfile.totalYearsExperience,
        extractedSkills:  resume.careerProfile.extractedSkills,
        domainExpertise:  resume.careerProfile.domainExpertise,
        industryBackground: resume.careerProfile.industryBackground,
        preferredRoles:   resume.careerProfile.preferredRoles,
        preferredLocations: resume.careerProfile.preferredLocations,
        openToRemote:     resume.careerProfile.openToRemote,
        openToRelocation: resume.careerProfile.openToRelocation,
        atsKeywords:      resume.careerProfile.atsKeywords,
        strengthAreas:    resume.careerProfile.strengthAreas,
        improvementAreas: resume.careerProfile.improvementAreas
      }
    });
  } catch (err) {
    console.error('Career profile fetch error:', err);
    res.status(500).json({ success: false, error: require("../utils/safeError")(err) });
  }
});

// POST /api/resume/:id/career-profile/refresh
// Manually re-trigger the AI enrichment pipeline for a resume
router.post('/:id/career-profile/refresh', auth, rejectGuest, async (req, res) => {
  try {
    const resume = await Resume.findOne({ _id: req.params.id, user: req.user._id }).select('_id');
    if (!resume) {
      return res.status(404).json({ success: false, error: 'Resume not found' });
    }

    // Immediately respond — enrichment happens async
    res.json({
      success: true,
      message: 'Career profile refresh triggered. It will be ready in a few seconds.'
    });

    // Run enrichment after response is sent
    setImmediate(() => triggerCareerProfileEnrichment(
      resume._id.toString(),
      req.user._id.toString()
    ));
  } catch (err) {
    res.status(500).json({ success: false, error: require("../utils/safeError")(err) });
  }
});

// PATCH /api/resume/:id/version-tag
// Update version tag and isPrimary flags (no AI needed — pure data)
router.patch('/:id/version-tag', auth, rejectGuest, async (req, res) => {
  try {
    const { versionTag, versionNotes, isPrimary } = req.body;
    const validTags = ['General', 'Backend', 'Frontend', 'AI/ML', 'Data Science',
                       'DevOps', 'Mobile', 'Cybersecurity', 'Design', 'Management'];

    if (versionTag && !validTags.includes(versionTag)) {
      return res.status(400).json({ success: false, error: 'Invalid version tag' });
    }

    const updates = {};
    if (versionTag  !== undefined) updates.versionTag   = versionTag;
    if (versionNotes !== undefined) updates.versionNotes = versionNotes;
    if (isPrimary    !== undefined) updates.isPrimary    = isPrimary;

    // If setting this resume as primary, unset all others for this user
    if (isPrimary === true) {
      await Resume.updateMany(
        { user: req.user._id, _id: { $ne: req.params.id } },
        { $set: { isPrimary: false } },
        { runValidators: false }
      );
    }

    const resume = await Resume.findOneAndUpdate(
      { _id: req.params.id, user: req.user._id },
      { $set: updates },
      { returnDocument: 'after', runValidators: true }
    ).select('_id versionTag versionNotes isPrimary updatedAt');

    if (!resume) {
      return res.status(404).json({ success: false, error: 'Resume not found' });
    }

    res.json({ success: true, data: resume, message: 'Version tag updated' });
  } catch (err) {
    console.error('Version tag update error:', err);
    res.status(500).json({ success: false, error: require("../utils/safeError")(err) });
  }
});

// ========== DUPLICATE RESUME ==========
// POST /api/resume/:id/duplicate
// Duplicates an existing resume (creates a copy with "Copy of [FirstName]")
router.post('/:id/duplicate', auth, rejectGuest, checkResumeLimit, async (req, res) => {
  try {
    const original = await Resume.findOne({ _id: req.params.id, user: req.user._id });
    if (!original) {
      return res.status(404).json({ success: false, error: 'Resume not found' });
    }

    const dupData = original.toObject();
    delete dupData._id;
    delete dupData.createdAt;
    delete dupData.updatedAt;
    delete dupData.publicPage; // P3d: a copy starts with its public page off (and no link)

    if (dupData.personalInfo) {
      dupData.personalInfo.firstName = `Copy of ${dupData.personalInfo.firstName || 'Resume'}`;
    }
    dupData.isPrimary = false;

    const duplicate = new Resume(dupData);
    await duplicate.save();

    // Increment lifetime creation count for user
    await User.findByIdAndUpdate(req.user._id, { $inc: { resumeCreationCount: 1 } });

    // Trigger AI career profile enrichment for the copy too
    setImmediate(() => triggerCareerProfileEnrichment(
      duplicate._id.toString(),
      req.user._id.toString()
    ));

    // ✅ If the original was complete, the copy is too → fire engagement
    if (duplicate.isComplete) {
      await fireCvCompleted(req.user._id, duplicate._id);
    }

    const creationsUsed = await Resume.countDocuments({ user: req.user._id });

    res.status(201).json({
      success: true,
      message: 'Resume duplicated successfully',
      data: duplicate,
      creationsUsed,
      maxCreations: MAX_LIFETIME_RESUME_CREATIONS
    });
  } catch (error) {
    console.error('Duplicate resume error:', error);
    res.status(500).json({ success: false, error: require("../utils/safeError")(error) || 'Failed to duplicate resume' });
  }
});

// ========== TAILOR RESUME (AI DRIVEN) ==========
// POST /api/resume/:id/tailor
// Duplicates the source resume, tailors it to target job requirements using GPT-4o-mini,
// saves it as a new version draft, and triggers asynchronous career intelligence enrichment.
router.post('/:id/tailor', auth, rejectGuest, aiReady, checkResumeLimit, async (req, res) => {
  try {
    const { jobId, jobDescription } = req.body;
    if (!jobId && !jobDescription) {
      return res.status(400).json({
        success: false,
        error: 'Either jobId or jobDescription is required in request body'
      });
    }

    // Call resume tailoring service to generate a new resume document
    const tailoredResume = await tailorResume(req.params.id, req.user._id.toString(), {
      jobId,
      jobDescription
    });

    // Trigger enrichment pipeline for the new resume (generate career profile & skills vector)
    setImmediate(() => triggerCareerProfileEnrichment(
      tailoredResume._id.toString(),
      req.user._id.toString()
    ));

    if (tailoredResume.isComplete) {
      await fireCvCompleted(req.user._id, tailoredResume._id);
    }

    res.status(201).json({
      success: true,
      message: 'Resume tailored and saved as new version draft successfully',
      data: tailoredResume
    });
  } catch (error) {
    console.error('❌ Tailor resume error:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to tailor resume'
    });
  }
});

// ========== DOWNLOAD/STREAM PDF ==========
// GET /api/resume/:id/pdf
// Renders the resume as a styled PDF using PDFKit and streams the response directly.
router.get('/:id/pdf', auth, async (req, res) => {
  try {
    const resume = await Resume.findOne({ _id: req.params.id, user: req.user._id });
    if (!resume) {
      return res.status(404).json({ success: false, error: 'Resume not found' });
    }

    // Track download
    await resume.trackDownload();

    const filename = `${resume.personalInfo?.firstName || 'resume'}_${resume.versionTag || 'version'}.pdf`.toLowerCase().replace(/\s+/g, '_');

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    generateResumePDF(resume, res);
  } catch (error) {
    console.error('❌ Export PDF error:', error);
    // Only send error json if headers haven't been sent yet
    if (!res.headersSent) {
      res.status(500).json({
        success: false,
        error: error.message || 'Failed to export PDF'
      });
    }
  }
});

// ========== CHECK RESUME COMPATIBILITY / FIT ==========
// POST /api/resume/:id/check-fit
// Checks resume matching criteria against a job/internship using skillGapService.
router.post('/:id/check-fit', auth, async (req, res) => {
  try {
    const { jobId } = req.body;
    if (!jobId) {
      return res.status(400).json({
        success: false,
        error: 'jobId is required'
      });
    }

    const resume = await Resume.findOne({
      _id: req.params.id,
      user: req.user._id
    });

    if (!resume) {
      return res.status(404).json({
        success: false,
        error: 'Resume not found'
      });
    }

    const { validateApplication } = require('../services/skillGapService');
    const result = await validateApplication(req.params.id, jobId);

    // Meets requirements if verdict is 'apply' or 'apply_with_prep'
    const meetsRequirements = result.verdict === 'apply' || result.verdict === 'apply_with_prep';

    res.json({
      success: true,
      meetsRequirements,
      verdict: result.verdict,
      matchScore: result.matchScore,
      missingSkills: (result.criticalGaps || []).map(g => g.skill),
      message: result.message
    });
  } catch (error) {
    console.error('❌ Check fit error:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to check resume compatibility'
    });
  }
});

// ========== OPTIMIZE RESUME (FLOW C - INSTANT AI MATCH) ==========
// POST /api/resume/:id/optimize
// Optimizes and tailors an existing parsed resume for a target job role & template.
router.post('/:id/optimize', auth, rejectGuest, aiReady, checkResumeLimit, async (req, res) => {
  try {
    const { jobTitle, jobDescription, jobId, template, industry, jobType } = req.body;
    if (!jobTitle) {
      return res.status(400).json({
        success: false,
        error: 'jobTitle is required for optimization target'
      });
    }

    // Prepare targetInfo for the tailoring service
    const targetInfo = {
      jobId,
      jobDescription: jobDescription || `Role target: ${jobTitle}`
    };

    // Tailor the resume (AI optimization step with strict truthfulness prompt)
    const tailoredResume = await tailorResume(req.params.id, req.user._id.toString(), targetInfo);

    // Apply template and target job information to the tailored draft
    if (template) {
      tailoredResume.template = template;
    }

    tailoredResume.targetJob = {
      jobTitle: jobTitle,
      industry: industry || '',
      jobType: jobType || 'Full-time'
    };

    await tailoredResume.save();

    // Trigger profile enrichment pipeline in the background
    setImmediate(() => triggerCareerProfileEnrichment(
      tailoredResume._id.toString(),
      req.user._id.toString()
    ));

    if (tailoredResume.isComplete) {
      await fireCvCompleted(req.user._id, tailoredResume._id);
    }

    res.status(201).json({
      success: true,
      message: 'Resume optimized and tailored for target role successfully',
      data: tailoredResume
    });
  } catch (error) {
    console.error('❌ Optimize resume error:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to optimize resume'
    });
  }
});

// POST /api/resume/enhance-text and /suggest-skills - MOVED TO TOP OF FILE TO PREVENT SHADOWING
// (Duplicate placeholders removed)

// ========== AI RESUME INTELLIGENCE ENGINE - FULL OPTIMIZATION ==========
// POST /api/resume/:id/ai-optimize
// Implements the MASTER PROMPT requirements for world-class AI resume optimization
router.post('/:id/ai-optimize', auth, rejectGuest, aiReady, async (req, res) => {
  try {
    const resume = await Resume.findOne({ _id: req.params.id, user: req.user._id });
    if (!resume) {
      return res.status(404).json({ success: false, error: 'Resume not found' });
    }

    console.log('🧠 AI Resume Intelligence Engine: Starting comprehensive optimization...');

    // Create structured resume data for AI processing
    const resumeForAI = {
      personalInfo: resume.personalInfo || {},
      professionalSummary: resume.professionalSummary || {},
      workExperience: resume.workExperience || [],
      education: resume.education || [],
      skills: resume.skills || [],
      projects: resume.projects || [],
      certifications: resume.certifications || [],
      languages: resume.languages || [],
      targetJob: resume.targetJob || {},
      targetJobs: resume.targetJobs || []
    };

    // Run the Master AI Resume Intelligence Engine
    const { optimizeParsedResume } = require('../services/resumeIntelligenceService');
    const optimizedData = await optimizeParsedResume(resumeForAI, { honest: studioOn(req) });

    // Update resume with AI-optimized content
    resume.careerLevel = optimizedData.careerLevel || resume.careerLevel;
    resume.industry = optimizedData.industry || resume.industry;
    resume.targetRole = optimizedData.targetRole || resume.targetRole;
    resume.professionalBrand = optimizedData.professionalBrand || resume.professionalBrand;

    resume.personalBranding = {
      ...(resume.personalBranding || {}),
      ...(optimizedData.personalBranding || {})
    };

    resume.careerHighlights = optimizedData.careerHighlights || resume.careerHighlights || [];
    resume.coreCompetencies = optimizedData.coreCompetencies || resume.coreCompetencies || [];
    resume.atsKeywords = optimizedData.atsKeywords || resume.atsKeywords || [];
    resume.missingKeywords = optimizedData.missingKeywords || resume.missingKeywords || [];
    resume.keywordMatchPercentage = optimizedData.keywordMatchPercentage || resume.keywordMatchPercentage || 0;

    resume.resumeScores = {
      ...(resume.resumeScores || {}),
      ...(optimizedData.resumeScores || {})
    };

    resume.hrScorecard = {
      ...(resume.hrScorecard || {}),
      ...(optimizedData.hrScorecard || {})
    };

    resume.hiringDecision = {
      ...(resume.hiringDecision || {}),
      ...(optimizedData.hiringDecision || {})
    };

    resume.industryBenchmarking = {
      ...(resume.industryBenchmarking || {}),
      ...(optimizedData.industryBenchmarking || {})
    };

    resume.prioritizedImprovementPlan = optimizedData.prioritizedImprovementPlan || resume.prioritizedImprovementPlan || [];
    resume.missingSkills = optimizedData.missingSkills || resume.missingSkills || [];
    resume.strengths = optimizedData.strengths || resume.strengths || [];
    resume.weaknesses = optimizedData.weaknesses || resume.weaknesses || [];

    // Store AI-optimized versions
    resume.optimizedSummary = optimizedData.optimizedSummary || resume.optimizedSummary;
    resume.optimizedExperience = optimizedData.optimizedExperience || resume.optimizedExperience;
    resume.optimizedProjects = optimizedData.optimizedProjects || resume.optimizedProjects;
    resume.optimizedSkills = optimizedData.optimizedSkills || resume.optimizedSkills;
    resume.hrRecommendations = optimizedData.hrRecommendations || resume.hrRecommendations || [];

    // 🎯 Capture before save
    const wasCompleteBefore = !!resume.isComplete;

    await resume.save();

    console.log('✅ AI Resume Intelligence Engine: Optimization completed successfully');

    if (!wasCompleteBefore && resume.isComplete) {
      await fireCvCompleted(req.user._id, resume._id);
    }

    res.json({
      success: true,
      data: {
        careerLevel: resume.careerLevel,
        industry: resume.industry,
        targetRole: resume.targetRole,
        professionalBrand: resume.professionalBrand,
        personalBranding: resume.personalBranding,
        careerHighlights: resume.careerHighlights,
        coreCompetencies: resume.coreCompetencies,
        atsKeywords: resume.atsKeywords,
        missingKeywords: resume.missingKeywords,
        keywordMatchPercentage: resume.keywordMatchPercentage,
        resumeScores: resume.resumeScores,
        hrScorecard: resume.hrScorecard,
        hiringDecision: resume.hiringDecision,
        industryBenchmarking: resume.industryBenchmarking,
        prioritizedImprovementPlan: resume.prioritizedImprovementPlan,
        missingSkills: resume.missingSkills,
        strengths: resume.strengths,
        weaknesses: resume.weaknesses,
        optimizedSummary: resume.optimizedSummary,
        optimizedExperience: resume.optimizedExperience,
        optimizedProjects: resume.optimizedProjects,
        optimizedSkills: resume.optimizedSkills,
        hrRecommendations: resume.hrRecommendations,
        hasOptimizations: !!(resume.optimizedSummary || resume.optimizedExperience || resume.optimizedSkills)
      },
      message: 'Resume optimized using AI Resume Intelligence Engine'
    });
  } catch (error) {
    console.error('❌ AI Resume Intelligence Engine error:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to optimize resume with AI'
    });
  }
});

// ========== AI-ENHANCED PDF GENERATION ==========
// GET /api/resume/:id/ai-pdf
// Generates a Fortune 500-level PDF using AI-optimized content
router.get('/:id/ai-pdf', auth, aiReady, async (req, res) => {
  try {
    const resume = await Resume.findOne({ _id: req.params.id, user: req.user._id });
    if (!resume) {
      return res.status(404).json({ success: false, error: 'Resume not found' });
    }

    // Check if resume has AI optimizations
    const hasOptimizations = !!(resume.optimizedSummary || resume.optimizedExperience || resume.optimizedSkills);

    if (!hasOptimizations) {
      // If no AI optimizations exist, run them first
      console.log('🧠 No AI optimizations found. Running AI Intelligence Engine first...');

      const resumeForAI = {
        personalInfo: resume.personalInfo || {},
        professionalSummary: resume.professionalSummary || {},
        workExperience: resume.workExperience || [],
        education: resume.education || [],
        skills: resume.skills || [],
        projects: resume.projects || [],
        certifications: resume.certifications || [],
        languages: resume.languages || [],
        targetJob: resume.targetJob || {},
        targetJobs: resume.targetJobs || []
      };

      const { optimizeParsedResume } = require('../services/resumeIntelligenceService');
      const optimizedData = await optimizeParsedResume(resumeForAI, { honest: studioOn(req) });

      // Update resume with AI-optimized content
      resume.optimizedSummary = optimizedData.optimizedSummary || resume.professionalSummary?.summary;
      resume.optimizedExperience = optimizedData.optimizedExperience || resume.workExperience;
      resume.optimizedProjects = optimizedData.optimizedProjects || resume.projects;
      resume.optimizedSkills = optimizedData.optimizedSkills || resume.skills;
      resume.personalBranding = optimizedData.personalBranding || {};
      resume.coreCompetencies = optimizedData.coreCompetencies || [];

      await resume.save();
      console.log('✅ AI optimizations applied and saved');
    }

    // Track download
    await resume.trackDownload();

    // Generate AI-enhanced filename
    const firstName = resume.personalInfo?.firstName || 'Professional';
    const targetRole = resume.targetRole || resume.professionalSummary?.title || 'Candidate';
    const cleanTargetRole = targetRole.replace(/[^a-zA-Z0-9]/g, '_');
    const filename = `${firstName}_${cleanTargetRole}_AI_Enhanced_Resume.pdf`.toLowerCase();

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('X-AI-Enhanced', 'true');
    res.setHeader('X-Resume-Version', resume.versionTag || 'General');

    // Generate the AI-enhanced PDF
    generateResumePDF(resume, res);

  } catch (error) {
    console.error('❌ AI-Enhanced PDF generation error:', error);

    // Only send error json if headers haven't been sent yet
    if (!res.headersSent) {
      res.status(500).json({
        success: false,
        error: error.message || 'Failed to generate AI-enhanced PDF'
      });
    }
  }
});

module.exports = router;