// services/confessionFollows.js
// P4b (flag confessionFollow): follow a confession (the bell) → a push on new replies. Owner decisions: the author
// follows their own confession automatically, never named, and can mute it in one tap (on: false).
// The reply push: never the reply's text, the commenter or the confession's text (the confession push rule), only
// "new reply on a confession you follow"; not to the one who replied; only to followers with the flag on and the
// confessions switch not off; at most one per confession per 30 minutes for each follower; through the push budget
// (type confession_follow = "relevant") and quiet hours; the confession sound.
//   setFollow(userId, confessionId, on, { author })   → { following }
//   followingSet(userId, confessionIds)               → Set of followed ids (on)
//   notifyReply({ confessionId, commenterId })        → { sent }   (call only for a live reply)
//   notifyReplyLater(args)                            the same, after the response (setImmediate), tracked in-flight
//   settle()                                          resolves when every reply push started so far is done (tests)
const ConfessionFollow = require("../models/ConfessionFollow");

const THROTTLE = 30 * 60 * 1000;
const flagOn = (userId) => require("../config/featureFlags").isEnabled("confessionFollow", { id: String(userId), role: "student" });

async function setFollow(userId, confessionId, on, { author = false } = {}) {
  await ConfessionFollow.updateOne(
    { user: userId, confession: confessionId },
    { $set: { on: !!on }, $setOnInsert: { user: userId, confession: confessionId, author: !!author, createdAt: new Date() } },
    { upsert: true },
  );
  return { following: !!on };
}

async function followingSet(userId, confessionIds) {
  if (!userId || !confessionIds?.length) return new Set();
  const rows = await ConfessionFollow.find({ user: userId, confession: { $in: confessionIds }, on: true }).select("confession").lean();
  return new Set(rows.map((r) => String(r.confession)));
}

// fix/social-notifications: the reply also shows in each follower's Social notifications list (type
// confession_reply, the anonymous sender, the same wording as the push, the confession id to open). One unread row per
// confession: a newer reply replaces it, so the list doesn't fill up with "new reply" rows. Not throttled (the list
// is quiet; only the push is limited to one per 30 minutes).
const REPLY_TEXT = "new reply on a confession you follow";
async function listReply(confessionId, userIds) {
  if (!userIds.length) return;
  const SocialNotification = require("../models/SocialNotification");
  const { ANON_CONFESSION_SENDER_ID } = require("../config/notificationCategories");
  const cid = String(confessionId);
  for (const uid of userIds) {
    try {
      await SocialNotification.deleteMany({ recipient: uid, type: "confession_reply", "metadata.confessionId": cid, readBy: { $ne: uid } });
      await SocialNotification.create({
        recipient: uid, sender: ANON_CONFESSION_SENDER_ID, type: "confession_reply", text: REPLY_TEXT,
        mood: "cheeky", metadata: { confessionId: cid }, status: "accepted", readBy: [],
      });
    } catch (e) {
      console.warn("[confession-follow] list row failed:", e.message);
    }
  }
}

async function notifyReply({ confessionId, commenterId, send }) {
  const followers = await ConfessionFollow.find({ confession: confessionId, on: true }).select("user lastPushAt").lean();
  const now = Date.now();
  const eligible = followers.filter((f) => String(f.user) !== String(commenterId) && flagOn(f.user));
  if (!eligible.length) return { sent: 0 };
  const EngagementProfile = require("../models/EngagementProfile");
  const off = new Set((await EngagementProfile.find({ user: { $in: eligible.map((f) => f.user) }, "notifPrefs.confessions": false }).select("user").lean()).map((p) => String(p.user)));
  const listed = eligible.filter((f) => !off.has(String(f.user)));
  await listReply(confessionId, listed.map((f) => f.user));
  const due = listed.filter((f) => !f.lastPushAt || now - new Date(f.lastPushAt).getTime() >= THROTTLE);
  const push = send || require("../utils/pushNotification").sendToUser;
  let sent = 0;
  for (const f of due) {
    // claimed before sending, so two replies at once give one push
    const claimed = await ConfessionFollow.updateOne(
      { _id: f._id, $or: [{ lastPushAt: null }, { lastPushAt: { $lte: new Date(now - THROTTLE) } }] },
      { $set: { lastPushAt: new Date(now) } },
    );
    if (!(claimed.modifiedCount || claimed.nModified)) continue;
    try {
      const r = await push(f.user, REPLY_TEXT, "", {
        type: "confession_follow",
        route: "FeedScreen",
        params: { tab: "Confession", postId: String(confessionId) },
        soundKey: "tdc_push_confession",
      });
      if (r?.sent !== false) sent += 1;
    } catch (e) {
      console.warn("[confession-follow] push failed:", e.message);
    }
  }
  return { sent };
}

// reply pushes run after the response; each one is registered the moment it is scheduled, so settle() can wait for
// exactly the ones started so far (no fixed sleeps in tests)
const inflight = new Set();
function notifyReplyLater(args) {
  const p = new Promise((resolve) => setImmediate(resolve))
    .then(() => notifyReply(args))
    .catch((e) => console.warn("[confession-follow] reply push failed:", e.message));
  inflight.add(p);
  p.finally(() => inflight.delete(p));
  return p;
}
const settle = () => Promise.all([...inflight]);

module.exports = { setFollow, followingSet, notifyReply, notifyReplyLater, settle, THROTTLE };
