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
// Phase 2 (owner, 17 Dec 2026): discounts, rewards, loyalty, surpriseBox, events, jobs, resume, scholarships.
// Dependencies (shown on the portal): rewards are spent at brands (discounts), loyalty and Surprise Box are run by
// brands (discounts), applying to a job can use a tdc resume (resume). Switching one off never switches another.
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

Object.assign(GROUPS, {
  discounts: {
    label: "Discounts",
    what: "Brand discounts and offers: brands, offers, branches, claiming a discount and promo codes.",
    flags: ["newOfferPushV2", "brandPromoteV1"],
    pushTypes: ["new_offer", "exclusive_offer", "nearby_deal", "try_discounts", "offer_claimed", "Offer"],
    routes: ["Brands", "BrandOffers", "OfferScreen", "MyDiscountScreen"],
    entries: { tabs: [], explore: ["Brands"], homeTools: ["discount"], campus: [] },
    content: false, phase: 2, needs: [],
  },
  rewards: {
    label: "Rewards & vouchers",
    what: "Rewards and vouchers students redeem with points, voucher campaigns, gifts and the birthday reward.",
    flags: [],
    pushTypes: ["reward", "reward_announcement", "voucher", "voucher_campaign", "gift"],
    routes: ["Rewards"],
    entries: { tabs: [], explore: [], homeTools: [], campus: [] },
    content: false, phase: 2, needs: ["discounts"],
  },
  loyalty: {
    label: "Loyalty",
    what: "Loyalty stamps at brands, tiers and loyalty rewards.",
    flags: ["loyaltyV2"],
    pushTypes: ["loyalty"],
    routes: [],
    entries: { tabs: [], explore: [], homeTools: [], campus: [] },
    content: false, phase: 2, needs: ["discounts"],
  },
  surpriseBox: {
    label: "Surprise Box",
    what: "Surprise Boxes: low-price leftover boxes from brands, ordered in the app and picked up.",
    flags: ["surplusBoxes"],
    pushTypes: ["surplus", "surprise_box", "box_pickup", "box_order"],
    routes: ["SurpriseBoxes"],
    entries: { tabs: [], explore: [], homeTools: [], campus: [] },
    content: false, phase: 2, needs: ["discounts"],
  },
  events: {
    label: "Events",
    what: "Events: the events feed, registrations and tickets, campus events and paid organizer events.",
    flags: ["eventPaidV1", "placePushEvents"],
    pushTypes: ["new_event", "try_events", "event_reminder", "event_update"],
    routes: ["Events", "EventTicket"],
    entries: { tabs: [], explore: ["Events"], homeTools: ["events"], campus: [] },
    content: false, phase: 2, needs: [],
  },
  jobs: {
    label: "Jobs & career",
    what: "Jobs and internships: the jobs feed, applying, applications, interviews, the hiring timeline, ratings and matching.",
    flags: ["careerRatings", "careerTimeline", "careerMatching", "placePushJobs"],
    pushTypes: ["new_job", "internship", "job_application", "interview", "try_jobs", "Job Posting", "Jobs", "job", "Application Status", "Interview", "Job Application"],
    routes: ["Career", "JobDetails", "JobApplicationForm", "JobApplications", "TDCCareers", "MyApplications"],
    entries: { tabs: [], explore: [], homeTools: ["jobs"], campus: ["Career"] },
    content: false, phase: 2, needs: ["resume"],
  },
  resume: {
    label: "Resume builder & coach",
    what: "The resume builder, the coach, templates, the AI studio, feedback, the public resume page and the cover letter writer.",
    flags: ["resumeV2", "resumeStudioV2", "resumeCoach", "resumeSpeak", "resumeCoachV3", "resumeTemplatesV2", "resumeFeedback", "resumeFinish", "resumeVerified", "resumePublicPage", "resumeOutcomeStats", "resumeWriter"],
    pushTypes: ["try_resume"],
    routes: ["Resume", "ResumeDashboard", "ResumeBuilder", "ResumeView", "ResumeStart", "ResumeCoachChat", "ResumeFinish", "ResumeGapCheck", "ResumeFeedback",
      "ResumeImportReview", "ResumeTemplate", "ResumeShare", "ResumeAnalytics", "ResumeSettings", "ResumeStudio"],
    entries: { tabs: [], explore: [], homeTools: ["resume"], campus: ["ResumeDashboard"] },
    content: false, phase: 2, needs: [],
  },
  scholarships: {
    label: "Scholarships & admissions",
    what: "Scholarships and study abroad programmes, applying to them, and the admissions tracker with deadline reminders.",
    flags: ["admissionsV1"],
    pushTypes: ["scholarship", "try_scholarship", "Scholarship", "admission_deadline", "admissions"],
    routes: ["Exchange", "AdmissionDetail", "SavedDeadlines", "ApplicationForm"],
    entries: { tabs: [], explore: [], homeTools: ["scholar"], campus: ["Exchange"] },
    content: false, phase: 2, needs: [],
  },
});

