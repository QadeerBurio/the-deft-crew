// social.routes.js - COMPLETE FIXED VERSION with null safety

const express = require('express');
const router = express.Router();
const auth = require('../middleware/auth.middleware');
// Phase A: the old social reports screens (admin): reading needs safety.view, deciding safety.act
const REPORTS_PERMISSION = { GET: "safety.view", PUT: "safety.act", POST: "safety.act" };
const Post = require('../models/Post');
const Confession = require('../models/Confession');
const User = require('../models/User');
const { syncProfessionalIdentity } = require('../services/profileIdentity');
const Story = require('../models/Story');
const Report = require('../models/Report');
const BlockedUser = require('../models/BlockedUser');
const Notification = require('../models/SocialNotification');
const mongoose = require('mongoose');
const createNotification = require('../utils/notificationHelper');
const { Conversation, Message } = require('../models/Chat');
// routes/social.routes.js
const { awardDaily } = require('../services/engagement/dailyPoints');
const { track } = require('../services/engagement');
const { sendToUser } = require('../utils/pushNotification');
const socialPush = require('../services/socialPush');
// ============================================
// ============ REPORT ROUTES ================
// ============================================

/**
 * REPORT A POST
 * POST /api/social/posts/report/:postId
 */
router.post('/posts/report/:postId', auth, async (req, res) => {
  try {
    const { postId } = req.params;
    const { reason, description } = req.body;
    const userId = req.user._id;

    if (!reason) {
      return res.status(400).json({ error: "Please provide a reason for reporting" });
    }

    const post = await Post.findById(postId);
    if (!post) {
      return res.status(404).json({ error: "Post not found" });
    }

    const existingReport = await Report.findOne({
      reporterId: userId,
      contentId: postId,
      contentType: 'Post',
      status: { $in: ['pending', 'under_review'] }
    });

    if (existingReport) {
      return res.status(400).json({ error: "You have already reported this post" });
    }

    const report = new Report({
      reporterId: userId,
      reportedUserId: post.author,
      contentId: postId,
      contentType: 'Post',
      reason,
      description: description || '',
      status: 'pending'
    });

    await report.save();

    res.status(201).json({
      success: true,
      message: "Report submitted successfully",
      reportId: report._id
    });

  } catch (err) {
    console.error("Report Post Error:", err);
    res.status(500).json({ error: "Failed to submit report" });
  }
});

/**
 * REPORT A COMMENT
 * POST /api/social/posts/comment/:postId/:commentId/report
 */
router.post('/posts/comment/:postId/:commentId/report', auth, async (req, res) => {
  try {
    const { postId, commentId } = req.params;
    const { reason, description } = req.body;
    const userId = req.user._id;

    if (!reason) {
      return res.status(400).json({ error: "Please provide a reason for reporting" });
    }

    const post = await Post.findById(postId);
    if (!post) {
      return res.status(404).json({ error: "Post not found" });
    }

    const comment = post.comments.find(c => c._id.toString() === commentId);
    if (!comment) {
      return res.status(404).json({ error: "Comment not found" });
    }

    const existingReport = await Report.findOne({
      reporterId: userId,
      contentId: commentId,
      contentType: 'Comment',
      status: { $in: ['pending', 'under_review'] }
    });

    if (existingReport) {
      return res.status(400).json({ error: "You have already reported this comment" });
    }

    const report = new Report({
      reporterId: userId,
      reportedUserId: comment.user,
      contentId: commentId,
      contentType: 'Comment',
      reason,
      description: description || '',
      status: 'pending'
    });

    await report.save();

    res.status(201).json({
      success: true,
      message: "Comment reported successfully"
    });

  } catch (err) {
    console.error("Report Comment Error:", err);
    res.status(500).json({ error: "Failed to submit report" });
  }
});

/**
 * REPORT A USER
 * POST /api/social/user/report/:userId
 */
router.post('/user/report/:userId', auth, async (req, res) => {
  try {
    const { userId } = req.params;
    const { reason, description } = req.body;
    const reporterId = req.user._id;

    if (!reason) {
      return res.status(400).json({ error: "Please provide a reason for reporting" });
    }

    if (userId === reporterId.toString()) {
      return res.status(400).json({ error: "You cannot report yourself" });
    }

    const reportedUser = await User.findById(userId);
    if (!reportedUser) {
      return res.status(404).json({ error: "User not found" });
    }

    const existingReport = await Report.findOne({
      reporterId: reporterId,
      reportedUserId: userId,
      contentType: 'User',
      status: { $in: ['pending', 'under_review'] }
    });

    if (existingReport) {
      return res.status(400).json({ error: "You have already reported this user" });
    }

    const report = new Report({
      reporterId: reporterId,
      reportedUserId: userId,
      contentType: 'User',
      reason,
      description: description || '',
      status: 'pending'
    });

    await report.save();

    res.status(201).json({
      success: true,
      message: "User reported successfully"
    });

  } catch (err) {
    console.error("Report User Error:", err);
    res.status(500).json({ error: "Failed to submit report" });
  }
});

// ============================================
// ============ BLOCK ROUTES ================
// ============================================

/**
 * BLOCK A USER
 * POST /api/social/user/block/:userId
 */
router.post('/user/block/:userId', auth, async (req, res) => {
  try {
    const { userId } = req.params;
    const currentUserId = req.user._id;

    if (userId === currentUserId.toString()) {
      return res.status(400).json({ error: "You cannot block yourself" });
    }

    const userToBlock = await User.findById(userId);
    if (!userToBlock) {
      return res.status(404).json({ error: "User not found" });
    }

    const existingBlock = await BlockedUser.findOne({
      userId: currentUserId,
      blockedUserId: userId
    });

    if (existingBlock) {
      return res.status(400).json({ error: "User already blocked" });
    }

    const block = new BlockedUser({
      userId: currentUserId,
      blockedUserId: userId
    });

    await block.save();

    await User.findByIdAndUpdate(currentUserId, {
      $addToSet: { blockedUsers: userId }
    });

    await User.findByIdAndUpdate(currentUserId, {
      $pull: { connections: userId, sentRequests: userId, receivedRequests: userId }
    });

    await User.findByIdAndUpdate(userId, {
      $pull: { connections: currentUserId, sentRequests: currentUserId, receivedRequests: currentUserId }
    });

    await Notification.deleteMany({
      $or: [
        { recipient: currentUserId, sender: userId, isProcessed: false },
        { recipient: userId, sender: currentUserId, isProcessed: false }
      ]
    });

    res.json({
      success: true,
      message: "User blocked successfully"
    });

  } catch (err) {
    console.error("Block User Error:", err);
    res.status(500).json({ error: "Failed to block user" });
  }
});

/**
 * UNBLOCK A USER
 * POST /api/social/user/unblock/:userId
 */
router.post('/user/unblock/:userId', auth, async (req, res) => {
  try {
    const { userId } = req.params;
    const currentUserId = req.user._id;

    await BlockedUser.findOneAndDelete({
      userId: currentUserId,
      blockedUserId: userId
    });

    await User.findByIdAndUpdate(currentUserId, {
      $pull: { blockedUsers: userId }
    });

    res.json({
      success: true,
      message: "User unblocked successfully"
    });

  } catch (err) {
    console.error("Unblock User Error:", err);
    res.status(500).json({ error: "Failed to unblock user" });
  }
});

/**
 * GET BLOCKED USERS LIST
 * GET /api/social/user/blocked
 */
router.get('/user/blocked', auth, async (req, res) => {
  try {
    const blocks = await BlockedUser.find({ userId: req.user._id })
      .populate('blockedUserId', 'name profileImage headline');

    const blockedUsers = blocks.map(block => ({
      _id: block.blockedUserId?._id || null,
      name: block.blockedUserId?.name || 'Unknown User',
      profileImage: block.blockedUserId?.profileImage || '',
      headline: block.blockedUserId?.headline || '',
      blockedAt: block.createdAt
    }));

    res.json({ blockedUsers });

  } catch (err) {
    console.error("Get Blocked Users Error:", err);
    res.status(500).json({ error: "Failed to fetch blocked users" });
  }
});

// ============================================
// ============ ADMIN ROUTES ================
// ============================================

router.get('/admin/reports/pending-count', auth, async (req, res) => {
  try {
    if (!require("../services/adminAccess").adminCan(req, REPORTS_PERMISSION[req.method] || "safety.view")) {
      return res.status(403).json({ error: "Admin access required" });
    }

    const count = await Report.countDocuments({
      status: { $in: ['pending', 'under_review'] }
    });

    res.json({ pendingCount: count });

  } catch (err) {
    console.error("Get pending count error:", err);
    res.status(500).json({ error: "Failed to fetch count" });
  }
});

router.get('/admin/reports', auth, async (req, res) => {
  try {
    if (!require("../services/adminAccess").adminCan(req, REPORTS_PERMISSION[req.method] || "safety.view")) {
      return res.status(403).json({ error: "Admin access required" });
    }

    const { status, limit = 50, page = 1 } = req.query;
    const skip = (parseInt(page) - 1) * parseInt(limit);

    let filter = {};
    if (status && status !== 'all') {
      filter.status = status;
    }

    const reports = await Report.find(filter)
      .populate('reporterId', 'name profileImage email')
      .populate('reportedUserId', 'name profileImage email accountStatus')
      .populate('resolvedBy', 'name')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit));

    const total = await Report.countDocuments(filter);

    res.json({
      reports,
      pagination: {
        total,
        page: parseInt(page),
        limit: parseInt(limit),
        totalPages: Math.ceil(total / parseInt(limit))
      }
    });

  } catch (err) {
    console.error("Get Reports Error:", err);
    res.status(500).json({ error: "Failed to fetch reports" });
  }
});

router.get('/admin/reports/:reportId', auth, async (req, res) => {
  try {
    if (!require("../services/adminAccess").adminCan(req, REPORTS_PERMISSION[req.method] || "safety.view")) {
      return res.status(403).json({ error: "Admin access required" });
    }

    const report = await Report.findById(req.params.reportId)
      .populate('reporterId', 'name profileImage email')
      .populate('reportedUserId', 'name profileImage email accountStatus');

    if (!report) {
      return res.status(404).json({ error: "Report not found" });
    }

    let content = null;
    if (report.contentType === 'Post' && report.contentId) {
      content = await Post.findById(report.contentId)
        .populate('author', 'name profileImage');
    } else if (report.contentType === 'Comment' && report.contentId) {
      const post = await Post.findOne({
        'comments._id': report.contentId
      }).populate('author', 'name');
      if (post) {
        const comment = post.comments.find(c => c._id.toString() === report.contentId.toString());
        content = { postId: post._id, postAuthor: post.author, comment };
      }
    }

    res.json({ report, content });

  } catch (err) {
    console.error("Get Report Details Error:", err);
    res.status(500).json({ error: "Failed to fetch report details" });
  }
});

router.put('/admin/reports/:reportId', auth, async (req, res) => {
  try {
    if (!require("../services/adminAccess").adminCan(req, REPORTS_PERMISSION[req.method] || "safety.view")) {
      return res.status(403).json({ error: "Admin access required" });
    }

    const { status, adminNotes, actionTaken } = req.body;
    const report = await Report.findById(req.params.reportId);

    if (!report) {
      return res.status(404).json({ error: "Report not found" });
    }

    report.status = status || report.status;
    report.adminNotes = adminNotes || report.adminNotes;
    report.actionTaken = actionTaken || report.actionTaken;

    if (status === 'resolved' || status === 'rejected') {
      report.resolvedAt = new Date();
      report.resolvedBy = req.user._id;
    }

    await report.save();

    res.json({
      success: true,
      message: "Report updated successfully",
      report
    });

  } catch (err) {
    console.error("Update Report Error:", err);
    res.status(500).json({ error: "Failed to update report" });
  }
});

router.post('/admin/reports/:reportId/action', auth, async (req, res) => {
  try {
    if (!require("../services/adminAccess").adminCan(req, REPORTS_PERMISSION[req.method] || "safety.view")) {
      return res.status(403).json({ error: "Admin access required" });
    }

    const { action, reason } = req.body;
    const report = await Report.findById(req.params.reportId);

    if (!report) {
      return res.status(404).json({ error: "Report not found" });
    }

    const reportedUser = await User.findById(report.reportedUserId);
    if (!reportedUser) {
      return res.status(404).json({ error: "Reported user not found" });
    }

    let actionResult = {};

    switch (action) {
      case 'remove_content':
        if (report.contentType === 'Post' && report.contentId) {
          await Post.findByIdAndDelete(report.contentId);
          actionResult = { contentRemoved: true };
        } else if (report.contentType === 'Comment' && report.contentId) {
          const post = await Post.findOne({ 'comments._id': report.contentId });
          if (post) {
            post.comments = post.comments.filter(c => c._id.toString() !== report.contentId.toString());
            await post.save();
            actionResult = { commentRemoved: true };
          }
        }
        report.actionTaken = 'content_removed';
        break;

      case 'warn_user':
        await createNotification(
          reportedUser._id,
          req.user._id,
          'alert',
          `Warning: Your content has been reported for ${report.reason}. Please review our community guidelines.`,
          null
        );
        report.actionTaken = 'warning';
        actionResult = { warned: true };
        break;

      case 'suspend_user':
        if (!require("../services/adminAccess").adminCan(req, "students.suspend")) return res.status(403).json(require("../middleware/adminAccess").DENIED("students.suspend"));
        // suspension batch 2b: through services/suspension (history row, caches, sockets and chat streams), same 7 days
        await require("../services/suspension").applyFrom("social_report", reportedUser._id, { status: "suspended", until: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), reason: reason || `Reported for ${report.reason}`, by: req.user._id, io: req.app.get("io") || null });
        report.actionTaken = 'user_suspended';
        actionResult = { suspended: true };
        break;

      case 'ban_user':
        if (!require("../services/adminAccess").adminCan(req, "students.suspend")) return res.status(403).json(require("../middleware/adminAccess").DENIED("students.suspend"));
        await require("../services/suspension").applyFrom("social_report", reportedUser._id, { status: "banned", reason: reason || `Permanently banned for ${report.reason}`, by: req.user._id, io: req.app.get("io") || null });
        report.actionTaken = 'user_banned';
        actionResult = { banned: true };
        break;

      default:
        return res.status(400).json({ error: "Invalid action" });
    }

    report.status = 'resolved';
    report.resolvedAt = new Date();
    report.resolvedBy = req.user._id;
    await report.save();

    res.json({
      success: true,
      message: "Action taken successfully",
      report,
      actionResult
    });

  } catch (err) {
    console.error("Take Action Error:", err);
    res.status(500).json({ error: "Failed to take action" });
  }
});

