const express = require("express");
const mongoose = require("mongoose");
const router = express.Router();
const multer = require("multer");
const path = require("path");
const { uploadOffer } = require("../config/cloudinary"); // Changed from storage to uploadOffer
const Slider = require("../models/Slider");
const Notification = require("../models/Notification");
const Job = require("../models/Job");
const User = require("../models/User");
const auth = require("../middleware/auth.middleware");
const superAdmin = require("../services/superAdmin"); // SEC-2: who may create / promote / demote admins
const Exchange = require("../models/Exchange");
const Application = require("../models/Application");
const Package = require("../models/Package");
const Booking = require("../models/Booking");
const Scholarships = require("../models/Scholarships");
const Course = require('../models/Course');
const XLSX = require('xlsx');

// Configure multer for memory storage bulk upload
const bulkUploadMulter = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 } // 10MB limit
});

// Configure multer for course image uploads using Cloudinary
const courseUpload = multer({ 
  storage: uploadOffer.storage, // Use the storage from uploadOffer
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new Error('Only image files are allowed'), false);
    }
  }
});

// --- Routes ---
const isAdmin = async (req, res, next) => {
  try {
    // no token or the shared guest token: not an account id (findById would throw: 500)
    if (!mongoose.Types.ObjectId.isValid(String(req.userId || ""))) {
      return res.status(403).json({ message: "Access denied. Admins only." });
    }
    const user = await User.findById(req.userId);
    if (require("../services/adminAccess").isAdminAccount(user)) { // the role gate; each route's permission: applyPermissions at the end
      next();
    } else {
      res.status(403).json({ message: "Access denied. Admins only." });
    }
  } catch (err) {
    res.status(500).json({ error: require("../utils/safeError")(err) });
  }
};

// ==================== USER MANAGEMENT ROUTES ====================

// NOTE: /users/all must be registered BEFORE /users/:role,
// otherwise Express matches role="all" and returns 400.
// ✅ Get ALL users (for super admin)
router.get("/users/all", auth, isAdmin, async (req, res) => {
  try {
    const users = await User.find()
      .populate("university", "name")
      .populate("referredBy", "name email")
      .select("-password")
      .sort({ createdAt: -1 });

    const stats = {
      total: users.length,
      students: users.filter(u => u.role === "student").length,
      brands: users.filter(u => u.role === "brand").length,
      employees: users.filter(u => u.role === "employee").length,
      travelers: users.filter(u => u.role === "traveler").length,
      admins: users.filter(u => require("../services/adminAccess").isAdminAccount(u)).length,
    };

    res.json({ users, stats });
  } catch (err) {
    console.error("Error fetching all users:", err);
    res.status(500).json({ error: require("../utils/safeError")(err) });
  }
});

// ✅ Get users by ANY role (Student, Brand, Employee, Traveler)
// In admin.routes.js - Modify the GET users by role endpoint
router.get("/users/:role", auth, isAdmin, async (req, res) => {
  try {
    const { role } = req.params;
    const validRoles = ["student", "brand", "employee", "traveler", "admin"];
    if (!validRoles.includes(role)) {
      return res.status(400).json({ message: "Invalid role specified" });
    }

    const users = await User.find({ role })
      .populate("university", "name")
      .populate("referredBy", "name email")
      .sort({ createdAt: -1 });

    res.json(users);
  } catch (err) {
    console.error("Error fetching users:", err);
    res.status(500).json({ error: require("../utils/safeError")(err) });
  }
});

// Also update the single user details endpoint
router.get("/users/details/:id", auth, isAdmin, async (req, res) => {
  try {
    const user = await User.findById(req.params.id)
      .populate("university", "name location")
      .populate("referredBy", "name email role");

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    res.json(user);
  } catch (err) {
    console.error("Error fetching user details:", err);
    res.status(500).json({ error: require("../utils/safeError")(err) });
  }
});

// Passwords are stored as bcrypt hashes and are never sent to anyone.
// Admins use POST /users/reset-password/:id instead.
router.get("/users/password/:id", auth, isAdmin, (req, res) => {
  res.status(410).json({
    success: false,
    message: "Passwords are not available. Use reset password instead.",
  });
});

// // ✅ Get single user details (with full profile)
// router.get("/users/details/:id", auth, isAdmin, async (req, res) => {
//   try {
//     const user = await User.findById(req.params.id)
//       .populate("university", "name location")
//       .populate("referredBy", "name email role")
//       .select("-password");

//     if (!user) {
//       return res.status(404).json({ message: "User not found" });
//     }

//     res.json(user);
//   } catch (err) {
//     console.error("Error fetching user details:", err);
//     res.status(500).json({ error: require("../utils/safeError")(err) });
//   }
// });

