// models/PushCampaign.js — push targeting phase 2 (flag pushTargeting): one admin push campaign.
// Status: draft → (submit) pending_approval (over 1,000 reachable: a second admin with push.approve) or approved
//         → (send) sending now, or scheduled for scheduleAt (stored UTC, shown in Karachi time) → sending ⇄ paused
//         → sent; cancelled from any state before sent; failed when the job gives up. An edit puts it back to draft.
// The job (services/push/campaignJob.js) sends in batches of 200 students by _id after cursor.lastUserId, saving the
// cursor and the counts after each batch (a restart resumes there). lockedUntil: the job's lease; waitUntil: quiet
// hours (resumes at 09:00 Karachi). Counts only: no student is stored here.
const mongoose = require("mongoose");

const STATUSES = ["draft", "pending_approval", "approved", "scheduled", "sending", "paused", "sent", "cancelled", "failed"];
const CATEGORIES = ["dealsNearMe", "myCampus", "events", "rewards", "tdcNews"];
const id = mongoose.Schema.Types.ObjectId;

const schema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    // who: a saved audience or filters (services/push/audience.clean); frozen into audienceSnapshot at submit
    audience: {
      savedAudienceId: { type: id, ref: "PushAudience", default: null },
      filters: { type: mongoose.Schema.Types.Mixed, default: {} },
    },
    audienceSnapshot: { type: mongoose.Schema.Types.Mixed, default: null },
    category: { type: String, enum: CATEGORIES, required: true },
    title: { type: String, default: "", maxlength: 65 },
    body: { type: String, default: "", maxlength: 178 },
    deepLink: { route: { type: String, default: "Home" }, params: { type: mongoose.Schema.Types.Mixed, default: {} } },
    alsoInbox: { type: Boolean, default: false },
    // important (feat/push-reach-report): skips the daily / weekly marketing caps (push budget: counts as "relevant");
    // students' own switches, quiet mode and quiet hours still apply. Always needs a second admin's approval.
    important: { type: Boolean, default: false },

    status: { type: String, enum: STATUSES, default: "draft", index: true },
    reachableAtSubmit: { type: Number, default: null },
    approval: {
      required: { type: Boolean, default: false },
      requestedBy: { type: id, ref: "User", default: null },
      requestedAt: { type: Date, default: null },
      approvedBy: { type: id, ref: "User", default: null },
      approvedAt: { type: Date, default: null },
    },
    scheduleAt: { type: Date, default: null },

    createdBy: { type: id, ref: "User", required: true },
    // phase 3: "admin" (made in the push tools) or "brand_request" (an approved brand promote request, below)
    source: { type: String, enum: ["admin", "brand_request"], default: "admin" },
    brandRequest: { type: id, ref: "BrandPromoteRequest", default: null },
    updatedBy: { type: id, ref: "User", default: null },
    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },
    pausedAt: { type: Date, default: null },
    cancelledAt: { type: Date, default: null },
    cancelledBy: { type: id, ref: "User", default: null },

    cursor: { lastUserId: { type: id, default: null }, batches: { type: Number, default: 0 } },
    counts: {
      targeted: { type: Number, default: 0 },
      sent: { type: Number, default: 0 },
      failed: { type: Number, default: 0 },
      inbox: { type: Number, default: 0 },
      skipped: { type: mongoose.Schema.Types.Mixed, default: {} }, // reason → count (pref_off, quiet_hours, daily_cap …)
    },
    lockedUntil: { type: Date, default: null },
    waitUntil: { type: Date, default: null },
    error: { type: String, default: null },
  },
  { timestamps: true, minimize: false }
);

schema.index({ status: 1, scheduleAt: 1 });
schema.index({ createdAt: -1 });

schema.statics.STATUSES = STATUSES;
schema.statics.CATEGORIES = CATEGORIES;

module.exports = mongoose.models.PushCampaign || mongoose.model("PushCampaign", schema);
