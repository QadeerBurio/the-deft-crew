// routes/adminPush.routes.js — push targeting (flag pushTargeting, on for the admin account; off: 404 as if absent).
// Mounted at /api/admin/push. Every route needs an admin and the push.send permission (Phase A map below).
//   POST   /audience/count { filters, category? } → { total, reachable, reachableByProject, notReachable }
//                                    (+ untyped: { students, universities } when filters.universityTypes is set)
//                                                   (services/push/audience; at most 30 a minute per admin)
//   GET    /audiences                 saved audiences, newest first
//   POST   /audiences { name, filters }
//   GET    /audiences/:id
//   PUT    /audiences/:id { name?, filters? }
//   DELETE /audiences/:id
// Every change is recorded (domain events push.audience.created / .updated / .deleted: who, which, when). Counts only
// ever leave this file: no student is listed.
// Phase 2, campaigns (models/PushCampaign.js, services/push/campaigns.js, services/push/campaignJob.js):
//   GET    /campaigns                 newest first          POST /campaigns { name, audience, category, title, body,
//   GET    /campaigns/deep-links      the screens allowed                    deepLink, alsoInbox, scheduleAt? } → draft
//   GET    /campaigns/:id             PUT /campaigns/:id (an edit puts it back to draft: approval starts again)
//   DELETE /campaigns/:id             drafts only
//   POST   /campaigns/:id/preview     { title?, body? } → rendered, Android / iOS cut, lengths
//   POST   /campaigns/:id/test        to the requesting admin's own phones only, "[test] " title, no caps
//   POST   /campaigns/:id/submit      recount; over 1,000 reachable → pending_approval, else approved
//   POST   /campaigns/:id/approve     a different admin (not the creator, last editor or submitter) with push.approve
//   POST   /campaigns/:id/send        { scheduleAt? } now (sending) or later (scheduled); a time in the past: 400
//   POST   /campaigns/:id/reschedule  { scheduleAt }  scheduled only, before it starts
//   POST   /campaigns/:id/pause | /resume | /cancel
//   GET    /campaigns/:id/results     counts; /results.csv the same as CSV
// scheduleAt is stored UTC and given / shown in Karachi time ("2026-12-15T18:30"; scheduleAtKarachi in replies).
// Every action is a domain event push.campaign.* (who, which, when).
const express = require("express");
const mongoose = require("mongoose");
const { randomUUID } = require("node:crypto");
const auth = require("../middleware/auth.middleware");
const User = require("../models/User");
const PushAudience = require("../models/PushAudience");
const flags = require("../config/featureFlags");
const audience = require("../services/push/audience");
const { recordSafe } = require("../services/domainEvents");

const router = express.Router();
const isId = (v) => mongoose.isObjectIdOrHexString(v) && /^[a-f0-9]{24}$/i.test(String(v));
const notFound = (res) => res.status(404).json({ error: "Not found", message: "Not found" });
const fail = (res, err) => {
  if (err instanceof TypeError || err?.status === 400) return res.status(400).json({ error: err.message, message: err.message });
  console.error(`[admin push] (${err?.name})`);
  return res.status(500).json({ error: "Something went wrong", message: "Something went wrong" });
};

router.use(auth, async (req, res, next) => {
  try {
    const id = String(req.userId || "");
    if (!isId(id)) return res.status(403).json({ message: "Access denied. Admins only." });
    const user = await User.findById(id).select("role adminAccess");
    if (!require("../services/adminAccess").isAdminAccount(user)) return res.status(403).json({ message: "Access denied. Admins only." });
    next();
  } catch (err) { fail(res, err); }
});
// the flag, per route: after the admin check and the route's permission (Phase A), so a member without push.send gets
// the permission answer whether or not the flag is on
const flagOn = (req, res, next) => (flags.isEnabled("pushTargeting", { id: String(req.userId), role: "admin" }) ? next() : notFound(res));