router.get('/admin/reports/stats', auth, async (req, res) => {
  try {
    if (!require("../services/adminAccess").adminCan(req, REPORTS_PERMISSION[req.method] || "safety.view")) {
      return res.status(403).json({ error: "Admin access required" });
    }

    const stats = {
      pending: await Report.countDocuments({ status: 'pending' }),
      underReview: await Report.countDocuments({ status: 'under_review' }),
      resolved: await Report.countDocuments({ status: 'resolved' }),
      rejected: await Report.countDocuments({ status: 'rejected' }),
      total: await Report.countDocuments(),
      byReason: await Report.aggregate([
        { $group: { _id: '$reason', count: { $sum: 1 } } },
        { $sort: { count: -1 } }
      ]),
      byContentType: await Report.aggregate([
        { $group: { _id: '$contentType', count: { $sum: 1 } } }
      ])
    };

    res.json(stats);

  } catch (err) {
    console.error("Get Report Stats Error:", err);
    res.status(500).json({ error: "Failed to fetch statistics" });
  }
});

// ============================================
// ============ FEED WITH BLOCK CHECK ============
// ============================================

/**
 * GET FEED - FILTERS OUT BLOCKED USERS - COMPLETE FIX
 * GET /api/social/feed
 */
router.get('/feed', auth, async (req, res) => {
  try {
    const { category, search, limit = 20, before } = req.query;
    // Guests have no _id; use null so nothing below calls toString() on undefined
    const userId = req.user && req.user._id ? req.user._id : null;
    const userIdStr = userId ? userId.toString() : '';

    // Get blocked users
    const blockedUsers = userId
      ? await BlockedUser.find({ userId }).select('blockedUserId')
      : [];
    const blockedUserIds = blockedUsers.map(b => b.blockedUserId ? b.blockedUserId.toString() : '').filter(id => id);

    // Get current user's connections
    const currentUser = userId
      ? await User.findById(userId).select('connections sentRequests receivedRequests').lean()
      : null;
    const userConnections = (currentUser?.connections || []).map(id => id ? id.toString() : '').filter(id => id);
    const userSentRequests = (currentUser?.sentRequests || []).map(id => id ? id.toString() : '').filter(id => id);

    let query = {};

    // feat/account-suspension: suspended authors' posts are left out too (like blocked ones)
    const hiddenAuthors = [...(await require("../services/suspension").hiddenOwners())].filter((id) => !blockedUserIds.includes(id));
    // feat/university-rules: students whose campus rule hides their posts (never my own)
    hiddenAuthors.push(...require("../services/universityRules").hiddenAuthors("social").filter((id) => id !== String(userId) && !blockedUserIds.includes(id) && !hiddenAuthors.includes(id)));
    const excludedAuthors = blockedUserIds.concat(hiddenAuthors);

    // Exclude posts from blocked users
    if (excludedAuthors.length > 0) {
      query.author = { $nin: excludedAuthors };
    }

    if (category && category !== "All") {
      query.category = category;
    }

    if (search && search.trim() !== "") {
      const searchRegex = new RegExp(search, 'i');
      const matchingUsers = await User.find({ name: searchRegex }).select('_id');
      const matchingUserIds = matchingUsers.map(user => user._id ? user._id.toString() : '').filter(id => id);
      
      // Filter out blocked users from search
      const filteredUserIds = matchingUserIds.filter(id => !excludedAuthors.includes(id));
      
      query.$or = [
        { content: searchRegex },
        { author: { $in: filteredUserIds } }
      ];
    }

    if (before) {
      query.createdAt = { $lt: new Date(before) };
    }

    // Authors: display fields only (never their connections or requests)
    let posts = await Post.find(query)
      .populate({
        path: 'author',
        select: 'name profileImage university',
        populate: { path: 'university', select: 'name' }
      })
      .populate({
        path: 'comments.user',
        select: 'name profileImage'
      })
      .sort({ createdAt: -1 })
      .limit(parseInt(limit))
      .lean();

    // Authors who have a pending request from me ("received" status), in one small query
    // instead of loading every author's receivedRequests array
    const authorIds = [...new Set(posts.map((p) => p?.author?._id?.toString()).filter(Boolean))];
    const requestedAuthors = userId && authorIds.length
      ? await User.find({ _id: { $in: authorIds }, receivedRequests: userId }).select('_id').lean()
      : [];
    const requestedAuthorIds = new Set(requestedAuthors.map((u) => u._id.toString()));

    // ========== FIX: Filter out posts with null/undefined author ==========
    const validPosts = posts.filter(post => {
      return post && post.author !== null && post.author !== undefined;
    });

    // ========== FIX: Map posts with null safety ==========
    const postsWithStatus = validPosts.map(post => {
      try {
        const postObj = post.toObject ? post.toObject() : { ...post };
        const author = post.author;

        if (!author) {
          return null;
        }

        // SAFE: Get author ID with null checks
        let authorId = '';
        try {
          authorId = author._id ? author._id.toString() : '';
        } catch (err) {
          authorId = '';
        }

        // Determine connection status
        let connectionStatus = 'none';
        if (authorId === userIdStr) {
          connectionStatus = 'self';
        } else if (userConnections.includes(authorId)) {
          connectionStatus = 'connected';
        } else if (userSentRequests.includes(authorId)) {
          connectionStatus = 'pending';
        } else if (requestedAuthorIds.has(authorId)) {
          connectionStatus = 'received';
        }

        // SAFE: Build author object with null checks
        postObj.author = {
          _id: author._id || null,
          name: author.name || 'Unknown User',
          profileImage: author.profileImage || '',
          university: author.university || null,
          connectionStatus: connectionStatus,
          isConnected: connectionStatus === 'connected',
          isPending: connectionStatus === 'pending',
          isReceived: connectionStatus === 'received'
        };

        // SAFE: Check if viewed
        let hasViewed = false;
        try {
          if (post.viewedBy && Array.isArray(post.viewedBy)) {
            hasViewed = post.viewedBy.some(id => {
              try {
                return id && id.toString() === userIdStr;
              } catch (err) {
                return false;
              }
            });
          }
        } catch (err) {
          hasViewed = false;
        }
        postObj.hasViewed = hasViewed;

        // Other students' ids: viewers and poll voters are never sent (the app reads
        // hasViewed only); favorites only says whether I saved it. likes stays a list:
        // old builds count it with likes.length.
        delete postObj.viewedBy;
        postObj.favorites = userIdStr && (post.favorites || []).some((id) => id && id.toString() === userIdStr)
          ? [userIdStr]
          : [];
        if (Array.isArray(postObj.poll)) {
          postObj.poll = postObj.poll.map(({ votedBy, ...option }) => option);
        }

        // SAFE: Process likes - handle null/undefined
        try {
          if (postObj.likes && Array.isArray(postObj.likes)) {
            postObj.likes = postObj.likes.filter(like => like !== null && like !== undefined);
          } else {
            postObj.likes = [];
          }
        } catch (err) {
          postObj.likes = [];
        }

        // SAFE: Process comments - handle null/undefined
        try {
          if (postObj.comments && Array.isArray(postObj.comments)) {
            const campus = require("../services/universityRules"); // feat/university-rules: hidden students' comments
            postObj.comments = postObj.comments.filter(comment => comment !== null && comment !== undefined && !campus.hiddenFrom("social", comment.user?._id || comment.user, userId));
          } else {
            postObj.comments = [];
          }
        } catch (err) {
          postObj.comments = [];
        }

        return postObj;
      } catch (err) {
        console.error('Error processing post:', err);
        return null;
      }
    }).filter(post => post !== null);

    const hasMore = posts.length === parseInt(limit);

    res.json({
      posts: postsWithStatus,
      hasMore: hasMore
    });

  } catch (err) {
    console.error("[Backend Error] Feed:", err.message);
    console.error("[Backend Error] Stack:", err.stack);
    res.status(500).json({
      error: "Failed to fetch feed results.",
      details: err.message
    });
  }
});

// ============================================
// ============ PROFILE WITH BLOCK CHECK ============
// ============================================

/**
 * GET USER PROFILE - WITH BLOCK CHECK
 * GET /api/social/profile/:userId
 */
router.get('/profile/:userId', auth, async (req, res) => {
  try {
    const userId = req.params.userId;
    const currentUserId = req.user._id;
    // feat/university-rules: a student whose campus rule hides their content: not shown to others
    if (require("../services/universityRules").hiddenFrom("social", userId, currentUserId)) return res.status(404).json({ error: "User not found", message: "User not found" });

    // Check if current user has blocked this user
    const isBlocked = await BlockedUser.findOne({
      userId: currentUserId,
      blockedUserId: userId
    });

    if (isBlocked) {
      return res.status(403).json({
        error: "You have blocked this user",
        isBlocked: true
      });
    }

    // Check if this user has blocked current user
    const isBlockedByUser = await BlockedUser.findOne({
      userId: userId,
      blockedUserId: currentUserId
    });

    if (isBlockedByUser) {
      return res.status(403).json({
        error: "You have been blocked by this user",
        isBlocked: true
      });
    }

    // Get current user's connections
    const currentUser = await User.findById(currentUserId).select('connections sentRequests receivedRequests');
    const userConnections = (currentUser?.connections || []).map(id => id ? id.toString() : '').filter(id => id);
    const userSentRequests = (currentUser?.sentRequests || []).map(id => id ? id.toString() : '').filter(id => id);
    const userReceivedRequests = (currentUser?.receivedRequests || []).map(id => id ? id.toString() : '').filter(id => id);

    const profile = await User.findById(userId)
      .select('-password -email')
      .populate('university', 'name')
      .populate({
        path: 'connections',
        select: 'name profileImage username headline'
      });

    if (!profile) {
      return res.status(404).json({ error: "User not found" });
    }

    // Determine connection status
    let connectionStatus = 'none';
    const userIdStr = userId.toString();
    const currentUserIdStr = currentUserId.toString();

    if (userIdStr === currentUserIdStr) {
      connectionStatus = 'self';
    } else if (userConnections.includes(userIdStr)) {
      connectionStatus = 'connected';
    } else if (userSentRequests.includes(userIdStr)) {
      connectionStatus = 'pending';
    } else if (userReceivedRequests.includes(userIdStr)) {
      connectionStatus = 'received';
    }

    // Get posts - filter out if user is blocked
    const posts = await Post.find({ author: userId })
      .populate({
        path: 'author',
        select: 'name profileImage university connections sentRequests receivedRequests',
        populate: { path: 'university', select: 'name' }
      })
      .populate('comments.user', 'name profileImage')
      .populate('likes', 'name profileImage')
      .sort({ createdAt: -1 });

    const validPosts = posts.filter(post => post && post.author !== null && post.author !== undefined);

    const postsWithStatus = validPosts.map(post => {
      try {
        const postObj = post.toObject ? post.toObject() : { ...post };
        const author = post.author;
        if (!author) return null;

        let authorId = '';
        try {
          authorId = author._id ? author._id.toString() : '';
        } catch (err) {
          authorId = '';
        }

        const userIdStr = currentUserId.toString();

        let connectionStatus = 'none';
        if (authorId === userIdStr) {
          connectionStatus = 'self';
        } else if (userConnections.includes(authorId)) {
          connectionStatus = 'connected';
        } else if (userSentRequests.includes(authorId)) {
          connectionStatus = 'pending';
        } else if (author.receivedRequests && Array.isArray(author.receivedRequests)) {
          const hasReceived = author.receivedRequests.some(id => {
            try {
              return id && id.toString() === userIdStr;
            } catch (err) {
              return false;
            }
          });
          if (hasReceived) {
            connectionStatus = 'received';
          }
        }

        postObj.author = {
          _id: author._id || null,
          name: author.name || 'Unknown User',
          profileImage: author.profileImage || '',
          university: author.university || null,
          connectionStatus: connectionStatus,
          isConnected: connectionStatus === 'connected',
          isPending: connectionStatus === 'pending',
          isReceived: connectionStatus === 'received'
        };

        // SAFE: Process likes
        try {
          if (postObj.likes && Array.isArray(postObj.likes)) {
            postObj.likes = postObj.likes.filter(like => like !== null && like !== undefined);
          } else {
            postObj.likes = [];
          }
        } catch (err) {
          postObj.likes = [];
        }

        return postObj;
      } catch (err) {
        console.error('Error processing profile post:', err);
        return null;
      }
    }).filter(post => post !== null);

    const profileObj = profile.toObject ? profile.toObject() : { ...profile };
    profileObj.connectionStatus = connectionStatus;
    profileObj.isConnected = connectionStatus === 'connected';
    profileObj.isPending = connectionStatus === 'pending';
    profileObj.isReceived = connectionStatus === 'received';
    profileObj.connectionCount = profile.connections?.length || 0;
    profileObj.isBlocked = false;

    res.json({
      profile: profileObj,
      posts: postsWithStatus,
      connections: profile.connections || [],
      connectionStatus
    });

  } catch (err) {
    console.error("Profile Fetch Error:", err);
    console.error("Stack:", err.stack);
    res.status(500).json({ error: "Failed to fetch profile content", details: require("../utils/safeError")(err) });
  }
});

// ============================================
// ============ CREATE POST ================
// ============================================

router.post('/create-post', auth, async (req, res) => {
  try {
    const { content, category, image, poll, location } = req.body;

    if (!content && !image) {
      return res.status(400).json({ error: "Please add some text or an image to your post." });
    }

    const newPost = new Post({
      author: req.user._id,
      content: content?.trim(),
      category: category || "General",
      image: image || "",
      poll: poll || [],
      // owner (after P3b): what the student sent, or no location (never a made-up "Karachi")
      location: typeof location === "string" ? location.trim().slice(0, 120) : ""
    });

    await newPost.save();

    // push to students, in the background: the response never waits (services/socialPush.js)
    setImmediate(() => {
      socialPush
        .enqueue('post', { id: newPost._id, authorId: req.user._id, authorName: req.user.name, text: newPost.content, hasImage: !!newPost.image })
        .catch((e) => console.warn('[socialPush] post not queued:', e.message));
    });

    const populatedPost = await Post.findById(newPost._id)
      .populate({
        path: 'author',
        select: 'name profileImage university connections sentRequests receivedRequests',
        populate: { path: 'university', select: 'name' }
      });
try {
  await track(req.user._id, 'social_posted', {
    meta: { postId: newPost._id.toString() },
    dedupeKey: `post:${req.user._id}:${newPost._id}`,
  });
} catch (e) {
  console.error('[engagement] social_posted hook failed:', e.message);
}
// 🆕 Daily engagement points
    setImmediate(async () => {
      try {
        const r = await awardDaily(req.userId, 'daily_post');
        if (r.awarded) {
          console.log(`[daily] post +${r.points} → user ${req.userId}`);
        }
      } catch (e) {
        console.error('[daily] post award failed:', e.message);
      }
    });
    res.status(201).json(populatedPost);
  } catch (err) {
    console.error("[Backend Error] Create Post:", err.message);
    res.status(500).json({ error: "Database error: Could not save your post." });
  }
});

