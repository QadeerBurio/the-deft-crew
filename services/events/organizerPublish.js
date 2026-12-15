// services/events/organizerPublish.js
// Event Creator Portal (Phase 1): an approved draft goes live, and a live event is cancelled.
//   publish(draftId, admin)   idempotent. The draft's publishedEventId is reserved first (one atomic update), then the
//                             ONE Event with that id is written with an upsert: a retry, a double click or two admins
//                             at once update the same Event and never make a second one. Re-publishing an edit keeps
//                             the same event id, its registrations and seat count. Status approved, source manual,
//                             isImported false, organizer = the workspace name; ownership in ownerMeta (never creator).
//                             Time or venue changes after registrations are sent to the registered students.
//   cancel(draftId, actor)    the event's status becomes "cancelled" (Phase 0): it leaves the feed, registration stops,
//                             registrations and tickets stay. Each registered student gets an in-app notice (its own
//                             push). Organizers never send pushes themselves: these two notices are tdc's.
//                             Phase 3b: a paid event's paid (or paying) registrations become refund_pending and the
//                             notice gives the organizer's refund contact.
//   audit(entry)              one OrganizerAuditLog row (never throws)
const mongoose = require("mongoose");
const { Event, Registration } = require("../../models/Event");
const EventDraft = require("../../models/EventDraft");
const OrganizerWorkspace = require("../../models/OrganizerWorkspace");
const OrganizerAuditLog = require("../../models/OrganizerAuditLog");
const Notification = require("../../models/Notification");
const content = require("./organizerContent");
const paidRules = require("./organizerPaid");

class PublishError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

async function audit(entry) {
  try { await OrganizerAuditLog.create({ ...entry, at: new Date() }); } catch (e) { console.warn("[organizer] audit failed:", e.message); }
}

// every registered student, once (registrations and tickets are never changed here)
async function registeredUserIds(eventId) {
  const rows = await Registration.find({ eventId }).select("userId").lean();
  return [...new Set(rows.map((r) => String(r.userId)).filter(Boolean))];
}
// an in-app notice per student; the Notification model sends its own push (models/Notification.js)
async function notifyStudents(eventId, { title, description, kind, mood = "urgent" }) {
  const ids = await registeredUserIds(eventId);
  let sent = 0;
  for (let i = 0; i < ids.length; i += 25) {
    const batch = ids.slice(i, i + 25);
    const results = await Promise.allSettled(batch.map((recipient) => Notification.create({
      recipient, title, description, type: "Event", mood,
      metadata: { kind, eventId: String(eventId), route: "Events", params: { openEventId: String(eventId) } }, // the app opens the event (Events.js useOpenFromParams)
    })));
    sent += results.filter((r) => r.status === "fulfilled").length;
  }
  return { students: ids.length, sent };
}

