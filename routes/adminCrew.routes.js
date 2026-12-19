// routes/adminCrew.routes.js
const express = require('express');
const router = express.Router();
const auth = require('../middleware/auth.middleware');

// ─── Models ───
const User = require('../models/User');
const EngagementProfile = require('../models/EngagementProfile');
const PartnerPost = require('../models/PartnerPost');
const PartnerApplication = require('../models/PartnerApplication');
const AmbassadorWebApplication = require('../models/AmbassadorWebApplication');
const webApplication = require('../services/crew/webApplication');
const Campaign = require('../models/Campaign');
const Credential = require('../models/Credential');
const UserBadge = require('../models/UserBadge');
const PointsLedger = require('../models/PointsLedger');

// ─── Services ───
const pointsService = require('../services/engagement/points');
const badgesService = require('../services/engagement/badges');

// ─── Admin guard: signed out → 401, not an admin → 403 (middleware/adminAccount.js) ───
router.use(auth, require('../middleware/adminAccount'));

// ─── P2 helpers ───
const LETTERS = new Set(['letter', 'recommendation']);
const isOid = (v) => /^[0-9a-f]{24}$/i.test(String(v || ''));
const v2For = (userId) => require('../config/featureFlags').isEnabled('ambassadorV2', { id: String(userId), role: 'student' });

// the University id of an application: stored (P2), or found by the name (older applications)
async function universityIdOf(app) {
  if (app.universityId) return app.universityId;
  const name = String(app.university || '').trim();
  if (!name) return null;
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const u = await require('../models/University').findOne({ name: { $regex: `^${esc}$`, $options: 'i' } }).select('_id').lean();
  return u ? u._id : null;
}

// P2: tell the student (ambassadorV2 on for them) that their application was reviewed. A personal push.
async function notifyApplicant(app) {
  if (!app?.user || !v2For(app.user)) return;
  const approved = app.status === 'approved';
  const title = approved ? "you're in: tdc ambassador" : 'your ambassador application';
  const body = approved
    ? 'welcome to the crew. open your ambassador hub to get started.'
    : (app.reviewNote ? `not this time: ${app.reviewNote}` : 'not this time. you can apply again in 30 days.');
  try {
    await require('../services/engagement/pushGateway').send(app.user, {
      type: 'crew_application', budgetClass: 'personal', essential: true, title, body,
      data: { route: 'Points', params: {}, crewApplication: app.status },
    });
  } catch (e) {
    console.error('[adminCrew] application push failed:', e.message);
  }
}

// ═══════════════════════════════════════════════════════════
// INBOX — combined feed of pending posts + applications
// ═══════════════════════════════════════════════════════════
router.get('/inbox', async (req, res) => {
  try {
    const [posts, apps, webApps] = await Promise.all([
      PartnerPost.find({ status: 'pending' })
        .populate('user', 'name email profileImage')
        .sort({ createdAt: 1 })
        .lean(),
      PartnerApplication.find({ status: 'pending' })
        .populate('user', 'name email profileImage')
        .sort({ createdAt: 1 })
        .lean(),
      // the public website form (no account): services/crew/webApplication.js
      AmbassadorWebApplication.find({ status: 'pending' }).sort({ createdAt: 1 }).limit(500).lean(),
    ]);

    const items = [
      ...posts.map((p) => ({
        _id: p._id,
        kind: 'post',
        user: p.user,
        platform: p.platform,
        url: p.url,
        screenshotUrl: p.screenshotUrl,
        summary: p.kind === 'moment' ? 'campus moment' : `${p.platform} post`,
        createdAt: p.createdAt,
        // P2-5 (additive): a campus moment (photo + caption)
        postKind: p.kind || 'link',
        caption: p.caption || '',
        imageUrl: p.imageUrl || '',
      })),
      ...apps.map((a) => ({
        _id: a._id,
        kind: 'application',
        user: a.user,
        university: a.university,
        handle: a.handle,
        why: a.why,
        summary: 'partner application',
        createdAt: a.createdAt,
        // P2-3 (additive): the in-app application's details
        universityId: a.universityId || null,
        whyChips: a.whyChips || [],
        groups: a.groups || [],
        source: a.source || 'form',
        appliedAt: a.appliedAt || a.createdAt,
      })),
      ...webApps.map(webApplication.inboxItem),
    ];

    // Overdue first, then oldest first
    items.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));

    res.json(items);
  } catch (err) {
    console.error('[adminCrew/inbox]', err);
    res.status(500).json({ message: require("../utils/safeError")(err) });
  }
});