// ✅ Toggle User Verification (Approve/Revoke)
router.post("/students/bulk-verify", auth, isAdmin, async (req, res) => {
  const access = require("../services/adminAccess");
  if (!access.has(await access.callerOf(req), "students.verify")) {
    return res.status(403).json({ message: "You don't have permission to verify students." });
  }
  const { ids } = req.body || {};
  if (!Array.isArray(ids) || !ids.length || ids.length > 100 ||
      ids.some((id) => typeof id !== "string" || !/^[0-9a-f]{24}$/i.test(id))) {
    return res.status(400).json({ message: "Select between 1 and 100 valid student IDs per request." });
  }

  const result = { verified: 0, skipped: 0, failed: 0 };
  for (const id of new Set(ids.map((value) => value.toLowerCase()))) {
    try {
      const eligible = { _id: id, role: "student", status: { $ne: "Verified" }, accountStatus: { $nin: ["suspended", "banned", "deactivated"] } };
      const pending = await User.findOne(eligible).select("verifiedAt").lean();
      const student = pending && await User.findOneAndUpdate(
        eligible,
        { $set: { status: "Verified", verifiedAt: pending.verifiedAt || new Date() } },
        { returnDocument: "after", projection: { _id: 1 } }
      );
      if (!student) { result.skipped += 1; continue; }
      result.verified += 1;
      try {
        await Notification.create({
          recipient: student._id,
          title: "Account verified",
          description: "Your account has been verified by the admin.",
          type: "System",
          icon: "checkmark-circle",
        });
      } catch (error) {
        console.warn("Bulk verification notification failed:", error.message);
      }
    } catch (error) {
      result.failed += 1;
      console.error("Bulk student verification failed:", error.message);
    }
  }
  return res.json(result);
});

router.post("/approve-user/:id", auth, isAdmin, async (req, res) => {
  try {
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ message: "User not found" });

    user.status = user.status === "Verified" ? "Not Verified" : "Verified";
    await user.save();

    if (user.status === "Verified") {
      await Notification.create({
        recipient: user._id,
        title: "Account Verified! ✅",
        description: "Your account has been verified by the admin.",
        type: "System",
        icon: "checkmark-circle",
      });
    }

    res.json({ message: "Status Updated", user: { ...user.toObject(), password: undefined } });
  } catch (err) {
    console.error("Error toggling verification:", err);
    res.status(500).json({ error: require("../utils/safeError")(err) });
  }
});

// ✅ Update user role (Admin only)
// SEC-2: making someone an admin, or changing an admin's role, only for accounts in SUPER_ADMIN_IDS (empty = nobody);
// every such attempt is logged. Other role changes: any admin, as before.
router.put("/users/role/:id", auth, isAdmin, async (req, res) => {
  try {
    const { role } = req.body;
    const validRoles = ["student", "brand", "employee", "traveler", "admin"];
    
    if (!validRoles.includes(role)) {
      return res.status(400).json({ message: "Invalid role" });
    }

    const target = mongoose.Types.ObjectId.isValid(String(req.params.id)) ? await User.findById(req.params.id).select("role").lean() : null;
    if (target && (role === "admin" || require("../services/adminAccess").isAdminAccount(target))) {
      const allowed = await superAdmin.canManageAdmins(req.userId);
      await superAdmin.logAttempt({ req, action: role === "admin" ? "admin.promote" : "admin.demote", targetId: req.params.id, before: { role: target.role }, after: { role }, allowed });
      if (!allowed) return res.status(403).json(superAdmin.REFUSED);
    }

    const user = await User.findByIdAndUpdate(
      req.params.id,
      { role },
      { returnDocument: 'after' }
    ).select("-password");

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    res.json({ message: "Role updated successfully", user });
  } catch (err) {
    console.error("Error updating role:", err);
    res.status(500).json({ error: require("../utils/safeError")(err) });
  }
});

// ✅ Delete a brand or student account for good (Admin only), with everything that points to it
// (services/accountDeletion.js). Off unless ADMIN_DELETE_ENABLED=true; the preview always answers.
const accountDeletion = require("../services/accountDeletion");
const deletionEnabled = () => String(process.env.ADMIN_DELETE_ENABLED || "").trim().toLowerCase() === "true";
const deletionError = (res, err, what) => {
  if (err instanceof accountDeletion.DeletionError) return res.status(err.status).json({ message: err.message });
  console.error(`Error ${what}:`, err.message);
  return res.status(500).json({ message: `could not ${what}` });
};

// what would go: counts only, plus the name the admin has to type
router.get("/users/:id/delete-preview", auth, isAdmin, async (req, res) => {
  try {
    if (String(req.params.id) === String(req.userId)) return res.status(400).json({ message: "you can't delete your own account here" });
    const p = await accountDeletion.preview(req.params.id);
    if (require("../services/adminAccess").isAdminAccount(p)) return res.status(403).json({ message: "admin accounts can't be deleted" });
    res.json({ ...p, enabled: deletionEnabled() });
  } catch (err) {
    deletionError(res, err, "load the deletion preview");
  }
});

// body: { confirmName, reason } — exactly the account's name as the admin screens show it; reason: required for
// employer and organizer accounts (10+ characters; preview says reasonRequired), stored and in the admin action log
router.delete("/users/:id", auth, isAdmin, async (req, res) => {
  if (!deletionEnabled()) return res.status(503).json({ message: "account deletion is not enabled" });
  try {
    const out = await accountDeletion.deleteAccount(req.params.id, {
      actor: { type: "admin", adminId: req.userId },
      confirmName: req.body?.confirmName,
      reason: req.body?.reason,
    });
    res.json({ message: "account deleted", ...out });
  } catch (err) {
    deletionError(res, err, "delete the account");
  }
});

// the User fields hidden by default (select: false): push tokens, ID-card images, webhook secret, safety fields…
const HIDDEN_USER_PATHS = Object.entries(User.schema.paths).filter(([, t]) => t.options?.select === false).map(([p]) => p);
function withoutHiddenFields(obj) {
  const out = { ...obj };
  for (const p of HIDDEN_USER_PATHS) {
    const parts = p.split(".");
    let o = out;
    for (let i = 0; i < parts.length - 1 && o; i++) { o[parts[i]] = o[parts[i]] && typeof o[parts[i]] === "object" ? { ...o[parts[i]] } : o[parts[i]]; o = o[parts[i]]; }
    if (o && typeof o === "object") delete o[parts[parts.length - 1]];
  }
  return out;
}