// --- Mark Post as Viewed ---
router.post('/posts/view/:id', auth, async (req, res) => {
  try {
    const post = await Post.findById(req.params.id);
    if (!post) {
      return res.status(404).json({ error: "Post not found" });
    }

    const userId = req.user._id;
    
    if (!post.viewedBy.includes(userId)) {
      post.viewedBy.push(userId);
      await post.save();
    }
    
    res.json({ success: true });
  } catch (err) {
    console.error("[Backend Error] Mark viewed:", err.message);
    res.status(500).json({ error: "Failed to mark post as viewed" });
  }
});

// --- Toggle Like on Post ---
router.put('/posts/like/:id', auth, async (req, res) => {
  try {
    const post = await Post.findById(req.params.id);
    if (!post) return res.status(404).json({ message: "Post not found" });

    const userId = req.user._id;
    const isLiked = post.likes.includes(userId);

    if (isLiked) {
      post.likes = post.likes.filter(id => id.toString() !== userId.toString());
    } else {
      post.likes.push(userId);
      
      if (post.author.toString() !== userId.toString()) {
        await createNotification(
          post.author,
          req.user._id,
          'like',
          `${req.user.name} liked your post`,
          post._id
        );
      }
    }
    await post.save();
    
    const populatedPost = await Post.findById(post._id)
      .populate('likes', 'name profileImage');
    // 🆕 Daily engagement points (only on the "add" path)
    setImmediate(async () => {
      try {
        const r = await awardDaily(userId, 'daily_like');
        if (r.awarded) {
          console.log(`[daily] like +${r.points} → user ${userId}`);
        }
      } catch (e) {
        console.error('[daily] like award failed:', e.message);
      }
    });
    res.json({ 
      success: true, 
      likes: post.likes.length,
      liked: !isLiked,
      likedBy: populatedPost.likes
    });
  } catch (err) { 
    console.error("Like Error:", err);
    res.status(500).json({ message: "Server Error" }); 
  }
});

// --- Get Post Likes ---
router.get('/posts/likes/:id', auth, async (req, res) => {
  try {
    const post = await Post.findById(req.params.id)
      .populate('likes', 'name profileImage');
    
    if (!post) return res.status(404).json({ message: "Post not found" });
    
    res.json({ likes: post.likes });
  } catch (err) {
    console.error("Get Likes Error:", err);
    res.status(500).json({ message: "Server Error" });
  }
});

// ============================================
// ============ COMMENT ROUTES ================
// ============================================

// --- Add Comment to Post (WITH REPLY + MENTION SUPPORT) ---
router.post('/posts/comment/:id', auth, async (req, res) => {
  try {
    const { text, parentComment, mentions } = req.body;

    if (!text || text.trim().length === 0) {
      return res.status(400).json({ error: "Comment text cannot be empty." });
    }

    const post = await Post.findById(req.params.id);
    if (!post) return res.status(404).json({ error: "Post not found." });

    // Validate parentComment
    let validParentId = null;
    if (parentComment) {
      const parentExists = post.comments.some(
        c => c._id.toString() === parentComment.toString()
      );
      if (parentExists) validParentId = parentComment;
    }

    // Validate mentions (only keep users that actually exist)
    let validMentions = [];
    if (Array.isArray(mentions) && mentions.length > 0) {
      const uniqueIds = [...new Set(mentions.map(m => m.toString()))];
      const existingUsers = await User.find({ _id: { $in: uniqueIds } }).select('_id');
      validMentions = existingUsers
        .map(u => u._id)
        .filter(id => id.toString() !== req.user._id.toString()); // don't self-notify
    }

    const newComment = {
      user: req.user._id,
      text: text.trim(),
      parentComment: validParentId,
      mentions: validMentions,
      createdAt: new Date()
    };

    post.comments.push(newComment);
    await post.save();

    const updatedPost = await Post.findById(req.params.id)
      .populate('comments.user', 'name profileImage');

    // Get the newly added comment (last one)
    const savedComment = updatedPost.comments[updatedPost.comments.length - 1];

    const previewText = text.length > 30 ? text.substring(0, 30) + "..." : text;

    // 1️⃣ Notify post author (skip if commenting on own post)
    if (post.author.toString() !== req.user._id.toString()) {
      await createNotification(
        post.author,
        req.user._id,
        'comment',
        `${req.user.name} commented: "${previewText}"`,
        post._id
      );
    }

    // 2️⃣ Notify parent comment author if it's a reply
    if (validParentId) {
      const parentCommentDoc = post.comments.find(
        c => c._id.toString() === validParentId.toString()
      );
      if (
        parentCommentDoc &&
        parentCommentDoc.user.toString() !== req.user._id.toString() &&
        parentCommentDoc.user.toString() !== post.author.toString()
      ) {
        await createNotification(
          parentCommentDoc.user,
          req.user._id,
          'reply',
          `${req.user.name} replied to your comment: "${previewText}"`,
          post._id
        );
      }
    }

    // 3️⃣ ✅ Notify each mentioned user
    if (validMentions.length > 0) {
      for (const mentionedId of validMentions) {
        // Skip if already notified as post author or parent comment author
        const alreadyNotified = 
          mentionedId.toString() === post.author.toString() ||
          (validParentId && mentionedId.toString() === post.comments.find(
            c => c._id.toString() === validParentId.toString()
          )?.user.toString());

        if (!alreadyNotified) {
          await createNotification(
            mentionedId,
            req.user._id,
            'mention',
            `${req.user.name} mentioned you in a comment: "${previewText}"`,
            post._id
          );
        }
      }
    }
try {
  await track(req.user._id, 'social_commented', {
    meta: { postId: post._id.toString() },
    dedupeKey: `comment:${req.user._id}:${post._id}:${savedComment._id}`,
  });
} catch (e) {
  console.error('[engagement] social_commented hook failed:', e.message);
}
 // 🆕 Daily engagement points — once per day, fire-and-forget
    setImmediate(async () => {
      try {
        const r = await awardDaily(req.userId, 'daily_comment');
        if (r.awarded) {
          console.log(`[daily] comment +${r.points} → user ${req.userId}`);
        }
      } catch (e) {
        console.error('[daily] comment award failed:', e.message);
      }
    });
    res.json({ success: true, comments: updatedPost.comments, newCommentId: savedComment._id });
  } catch (err) {
    console.error("Comment Logic Error:", err.message);
    res.status(500).json({ error: "Internal Server Error" });
  }
});


// --- Delete Comment from Post (with cascade delete of replies) ---
router.delete('/posts/comment/:postId/:commentId', auth, async (req, res) => {
  try {
    const { postId, commentId } = req.params;

    const post = await Post.findById(postId);
    if (!post) return res.status(404).json({ error: "Post not found" });

    const comment = post.comments.find(c => c._id.toString() === commentId);
    if (!comment) return res.status(404).json({ error: "Comment not found" });

    if (comment.user.toString() !== req.user._id.toString()) {
      return res.status(403).json({ error: "You can only delete your own comments" });
    }

    // ✅ Cascade: also delete all replies to this comment
    post.comments = post.comments.filter(c => {
      const isTarget = c._id.toString() === commentId;
      const isReplyToTarget = c.parentComment && 
        c.parentComment.toString() === commentId;
      return !isTarget && !isReplyToTarget;
    });

    await post.save();

    const updatedPost = await Post.findById(postId)
      .populate('comments.user', 'name profileImage');

    res.json({ 
      success: true, 
      message: "Comment and its replies deleted",
      comments: updatedPost.comments 
    });
  } catch (err) {
    console.error("Delete Comment Error:", err);
    res.status(500).json({ error: "Server error" });
  }
});


// --- ✅ Search connected users for @mention autocomplete ---
router.get('/users/mention-search', auth, async (req, res) => {
  try {
    const { q } = req.query;
    const userId = req.user._id;

    if (!q || q.trim().length < 1) {
      return res.json({ users: [] });
    }

    // Get current user's connections only
    const currentUser = await User.findById(userId).select('connections');
    const connectionIds = (currentUser?.connections || []).map(id => id);

    if (connectionIds.length === 0) {
      return res.json({ users: [] });
    }

    const searchRegex = new RegExp('^' + q.trim().slice(0, 50).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); // input escaped
    const hidden = new Set(await require("../services/suspension").hiddenOwners()); // suspension batch 2: locked accounts can't be mentioned
    for (const id of require("../services/universityRules").hiddenAuthors("social")) hidden.add(id); // feat/university-rules

    const users = await User.find({
      _id: { $in: connectionIds.filter((id) => !hidden.has(String(id))) },
      name: searchRegex
    })
      .select('name profileImage username headline')
      .limit(8)
      .lean();

    res.json({ users });
  } catch (err) {
    console.error("Mention search error:", err);
    res.status(500).json({ error: "Search failed" });
  }
});

// --- Favorite Post ---
router.post('/posts/favorite/:id', auth, async (req, res) => {
  try {
    const post = await Post.findById(req.params.id);
    if (!post) return res.status(404).json({ message: "Post not found" });

    const userId = req.user._id.toString();
    const alreadySaved = post.favorites.some(id => id.toString() === userId);

    if (alreadySaved) {
      post.favorites = post.favorites.filter(id => id.toString() !== userId);
    } else {
      post.favorites.push(userId);
    }

    await post.save();
    res.json({ success: true, favorites: post.favorites });
  } catch (err) {
    console.log(err);
    res.status(500).json({ message: "Favorite failed" });
  }
});

// (fix/health-server #6: a second DELETE /posts/comment/:postId/:commentId used to be here; Express always ran the one
// above, which also removes the comment's replies, so this copy never ran and is gone)