const countLimit = require("express-rate-limit").rateLimit({
  windowMs: 60_000, limit: 30, keyGenerator: (req) => String(req.userId),
  standardHeaders: true, legacyHeaders: false,
  message: { message: "Too many audience counts. Try again in a minute." },
});

router.post("/audience/count", countLimit, flagOn, async (req, res) => {
  try {
    const filters = audience.clean(req.body?.filters || {});
    const category = req.body?.category ?? null;
    // phase 2: { campaign: true } counts a campaign category against the students' own "what tdc sends you" switches
    res.set("Cache-Control", "no-store").json(await audience.count(filters, { category, campaign: req.body?.campaign === true, important: req.body?.important === true }));
  } catch (err) { fail(res, err); }
});

const view = (a) => ({ _id: a._id, name: a.name, filters: a.filters || {}, createdBy: a.createdBy, updatedBy: a.updatedBy || null, createdAt: a.createdAt, updatedAt: a.updatedAt });
const nameOf = (raw) => {
  const name = String(raw ?? "").trim().replace(/\s+/g, " ");
  if (!name || name.length > 80) throw Object.assign(new TypeError("Give the audience a name (up to 80 characters)."), { status: 400 });
  return name;
};

router.get("/audiences", flagOn, async (req, res) => {
  try {
    const rows = await PushAudience.find({}).sort({ createdAt: -1 }).limit(200).lean();
    res.json({ items: rows.map(view) });
  } catch (err) { fail(res, err); }
});

router.post("/audiences", flagOn, async (req, res) => {
  try {
    const doc = await PushAudience.create({ name: nameOf(req.body?.name), filters: audience.clean(req.body?.filters || {}), createdBy: req.userId });
    await recordSafe("push.audience.created", String(doc._id), { actor: req.userId, subject: { kind: "PushAudience", id: doc._id } });
    res.status(201).json(view(doc.toObject()));
  } catch (err) { fail(res, err); }
});

router.get("/audiences/:id", flagOn, async (req, res) => {
  try {
    if (!isId(req.params.id)) return notFound(res);
    const a = await PushAudience.findById(req.params.id).lean();
    if (!a) return notFound(res);
    res.json(view(a));
  } catch (err) { fail(res, err); }
});

router.put("/audiences/:id", flagOn, async (req, res) => {
  try {
    if (!isId(req.params.id)) return notFound(res);
    const set = { updatedBy: req.userId };
    if (req.body?.name !== undefined) set.name = nameOf(req.body.name);
    if (req.body?.filters !== undefined) set.filters = audience.clean(req.body.filters);
    const a = await PushAudience.findOneAndUpdate({ _id: req.params.id }, { $set: set }, { returnDocument: "after" }).lean();
    if (!a) return notFound(res);
    await recordSafe("push.audience.updated", randomUUID(), { actor: req.userId, subject: { kind: "PushAudience", id: a._id } });
    res.json(view(a));
  } catch (err) { fail(res, err); }
});

router.delete("/audiences/:id", flagOn, async (req, res) => {
  try {
    if (!isId(req.params.id)) return notFound(res);
    const r = await PushAudience.deleteOne({ _id: req.params.id });
    if (!r.deletedCount) return notFound(res);
    await recordSafe("push.audience.deleted", String(req.params.id), { actor: req.userId, subject: { kind: "PushAudience", id: req.params.id } });
    res.json({ ok: true });
  } catch (err) { fail(res, err); }
});

// ── Phase 2: campaigns ──
const PushCampaign = require("../models/PushCampaign");
const camp = require("../services/push/campaigns");
const APPROVAL_OVER = 1000;
const EDITABLE = ["draft", "pending_approval", "approved", "scheduled"];
const CANCELLABLE = ["draft", "pending_approval", "approved", "scheduled", "sending", "paused"];
const conflict = (res, status, message) => res.status(409).json({ error: "WRONG_STATUS", status, message });
const event = (type, c, actor, data = {}) => recordSafe(`push.campaign.${type}`, randomUUID(), { actor, subject: { kind: "PushCampaign", id: c._id }, data });

