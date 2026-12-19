// ==================== auth.routes.js (COMPLETE FIXED VERSION) ====================
require("dotenv").config();
const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { body, validationResult } = require("express-validator");
const multer = require("multer");
const { storage, uploadLogo, hasCloudinary, deleteFromCloudinary } = require("../config/cloudinary");
const User = require("../models/User");
const accountStatus = require("../services/accountStatus"); // plan P0-6: suspended / banned (flag accountStatusEnforce)
const University = require("../models/University");
const universities = require("../services/universities");
const Notification = require("../models/Notification");
const Application = require("../models/Application");
const path = require("path");
const mongoose = require("mongoose");
const Package = require("../models/Package");
const fs = require("fs");
const router = express.Router();
const EngagementEvent = require("../models/EngagementEvent");
// ==========================================
// EMAIL + OTP
// Email goes over HTTPS (Resend/Brevo) because Railway blocks SMTP.
// OTPs are stored hashed in MongoDB (models/OtpCode.js), not in memory.
// ==========================================
const crypto = require("crypto");
const { sendMail, logMailerStatus } = require("../utils/mailer");
const OtpCode = require("../models/OtpCode");
const accountDeletion = require("../services/accountDeletion");
const loginGuard = require("../services/loginGuard"); // brute-force protection for /login

logMailerStatus();

const OTP_TTL_MS = 10 * 60 * 1000;   // code valid for 10 minutes
const OTP_RESEND_MS = 60 * 1000;     // 1 new code per minute
// the e-mail provider's daily quota is used up (utils/mailer.js, error code EMAIL_QUOTA): the student sees this
// (the app shows it on the code screens), with code "EMAIL_QUOTA" in the reply
const EMAIL_QUOTA_MESSAGE = "We couldn't send your code right now, try again in a few minutes";
const isQuotaError = (e) => e?.code === "EMAIL_QUOTA";
const quotaReply = (extra = {}) => ({ code: "EMAIL_QUOTA", message: EMAIL_QUOTA_MESSAGE, ...extra });
const OTP_MAX_ATTEMPTS = 5;          // wrong tries before code is burned

const hashOtp = (otp) =>
  crypto
    .createHash("sha256")
    .update(`${otp}:${process.env.JWT_SECRET}`)
    .digest("hex");

const otpEmailHtml = (name, otp) => `
  <div style="font-family: Arial, sans-serif; max-width: 500px; margin: 0 auto; padding: 20px;">
    <h2 style="color: #1a1a1a;">Password reset code</h2>
    <p>Hi ${name || "there"},</p>
    <p>Use this code to reset your tdc password:</p>
    <div style="background: #f9c349; padding: 20px; text-align: center; border-radius: 10px; margin: 20px 0;">
      <h1 style="color: #1a1a1a; font-size: 36px; letter-spacing: 6px; margin: 0;">${otp}</h1>
    </div>
    <p>It expires in <strong>10 minutes</strong>.</p>
    <p>If you didn't ask for this, ignore this email. Your password stays the same.</p>
    <p>The Deft Crew</p>
  </div>`;

// ==========================================
// SIGN-UP EMAIL CODE
// New student accounts must confirm their email with a 6-digit code before
// they can sign in. Accounts created before this (emailVerified unset) are
// not affected.
// ==========================================
const SIGNUP_PURPOSE = "signup-verify";

const maskEmail = (email = "") => {
  const [local = "", domain = ""] = String(email).split("@");
  return `${local.slice(0, 2)}${"*".repeat(Math.max(local.length - 2, 1))}@${domain}`;
};

const signupEmailHtml = (name, otp) => `
  <div style="font-family: Arial, sans-serif; max-width: 500px; margin: 0 auto; padding: 20px;">
    <h2 style="color: #1a1a1a;">Confirm your email</h2>
    <p>Hi ${name || "there"}, welcome to tdc.</p>
    <p>Enter this code in the app to finish creating your account:</p>
    <div style="background: #f9c349; padding: 20px; text-align: center; border-radius: 10px; margin: 20px 0;">
      <h1 style="color: #1a1a1a; font-size: 36px; letter-spacing: 6px; margin: 0;">${otp}</h1>
    </div>
    <p>It expires in <strong>10 minutes</strong>.</p>
    <p>If you didn't sign up, ignore this email.</p>
    <p>The Deft Crew</p>
  </div>`;

// Sends a fresh sign-up code. Returns { sent, retryAfter, error }.
// force=false respects the 1-per-minute limit.
async function sendSignupCode(user, { force = false } = {}) {
  const last = await OtpCode.findOne({ user: user._id, purpose: SIGNUP_PURPOSE })
    .sort({ createdAt: -1 })
    .lean();
  if (!force && last && Date.now() - new Date(last.createdAt).getTime() < OTP_RESEND_MS) {
    const wait = Math.ceil((OTP_RESEND_MS - (Date.now() - new Date(last.createdAt).getTime())) / 1000);
    return { sent: false, retryAfter: wait };
  }

  const otp = crypto.randomInt(100000, 1000000).toString();
  await OtpCode.deleteMany({ user: user._id, purpose: SIGNUP_PURPOSE });
  const record = await OtpCode.create({
    user: user._id,
    purpose: SIGNUP_PURPOSE,
    codeHash: hashOtp(otp),
    expiresAt: new Date(Date.now() + OTP_TTL_MS),
  });

  // local development only: LOG_DEV_CODES=true and not production (never set it on Railway)
  if (process.env.LOG_DEV_CODES === "true" && process.env.NODE_ENV !== "production") {
    console.log(`🔑 [dev] sign-up code for user ${user._id}: ${otp}`);
  }

  try {
    await sendMail({
      to: user.email,
      subject: "Your tdc sign-up code",
      html: signupEmailHtml(user.name, otp),
      priority: "critical",
      kind: "signup_code",
    });
    return { sent: true, retryAfter: OTP_RESEND_MS / 1000 };
  } catch (e) {
    await OtpCode.deleteOne({ _id: record._id });
    console.error("[signup] code email failed:", e.message);
    return { sent: false, retryAfter: 0, error: isQuotaError(e) ? "quota_exceeded" : "mail_failed" };
  }
}

const signToken = (user) =>
  jwt.sign(
    { id: user._id, role: user.role },
    process.env.JWT_SECRET,
    { expiresIn: "180d" }
  );

// Helper function to cleanup uploaded files
const cleanupFile = async (file) => {
  if (!file) return;
  try {
    if (hasCloudinary && file.filename) {
      await deleteFromCloudinary(file.filename);
      console.log(`🗑️ Deleted Cloudinary file: ${file.filename}`);
    } else if (file.path) {
      if (fs.existsSync(file.path)) {
        fs.unlinkSync(file.path);
        console.log(`🗑️ Deleted local file: ${file.path}`);
      }
    }
  } catch (error) {
    console.error("Error cleaning up file:", error);
  }
};

// ==========================================
// AUTH MIDDLEWARE
// ==========================================
// named authMiddleware: applyPermissions (middleware/adminAccess.js) puts the admin check right after a function named auth…
// allowLockedScreen (feat/account-suspension, GET /me): a suspended account on a client with the suspended screen gets
// through with req.suspension set; an older client gets the 401 as before (it signs out).
const makeAuthMiddleware = ({ allowLocked = false, allowLockedScreen = false } = {}) => async function authMiddleware(req, res, next) {
  try {
    const token = req.headers.authorization?.split(" ")[1];
    if (!token) {
      return res.status(401).json({ message: "No token provided" });
    }

    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    req.userId = decoded.id;
    req.userRole = decoded.role;
    // suspended / banned accounts (P0-6, flag accountStatusEnforce), as in middleware/auth.middleware.js
    const lock = allowLocked ? { locked: false } : await accountStatus.lockOfId(decoded.id);
    if (lock.locked && allowLockedScreen && accountStatus.wantsScreen(req)) req.suspension = lock;
    else if (lock.locked) return res.status(accountStatus.lockStatus(req, 401)).json(accountStatus.lockBody(lock, req));
    // Phase A (adminSessionsV1): an admin token needs a live session, as in middleware/auth.middleware.js
    const session = await require("../services/adminSessions").checkToken(decoded);
    if (!session.ok) return res.status(401).json({ code: session.code, message: session.message });

    next();
  } catch (err) {
    console.error("Auth middleware error:", err);
    return res.status(401).json({ message: "Invalid token" });
  }
};
const authMiddleware = makeAuthMiddleware();
// only for DELETE /delete-account: a suspended or banned account may still delete itself (owner, 10 Dec 2026)
const authMiddlewareAllowLocked = makeAuthMiddleware({ allowLocked: true });
// only for GET /me: the suspended screen reads the account and its suspension (feat/account-suspension)
const authMiddlewareMe = makeAuthMiddleware({ allowLockedScreen: true });
// a locked account's lock with its reason code (User.suspension is select: false, so the login reply never carries it)
async function lockWithCode(user) {
  const held = accountStatus.lockOf(user);
  if (!held.locked) return held;
  const s = await User.findById(user._id).select("+suspension").lean();
  return accountStatus.lockOf({ ...(user.toObject ? user.toObject() : user), suspension: s?.suspension ? { code: s.suspension.code } : undefined });
}