// ✅ Create user (Admin only - for adding brands/employees)
router.post("/users/create", auth, isAdmin, async (req, res) => {
  try {
    const { name, email, password, role, phone, address, company, designation } = req.body;

    // SEC-2: creating an admin only for accounts in SUPER_ADMIN_IDS (empty = nobody); every attempt logged
    const wantsAdmin = String(role || "").trim().toLowerCase() === "admin";
    if (wantsAdmin && !(await superAdmin.canManageAdmins(req.userId))) {
      await superAdmin.logAttempt({ req, action: "admin.create", targetId: "new", after: { role: "admin" }, allowed: false });
      return res.status(403).json(superAdmin.REFUSED);
    }

    const existingUser = await User.findOne({ email });
    if (existingUser) {
      return res.status(400).json({ message: "User with this email already exists" });
    }

    const bcrypt = require("bcryptjs");
    const hashedPassword = await bcrypt.hash(password, 10);

    const newUser = new User({
      name,
      email,
      password: hashedPassword,
      role: wantsAdmin ? "admin" : role || "employee",
      phone: phone || "",
      address: address || "",
      company: company || "",
      designation: designation || "",
      status: "Verified",
    });

    await newUser.save();
    if (wantsAdmin) await superAdmin.logAttempt({ req, action: "admin.create", targetId: newUser._id, after: { role: newUser.role }, allowed: true });

    await Notification.create({
      recipient: newUser._id,
      title: `Welcome to TechDegree Club! 🎉`,
      description: `Your account has been created. You can now login with your email: ${email}`,
      type: "System",
      icon: "sparkles",
    });

    res.status(201).json({
      message: "User created successfully",
      // SEC-2: without the fields the User schema hides (select: false), as the password already was
      user: { ...withoutHiddenFields(newUser.toObject()), password: undefined }
    });
  } catch (err) {
    console.error("Error creating user:", err);
    res.status(500).json({ error: require("../utils/safeError")(err) });
  }
});

// ✅ Get employee and brand users with credentials (show emails)
router.get("/users/credentials/:role", auth, isAdmin, async (req, res) => {
  try {
    const { role } = req.params;
    if (!["brand", "employee"].includes(role)) {
      return res.status(400).json({ message: "Invalid role. Use 'brand' or 'employee'" });
    }

    const users = await User.find({ role })
      .select("name email phone role status company designation createdAt")
      .sort({ createdAt: -1 });

    res.json(users);
  } catch (err) {
    console.error("Error fetching credentials:", err);
    res.status(500).json({ error: require("../utils/safeError")(err) });
  }
});

// ✅ Reset user password (Admin only)
router.post("/users/reset-password/:id", auth, isAdmin, async (req, res) => {
  try {
    const { newPassword } = req.body;
    if (!newPassword || newPassword.length < 6) {
      return res.status(400).json({ message: "Password must be at least 6 characters" });
    }

    const bcrypt = require("bcryptjs");
    const hashedPassword = await bcrypt.hash(newPassword, 10);

    const user = await User.findByIdAndUpdate(
      req.params.id,
      { password: hashedPassword },
      { returnDocument: 'after' }
    ).select("-password");

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    await Notification.create({
      recipient: user._id,
      title: "Password Reset 🔐",
      description: "Your password has been reset by the admin.",
      type: "System",
      icon: "key",
    });

    res.json({ message: "Password reset successfully", user });
  } catch (err) {
    console.error("Error resetting password:", err);
    res.status(500).json({ error: require("../utils/safeError")(err) });
  }
});

// ==================== SLIDER & OFFER ROUTES ====================

// 1. CREATE: Add new Slider or Offer - FIXED with uploadOffer
router.post("/add", auth, isAdmin, uploadOffer.single("image"), async (req, res) => {
  try {
    console.log("=== ADMIN ADD ROUTE HIT ===");
    console.log("Request fields:", Object.keys(req.body || {}).join(", "), req.file ? "(with an image)" : "");
    
    const { type, title, description, link } = req.body;
    
    if (!req.file) {
      return res.status(400).json({ message: "Image is required" });
    }
    
    if (!type || !title) {
      return res.status(400).json({ message: "Type and title are required" });
    }

    // Get the image URL - Cloudinary returns the URL in req.file.path
    const imageUrl = req.file.path || req.file.secure_url || req.file.filename;
    console.log("Image URL:", imageUrl);

    const sliderData = {
      type: type || 'slider',
      title: title || 'Untitled',
      description: description || '',
      link: link || '',
      image: imageUrl, // Store the full URL
      active: true,
    };

    console.log("Creating slider with data:", sliderData);

    const newEntry = new Slider(sliderData);
    await newEntry.save();

    console.log("Slider created successfully:", newEntry);

    // Send notification for offers
    if (type === 'offer') {
      try {
        const notificationData = {
          recipient: null,
          title: "New Exclusive Offer! 🔥",
          description: `A new deal has been posted: ${newEntry.title}! Check it out now.`,
          type: "System",
          icon: "megaphone",
          link: newEntry._id.toString(),
        };
        
        const notification = await Notification.create(notificationData);
        console.log("Notification sent successfully:", notification);
      } catch (nError) {
        console.error("Notification failed:", nError);
      }
    }

    res.status(201).json({ 
      message: "Content published successfully!", 
      data: newEntry 
    });

  } catch (error) {
    console.error("=== ERROR IN ADMIN ADD ROUTE ===");
    console.error("Error:", error);
    
    if (error.name === 'ValidationError') {
      const errors = Object.values(error.errors).map(e => e.message);
      return res.status(400).json({ 
        message: "Validation failed", 
        errors: errors 
      });
    }
    
    res.status(500).json({ 
      message: "Server error occurred", 
      error: error.message 
    });
  }
});

