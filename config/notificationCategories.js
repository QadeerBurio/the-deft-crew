// config/notificationCategories.js
// fix/social-notifications: which SocialNotification types the Social notifications screen shows.
// GET /api/social/notifications?category=social (and the unread count, read-all, clear-all) use this list, so the
// app's paging and counts are social-only. Without ?category the endpoints return everything, as before (older apps).
// Not here, on purpose: chat messages ("message": the chat has its own screen and badge); SkillShare offers /
// matches / listing questions (new_offer, offer_accepted, offer_rejected, match_created, Message) have their own
// SkillShare screen; the bell list (Notification: deals, jobs, loyalty, surprise boxes, events, payments, system) is
// the main notification centre and is not filtered.
const SOCIAL = Object.freeze([
  "like", // someone liked your post
  "comment", // a comment on your post
  "reply", // a reply to your comment
  "mention", // mentioned in a post comment or a confession
  "tag", // tagged (the screen knows it; nothing creates it today)
  "follow", // a new follower
  "request", // a connection request (accept / decline on the screen)
  "connection_accepted", // your request was accepted
  "request_declined", // your request was declined
  "confession_reply", // a new reply on a confession you follow
  "alert", // a community-rules warning about your post or confession
]);

const CATEGORIES = Object.freeze({ social: SOCIAL });

// the sender of anonymous confession notifications: an id that matches no account, so nobody learns who wrote
const ANON_CONFESSION_SENDER_ID = "000000000000000000000a00";

module.exports = { CATEGORIES, SOCIAL_TYPES: SOCIAL, ANON_CONFESSION_SENDER_ID };