// Admin check against the database (the role in a token can be out of date). Phase A: an admin with this permission
// (services/adminAccess.js; shadow mode until adminRbacEnforce).
const adminAccess = require("../services/adminAccess");
async function isAdminUser(userId, permission) {
  if (!mongoose.Types.ObjectId.isValid(String(userId))) return false;
  const u = await User.findById(userId).select("role adminAccess").lean();
  return adminAccess.adminAllowed(u, permission, `auth ${permission}`);
}

// ==========================================
// SIGNUP ROUTE - FIXED
// ==========================================
// ==========================================
// SIGNUP ROUTE - FIXED
// ==========================================
const SIGNUP_ROLES = ["student", "brand", "traveler", "employee"];

router.post("/signup", async (req, res) => {
  try {
    const {
      role,
      email,
      password,
      fullName,
      brandName,
      rollNo,
      isAlumni,
      phone,
      universityName,
      universityId: universityIdInput,
      address,
      instagram,
      referralCodeInput,
      city,
      gender,            // ← ADD
  academicLevel,     // ← ADD
    } = req.body;

    // 1. Validate required fields
    if (!email || !password || !role) {
      return res.status(400).json({ error: "Missing required fields" });
    }
    // Public signup only creates these roles. Admin accounts are made by an admin
    // (POST /api/admin/users/create), never by signing up.
    if (!SIGNUP_ROLES.includes(role)) {
      return res.status(400).json({ error: "Invalid role" });
    }

    // 1b. blacklisted by confession safety (plan P4-1b): the e-mail or phone can't sign up again (hashes only;
    // the list is empty unless an admin used a safety e-mail's blacklist link)
    if (await require("./safetyActions.routes").isBlocked({ email, phone })) {
      return res.status(403).json({ code: "SIGNUP_BLOCKED", error: "this e-mail or phone number can't be used to sign up.", message: "this e-mail or phone number can't be used to sign up." });
    }

    // 2. Check if user already exists
    const existingUser = await User.findOne({ email });
    if (existingUser) {
      // Started signing up before but never entered the code: send a new code
      // and take them to the code screen (account details stay as they were)
      if (existingUser.emailVerified === false) {
        let r = { sent: false, retryAfter: 0 };
        try {
          r = await sendSignupCode(existingUser);
        } catch (e) {}
        return res.status(200).json({
          success: true,
          requiresVerification: true,
          resumed: true,
          message: "You already started signing up. Enter the code we emailed you.",
          userId: existingUser._id,
          email: maskEmail(existingUser.email),
          emailSent: !!r.sent,
          retryAfter: r.retryAfter || 0,
          ...(r.error === "quota_exceeded" ? quotaReply() : {}),
        });
      }
      return res.status(400).json({ error: "Email already used" });
    }

    // 3. Hash password
    const hashedPassword = await bcrypt.hash(password, 10);

    let universityId = null;
    let universityDisplay = "";
    let name = "";

    // 4. Role logic
    if (role === "student") {
      if (!fullName || (!universityName && !universityIdInput)) {
        return res.status(400).json({ error: "Name and university required" });
      }
      name = fullName;
      // the shared list (services/universities.js): an approved university by id. A name without an id (the app's
      // bundled list while offline, or an old app build) is matched to the list; an old build's name that matches
      // nothing is kept as an unmatched entry for the admin (never shown in the list), so signup still works
      let uni = null;
      if (universityIdInput && mongoose.Types.ObjectId.isValid(String(universityIdInput))) {
        uni = await University.findOne({ _id: universityIdInput, status: "approved" }).lean();
        if (!uni) return res.status(400).json({ error: "Pick your university from the list", code: "UNIVERSITY_NOT_AVAILABLE" });
      } else {
        const typed = String(universityName).replace(/\s+/g, " ").trim().slice(0, 150);
        const cityPart = (typed.split(/\s+[—–-]\s+/)[1] || city || "").trim();
        uni = (await universities.bestMatch(typed, cityPart)) || (await universities.unmatchedEntry(typed));
        if (!uni) return res.status(400).json({ error: "Pick your university from the list", code: "UNIVERSITY_NOT_AVAILABLE" });
      }
      // feat/admissions: a foreign university (admissions tracker) is never a student's university
      if (!universities.isLocal(uni)) return res.status(400).json({ error: "Pick your university from the list", code: "UNIVERSITY_NOT_AVAILABLE" });
      universityId = uni._id;
      universityDisplay = uni.name;
    } else if (role === "brand") {
      if (!brandName) {
        return res.status(400).json({ error: "Brand name required" });
      }
      name = brandName;
    } else if (role === "traveler") {
      if (!fullName) {
        return res.status(400).json({ error: "Full name required" });
      }
      name = fullName;
    } else if (role === "employee") {
      if (!fullName) {
        return res.status(400).json({ error: "Employee name required" });
      }
      name = fullName;
    }

    // 5. Handle Referrer lookup
    let referrer = null;
    if (referralCodeInput) {
      const code = typeof referralCodeInput === "string" ? referralCodeInput.trim().toUpperCase() : "";
      if (/^[A-Z0-9]{4,12}$/.test(code)) {
        referrer = await User.findOne({ referralCode: code, role: "student" });
      }
      if (!referrer) return res.status(400).json({ message: "Referral code not found. Check the code or leave it blank." });
    }

    // 6. Create the User
    const userData = {
      name,
      email,
      password: hashedPassword,
      role,
      isAlumni: !!isAlumni,
      rollNo,
      phone,
      university: universityId,
      ...(universityDisplay ? { universityName: universityDisplay } : {}),
      address,
      instagram,
      status: "Not Verified",
      // students confirm their email with a code before first sign-in
      ...(role === "student" ? { emailVerified: false } : {}),
      // owner (P3b): a student who didn't give a city has none (brands / employers keep "Karachi", as before)
      city: city?.trim() || (role === "student" ? "" : "Karachi"),
      referredBy: referrer ? referrer._id : null,
       gender: gender || "",                 // ← ADD
  academicLevel: academicLevel || "",   // ← ADD
    };

    if (role === "brand") {
      userData.brandName = brandName;
      userData.companyName = brandName;
    } else if (role === "employee") {
      userData.companyName = fullName;
    }

    const user = await User.create(userData);

    // 🎯 Ensure the new user has an engagement profile from day one
    try {
      const { ensureProfile } = require("../services/engagement");
      await ensureProfile(user._id);
    } catch (e) {
      console.error("[engagement] ensureProfile on signup failed:", e.message);
    }

    // ═════════════════════════════════════════════════════════════
    // 7. REFERRAL PIPELINE — only when there's a referrer
    // ═════════════════════════════════════════════════════════════
    // ═════════════════════════════════════════════════════════════
// 7. REFERRAL PIPELINE — only when there's a referrer
// ═════════════════════════════════════════════════════════════
if (referrer) {
  // 7a. Increment RAW signup count
  const updatedReferrer = await User.findByIdAndUpdate(
    referrer._id,
    { $inc: { referralCount: 1 } },
    { returnDocument: 'after' }
  );

  // 7b. Auto-unlock TDC card at 10 raw signups
  if (
    updatedReferrer.referralCount >= 10 &&
    !updatedReferrer.canApplyForTdcCard
  ) {
    updatedReferrer.canApplyForTdcCard = true;
    await updatedReferrer.save();
  }

  // 7c. the referral awards (services/engagement/referralSignup.js); with referralVerifyGate they wait for the
  //     student's e-mail code (verify-otp below pays them)
  await require("../services/engagement/referralSignup").onSignup(referrer, user);

  // 7d. Live badge eval — AFTER canApplyForTdcCard is updated
  try {
    const { evaluateBadgesNow } = require("../services/engagement/engine");
    const result = await evaluateBadgesNow(referrer._id);
    if (result?.granted?.length) {
      console.log(
        `[signup] granted badges to referrer ${referrer._id}:`,
        result.granted
      );
    }
  } catch (e) {
    console.error("[signup] referrer badge eval failed:", e.message);
  }
}
// ═════════════════════════════════════════════════════════════
// END referral pipeline
// ═════════════════════════════════════════════════════════════
    // ═════════════════════════════════════════════════════════════
    // END referral pipeline
    // ═════════════════════════════════════════════════════════════

    // 8. Welcome notification for new student (OUTSIDE the if-referrer block)
    if (role === "student") {
      try {
        await Notification.create({
          recipient: user._id,
          title: "Welcome to the Crew! 🚀",
          description: `Hey ${name}! Your student account is ready. Explore exclusive deals.`,
          type: "System",
          icon: "party-popper",
          readBy: [],
        });

      } catch (nError) {
        console.error("Notification Error:", nError.message);
      }

      // Send the 6-digit code; the app opens the code screen next
      let codeResult = { sent: false };
      try {
        codeResult = await sendSignupCode(user, { force: true });
      } catch (e) {
        console.error("[signup] code failed:", e.message);
      }

      return res.status(201).json({
        success: true,
        message: codeResult.sent
          ? `Code sent to ${maskEmail(user.email)}`
          : codeResult.error === "quota_exceeded" ? EMAIL_QUOTA_MESSAGE : "Account created. Tap resend to get your code.",
        ...(codeResult.error === "quota_exceeded" ? { code: "EMAIL_QUOTA" } : {}),
        requiresVerification: true,
        userId: user._id,
        email: maskEmail(user.email),
        emailSent: !!codeResult.sent,
        retryAfter: codeResult.sent ? codeResult.retryAfter : 0,
      });
    }

    // 9. Return success response: the safe shape (owner, after P3b; as admin replies): no password, codes, push
    // tokens, webhook / store secrets or ID-card pictures (no app reads them from this reply)
    const userResponse = require("../utils/safeRecord").safeRecord(user.toObject());

    res.status(201).json({
      message: "Signup successful",
      user: userResponse,
    });
  } catch (err) {
    console.error("Signup Error:", err);
    res.status(500).json({ error: require("../utils/safeError")(err) });
  }
});