// READ: Get all items
router.get("/all", async (req, res) => {
  try {
    const { type } = req.query;
    const filter = { active: { $ne: false } };

    if (type) {
      filter.type = type;
    }

    const items = await Slider.find(filter).sort({ createdAt: -1 });
    res.json(items);
  } catch (err) {
    res.status(500).json({ error: require("../utils/safeError")(err) });
  }
});

// 3. UPDATE: Toggle Active Status
router.patch("/toggle/:id", auth, isAdmin, async (req, res) => {
  try {
    const item = await Slider.findById(req.params.id);
    if (!item) {
      return res.status(404).json({ message: "Item not found" });
    }
    item.active = !item.active;
    await item.save();
    res.json({ message: "Status updated", active: item.active });
  } catch (error) {
    res.status(500).json({ error: require("../utils/safeError")(error) });
  }
});

// 4. DELETE: Remove an item
router.delete("/delete/:id", auth, isAdmin, async (req, res) => {
  try {
    const deleted = await Slider.findByIdAndDelete(req.params.id);
    if (!deleted) {
      return res.status(404).json({ message: "Item not found" });
    }
    res.json({ message: "Item deleted successfully" });
  } catch (error) {
    res.status(500).json({ error: require("../utils/safeError")(error) });
  }
});

// ==================== EXCHANGE PROGRAM ROUTES ====================

router.post("/exchange/add", auth, isAdmin, async (req, res) => {
  try {
    const {
      title,
      university,
      location,
      degree,
      appStart,
      deadline,
      duration,
      link,
      requirements,
      scholarship
    } = req.body;

    if (!title || !university || !location || !appStart || !deadline || !duration) {
      return res.status(400).json({ message: "All required fields must be filled." });
    }

    const newProgram = new Exchange({
      title,
      university,
      location,
      degree: degree || 'Bachelors',
      appStart,
      deadline,
      duration,
      link: link || '',
      requirements: requirements || [],
      active: true
    });

    await newProgram.save();

    if (scholarship && scholarship.name) {
      const newScholarship = new Scholarships({
        programId: newProgram._id,
        name: scholarship.name,
        amount: scholarship.amount || '',
        currency: scholarship.currency || 'USD',
        description: scholarship.description || '',
        deadline: scholarship.deadline || undefined,
        requirements: scholarship.requirements || [],
        active: true
      });
      await newScholarship.save();
      newProgram.scholarship = newScholarship._id;
      await newProgram.save();
    }

    // feat/admissions (owner): no notification here. It used to go to the admin who added the programme (not to
    // students); nobody is notified until a proper student notification is designed.

    res.status(201).json({ 
      message: "Program published successfully!", 
      data: newProgram 
    });
  } catch (err) {
    console.error("Error creating exchange program:", err);
    res.status(500).json({ error: "Server Error: " + require("../utils/safeError")(err) });
  }
});