async function publish(draftId, admin) {
  let draft = await EventDraft.findById(draftId);
  if (!draft) throw new PublishError(404, "NOT_FOUND", "Draft not found");
  if (draft.cancel?.status === "cancelled") throw new PublishError(409, "CANCELLED", "This event was cancelled");
  const workspace = await OrganizerWorkspace.findById(draft.workspaceId).lean();
  if (!workspace || workspace.status !== "active") throw new PublishError(409, "WORKSPACE_NOT_ACTIVE", "The organizer isn't active");

  // 1. reserve the event id once (a retry finds it already there)
  if (!draft.publishedEventId) {
    await EventDraft.updateOne({ _id: draft._id, publishedEventId: null }, { $set: { publishedEventId: new mongoose.Types.ObjectId() } });
    draft = await EventDraft.findById(draftId);
  }
  const eventId = draft.publishedEventId;
  const before = await Event.findById(eventId).lean();
  if (before && before.status === "cancelled") throw new PublishError(409, "CANCELLED", "This event was cancelled");
  const booked = before?.registeredCount || 0;
  // Phase 3b: a paid draft needs eventPaidV1 for the owner, and the new-organizer cap (checked again here)
  const paid = { on: await paidRules.ownerPaidOn(workspace._id), caps: await paidRules.capsFor(workspace._id) };
  const errs = content.submitErrors(content.plain(draft.content), { workspaceId: String(workspace._id), registeredCount: booked, published: !!before, paid });
  if (errs.length) throw new PublishError(400, "INVALID_CONTENT", errs[0]);

  // 2. the one Event: created with this id, or updated in place (counts, status history and registrations untouched)
  const fields = content.toEventFields(draft.content, workspace);
  // Phase 2: the audience is locked once students have registered (registrations may have come during the review)
  if (before && require("./audience").audienceChanged(before, fields) && (booked > 0 || (await Registration.exists({ eventId })))) {
    throw new PublishError(409, "AUDIENCE_LOCKED", require("./audience").LOCKED);
  }
  // Phase 3b: the price is locked once students have registered (they paid that price)
  if (before && (before.fee?.amount || 0) !== (fields.fee?.amount || 0) && (booked > 0 || (await Registration.exists({ eventId })))) {
    throw new PublishError(409, "PRICE_LOCKED", "The price can't change after students have registered");
  }
  await Event.findOneAndUpdate(
    { _id: eventId },
    {
      $set: { ...fields, status: "approved", source: "manual", isImported: false, isExpired: false, lastSynced: new Date() },
      $setOnInsert: {
        sourceId: `manual-${eventId}`, registeredCount: 0, viewCount: 0, createdAt: new Date(), creator: null,
        ownerMeta: { kind: "organizer", workspaceId: workspace._id, draftId: draft._id },
      },
    },
    { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
  );

  // 3. what students now see, on the draft
  const republish = !!before;
  const prevContent = draft.publishedContent ? content.plain(draft.publishedContent) : null;
  const changed = republish && prevContent ? content.sensitiveChanges(prevContent, draft.content, booked) : [];
  const now = new Date();
  await EventDraft.updateOne({ _id: draft._id }, {
    $set: { status: "approved", publishedVersion: draft.version, publishedAt: now, publishedContent: content.plain(draft.content), sensitiveChanges: [] },
  });
  await audit({ workspaceId: workspace._id, actorId: admin, actorKind: "admin", action: republish ? "event.republished" : "event.published", draftId: draft._id, eventId, meta: { version: draft.version, changed } });

  // 4. time / venue changed after students registered: tell them
  let notice = null;
  const moved = changed.filter((k) => k === "time" || k === "venue");
  // Phase 3b: payment proofs are deleted 180 days after the event ends (the end may have moved)
  if (republish && (before.endAt?.toString() !== fields.endAt?.toString() || before.startAt?.toString() !== fields.startAt?.toString())) await paidRules.moveRetention(eventId, fields);
  if (moved.length) {
    const what = moved.length === 2 ? "time and venue" : moved[0];
    notice = await notifyStudents(eventId, {
      title: `${fields.title}: the ${what} changed`,
      description: `${fields.title} is now ${moved.includes("time") ? `on ${fields.date}` : ""}${moved.length === 2 ? " at " : ""}${moved.includes("venue") ? `${fields.location}${fields.city ? `, ${fields.city}` : ""}` : ""}. Your registration and ticket stay the same.`,
      kind: "event_changed",
      mood: "urgent",
    });
    await audit({ workspaceId: workspace._id, actorId: admin, actorKind: "admin", action: "event.students_notified", draftId: draft._id, eventId, meta: { changed: moved, students: notice.students } });
  }
  // placePushEvents (off: nothing): the first publish announces the event; a re-publish (an edit) never does
  if (!republish) require("./newEventPush").onLiveLater(eventId);
  return { eventId: String(eventId), republished: republish, changed, notice };
}

/** actor: { id, kind: "organizer" | "admin" } */
async function cancel(draftId, actor, reason = "") {
  const draft = await EventDraft.findById(draftId);
  if (!draft) throw new PublishError(404, "NOT_FOUND", "Draft not found");
  if (draft.cancel?.status === "cancelled") return { eventId: draft.publishedEventId ? String(draft.publishedEventId) : null, alreadyCancelled: true };
  const now = new Date();
  let notice = null;
  if (draft.publishedEventId) {
    const r = await Event.updateOne({ _id: draft.publishedEventId, status: { $ne: "cancelled" } }, { $set: { status: "cancelled", cancelledAt: now, cancelledBy: actor.id } });
    if (r.modifiedCount) {
      const ev = await Event.findById(draft.publishedEventId).select("title date fee refundContact").lean();
      // Phase 3b: a paid event: everyone who paid (or whose payment is waiting) is owed a refund by the organizer
      const paidEvent = (ev?.fee?.amount || 0) > 0;
      const refunds = paidEvent ? await paidRules.openRefunds(draft.publishedEventId, now) : 0;
      notice = await notifyStudents(draft.publishedEventId, {
        title: `${ev?.title || "An event"} is cancelled`,
        description: paidEvent
          ? `${ev?.title || "This event"}${ev?.date && ev.date !== "TBA" ? ` (${ev.date})` : ""} has been cancelled by the organizer. If you paid, the organizer owes you a refund${ev.refundContact ? `: contact ${ev.refundContact}` : ""}. You can report a problem from your ticket.`
          : `${ev?.title || "This event"}${ev?.date && ev.date !== "TBA" ? ` (${ev.date})` : ""} has been cancelled by the organizer. You don't need to do anything.`,
        kind: "event_cancelled",
        mood: "urgent",
      });
      if (refunds) await audit({ workspaceId: draft.workspaceId, actorId: actor.id, actorKind: actor.kind, action: "refunds.opened", draftId: draft._id, eventId: draft.publishedEventId, meta: { registrations: refunds } });
    }
  }
  await EventDraft.updateOne({ _id: draft._id }, { $set: { "cancel.status": "cancelled", "cancel.cancelledAt": now, "cancel.cancelledBy": actor.id, ...(reason ? { "cancel.reason": String(reason).slice(0, 500) } : {}) } });
  await audit({ workspaceId: draft.workspaceId, actorId: actor.id, actorKind: actor.kind, action: "event.cancelled", draftId: draft._id, eventId: draft.publishedEventId || null, note: String(reason || "").slice(0, 500), meta: notice ? { students: notice.students } : null });
  return { eventId: draft.publishedEventId ? String(draft.publishedEventId) : null, notice };
}

module.exports = { publish, cancel, audit, notifyStudents, registeredUserIds, PublishError };