// ==========================================
// LOGIN ROUTE
// ==========================================
router.post("/login", async (req, res) => {
  try {
    const { email, password } = req.body || {};

    // brute-force protection (services/loginGuard.js): a locked email or address gets 429 before any check
    const lock = loginGuard.check(req, email);
    if (lock.locked) return loginGuard.reply(res, lock);

    // password is hidden by default; login needs it for the bcrypt check (the response strips it)
    const user = await User.findOne({ email }).select("+password").populate("university");

    if (!user) { loginGuard.fail(req, email); return res.status(404).json({ message: "User not found" }); }

    const match = await bcrypt.compare(String(password || ""), user.password);

    if (!match) { loginGuard.fail(req, email); return res.status(401).json({ message: "Invalid password" }); }
    loginGuard.success(req, email);

    // suspended / banned (only while the accountStatusEnforce flag is on; admins never), after the password check so a
    // wrong password never reveals an account's status
    const held = await lockWithCode(user);
    // feat/account-suspension: a client with the suspended screen signs in and shows it (its requests then get 403
    // ACCOUNT_SUSPENDED, except the allowed ones); older clients get the 403 and no token, as before
    if (held.locked && accountStatus.wantsScreen(req)) {
      return res.json({ token: signToken(user), user: require("../utils/safeRecord").safeRecord(user.toObject()), suspension: accountStatus.lockBody(held, req) });
    }
    if (held.locked) return res.status(403).json(accountStatus.lockBody(held));

    // Signed up but never confirmed the email: send a code, app opens the code screen
    if (user.emailVerified === false) {
      let r = { retryAfter: 0 };
      try {
        r = await sendSignupCode(user);
      } catch (e) {
        console.error("[login] code failed:", e.message);
      }
      return res.status(403).json({
        needsVerification: true,
        message: "Confirm your email to continue.",
        userId: user._id,
        email: maskEmail(user.email),
        retryAfter: r.retryAfter || 0,
        emailSent: !!r.sent,
        ...(r.error === "quota_exceeded" ? { code: "EMAIL_QUOTA", emailNotice: EMAIL_QUOTA_MESSAGE } : {}),
      });
    }

    // Phase A (adminSessionsV1): an admin from a new device gets a code first; a known device a session token
    const adminLogin = await require("../services/adminSessions").startLogin(user, req);
    if (adminLogin) return res.json(adminLogin.body);

    const token = signToken(user);

    res.json({
      token,
      user,
    });
  } catch (err) {
    res.status(500).json({ error: require("../utils/safeError")(err) });
  }
});

// ==========================================
// ADMIN SIGN-IN CODE (Phase A, adminSessionsV1): { sessionId, code } → { token, user }
// ==========================================
router.post("/admin/verify-code", async (req, res) => {
  try {
    const lock = loginGuard.check(req, `admin-code:${req.body?.sessionId || ""}`);
    if (lock.locked) return loginGuard.reply(res, lock);
    const r = await require("../services/adminSessions").verifyCode(req.body?.sessionId, req.body?.code);
    if (r.status !== 200) loginGuard.fail(req, `admin-code:${req.body?.sessionId || ""}`);
    return res.status(r.status).json(r.body);
  } catch (err) {
    console.error("[admin-sessions] verify failed:", err.message);
    return res.status(500).json({ message: "Server error. Please try again." });
  }
});

// ==========================================
// ADMIN INVITATION (Phase A): { token, password } sets the invited member's password (72-hour link, used once)
// ==========================================
router.post("/admin/accept-invite", async (req, res) => {
  try {
    const raw = String(req.body?.token || "");
    const password = String(req.body?.password || "");
    if (!/^[0-9a-f]{64}$/.test(raw)) return res.status(400).json({ message: "this invitation link isn't valid." });
    if (password.length < 8) return res.status(400).json({ message: "use at least 8 characters." });
    const AdminInvite = require("../models/AdminInvite");
    const inv = await AdminInvite.findOne({ tokenHash: crypto.createHash("sha256").update(raw).digest("hex") });
    if (!inv || inv.usedAt || inv.expiresAt < new Date()) return res.status(400).json({ message: "this invitation has expired or was used. ask a super admin for a new one." });
    const user = await User.findById(inv.user).select("role adminAccess email");
    if (!user || user.role !== require("../services/adminAccess").ADMIN_ROLE || user.adminAccess?.status === "suspended") return res.status(400).json({ message: "this invitation is no longer valid." });
    user.password = await bcrypt.hash(password, 10);
    await user.save();
    inv.usedAt = new Date();
    await inv.save();
    await require("../services/adminActionLog").recordSafe({ admin: user._id, action: "team.invite.accepted", targetType: "User", targetId: String(user._id), before: null, after: { accepted: true } });
    return res.json({ success: true, message: "your password is set. sign in." });
  } catch (err) {
    console.error("[team] accept invite failed:", err.message);
    return res.status(500).json({ message: "Server error. Please try again." });
  }
});