// ==================== BULK IMPORT EXCHANGE / SCHOLARSHIP PROGRAMS ====================
router.post("/exchange/bulk-import", auth, isAdmin, bulkUploadMulter.single("file"), async (req, res) => {
  try {
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ success: false, message: "No file uploaded. Please attach a .csv or .xlsx file." });
    }

    const workbook = XLSX.read(req.file.buffer, { type: "buffer", raw: true });
    const sheetName = workbook.SheetNames[0];
    if (!sheetName) {
      return res.status(400).json({ success: false, message: "Uploaded file has no sheets." });
    }

    const rawRows = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName]);
    if (!rawRows || rawRows.length === 0) {
      return res.status(400).json({ success: false, message: "Uploaded file has no data rows." });
    }

    const { getVal } = require('../utils/importRows'); // shared with the admissions import

    const detectDegree = (val) => {
      if (!val) return 'Bachelors';
      const str = String(val).toLowerCase().trim();
      if (str.includes('phd') || str.includes('doctor')) return 'PhD';
      if (str.includes('master') || str.includes('msc') || str.includes('ma')) return 'Masters';
      if (str.includes('bachelor') || str.includes('bsc') || str.includes('ba')) return 'Bachelors';
      if (str.includes('exchange')) return 'Exchange';
      return 'Bachelors';
    };

    const { parseList: parseReqs } = require('../utils/importRows');
    const formatDate = (val) => require('../utils/importRows').formatDate(val, workbook.Workbook?.WBProps?.date1904);

    let createdCount = 0;
    let skippedCount = 0;
    const skippedRows = [];

    for (let i = 0; i < rawRows.length; i++) {
      const row = rawRows[i];

      const title = getVal(row, 'Program Title', 'Title', 'title', 'name', 'Program');
      const university = getVal(row, 'University', 'Institution', 'university', 'school');

      // Only skip if title or university is completely missing
      if (!title || !university) {
        skippedCount++;
        skippedRows.push({
          row: (row.__rowNum__ ?? i + 1) + 1,
          title: title || 'N/A',
          university: university || 'N/A',
          reason: 'Program Title and University are required'
        });
        continue;
      }

      // Duplicate check: Exchange.findOne({ title, university })
      const existing = await Exchange.findOne({
        title: { $regex: new RegExp(`^${title.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&')}$`, 'i') },
        university: { $regex: new RegExp(`^${university.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&')}$`, 'i') }
      });

      if (existing) {
        skippedCount++;
        skippedRows.push({
          row: (row.__rowNum__ ?? i + 1) + 1,
          title,
          university,
          reason: 'Duplicate program already exists'
        });
        continue;
      }

      // Fallback defaults
      const location = getVal(row, 'Location', 'City/Country', 'location', 'city', 'country') || 'Worldwide';
      const degree = detectDegree(getVal(row, 'Degree', 'Program Type', 'degree'));

      const rawAppStart = getVal(row, 'Application Start', 'Start Date', 'appStart', 'start_date');
      const appStart = rawAppStart ? formatDate(rawAppStart) : 'TBA';

      const rawDeadline = getVal(row, 'Application Deadline', 'Deadline', 'deadline', 'end_date');
      const deadline = rawDeadline ? formatDate(rawDeadline) : 'TBA';

      const duration = getVal(row, 'Duration', 'Program Length', 'duration') || '1 Year';
      const link = getVal(row, 'Application URL', 'Link', 'URL', 'link', 'url');
      const requirements = parseReqs(getVal(row, 'Requirements', 'Prerequisites', 'requirements'));

      const newProgram = new Exchange({
        title,
        university,
        location,
        degree,
        appStart,
        deadline,
        duration,
        link,
        requirements,
        active: true
      });

      await newProgram.save();

      // Linked scholarship document
      const scholarshipName = getVal(row, 'Scholarship Name', 'Scholarship', 'scholarshipName', 'scholarship_name');
      if (scholarshipName) {
        const amount = getVal(row, 'Scholarship Amount', 'Amount', 'scholarshipAmount', 'amount');
        const currency = getVal(row, 'Currency', 'currency') || 'USD';
        const description = getVal(row, 'Scholarship Description', 'Description', 'scholarshipDescription', 'description');
        const rawScholarshipDeadline = getVal(row, 'Scholarship Deadline', 'scholarshipDeadline');
        const scholarshipDeadlineStr = formatDate(rawScholarshipDeadline);

        let parsedScholarshipDeadline = undefined;
        if (scholarshipDeadlineStr) {
          const parsed = new Date(scholarshipDeadlineStr);
          if (!isNaN(parsed.getTime())) {
            parsedScholarshipDeadline = parsed;
          }
        }

        const scholarshipReqs = parseReqs(getVal(row, 'Scholarship Requirements', 'scholarshipRequirements'));

        const newScholarship = new Scholarships({
          programId: newProgram._id,
          name: scholarshipName,
          amount,
          currency,
          description,
          deadline: parsedScholarshipDeadline,
          requirements: scholarshipReqs,
          active: true
        });

        await newScholarship.save();
        newProgram.scholarship = newScholarship._id;
        await newProgram.save();
      }

      createdCount++;
    }

    return res.json({
      success: true,
      created: createdCount,
      skipped: skippedCount,
      totalRows: rawRows.length,
      skippedRows
    });
  } catch (err) {
    console.error("Error in exchange bulk-import:", err);
    return res.status(500).json({ success: false, error: "Bulk import failed: " + require("../utils/safeError")(err) });
  }
});

router.get("/exchange/all", async (req, res) => {
  try {
    const programs = await Exchange.find({ active: true })
      .sort({ createdAt: -1 })
      .populate('scholarship');
    res.json(programs || []);
  } catch (err) {
    console.error("Error fetching programs:", err);
    res.status(500).json({ error: "Server Error: " + require("../utils/safeError")(err) });
  }
});

router.get("/exchange/all-admin", auth, isAdmin, async (req, res) => {
  try {
    const programs = await Exchange.find()
      .sort({ createdAt: -1 })
      .populate('scholarship');
    res.json(programs);
  } catch (err) {
    console.error("Error fetching programs:", err);
    res.status(500).json({ error: require("../utils/safeError")(err) });
  }
});

router.put("/exchange/update/:id", auth, isAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const {
      title,
      university,
      location,
      degree,
      appStart,
      deadline,
      duration,
      link,
      requirements,
      scholarship
    } = req.body;

    const program = await Exchange.findById(id);
    if (!program) {
      return res.status(404).json({ message: "Program not found" });
    }

    program.title = title;
    program.university = university;
    program.location = location;
    program.degree = degree || 'Bachelors';
    program.appStart = appStart;
    program.deadline = deadline;
    program.duration = duration;
    program.link = link || '';
    program.requirements = requirements || [];

    await program.save();

    if (scholarship && scholarship.name) {
      let existingScholarship = await Scholarships.findOne({ programId: program._id });
      
      if (existingScholarship) {
        existingScholarship.name = scholarship.name;
        existingScholarship.amount = scholarship.amount || '';
        existingScholarship.currency = scholarship.currency || 'USD';
        existingScholarship.description = scholarship.description || '';
        existingScholarship.deadline = scholarship.deadline || undefined;
        existingScholarship.requirements = scholarship.requirements || [];
        await existingScholarship.save();
      } else {
        const newScholarship = new Scholarships({
          programId: program._id,
          name: scholarship.name,
          amount: scholarship.amount || '',
          currency: scholarship.currency || 'USD',
          description: scholarship.description || '',
          deadline: scholarship.deadline || undefined,
          requirements: scholarship.requirements || [],
          active: true
        });
        await newScholarship.save();
        program.scholarship = newScholarship._id;
        await program.save();
      }
    } else {
      if (program.scholarship) {
        await Scholarships.findByIdAndDelete(program.scholarship);
        program.scholarship = null;
        await program.save();
      }
    }

    const updatedProgram = await Exchange.findById(id).populate('scholarship');
    res.json({ 
      message: "Program updated successfully", 
      data: updatedProgram 
    });
  } catch (err) {
    console.error("Error updating program:", err);
    res.status(500).json({ error: "Update failed: " + require("../utils/safeError")(err) });
  }
});