const campView = (c) => ({
  _id: c._id, name: c.name, status: c.status, category: c.category, title: c.title, body: c.body,
  audience: { savedAudienceId: c.audience?.savedAudienceId || null, filters: c.audience?.filters || {} },
  audienceSnapshot: c.audienceSnapshot || null, reachableAtSubmit: c.reachableAtSubmit ?? null,
  deepLink: c.deepLink || { route: "Home", params: {} }, alsoInbox: !!c.alsoInbox, important: !!c.important,
  approval: c.approval || {}, scheduleAt: c.scheduleAt || null, scheduleAtKarachi: camp.karachi(c.scheduleAt),
  source: c.source || "admin", brandRequest: c.brandRequest || null,
  createdBy: c.createdBy, updatedBy: c.updatedBy || null, createdAt: c.createdAt, updatedAt: c.updatedAt,
  startedAt: c.startedAt || null, finishedAt: c.finishedAt || null, pausedAt: c.pausedAt || null, cancelledAt: c.cancelledAt || null,
  waitUntil: c.waitUntil || null, counts: c.counts || {}, batches: c.cursor?.batches || 0,
});
const future = (raw, now = new Date()) => {
  const at = camp.fromKarachi(raw);
  if (+at <= +now) throw Object.assign(new TypeError("That time has already passed. Pick a time in the future (Karachi time)."), { status: 400 });
  return at;
};
const pushTextBad = (m) => Object.assign(new TypeError(m), { status: 400 });
async function campaignInput(body = {}, { partial = false } = {}) {
  const set = {};
  if (!partial || body.name !== undefined) set.name = nameOf(body.name);
  if (!partial || body.category !== undefined) {
    if (!PushCampaign.CATEGORIES.includes(body.category)) throw pushTextBad(`category must be one of: ${PushCampaign.CATEGORIES.join(", ")}.`);
    set.category = body.category;
  }
  if (!partial || body.audience !== undefined) {
    const a = body.audience || {};
    if (a.savedAudienceId != null && a.savedAudienceId !== "") {
      if (!isId(a.savedAudienceId) || !(await PushAudience.exists({ _id: a.savedAudienceId }))) throw pushTextBad("That saved audience doesn't exist.");
      set.audience = { savedAudienceId: a.savedAudienceId, filters: {} };
    } else set.audience = { savedAudienceId: null, filters: audience.clean(a.filters || {}) };
  }
  for (const k of ["title", "body"]) {
    if (partial && body[k] === undefined) continue;
    const v = String(body[k] ?? "").trim();
    if (v) camp.checkText(k === "title" ? v : "x", k === "body" ? v : "x"); // length and placeholders; empty is fine in a draft
    set[k] = v;
  }
  if (!partial || body.deepLink !== undefined) {
    set.deepLink = camp.deepLink(body.deepLink || {});
    // "one brand": a real brand account (else the app would open an empty brand screen)
    if (set.deepLink.route === "OfferScreen" && !(await User.exists({ _id: set.deepLink.params.brandId, role: "brand" }))) throw pushTextBad("deepLink.params.brandId isn't a brand.");
  }
  if (!partial || body.alsoInbox !== undefined) set.alsoInbox = body.alsoInbox === true;
  if (!partial || body.important !== undefined) set.important = body.important === true;
  if (body.scheduleAt !== undefined) set.scheduleAt = body.scheduleAt == null || body.scheduleAt === "" ? null : future(body.scheduleAt);
  return set;
}
const loadCampaign = async (req, res) => {
  if (!isId(req.params.id)) { notFound(res); return null; }
  const c = await PushCampaign.findById(req.params.id).lean();
  if (!c) notFound(res);
  return c;
};
// move from one of `from` to the new state, only if nobody moved it meanwhile; → the campaign after, or null
const move = async (c, from, set, unset = null) => {
  const r = await PushCampaign.updateOne({ _id: c._id, status: { $in: from } }, { $set: set, ...(unset ? { $unset: unset } : {}) });
  return r.modifiedCount ? PushCampaign.findById(c._id).lean() : null;
};