// ==========================================
// SIGN-UP: VERIFY CODE → signs the user in
// body: { userId, otp }
// ==========================================
router.post("/signup/verify-otp", async (req, res) => {
  const userId = String(req.body?.userId || "").trim();
  const otp = String(req.body?.otp || "").replace(/\D/g, "");

  if (!userId || otp.length !== 6) {
    return res.status(400).json({ message: "Enter the 6-digit code." });
  }
  if (!mongoose.Types.ObjectId.isValid(userId)) {
    return res.status(400).json({ message: "Invalid request. Please sign up again." });
  }

  try {
    const user = await User.findById(userId).populate("university");
    if (!user) return res.status(404).json({ message: "Account not found." });

    const sendLogin = async () => {
      const lock = await lockWithCode(user); // plan P0-6, as in /login
      if (lock.locked && !accountStatus.wantsScreen(req)) return res.status(403).json(accountStatus.lockBody(lock));
      // owner (after P3b): the safe shape (no password, codes, push tokens, secrets, ID-card pictures)
      const userObj = require("../utils/safeRecord").safeRecord(user.toObject());
      return res.json({ success: true, token: signToken(user), user: userObj, ...(lock.locked ? { suspension: accountStatus.lockBody(lock, req) } : {}) });
    };

    // already confirmed (e.g. double tap): just sign in
    if (user.emailVerified !== false) return await sendLogin();

    const record = await OtpCode.findOne({ user: userId, purpose: SIGNUP_PURPOSE }).sort({ createdAt: -1 });
    if (!record) {
      return res.status(400).json({ message: "No code found. Tap resend to get a new one." });
    }
    if (record.expiresAt.getTime() < Date.now()) {
      await OtpCode.deleteMany({ user: userId, purpose: SIGNUP_PURPOSE });
      return res.status(400).json({ message: "Code expired. Tap resend to get a new one." });
    }
    if (record.attempts >= OTP_MAX_ATTEMPTS) {
      await OtpCode.deleteMany({ user: userId, purpose: SIGNUP_PURPOSE });
      return res.status(429).json({ message: "Too many wrong tries. Tap resend to get a new code." });
    }

    const ok =
      record.codeHash.length === hashOtp(otp).length &&
      crypto.timingSafeEqual(Buffer.from(record.codeHash), Buffer.from(hashOtp(otp)));

    if (!ok) {
      record.attempts += 1;
      await record.save();
      const left = OTP_MAX_ATTEMPTS - record.attempts;
      return res.status(400).json({
        message: left > 0 ? `Wrong code. ${left} tries left.` : "Too many wrong tries. Tap resend to get a new code.",
      });
    }

    await OtpCode.deleteMany({ user: userId, purpose: SIGNUP_PURPOSE });
    user.emailVerified = true;
    await user.save();

    // referral rewards held back at signup (referralVerifyGate): paid now, once
    await require("../services/engagement/referralSignup").onEmailVerified(user);

    // welcome email now that the address is confirmed
    sendMail({
      to: user.email,
      subject: "Welcome to the Crew! 🚀",
      html: `<p>Welcome <b>${user.name || "there"}</b>! Your account is now active.</p>`,
      kind: "welcome",
    }).catch((err) => console.log("Mail Error:", err.message));

    return await sendLogin();
  } catch (err) {
    console.error("❌ Sign-up verify error:", err);
    return res.status(500).json({ message: "Server error. Please try again." });
  }
});

// ==========================================
// SIGN-UP: RESEND CODE
// body: { userId } or { email }
// ==========================================
router.post("/signup/resend-otp", async (req, res) => {
  try {
    const userId = String(req.body?.userId || "").trim();
    const email = String(req.body?.email || "").trim().toLowerCase();

    let user = null;
    if (userId && mongoose.Types.ObjectId.isValid(userId)) user = await User.findById(userId);
    if (!user && email) user = await User.findOne({ email });
    if (!user) return res.status(404).json({ message: "Account not found. Please sign up again." });

    if (user.emailVerified !== false) {
      return res.status(400).json({ alreadyVerified: true, message: "Your email is already confirmed. Sign in." });
    }

    const r = await sendSignupCode(user);
    if (!r.sent && r.retryAfter) {
      return res.status(429).json({
        message: `Please wait ${r.retryAfter}s before asking for a new code.`,
        retryAfter: r.retryAfter,
        userId: user._id,
      });
    }
    if (!r.sent && r.error === "quota_exceeded") {
      return res.status(503).json(quotaReply({ userId: user._id }));
    }
    if (!r.sent) {
      return res.status(503).json({ message: "We couldn't send the email right now. Please try again in a minute." });
    }

    return res.json({
      success: true,
      message: `New code sent to ${maskEmail(user.email)}`,
      userId: user._id,
      email: maskEmail(user.email),
      retryAfter: r.retryAfter,
    });
  } catch (err) {
    console.error("❌ Sign-up resend error:", err);
    return res.status(500).json({ message: "Server error. Please try again." });
  }
});

// ==========================================
// GET PROFILE (ME) - UPDATED
// ==========================================
router.get("/profile/me", authMiddleware, async (req, res) => {
  try {
    const user = await User.findById(req.userId)
      .select("-password")
      .populate("university");

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const userData = {
      ...(require("../utils/safeRecord").safeRecord(user.toObject())), // owner (after P3b): the safe shape
      isVip: user.isVip || false,
      canApplyForTdcCard: user.canApplyForTdcCard || false,
      paymentStatus: user.paymentStatus || "None",
      cardStatus: user.cardStatus || "Inactive",
      vipExpiry: user.vipExpiry || null,
      referralCount: user.referralCount || 0,
      referralCode: user.referralCode || "GENERATING...",
    };

    res.json(userData);
  } catch (err) {
    console.error("Error fetching profile:", err);
    res.status(500).json({ error: require("../utils/safeError")(err) });
  }
});

// ==========================================
// ACTIVATE VIP - UPDATED
// ==========================================
router.post("/activate-vip/:userId", authMiddleware, async (req, res) => {
  try {
    const userId = req.params.userId;
    
    console.log(`🔍 VIP Activation requested for user: ${userId}`);
    
    const requestingUser = await User.findById(req.userId);
    const targetUser = await User.findById(userId);
    
    if (!targetUser) {
      return res.status(404).json({ message: "User not found" });
    }

    if (req.userId !== userId && !adminAccess.adminAllowed(requestingUser, "cards.manage", "POST /api/auth/activate-vip")) {
      return res.status(403).json({ message: "Unauthorized" });
    }

    console.log(`📊 User ${targetUser.email} has ${targetUser.referralCount} referrals, isVip: ${targetUser.isVip}`);

    if (targetUser.referralCount >= 10) {
      targetUser.isVip = true;
      targetUser.canApplyForTdcCard = true;
      targetUser.paymentStatus = "Verified";
      targetUser.cardStatus = "Active";
      
      const expiryDate = new Date();
      expiryDate.setFullYear(expiryDate.getFullYear() + 1);
      targetUser.vipExpiry = expiryDate;
      
      await targetUser.save();

      console.log(`✅ VIP Activated successfully for ${targetUser.email}`);

      await Notification.create({
        recipient: targetUser._id,
        title: "🎉 TDC Privilege Card Activated!",
        description: `Your TDC Privilege Card is now active! Tap "View My TDC Card" to see your digital card.`,
        type: "System",
        icon: "card-account-details-star",
        readBy: [],
      });

      res.json({ 
        success: true, 
        message: "VIP activated successfully",
        user: {
          isVip: targetUser.isVip,
          canApplyForTdcCard: targetUser.canApplyForTdcCard,
          paymentStatus: targetUser.paymentStatus,
          vipExpiry: targetUser.vipExpiry,
          referralCount: targetUser.referralCount
        }
      });
    } else {
      console.log(`❌ User ${targetUser.email} only has ${targetUser.referralCount} referrals, needs 10`);
      res.status(400).json({ 
        message: `Need ${10 - targetUser.referralCount} more referrals to activate VIP`,
        referralCount: targetUser.referralCount,
        needed: 10 - targetUser.referralCount
      });
    }
  } catch (error) {
    console.error("VIP activation error:", error);
    res.status(500).json({ error: require("../utils/safeError")(error) });
  }
});

// ==========================================
// CHECK VIP STATUS
// ==========================================
router.get("/check-vip-status", authMiddleware, async (req, res) => {
  try {
    const user = await User.findById(req.userId);
    
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const canActivate = user.referralCount >= 10 && !user.isVip;
    
    res.json({
      referralCount: user.referralCount,
      isVip: user.isVip,
      canActivate: canActivate,
      canApplyForTdcCard: user.canApplyForTdcCard,
      paymentStatus: user.paymentStatus,
      vipExpiry: user.vipExpiry
    });
  } catch (error) {
    res.status(500).json({ error: require("../utils/safeError")(error) });
  }
});