// --- Delete Post ---
router.delete('/posts/:id', auth, async (req, res) => {
  try {
    const post = await Post.findById(req.params.id);
    if (!post) return res.status(404).json({ error: "Post not found" });

    if (post.author.toString() !== req.user._id.toString()) {
      return res.status(403).json({ error: "You can only delete your own posts" });
    }

    await post.deleteOne();
    res.json({ success: true, message: "Post deleted successfully" });
  } catch (err) {
    console.error("Delete Post Error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// --- Get Single Post ---
router.get('/posts/:id', auth, async (req, res) => {
  try {
    let postId = req.params.id;
    
    if (postId && typeof postId === 'object') {
      postId = postId._id || postId.toString();
    }
    
    const isValidObjectId = (id) => {
      if (!id) return false;
      const idStr = typeof id === 'string' ? id : String(id);
      return /^[0-9a-fA-F]{24}$/.test(idStr);
    };
    
    if (!isValidObjectId(postId)) {
      console.error('Invalid post ID format:', postId);
      return res.status(400).json({ error: "Invalid post ID format" });
    }
    
    const post = await Post.findById(postId)
      .populate('author', 'name profileImage connections sentRequests receivedRequests')
      .populate('comments.user', 'name profileImage')
      .populate('likes', 'name profileImage');
    
    // feat/account-suspension: a suspended author's post is hidden
    if (!post || await require("../services/suspension").isHidden(post.author?._id || post.author)
      || require("../services/universityRules").hiddenFrom("social", post.author?._id || post.author, req.userId)) { // feat/university-rules
      return res.status(404).json({ error: "Post not found" });
    }
    // feat/university-rules: comments by students whose campus rule hides them (a plain copy; nothing saved)
    const campus = require("../services/universityRules");
    if (Array.isArray(post.comments) && campus.hiddenAuthors("social").length) {
      const out = typeof post.toObject === "function" ? post.toObject() : { ...post };
      out.comments = (out.comments || []).filter((c) => !campus.hiddenFrom("social", c?.user?._id || c?.user, req.userId));
      return res.json(out);
    }
    
    res.json(post);
  } catch (err) {
    console.error("Get Post Error:", err);
    console.error("Stack:", err.stack);
    res.status(500).json({ error: "Server error" });
  }
});

// -------------------- CONFESSION VISIBILITY --------------------
const isAdminUser = (req) => require("../services/adminAccess").adminCan(req, "safety.view"); // Phase A: an admin with safety.view sees every confession
const isGuestReq = (req) => !!req.isGuest || req.userId === 'guest-user';

// confession safety (plan P4-1): the flag is per user (the author, reporter or viewer acting)
const featureFlags = require('../config/featureFlags');
// P4a (confessionsV2): tags, moods, handles, me too, sort. Off: the feed and create exactly as before.
const v2On = (req) => !isGuestReq(req) && featureFlags.isEnabled('confessionsV2', { id: String(req.user?._id || req.userId || ''), role: req.userRole });
const confessionHandles = require('../services/confessionHandles');
const { MOODS: CONFESSION_MOODS } = require('../config/confessionMoods');
const V2_FIELDS = ['handle', 'handleVerified', 'tag', 'mood', 'meTooCount', 'poll'];
// P4b: polls, follow + reply pushes, saved list (each also behind its own flag)
const subOn = (req, name) => !isGuestReq(req) && featureFlags.isEnabled(name, { id: String(req.user?._id || req.userId || ''), role: req.userRole });
const confessionPolls = require('../services/confessionPolls');
const confessionFollows = require('../services/confessionFollows');
// hot: recent and engaged (likes, me too, live comments count double), fading with age; top: the week's most engaged
const engagement = (c) => (Number(c.likes) || 0) + (Number(c.meTooCount) || 0) + 2 * (c.comments || []).filter((x) => !x.status || x.status === 'live').length;
const hotScore = (c, now) => (engagement(c) + 1) / Math.pow(Math.max(0, (now - new Date(c.createdAt).getTime()) / 3600e3) + 2, 1.5);
const safetyOn = (req) => !isGuestReq(req) && featureFlags.isEnabled('confessionSafety', { id: String(req.user?._id || req.userId || ''), role: req.userRole });
const myIdOf = (req) => (isGuestReq(req) ? '' : String(req.user?._id || req.user?.id || ''));
// a comment others may see: live (or written before statuses existed); my own held comment is shown to me
const commentVisible = (c, meId) => (Confession.isLive(c) && !require("../services/universityRules").hiddenFrom("social", c?.user?._id || c?.user, meId)) || (!!meId && String(c?.user?._id || c?.user || '') === String(meId)); // feat/university-rules: hidden students' comments
// the confessions a viewer may see: live ones, plus their own held ("under review") ones
// the sender of confession mention notifications: no real account, so nobody learns who commented
const ANON_CONFESSION_SENDER = new mongoose.Types.ObjectId(require('../config/notificationCategories').ANON_CONFESSION_SENDER_ID);
const confessionCheck = require('../services/confessionCheck');
const confessionStrikes = require('../services/confessionStrikes');
const safetyAlerts = require('../services/safetyAlerts');
const safetySettings = require('../services/safetySettings');
const safetyObserve = require('../services/safetyObserve');
const confessionImages = require('../services/confessionImages');
const { perUser } = require('../utils/userRateLimit');
// per-user limits only for students with the flag on (everyone else: exactly as before)
const limitIfSafety = (name) => { const lim = perUser(name); return (req, res, next) => (safetyOn(req) ? lim(req, res, next) : next()); };
const banReply = (res, until) => {
  const msg = `you can't post confessions or comments until ${until.toISOString().slice(0, 16).replace('T', ' ')} (community rules).`;
  const appeal = require('../services/accountStatus').appealEmail();
  return res.status(403).json({ code: 'CONFESSION_BANNED', until, error: msg, message: msg, ...(appeal ? { appealEmail: appeal } : {}) });
};
// a pre-check that says "edit": 422, with a plain sentence older apps can show (error / message)
const needsEditReply = (res, result, blocked) => {
  const first = result.reasons[0]?.message || "this can't be posted as it is. edit it to post.";
  return res.status(422).json({ code: 'NEEDS_EDIT', reasons: result.reasons, error: first, message: first, warning: true, ...(blocked?.banUntil ? { bannedUntil: blocked.banUntil } : {}) });
};
// severe content stopped at the pre-check: the safety e-mail (threats, doxxing), no strike (it was never published)
const alertIfSevere = (result, userId, text, contentId) => {
  if (!result.severe) return;
  const kind = result.reasons.some((r) => r.code === 'personal_info') ? 'doxxing' : 'threat';
  setImmediate(() => safetyAlerts.send(kind, { userId, reason: `stopped at the pre-check: ${result.reasons.map((r) => r.code).join(', ')}`, content: text, contentId, withActions: true }));
};
const viewFilter = (meId) => (meId
  ? { $or: [...Confession.LIVE.$or, { authorId: meId, status: 'pending' }] }
  : Confession.LIVE);

// Can this user see / interact with this confession?
const canAccessConfession = (req, confession) => {
  if (!confession) return false;
  // hidden / removed: nobody (held: only through the feed's own filter, for its author)
  if (!Confession.isLive(confession)) return false;
  if (confession.visibility !== 'campus') return true;
  if (isAdminUser(req)) return true;
  if (isGuestReq(req)) return false;
  const myUni = req.user?.university?._id?.toString?.() || req.user?.university?.toString?.();
  const postUni = confession.university?._id?.toString?.() || confession.university?.toString?.();
  return !!myUni && myUni === postUni;
};

// -------------------- USER PROFILE --------------------
// --- Get User's Confessions ---
router.get('/confessions/my-confessions', auth, async (req, res) => {
  try {
    const myConfessions = await Confession.find({ authorId: req.user.id })
      .populate('comments.user', 'name profileImage')
      .sort({ createdAt: -1 });
    // Anonymous comments stay anonymous for the author too (plan P4-1): same shape as before, but another
    // student's comment has user: null (as in the feed); my own comments keep my name. Everyone, flag or not.
    const me = myIdOf(req);
    const out = myConfessions.map((doc) => {
      const obj = typeof doc.toObject === 'function' ? doc.toObject() : { ...doc };
      obj.comments = (obj.comments || []).filter((c) => commentVisible(c, me)).map((c) => {
        const mine = !!me && String(c.user?._id || c.user || '') === me;
        return { ...c, user: mine ? c.user : null };
      });
      delete obj.reportedBy;
      return obj;
    });
    res.json(out);
  } catch (err) {
    console.error("Confessions Fetch Error:", err);
    res.status(500).json({ error: "Could not fetch your confessions." });
  }
});

// --- Get Confession Likes ---
// S3 (plan P4-1): the names and photos of who liked an anonymous confession go only to its author; everyone else
// gets likes: [] and the count. Same shape ({ likes }), plus count. Everyone, flag or not.
router.get('/confessions/likes/:id', auth, async (req, res) => {
  try {
    const confession = await Confession.findById(req.params.id).select('+authorId');
    if (!confession) return res.status(404).json({ message: "Confession not found" });
    if (!canAccessConfession(req, confession)) {
      return res.status(404).json({ message: "Confession not found" });
    }
    const count = (confession.likedBy || []).length;
    const isAuthor = !!myIdOf(req) && String(confession.authorId || '') === myIdOf(req);
    if (!isAuthor) return res.json({ likes: [], count });

    const users = await User.find({ _id: { $in: confession.likedBy } })
      .select('name profileImage');

    res.json({ likes: users, count });
  } catch (err) {
    console.error("Get Confession Likes Error:", err);
    res.status(500).json({ message: "Server Error" });
  }
});

// --- Update Profile ---
router.put('/profile/update', auth, async (req, res) => {
  try {
    const userId = req.userId;
    if (!userId || req.isGuest) return res.status(401).json({ error: 'Sign in to update your profile' });
    const { school, degree, ...body } = req.body || {};
    const update = {};
    for (const field of ['name', 'headline', 'bio', 'rollNo', 'profileImage']) {
      if (typeof body[field] === 'string') update[field] = body[field].trim();
    }
    if (update.name === '') return res.status(400).json({ error: 'Name is required' });
    if (update.profileImage && !/^https:\/\//i.test(update.profileImage)) {
      return res.status(400).json({ error: 'Upload a valid profile photo' });
    }

    if (typeof school === 'string' || typeof degree === 'string') {
      const existing = await User.findById(userId).select('education').lean();
      if (!existing) return res.status(404).json({ error: 'User not found' });
      const [first, ...rest] = existing.education || [];
      update.education = [{
        ...first,
        ...(typeof school === 'string' && { school: school.trim() }),
        ...(typeof degree === 'string' && { degree: degree.trim() }),
      }, ...rest];
    }

    const updatedUser = await User.findByIdAndUpdate(userId, { $set: update }, { returnDocument: 'after', runValidators: true })
      .populate('university', 'name shortName city')
      .select('-password');

    if (!updatedUser) {
      return res.status(404).json({ error: "User not found" });
    }

    await syncProfessionalIdentity(userId, updatedUser, update);

    res.status(200).json({
      success: true,
      message: "Profile updated successfully",
      user: updatedUser
    });
  } catch (err) {
    console.error("[Update Error]:", err.message);
    res.status(500).json({ error: "Internal Server Error during update" });
  }
});

// FIXED: Delete Confession Route
// --- Delete Confession ---
router.delete('/confessions/:id', auth, async (req, res) => {
  try {
    // IMPORTANT: Use .select('+authorId') to include the hidden field
    const confession = await Confession.findById(req.params.id).select('+authorId');
    
    if (!confession) {
      return res.status(404).json({ error: "Confession not found" });
    }

    // Check if authorId exists and matches the current user
    if (!confession.authorId) {
      return res.status(404).json({ error: "Confession author not found" });
    }

    if (confession.authorId.toString() !== req.user._id.toString()) {
      return res.status(403).json({ error: "You can only delete your own confessions" });
    }

    await confession.deleteOne();
    res.status(200).json({ message: "Confession deleted successfully" });
  } catch (err) {
    console.error("Delete Confession Error:", err);
    res.status(500).json({ error: "Server error" });
  }
});



// P4a: the second copies of GET /confessions/my-confessions and GET /confessions/likes/:id that stood here were never
// reached (Express runs the first match, above); removed. The second likes copy returned names to anyone.

// FIXED: Like/Unlike Confession
router.put('/confessions/like/:id', auth, async (req, res) => {
  try {
    const confession = await Confession.findById(req.params.id);
    if (!confession) {
      return res.status(404).json({ error: "Confession not found" });
    }
    if (isGuestReq(req)) {
      return res.status(401).json({ error: "Sign in to like confessions" });
    }
    if (!canAccessConfession(req, confession)) {
      return res.status(404).json({ error: "Confession not found" });
    }

    const userId = req.user._id;
    const userIdStr = userId.toString();
    
    // Check if user already liked
    const likeIndex = confession.likedBy.findIndex(id => id.toString() === userIdStr);
    let isLiked = false;

    if (likeIndex === -1) {
      confession.likedBy.push(userId);
      confession.likes = (confession.likes || 0) + 1;
      isLiked = true;
    } else {
      confession.likedBy.splice(likeIndex, 1);
      confession.likes = Math.max(0, (confession.likes || 0) - 1);
      isLiked = false;
    }

    await confession.save();
    res.status(200).json({
      likes: confession.likes,
      liked: isLiked
    });
    // P5b (celebrationsPlus): the author hears once when it reaches 10 likes (after the reply; never blocks it)
    if (isLiked && confession.likes >= 10) {
      require("../services/confessionMilestones").maybeCelebrateTenLikes(confession._id).catch((e) => console.warn("[confession-milestone]", e.message));
    }
  } catch (err) {
    console.error("Like Confession Error:", err);
    res.status(500).json({ error: "Error updating like" });
  }
});

// FIXED: Add Comment to Confession
router.post('/confessions/comment/:id', auth, limitIfSafety('confession_comment'), async (req, res) => {
  try {
    const { text, parentComment, mentions } = req.body;

    if (!text || !text.trim()) {
      return res.status(400).json({ error: "Comment cannot be empty" });
    }

    if (isGuestReq(req)) {
      return res.status(401).json({ error: "Sign in to comment" });
    }

    const confession = await Confession.findById(req.params.id);
    if (!confession) {
      return res.status(404).json({ error: "Confession not found" });
    }
    if (!canAccessConfession(req, confession)) {
      return res.status(404).json({ error: "Confession not found" });
    }

    // confession safety (plan P4-1): as for posts, by the admin mode (enforce / observe / off) and the flag
    const safetyMode = (await safetySettings.get()).mode;
    let commentStatus = null;
    if (safetyMode === 'enforce' && safetyOn(req)) {
      const meDoc = await User.findById(req.user._id).select('confessionBanUntil').lean();
      const banned = confessionStrikes.bannedUntil(meDoc);
      if (banned) return banReply(res, banned);
      const result = await confessionCheck.check({ text: text.trim(), universityId: confession.university });
      if (result.verdict === 'edit') {
        const blocked = await confessionStrikes.noteBlocked(req.user._id, { reason: result.reasons.map((r) => r.code).join(', '), content: text });
        alertIfSevere(result, req.user._id, text, String(confession._id));
        return needsEditReply(res, result, blocked);
      }
      commentStatus = result.verdict === 'ok' ? 'live' : 'pending';
      if (result.verdict === 'selfharm') {
        setImmediate(() => safetyAlerts.send('self_harm', { userId: req.user._id, reason: 'self-harm signal in a confession comment (held, no strike)', content: text, contentId: String(confession._id), withActions: false }));
      }
    }

    // Validate parentComment
    let validParentId = null;
    if (parentComment) {
      const parentExists = confession.comments.some(
        c => c._id.toString() === parentComment.toString()
      );
      if (parentExists) validParentId = parentComment;
    }

    // Validate mentions (only keep real users, exclude self)
    let validMentions = [];
    if (Array.isArray(mentions) && mentions.length > 0) {
      const uniqueIds = [...new Set(mentions.map(m => m.toString()))];
      const userQuery = { _id: { $in: uniqueIds } };
      // Campus post: only students of that campus can be mentioned
      // (others would get a notification for a post they can't open)
      if (confession.visibility === 'campus') userQuery.university = confession.university;
      const existingUsers = await User.find(userQuery).select('_id');
      validMentions = existingUsers
        .map(u => u._id)
        .filter(id => id.toString() !== req.user._id.toString());
    }

    const newComment = {
      user: req.user._id,
      text: text.trim(),
      parentComment: validParentId,
      mentions: validMentions,
      createdAt: new Date(),
      ...(commentStatus ? { status: commentStatus } : {}),
    };

    confession.comments.push(newComment);
    await confession.save();
    if (safetyMode === 'observe') {
      const saved = confession.comments[confession.comments.length - 1];
      setImmediate(() => safetyObserve.observePost({ kind: 'comment', text: text.trim(), universityId: confession.university, userId: req.user._id, confessionId: confession._id, commentId: saved?._id }));
    }

    const updatedConfession = await Confession.findById(req.params.id)
      .populate('comments.user', 'name profileImage')
      .lean();

    // ✅ Sanitize comments for response
    const sanitizedComments = (updatedConfession.comments || []).filter((c) => commentVisible(c, myIdOf(req))).map(comment => {
      const commentUserId = comment.user?._id?.toString();
      const currentUserId = req.user._id.toString();
      const isMyComment = commentUserId === currentUserId;

      return {
        _id: comment._id,
        text: comment.text,
        parentComment: comment.parentComment || null,
        createdAt: comment.createdAt,
        user: isMyComment && comment.user ? {
          _id: comment.user._id,
          name: comment.user.name,
          profileImage: comment.user.profileImage,
        } : null,
        isMyComment,
        ...(isMyComment && comment.status && comment.status !== 'live' ? { status: comment.status } : {}),
      };
    });

    // ✅ Send MENTION notifications (only for mentions — no auto-reply notify, since anonymous)
    const previewText = text.length > 30 ? text.substring(0, 30) + "..." : text;
    const held = commentStatus === 'pending';
    // P4b (confessionFollow): followers hear about a live reply (not the one who wrote it); held replies: nobody
    if (!held) confessionFollows.notifyReplyLater({ confessionId: confession._id, commenterId: req.user._id }); // after the response; tracked (settle) for tests
    // held comments notify nobody. Confessions are anonymous, so the mention never names the commenter, for everyone
    // (owner, P4-1 follow-up): anonymous text, and the sender is a fixed id that matches no account (the app then shows
    // "Someone" and opens no profile).
    if (validMentions.length > 0 && !held) {
      for (const mentionedId of validMentions) {
        try {
          const n = await createNotification(
            mentionedId,
            ANON_CONFESSION_SENDER,
            'mention',
            `someone mentioned you in a confession: "${previewText}"`,
            null // No postId since it's a confession
          );
          // fix/social-notifications: the confession to open from the Social notifications screen
          if (n) {
            n.metadata = { ...(n.metadata || {}), confessionId: String(confession._id) };
            n.markModified?.('metadata');
            await n.save();
          }
        } catch (notifErr) {
          console.error("Mention notification error:", notifErr);
        }
      }
    }
if (!held) setImmediate(async () => {
      try {
        const r = await awardDaily(req.userId, 'daily_comment');
        if (r.awarded) {
          console.log(`[daily] confession-comment +${r.points} → user ${req.userId}`);
        }
      } catch (e) {
        console.error('[daily] confession-comment award failed:', e.message);
      }
    });
    res.status(200).json({
      success: true,
      _id: updatedConfession._id,
      comments: sanitizedComments,
      newCommentId: updatedConfession.comments[updatedConfession.comments.length - 1]._id,
      ...(held ? { held: true, status: 'pending', message: "your comment is under review. it'll show once it's checked." } : {}),
    });
  } catch (err) {
    console.error("Comment Confession Error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// FIXED: Delete Confession Comment
// FIXED: Delete Confession Comment (with cascade delete of replies)
router.delete('/confessions/comment/:postId/:commentId', auth, async (req, res) => {
  try {
    const confession = await Confession.findById(req.params.postId);
    if (!confession) {
      return res.status(404).json({ error: "Confession not found" });
    }
    if (!canAccessConfession(req, confession)) {
      return res.status(404).json({ error: "Confession not found" });
    }

    const comment = confession.comments.find(
      c => c._id.toString() === req.params.commentId
    );

    if (!comment) {
      return res.status(404).json({ error: "Comment not found" });
    }

    if (comment.user.toString() !== req.user._id.toString()) {
      return res.status(403).json({ error: "You can only delete your own comments" });
    }

    // ✅ Cascade: also delete all replies to this comment
    confession.comments = confession.comments.filter(c => {
      const isTarget = c._id.toString() === req.params.commentId;
      const isReplyToTarget = c.parentComment && 
        c.parentComment.toString() === req.params.commentId;
      return !isTarget && !isReplyToTarget;
    });

    await confession.save();

    const updatedConfession = await Confession.findById(req.params.postId)
      .populate('comments.user', 'name profileImage')
      .lean();

    // Sanitize
    const sanitizedComments = (updatedConfession.comments || []).filter((c) => commentVisible(c, myIdOf(req))).map(c => {
      const commentUserId = c.user?._id?.toString();
      const currentUserId = req.user._id.toString();
      const isMyComment = commentUserId === currentUserId;

      return {
        _id: c._id,
        text: c.text,
        parentComment: c.parentComment || null,
        createdAt: c.createdAt,
        user: isMyComment && c.user ? {
          _id: c.user._id,
          name: c.user.name,
          profileImage: c.user.profileImage,
        } : null,
        isMyComment,
      };
    });

    res.status(200).json({
      success: true,
      message: "Comment and its replies deleted",
      comments: sanitizedComments,
    });
  } catch (err) {
    console.error("Delete Confession Comment Error:", err);
    res.status(500).json({ error: "Server error" });
  }
});


// FIXED: Get Confessions Feed
// FIXED: Get Confessions Feed
router.get('/confessions/feed', auth, async (req, res) => {
  try {
    // scope: 'all' (public from every campus) | 'campus' (everything from my
    // university). No scope = old app builds: public + my campus's posts.
    const { scope } = req.query;
    const myUni = isGuestReq(req) ? null : req.user?.university || null;
    const currentUserId = isGuestReq(req) ? '' : req.user?._id?.toString?.() || '';
    let filter;

    if (isAdminUser(req)) {
      filter = {};
    } else if (scope === 'campus') {
      if (!myUni) return res.status(200).json([]); // app shows "add your university"
      filter = { university: myUni };
    } else if (scope === 'all') {
      filter = { visibility: { $ne: 'campus' } };
    } else {
      filter = myUni
        ? { $or: [{ visibility: { $ne: 'campus' } }, { university: myUni }] }
        : { visibility: { $ne: 'campus' } };
    }

    // Optional paging (new builds): ?limit=1..50 and ?before=<createdAt of the last one>.
    // Without them the whole feed, as old builds expect.
    const limit = Math.min(50, parseInt(req.query.limit, 10) || 0);
    const before = req.query.before ? new Date(String(req.query.before)) : null;
    if (before && !Number.isNaN(before.getTime())) {
      filter = { $and: [filter, { createdAt: { $lt: before } }] };
    }

    // plan P4-1: only live confessions (no status = live), plus the viewer's own held ones ("under review"); admins
    // too (held / hidden ones are on the admin Safety page). Muted authors are left out for a viewer with the flag on.
    filter = { $and: [filter, viewFilter(currentUserId)] };
    if (safetyOn(req)) {
      const meDoc = await User.findById(currentUserId).select('+mutedConfessionAuthors').lean();
      const muted = (meDoc?.mutedConfessionAuthors || []).map(String);
      if (muted.length) filter.$and.push({ authorId: { $nin: muted } });
    }
    // feat/account-suspension: suspended authors' confessions are left out
    const hiddenConfessors = await require("../services/suspension").ownerNin("authorId");
    if (hiddenConfessors.authorId) filter.$and.push(hiddenConfessors);
    { const campusNin = require("../services/universityRules").nin("social", "authorId", req.userId); if (campusNin.authorId) filter.$and.push(campusNin); } // feat/university-rules

    // Ranked feed choices are available independently of the composer and card rollout.
    const v2 = v2On(req);
    const sort = req.query.sort;
    const ranked = sort === 'hot' || sort === 'top';
    if (v2 && typeof req.query.tag === 'string' && safetySettings.TAG_ID.test(req.query.tag)) filter.$and.push({ tag: req.query.tag });
    if (ranked) filter.$and.push({ createdAt: { $gte: new Date(Date.now() - (sort === 'hot' ? 14 : 7) * 864e5) } });
    // P4b: ?saved=1 → only the confessions this student saved (still live and visible to them)
    const SavedItem = require('../models/SavedItem');
    if (req.query.saved === '1') {
      const savedIds = currentUserId
        ? (await SavedItem.find({ user: currentUserId, kind: 'confession' }).select('refId').lean()).map((x) => x.refId)
        : [];
      filter.$and.push({ _id: { $in: savedIds } });
    }

    // fix/meta-health (speed): comment authors are no longer populated. The feed only ever shows the viewer's OWN
    // comments with a name (everyone else's are anonymous), so one small lookup of the viewer replaces loading every
    // comment author on the page (the unpaged feed old builds ask for loaded them all)
    let query = Confession.find(filter)
      .sort({ createdAt: -1 })
      .populate('university', 'name')
      .lean();
    // +authorId only to decide whether a handle may show (owner: off = anon.); removed from every row below
    if (v2) query = query.select(subOn(req, 'confessionPolls') ? '+meTooBy +pollVoters +authorId' : '+meTooBy +authorId');
    if (ranked) query = query.limit(500); // the candidates of the last 14 / 7 days, ranked below
    else if (limit > 0) query = query.limit(limit);
    let confessions = await query;
    if (ranked) {
      const now = Date.now();
      const scored = confessions.map((c) => ({ c, s: sort === 'hot' ? hotScore(c, now) : engagement(c) }));
      scored.sort((a, b) => b.s - a.s || new Date(b.c.createdAt) - new Date(a.c.createdAt));
      const size = limit > 0 ? limit : 20;
      const page = Math.max(0, Math.min(100, parseInt(req.query.page, 10) || 0));
      confessions = scored.slice(page * size, page * size + size).map((x) => x.c);
    }

    // P4b: which of these I follow and saved (only with the flags)
    const pollsOn = v2 && subOn(req, 'confessionPolls');
    const followOn = v2 && subOn(req, 'confessionFollow');
    // owner (25 Nov 2026): a handle with a word the admin blocked later shows as "anon." (no app update)
    const blockedHandleWords = v2 ? ((await safetySettings.get()).blockedHandleWords || []) : [];
    const pageIds = confessions.map((c) => c._id);
    const followed = followOn ? await confessionFollows.followingSet(currentUserId, pageIds) : new Set();
    // P4c: which may be shared as a card (public, live, no open report on it)
    const shareOn = v2 && subOn(req, 'confessionShare');
    const reportedSet = shareOn ? await require('../services/confessionShare').openReports(pageIds) : new Set();
    // r7 (confessionsVoting): my own vote on each (never anyone else's, never a count)
    const votingOn = v2 && subOn(req, 'confessionsVoting');
    const myVotes = votingOn ? await require('../services/confessionVotes').myVotes(currentUserId, pageIds) : new Map();
    const savedSet = v2 ? new Set((await SavedItem.find({ user: currentUserId, kind: 'confession', refId: { $in: pageIds } }).select('refId').lean()).map((x) => String(x.refId))) : new Set();
    // the viewer's own name and picture, only when the page has a comment of theirs (the only names this feed shows)
    const hasMine = !!currentUserId && confessions.some((c) => (c.comments || []).some((cm) => String(cm.user || '') === currentUserId));
    const me = hasMine ? await User.findById(currentUserId).select('name profileImage').lean() : null;

    const formattedConfessions = confessions.map(confession => {
      // Hide user identity of OTHER users' comments
      const sanitizedComments = (confession.comments || []).filter((c) => commentVisible(c, currentUserId)).map(comment => {
        const commentUserId = comment.user ? String(comment.user._id || comment.user) : undefined;
        const isMyComment = !!currentUserId && commentUserId === currentUserId;

        return {
          _id: comment._id,
          text: comment.text,
          parentComment: comment.parentComment || null,
          createdAt: comment.createdAt,
          // (the same shape as before: my own comment with my name and picture; a deleted account's comment: null)
          user: isMyComment && me ? {
            _id: me._id,
            name: me.name,
            profileImage: me.profileImage,
          } : null,
          isMyComment,
          // my own held comment: "under review" (plan P4-1)
          ...(isMyComment && comment.status && comment.status !== 'live' ? { status: comment.status } : {}),
        };
      });

      // P4a: the v2 fields only for a viewer with confessionsV2 (others: exactly the old shape)
      const v2Fields = v2
        ? {
          meTooCount: Math.max(0, Number(confession.meTooCount) || 0), meTooByCurrentUser: !!currentUserId && (confession.meTooBy || []).some((x) => String(x) === currentUserId),
          poll: pollsOn ? confessionPolls.view(confession.poll, confession.pollVoters, currentUserId) : undefined,
          ...(followOn ? { following: followed.has(String(confession._id)) } : {}),
          saved: savedSet.has(String(confession._id)),
          // (not on my own confession: no myVote, so the app shows no arrows there)
          ...(votingOn && String(confession.authorId || '') !== String(currentUserId || '') ? { myVote: myVotes.get(String(confession._id)) || null } : {}),
          ...(shareOn ? { shareable: confession.visibility !== 'campus' && (!confession.status || confession.status === 'live') && !reportedSet.has(String(confession._id)) } : {}),
          // a handle shows only while its author has confessionHandles and it has no blocked word (owner); never the author
          ...(confession.handle && (confessionHandles.hasBlockedWord(confession.handle, blockedHandleWords) || !confessionHandles.enabled(confession.authorId)) ? { handle: undefined, handleVerified: undefined } : {}),
          authorId: undefined,
        }
        : Object.fromEntries(V2_FIELDS.map((k) => [k, undefined]));
      return {
        ...confession,
        ...v2Fields,
        meTooBy: undefined,
        pollVoters: undefined,
        sharedBy: undefined,
        authorId: undefined,
        reportedBy: undefined,
        statusReason: undefined,
        likedBy: undefined, // other students' ids; the app reads likedByCurrentUser
        // same shape as before (id); the name goes in campusName
        university: confession.university?._id || confession.university || null,
        campusName: confession.university?.name || null,
        visibility: confession.visibility || 'public',
        comments: sanitizedComments,
        authorName: "Anonymous",
        authorAvatar: null,
        likedByCurrentUser: !!currentUserId && (confession.likedBy?.some(id =>
          id && id.toString() === currentUserId
        ) || false),
      };
    });

    // Plain array (old app builds check Array.isArray)
    res.status(200).json(formattedConfessions);
  } catch (err) {
    console.error("Confessions Feed Error:", err);
    res.status(500).json({ error: "Could not fetch confessions." });
  }
});


// FIXED: Create Confession
router.post('/confessions/create', auth, limitIfSafety('confession_post'), async (req, res) => {
  try {
    const { text, image, visibility } = req.body;
    // Old app builds send nothing → public
    const vis = visibility === 'campus' ? 'campus' : 'public';

    if (!text && !image) {
      return res.status(400).json({ error: "Confession cannot be empty." });
    }
    // P4a (owner, for everyone): at most 1,000 characters (the app's limit; the new composer stops at 500), and an image
    // only from our Cloudinary account (what the app uploads; services/confessionImages.isOurImage)
    if (typeof text === 'string' && text.length > 1000) {
      return res.status(400).json({ error: "keep your confession under 1,000 characters.", code: 'TOO_LONG' });
    }
    if (text != null && typeof text !== 'string') return res.status(400).json({ error: "Confession cannot be empty." });
    if (image && !confessionImages.isOurImage(image)) {
      return res.status(400).json({ error: "that image can't be used. pick it again in the app.", code: 'BAD_IMAGE' });
    }
    if (isGuestReq(req)) {
      return res.status(401).json({ error: "Sign in to post a confession." });
    }

    // P4b (confessionsV2 + confessionPolls): a poll of 2-4 options; it needs the question (the text)
    let pollIn = null;
    if (req.body.poll != null && v2On(req) && subOn(req, 'confessionPolls')) {
      const p = confessionPolls.cleanPoll(req.body.poll);
      if (p.error) return res.status(400).json({ error: p.error.message, code: p.error.code });
      if (!String(text || '').trim()) return res.status(400).json({ error: "add your question above the poll.", code: 'BAD_POLL' });
      pollIn = p.poll;
    }
    const checkedText = pollIn ? [text || '', ...pollIn.options].join('\n') : (text || '');
    const currentUser = await User.findById(req.user._id).populate('university');
    
    if (!currentUser) {
      return res.status(404).json({ error: "User not found" });
    }
    // every confession belongs to a university (the schema requires it): without one the save
    // failed with a 500. Now a clear 400, for public and campus posts alike.
    if (!currentUser.university) {
      return res.status(400).json({ error: "add your university in your profile to post confessions" });
    }

    // confession safety (plan P4-1). Admin mode "enforce" (default): ban, then the pre-post check, for accounts with the
    // confessionSafety flag. "observe": every post is checked after it's saved and the decision logged, nothing acts.
    // "off", or the flag off: as before.
    const safetyMode = (await safetySettings.get()).mode;
    let safety = null; // { status, statusReason, support }
    if (safetyMode === 'enforce' && safetyOn(req)) {
      const banned = confessionStrikes.bannedUntil(currentUser);
      if (banned) return banReply(res, banned);
      const result = await confessionCheck.check({ text: checkedText, image: image || '', universityId: currentUser.university?._id });
      if (result.verdict === 'edit') {
        const blocked = await confessionStrikes.noteBlocked(req.user._id, { reason: result.reasons.map((r) => r.code).join(', '), content: text });
        alertIfSevere(result, req.user._id, text, '');
        // the app uploaded the image before posting: it's not used now (P4-1 follow-up)
        if (image) setImmediate(() => confessionImages.deleteImage(image, 'post blocked at the pre-check'));
        return needsEditReply(res, result, blocked);
      }
      if (result.verdict === 'hold' || result.verdict === 'selfharm') {
        safety = { status: 'pending', statusReason: result.verdict === 'selfharm' ? 'self_harm_signal' : 'check_unavailable', selfHarm: result.verdict === 'selfharm' };
      } else {
        safety = { status: 'live' };
      }
    }

    // P4a (confessionsV2): one of the admin's visible tags, a Dot mood, and "post as @handle" (only once the owner
    // approved the handle words; otherwise anon. as today). Anything else is ignored, never a failed post.
    const v2Extras = {};
    if (v2On(req)) {
      const visibleTags = (await safetySettings.get()).tags.filter((t) => !t.hidden).map((t) => t.id);
      if (typeof req.body.tag === 'string' && visibleTags.includes(req.body.tag)) v2Extras.tag = req.body.tag;
      if (CONFESSION_MOODS.includes(req.body.mood)) v2Extras.mood = req.body.mood;
      if (req.body.postAs === 'handle') {
        const choice = req.body.customHandle === undefined
          ? { handle: await confessionHandles.ensureHandle(req.user._id) }
          : await confessionHandles.customizeHandle(req.user._id, req.body.customHandle);
        if (choice.error) return res.status(422).json({ code: 'INVALID_CONFESSION_HANDLE', error: choice.error });
        const { handle } = choice;
        if (handle) { v2Extras.handle = handle; if (currentUser.status === 'Verified') v2Extras.handleVerified = true; }
      }
    }

    if (pollIn) v2Extras.poll = pollIn;
    const confession = new Confession({
      ...v2Extras,
      authorId: req.user._id,
      text: text || "",
      image: image || "",
      university: currentUser.university?._id || null,
      location: currentUser.university?.name || "Karachi Campus",
      visibility: vis,
      likes: 0,
      likedBy: [],
      comments: [],
      ...(safety ? { status: safety.status, statusAt: new Date(), ...(safety.statusReason ? { statusReason: safety.statusReason } : {}) } : {}),
    });

    await confession.save();
    if (v2On(req) && subOn(req, 'confessionFollow')) {
      confessionFollows.setFollow(req.user._id, confession._id, true, { author: true }).catch((e) => console.warn('[confession-follow] author follow failed:', e.message));
    }

    // observe mode: check in the background and log what would have happened (nothing acts)
    if (safetyMode === 'observe') {
      setImmediate(() => safetyObserve.observePost({ kind: 'confession', text: checkedText, image: image || '', universityId: currentUser.university?._id, userId: req.user._id, confessionId: confession._id }));
    }

    // held ("under review"): no push, no points, nothing public. Self-harm: support for the author, e-mail to admins.
    if (safety && safety.status === 'pending') {
      if (safety.selfHarm) {
        setImmediate(() => safetyAlerts.send('self_harm', { userId: req.user._id, reason: 'self-harm signal in a new confession (held, no strike)', content: text, contentId: String(confession._id), withActions: false }));
      }
      const msg = safety.selfHarm
        ? "your post is held for now. you're not alone: if you're going through something hard, talk to someone today."
        : "your confession is under review. it'll show once it's checked.";
      return res.status(201).json({
        message: msg,
        held: true,
        status: 'pending',
        ...(safety.selfHarm ? { support: { helplines: (await safetySettings.get()).helplines } } : {}),
        confession: {
          _id: confession._id, text: confession.text, image: confession.image, university: confession.university,
          location: confession.location, campusName: currentUser.university?.name || null, visibility: confession.visibility,
          likes: confession.likes, likedBy: confession.likedBy, comments: confession.comments, createdAt: confession.createdAt, status: 'pending', ...v2Extras,
        },
      });
    }

    // push to students of the author's university only, in the background
    // (no text, author or university in the push; services/socialPush.js)
    setImmediate(() => {
      socialPush
        .enqueue('confession', { id: confession._id, authorId: req.user._id, universityId: confession.university })
        .catch((e) => console.warn('[socialPush] confession not queued:', e.message));
    });
    try {
  await track(req.user._id, 'social_posted', {
    meta: { confessionId: confession._id.toString() },
    dedupeKey: `confession:${req.user._id}:${confession._id}`,
  });
} catch (e) {
  console.error('[engagement] confession hook failed:', e.message);
}
// 🆕 Daily engagement points
    setImmediate(async () => {
      try {
        const r = await awardDaily(req.userId, 'daily_confession');
        if (r.awarded) {
          console.log(`[daily] confession +${r.points} → user ${req.userId}`);
        }
      } catch (e) {
        console.error('[daily] confession award failed:', e.message);
      }
    });
    res.status(201).json({ 
      message: "Confession posted anonymously",
      confession: {
        _id: confession._id,
        text: confession.text,
        image: confession.image,
        university: confession.university,
        location: confession.location,
        campusName: currentUser.university?.name || null,
        visibility: confession.visibility,
        likes: confession.likes,
        likedBy: confession.likedBy,
        comments: confession.comments,
        createdAt: confession.createdAt,
        ...v2Extras,
      }
    });
  } catch (err) {
    console.error("Create Confession Error:", err);
    res.status(500).json({ error: "Failed to post confession." });
  }
});
// ==================== STORIES ROUTES ====================
const canViewStories = async (viewerId, targetId) => {
  if (viewerId === targetId) return true;
  
  const viewer = await User.findById(viewerId).select('connections sentRequests receivedRequests');
  const target = await User.findById(targetId).select('connections sentRequests receivedRequests');
  
  if (!viewer || !target) return false;
  
  const isConnected = viewer.connections.includes(targetId) && target.connections.includes(viewerId);
  if (isConnected) return true;
  
  const hasViewerSentRequest = viewer.sentRequests.includes(targetId);
  if (hasViewerSentRequest) return true;
  
  const hasViewerReceivedRequest = viewer.receivedRequests.includes(targetId);
  if (hasViewerReceivedRequest) return true;
  
  return false;
};

// 1. UPLOAD STORY
router.post('/stories/upload', auth, async (req, res) => {
  try {
    const { image, caption } = req.body;
    
    if (!image) {
      return res.status(400).json({ error: "No image provided" });
    }

    const currentUser = await User.findById(req.user._id).select('name profileImage');
    
    if (!currentUser) {
      return res.status(404).json({ error: "User not found" });
    }

    const newStory = new Story({
      author: req.user._id,
      image: image,
      caption: caption || "",
      likes: [],
      comments: [],
      seenBy: [],
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000)
    });

    await newStory.save();
    
    const populatedStory = await Story.findById(newStory._id)
      .populate('author', 'name profileImage');
    
    res.status(201).json({
      success: true,
      story: populatedStory
    });
  } catch (err) {
    console.error("[Upload Story Error]:", err.message);
    res.status(500).json({ error: "Server Error during upload" });
  }
});

// 2. GET ALL STORIES
router.get('/stories', auth, async (req, res) => {
  try {
    const currentUserId = req.user._id;
    
    const activeStories = await Story.find({ 
      expiresAt: { $gt: new Date() } 
    })
    .populate('author', 'name profileImage')
    .sort({ createdAt: -1 });

    const filteredStories = [];
    
    for (const story of activeStories) {
      if (!story.author) continue;
      
      const storyAuthorId = story.author._id.toString();
      if (require("../services/universityRules").hiddenFrom("social", storyAuthorId, currentUserId)) continue; // feat/university-rules
      const canView = await canViewStories(currentUserId, storyAuthorId);
      
      if (canView) {
        const storyObj = story.toObject();
        storyObj.hasViewed = story.seenBy.some(id => id.toString() === currentUserId.toString());
        storyObj.viewCount = story.seenBy.length;
        filteredStories.push(storyObj);
      }
    }
    
    res.json(filteredStories);
  } catch (err) {
    console.error("[Fetch Stories Error]:", err.message);
    res.status(500).json({ error: "Server Error fetching stories" });
  }
});

// 3. MARK STORY AS SEEN
router.put('/stories/seen/:id', auth, async (req, res) => {
  try {
    const story = await Story.findById(req.params.id);
    if (!story) {
      return res.status(404).json({ error: "Story not found" });
    }

    const currentUserId = req.user._id;
    const storyAuthorId = story.author.toString();
    
    const canView = await canViewStories(currentUserId, storyAuthorId);
    if (!canView) {
      return res.status(403).json({ error: "You cannot view this story" });
    }

    let isNewView = false;
    if (!story.seenBy.includes(currentUserId)) {
      story.seenBy.push(currentUserId);
      isNewView = true;
      await story.save();
    }
    
    const populatedStory = await Story.findById(story._id)
      .populate('seenBy', 'name profileImage')
      .populate('author', 'name profileImage');
    
    res.json({
      success: true,
      seenBy: populatedStory.seenBy,
      viewCount: populatedStory.seenBy.length,
      hasViewed: true,
      isNewView
    });
  } catch (err) {
    console.error("[Seen Story Error]:", err.message);
    res.status(500).json({ error: "Server Error" });
  }
});

// 4. GET STORY VIEWERS
router.get('/stories/views/:id', auth, async (req, res) => {
  try {
    const story = await Story.findById(req.params.id)
      .populate('seenBy', 'name profileImage');
    
    if (!story) {
      return res.status(404).json({ error: "Story not found" });
    }
    
    const isAuthor = story.author.toString() === req.user._id.toString();
    
    if (!isAuthor) {
      return res.status(403).json({ error: "Only the story author can view viewers" });
    }
    
    res.json({
      success: true,
      viewCount: story.seenBy.length,
      viewers: story.seenBy,
      isAuthor: true
    });
  } catch (err) {
    console.error("[Viewers Error]:", err.message);
    res.status(500).json({ error: "Server Error" });
  }
});

// 5. LIKE/UNLIKE STORY
router.put('/stories/like/:id', auth, async (req, res) => {
  try {
    const story = await Story.findById(req.params.id);
    if (!story) {
      return res.status(404).json({ error: "Story not found" });
    }

    const currentUserId = req.user._id;
    const storyAuthorId = story.author.toString();
    
    const canView = await canViewStories(currentUserId, storyAuthorId);
    if (!canView) {
      return res.status(403).json({ error: "You cannot interact with this story" });
    }

    const userId = currentUserId.toString();
    const isLiked = story.likes.some(id => id.toString() === userId);
    
    if (isLiked) {
      story.likes = story.likes.filter(id => id.toString() !== userId);
    } else {
      story.likes.push(currentUserId);
    }
    
    await story.save();
    
    const populatedStory = await Story.findById(story._id)
      .populate('likes', 'name profileImage');
    
    res.json({ 
      success: true,
      likes: populatedStory.likes,
      likeCount: populatedStory.likes.length,
      isLiked: !isLiked
    });
  } catch (err) {
    console.error("[Like Story Error]:", err.message);
    res.status(500).json({ error: "Server Error liking story" });
  }
});

// 6. ADD COMMENT TO STORY
router.post('/stories/comment/:id', auth, async (req, res) => {
  try {
    const story = await Story.findById(req.params.id);
    if (!story) {
      return res.status(404).json({ error: "Story not found" });
    }

    const { text } = req.body;
    if (!text || !text.trim()) {
      return res.status(400).json({ error: "Comment cannot be empty" });
    }

    const currentUserId = req.user._id;
    const storyAuthorId = story.author.toString();
    
    const canView = await canViewStories(currentUserId, storyAuthorId);
    if (!canView) {
      return res.status(403).json({ error: "You cannot interact with this story" });
    }

    const newComment = {
      user: currentUserId,
      text: text.trim(),
      createdAt: new Date()
    };

    story.comments.unshift(newComment);
    await story.save();

    const populatedStory = await Story.findById(story._id)
      .populate('comments.user', 'name profileImage');
    
    res.json({
      success: true,
      comments: populatedStory.comments
    });
  } catch (err) {
    console.error("[Comment Story Error]:", err.message);
    res.status(500).json({ error: "Server Error" });
  }
});

// 7. DELETE STORY
router.delete('/stories/:id', auth, async (req, res) => {
  try {
    const story = await Story.findById(req.params.id);
    if (!story) {
      return res.status(404).json({ error: "Story not found" });
    }
    
    if (story.author.toString() !== req.user._id.toString()) {
      return res.status(403).json({ error: "You can only delete your own stories" });
    }

    await story.deleteOne();
    res.json({ 
      success: true, 
      message: "Story deleted successfully" 
    });
  } catch (err) {
    console.error("[Delete Story Error]:", err.message);
    res.status(500).json({ error: "Server Error deleting story" });
  }
});

// 8. CHECK STORY VISIBILITY STATUS
router.get('/stories/visibility-status/:targetUserId', auth, async (req, res) => {
  try {
    const currentUserId = req.user._id;
    const targetUserId = req.params.targetUserId;
    
    const currentUser = await User.findById(currentUserId)
      .select('connections sentRequests receivedRequests');
    const targetUser = await User.findById(targetUserId)
      .select('connections sentRequests receivedRequests');
    
    let canViewStories = false;
    let relationshipStatus = 'none';
    let message = '';
    
    if (currentUserId.toString() === targetUserId) {
      canViewStories = true;
      relationshipStatus = 'self';
      message = 'This is your own profile';
    }
    else if (currentUser.connections.includes(targetUserId) && targetUser.connections.includes(currentUserId)) {
      canViewStories = true;
      relationshipStatus = 'connected';
      message = 'You are connected';
    }
    else if (currentUser.sentRequests.includes(targetUserId)) {
      canViewStories = true;
      relationshipStatus = 'pending_sent';
      message = 'Request sent - you can view their stories';
    }
    else if (currentUser.receivedRequests.includes(targetUserId)) {
      canViewStories = true;
      relationshipStatus = 'pending_received';
      message = 'Request received - you can view their stories';
    }
    else {
      canViewStories = false;
      relationshipStatus = 'none';
      message = 'Send a connection request to view their stories';
    }
    
    res.json({ 
      canViewStories, 
      relationshipStatus, 
      message 
    });
  } catch (err) {
    console.error("[Visibility Check Error]:", err.message);
    res.status(500).json({ error: "Server Error" });
  }
});

// -------------------- USER & CONNECTIONS --------------------
// -------------------- USER SEARCH (STUDENTS ONLY) - FIXED NULL SAFETY --------------------
router.get('/users/search', async (req, res) => {
  try {
    const { q, page = 1, limit = 20 } = req.query;
    
    if (!q || q.trim().length < 2) {
      return res.json({ users: [], hasMore: false, total: 0 });
    }

    const searchRegex = new RegExp(q.trim(), 'i');
    const skip = (parseInt(page) - 1) * parseInt(limit);
    
    // Build query - only students
    const query = {
      $or: [
        { name: searchRegex },
        { headline: searchRegex },
        { 'university.name': searchRegex }
      ],
      role: 'student'
    };

    // If authenticated, exclude current user and blocked users
    if (req.user && req.user._id) {
      query._id = { $ne: req.user._id };
      
      // Get blocked users
      try {
        const blockedUsers = await BlockedUser.find({ userId: req.user._id })
          .select('blockedUserId');
        const blockedUserIds = blockedUsers
          .map(b => b.blockedUserId ? b.blockedUserId.toString() : null)
          .filter(id => id !== null);
        
        if (blockedUserIds.length > 0) {
          query._id = { $ne: req.user._id, $nin: blockedUserIds };
        }
      } catch (err) {
        console.error("Error fetching blocked users:", err);
        // Continue without blocking
      }
    }

    // feat/account-suspension: suspended accounts don't show in search
    const hiddenUsers = await require("../services/suspension").ownerNin("_id");
    if (hiddenUsers._id) query.$and = [...(query.$and || []), hiddenUsers];
    { const campusNin = require("../services/universityRules").nin("social", "_id", req.userId); if (campusNin._id) query.$and = [...(query.$and || []), campusNin]; } // feat/university-rules

    // Get total count for pagination
    const total = await User.countDocuments(query);
    
    // Fetch users with null-safe operations
    const users = await User.find(query)
      .select('name profileImage headline university followers role connections')
      .populate('university', 'name')
      .skip(skip)
      .limit(parseInt(limit))
      .lean();

    // Get current user's connections for mutual friends (if authenticated)
    let currentConnections = [];
    if (req.user && req.user._id) {
      try {
        const currentUser = await User.findById(req.user._id).select('connections');
        if (currentUser && currentUser.connections) {
          currentConnections = currentUser.connections
            .filter(id => id !== null && id !== undefined)
            .map(id => id.toString());
        }
      } catch (err) {
        console.error("Error fetching current user connections:", err);
      }
    }
    
    // Process users with null safety
    const usersWithMutual = users.map(user => {
      // SAFE: Get user connections with null checks
      let userConnections = [];
      try {
        if (user.connections && Array.isArray(user.connections)) {
          userConnections = user.connections
            .filter(id => id !== null && id !== undefined)
            .map(id => id.toString());
        }
      } catch (err) {
        // If connections fails, use empty array
        userConnections = [];
      }
      
      // Calculate mutual friends safely
      let mutualFriends = 0;
      try {
        if (currentConnections.length > 0 && userConnections.length > 0) {
          mutualFriends = userConnections.filter(id => 
            currentConnections.includes(id)
          ).length;
        }
      } catch (err) {
        mutualFriends = 0;
      }
      
      // SAFE: Remove connections from response
      const { connections, ...userWithoutConnections } = user;
      
      return {
        ...userWithoutConnections,
        mutualFriends: mutualFriends || 0,
        role: user.role || 'student',
        followers: user.followers || 0,
        profileImage: user.profileImage || '',
        headline: user.headline || '',
        university: user.university || null
      };
    });

    const hasMore = total > skip + users.length;

    res.json({
      users: usersWithMutual,
      hasMore: hasMore,
      total: total,
      page: parseInt(page),
      limit: parseInt(limit)
    });

  } catch (err) {
    console.error("[Search Error]:", err.message);
    console.error("[Search Stack]:", err.stack);
    res.status(500).json({ 
      error: "Search failed", 
      details: err.message 
    });
  }
});

// ==================== CONNECTION ROUTES ====================

// 1. Send Connection Request
router.post('/user/connect/:targetId', auth, async (req, res) => {
  try {
    const targetId = req.params.targetId;
    const userId = req.user._id;

    if (targetId === userId.toString()) {
      return res.status(400).json({ error: "Cannot connect with yourself" });
    }

    const targetUser = await User.findById(targetId);
    if (!targetUser) {
      return res.status(404).json({ error: "User not found" });
    }

    const currentUser = await User.findById(userId);

    if (currentUser.connections.includes(targetId)) {
      return res.status(400).json({ error: "Already connected" });
    }

    if (currentUser.sentRequests.includes(targetId)) {
      return res.status(400).json({ error: "Request already sent" });
    }

    if (currentUser.receivedRequests.includes(targetId)) {
      return res.status(400).json({ error: "This user already sent you a request" });
    }

    await User.findByIdAndUpdate(userId, {
      $addToSet: { sentRequests: targetId }
    });

    await User.findByIdAndUpdate(targetId, {
      $addToSet: { receivedRequests: userId }
    });

    await createNotification(
      targetId,
      userId,
      'request',
      `${currentUser.name} wants to connect with you.`,
      null
    );

    const updatedUser = await User.findById(userId)
      .select('-password -email')
      .populate('university', 'name');

    res.json({ 
      success: true, 
      status: "pending",
      message: "Connection request sent successfully",
      user: updatedUser
    });

  } catch (err) {
    console.error("Connect Error:", err.message);
    res.status(500).json({ error: "Server Error" });
  }
});

// 2. Respond to Connection Request
// 2. Respond to Connection Request
router.post('/notifications/respond', auth, async (req, res) => {
  try {
    const { notificationId, action } = req.body;

    if (!notificationId || !action) {
      return res.status(400).json({ error: "Notification ID and action are required" });
    }

    if (!['accepted', 'declined'].includes(action)) {
      return res.status(400).json({ error: "Invalid action. Use 'accepted' or 'declined'" });
    }

    const notification = await Notification.findById(notificationId)
      .populate('sender', 'name profileImage username')
      .populate('recipient', 'name profileImage username');

    if (!notification) {
      return res.status(404).json({ error: "Notification not found" });
    }

    if (notification.recipient._id.toString() !== req.user._id.toString()) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    if (notification.isProcessed) {
      return res.status(400).json({
        error: "This request has already been processed",
        status: notification.status
      });
    }

    if (notification.type !== 'request') {
      return res.status(400).json({ error: "This notification is not a connection request" });
    }

    const senderId = notification.sender._id;
    const recipientId = notification.recipient._id;

    if (action === 'accepted') {
      const recipient = await User.findById(recipientId);
      if (recipient.connections.includes(senderId)) {
        notification.isProcessed = true;
        notification.status = 'accepted';
        await notification.save();
        return res.json({
          success: true,
          message: "Already connected",
          status: 'accepted'
        });
      }

      await User.findByIdAndUpdate(recipientId, {
        $addToSet: { connections: senderId },
        $pull: { receivedRequests: senderId }
      });

      await User.findByIdAndUpdate(senderId, {
        $addToSet: { connections: recipientId },
        $pull: { sentRequests: recipientId }
      });

      notification.status = 'accepted';
      notification.isProcessed = true;
      notification.text = `${notification.recipient.name} accepted your connection request.`;
      notification.type = 'connection_accepted';
      await notification.save();

      await createNotification(
        senderId,
        recipientId,
        'connection_accepted',
        `${notification.recipient.name} accepted your connection request 🎉`,
        null
      );

      const updatedRecipient = await User.findById(recipientId)
        .select('-password -email')
        .populate('university', 'name');
      const updatedSender = await User.findById(senderId)
        .select('-password -email')
        .populate('university', 'name');

      // ✅ Real-time socket emit
      const io = req.app.get('io');
      if (io) {
        io.to(senderId.toString()).emit('connection_accepted', {
          userId: recipientId.toString(),
          user: updatedRecipient,
          notification: notification.toObject(),
        });
        io.to(recipientId.toString()).emit('connection_updated', {
          userId: senderId.toString(),
          user: updatedSender,
        });
      }

      return res.json({
        success: true,
        message: "Connection accepted successfully!",
        status: 'accepted',
        notification: notification,
        recipient: updatedRecipient,
        sender: updatedSender
      });

    } else if (action === 'declined') {
      await User.findByIdAndUpdate(recipientId, {
        $pull: { receivedRequests: senderId }
      });

      await User.findByIdAndUpdate(senderId, {
        $pull: { sentRequests: recipientId }
      });

      notification.status = 'declined';
      notification.isProcessed = true;
      notification.text = `${notification.recipient.name} declined your connection request.`;
      notification.type = 'request_declined';
      await notification.save();

      await createNotification(
        senderId,
        recipientId,
        'request_declined',
        `${notification.recipient.name} declined your connection request.`,
        null
      );

      const io = req.app.get('io');
      if (io) {
        io.to(senderId.toString()).emit('connection_declined', {
          userId: recipientId.toString(),
          notification: notification.toObject(),
        });
      }

      return res.json({
        success: true,
        message: "Request declined.",
        status: 'declined',
        notification: notification
      });
    }

  } catch (err) {
    console.error("Response Error:", err.message);
    res.status(500).json({ error: "Response failed" });
  }
});

// 3. Cancel Sent Request
router.post('/user/cancel-request/:targetId', auth, async (req, res) => {
  try {
    const targetId = req.params.targetId;
    const userId = req.user._id;

    await User.findByIdAndUpdate(userId, {
      $pull: { sentRequests: targetId }
    });

    await User.findByIdAndUpdate(targetId, {
      $pull: { receivedRequests: userId }
    });

    await Notification.findOneAndDelete({
      recipient: targetId,
      sender: userId,
      type: 'request',
      status: 'pending',
      isProcessed: false
    });

    const updatedUser = await User.findById(userId)
      .select('-password -email')
      .populate('university', 'name');

    res.json({ 
      success: true, 
      message: "Request cancelled successfully",
      user: updatedUser
    });

  } catch (err) {
    console.error("Cancel Request Error:", err);
    res.status(500).json({ error: "Failed to cancel request" });
  }
});

// 4. Disconnect User
router.post('/user/disconnect/:targetId', auth, async (req, res) => {
  try {
    const targetId = req.params.targetId;
    const userId = req.user._id;

    await User.findByIdAndUpdate(userId, {
      $pull: { connections: targetId }
    });

    await User.findByIdAndUpdate(targetId, {
      $pull: { connections: userId }
    });

    await User.findByIdAndUpdate(userId, {
      $pull: { sentRequests: targetId, receivedRequests: targetId }
    });

    await User.findByIdAndUpdate(targetId, {
      $pull: { sentRequests: userId, receivedRequests: userId }
    });

    await Notification.deleteMany({
      $or: [
        { recipient: userId, sender: targetId, type: 'request', isProcessed: false },
        { recipient: targetId, sender: userId, type: 'request', isProcessed: false }
      ]
    });

    const updatedUser = await User.findById(userId)
      .select('-password -email')
      .populate('university', 'name');

    res.json({ 
      success: true, 
      status: "disconnected",
      message: "Disconnected successfully",
      user: updatedUser
    });

  } catch (err) {
    console.error("Disconnect Error:", err);
    res.status(500).json({ error: "Failed to disconnect" });
  }
});

// ?types=like,comment  → only these types (used by the SkillShare screen)
// ?category=social     → the Social screen's types (config/notificationCategories.js; fix/social-notifications)
// both → the types in both; neither → null (every type, as before, for older apps); an unknown category → false (400)
const { CATEGORIES: NOTIF_CATEGORIES } = require('../config/notificationCategories');
const typesFilter = (req) => {
  const raw = req.query?.types || req.body?.types;
  const cat = req.query?.category || req.body?.category;
  let list = null;
  if (raw) {
    list = (Array.isArray(raw) ? raw : String(raw).split(','))
      .map((t) => String(t).trim())
      .filter(Boolean);
    if (!list.length) list = null;
  }
  if (cat) {
    const key = String(cat).trim();
    if (!Object.prototype.hasOwnProperty.call(NOTIF_CATEGORIES, key)) return false;
    const allowed = NOTIF_CATEGORIES[key];
    list = list ? list.filter((t) => allowed.includes(t)) : [...allowed];
  }
  return list ? { $in: list } : null;
};
const unknownCategory = (res) => res.status(400).json({ error: 'Unknown notification category' });

// ?before=<createdAt ISO>|<id> of the last item already shown → only older items (newest first, ties by id)
const notifCursor = (raw) => {
  if (!raw) return null;
  const [iso, id] = String(raw).split('|');
  const at = new Date(iso);
  if (!iso || Number.isNaN(at.getTime())) return false;
  if (!id) return { createdAt: { $lt: at } };
  if (!/^[0-9a-fA-F]{24}$/.test(id)) return false;
  return { $or: [{ createdAt: { $lt: at } }, { createdAt: at, _id: { $lt: new mongoose.Types.ObjectId(id) } }] };
};

// 5. Get Notifications (newest first; optional ?category= / ?types=, ?limit=1-100 (default 100), ?before= cursor)
router.get('/notifications', auth, async (req, res) => {
  try {
    const q = { recipient: req.user._id };
    const types = typesFilter(req);
    if (types === false) return unknownCategory(res);
    if (types) q.type = types;
    const cursor = notifCursor(req.query.before);
    if (cursor === false) return res.status(400).json({ error: 'Invalid cursor' });
    if (cursor) Object.assign(q, cursor);
    const limit = Math.max(1, Math.min(100, parseInt(req.query.limit, 10) || 100));

    const notifications = await Notification.find(q)
    .populate('sender', 'name profileImage username')
    .populate('postId', 'content')
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit)
    .lean();

    const transformedNotifications = notifications.map(notification => {
      const notif = { ...notification };
      
      const hasRead = notif.readBy?.some(id => id.toString() === req.user._id.toString());
      notif.isUnread = !hasRead;
      
      if (notif.type === 'request') {
        notif.status = notif.status || 'pending';
        notif.isProcessed = notif.isProcessed || false;
      }
      
      if (notif.type === 'connection_accepted' || notif.type === 'request_declined') {
        notif.isProcessed = true;
        notif.status = notif.type === 'connection_accepted' ? 'accepted' : 'declined';
      }
      
      return notif;
    });

    res.json(transformedNotifications);

  } catch (err) {
    console.error("Fetch Notifications Error:", err.message);
    res.status(500).json({ message: "Server Error" });
  }
});

// 6. Get User's Connections
router.get('/user/connections/:userId', auth, async (req, res) => {
  try {
    const user = await User.findById(req.params.userId)
      .populate({
        path: 'connections',
        select: 'name profileImage username headline online'
      });
    
    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }
    
    res.json({ 
      connections: user.connections || [],
      count: user.connections?.length || 0
    });

  } catch (err) {
    console.error("Fetch connections error:", err);
    res.status(500).json({ error: "Failed to fetch connections" });
  }
});

// 7. Mark Notification as Read
router.put('/notifications/read/:id', auth, async (req, res) => {
  try {
    const notification = await Notification.findById(req.params.id);
    if (!notification) {
      return res.status(404).json({ error: "Notification not found" });
    }

    if (notification.recipient.toString() !== req.user._id.toString()) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    if (!notification.readBy.includes(req.user._id)) {
      notification.readBy.push(req.user._id);
      await notification.save();
    }

    res.json({ success: true });

  } catch (err) {
    console.error("Mark read error:", err);
    res.status(500).json({ error: "Error updating" });
  }
});

// 8. Mark All Notifications as Read
router.put('/notifications/read-all', auth, async (req, res) => {
  try {
    const q = { recipient: req.user._id, readBy: { $ne: req.user._id } };
    const types = typesFilter(req);
    if (types === false) return unknownCategory(res);
    if (types) q.type = types;
    await Notification.updateMany(q, { $addToSet: { readBy: req.user._id } });
    res.json({ success: true });

  } catch (err) {
    console.error("Mark all read error:", err);
    res.status(500).json({ error: "Error updating all" });
  }
});

// 9. Clear All Notifications
router.delete('/notifications/clear-all', auth, async (req, res) => {
  try {
    const userId = req.user._id;
    
    const q = { recipient: userId };
    const types = typesFilter(req);
    if (types === false) return unknownCategory(res);
    if (types) q.type = types;
    const notifications = await Notification.find(q);
    
    const pendingRequests = notifications.filter(
      n => n.type === 'request' && n.status === 'pending' && !n.isProcessed
    );
    
    const result = await Notification.deleteMany({ 
      ...q,
      _id: { $nin: pendingRequests.map(n => n._id) }
    });
    
    res.json({ 
      success: true, 
      message: `${result.deletedCount} notifications cleared successfully`,
      deletedCount: result.deletedCount,
      pendingRequestsCount: pendingRequests.length
    });
  } catch (err) {
    console.error("Clear all error:", err);
    res.status(500).json({ error: "Error clearing notifications" });
  }
});

// 9b. Delete one notification (pending connection requests are kept)
router.delete('/notifications/:id', auth, async (req, res) => {
  try {
    const n = await Notification.findOne({ _id: req.params.id, recipient: req.user._id });
    if (!n) return res.status(404).json({ error: "Notification not found" });
    if (n.type === 'request' && n.status === 'pending' && !n.isProcessed) {
      return res.status(400).json({ error: "Accept or decline this request first" });
    }
    await n.deleteOne();
    res.json({ success: true });
  } catch (err) {
    console.error("Delete notification error:", err.message);
    res.status(500).json({ error: "Error deleting notification" });
  }
});

// 10. Get Unread Notification Count (optional ?category= / ?types=, as the list)
router.get('/notifications/unread-count', auth, async (req, res) => {
  try {
    const q = { recipient: req.user._id, readBy: { $ne: req.user._id } };
    const types = typesFilter(req);
    if (types === false) return unknownCategory(res);
    if (types) q.type = types;
    const count = await Notification.countDocuments(q);
    res.json({ unreadCount: count });

  } catch (err) {
    console.error("Unread count error:", err);
    res.status(500).json({ error: "Error fetching unread count" });
  }
});

// -------------------- MESSAGING --------------------
// -------------------- MESSAGING --------------------
router.get('/inbox', auth, async (req, res) => {
  try {
    // Reject guests — this route requires a real, logged-in user
    if (!req.user || !req.user._id) {
      return res.status(401).json({ error: 'Not authenticated' });
    }

    const userId = req.user._id;   // ✅ always an ObjectId now

    const conversations = await Conversation.find({
      participants: userId,
      isArchived: { $ne: true }
    })
    .populate({
      path: "participants",
      select: "name profileImage headline bio location online"
    })
    .sort({ updatedAt: -1 });

    const enrichedConversations = await Promise.all(conversations.map(async (conv) => {
      const convObj = conv.toObject();

      const unreadCount = await Message.countDocuments({
        conversationId: conv._id,
        sender: { $ne: userId },
        isRead: false
      });

      convObj.unreadCount = unreadCount;

      const lastMsg = await Message.findOne({ conversationId: conv._id })
        .sort({ createdAt: -1 })
        .populate('sender', 'name');

      if (lastMsg) {
        let preview = '';
        if (lastMsg.messageType === 'audio') preview = '🎤 Voice message';
        else if (lastMsg.messageType === 'image') preview = '📷 Photo';
        else if (lastMsg.messageType === 'video') preview = '🎥 Video';
        else if (lastMsg.messageType === 'document') preview = '📎 File';
        else preview = lastMsg.text || 'Message';

        convObj.lastMessage = preview;
        convObj.lastMessageType = lastMsg.messageType;
        convObj.lastMessageSender = lastMsg.sender;
        convObj.lastMessageTime = lastMsg.createdAt;
        convObj.lastMessageDuration = lastMsg.duration || 0;
      } else {
        convObj.lastMessage = '';
        convObj.lastMessageType = 'text';
        convObj.lastMessageSender = null;
        convObj.lastMessageTime = null;
      }

      return convObj;
    }));

    res.json(enrichedConversations);
  } catch (err) {
    console.error("Inbox Error:", err);
    res.status(500).json({ error: "Server Error" });
  }
});

// ==================== MESSAGES ====================
router.get('/messages/:conversationId', auth, async (req, res) => {
  try {
    const { conversationId } = req.params;
    const { limit = 50, before } = req.query;
    
    const conversation = await Conversation.findOne({
      _id: conversationId,
      participants: req.user.id
    });
    
    if (!conversation) {
      return res.status(403).json({ error: "Not authorized to view these messages" });
    }
    
    let query = { conversationId };
    if (before) {
      query.createdAt = { $lt: new Date(before) };
    }
    
    const messages = await Message.find(query)
      .populate('sender', 'name profileImage')
      .sort({ createdAt: -1 })
      .limit(parseInt(limit));
    
    await Message.updateMany(
      {
        conversationId,
        sender: { $ne: req.user.id },
        isRead: false
      },
      {
        $set: { isRead: true, readAt: new Date() }
      }
    );
    
    await Conversation.findByIdAndUpdate(conversationId, {
      unreadCount: 0
    });
    
    res.json(messages.reverse());
  } catch (err) {
    console.error("Messages Error:", err);
    res.status(500).json({ error: "Server Error" });
  }
});

// ==================== GET OR CREATE CONVERSATION ====================
// ==================== GET OR CREATE CONVERSATION ====================
router.post('/conversations/get-or-create', auth, async (req, res) => {
  try {
    const { recipientId } = req.body;
    const senderId = req.user._id; // ✅ use _id

    if (!recipientId) {
      return res.status(400).json({ error: "Recipient ID is required" });
    }

    // ✅ String comparison — both may be ObjectId vs string
    if (String(recipientId) === String(senderId)) {
      return res.status(400).json({ error: "Cannot create conversation with yourself" });
    }

    let conversation = await Conversation.findOne({
      participants: { $all: [senderId, recipientId] }
    });

    if (!conversation) {
      conversation = new Conversation({
        participants: [senderId, recipientId],
        // ✅ Empty placeholder — prevents fake "new message" notification
        lastMessage: "",
        lastMessageTime: null,
      });
      await conversation.save();
    }

    const populated = await Conversation.findById(conversation._id)
      .populate('participants', 'name profileImage online');

    res.json({
      conversationId: populated._id,
      conversation: populated
    });
  } catch (err) {
    console.error("Get or Create Conversation Error:", err);
    res.status(500).json({ error: "Server Error" });
  }
});

// ==================== DELETE CONVERSATION ====================
router.delete('/conversations/:id', auth, async (req, res) => {
  try {
    const conversationId = req.params.id;
    const userId = req.user.id;

    const conversation = await Conversation.findOne({
      _id: conversationId,
      participants: userId
    });

    if (!conversation) {
      return res.status(404).json({ 
        success: false, 
        error: "Conversation not found or you are not a participant" 
      });
    }

    await Message.deleteMany({ conversationId: conversation._id });
    await Conversation.findByIdAndDelete(conversation._id);

    const io = req.app.get('io');
    if (io) {
      io.emit('conversation_deleted', { conversationId: conversation._id });
      io.emit('inbox_update');
    }

    res.json({ 
      success: true, 
      message: "Conversation deleted successfully",
      conversationId: conversation._id
    });
  } catch (err) {
    console.error("Delete Conversation Error:", err);
    res.status(500).json({ 
      success: false, 
      error: "Server Error" 
    });
  }
});

// ==================== DELETE SINGLE MESSAGE ====================
router.delete('/messages/:id', auth, async (req, res) => {
  try {
    const messageId = req.params.id;
    const userId = req.user.id;

    const message = await Message.findById(messageId);
    
    if (!message) {
      return res.status(404).json({ 
        success: false, 
        error: "Message not found" 
      });
    }

    if (message.sender.toString() !== userId) {
      return res.status(403).json({ 
        success: false, 
        error: "You can only delete your own messages" 
      });
    }

    await Message.findByIdAndDelete(messageId);

    const io = req.app.get('io');
    if (io) {
      // P5a: rooms are joined with the id as a string ('join_chat'); an ObjectId here reached nobody, so the other
      // person never saw the message go. Same event and payload as before.
      io.to(String(message.conversationId)).emit('message_deleted', {
        messageId: messageId,
        conversationId: message.conversationId 
      });
      io.emit('inbox_update');
    }

    res.json({ 
      success: true, 
      message: "Message deleted successfully" 
    });
  } catch (err) {
    console.error("Delete Message Error:", err);
    res.status(500).json({ 
      success: false, 
      error: "Server Error" 
    });
  }
});

// ==================== MUTE CONVERSATION ====================
router.post('/conversations/:id/mute', auth, async (req, res) => {
  try {
    const conversation = await Conversation.findOne({
      _id: req.params.id,
      participants: req.user.id
    });

    if (!conversation) {
      return res.status(404).json({ error: "Conversation not found" });
    }

    conversation.isMuted = !conversation.isMuted;
    await conversation.save();

    res.json({ 
      success: true, 
      isMuted: conversation.isMuted,
      message: conversation.isMuted ? "Conversation muted" : "Conversation unmuted"
    });
  } catch (err) {
    console.error("Mute Error:", err);
    res.status(500).json({ error: "Server Error" });
  }
});

// ==================== ARCHIVE CONVERSATION ====================
router.post('/conversations/:id/archive', auth, async (req, res) => {
  try {
    const conversation = await Conversation.findOne({
      _id: req.params.id,
      participants: req.user.id
    });

    if (!conversation) {
      return res.status(404).json({ error: "Conversation not found" });
    }

    conversation.isArchived = !conversation.isArchived;
    await conversation.save();

    res.json({ 
      success: true, 
      isArchived: conversation.isArchived,
      message: conversation.isArchived ? "Conversation archived" : "Conversation unarchived"
    });
  } catch (err) {
    console.error("Archive Error:", err);
    res.status(500).json({ error: "Server Error" });
  }
});

// ==================== GET UNREAD COUNT ====================
router.get('/unread-count', auth, async (req, res) => {
  try {
    const conversations = await Conversation.find({
      participants: req.user.id
    });

    let totalUnread = 0;
    for (const conv of conversations) {
      const count = await Message.countDocuments({
        conversationId: conv._id,
        sender: { $ne: req.user.id },
        isRead: false
      });
      totalUnread += count;
    }

    res.json({ unreadCount: totalUnread });
  } catch (err) {
    console.error("Unread Count Error:", err);
    res.status(500).json({ error: "Server Error" });
  }
});

// ==================== MARK MESSAGES AS READ ====================
router.post('/messages/mark-read/:conversationId', auth, async (req, res) => {
  try {
    const { conversationId } = req.params;
    const userId = req.user.id;
    
    const io = req.app.get('io');
    
    const conversation = await Conversation.findOne({
      _id: conversationId,
      participants: userId
    });
    
    if (!conversation) {
      return res.status(403).json({ error: "Not authorized" });
    }
    
    const result = await Message.updateMany(
      {
        conversationId: conversationId,
        sender: { $ne: userId },
        isRead: false
      },
      {
        $set: { isRead: true, readAt: new Date() }
      }
    );
    
    await Conversation.findByIdAndUpdate(conversationId, {
      unreadCount: 0
    });
    
    if (io) {
      io.to(conversationId).emit('messages_read', { 
        conversationId, 
        userId 
      });
      io.emit('inbox_update');
    }
    
    res.json({ 
      success: true, 
      message: "Messages marked as read",
      modifiedCount: result.modifiedCount 
    });
  } catch (err) {
    console.error("Mark Read Error:", err);
    res.status(500).json({ error: "Server Error" });
  }
});

// ✅ NEW: Create a chat message notification
// POST /api/social/notifications/create-message-notif
router.post('/notifications/create-message-notif', auth, async (req, res) => {
  try {
    const { recipientId, conversationId, text, messageType } = req.body;
    const senderId = req.user._id;

    if (!recipientId) {
      return res.status(400).json({ error: 'recipientId is required' });
    }

    if (recipientId.toString() === senderId.toString()) {
      return res.status(400).json({ error: 'Cannot notify yourself' });
    }

    const sender = await User.findById(senderId).select('name profileImage');

    // Build preview based on message type
    let preview = '';
    if (messageType === 'image') preview = '📷 Photo';
    else if (messageType === 'audio') preview = '🎤 Voice message';
    else preview = text || 'New message';

    if (preview && preview.length > 60) {
      preview = preview.slice(0, 60) + '...';
    }

    const notif = await Notification.create({
      recipient: recipientId,
      sender: senderId,
      type: 'message',
      text: preview,
      title: `New message from ${sender?.name || 'Someone'}`,
      readBy: [],
      conversationId: conversationId || null,
    });

    // Populate sender for immediate UI use
    const populated = await Notification.findById(notif._id)
      .populate('sender', 'name profileImage username');

        const io = req.app.get('io');
    if (io) {
      io.to(recipientId.toString()).emit('new_notification', populated);
    }

    // Device push for chat messages: socket/chatHandlers.js send_message → services/chatPush.js (CHAT-1, flag chatPushV1).
    // (socket/chatSocket.js, named here before, has never been loaded.)

    res.json({ success: true, notification: populated });
  } catch (err) {
    console.error('Create message notif error:', err);
    res.status(500).json({ error: 'Failed to create notification' });
  }
});

// Phase A: the permission each admin route needs (middleware/adminAccess.js; shadow mode until adminRbacEnforce).
// { inline }: an own-or-admin route; its handler checks the permission itself.
require("../middleware/adminAccess").applyPermissions(router, {
  "GET /admin/reports/pending-count": "safety.view",
  "GET /admin/reports": "safety.view",
  "GET /admin/reports/:reportId": "safety.view",
  "PUT /admin/reports/:reportId": "safety.act",
  "POST /admin/reports/:reportId/action": "safety.act",
  "GET /admin/reports/stats": "safety.view",
  "GET /posts/:id": {"inline":"safety.view"},
  "GET /confessions/feed": {"inline":"safety.view"},
}, "social.routes.js");

module.exports = router;