// feat/push-reach-report: who can get a push at all, per role (counts only; analytics.view; not behind pushTargeting)
// GET /reach → { at, all: { total, reachable, noToken, oldBuild, pushOff }, byRole: [{ role, ... }] }
router.get("/reach", async (req, res) => {
  try {
    res.set("Cache-Control", "no-store").json(await require("../services/push/reach").report());
  } catch (err) { fail(res, err); }
});

router.get("/campaigns", flagOn, async (req, res) => {
  try {
    const rows = await PushCampaign.find({}).sort({ createdAt: -1 }).limit(100).lean();
    res.set("Cache-Control", "no-store").json({ items: rows.map(campView), approvalOver: APPROVAL_OVER });
  } catch (err) { fail(res, err); }
});

router.get("/campaigns/deep-links", flagOn, (req, res) => {
  res.json({ items: camp.DEEP_LINKS.map((d) => ({ route: d.route, label: d.label, param: d.param || null, optional: !!d.optional })), placeholders: camp.PLACEHOLDERS, titleMax: camp.TITLE_MAX, bodyMax: camp.BODY_MAX, categories: PushCampaign.CATEGORIES });
});

router.post("/campaigns", flagOn, async (req, res) => {
  try {
    const doc = await PushCampaign.create({ ...(await campaignInput(req.body || {})), status: "draft", createdBy: req.userId });
    await event("created", doc, req.userId);
    res.status(201).json(campView(doc.toObject()));
  } catch (err) { fail(res, err); }
});

router.get("/campaigns/:id", flagOn, async (req, res) => {
  try {
    const c = await loadCampaign(req, res); if (!c) return;
    res.set("Cache-Control", "no-store").json(campView(c));
  } catch (err) { fail(res, err); }
});

router.put("/campaigns/:id", flagOn, async (req, res) => {
  try {
    const c = await loadCampaign(req, res); if (!c) return;
    if (!EDITABLE.includes(c.status)) return conflict(res, c.status, "This campaign can't be changed any more.");
    const set = await campaignInput(req.body || {}, { partial: true });
    // an edit puts it back to draft: the audience is counted and approved again
    Object.assign(set, { updatedBy: req.userId, status: "draft", audienceSnapshot: null, reachableAtSubmit: null, approval: { required: false, requestedBy: null, requestedAt: null, approvedBy: null, approvedAt: null } });
    const after = await move(c, EDITABLE, set);
    if (!after) return conflict(res, (await PushCampaign.findById(c._id).select("status").lean())?.status, "This campaign changed meanwhile. Reload it.");
    await event("updated", after, req.userId, { from: c.status });
    res.json(campView(after));
  } catch (err) { fail(res, err); }
});

router.delete("/campaigns/:id", flagOn, async (req, res) => {
  try {
    const c = await loadCampaign(req, res); if (!c) return;
    if (c.status !== "draft") return conflict(res, c.status, "Only a draft can be deleted. Cancel it instead.");
    const r = await PushCampaign.deleteOne({ _id: c._id, status: "draft" });
    if (!r.deletedCount) return conflict(res, null, "This campaign changed meanwhile. Reload it.");
    await event("deleted", c, req.userId);
    res.json({ ok: true });
  } catch (err) { fail(res, err); }
});

router.post("/campaigns/:id/preview", flagOn, async (req, res) => {
  try {
    const c = await loadCampaign(req, res); if (!c) return;
    const title = req.body?.title !== undefined ? String(req.body.title) : c.title;
    const body = req.body?.body !== undefined ? String(req.body.body) : c.body;
    let problem = null;
    try { camp.checkText(title, body); } catch (e) { problem = e.message; }
    res.json({ ...camp.preview(title, body), problem });
  } catch (err) { fail(res, err); }
});

