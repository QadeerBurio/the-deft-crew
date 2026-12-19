const express = require('express');
const router = express.Router();
const ProfessionalProfile = require('../models/ProfessionalProfile');
const auth = require('../middleware/auth.middleware');
const User = require('../models/User');
const { accountFields } = require('../services/profileIdentity');

const getUserId = (req) => {
  return req.userId || req.user?._id || req.user?.id;
};

// GET /professional-profile/me
router.get('/me', auth, async (req, res) => {
  try {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const profile = await ProfessionalProfile.findOne({ userId });
    // a profile holding only the career opt-in (discoverable) isn't a Skillshare profile: onboarding still shows
    if (!profile || ProfessionalProfile.isBlank(profile)) return res.json({ profile: null, hasProfile: false });
    res.json({ profile, hasProfile: true });
  } catch (err) {
    console.error('Error fetching professional profile:', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// GET /professional-profile/:userId - view someone else's public profile
router.get('/:userId', async (req, res) => {
  try {
    // complete profiles only; never the career opt-in (who chose to be found by employers is not public)
    const profile = await ProfessionalProfile.findOne({ userId: req.params.userId, isComplete: true }).select('-discoverable');
    if (!profile) return res.status(404).json({ error: 'Profile not found' });
    res.json({ profile });
  } catch (err) {
    console.error('Error fetching professional profile by userId:', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// POST /professional-profile - upsert (create or update, called after every wizard step)
router.post('/', auth, async (req, res) => {
  try {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const {
      photoUrl, fullName, headline, university, fieldOfStudy, bio,
      skills, portfolioLinks, interestedCategories, servicesProvided,
      startingRate, rateCurrency, workMode, availabilityPerWeek, lastCompletedStep, discoverable,
    } = req.body;

    const update = {
      ...(photoUrl !== undefined && { photoUrl }),
      ...(fullName !== undefined && { fullName }),
      ...(headline !== undefined && { headline }),
      ...(university !== undefined && { university }),
      ...(fieldOfStudy !== undefined && { fieldOfStudy }),
      ...(bio !== undefined && { bio }),
      ...(skills !== undefined && { skills }),
      ...(portfolioLinks !== undefined && { portfolioLinks }),
      ...(interestedCategories !== undefined && { interestedCategories }),
      ...(servicesProvided !== undefined && { servicesProvided }),
      ...(startingRate !== undefined && { startingRate }),
      ...(rateCurrency !== undefined && { rateCurrency }),
      ...(workMode !== undefined && { workMode }),
      ...(availabilityPerWeek !== undefined && { availabilityPerWeek }),
      ...(lastCompletedStep !== undefined && { lastCompletedStep }),
      // "let employers invite me to apply" (career matching pilot): a real true / false only
      ...(typeof discoverable === "boolean" && { discoverable }),
    };

    if (req.isGuest) return res.status(401).json({ error: 'Sign in to update your profile' });
    if (fullName !== undefined && (typeof fullName !== 'string' || !fullName.trim())) {
      return res.status(400).json({ error: 'Name is required' });
    }
    // Older app builds sent a device-local image URI. Keep the existing server photo in that case.
    if (typeof photoUrl === 'string' && photoUrl && !/^https:\/\//i.test(photoUrl)) delete update.photoUrl;

    const profile = await ProfessionalProfile.findOneAndUpdate(
      { userId },
      { $set: update, $setOnInsert: { userId } },
      { returnDocument: 'after', upsert: true, runValidators: true }
    );

    const identity = accountFields(profile, update);
    if (Object.keys(identity).length) {
      const account = await User.findByIdAndUpdate(userId, { $set: identity }, { returnDocument: 'after', runValidators: true })
        .select('name headline bio profileImage');
      if (!account) return res.status(404).json({ error: 'User not found' });
      return res.json({ profile, hasProfile: true, account });
    }
    res.json({ profile, hasProfile: true });
  } catch (err) {
    console.error('Error saving professional profile:', err);
    res.status(500).json({ error: require("../utils/safeError")(err) || 'Internal Server Error' });
  }
});

// PATCH /professional-profile/complete
router.patch('/complete', auth, async (req, res) => {
  try {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const profile = await ProfessionalProfile.findOneAndUpdate(
      { userId },
      { $set: { isComplete: true, completedAt: new Date(), lastCompletedStep: 5 } },
      { returnDocument: 'after' }
    );

    if (!profile) return res.status(404).json({ error: 'Profile not found. Save at least one step first.' });

    res.json({ profile });
  } catch (err) {
    console.error('Error completing professional profile:', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// DELETE /professional-profile
router.delete('/', auth, async (req, res) => {
  try {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    // the Skillshare profile goes; the career opt-in (discoverable), if on, stays as a blank profile, which reads as
    // no Skillshare profile everywhere
    const deleted = await ProfessionalProfile.findOneAndDelete({ userId });
    if (deleted?.discoverable) await ProfessionalProfile.create({ userId, discoverable: true });
    res.json({ success: true });
  } catch (err) {
    console.error('Error deleting professional profile:', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

module.exports = router;