router.patch("/exchange/toggle/:id", auth, isAdmin, async (req, res) => {
  try {
    const program = await Exchange.findById(req.params.id);
    if (!program) {
      return res.status(404).json({ message: "Program not found" });
    }

    program.active = !program.active;
    await program.save();

    if (program.scholarship) {
      await Scholarships.findByIdAndUpdate(program.scholarship, { active: program.active });
    }

    res.json({
      message: `Program is now ${program.active ? "Visible" : "Hidden"}`,
      active: program.active
    });
  } catch (err) {
    console.error("Error toggling program:", err);
    res.status(500).json({ error: require("../utils/safeError")(err) });
  }
});

router.delete("/exchange/delete/:id", auth, isAdmin, async (req, res) => {
  try {
    const program = await Exchange.findById(req.params.id);
    if (!program) {
      return res.status(404).json({ message: "Program not found" });
    }

    if (program.scholarship) {
      await Scholarships.findByIdAndDelete(program.scholarship);
    }

    await program.deleteOne();
    res.json({ message: "Program permanently removed." });
  } catch (err) {
    console.error("Error deleting program:", err);
    res.status(500).json({ error: "Delete operation failed." });
  }
});

router.get("/exchange/applications/:programId", auth, isAdmin, async (req, res) => {
  try {
    const applications = await Application.find({
      programId: req.params.programId
    }).populate('userId', 'name email phone university');
    res.json(applications);
  } catch (err) {
    console.error("Error fetching applications:", err);
    res.status(500).json({ error: require("../utils/safeError")(err) });
  }
});

// ==================== PACKAGE ROUTES ====================

router.post(
  "/packages/create",
  auth,
  isAdmin,
  uploadOffer.single("image"),
  async (req, res) => {
    try {
      const {
        name,
        location,
        category,
        price,
        description,
        requirements,
        inclusions,
      } = req.body;

      if (!req.file) {
        return res.status(400).json({ message: "Package image is required." });
      }

      const parsedRequirements = requirements ? JSON.parse(requirements) : [];
      const parsedInclusions = inclusions ? JSON.parse(inclusions) : [];

      const newPackage = new Package({
        name,
        location,
        category,
        price: parseFloat(price),
        description,
        requirements: parsedRequirements,
        inclusions: parsedInclusions,
        image: req.file.path,
      });

      await newPackage.save();
      res.status(201).json({ success: true, message: "Package published!" });
    } catch (error) {
      console.error("Error creating package:", error);
      res.status(500).json({ error: require("../utils/safeError")(error) });
    }
  },
);

router.get("/packages/all", auth, isAdmin, async (req, res) => {
  try {
    const packages = await Package.find().sort({ createdAt: -1 });
    res.json(packages);
  } catch (err) {
    res.status(500).json({ error: require("../utils/safeError")(err) });
  }
});

router.delete("/packages/delete/:id", auth, isAdmin, async (req, res) => {
  try {
    const deletedPackage = await Package.findByIdAndDelete(req.params.id);
    if (!deletedPackage) {
      return res.status(404).json({ message: "Package not found" });
    }
    res.json({ success: true, message: "Package deleted successfully" });
  } catch (error) {
    res.status(500).json({ error: require("../utils/safeError")(error) });
  }
});

router.put(
  "/packages/update/:id",
  auth,
  isAdmin,
  uploadOffer.single("image"),
  async (req, res) => {
    try {
      const { id } = req.params;
      const updateData = { ...req.body };

      try {
        if (updateData.requirements)
          updateData.requirements = JSON.parse(updateData.requirements);
        if (updateData.inclusions)
          updateData.inclusions = JSON.parse(updateData.inclusions);
      } catch (e) {
        return res.status(400).json({
          message: "Requirements or Inclusions must be valid JSON strings",
        });
      }

      if (updateData.price) updateData.price = parseFloat(updateData.price);

      if (req.file) {
        updateData.image = req.file.path || req.file.filename;
      }

      const updatedPackage = await Package.findByIdAndUpdate(id, updateData, {
        returnDocument: 'after',
      });

      if (!updatedPackage) {
        return res.status(404).json({ message: "Package not found" });
      }

      res.json({
        success: true,
        message: "Package updated!",
        package: updatedPackage,
      });
    } catch (error) {
      res.status(500).json({ error: require("../utils/safeError")(error) });
    }
  },
);

// ==================== CARD MANAGEMENT ROUTES ====================

router.get("/pending-cards", auth, isAdmin, async (req, res) => {
  try {
    const pendingUsers = await User.find({
      isVip: true,
      cardStatus: { $in: ["Ordered", "Printing"] },
    }).select("name rollNo phone email shippingDetails cardStatus createdAt");

    res.json(pendingUsers);
  } catch (error) {
    res.status(500).json({ message: "Server Error" });
  }
});

