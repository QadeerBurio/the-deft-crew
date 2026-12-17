// utils/featureGroups.js (feat/university-rules): the ONE list of feature groups a university rule can switch off.
// Shared: an exact copy lives in the app (app/src/utils/featureGroups.js; tests/university-rules checks they match).
// A new feature joins a group with one line here: its flags, its push types and its app entry points. The server's
// own route table (which paths each group gates, and what an old app gets back) is services/featureGates.js.
//
//   group       label, what (plain words for the portal), flags (grantable flags that belong to it: a rule on the
//               group turns them off too), pushTypes (push `type`s it sends), routes (app screens: a screen of a
//               switched-off group shows "not available for your campus yet"), entries (where the app shows a way
//               in: tabs, Explore tiles, Home tools, Campus tiles, buttons), content (it has things other people see:
//               the rule can also hide them while it is on), phase (when the group was added)
//   NEVER_FLAGS        flags no university rule may touch (security switches, launch masters)
//   NEVER_PUSH_TYPES   pushes never dropped by a rule (security, account, payment, suspension)
//   NEVER_ROUTES       app screens that always open (sign-in, profile, settings, privacy, help, delete account)
// Phase 1 (owner, 17 Dec 2026): social, messages, skillshare, ai. Career, brand and Surprise Box chats are never
// "messages" (their own groups, phase 2).
"use strict";

const GROUPS = {
  social: {
    label: "Social",
    what: "The social feed, posts, comments, likes, mentions, stories, confessions, people search, connections and social profiles.",
    flags: ["confessionsV2", "confessionSafety", "confessionPolls", "confessionFollow", "confessionShare", "confessionRecap", "confessionHandles", "confessionsVoting", "placePushSocial"],
    pushTypes: ["like", "comment", "reply", "mention", "follow", "request", "connection_accepted", "request_declined", "try_social",
      "confession", "confession_tease", "social_post", "social_confession", "confession_reply", "confession_follow", "followed_post",
      "confession_recap", "campus_digest", "story", "story_like", "story_comment"],
    // the Social tab itself ("Social", "Messages", "SocialStack") holds both social and messages: its inner tabs hide
    // per group and it shows "not available" only when both are off (app/src/screens/Social/Social.js)
    routes: ["FeedScreen", "PostDetailScreen", "CreatePostScreen", "UserProfile", "SocialNotifications"],
    entries: { tabs: ["Social"], explore: ["Social"], homeTools: ["social"], campus: [] },
    content: true,
    phase: 1,
  },
  messages: {
    label: "Messages",
    what: "Direct messages between students (the Social tab's Messages). Skillshare, career, brand and Surprise Box chats are not part of it.",
    flags: ["chatPushV1"],
    pushTypes: ["message", "chat", "chat_message", "Message"],
    routes: ["MessagesScreen", "ChatDetailScreen"],
    entries: { tabs: [], explore: [], homeTools: [], campus: [], socialTabs: ["Messages"] },
    content: false,
    phase: 1,
  },
  skillshare: {
    label: "Skillshare",
    what: "Skillshare listings and exchange: offers, matches, inquiries and their chats.",
    flags: [],
    pushTypes: ["offer_accepted", "offer_rejected", "match_created", "listing_created", "listing_updated", "listing_deleted", "try_skillshare", "skillshare_listing", "inquiry"],
    routes: ["SkillShareGate", "DashboardMain", "Dashboard", "BrowseListings", "CreateListing", "ListingDetail", "NotificationSkillshare",
      "SelectListingTypeScreen", "CreateOffer", "ManageOffers", "MyOffers", "MyListings", "MatchChat", "InquiryChat", "ChatMatch",
      "MyPostsByType", "MyInquiries", "MyMatches", "Activity"],
    entries: { tabs: [], explore: [], homeTools: ["dashboard"], campus: ["Dashboard"] },
    content: true,
    phase: 1,
  },
  ai: {
    label: "AI assistant",
    what: "The tdc AI assistant (the chat button on Home).",
    flags: [],
    pushTypes: [],
    routes: ["ChatBot"],
    entries: { tabs: [], explore: [], homeTools: [], campus: [], buttons: ["aiAssistant"] },
    content: false,
    phase: 1,
  },
};

const NEVER_FLAGS = ["accountStatusEnforce", "socketTokenRequired", "adminRbacEnforce", "adminSessionsV1", "referralVerifyGate", "launchV2", "launchLinks"];
const NEVER_PUSH_TYPES = ["System", "system", "Security", "security", "Payment", "payment", "transaction", "transactional", "Card", "Booking",
  "account", "account_suspended", "account_active", "suspension", "Welcome", "app_update", "alert", "redemption"];
const NEVER_ROUTES = ["SettingsScreen", "YourAccount", "SecurityAndAccess", "PrivacyAndSafety", "HelpCenter", "EditProfileScreen", "ChangePassword",
  "BlockedUsers", "Terrms", "Guideline", "ContactUs", "About", "FAQ", "Disclaimer", "Profile", "ProfileScreen", "ProfileDetails", "NotificationSettings"];

const GROUP_KEYS = Object.keys(GROUPS);
const isGroup = (key) => Object.prototype.hasOwnProperty.call(GROUPS, key);
/** the groups a flag belongs to */
const groupsOfFlag = (flag) => GROUP_KEYS.filter((g) => GROUPS[g].flags.includes(flag));
/** the group a push belongs to (a chat push by its screen: Skillshare chats are skillshare, never messages), or null */
function groupOfPush(type, data) {
  const t = String(type || "");
  if (!t || NEVER_PUSH_TYPES.includes(t)) return null;
  if (GROUPS.messages.pushTypes.includes(t)) {
    const route = data && data.route;
    if (route === "MatchChat" || route === "InquiryChat" || route === "ChatMatch") return "skillshare";
    if (route && route !== "MessagesScreen" && route !== "ChatDetailScreen" && route !== "Messages") return null; // a career / brand / box chat
    return "messages";
  }
  return GROUP_KEYS.find((g) => GROUPS[g].pushTypes.includes(t)) || null;
}
/** the group an app screen belongs to (never one of NEVER_ROUTES), or null */
const groupOfRoute = (route) => (NEVER_ROUTES.includes(route) ? null : GROUP_KEYS.find((g) => GROUPS[g].routes.includes(route)) || null);

module.exports = { GROUPS, GROUP_KEYS, NEVER_FLAGS, NEVER_PUSH_TYPES, NEVER_ROUTES, isGroup, groupsOfFlag, groupOfPush, groupOfRoute };
