// models/EngagementProfile.js
const mongoose = require('mongoose');

const profileSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', unique: true, index: true },

    voucherBirthday: { type: String, select: false },

    // 8 "sorted cards"
    sorted: {
      discounts:   { type: Date, default: null },
      resume:      { type: Date, default: null },
      jobs:        { type: Date, default: null },
      social:      { type: Date, default: null },
      events:      { type: Date, default: null },
      scholarship: { type: Date, default: null },
      skillshare:  { type: Date, default: null },
      traveling:   { type: Date, default: null },
    },
    sortedCount: { type: Number, default: 0 },
    fullySortedAt: { type: Date, default: null },
    snoozes: [
      {
        feature: String,
        until: Date,
        count: { type: Number, default: 1 },
      },
    ],
    lastSortedFeature: { type: String, default: null },

    // Tour
    tourCompletedAt: { type: Date, default: null },
    tooltipsSeen: { type: [String], default: [] },

    // Solo streak
    streak: {
      count: { type: Number, default: 0 },
      best: { type: Number, default: 0 },
      lastActionDay: { type: String, default: null },
      freezesLeft: { type: Number, default: 1 },
      freezeWeekKey: { type: String, default: null },
      examModeUntil: { type: String, default: null },
      examModeUses: [{ semesterKey: String, startedDay: String }],
      brokenAt: { type: Date, default: null },
      restorableUntil: { type: Date, default: null },
      // the streak length when it last broke (for the next-evening reminder)
      brokenCount: { type: Number, default: 0 },
      // when a freeze last saved the streak (for the 10:00 notice that morning)
      frozenAt: { type: Date, default: null },
      milestonesHit: { type: [Number], default: [] },
    },

    // Stats
    stats: {
      totalSaved: { type: Number, default: 0 },
      lastActiveAt: { type: Date, default: null },
      lastActiveDay: { type: String, default: null },
      lastFeatureUsed: { type: String, default: null },
    },

    // ✅ Points — two-track ledger cache (ledger is source of truth)
    points: {
      balance:          { type: Number, default: 0 },
      lifetime:         { type: Number, default: 0 },   // total (activity + referral)
      lifetimeReferral: { type: Number, default: 0 },   // referral-sourced only
    },

    // ✅ Level — extended with tiersIssued array + reachedAt
    level: {
      id:          { type: String, default: 'member' },
      reachedAt:   { type: Date,   default: null },
      tiersIssued: { type: [String], default: [] },     // ['rookie','starter',...]
    },
    // Karachi day ("YYYY-MM-DD") of the last level-up push: at most one a day (services/engagement/engine.js)
    levelPushDay: { type: String, default: null },

    // ✅ Active tier discount (only highest tier's discount is live)
    tierDiscount: {
      percent:    { type: Number, default: 0 },
      capRs:      { type: Number, default: 0 },
      validUntil: { type: Date,   default: null },
      tierId:     { type: String, default: null },
    },

    // ✅ Verified referral headcount (only counted after referee sorts first card)
    verifiedReferralCount: { type: Number, default: 0 },

    // Founder application
    founderApplication: {
      appliedAt:  { type: Date,   default: null },
      motivation: { type: String, default: '' },
      status:     { type: String, enum: ['none', 'pending', 'approved', 'rejected'], default: 'none' },
      reviewedAt: { type: Date,   default: null },
      reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
      note:       { type: String, default: '' },
    },

    // Notifications
    notifPrefs: {
      streaks:          { type: Boolean, default: true },
      dailyDrop:        { type: Boolean, default: true },
      deals:            { type: Boolean, default: true },
      jobsScholarships: { type: Boolean, default: true },
      social:           { type: Boolean, default: true },
      // pushes for every new post / confession (own university) / skillshare listing
      // (services/socialPush.js). Missing on old profiles = on.
      posts:            { type: Boolean, default: true },
      confessions:      { type: Boolean, default: true },
      skillshare:       { type: Boolean, default: true },
      // CHAT-1: chat message pushes (services/chatPush.js). Missing on old profiles = on.
      messages:         { type: Boolean },
      // N-5 (notifSettingsV2): everything (missing = everything) / important (personal + relevant) / quiet
      // (personal only); digest: one 6 pm campus summary instead of the per-item campus pushes
      mode:             { type: String, enum: ['everything', 'important', 'quiet'] },
      digest:           { type: Boolean },
      // push targeting phase 2 (pushTargeting): what tdc sends you, one switch per campaign category. Missing = on.
      dealsNearMe:      { type: Boolean },
      myCampus:         { type: Boolean },
      events:           { type: Boolean },
      rewards:          { type: Boolean },
      tdcNews:          { type: Boolean },
    },
    osPushPermission: {
      type: String,
      enum: ['granted', 'denied', 'undetermined'],
      default: 'undetermined',
    },
    pushPermissionAskedAt: { type: Date, default: null },
    // P5c (flag onboardingGoals): the 1-2 goals the student picked (save_money, internship, meet_people, resume);
    // unset = never asked. Home's missions put the matching cards first.
    goals: { type: [String], default: undefined },
    // owner (25 Nov 2026): the goals sheet shows once only: set the first time it is shown (skip or not)
    goalsAskedAt: { type: Date, default: undefined },
    push: {
      weekKey:       { type: String, default: null },
      sentThisWeek:  { type: Number, default: 0 },
      lastPushDay:   { type: String, default: null },
      lastPushAt:    { type: Date, default: null },
    },

    // In-app popup queue
    pendingPopups: [
      {
        kind: String,
        mood: String,
        line: String,
        cta: {
          label: String,
          route: String,
          params: mongoose.Schema.Types.Mixed,
        },
        payload: mongoose.Schema.Types.Mixed,
        priority: { type: Number, default: 0 },
        createdAt: { type: Date, default: Date.now },
      },
    ],

    // Partner / crew
    partner: {
      type: {
        type: String,
        enum: ['none', 'ambassador', 'influencer'],
        default: 'none',
      },
      since: Date,
      university: String,
      handle: String,
      addedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      universityId: { type: mongoose.Schema.Types.ObjectId, ref: 'University' }, // P2 (additive)
    },
    // P2-1: the ambassador invitation (asked at most once; "not now" → once more after 30 days; "never" → never)
    ambassadorInvite: {
      shownAt: { type: Date },
      answer: { type: String, enum: ['more', 'not_now', 'never'] },
      answeredAt: { type: Date },
      asks: { type: Number },
    },
    // feat/ambassador-popup (flag ambassadorPopupV1): the one-time popup for students who just signed up. Shown at most
    // until answered; "apply" or "not_now" → never again (also the invitation above is then never asked)
    ambassadorPopup: {
      shownAt: { type: Date },
      shows: { type: Number },
      answer: { type: String, enum: ['apply', 'not_now'] },
      answeredAt: { type: Date },
      startedAt: { type: Date }, // the application screen opened from the popup
    },

    backfilledAt: { type: Date, default: null },

    // Welcome perk (from referral / campaign)
    welcomePerk: {
      campaign: { type: mongoose.Schema.Types.ObjectId, ref: 'Campaign', default: null },
      brand:    { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
      percent:  { type: Number, default: 0 },
      usedAt:   { type: Date, default: null },
    },
  },
  { timestamps: true }
);

profileSchema.index({ 'streak.lastActionDay': 1, 'streak.count': 1 });
profileSchema.index({ 'stats.lastActiveAt': 1 });
profileSchema.index({ voucherBirthday: 1, user: 1 }, { partialFilterExpression: { voucherBirthday: { $exists: true } } });
profileSchema.index({ verifiedReferralCount: -1 });

module.exports = mongoose.model('EngagementProfile', profileSchema);