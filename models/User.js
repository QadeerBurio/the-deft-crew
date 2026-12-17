// models/User.js - Add status field if not present, and add brandApprovalStatus

const mongoose = require("mongoose");

const userSchema = new mongoose.Schema(
  {
    // --- BASIC INFORMATION ---
    name: {
      type: String,
      required: [true, "Name is required"],
      trim: true,
    },
    email: {
      type: String,
      required: [true, "Email is required"],
      unique: true,
      lowercase: true,
      trim: true,
    },
    // Email OTP check at signup. false = signed up but code not entered yet.
    // Missing (old accounts) is treated as verified.
    emailVerified: { type: Boolean },
    password: {
      type: String,
      required: [true, "Password is required"],
      select: false, // hidden by default; .select("+password") where needed (login, change-password)
    },
    role: {
      type: String,
      enum: ["student", "brand", "admin", "traveler", "employee", "organizer"], // organizer: Event Creator (Phase 1)
      default: "student",
    },
    // Phase A: what an admin account may do (services/adminAccess.js). Missing = every admin today (all permissions
    // except team.manage). Only on role "admin"; set by a super admin on the team page.
    adminAccess: {
      type: new mongoose.Schema({
        level: { type: String, enum: ["super", "member"] },
        roleTemplate: { type: String, maxlength: 60 },
        permissions: { type: [String], default: undefined },
        status: { type: String, enum: ["active", "suspended"], default: "active" },
        invitedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        invitedAt: { type: Date },
        lastActiveAt: { type: Date },
        note: { type: String, maxlength: 120 },
        suspendedReason: { type: String, maxlength: 300 },
        removedAt: { type: Date },
      }, { _id: false }),
      default: undefined,
    },

    // --- BRAND APPROVAL STATUS (NEW) ---
    brandApprovalStatus: {
      type: String,
      enum: ["pending", "approved", "rejected", "draft"],
      default: "pending", // All new brands start as pending
    },
    brandApprovalNote: {
      type: String,
      default: "",
    },
    brandApprovedAt: {
      type: Date,
    },
    brandRejectedAt: {
      type: Date,
    },

    // --- VERIFICATION & STATUS ---
    isAlumni: { type: Boolean, default: false },
    isVip: { type: Boolean, default: false },
    vipExpiry: { type: Date },
    status: {
      type: String,
      enum: ["Not Verified", "Pending", "Verified"],
      default: "Not Verified",
    },
    // when the account first became Verified (feat/app-growth: the "verified" funnel step). Set by the save hook below
    // and by POST /api/auth/approve-user; kept if the status changes later. Missing on accounts verified before it shipped.
    verifiedAt: { type: Date },

    // --- ACCOUNT STATUS (NEW) ---
    accountStatus: {
      type: String,
      enum: ['active', 'suspended', 'banned', 'deactivated'],
      default: 'active'
    },
    suspensionReason: {
      type: String,
      default: ''
    },
    suspensionExpiry: {
      type: Date
    },
    // feat/account-suspension (services/suspension.js): set only when an admin suspends an account from the portal.
    // Missing on every account before it (and on suspensions from the older report flows). select: false, so the
    // admin's note and id never leave in /login, /me or any other reply that sends the user's own record.
    //   accountStatus "suspended" + suspensionExpiry = until (null = permanently) + suspensionReason = the reason in
    //   plain words (older apps show it); here the reason code, the admin's note, who and when.
    suspension: {
      type: new mongoose.Schema({
        code: { type: String, enum: ["spam", "fake_account", "code_misuse", "abuse", "other"] },
        note: { type: String, maxlength: 500 },
        by: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        at: { type: Date },
        emailed: { type: Boolean },
        liftedAt: { type: Date },
        // the "your account is active again" push and e-mail are owed (set with the lift, cleared when sent once)
        liftNoticePending: { type: Boolean },
      }, { _id: false }),
      default: undefined,
      select: false,
    },
    // every suspend / extend / lift on this account (newest last, at most 50); admins only
    suspensionHistory: {
      type: [new mongoose.Schema({
        action: { type: String, enum: ["suspend", "extend", "lift", "auto_lift", "appeal_lift", "ban"] },
        // which path wrote it when not the Suspended accounts page (suspension.applyFrom): admin_safety, safety_report,
        // social_report, confession_strikes, confession_blacklist
        source: { type: String, default: undefined },
        code: { type: String },
        note: { type: String, maxlength: 500 },
        until: { type: Date, default: null },
        by: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
        at: { type: Date },
      }, { _id: false })],
      default: undefined,
      select: false,
    },

    // --- CONFESSION SAFETY (plan P4-1 / P4-1b, flag confessionSafety). All optional. ---
    // the confession rules were accepted (the app shows them once before the first post)
    confessionRulesAcceptedAt: { type: Date },
    // no confessions or confession comments until then (strikes, repeated blocked attempts)
    confessionBanUntil: { type: Date },
    // strikes in the last 90 days count; internal only
    confessionStrikes: {
      type: [{ at: Date, reason: String, ref: String, _id: false }],
      select: false,
      default: undefined,
    },
    // posts / comments blocked by the pre-post check (warning only; 3 in 24 h = a 24 h ban + a strike)
    confessionBlocks: { type: [Date], select: false, default: undefined },
    // authors this student muted ("don't show me posts from this person"); never sent to the app
    mutedConfessionAuthors: { type: [mongoose.Schema.Types.ObjectId], select: false, default: undefined },
    // P4-2: the student's anonymous confession handle (adjective-noun-123), unique, made on first use; never sent with
    // the account (only to the student themselves, in the confession composer)
    confessionHandle: { type: String, select: false, index: { unique: true, sparse: true } },
    reservedConfessionHandles: { type: [String], default: undefined, select: false, index: { unique: true, sparse: true } },
    // reports rejected as false (3 in 30 days = no reporting for 30 days)
    falseReportMarks: { type: [Date], select: false, default: undefined },
    reportingBlockedUntil: { type: Date },
    isBlocked: {
      type: Boolean,
      default: false
    },

    // --- KYC / DOCUMENTATION ---
    profileImage: { type: String, default: "" },
    idCardFront: { type: String, default: "", select: false },
    idCardBack: { type: String, default: "", select: false },
    livePicture: { type: String, default: "", select: false },

    // --- BRAND/EMPLOYEE LOGO ---
    logo: {
      type: String,
      default: "",
    },
    brandName: { type: String },
    companyName: { type: String },
    category: {
      type: String,
      default: "General",
    },
    isOnline: {
      type: Boolean,
      default: false,
    },
    isInStore: {
      type: Boolean,
      default: false,
    },

    // the brand's connected online store: "none" until a connection works (BrandStoreConnection for
    // WooCommerce, ShopifyStore for Shopify); set by those flows and scripts/migrate-store-platform.js
    platform: {
      type: String,
      enum: ["none", "woocommerce", "shopify", "custom"],
      default: "none",
    },
    websiteUrl: {
      type: String,
      default: "",
    },
    webhookSecret: {
      type: String,
      default: "",
      select: false,
    },
    wooConsumerKey: {
      type: String,
      default: "",
      select: false,
    },
    wooConsumerSecret: {
      type: String,
      default: "",
      select: false,
    },
    shopifyStoreUrl: {
      type: String,
      default: "",
    },
    shopifyAccessToken: {
      type: String,
      default: "",
      select: false,
    },
    shopifyClientId: {
      type: String,
      default: "",
      select: false,
    },
    shopifyClientSecret: {
      type: String,
      default: "",
      select: false,
    },
    shopifyTokenExpiresAt: {
      type: Date,
    },
    shopifyWebhookSecret: {
      type: String,
      default: "",
      select: false,
    },

    address: {
      type: String,
      default: "",
    },
    // ✅ ADD THIS BLOCK
city: {
  type: String,
  // owner (P3b): a NEW student account starts with no city (it used to be "Karachi" whether or not the student gave
  // it). Brands / employers keep "Karachi" (their address geocoding uses it), and an existing account that never
  // stored a city reads exactly as before (isNew is false when it is loaded).
  default: function () { return this.isNew !== false && this.role === "student" ? "" : "Karachi"; },
  trim: true,
},
    // P5b (flag cityCheck): when the student confirmed or changed their city (POST /api/me/city). Unset = never
    // asked (an old account may still have the old "Karachi" default). Optional: old apps ignore it.
    cityConfirmedAt: { type: Date },
    // push targeting (flag pushTargeting): the profile's "add your university / city" card. "not now" sets dismissedAt
    // and counts; it asks once more 30 days after the first, then never (routes/meAudiencePrompt.routes.js)
    audiencePrompt: { type: new mongoose.Schema({ dismissedAt: Date, dismissals: Number }, { _id: false }), default: undefined, select: false },
    // --- STUDENT SPECIFICS ---
    rollNo: { type: String },
    phone: { type: String },
    university: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "University",
    },
    // the university's name as shown (the shared list's, models/University.js); set with `university`
    universityName: { type: String, default: "", trim: true },
    instagram: { type: String },
// Add these fields inside the userSchema, near the student-specific section:
gender: {
  type: String,
  enum: ["Male", "Female", "Prefer not to say", ""],
  default: "",
},
academicLevel: {
  type: String,
  enum: [
    "Metric / O-levels",
    "Intermediate / A-levels",
    "1st year",
    "2nd year",
    "3rd year",
    "4th year",
    "5th year",
    "",
  ],
  default: "",
},
    // --- REFERRAL SYSTEM ---
    referralCode: {
      type: String,
      unique: true,
      sparse: true,
    },
    referredBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
    },
    referralCount: {
      type: Number,
      default: 0,
    },
    canApplyForTdcCard: {
      type: Boolean,
      default: false,
    },

    // --- PHYSICAL TDC CARD LOGIC ---
    cardStatus: {
      type: String,
      enum: ["None", "Ordered", "Printing", "Shipped", "Delivered", "Active"],
      default: "None",
    },
    shippingDetails: {
      address: String,
      city: String,
      phone: String,
      zipCode: String,
    },

    // --- PAYMENT & BILLING ---
    paymentReceipt: { type: String, default: "" },
    paymentStatus: {
      type: String,
      enum: ["None", "Pending Verification", "Verified", "Rejected"],
      default: "None",
    },
    paymentId: { type: String },

    // --- SOCIAL & PROFESSIONAL ---
    avatar: { type: String },
    headline: { type: String, default: "" },
    bio: { type: String, default: "" },
    // owner (P3b): the same rule as city: empty for a new student account, as before for everyone else
    location: { type: String, default: function () { return this.isNew !== false && this.role === "student" ? "" : "Karachi, Pakistan"; } },
    skills: [{ type: String }],
    education: [
      {
        school: String,
        degree: String,
        startYear: String,
        endYear: String,
      },
    ],
    enrolledCourses: [
      {
        courseId: { type: String, required: true },
        progress: { type: Number, default: 0 },
        currentModule: { type: String },
        enrolledAt: { type: Date, default: Date.now },
        lastAccessed: { type: Date },
        completed: { type: Boolean, default: false },
        completedLessons: [{ type: String }],
      },
    ],
    connections: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    sentRequests: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    receivedRequests: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    // --- BLOCKED USERS (NEW) ---
    blockedUsers: [{
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User'
    }],
    // --- CAREER INTELLIGENCE ---
    savedJobs: [
      {
        jobId: { type: mongoose.Schema.Types.ObjectId, ref: "Job" },
        savedAt: { type: Date, default: Date.now },
        tag: { type: String, default: "" },
      },
    ],
    careerProfileId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Resume",
    },
    quickProfile: {
      topSkills: [{ type: String }],
      seniority: { type: String, default: "" },
      targetRole: { type: String, default: "" },
      lastSyncedAt: { type: Date },
    },
        // --- PUSH NOTIFICATIONS (multi-device) ---
    pushTokens: {
      select: false, // read only by the push code, which selects it by name
      type: [
      {
        token: { type: String, required: true },
        platform: { type: String, enum: ['ios', 'android', 'web', 'unknown'], default: 'unknown' },
        // Which Android notification channels this app build created:
        // 'snd_v1' = one channel per sound (new builds), 'legacy' = old builds
        channels: { type: String, default: 'legacy' },
        // EAS project the app was built under (sent by the app, or learned from Expo)
        projectId: { type: String },
        updatedAt: { type: Date, default: Date.now },
      },
      ],
    },

    // --- LIFETIME RESUME CREATION TRACKER ---
    resumeCreationCount: {
      type: Number,
      default: 0,
      min: 0,
    },
  },
  {
    timestamps: true,
  },
);