// to the requesting admin's own phones only (never anyone else), whatever the campaign's audience
router.post("/campaigns/:id/test", flagOn, async (req, res) => {
  try {
    const c = await loadCampaign(req, res); if (!c) return;
    const { title, body } = camp.checkText(c.title, c.body);
    const me = await User.findById(req.userId).select("name universityName city").lean();
    const r = await require("../services/engagement/pushGateway").send(req.userId, {
      type: "campaign_test", title: `[test] ${camp.render(title, me || {})}`.slice(0, camp.TITLE_MAX + 7), body: camp.render(body, me || {}),
      data: { route: c.deepLink?.route || "Home", params: camp.appParams(c.deepLink), campaignTest: String(c._id) }, skipCaps: true,
    });
    await event("tested", c, req.userId, { sent: !!r?.sent });
    res.json({ sent: !!r?.sent, reason: r?.sent ? null : r?.reason || "not_sent" });
  } catch (err) { fail(res, err); }
});

router.post("/campaigns/:id/submit", flagOn, async (req, res) => {
  try {
    const c = await loadCampaign(req, res); if (!c) return;
    if (c.status !== "draft") return conflict(res, c.status, "Only a draft can be submitted.");
    camp.checkText(c.title, c.body);
    let filters = c.audience?.filters || {};
    if (c.audience?.savedAudienceId) {
      const a = await PushAudience.findById(c.audience.savedAudienceId).lean();
      if (!a) throw pushTextBad("The saved audience was deleted. Pick another.");
      filters = a.filters || {};
    }
    filters = audience.clean(filters);
    const n = await audience.count(filters, { category: c.category, campaign: true, important: !!c.important });
    if (!n.reachable) throw pushTextBad("Nobody in this audience can get this push right now.");
    // an important campaign skips the marketing caps: always a second admin's approval
    const needs = !!c.important || n.reachable > APPROVAL_OVER;
    const after = await move(c, ["draft"], {
      status: needs ? "pending_approval" : "approved",
      audienceSnapshot: { filters, savedAudienceId: c.audience?.savedAudienceId || null, at: new Date() },
      reachableAtSubmit: n.reachable,
      approval: { required: needs, requestedBy: req.userId, requestedAt: new Date(), approvedBy: null, approvedAt: null },
    });
    if (!after) return conflict(res, null, "This campaign changed meanwhile. Reload it.");
    await event("submitted", after, req.userId, { reachable: n.reachable, needsApproval: needs });
    res.json({ ...campView(after), count: n });
  } catch (err) { fail(res, err); }
});

router.post("/campaigns/:id/approve", flagOn, async (req, res) => {
  try {
    const c = await loadCampaign(req, res); if (!c) return;
    if (c.status !== "pending_approval") return conflict(res, c.status, "This campaign isn't waiting for approval.");
    const me = String(req.userId);
    if ([c.createdBy, c.updatedBy, c.approval?.requestedBy].filter(Boolean).map(String).includes(me)) {
      return res.status(403).json({ error: "SECOND_ADMIN_NEEDED", message: "Another admin has to approve this: not whoever made, last changed or submitted it." });
    }
    // never shadowed: a super admin, or an admin it was given to (services/adminAccess.js: legacy admins don't have it)
    const user = await User.findById(me).select("role adminAccess").lean();
    if (!require("../services/adminAccess").has(user, "push.approve")) return res.status(403).json({ error: "ADMIN_PERMISSION_REQUIRED", permission: "push.approve", message: "you don't have access to this. ask a super admin." });
    const after = await move(c, ["pending_approval"], { status: "approved", "approval.approvedBy": req.userId, "approval.approvedAt": new Date() });
    if (!after) return conflict(res, null, "This campaign changed meanwhile. Reload it.");
    await event("approved", after, req.userId);
    res.json(campView(after));
  } catch (err) { fail(res, err); }
});

