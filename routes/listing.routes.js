const express = require('express');
const router = express.Router();
const Listing = require('../models/Listing');
const auth = require('../middleware/auth.middleware');
const SkillOffer = require('../models/SkillOffer');
const upload = require('../middleware/listingUpload.middleware');
const attachProfessionalProfiles = require('../utils/attachProfessionalProfiles');
const { track } = require('../services/engagement');
const socialPush = require('../services/socialPush');

// Helper function to get user ID consistently
const getUserId = (req) => {
  return req.userId || req.user?._id || req.user?.id;
};

// 0. POST /api/listings/upload - Upload a single attachment (image/video) for a paid listing
router.post('/upload', auth, (req, res) => {
  // owner (25 Nov 2026): guests can't upload (the auth middleware lets a request without a token through as a guest);
  // refused before the file is read, so nothing is stored
  if (req.isGuest) return res.status(401).json({ error: 'Sign in first', message: 'Sign in first' });
  upload.single('file')(req, res, (err) => {
    if (err) {
      // multer errors (bad type, file too large) land here, not in the outer try/catch
      return res.status(400).json({ error: err.message || 'Upload failed' });
    }

    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    try {
      // Cloudinary (when configured, listingUpload.middleware.js): its https link; otherwise the file on this server
      const cloudUrl = /^https:\/\//.test(req.file.path || '') ? req.file.path : null;
      const baseUrl = `${req.protocol}://${req.get('host')}`;
      const url = cloudUrl || `${baseUrl}/uploads/listings/${req.file.filename}`;
      const type = req.file.mimetype.startsWith('video') ? 'video' : 'image';

      res.status(201).json({ url, type });
    } catch (innerErr) {
      console.error('Error building upload response:', innerErr);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  });
});

// 1. POST /api/listings - Create a new listing
// What a student may set on a new listing. The owner always comes from the token (the app also
// sends ownerId: ignored); status, positionsFilled, _id and timestamps belong to the server.
const LISTING_FIELDS = [
  'type', 'title', 'description',
  'skillOffered', 'skillWanted', 'skillNeeded',
  'price', 'duration', 'syllabus', 'attachments',
  'budget', 'positionsAvailable',
];

router.post('/', auth, async (req, res) => {
  try {
    const ownerId = getUserId(req);
    if (req.isGuest || !ownerId) {
      return res.status(401).json({ error: 'Sign in to create a listing' });
    }

    const listingData = { ownerId };
    for (const k of LISTING_FIELDS) {
      if (req.body[k] !== undefined) listingData[k] = req.body[k];
    }

    const listing = new Listing(listingData);
    await listing.validate();
    await listing.save();

    // push to students, in the background: the response never waits (services/socialPush.js)
    if (listing.status === 'open') {
      setImmediate(() => {
        socialPush
          .enqueue('listing', { id: listing._id, authorId: listing.ownerId, title: listing.title })
          .catch((e) => console.warn('[socialPush] listing not queued:', e.message));
      });
    }
    
    // ✅ Fix: Only populate fields that exist in User schema
    const populatedListing = await Listing.findById(listing._id)
      .populate('ownerId', 'name email profileImage role')
      .lean();

    await attachProfessionalProfiles(populatedListing, 'ownerId');
    try {
  await track(ownerId, 'skill_posted', {
    meta: { listingId: listing._id.toString() },
    dedupeKey: `skill_post:${ownerId}:${listing._id}`,
  });
} catch (e) {
  console.error('[engagement] skill_posted hook failed:', e.message);
}

    res.status(201).json(populatedListing);
  } catch (err) {
    if (err.name === 'ValidationError') {
      const messages = Object.values(err.errors).map(val => val.message);
      return res.status(400).json({ error: messages.join(', ') });
    }
    console.error('Error creating listing:', err);
    res.status(500).json({ 
      error: 'Internal Server Error', 
      details: err.message
    });
  }
});

// 2. GET /api/listings - Get all open listings with filters
router.get('/', async (req, res) => {
  try {
    const { type, search, skillName, page = 1, limit = 20 } = req.query;

    const query = { status: 'open' };

    if (type && type !== 'All') {
      query.type = type.toLowerCase();
    }

    // `search` matches title + both skill fields; `skillName` kept for backward compatibility
    const term = search || skillName;
    if (term) {
      const regex = { $regex: term, $options: 'i' };
      query.$or = [
        { title: regex },
        { 'skillOffered.skillName': regex },
        { 'skillWanted.skillName': regex },
        { 'skillNeeded.skillName': regex },
      ];
    }

    Object.assign(query, await require("../services/suspension").ownerNin("ownerId")); // feat/account-suspension: suspended owners' listings hidden
    { const campusNin = require("../services/universityRules").nin("skillshare", "ownerId", getUserId(req)); if (campusNin.ownerId) query.$and = [...(query.$and || []), campusNin]; } // feat/university-rules

    const pageNum = parseInt(page, 10);
    const limitNum = parseInt(limit, 10);
    const skip = (pageNum - 1) * limitNum;

    const listings = await Listing.find(query)
      .populate('ownerId', 'name email profileImage role')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limitNum)
      .lean();

    await attachProfessionalProfiles(listings, 'ownerId');

    res.json(listings);
  } catch (err) {
    console.error('Error fetching listings:', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// 3. GET /api/listings/mine - Get current user's listings (Improved)
router.get('/mine', auth, async (req, res) => {
  try {
    const { page = 1, limit = 20 } = req.query;
    const userId = getUserId(req);

    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const pageNum = parseInt(page, 10);
    const limitNum = parseInt(limit, 10);
    const skip = (pageNum - 1) * limitNum;

    const listings = await Listing.find({ ownerId: userId })
      .populate('ownerId', 'name email profileImage role')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limitNum)
      .lean();

    await attachProfessionalProfiles(listings, 'ownerId');

    const total = await Listing.countDocuments({ ownerId: userId });

    // Attach real offer counts (total + pending) per listing
    const listingIds = listings.map((l) => l._id);
    const offerCounts = await SkillOffer.aggregate([
      { $match: { listingId: { $in: listingIds } } },
      { $group: { _id: { listingId: '$listingId', status: '$status' }, count: { $sum: 1 } } },
    ]);

    const countsMap = {};
    offerCounts.forEach(({ _id, count }) => {
      const key = _id.listingId.toString();
      if (!countsMap[key]) countsMap[key] = { total: 0, pending: 0 };
      countsMap[key].total += count;
      if (_id.status === 'pending') countsMap[key].pending += count;
    });

    const listingsWithCounts = listings.map((l) => {
      // l is already a plain object because of .lean() above — no .toObject() needed
      const counts = countsMap[l._id.toString()] || { total: 0, pending: 0 };
      l.offerCount = counts.total;
      l.pendingOfferCount = counts.pending;
      return l;
    });

    res.json({
      listings: listingsWithCounts,
      pagination: {
        total,
        page: pageNum,
        limit: limitNum,
        pages: Math.ceil(total / limitNum),
      },
    });
  } catch (err) {
    console.error('Error fetching my listings:', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// 4. GET /api/listings/:id - Get a single listing by ID
router.get('/:id', async (req, res) => {
  try {
    const listing = await Listing.findById(req.params.id)
      .populate('ownerId', 'name email profileImage role')
      .lean();
      
    // feat/account-suspension: a suspended owner's listing is hidden
    if (!listing || await require("../services/suspension").isHidden(listing.ownerId?._id || listing.ownerId)
      || require("../services/universityRules").hiddenFrom("skillshare", listing.ownerId?._id || listing.ownerId, getUserId(req))) { // feat/university-rules
      return res.status(404).json({ error: 'Listing not found' });
    }

    await attachProfessionalProfiles(listing, 'ownerId');
    
    res.json(listing);
  } catch (err) {
    console.error('Error fetching single listing:', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// 5. GET /api/listings/:id/suggested-matches - Get suggested matches
router.get('/:id/suggested-matches', async (req, res) => {
  try {
    const listing = await Listing.findById(req.params.id);
    if (!listing) {
      return res.status(404).json({ error: 'Listing not found' });
    }
    
    if (listing.type !== 'barter') {
      return res.status(400).json({ error: 'suggested matches only apply to barter listings' });
    }
    
    const myOfferedSkill = listing.skillOffered.skillName;
    const myWantedSkill = listing.skillWanted.skillName;
    
    // ✅ Fix: Only populate fields that exist
    const matches = await Listing.find({
      _id: { $ne: listing._id },
      status: 'open',
      type: 'barter',
      'skillOffered.skillName': { $regex: new RegExp(myWantedSkill, 'i') },
      'skillWanted.skillName': { $regex: new RegExp(myOfferedSkill, 'i') }
    })
    .populate('ownerId', 'name email profileImage role')
    .limit(10)
    .lean();

    await attachProfessionalProfiles(matches, 'ownerId');
    
    res.json(matches);
  } catch (err) {
    console.error('Error finding suggested matches:', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// 6. PATCH /api/listings/:id/close - Close a listing
router.patch('/:id/close', auth, async (req, res) => {
  try {
    const userId = getUserId(req);
    
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    
    const listing = await Listing.findById(req.params.id);
    if (!listing) {
      return res.status(404).json({ error: 'Listing not found' });
    }
    
    // ✅ Fix: Compare ObjectIds properly
    if (listing.ownerId.toString() !== userId.toString()) {
      return res.status(403).json({ error: 'Unauthorized: You are not the owner of this listing' });
    }
    
    listing.status = 'closed';
    await listing.save();
    
    // Return populated listing
    const updatedListing = await Listing.findById(listing._id)
      .populate('ownerId', 'name email profileImage role')
      .lean();

    await attachProfessionalProfiles(updatedListing, 'ownerId');
    
    res.json(updatedListing);
  } catch (err) {
    console.error('Error closing listing:', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// 7. DELETE /api/listings/:id - Delete a listing (NEW)
router.delete('/:id', auth, async (req, res) => {
  try {
    const userId = getUserId(req);
    
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    
    const listing = await Listing.findById(req.params.id);
    if (!listing) {
      return res.status(404).json({ error: 'Listing not found' });
    }
    
    if (listing.ownerId.toString() !== userId.toString()) {
      return res.status(403).json({ error: 'Unauthorized: You are not the owner of this listing' });
    }
    
    await Listing.findByIdAndDelete(req.params.id);
    res.json({ message: 'Listing deleted successfully' });
  } catch (err) {
    console.error('Error deleting listing:', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

module.exports = router;