// --- SECRETS NEVER LEAVE THE SERVER ---
// The fields above marked select: false are not loaded unless a query asks for them. If one
// was selected on purpose (login, webhooks, Woo), this strips it from every JSON response.
const HIDDEN_FIELDS = [
  "password",
  "webhookSecret",
  "wooConsumerKey",
  "wooConsumerSecret",
  "shopifyAccessToken",
  "shopifyClientId",
  "shopifyClientSecret",
  "shopifyWebhookSecret",
  "pushTokens",
  "idCardFront",
  "idCardBack",
  "livePicture",
];
userSchema.set("toJSON", {
  transform(doc, ret) {
    for (const f of HIDDEN_FIELDS) delete ret[f];
    return ret;
  },
});
userSchema.statics.HIDDEN_FIELDS = HIDDEN_FIELDS;

// --- INDEXES ---
userSchema.index({ shopifyStoreUrl: 1 }, {
  name: "unique_brand_shopify_store",
  unique: true,
  partialFilterExpression: { role: "brand", shopifyStoreUrl: { $gt: "" } },
});
userSchema.index({ role: 1, status: 1 });
userSchema.index({ university: 1, role: 1 });
// feat/admin-breakdown: the admin overview's city filter (additive)
userSchema.index({ role: 1, city: 1 });
userSchema.index({ brandApprovalStatus: 1, role: 1 }); // For filtering brands
userSchema.index({ accountStatus: 1 });
// feat/account-suspension: the "active again" notices still owed (services/suspensionExpiry.js); only those rows
userSchema.index({ "suspension.liftNoticePending": 1 }, { partialFilterExpression: { "suspension.liftNoticePending": true } });
userSchema.index({ blockedUsers: 1 });
userSchema.index({ 'pushTokens.token': 1 });