// ==========================================
// FORGOT PASSWORD (SEND OTP)
// ==========================================
async function forgotPasswordHandler(req, res) {
  const emailOrPhone = String(req.body?.emailOrPhone || "").trim();

  if (!emailOrPhone) {
    return res.status(400).json({ message: "Email or phone required" });
  }

  try {
    const user = await User.findOne({
      $or: [{ email: emailOrPhone.toLowerCase() }, { phone: emailOrPhone }],
    }).select("_id name email");

    if (!user) {
      return res.status(404).json({ message: "No account found with this email or phone" });
    }
    if (!user.email) {
      return res.status(400).json({ message: "This account has no email. Contact support." });
    }

    // 1 code per minute
    const last = await OtpCode.findOne({ user: user._id, purpose: "password-reset" })
      .sort({ createdAt: -1 })
      .lean();
    if (last && Date.now() - new Date(last.createdAt).getTime() < OTP_RESEND_MS) {
      const wait = Math.ceil((OTP_RESEND_MS - (Date.now() - new Date(last.createdAt).getTime())) / 1000);
      return res.status(429).json({
        success: false,
        message: `Please wait ${wait}s before requesting a new code.`,
        userId: user._id,
        retryAfter: wait,
      });
    }

    const otp = crypto.randomInt(100000, 1000000).toString();

    // Only the newest code is valid
    await OtpCode.deleteMany({ user: user._id, purpose: "password-reset" });
    const record = await OtpCode.create({
      user: user._id,
      purpose: "password-reset",
      codeHash: hashOtp(otp),
      expiresAt: new Date(Date.now() + OTP_TTL_MS),
    });

    // local development only: LOG_DEV_CODES=true and not production (never set it on Railway)
    if (process.env.LOG_DEV_CODES === "true" && process.env.NODE_ENV !== "production") {
      console.log(`🔑 [dev] OTP for user ${user._id}: ${otp}`);
    }

    try {
      await sendMail({
        to: user.email,
        subject: "Your tdc password reset code",
        html: otpEmailHtml(user.name, otp),
        priority: "critical",
        kind: "password_reset_code",
      });
    } catch (mailError) {
      await OtpCode.deleteOne({ _id: record._id });
      if (isQuotaError(mailError)) return res.status(503).json(quotaReply({ success: false }));
      return res.status(503).json({
        message: "We couldn't send the email right now. Please try again in a minute.",
      });
    }

    // Masked email so the user knows where to look
    const [local, domain] = user.email.split("@");
    const masked = `${local.slice(0, 2)}${"*".repeat(Math.max(local.length - 2, 1))}@${domain}`;

    return res.json({
      success: true, // admin portal + older app builds check this
      message: `Code sent to ${masked}`,
      userId: user._id,
      email: masked,
      expiresIn: OTP_TTL_MS / 1000,
    });
  } catch (err) {
    console.error("❌ Forgot password error:", err);
    return res.status(500).json({ message: "Server error. Please try again." });
  }
}
router.post("/forgot-password", forgotPasswordHandler);

// ==========================================
// RESEND OTP (admin portal calls this). Same as forgot-password;
// accepts { emailOrPhone } or { userId }.
// ==========================================
router.post("/resend-otp", async (req, res) => {
  try {
    if (!req.body?.emailOrPhone && req.body?.userId && mongoose.Types.ObjectId.isValid(req.body.userId)) {
      const u = await User.findById(req.body.userId).select("email").lean();
      if (u?.email) req.body.emailOrPhone = u.email;
    }
  } catch (e) {}
  return forgotPasswordHandler(req, res);
});

// ==========================================
// VERIFY OTP
// ==========================================
router.post("/verify-otp", async (req, res) => {
  const userId = String(req.body?.userId || "").trim();
  const otp = String(req.body?.otp || "").replace(/\D/g, "");

  if (!userId || !otp) {
    return res.status(400).json({ message: "User ID and OTP are required" });
  }
  if (!mongoose.Types.ObjectId.isValid(userId)) {
    return res.status(400).json({ message: "Invalid request. Please request a new code." });
  }

  try {
    const record = await OtpCode.findOne({ user: userId, purpose: "password-reset" }).sort({ createdAt: -1 });

    if (!record) {
      return res.status(400).json({ message: "No code found. Please request a new one." });
    }
    if (record.expiresAt.getTime() < Date.now()) {
      await OtpCode.deleteMany({ user: userId, purpose: "password-reset" });
      return res.status(400).json({ message: "Code expired. Please request a new one." });
    }
    if (record.attempts >= OTP_MAX_ATTEMPTS) {
      await OtpCode.deleteMany({ user: userId, purpose: "password-reset" });
      return res.status(429).json({ message: "Too many wrong tries. Please request a new code." });
    }

    const ok =
      record.codeHash.length === hashOtp(otp).length &&
      crypto.timingSafeEqual(Buffer.from(record.codeHash), Buffer.from(hashOtp(otp)));

    if (!ok) {
      record.attempts += 1;
      await record.save();
      const left = OTP_MAX_ATTEMPTS - record.attempts;
      return res.status(400).json({
        message: left > 0 ? `Wrong code. ${left} tries left.` : "Too many wrong tries. Please request a new code.",
      });
    }

    await OtpCode.deleteMany({ user: userId, purpose: "password-reset" });

    const resetToken = jwt.sign(
      { id: userId, purpose: "password-reset" },
      process.env.JWT_SECRET,
      { expiresIn: "15m" }
    );

    return res.json({ success: true, message: "OTP verified", resetToken });
  } catch (err) {
    console.error("❌ Verify OTP error:", err);
    return res.status(500).json({ message: "Server error. Please try again." });
  }
});

// ==========================================
// RESET PASSWORD
// ==========================================
router.post("/reset-password", async (req, res) => {
  const { resetToken, newPassword } = req.body || {};

  if (!resetToken || !newPassword) {
    return res.status(400).json({ message: "Token and new password required" });
  }
  if (String(newPassword).length < 6) {
    return res.status(400).json({ message: "Password must be at least 6 characters" });
  }

  let decoded;
  try {
    decoded = jwt.verify(resetToken, process.env.JWT_SECRET);
  } catch (err) {
    return res.status(400).json({ message: "Session expired. Please request a new code." });
  }
  if (decoded.purpose !== "password-reset") {
    return res.status(400).json({ message: "Invalid reset session." });
  }

  try {
    const user = await User.findById(decoded.id);
    if (!user) return res.status(404).json({ message: "User not found" });

    user.password = await bcrypt.hash(String(newPassword), 10);
    await user.save();

    await OtpCode.deleteMany({ user: user._id });

    sendMail({
      to: user.email,
      subject: "Your tdc password was changed",
      priority: "critical",
      kind: "password_changed",
      html: `<p>Hi ${user.name || "there"},</p><p>Your password was just reset. If this wasn't you, contact support right away.</p><p>The Deft Crew</p>`,
    }).catch(() => {});

    return res.json({ success: true, message: "Password reset successfully" });
  } catch (err) {
    console.error("❌ Reset password error:", err);
    return res.status(500).json({ message: "Server error. Please try again." });
  }
});

// ==========================================
// ADMIN: APPROVE USER
// ==========================================
router.post("/approve-user/:id", authMiddleware, async (req, res) => {
  try {
    if (!(await isAdminUser(req.userId, "students.verify"))) {
      return res.status(403).json({ message: "Admin access required" });
    }
    // verifiedAt (feat/app-growth): only the first time; re-approving an already verified account keeps its date
    const before = await User.findById(req.params.id).select("status verifiedAt").lean();
    const set = { status: "Verified", ...(before && !before.verifiedAt && before.status !== "Verified" ? { verifiedAt: new Date() } : {}) };
    const user = await User.findByIdAndUpdate(req.params.id, set, { returnDocument: 'after' });
    res.json({ message: "User Verified", user });
  } catch (err) {
    res.status(500).json({ error: require("../utils/safeError")(err) });
  }
});