router.get("/pending-payments", auth, isAdmin, async (req, res) => {
  try {
    const users = await User.find({
      paymentStatus: "Pending Verification",
    }).select("name rollNo paymentReceipt shippingDetails");
    res.json(users);
  } catch (error) {
    res.status(500).json({ message: "Error fetching payments" });
  }
});

router.get("/card-stats", auth, isAdmin, async (req, res) => {
  try {
    // test accounts left out like every admin figure (services/analytics/accountRules.js)
    const { testRule, realUserFilter } = require("../services/analytics/accountRules");
    const real = realUserFilter(testRule());
    const printing = await User.countDocuments({ cardStatus: "Printing", ...real });
    const shipped = await User.countDocuments({ cardStatus: "Shipped", ...real });
    const delivered = await User.countDocuments({ cardStatus: "Delivered", ...real });
    const pending = await User.countDocuments({ paymentStatus: "Pending Verification", ...real });
    const approvedTotal = await User.countDocuments({ paymentStatus: "Verified", ...real });
    // card revenue isn't tracked: a card payment keeps a status, an id and a receipt image, but no amount, so a total
    // would be a guess (it used to be approved cards × 750). null = "not tracked".
    res.json({ printing, shipped, delivered, pending, approvedTotal, totalRevenue: null, revenueTracked: false, revenueNote: "card payments are recorded without an amount" });
  } catch (err) { 
    res.status(500).json({ message: "Error fetching stats" }); 
  }
});

router.get("/logistics/:status", auth, isAdmin, async (req, res) => {
  try {
    const users = await User.find({ cardStatus: req.params.status })
      .select("name rollNo phone shippingDetails cardStatus fcmToken");
    res.json(users);
  } catch (err) { 
    res.status(500).send("Error"); 
  }
});

router.post("/bulk-update-status", auth, isAdmin, async (req, res) => {
  const { userIds, newStatus } = req.body;
  try {
    await User.updateMany({ _id: { $in: userIds } }, { $set: { cardStatus: newStatus } });

    const users = await User.find({ _id: { $in: userIds }, fcmToken: { $exists: true } });
    
    users.forEach(u => {
      let msg = "";
      if (newStatus === "Printing") msg = "Your physical TDC card is now in the printing press! 🖨️";
      if (newStatus === "Shipped") msg = "Great news! Your TDC card has been dispatched via courier. 🚚";
      if (newStatus === "Delivered") msg = "Your TDC Gold Card has been delivered. Welcome to the elite! 🏁";
      
      // sendPushNotification(u.fcmToken, `Card Update: ${newStatus}`, msg);
    });

    res.json({ success: true });
  } catch (err) { 
    res.status(500).json({ message: "Failed" }); 
  }
});

router.post("/approve-payment/:id", auth, isAdmin, async (req, res) => {
  try {
    const expiryDate = new Date();
    expiryDate.setFullYear(expiryDate.getFullYear() + 1);

    const user = await User.findByIdAndUpdate(req.params.id, {
      isVip: true,
      vipExpiry: expiryDate,
      paymentStatus: "Verified",
      cardStatus: "Printing",
    }, { returnDocument: 'after' });

    if (user.fcmToken) {
      // sendPushNotification(user.fcmToken, "Gold Activated! ✨", "Welcome to the Gold Club. Your card is being printed.");
    }

    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ message: "Approval failed" });
  }
});

router.post("/reject-payment/:id", auth, isAdmin, async (req, res) => {
  try {
    await User.findByIdAndUpdate(req.params.id, {
      paymentStatus: "Rejected",
      cardStatus: "None"
    });
    res.json({ success: true, message: "Payment rejected" });
  } catch (error) {
    res.status(500).json({ message: "Rejection failed" });
  }
});

// ==================== BOOKING ROUTES ====================

router.get("/bookings/all", auth, isAdmin, async (req, res) => {
  try {
    const bookings = await Booking.find()
      .sort({ createdAt: -1 })
      .populate("packageId", "name location");
    res.json(bookings);
  } catch (error) {
    res.status(500).json({ message: "Error fetching bookings", error: require("../utils/safeError")(error) });
  }
});

router.put("/bookings/:id", auth, isAdmin, async (req, res) => {
  try {
    const { status, adminNotes } = req.body;
    const booking = await Booking.findByIdAndUpdate(
      req.params.id,
      { status, adminNotes },
      { returnDocument: 'after' }
    );

    if (!booking) return res.status(404).json({ message: "Booking not found" });

    let statusMsg = `Your booking for ${booking.packageName} is now ${status.toUpperCase()}.`;
    if (status === 'confirmed') statusMsg = `Pack your bags! Your booking for ${booking.packageName} is CONFIRMED! ✅`;
    if (status === 'cancelled') statusMsg = `Note: Your booking for ${booking.packageName} was cancelled. ❌`;

    await Notification.create({
      recipient: booking.userId,
      title: `Booking Update: ${status.toUpperCase()}`,
      description: statusMsg,
      type: "System",
      icon: status === 'confirmed' ? "checkmark-circle" : "information-circle",
      link: `/my-bookings/${booking._id}`
    });

    res.json({ success: true, message: "User notified of status change", booking });
  } catch (error) {
    res.status(500).json({ error: require("../utils/safeError")(error) });
  }
});