// ═══════════════════════════════════════════════════════════
// PARTNERS
// ═══════════════════════════════════════════════════════════
router.get('/partners', async (req, res) => {
  try {
    // P2 (additive): ?university=<University id or name>: by the stored id, older partners by the name
    const filter = { 'partner.type': { $in: ['ambassador', 'influencer'] } };
    const uniQ = String(req.query.university || '').trim();
    if (uniQ) {
      const or = [];
      let name = uniQ;
      if (/^[0-9a-f]{24}$/i.test(uniQ)) {
        or.push({ 'partner.universityId': uniQ });
        const u = await require('../models/University').findById(uniQ).select('name').lean();
        name = u?.name || '';
      }
      if (name) or.push({ 'partner.university': { $regex: `^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' } });
      filter.$or = or.length ? or : [{ _id: null }];
    }
    const monthStart = require('../services/crew/ambassador').karachiMonthStart(new Date());
    const profiles = await EngagementProfile.find(filter)
      .populate('user', 'name email profileImage university')
      .lean();

    const results = await Promise.all(
      profiles.map(async (p) => {
        const userIds = await User.find({ referredBy: p.user?._id }).distinct('_id');
        const totalReferred = userIds.length;
        const firstSorts = await EngagementProfile.countDocuments({
          user: { $in: userIds },
          sortedCount: { $gte: 1 },
        });
        const sortedPercent =
          totalReferred > 0 ? Math.round((firstSorts / totalReferred) * 100) : 0;
        const approvedPosts = await PartnerPost.countDocuments({
          user: p.user?._id,
          status: 'approved',
        });
        // P2 (additive): friends who joined with the code and verified their e-mail (all time / this month)
        const [verified, verifiedThisMonth] = await Promise.all([
          User.countDocuments({ referredBy: p.user?._id, emailVerified: true }),
          User.countDocuments({ referredBy: p.user?._id, emailVerified: true, createdAt: { $gte: monthStart } }),
        ]);

        return {
          _id: p._id,
          user: p.user,
          partner: p.partner,
          points: p.points,
          level: p.level,
          stats: {
            referralsCredited: totalReferred,
            firstSorts,
            sortedPercent,
            approvedPosts,
            verified,
            verifiedThisMonth,
          },
        };
      })
    );

    res.json(results);
  } catch (err) {
    console.error('[adminCrew/partners]', err);
    res.status(500).json({ message: require("../utils/safeError")(err) });
  }
});

// ADD partner
router.post('/partners', async (req, res) => {
  try {
    const { university, handle } = req.body;
    // feat/crew-admin-redesign: the e-mail as typed (any case, spaces) finds the account; only the two partner types
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const type = req.body.type;
    if (!email || !type) {
      return res.status(400).json({ message: 'email and type required' });
    }
    if (!['ambassador', 'influencer'].includes(type)) return res.status(400).json({ message: 'type must be ambassador or influencer' });

    const esc = email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const user = await User.findOne({ email: { $regex: `^${esc}$`, $options: 'i' } });
    if (!user) return res.status(404).json({ message: 'no account with this e-mail' });

    await EngagementProfile.findOneAndUpdate(
      { user: user._id },
      {
        $setOnInsert: { user: user._id },
        $set: {
          'partner.type': type,
          'partner.since': new Date(),
          'partner.university': university || '',
          'partner.handle': handle || '',
          'partner.addedBy': req.userId,
        },
      },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
    );

    res.json({ ok: true, user: { _id: user._id, name: user.name, email: user.email } });
  } catch (err) {
    res.status(500).json({ message: require("../utils/safeError")(err) });
  }
});

// REMOVE partner
router.delete('/partners/:userId', async (req, res) => {
  try {
    await EngagementProfile.updateOne(
      { user: req.params.userId },
      { $set: { 'partner.type': 'none' } }
    );
    res.status(204).end();
  } catch (err) {
    res.status(500).json({ message: require("../utils/safeError")(err) });
  }
});

// GET single partner detail
router.get('/partners/:userId', async (req, res) => {
  try {
    const profile = await EngagementProfile.findOne({ user: req.params.userId })
      .populate('user', 'name email profileImage phone university')
      .lean();

    if (!profile) return res.status(404).json({ message: 'partner not found' });

    const userIds = await User.find({ referredBy: req.params.userId }).distinct('_id');
    const totalReferred = userIds.length;
    const firstSorts = await EngagementProfile.countDocuments({
      user: { $in: userIds },
      sortedCount: { $gte: 1 },
    });
    const approvedPosts = await PartnerPost.countDocuments({
      user: req.params.userId,
      status: 'approved',
    });

    res.json({
      ...profile,
      stats: {
        referralsCredited: totalReferred,
        firstSorts,
        sortedPercent:
          totalReferred > 0 ? Math.round((firstSorts / totalReferred) * 100) : 0,
        approvedPosts,
      },
    });
  } catch (err) {
    res.status(500).json({ message: require("../utils/safeError")(err) });
  }
});

// ═══════════════════════════════════════════════════════════
// PARTNER POSTS — review
// ═══════════════════════════════════════════════════════════
router.post('/posts/:postId/review', async (req, res) => {
  try {
    const { status, reach } = req.body;
    if (!['approved', 'rejected'].includes(status)) {
      return res.status(400).json({ message: 'status must be approved or rejected' });
    }

    const pointsMap = { posted: 50, '1k': 150, '5k': 300 };
    const points = status === 'approved' ? pointsMap[reach] || 50 : 0;

    const post = await PartnerPost.findByIdAndUpdate(
      req.params.postId,
      {
        $set: {
          status,
          reach: reach || 'posted',
          points,
          reviewedBy: req.userId,
          reviewedAt: new Date(),
        },
      },
      { returnDocument: 'after' }
    );

    if (!post) return res.status(404).json({ message: 'post not found' });

    if (status === 'approved' && points > 0) {
      try {
        await pointsService.award(
          post.user,
          points,
          'badge',
          'post',
          String(post._id),
          `post:${post._id}`
        );
      } catch (e) {
        console.warn('[adminCrew/review] points award failed:', e.message);
      }
    }

    res.json(post);
  } catch (err) {
    res.status(500).json({ message: require("../utils/safeError")(err) });
  }
});

// ═══════════════════════════════════════════════════════════
// PARTNER APPLICATIONS — review
// ═══════════════════════════════════════════════════════════
router.post('/partners/applications/:appId/review', async (req, res) => {
  try {
    const { status } = req.body;
    if (!['approved', 'rejected'].includes(status)) {
      return res.status(400).json({ message: 'status must be approved or rejected' });
    }
    // P2 (additive): an optional note to the student (shown in the app's application status)
    const rawNote = req.body.note ?? req.body.reviewNote;
    const set = { status, reviewedBy: req.userId, reviewedAt: new Date() };
    if (typeof rawNote === 'string') set.reviewNote = rawNote.trim().slice(0, 500);

    const app = await PartnerApplication.findByIdAndUpdate(
      req.params.appId,
      { $set: set },
      { returnDocument: 'after' }
    );

    if (!app) return res.status(404).json({ message: 'application not found' });

    if (status === 'approved') {
      await EngagementProfile.updateOne(
        { user: app.user },
        {
          $set: {
            'partner.type': 'ambassador',
            'partner.since': new Date(),
            'partner.university': app.university,
            'partner.handle': app.handle,
            'partner.addedBy': req.userId,
            // P2: the university id (older applications: found by the name)
            'partner.universityId': await universityIdOf(app),
          },
        }
      );
    }
    notifyApplicant(app).catch(() => {});

    res.json(app);
  } catch (err) {
    res.status(500).json({ message: require("../utils/safeError")(err) });
  }
});

// the website form's applications (no account): a decision and an internal note, for the record. HR answers the
// applicant by e-mail; nothing changes in the app (there's no account to make an ambassador).
router.post('/web-applications/:id/review', async (req, res) => {
  try {
    const rawNote = req.body?.note ?? req.body?.reviewNote;
    const r = await webApplication.review(req.params.id, req.body?.status, rawNote, req.userId);
    if (r.error) return res.status(r.error).json({ message: r.message });
    res.json(r.app);
  } catch (err) {
    res.status(500).json({ message: require("../utils/safeError")(err) });
  }
});

// feat/crew-admin-redesign: find the student to issue a credential to (name, e-mail, roll no or id), instead of
// pasting a database id. At most 12, students only.
router.get('/students', async (req, res) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
    if (q.length < 2) return res.json([]);
    const term = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const or = [{ name: term }, { email: term }, { rollNo: term }];
    if (isOid(q)) or.push({ _id: q });
    const rows = await User.find({ role: 'student', $or: or }).select('_id name email universityName').sort({ name: 1, _id: 1 }).limit(12).lean();
    res.json(rows.map((u) => ({ _id: u._id, name: u.name || '', email: u.email || '', university: u.universityName || '' })));
  } catch (err) {
    res.status(500).json({ message: 'could not search students' });
  }
});

// ═══════════════════════════════════════════════════════════
// CAMPAIGNS
// ═══════════════════════════════════════════════════════════
router.get('/campaigns', async (req, res) => {
  try {
    const campaigns = await Campaign.find({})
      .populate('brand', 'name brandName logo')
      .populate('partner', 'name profileImage')
      .sort({ createdAt: -1 })
      .lean();

    const enriched = await Promise.all(
      campaigns.map(async (c) => {
        const followersJoined = await EngagementProfile.countDocuments({
          'welcomePerk.campaign': c._id,
        });
        return {
          ...c,
          stats: {
            followersJoined,
            firstVisitsRedeemed: 0,
            billTotal: 0,
            savingsGiven: 0,
          },
        };
      })
    );

    res.json(enriched);
  } catch (err) {
    console.error('[adminCrew/campaigns GET]', err);
    res.status(500).json({ message: require("../utils/safeError")(err) });
  }
});

router.post('/campaigns', async (req, res) => {
  try {
    const { name, brandId, partnerId, followerPercent, startsAt, endsAt, cap } =
      req.body;

    if (!name || !brandId || !partnerId || !followerPercent) {
      return res
        .status(400)
        .json({ message: 'name, brandId, partnerId, followerPercent required' });
    }
    // feat/crew-admin-redesign: a wrong id, a missing brand or partner, a bad perk or dates were a 500 (or saved)
    if (!isOid(brandId) || !isOid(partnerId)) return res.status(400).json({ message: 'choose a brand and a partner' });
    const pct = Number(followerPercent);
    if (!Number.isFinite(pct) || pct < 1 || pct > 100) return res.status(400).json({ message: 'the perk is 1 to 100 %' });
    if (cap !== undefined && cap !== null && cap !== '' && (!Number.isInteger(Number(cap)) || Number(cap) < 1)) return res.status(400).json({ message: 'the cap is a whole number above 0 (or empty for no cap)' });
    const start = startsAt ? new Date(startsAt) : new Date();
    const end = endsAt ? new Date(endsAt) : new Date(start.getTime() + 30 * 86400000);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return res.status(400).json({ message: 'check the dates' });
    if (end <= start) return res.status(400).json({ message: 'the campaign must end after it starts' });
    const [brand, partnerUser, partnerProfile] = await Promise.all([
      User.findOne({ _id: brandId, role: 'brand' }).select('_id').lean(),
      User.findById(partnerId).select('_id').lean(),
      EngagementProfile.findOne({ user: partnerId, 'partner.type': { $in: ['ambassador', 'influencer'] } }).select('_id').lean(),
    ]);
    if (!brand) return res.status(404).json({ message: 'brand not found' });
    if (!partnerUser || !partnerProfile) return res.status(404).json({ message: 'partner not found (add them under crew partners first)' });

    const c = await Campaign.create({
      name: String(name).trim().slice(0, 120),
      brand: brandId,
      partner: partnerId,
      followerPercent: pct,
      startsAt: start,
      endsAt: end,
      cap: cap ? Number(cap) : null,
      status: 'live',
      createdBy: req.userId,
    });

    res.status(201).json(c);
  } catch (err) {
    console.error('[adminCrew/campaigns POST]', err);
    res.status(500).json({ message: require("../utils/safeError")(err) });
  }
});

router.put('/campaigns/:id', async (req, res) => {
  try {
    const c = await Campaign.findByIdAndUpdate(
      req.params.id,
      { $set: req.body },
      { returnDocument: 'after' }
    );
    if (!c) return res.status(404).json({ message: 'campaign not found' });
    res.json(c);
  } catch (err) {
    res.status(500).json({ message: require("../utils/safeError")(err) });
  }
});

router.post('/campaigns/:id/end', async (req, res) => {
  try {
    const c = await Campaign.findByIdAndUpdate(
      req.params.id,
      { $set: { status: 'ended', endedAt: new Date() } },
      { returnDocument: 'after' }
    );
    if (!c) return res.status(404).json({ message: 'campaign not found' });
    res.json(c);
  } catch (err) {
    res.status(500).json({ message: require("../utils/safeError")(err) });
  }
});

router.delete('/campaigns/:id', async (req, res) => {
  try {
    await Campaign.findByIdAndDelete(req.params.id);
    res.status(204).end();
  } catch (err) {
    res.status(500).json({ message: require("../utils/safeError")(err) });
  }
});

// ═══════════════════════════════════════════════════════════
// CREDENTIALS
// ═══════════════════════════════════════════════════════════
router.get('/credentials', async (req, res) => {
  try {
    const items = await Credential.find({})
      .populate('user', 'name email profileImage')
      .populate('issuedBy', 'name')
      .sort({ createdAt: -1 })
      .lean();
    res.json(items);
  } catch (err) {
    console.error('[adminCrew/credentials GET]', err);
    res.status(500).json({ message: require("../utils/safeError")(err) });
  }
});

router.post('/credentials', async (req, res) => {
  try {
    const { userId, type, note } = req.body;
    if (!userId || !type) {
      return res.status(400).json({ message: 'userId and type required' });
    }
    // feat/crew-admin-redesign: a wrong id was a 500; a missing account got a credential anyway
    if (!['certificate', 'letter', 'recommendation', 'founder_card'].includes(type)) return res.status(400).json({ message: 'unknown credential type' });
    if (!isOid(userId)) return res.status(400).json({ message: 'choose a student' });
    if (!(await User.exists({ _id: userId }))) return res.status(404).json({ message: 'student not found' });

    // P2-5 (ambassadorV2 on for the student): a recommendation letter starts as a draft; an admin writes / edits its
    // text and approves it before it is issued (never generated). Flag off: issued at once, as before.
    if (LETTERS.has(type) && v2For(userId)) {
      const letterText = typeof req.body.letterText === 'string' ? req.body.letterText.trim().slice(0, 6000) : '';
      const d = await Credential.create({ user: userId, type, note: note || '', status: 'draft', letterText, issuedBy: req.userId });
      return res.status(201).json(d);
    }

    const c = await Credential.create({
      user: userId,
      type,
      note: note || '',
      status: 'issued',
      issuedAt: new Date(),
      issuedBy: req.userId,
    });

    res.status(201).json(c);
  } catch (err) {
    res.status(500).json({ message: require("../utils/safeError")(err) });
  }
});

router.delete('/credentials/:id', async (req, res) => {
  try {
    if (!isOid(req.params.id)) return res.status(404).json({ message: 'credential not found' });
    if (!(await Credential.exists({ _id: req.params.id }))) return res.status(404).json({ message: 'credential not found' });
    await Credential.findByIdAndUpdate(
      req.params.id,
      { $set: { status: 'revoked', revokedAt: new Date(), revokedBy: req.userId } }
    );
    res.status(204).end();
  } catch (err) {
    res.status(500).json({ message: require("../utils/safeError")(err) });
  }
});

// P2-5: edit a draft letter's text (only drafts; an issued letter is never changed)
router.put('/credentials/:id', async (req, res) => {
  try {
    if (!isOid(req.params.id)) return res.status(404).json({ message: 'credential not found' });
    const c = await Credential.findById(req.params.id);
    if (!c) return res.status(404).json({ message: 'credential not found' });
    if (c.status !== 'draft') return res.status(409).json({ message: 'only a draft can be edited' });
    if (typeof req.body.letterText === 'string') c.letterText = req.body.letterText.trim().slice(0, 6000);
    if (typeof req.body.note === 'string') c.note = req.body.note.slice(0, 500);
    await c.save();
    res.json(c);
  } catch (err) {
    res.status(500).json({ message: require("../utils/safeError")(err) });
  }
});

// P2-5: approve a draft letter → issued (needs its text)
router.post('/credentials/:id/approve', async (req, res) => {
  try {
    if (!isOid(req.params.id)) return res.status(404).json({ message: 'credential not found' });
    const c = await Credential.findById(req.params.id);
    if (!c) return res.status(404).json({ message: 'credential not found' });
    if (c.status !== 'draft') return res.status(409).json({ message: 'only a draft can be approved' });
    if (LETTERS.has(c.type) && !String(c.letterText || '').trim()) return res.status(400).json({ message: 'write the letter first' });
    const now = new Date();
    c.status = 'issued'; c.approvedBy = req.userId; c.approvedAt = now; c.issuedAt = now; c.issuedBy = req.userId;
    await c.save();
    res.json(c);
  } catch (err) {
    res.status(500).json({ message: require("../utils/safeError")(err) });
  }
});

// P2-5: revoke (its public verify page then says "revoked"); the same as DELETE, with the reply
router.post('/credentials/:id/revoke', async (req, res) => {
  try {
    if (!isOid(req.params.id)) return res.status(404).json({ message: 'credential not found' });
    const c = await Credential.findById(req.params.id);
    if (!c) return res.status(404).json({ message: 'credential not found' });
    if (c.status !== 'revoked') {
      c.status = 'revoked'; c.revokedAt = new Date(); c.revokedBy = req.userId;
      await c.save();
    }
    res.json(c);
  } catch (err) {
    res.status(500).json({ message: require("../utils/safeError")(err) });
  }
});

// P2-5: preview the PDF (a draft letter too, once it has text)
router.get('/credentials/:id/pdf', async (req, res) => {
  try {
    if (!isOid(req.params.id)) return res.status(404).json({ message: 'credential not found' });
    const c = await Credential.findById(req.params.id).lean();
    if (!c) return res.status(404).json({ message: 'credential not found' });
    const certificate = require('../services/crew/certificate');
    if (LETTERS.has(c.type) && !String(c.letterText || '').trim()) return res.status(400).json({ message: 'write the letter first' });
    const pdf = await certificate.render(c);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="tdc-${c.type}-${c._id}${c.status === 'draft' ? '-draft' : ''}.pdf"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.end(pdf);
  } catch (err) {
    res.status(500).json({ message: require("../utils/safeError")(err) });
  }
});

// ═══════════════════════════════════════════════════════════
// POINTS / BADGES (also available in adminEngagement)
// ═══════════════════════════════════════════════════════════
router.post('/points/award', async (req, res) => {
  try {
    const { userId, delta, note } = req.body;
    if (!userId || delta === undefined) {
      return res.status(400).json({ message: 'userId and delta required' });
    }

    const result = await pointsService.award(
      userId,
      Number(delta),
      'admin_adjust',
      'admin',
      req.userId,
      `admin_adjust:${userId}:${Date.now()}`
    );

    res.json({ ...result, note: note || null });
  } catch (err) {
    res.status(500).json({ message: require("../utils/safeError")(err) });
  }
});

router.post('/badges/award', async (req, res) => {
  try {
    const { userId, badgeId } = req.body;
    if (!userId || !badgeId) {
      return res.status(400).json({ message: 'userId and badgeId required' });
    }
    const ok = await badgesService.grant(userId, badgeId);
    res.json({ awarded: ok });
  } catch (err) {
    res.status(500).json({ message: require("../utils/safeError")(err) });
  }
});

// ═══════════════════════════════════════════════════════════
// SETTINGS
// ═══════════════════════════════════════════════════════════
// feat/ambassador-popup: counts only (shown, apply taps, applications started, submitted, not now)
router.get('/popup-stats', async (req, res) => {
  try {
    res.json({ success: true, data: await require('../services/crew/ambassadorPopup').stats() });
  } catch (err) {
    console.error('[admin crew] popup stats:', err.message);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

router.get('/settings', async (req, res) => {
  try {
    // Summon current config (could be extended later)
    const cfg = require('../config/engagement.config');
    res.json({
      stage: cfg.STAGE,
      flags: cfg.flags(cfg.STAGE),
      push: cfg.push,
      points: cfg.points,
      og: cfg.og,
      referral: cfg.referral,
    });
  } catch (err) {
    res.status(500).json({ message: require("../utils/safeError")(err) });
  }
});

// ═══════════════════════════════════════════════════════════
// REFERRALS HELD BY THE DAILY CAP (fix/invite-links)
//   GET  /referral-holds?status=held|released|dismissed   newest first, with the referrer's and new student's names
//   POST /referral-holds/:id/release                      pay it in full
//   POST /referral-holds/:id/dismiss { note? }            never pay it
// ═══════════════════════════════════════════════════════════
router.get('/referral-holds', async (req, res) => {
  try {
    const ReferralHold = require('../models/ReferralHold');
    const status = ['held', 'released', 'dismissed'].includes(req.query.status) ? req.query.status : 'held';
    const holds = await ReferralHold.find({ status }).sort({ createdAt: -1 }).limit(200).lean();
    const ids = [...new Set(holds.flatMap((h) => [String(h.referrer), String(h.referee)]))];
    const names = new Map((await User.find({ _id: { $in: ids } }).select('name').lean()).map((u) => [String(u._id), u.name || '']));
    res.json(holds.map((h) => ({ ...h, referrerName: names.get(String(h.referrer)) || '', refereeName: names.get(String(h.referee)) || '' })));
  } catch (err) {
    res.status(500).json({ message: require("../utils/safeError")(err) });
  }
});
router.post('/referral-holds/:id/release', async (req, res) => {
  try {
    if (!require('mongoose').Types.ObjectId.isValid(req.params.id)) return res.status(404).json({ message: 'not found' });
    const hold = await require('../services/engagement/referralSignup').releaseHold(req.params.id, req.user._id);
    if (!hold) return res.status(409).json({ message: 'not held (already decided, or not found)' });
    res.json(hold);
  } catch (err) {
    res.status(500).json({ message: require("../utils/safeError")(err) });
  }
});
router.post('/referral-holds/:id/dismiss', async (req, res) => {
  try {
    if (!require('mongoose').Types.ObjectId.isValid(req.params.id)) return res.status(404).json({ message: 'not found' });
    const hold = await require('../services/engagement/referralSignup').dismissHold(req.params.id, req.user._id, req.body?.note);
    if (!hold) return res.status(409).json({ message: 'not held (already decided, or not found)' });
    res.json(hold);
  } catch (err) {
    res.status(500).json({ message: require("../utils/safeError")(err) });
  }
});

// Phase A: the permission each admin route needs (middleware/adminAccess.js; shadow mode until adminRbacEnforce)
require("../middleware/adminAccess").applyPermissions(router, {
  "GET /inbox": "crew.view",
  "GET /partners": "crew.view",
  "GET /partners/:userId": "crew.view",
  "GET /campaigns": "crew.view",
  "GET /settings": "crew.view",
  "GET /popup-stats": "crew.view",
  "POST /partners": "crew.manage",
  "DELETE /partners/:userId": "crew.manage",
  "POST /posts/:postId/review": "crew.manage",
  "POST /partners/applications/:appId/review": "crew.manage",
  "POST /web-applications/:id/review": "crew.manage",
  "POST /campaigns": "crew.manage",
  "PUT /campaigns/:id": "crew.manage",
  "POST /campaigns/:id/end": "crew.manage",
  "DELETE /campaigns/:id": "crew.manage",
  "GET /credentials": "credentials.issue",
  "GET /students": "credentials.issue",
  "POST /credentials": "credentials.issue",
  "DELETE /credentials/:id": "credentials.issue",
  "PUT /credentials/:id": "credentials.issue",
  "POST /credentials/:id/approve": "credentials.issue",
  "POST /credentials/:id/revoke": "credentials.issue",
  "GET /credentials/:id/pdf": "credentials.issue",
  "POST /points/award": "points.award",
  "POST /badges/award": "points.award",
  "GET /referral-holds": "crew.view",
  "POST /referral-holds/:id/release": "crew.manage",
  "POST /referral-holds/:id/dismiss": "crew.manage",
}, "adminCrew.routes.js");

module.exports = router;