// ==========================================
// ADMIN: VERIFY USER
// ==========================================
router.patch("/verify-user/:targetUserId", authMiddleware, async (req, res) => {
  try {
    if (!(await isAdminUser(req.userId, "students.verify"))) {
      return res.status(403).json({ message: "Admin access required" });
    }
    const updatedUser = await User.findByIdAndUpdate(
      req.params.targetUserId,
      { isVerified: true },
      { returnDocument: 'after' }
    );

    await Notification.create({
      recipient: updatedUser._id,
      title: "Account Verified! ✅",
      description: "Welcome to the elite club! Your student status is verified. Enjoy premium discounts.",
      type: "System",
      icon: "sparkles",
    });

    res.json({ message: "User verified and notified." });
  } catch (err) {
    res.status(500).json({ message: require("../utils/safeError")(err) });
  }
});

// ==========================================
// EXCHANGE APPLICATION
// ==========================================
router.post("/exchange/apply", authMiddleware, async (req, res) => {
  try {
    const { programId, formData, experiences } = req.body;

    const existingApp = await Application.findOne({
      programId,
      userId: req.userId,
    });

    if (existingApp) {
      return res
        .status(400)
        .json({ message: "You have already applied for this program." });
    }

    const newApp = new Application({
      programId,
      userId: req.userId,
      formData,
      experiences,
    });

    await newApp.save();

    await Notification.create({
      recipient: req.userId,
      title: "Application Received",
      description: "We've received your exchange application and are reviewing it!",
      type: "System",
      icon: "clipboard-check",
    });
try {
  const { track } = require('../services/engagement');
  await track(req.userId, 'scholarship_applied', {
    meta: { programId, applicationId: newApp._id.toString() },
    dedupeKey: `scholarship_apply:${req.userId}:${programId}`,
  });
} catch (e) {
  console.error('[engagement] scholarship_applied hook failed:', e.message);
}
    res.status(201).json({ success: true, message: "Application Submitted" });
  } catch (err) {
    res.status(500).json({ error: require("../utils/safeError")(err) });
  }
});

// ==========================================
// SCHOLARSHIP — TRACK EXTERNAL APPLY (awards scholarship_applied points)
// Called when user taps "Apply Now" on a program and opens the university website.
// Idempotent: same user + same program = only one award ever.
// ==========================================
router.post("/exchange/track-external", authMiddleware, async (req, res) => {
  try {
    const { programId } = req.body;
    const userId = req.userId;

    if (!userId) {
      return res.status(401).json({ error: "Authentication required" });
    }
    if (!programId) {
      return res.status(400).json({ error: "programId is required" });
    }

    // Validate ObjectId format
    if (!mongoose.Types.ObjectId.isValid(programId)) {
      return res.status(400).json({ error: "Invalid programId" });
    }

    // 🎯 Fire scholarship_applied with a stable dedupe key.
    //    Same dedupeKey as /exchange/apply so a user can't double-earn
    //    by both internally applying AND opening the external link.
    let engagement = null;
    try {
      const { track } = require("../services/engagement");
      engagement = await track(String(userId), "scholarship_applied", {
        meta: { programId: String(programId), viaExternal: true },
        dedupeKey: `scholarship_apply:${userId}:${programId}`,
      });
    } catch (e) {
      console.error("[engagement] external scholarship_applied failed:", e.message);
    }

    return res.json({
      success: true,
      message: "Scholarship link opened — points awarded",
      engagement: engagement || undefined,
    });
  } catch (err) {
    console.error("Track external scholarship error:", err);
    res.status(500).json({
      error: "Failed to track external scholarship",
      details: err.message,
    });
  }
});

// ==========================================
// PUBLIC PACKAGES
// ==========================================
router.get("/packages/public", async (req, res) => {
  try {
    const packages = await Package.find().sort({ createdAt: -1 });
    res.json(packages);
  } catch (error) {
    res.status(500).json({ error: require("../utils/safeError")(error) });
  }
});

// ==========================================
// GET CURRENT USER (ME)
// (owner, after P3b: /me must come before /:id, which used to answer it with a 400)
// ==========================================
router.get("/me", authMiddlewareMe, async (req, res) => {
  try {
    const user = await User.findById(req.userId)
      .select("-password")
      .populate("university");

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const userData = {
      ...(require("../utils/safeRecord").safeRecord(user.toObject())), // owner (after P3b): the safe shape
      logo: user.logo || "",
      companyName: user.companyName || user.brandName || "",
      brandName: user.brandName || "",
      // feat/account-suspension: only for a client with the suspended screen, only while suspended
      ...(req.suspension ? { suspension: accountStatus.lockBody(req.suspension, req) } : {}),
    };

    res.json(userData);
  } catch (err) {
    console.error("Error fetching user data:", err);
    res.status(500).json({ error: require("../utils/safeError")(err) });
  }
});

// ==========================================
// GET USER BY ID
// ==========================================
router.get("/:id", authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        message: "Invalid User ID format or route not found.",
      });
    }
    // owner (after P3b): who may read an account here, and what they get
    //   self   their own record, in the safe shape (no password, codes, push tokens, secrets, ID-card pictures)
    //   admin  the Phase A check (students.view); phone and e-mail only with pii.view (masked without it, whether or
    //          not permissions are enforced yet); ID-card pictures are select: false, so never part of this reply
    //   anyone else (other students, brands, guests): 403, as before (no screen needs another person's record here)
    const self = String(req.userId) === id;
    if (!self && !(await isAdminUser(req.userId, "students.view"))) {
      return res.status(403).json({ message: "You can only view your own account." });
    }

    const user = await User.findById(id)
      .select("-password")
      .populate("university");

    if (!user) return res.status(404).json({ message: "User not found" });
    const { safeRecord } = require("../utils/safeRecord");
    if (self) return res.json(safeRecord(user.toObject()));
    const viewer = await User.findById(req.userId).select("role adminAccess").lean();
    const pii = adminAccess.has(viewer, "pii.view");
    res.json(safeRecord(user.toObject(), { documents: pii, mask: !pii }));
  } catch (err) {
    res.status(500).json({ error: require("../utils/safeError")(err) });
  }
});

// ==========================================
// DELETE ACCOUNT (the app: Settings → log out → delete account)
// ==========================================
// The steps are in services/accountDeletion.js deleteOwnAccount, shared with the web page below.
// owner (10 Dec 2026): a suspended or banned account can delete itself too (its e-mail and phone stay blocked, hashed)
router.delete("/delete-account", authMiddlewareAllowLocked, async (req, res) => {
  try {
    await accountDeletion.deleteOwnAccount(req.userId, { via: "app" });
    return res.status(200).json({
      message: "Account deleted successfully",
      success: true
    });
  } catch (error) {
    if (error instanceof accountDeletion.DeletionError && error.status === 404) {
      return res.status(404).json({ error: "User not found" });
    }
    console.error("❌ Delete account error:", error?.message || error);
    res.status(500).json({ error: "Failed to delete account. Please try again." });
  }
});