router.post("/campaigns/:id/send", flagOn, async (req, res) => {
  try {
    const c = await loadCampaign(req, res); if (!c) return;
    if (c.status !== "approved") return conflict(res, c.status, c.status === "pending_approval" ? "This campaign is waiting for another admin's approval." : "Only an approved campaign can be sent.");
    const raw = req.body && "scheduleAt" in req.body ? req.body.scheduleAt : c.scheduleAt;
    const now = new Date();
    const at = raw == null || raw === "" ? null : future(raw instanceof Date ? raw.toISOString() : raw, now);
    const after = at
      ? await move(c, ["approved"], { status: "scheduled", scheduleAt: at })
      : await move(c, ["approved"], { status: "sending", startedAt: now, scheduleAt: null, lockedUntil: null, waitUntil: null });
    if (!after) return conflict(res, null, "This campaign changed meanwhile. Reload it.");
    await event(at ? "scheduled" : "started", after, req.userId, at ? { scheduleAt: at } : {});
    res.json(campView(after));
  } catch (err) { fail(res, err); }
});

router.post("/campaigns/:id/reschedule", flagOn, async (req, res) => {
  try {
    const c = await loadCampaign(req, res); if (!c) return;
    if (c.status !== "scheduled") return conflict(res, c.status, "Only a scheduled campaign that hasn't started can be moved.");
    const at = future(req.body?.scheduleAt);
    const after = await move(c, ["scheduled"], { scheduleAt: at });
    if (!after) return conflict(res, null, "This campaign changed meanwhile. Reload it.");
    await event("rescheduled", after, req.userId, { scheduleAt: at });
    res.json(campView(after));
  } catch (err) { fail(res, err); }
});

for (const [action, from, set, msg] of [
  ["pause", ["sending"], () => ({ status: "paused", pausedAt: new Date() }), "Only a campaign that is sending can be paused."],
  ["resume", ["paused"], () => ({ status: "sending", pausedAt: null, waitUntil: null }), "Only a paused campaign can go on."],
  ["cancel", CANCELLABLE, (req) => ({ status: "cancelled", cancelledAt: new Date(), cancelledBy: req.userId, lockedUntil: null }), "This campaign has already finished."],
]) {
  router.post(`/campaigns/:id/${action}`, flagOn, async (req, res) => {
    try {
      const c = await loadCampaign(req, res); if (!c) return;
      if (!from.includes(c.status)) return conflict(res, c.status, msg);
      const after = await move(c, from, set(req));
      if (!after) return conflict(res, null, "This campaign changed meanwhile. Reload it.");
      await event(action === "cancel" ? "cancelled" : action === "pause" ? "paused" : "resumed", after, req.userId, { from: c.status });
      res.json(campView(after));
    } catch (err) { fail(res, err); }
  });
}

router.get("/campaigns/:id/results", flagOn, async (req, res) => {
  try {
    const c = await loadCampaign(req, res); if (!c) return;
    res.set("Cache-Control", "no-store").json(await camp.results(c));
  } catch (err) { fail(res, err); }
});

router.get("/campaigns/:id/results.csv", flagOn, async (req, res) => {
  try {
    const c = await loadCampaign(req, res); if (!c) return;
    const name = String(c.name || "campaign").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "campaign";
    res.set("Cache-Control", "no-store").type("text/csv").attachment(`push-campaign-${name}.csv`).send(camp.csv(await camp.results(c)));
  } catch (err) { fail(res, err); }
});