// --- PRE-SAVE HOOK: AUTOMATIC REFERRAL CODE GENERATION ---
userSchema.pre("save", async function () {
  // the first time the account becomes Verified (feat/app-growth)
  if (this.status === "Verified" && !this.verifiedAt && (this.isNew || this.isModified("status"))) this.verifiedAt = new Date();
  if (this.role === "student" && !this.referralCode) {
    let isUnique = false;
    let newCode = "";
    let attempts = 0;
    const maxAttempts = 15;

    while (!isUnique && attempts < maxAttempts) {
      attempts++;
      newCode = Math.random().toString(36).substring(2, 8).toUpperCase();
      const existing = await this.constructor.findOne({
        referralCode: newCode,
      });

      if (!existing) {
        isUnique = true;
      }
    }

    if (isUnique) {
      this.referralCode = newCode;
    } else {
      throw new Error("Failed to generate a unique referral code.");
    }
  }
});

// feature flags (config/featureFlags.js): a student default never applies to an employer, brand or admin. The list of
// non-student accounts is refreshed every 30 s; a new or changed account saved on this server is marked at once.
userSchema.post("save", function (doc) {
  try { require("../config/featureFlags").markAccountRole(String(doc._id), doc.role); } catch { /* never blocks a save */ }
});

module.exports = mongoose.model("User", userSchema);