// ==========================================
// DELETE ACCOUNT FROM THE WEB (gettdc.pk/delete-account, signed out; feat/delete-account)
// ==========================================
//   POST /delete-account/request-code  { email }
//        → always the same 200 reply, whether or not an account uses the e-mail (no account lookup before the
//          reply; the code is made and e-mailed after it, critical priority like sign-up codes). Admin accounts
//          get no code.
//   POST /delete-account/confirm       { email, code, confirmText: "delete my account" }
//        → the account is deleted with the same steps as the app's DELETE /delete-account (deleteOwnAccount,
//          audit entry via "web"). A wrong, used, expired or unknown code: one reply for all of them.
// Each route: 5 an hour per address AND 5 an hour per e-mail (RATE_LIMIT_WEB_DELETE_MAX). Both are on the
// guest-writes allowlist (middleware/rejectGuestWrites.js) and in tests/guest-public-routes.
const { rateLimit } = require("express-rate-limit");
const WEB_DELETE_PURPOSE = "web-delete";
const WEB_DELETE_PHRASE = "delete my account";
const WEB_DELETE_SENT = "If a tdc account uses this email, we've sent it a 6-digit code. The code works for 10 minutes.";
const WEB_DELETE_BAD_CODE = "That code is wrong or has expired. Request a new code.";
const WEB_DELETE_HELP = "privacy@gettdc.pk";
const webDeleteEmail = (req) => String(req.body?.email || "").trim().toLowerCase().slice(0, 254);
const webDeleteLimit = (name, keyOf) => rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: () => Math.max(1, Number(process.env.RATE_LIMIT_WEB_DELETE_MAX) || 5),
  standardHeaders: "draft-7",
  legacyHeaders: false,
  validate: false,
  keyGenerator: (req) => `web-delete:${name}:${keyOf(req)}`,
  handler: (req, res) => res.status(429).json({ success: false, code: "RATE_LIMITED", message: "Too many tries. Please try again in an hour." }),
});
const byAddress = (req) => `ip:${loginGuard.clientIp(req)}`;
const byEmail = (req) => `email:${webDeleteEmail(req) || "-"}`;
const deleteCodeEmailHtml = (name, otp) => `
  <div style="font-family: Arial, sans-serif; max-width: 500px; margin: 0 auto; padding: 20px;">
    <p>Hi ${escapeHtml(name || "there")},</p>
    <p>Someone asked to delete your tdc account on gettdc.pk/delete-account. To delete it, enter this code there:</p>
    <p style="font-size: 32px; font-weight: bold; letter-spacing: 6px; margin: 24px 0;">${otp}</p>
    <p>The code works for 10 minutes. Deleting your account can't be undone.</p>
    <p>If this wasn't you, ignore this email: nothing happens to your account without the code.</p>
    <p>The Deft Crew</p>
  </div>`;
function escapeHtml(v) {
  return String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
const looksLikeEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

router.post("/delete-account/request-code", webDeleteLimit("code", byAddress), webDeleteLimit("code", byEmail), (req, res) => {
  const email = webDeleteEmail(req);
  if (!looksLikeEmail(email)) {
    return res.status(400).json({ success: false, code: "INVALID_EMAIL", message: "Enter the email address of your tdc account." });
  }
  res.json({ success: true, message: WEB_DELETE_SENT });
  // after the reply: the same answer and timing whether or not the account exists
  (async () => {
    const user = await User.findOne({ email }).select("_id name email role").lean();
    if (!user || adminAccess.isAdminAccount(user)) return;
    const otp = crypto.randomInt(100000, 1000000).toString();
    await OtpCode.deleteMany({ user: user._id, purpose: WEB_DELETE_PURPOSE });
    const record = await OtpCode.create({ user: user._id, purpose: WEB_DELETE_PURPOSE, codeHash: hashOtp(otp), expiresAt: new Date(Date.now() + OTP_TTL_MS) });
    try {
      await sendMail({ to: user.email, subject: "Your tdc account deletion code", html: deleteCodeEmailHtml(user.name, otp), priority: "critical", kind: "account_delete_code" });
    } catch (mailError) {
      await OtpCode.deleteOne({ _id: record._id }).catch(() => {});
      console.error("[web-delete] the code e-mail failed:", mailError?.code || mailError?.message);
    }
  })().catch((err) => console.error("[web-delete] request-code:", err?.message));
});

router.post("/delete-account/confirm", webDeleteLimit("confirm", byAddress), webDeleteLimit("confirm", byEmail), async (req, res) => {
  const email = webDeleteEmail(req);
  const otp = String(req.body?.code || "").replace(/\D/g, "");
  const phrase = String(req.body?.confirmText || "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!looksLikeEmail(email) || otp.length !== 6) {
    return res.status(400).json({ success: false, code: "INVALID", message: "Enter your email and the 6-digit code." });
  }
  if (phrase !== WEB_DELETE_PHRASE) {
    return res.status(400).json({ success: false, code: "CONFIRM_TEXT", message: 'Type "delete my account" to confirm.' });
  }
  const badCode = () => res.status(400).json({ success: false, code: "BAD_CODE", message: WEB_DELETE_BAD_CODE });
  try {
    const user = await User.findOne({ email }).select("_id name email role").lean();
    const record = user ? await OtpCode.findOne({ user: user._id, purpose: WEB_DELETE_PURPOSE }).sort({ createdAt: -1 }) : null;
    if (!record) return badCode();
    if (record.expiresAt.getTime() < Date.now() || record.attempts >= OTP_MAX_ATTEMPTS) {
      await OtpCode.deleteMany({ user: user._id, purpose: WEB_DELETE_PURPOSE });
      return badCode();
    }
    const given = hashOtp(otp);
    const ok = record.codeHash.length === given.length && crypto.timingSafeEqual(Buffer.from(record.codeHash), Buffer.from(given));
    if (!ok) {
      record.attempts += 1;
      await record.save();
      return badCode();
    }
    await OtpCode.deleteMany({ user: user._id, purpose: WEB_DELETE_PURPOSE });
    // a suspended or banned account can delete itself (owner, 10 Dec 2026): deleteOwnAccount keeps its e-mail and phone
    // hashed so it can't sign up again
    if (adminAccess.isAdminAccount(user)) {
      return res.status(403).json({ success: false, code: "ADMIN_ACCOUNT", message: `Admin accounts can't be deleted here. Email ${WEB_DELETE_HELP}.` });
    }
    await accountDeletion.deleteOwnAccount(user._id, { via: "web" });
    sendMail({
      to: user.email,
      subject: "Your tdc account was deleted",
      priority: "critical",
      kind: "account_deleted",
      html: `<p>Hi ${escapeHtml(user.name || "there")},</p><p>Your tdc account was deleted from gettdc.pk/delete-account, as you asked. If this wasn't you, email ${WEB_DELETE_HELP} right away.</p><p>The Deft Crew</p>`,
    }).catch(() => {});
    return res.json({ success: true, message: "Your tdc account has been deleted." });
  } catch (err) {
    if (err instanceof accountDeletion.DeletionError && err.status < 500) {
      return res.status(err.status).json({ success: false, code: "NOT_DELETED", message: err.message });
    }
    console.error("[web-delete] confirm:", err?.message);
    return res.status(500).json({ success: false, code: "SERVER_ERROR", message: `Something went wrong and your account was not fully deleted. Try again, or email ${WEB_DELETE_HELP}.` });
  }
});

// ==========================================
// UPDATE USER (Admin only)
// ==========================================
router.put("/update/:id", authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    
    const requestingUser = await User.findById(req.userId);
    if (!adminAccess.adminAllowed(requestingUser, "students.edit", "PUT /api/auth/update/:id")) {
      return res.status(403).json({ message: "Admin access required" });
    }

    const allowedFields = [
      'name', 'email', 'phone', 'address', 'location', 
      'headline', 'bio', 'rollNo', 'instagram', 'skills',
      'status', 'isAlumni', 'isVip', 'vipExpiry',
      'cardStatus', 'paymentStatus'
    ];

    const updateData = {};
    for (const field of allowedFields) {
      if (req.body[field] !== undefined) {
        updateData[field] = req.body[field];
      }
    }

    const updatedUser = await User.findByIdAndUpdate(
      id,
      { $set: updateData },
      { returnDocument: 'after', runValidators: true }
    ).populate('university');

    if (!updatedUser) {
      return res.status(404).json({ message: "User not found" });
    }

    res.json({ 
      success: true, 
      message: "User updated successfully", 
      user: updatedUser 
    });
  } catch (err) {
    res.status(500).json({ error: require("../utils/safeError")(err) });
  }
});

// ==========================================
// GET STUDENT WITH FULL DETAILS
// ==========================================
router.get("/student/:id", authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: "Invalid User ID format" });
    }
    if (String(req.userId) !== id && !(await isAdminUser(req.userId, "students.view"))) {
      return res.status(403).json({ message: "You can only view your own account." });
    }

    const user = await User.findById(id)
      .populate('university')
      .populate('referredBy', 'name email');

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const applications = await Application.find({ userId: id })
      .populate('programId');

    res.json({
      user,
      applications,
      referralCount: user.referralCount,
      referredBy: user.referredBy,
    });
  } catch (err) {
    res.status(500).json({ error: require("../utils/safeError")(err) });
  }
});

