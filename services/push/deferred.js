// services/push/deferred.js — pushes held over quiet hours (23:00–09:00 Karachi) and sent the next morning.
// One queue (models/DeferredPush: a kind and an id, never a student) for:
//   new_event            the "new event near you" push (services/events/newEventPush.js)
//   new_offer_approval   the new-offer push when an admin approves a brand (routes/brandApproval.routes.js)
//   defer(kind, ref, { now })   hold it until the next 09:00 Karachi (the same kind + id twice: one row)
//   tick({ now })               every minute (JOB_DEFERRED_PUSHES, on by default): each due row is claimed (one runner
//                               wins), checked again and sent once, or dropped: the event no longer live, the brand no
//                               longer approved or without an active offer. Nothing due: one query, nothing else.
//                               A runner stopped mid-send: its row is taken up again after LOCK_MS; the senders' own
//                               once-only claims (EventNewPush, BrandOfferPush) keep that from sending twice.
//   start() / stop             the minute timer
// The once-per-event and the 7-day claims are the senders' own, taken only when they actually send. Logs counts only.
const mongoose = require("mongoose");
const { isQuietHour } = require("../../utils/karachiTime");

const LOCK_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 3;
const model = () => mongoose.models.DeferredPush || require("../../models/DeferredPush");

/** the next 09:00 Karachi (UTC+5 all year) after `now` */
function nextMorning(now = new Date()) {
  const k = new Date(now.getTime() + 5 * 3600e3);
  let at = Date.UTC(k.getUTCFullYear(), k.getUTCMonth(), k.getUTCDate(), 9) - 5 * 3600e3;
  if (at <= now.getTime()) at += 24 * 3600e3;
  return new Date(at);
}

async function defer(kind, ref, { now = new Date() } = {}) {
  const dueAt = nextMorning(now);
  try {
    await model().updateOne(
      { kind, ref, status: { $in: ["pending", "sent", "dropped"] } },
      { $set: { status: "pending", dueAt, lockedUntil: null, attempts: 0, result: null } },
      { upsert: true }
    );
  } catch (e) {
    if (e?.code !== 11000) throw e; // 11000: being sent right now: that send stands
  }
  return { deferred: true, dueAt };
}

// each kind: check it again, then send (the sender keeps its own once-only rule) → { sent, total, reason? }
const HANDLERS = {
  async new_event(ref, now) {
    return require("../events/newEventPush").onLive(ref, { now, deferred: true });
  },
  async new_offer_approval(ref, now) {
    const User = mongoose.models.User || require("../../models/User");
    const brand = await User.findOne({ _id: ref, role: "brand" }).select("brandApprovalStatus").lean();
    if (!brand || brand.brandApprovalStatus !== "approved") return { sent: 0, total: 0, reason: "brand_not_approved" };
    const Offer = mongoose.models.Offer || require("../../models/Offer");
    const offer = await Offer.findOne({ brand: ref, status: { $ne: "archived" } }).sort({ createdAt: -1 }).lean();
    if (!offer) return { sent: 0, total: 0, reason: "no_active_offer" };
    return require("../engagement/pushGateway").broadcastNewOffer(offer, { trigger: "approval", now });
  },
};

async function tick({ now = new Date() } = {}) {
  if (isQuietHour(now)) return { idle: true };
  const M = model();
  // a runner that stopped mid-send: its rows are taken up again (the senders' claims stop a second send)
  await M.updateMany({ status: "sending", lockedUntil: { $lt: now } }, { $set: { status: "pending", lockedUntil: null } });
  const out = { sent: 0, dropped: 0, rows: 0 };
  for (;;) {
    const row = await M.findOneAndUpdate(
      { status: "pending", dueAt: { $lte: now } },
      { $set: { status: "sending", lockedUntil: new Date(now.getTime() + LOCK_MS) }, $inc: { attempts: 1 } },
      { returnDocument: "after", sort: { dueAt: 1 } }
    ).lean();
    if (!row) break;
    out.rows += 1;
    let r;
    try {
      r = await HANDLERS[row.kind](row.ref, now);
    } catch (e) {
      const again = row.attempts < MAX_ATTEMPTS;
      await M.updateOne({ _id: row._id }, { $set: { status: again ? "pending" : "dropped", lockedUntil: null, result: { reason: `error_${e?.name || "Error"}` } } });
      if (!again) out.dropped += 1;
      continue;
    }
    const result = { sent: r?.sent || 0, total: r?.total || 0, reason: r?.reason || null };
    await M.updateOne({ _id: row._id }, { $set: { status: result.sent ? "sent" : "dropped", lockedUntil: null, result } });
    if (result.sent) out.sent += 1; else out.dropped += 1;
    console.log(`[deferred-push] ${row.kind}: sent=${result.sent} total=${result.total} reason=${result.reason || "-"}`);
  }
  return out.rows ? out : { idle: true };
}

let timer = null;
let running = false;
function start(everyMs = 60 * 1000) {
  if (timer) return () => {};
  const run = async () => {
    if (running) return;
    running = true;
    try { await tick(); } catch (e) { console.error(`[deferred-push] tick failed (${e?.name || "Error"})`); } finally { running = false; }
  };
  timer = setInterval(run, everyMs);
  timer.unref?.();
  return () => { clearInterval(timer); timer = null; };
}

module.exports = { defer, tick, start, nextMorning, HANDLERS, LOCK_MS };