router.get("/bookings/stats", auth, isAdmin, async (req, res) => {
  try {
    const totalBookings = await Booking.countDocuments();
    const pendingBookings = await Booking.countDocuments({ status: "pending" });
    const confirmedBookings = await Booking.countDocuments({ status: "confirmed" });
    const totalRevenue = await Booking.aggregate([
      { $match: { status: { $in: ["confirmed", "completed"] } } },
      { $group: { _id: null, total: { $sum: "$totalAmount" } } },
    ]);

    res.json({
      totalBookings,
      pendingBookings,
      confirmedBookings,
      totalRevenue: totalRevenue[0]?.total || 0,
    });
  } catch (error) {
    res.status(500).json({ message: "Error fetching stats", error: require("../utils/safeError")(error) });
  }
});

router.delete("/bookings/:id", auth, isAdmin, async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.id);

    if (!booking) {
      return res.status(404).json({ message: "Booking not found" });
    }

    if (booking.status === 'confirmed' || booking.status === 'completed') {
      return res.status(400).json({ 
        message: "Cannot delete a confirmed or completed booking. Please cancel it first if necessary." 
      });
    }

    await Booking.findByIdAndDelete(req.params.id);

    try {
      await Notification.create({
        recipient: booking.userId,
        title: "Booking Removed",
        description: `Your booking for ${booking.packageName} has been removed from the system by an administrator.`,
        type: "System",
        icon: "trash-outline"
      });
    } catch (nErr) {
      console.error("Silent notification failure during delete:", nErr);
    }

    res.json({ success: true, message: "Booking deleted successfully" });
  } catch (error) {
    res.status(500).json({ 
      message: "Error deleting booking", 
      error: error.message 
    });
  }
});

// ==================== JOB ROUTES ====================

router.get("/jobs/all", auth, isAdmin, async (req, res) => {
  try {
    const jobs = await Job.find().sort({ createdAt: -1 });
    res.json(jobs);
  } catch (err) {
    res.status(500).json({ error: require("../utils/safeError")(err) });
  }
});

// ==================== VERIFICATION ROUTES ====================

router.patch("/verify-user/:targetUserId", auth, isAdmin, async (req, res) => {
  try {
    const updatedUser = await User.findByIdAndUpdate(
      req.params.targetUserId,
      { isVerified: true },
      { returnDocument: 'after' },
    );

    await Notification.create({
      recipient: updatedUser._id,
      title: "Account Verified! ✅",
      description: "Your student status is verified. You can now claim premium discounts!",
      type: "System",
      icon: "sparkles",
    });

    res.json({ message: "User verified and notified." });
  } catch (err) {
    res.status(500).json({ message: require("../utils/safeError")(err) });
  }
});

// ═══════════════════════════════════════════════════════════
// ADMIN — BROADCAST APP UPDATE
// ═══════════════════════════════════════════════════════════
router.post('/broadcast/app-update', auth, isAdmin, async (req, res) => {
  try {
    const { title, body, version, forceUpdate = false } = req.body;

    const pushGateway = require('../services/engagement/pushGateway');

    const result = await pushGateway.broadcastToAll({
      copyKey: 'app_update',
      title: title || 'tdc just got better',
      body: body || 'new features live. update now.',
      mood: 'sorted',
      data: {
        route: 'Home',
        params: { version, forceUpdate },
        screen: 'AppUpdate',
        version,
      },
    });

    console.log('[broadcast] app-update:', result);
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error('[broadcast/app-update]', err);
    res.status(500).json({ message: require("../utils/safeError")(err) });
  }
});


// Phase A: the permission each admin route needs (middleware/adminAccess.js; shadow mode until adminRbacEnforce)
require("../middleware/adminAccess").applyPermissions(router, {
  "GET /users/all": "students.view",
  "GET /users/:role": "students.view",
  "GET /users/details/:id": "students.view",
  "GET /users/password/:id": "students.view",
  "POST /approve-user/:id": "students.verify",
  "POST /students/bulk-verify": "students.verify",
  "PUT /users/role/:id": "students.edit",
  "GET /users/:id/delete-preview": "students.delete",
  "DELETE /users/:id": "students.delete",
  "POST /users/create": "students.edit",
  "GET /users/credentials/:role": "pii.view",
  "POST /users/reset-password/:id": "students.edit",
  "POST /add": "offers.manage",
  "PATCH /toggle/:id": "offers.manage",
  "DELETE /delete/:id": "offers.manage",
  "POST /exchange/add": "scholarships.manage",
  "POST /exchange/bulk-import": "scholarships.manage",
  "GET /exchange/all-admin": "scholarships.manage",
  "PUT /exchange/update/:id": "scholarships.manage",
  "PATCH /exchange/toggle/:id": "scholarships.manage",
  "DELETE /exchange/delete/:id": "scholarships.manage",
  "GET /exchange/applications/:programId": "scholarships.manage",
  "POST /packages/create": "travel.manage",
  "GET /packages/all": "travel.manage",
  "DELETE /packages/delete/:id": "travel.manage",
  "PUT /packages/update/:id": "travel.manage",
  "GET /pending-cards": "cards.manage",
  "GET /pending-payments": "cards.manage",
  "GET /card-stats": "cards.manage",
  "GET /logistics/:status": "cards.manage",
  "POST /bulk-update-status": "cards.manage",
  "POST /approve-payment/:id": "cards.manage",
  "POST /reject-payment/:id": "cards.manage",
  "GET /bookings/all": "travel.manage",
  "PUT /bookings/:id": "travel.manage",
  "GET /bookings/stats": "travel.manage",
  "DELETE /bookings/:id": "travel.manage",
  "GET /jobs/all": "jobs.manage",
  "PATCH /verify-user/:targetUserId": "students.verify",
  "POST /broadcast/app-update": "push.send",
}, "admin.routes.js");

module.exports = router;