// ==========================================
// CHANGE PASSWORD ROUTE
// ==========================================
router.post("/change-password", authMiddleware, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    
    // Validate input
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ 
        success: false, 
        message: "Current password and new password are required" 
      });
    }
    
    if (newPassword.length < 6) {
      return res.status(400).json({ 
        success: false, 
        message: "New password must be at least 6 characters long" 
      });
    }
    
    // Find user (with the password hash, hidden by default, for the compare)
    const user = await User.findById(req.userId).select("+password");
    if (!user) {
      return res.status(404).json({ 
        success: false, 
        message: "User not found" 
      });
    }
    
    // Verify current password
    const isMatch = await bcrypt.compare(currentPassword, user.password);
    if (!isMatch) {
      return res.status(401).json({ 
        success: false, 
        message: "Current password is incorrect" 
      });
    }
    
    // Check if new password is same as current
    const isSamePassword = await bcrypt.compare(newPassword, user.password);
    if (isSamePassword) {
      return res.status(400).json({ 
        success: false, 
        message: "New password must be different from current password" 
      });
    }
    
    // Hash and update new password
    const hashedPassword = await bcrypt.hash(newPassword, 10);
    user.password = hashedPassword;
    await user.save();
    
    // Send notification
    try {
      await Notification.create({
        recipient: user._id,
        title: "Password Changed 🔒",
        description: "Your password has been updated successfully. If you didn't make this change, please contact support immediately.",
        type: "Security",
        icon: "shield-lock",
        readBy: [],
      });
    } catch (notifError) {
      console.log("Notification error:", notifError.message);
    }
    
    // Send email notification
    try {
      await sendMail({
        to: user.email,
        subject: "Password Changed Successfully - The Deft Crew",
        priority: "critical",
        kind: "password_changed",
        html: `
          <div style="font-family: Arial, sans-serif; max-width: 500px; margin: 0 auto; padding: 20px;">
            <h2 style="color: #1a1a1a;">Password Changed 🔒</h2>
            <p>Hello ${user.name || 'User'},</p>
            <p>Your password was changed successfully on <strong>${new Date().toLocaleString()}</strong>.</p>
            <p style="color: #666; font-size: 14px;">If you did not make this change, please contact our support team immediately.</p>
            <hr style="border: none; border-top: 1px solid #eee; margin: 20px 0;">
            <p style="color: #999; font-size: 12px;">The Deft Crew Security Team</p>
          </div>
        `,
      });
    } catch (mailError) {
      console.log("Email notification error:", mailError.message);
    }
    
    res.json({ 
      success: true, 
      message: "Password changed successfully" 
    });
    
  } catch (error) {
    console.error("Change password error:", error);
    res.status(500).json({ 
      success: false, 
      message: "Failed to change password. Please try again later." 
    });
  }
});



// Short-lived partner support access, limited to active super admins.
router.post("/admin-login-as-partner", authMiddleware, async (req, res) => {
  try {
    const admin = req.userId && await User.findById(req.userId);
    if (adminAccess.levelOf(admin) !== "super") {
      return res.status(403).json({ message: "Only super admins can open partner portals as another account." });
    }

    const { portal, targetId } = req.body || {};
    const routes = new Map([
      ["employee", "/employee-dashboard"],
      ["traveler", "/traveler-dashboard"],
      ["organizer", "/event-creator"],
    ]);
    if (!routes.has(portal) || typeof targetId !== "string" || !/^[0-9a-f]{24}$/i.test(targetId)) {
      return res.status(400).json({ message: "Choose a valid partner portal and account." });
    }

    let target;
    if (portal === "organizer") {
      const Workspace = require("../models/OrganizerWorkspace");
      const Membership = require("../models/OrganizerMembership");
      const workspace = await Workspace.findOne({ _id: targetId, status: "active" }).select("_id").lean();
      const owner = workspace && await Membership.findOne({ workspaceId: workspace._id, role: "owner" }).select("userId").lean();
      if (owner) target = await User.findOne({ _id: owner.userId, role: { $in: ["organizer", "brand", "employee"] } });
    } else {
      target = await User.findOne({ _id: targetId, role: portal });
    }
    if (!target) return res.status(404).json({ message: "An active partner account or workspace was not found." });
    if (target.accountStatus && target.accountStatus !== "active") {
      return res.status(403).json({ message: "This partner account is not active." });
    }
    if (portal === "organizer" && !require("../config/featureFlags").isEnabled("eventCreatorV1", { id: String(target._id), role: target.role })) {
      return res.status(403).json({ message: "The Events Portal is not enabled for this organizer." });
    }

    await require("../models/AdminActionLog").create({
      admin: admin._id,
      action: "partner.portal.signin",
      targetType: portal === "organizer" ? "OrganizerWorkspace" : "User",
      targetId,
      after: { portal, accountId: String(target._id) },
    });
    const token = jwt.sign(
      { id: target._id, role: target.role, actingAdminId: String(admin._id) },
      process.env.JWT_SECRET,
      { expiresIn: "15m" }
    );
    res.set("Cache-Control", "no-store");
    return res.json({
      token,
      user: require("../utils/safeRecord").safeRecord(target.toObject()),
      redirect: routes.get(portal),
      ...(portal === "organizer" ? { workspaceId: targetId } : {}),
    });
  } catch (error) {
    console.error("Admin partner portal sign-in failed:", error.message);
    return res.status(500).json({ message: "Could not open the partner portal." });
  }
});

// ==========================================
// ADMIN LOGIN AS BRAND (Auto-Login)
// ==========================================
router.post("/admin-login-as-brand", authMiddleware, async (req, res) => {
  try {
    const { brandId } = req.body;
    
    // Verify the requesting user is an admin
    const adminUser = await User.findById(req.userId);
    if (!adminAccess.adminAllowed(adminUser, "brands.approve", "POST /api/auth/admin-login-as-brand")) {
      return res.status(403).json({ 
        success: false, 
        message: "Only admins can login as brands" 
      });
    }
    
    // Find the brand
    const brand = await User.findOne({ 
      _id: brandId, 
      role: 'brand' 
    });
    
    if (!brand) {
      return res.status(404).json({ 
        success: false, 
        message: "Brand not found" 
      });
    }
    
    // Check if brand is approved
    if (brand.brandApprovalStatus !== 'approved') {
      return res.status(400).json({ 
        success: false, 
        message: "Brand is not approved yet" 
      });
    }
    
    // Generate token for the brand
    const token = jwt.sign(
      { id: brand._id, role: brand.role },
      process.env.JWT_SECRET,
      { expiresIn: "7d" }
    );
    
    // Remove password from response
    // owner (after P3b): the safe shape (no password, codes, push tokens, store secrets, ID-card pictures)
    const brandResponse = require("../utils/safeRecord").safeRecord(brand.toObject());
    
    // Log the activity (optional)
    console.log(`✅ Admin ${adminUser.email} logged in as brand ${brand.brandName || brand.name}`);
    
    // Create notification for the brand (optional)
    try {
      await Notification.create({
        recipient: brand._id,
        title: "Admin Login 👤",
        description: `An administrator has logged into your brand dashboard. This is for administrative purposes.`,
        type: "Security",
        icon: "shield-lock",
        readBy: [],
      });
    } catch (notifError) {
      console.log("Notification error:", notifError.message);
    }
    
    res.json({
      success: true,
      message: "Logged in as brand successfully",
      token,
      user: brandResponse
    });
    
  } catch (error) {
    console.error("Admin login as brand error:", error);
    res.status(500).json({ 
      success: false, 
      message: "Failed to login as brand" 
    });
  }
});
// ==========================================
// EXPORT
// ==========================================
// Phase A: the permission each admin route needs (middleware/adminAccess.js; shadow mode until adminRbacEnforce).
// { inline }: an own-or-admin route; its handler checks the permission itself.
require("../middleware/adminAccess").applyPermissions(router, {
  "POST /approve-user/:id": "students.verify",
  "PATCH /verify-user/:targetUserId": "students.verify",
  "PUT /update/:id": "students.edit",
  "POST /admin-login-as-brand": "brands.approve",
  "GET /:id": {"inline":"students.view"},
  "GET /student/:id": {"inline":"students.view"},
  "POST /activate-vip/:userId": {"inline":"cards.manage"},
}, "auth.routes.js");

module.exports = router;