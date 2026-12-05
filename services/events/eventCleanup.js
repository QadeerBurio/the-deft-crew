// services/events/eventCleanup.js
// Past events are ARCHIVED, never deleted automatically (fix/event-visibility-archive).
//   expirePastEvents()     the hourly sync pass (services/events/eventAggregator.js) and PATCH /api/events/expire (admin):
//                          an event whose end (parsedDate) is before today gets isExpired true + expiredAt: it leaves
//                          every list (feed, latest, search, category, provider, My Campus all ask for isExpired false)
//                          and stays in the database with its registrations, tickets, payments, refunds, disputes,
//                          payment proofs and check-ins. A cancelled or rejected event keeps that status; an approved
//                          (or pending) one becomes "expired". Idempotent (only events not yet archived are touched).
//   purgeExpiredEvents()   MANUAL only (DELETE /api/events/expired, an admin): deletes archived events archived more than
//                          EVENT_EXPIRED_RETENTION_DAYS (7) ago that nothing depends on: no registration, dispute or
//                          payment proof, and not an Event Creator event. Everything else is skipped and counted.
// Before this fix the sync pass also purged every hour, with { expiredAt < 7 days ago OR createdAt < 7 days ago }: an
// event created more than a week before it ended was deleted on the pass that expired it, and its registrations, tickets
// and payment records lost their event. An admin's delete of one event (DELETE /api/events/:id) is unchanged.
const { Event, Registration } = require('../../models/Event');

const KEEP_STATUS = ['cancelled', 'rejected'];

class EventCleanup {
  constructor() {
    this.retentionDays = parseInt(process.env.EVENT_EXPIRED_RETENTION_DAYS || '7', 10);
  }

  /** archive past events (hidden, kept). → the number archived now */
  async expirePastEvents() {
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    // only a valid parsedDate strictly before the start of today
    const past = await Event.find({ isExpired: false, parsedDate: { $ne: null, $lt: startOfToday } }).select('_id status').lean();
    let archived = 0;
    for (const ev of past) {
      const set = { isExpired: true, expiredAt: now };
      if (!KEEP_STATUS.includes(ev.status)) set.status = 'expired';
      const r = await Event.updateOne({ _id: ev._id, isExpired: false }, { $set: set });
      archived += r.modifiedCount || 0;
    }
    if (archived) console.log(`🗄️ [events] archived ${archived} past event(s): hidden from every list, kept with their registrations (never deleted automatically)`);
    return archived;
  }

  /** MANUAL (admin) only. → { deleted, skipped } */
  async purgeExpiredEvents() {
    const cutoff = new Date(Date.now() - this.retentionDays * 86400000);
    const candidates = await Event.find({ isExpired: true, expiredAt: { $ne: null, $lt: cutoff } }).select('_id +ownerMeta').lean();
    if (!candidates.length) return { deleted: 0, skipped: 0 };
    const ids = candidates.map((e) => e._id);
    const used = new Set();
    const mark = (rows) => rows.forEach((id) => used.add(String(id)));
    mark(await Registration.distinct('eventId', { eventId: { $in: ids } }));
    for (const name of ['EventDispute', 'PaymentProof']) {
      let M = null;
      try { M = require(`../../models/${name}`); } catch { M = null; }
      if (M && M.schema.path('eventId')) mark(await M.distinct('eventId', { eventId: { $in: ids } }));
    }
    candidates.forEach((e) => { if (e.ownerMeta?.kind === 'organizer') used.add(String(e._id)); });
    const free = ids.filter((id) => !used.has(String(id)));
    const r = free.length ? await Event.deleteMany({ _id: { $in: free }, isExpired: true }) : { deletedCount: 0 };
    console.log(`🗑️ [events] manual purge: deleted ${r.deletedCount || 0} archived event(s) with nothing attached; kept ${candidates.length - free.length} (registrations, disputes, payment proofs or an organizer event)`);
    return { deleted: r.deletedCount || 0, skipped: candidates.length - free.length };
  }
}

module.exports = new EventCleanup();