// ── Phase 3: brand promote requests (flag brandPromoteV1 for brands; these admin routes with pushTargeting) ──
// They show in push campaigns as "brand request"; a super admin (push.approve) approves (a normal campaign, source
// "brand_request"), edits (text, cities / universities, date) or declines with a reason.
const promote = require("../services/push/brandPromote");
const promoteFail = (res, err) => {
  const s = err?.status;
  if ([400, 404, 409].includes(s) || err instanceof TypeError) return res.status(s || 400).json({ error: err.message, message: err.message });
  return fail(res, err);
};
const approver = async (req, res) => {
  const user = await User.findById(String(req.userId)).select("role adminAccess").lean();
  if (require("../services/adminAccess").has(user, "push.approve")) return true;
  res.status(403).json({ error: "ADMIN_PERMISSION_REQUIRED", permission: "push.approve", message: "you don't have access to this. ask a super admin." });
  return false;
};
router.get("/brand-requests", flagOn, async (req, res) => {
  try { res.set("Cache-Control", "no-store").json({ items: await promote.listForAdmin() }); } catch (err) { promoteFail(res, err); }
});
router.put("/brand-requests/:id", flagOn, async (req, res) => {
  try {
    if (!(await approver(req, res))) return;
    const r = await promote.edit(req.params.id, req.body || {}, req.userId);
    await recordSafe("push.brand_request.edited", randomUUID(), { actor: req.userId, subject: { kind: "BrandPromoteRequest", id: r._id } });
    res.json(r);
  } catch (err) { promoteFail(res, err); }
});
router.post("/brand-requests/:id/approve", flagOn, async (req, res) => {
  try {
    if (!(await approver(req, res))) return;
    const r = await promote.approve(req.params.id, req.userId);
    await recordSafe("push.brand_request.approved", randomUUID(), { actor: req.userId, subject: { kind: "BrandPromoteRequest", id: r.request._id }, data: { campaignId: r.campaignId } });
    res.json(r);
  } catch (err) { promoteFail(res, err); }
});
router.post("/brand-requests/:id/decline", flagOn, async (req, res) => {
  try {
    if (!(await approver(req, res))) return;
    const r = await promote.decline(req.params.id, req.body?.reason, req.userId);
    await recordSafe("push.brand_request.declined", randomUUID(), { actor: req.userId, subject: { kind: "BrandPromoteRequest", id: r._id } });
    res.json(r);
  } catch (err) { promoteFail(res, err); }
});

// Phase A: the permission each admin route needs (middleware/adminAccess.js; shadow mode until adminRbacEnforce)
require("../middleware/adminAccess").applyPermissions(router, {
  "POST /audience/count": "push.send",
  "GET /audiences": "push.send",
  "POST /audiences": "push.send",
  "GET /audiences/:id": "push.send",
  "PUT /audiences/:id": "push.send",
  "DELETE /audiences/:id": "push.send",
  "GET /campaigns": "push.send",
  "GET /campaigns/deep-links": "push.send",
  "POST /campaigns": "push.send",
  "GET /campaigns/:id": "push.send",
  "PUT /campaigns/:id": "push.send",
  "DELETE /campaigns/:id": "push.send",
  "POST /campaigns/:id/preview": "push.send",
  "POST /campaigns/:id/test": "push.send",
  "POST /campaigns/:id/submit": "push.send",
  "POST /campaigns/:id/approve": "push.approve",
  "POST /campaigns/:id/send": "push.send",
  "POST /campaigns/:id/reschedule": "push.send",
  "POST /campaigns/:id/pause": "push.send",
  "POST /campaigns/:id/resume": "push.send",
  "POST /campaigns/:id/cancel": "push.send",
  "GET /campaigns/:id/results": "push.send",
  "GET /campaigns/:id/results.csv": "push.send",
  "GET /brand-requests": "push.send",
  "PUT /brand-requests/:id": "push.approve",
  "POST /brand-requests/:id/approve": "push.approve",
  "POST /brand-requests/:id/decline": "push.approve",
  "GET /reach": "analytics.view",
}, "adminPush.routes.js");

module.exports = router;