// Phase 3 (owner, 17 Dec 2026): travel, AI travel, crew / ambassador / invites, membership (DeftPro), campaign receiving,
// points / streaks / the daily drop. Points is display only: nothing a student does stops counting (the drop, the
// streak, points from other features, badges, levels); the student just doesn't see that UI and gets no such pushes.
// Never gated anywhere: a booking a student already has (view, cancel), a payment, a credential's public check.
Object.assign(GROUPS, {
  travel: {
    label: "Travel",
    what: "Travel packages and booking new trips (a booking a student already has stays reachable).",
    flags: [],
    pushTypes: ["try_traveling", "travel", "travel_package"],
    routes: ["Travelling", "Booking"],
    entries: { tabs: [], explore: ["Travelling"], homeTools: ["traveling"], campus: [] },
    content: false, phase: 3, needs: [],
  },
  aiTravel: {
    label: "AI travel planner",
    what: "Planning a trip by chatting with the AI (inside Travel).",
    flags: [],
    pushTypes: [],
    routes: [],
    entries: { tabs: [], explore: [], homeTools: [], campus: [] },
    content: false, phase: 3, needs: ["travel"],
  },
  crew: {
    label: "Crew, ambassadors & invites",
    what: "The campus ambassador programme, squad missions, invite links and their rewards, the ambassador popup.",
    flags: ["ambassadorV2", "ambassadorPopupV1", "growthV2", "squadMission"],
    pushTypes: ["crew", "ambassador", "squad", "referral_joined", "invite"],
    routes: ["AmbassadorIntro", "AmbassadorApply", "AmbassadorHub"],
    entries: { tabs: [], explore: [], homeTools: [], campus: [], cards: ["crewDaily"] },
    content: false, phase: 3, needs: [],
  },
  membership: {
    label: "Membership (DeftPro)",
    what: "DeftPro and the membership tiers: upgrading and their pages (a student's own card and payments stay).",
    flags: [],
    pushTypes: ["membership", "deftpro", "upgrade"],
    routes: ["DeftPro", "FounderCircle", "MainCharacter"],
    entries: { tabs: [], explore: [], homeTools: [], campus: [] },
    content: false, phase: 3, needs: [],
  },
  campaigns: {
    label: "Push campaigns (receiving)",
    what: "Receiving the admins' push campaigns, of any category.",
    flags: [],
    pushTypes: ["campaign"],
    routes: [],
    entries: { tabs: [], explore: [], homeTools: [], campus: [] },
    content: false, phase: 3, needs: [],
  },
  points: {
    label: "Points, streaks & the daily drop",
    what: "Seeing points, levels, badges, the streak and the daily drop. Display only: everything still counts (the streak, the drop, points earned elsewhere, badges), and their pushes stop.",
    flags: [],
    pushTypes: ["daily_drop", "streak", "streak_milestone", "streak_warning", "streak_broken", "freeze_used", "freeze_reset", "points", "rs",
      "level_up", "badge", "badge_earned", "tier_unlocked", "card_sorted", "fully_sorted"],
    routes: ["Points", "WhyPoints", "Badges"],
    entries: { tabs: [], explore: [], homeTools: [], campus: [], cards: ["dailyDrop", "streak"] },
    content: false, phase: 3, needs: [], displayOnly: true,
  },
});

const NEVER_FLAGS = ["accountStatusEnforce", "socketTokenRequired", "adminRbacEnforce", "adminSessionsV1", "referralVerifyGate", "launchV2", "launchLinks"];
const NEVER_PUSH_TYPES = ["System", "system", "Security", "security", "Payment", "payment", "transaction", "transactional", "Card", "Booking",
  "account", "account_suspended", "account_active", "suspension", "Welcome", "app_update", "alert", "redemption"];
const NEVER_ROUTES = ["SettingsScreen", "YourAccount", "SecurityAndAccess", "PrivacyAndSafety", "HelpCenter", "EditProfileScreen", "ChangePassword",
  "BlockedUsers", "Terrms", "Guideline", "ContactUs", "About", "FAQ", "Disclaimer", "Profile", "ProfileScreen", "ProfileDetails", "NotificationSettings"];

// an admin push campaign belongs to the group of its category (services/push/campaigns.js); the others to none
const CAMPAIGN_GROUP = { dealsNearMe: "discounts", events: "events", rewards: "rewards" };

const GROUP_KEYS = Object.keys(GROUPS);
const isGroup = (key) => Object.prototype.hasOwnProperty.call(GROUPS, key);
/** the groups a flag belongs to */
const groupsOfFlag = (flag) => GROUP_KEYS.filter((g) => GROUPS[g].flags.includes(flag));
/** the group a push belongs to (a chat push by its screen: Skillshare chats are skillshare, never messages), or null */
function groupOfPush(type, data) {
  const t = String(type || "");
  if (!t || NEVER_PUSH_TYPES.includes(t)) return null;
  // a campaign: the group of its category (deals → discounts …); "campaigns" (receiving any) is checked as well
  if (t === "campaign") return CAMPAIGN_GROUP[data && data.category] || null;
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

module.exports = { GROUPS, GROUP_KEYS, CAMPAIGN_GROUP, NEVER_FLAGS, NEVER_PUSH_TYPES, NEVER_ROUTES, isGroup, groupsOfFlag, groupOfPush, groupOfRoute };
