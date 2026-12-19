// services/push/campaignJob.js — push targeting phase 2 (flag pushTargeting): sends push campaigns.
// Every minute (server.js, JOB_PUSH_CAMPAIGNS): with pushTargeting not configured anywhere it does nothing (no
// database read). Otherwise:
//   1. a scheduled campaign whose scheduleAt has come is started (status sending)
//   2. it takes the lease (lockedUntil) on one sending campaign and sends up to MAX_BATCHES batches of 200 students,
//      by _id after cursor.lastUserId, each through pushGateway.send as a broadcast with the campaign id (so
//      PushLog rows carry it); alsoInbox adds an inbox row with metadata.skipPush (no second push)
//   3. the cursor and the counts are saved after each batch (a restart resumes after the last saved batch; anyone in
//      that batch who already has this campaign's push is left out); pause and cancel are read again before each batch
//   4. in quiet hours it stops and waits until 09:00 Karachi (PUSH_CAMPAIGN_RESUME_HOUR) before going on
// A campaign whose creator no longer has pushTargeting is left alone. Logs counts only, never a student.
const mongoose = require("mongoose");
const flags = require("../../config/featureFlags");

const BATCH = 200;
const MAX_BATCHES = 10; // up to 2,000 students a minute
const LEASE_MS = 5 * 60 * 1000;
const FLAG = "pushTargeting";

const model = (name, file) => mongoose.models[name] || require(`../../models/${file}`);
const flagOnFor = (c) => flags.isEnabled(FLAG, { id: String(c.createdBy), role: "admin" });
const reasonKey = (r) => String(r || "unknown").replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 40) || "unknown";

/** a notification about this campaign in the student's inbox (no push: the campaign already sent one) */
async function toInbox(c, userId, title, body) {
  const Notification = model("Notification", "Notification");
  const { appParams } = require("./campaigns");
  await Notification.create({
    recipient: userId, title, description: body, type: "Promotion",
    metadata: { skipPush: true, campaignId: String(c._id), route: c.deepLink?.route || "Home", params: appParams(c.deepLink) },
  });
}

/** one batch: → { done, sent, failed, skipped, inbox, last } */
async function sendBatch(c, q, now, gateway) {
  const User = model("User", "User");
  const { render, appParams } = require("./campaigns");
  const after = c.cursor?.lastUserId;
  const page = await User.find(after ? { $and: [q, { _id: { $gt: after } }] } : q).select("_id name universityName city").sort({ _id: 1 }).limit(BATCH).lean();
  // a run that stopped in the middle of a batch (a crash, a deploy) saved no cursor for it: whoever already has this
  // campaign's push is left out, so nobody gets it twice
  const already = new Set((page.length ? await model("PushLog", "PushLog").distinct("user", { campaign: c._id, user: { $in: page.map((u) => u._id) } }) : []).map(String));
  const todo = page.filter((u) => !already.has(String(u._id)));
  const out = { done: page.length < BATCH, sent: 0, failed: 0, inbox: 0, skipped: {}, last: page.length ? page[page.length - 1]._id : after, n: todo.length, repeats: already.size };
  const data = { route: c.deepLink?.route || "Home", params: appParams(c.deepLink), campaignId: String(c._id) };
  for (const u of todo) {
    const title = render(c.title, u); const body = render(c.body, u);
    let r;
    try {
      // important: past the daily / weekly marketing caps (essential), in the budget's "relevant" class
      r = await gateway.send(u._id, { type: "campaign", pref: c.category, title, body, data, budgetClass: c.important ? "relevant" : "broadcast", essential: !!c.important, campaignId: String(c._id) });
    } catch (e) {
      r = { sent: false, reason: "exception" };
    }
    if (r?.sent) out.sent += 1;
    else if (["send_failed", "exception"].includes(r?.reason) || r?.error) out.failed += 1;
    else { const k = reasonKey(r?.reason); out.skipped[k] = (out.skipped[k] || 0) + 1; }
    if (c.alsoInbox) {
      try { await toInbox(c, u._id, title, body); out.inbox += 1; } catch (e) { console.warn(`[push campaigns] inbox row not added (${e?.name})`); }
    }
  }
  return out;
}

/** start a due scheduled campaign, take one lease and send; → what happened (counts only) */
async function tick({ now = new Date(), gateway = null, maxBatches = MAX_BATCHES } = {}) {
  if (!flags.pilotConfigured(FLAG)) return { idle: "flag_off" };
  const PushCampaign = model("PushCampaign", "PushCampaign");
  const { isQuietHour } = require("../../utils/karachiTime");
  const cfg = require("../../config/engagement.config");
  const { nextResume } = require("./campaigns");
  gateway = gateway || require("../engagement/pushGateway");

  // 1. due scheduled campaigns start (their creator must still have the flag)
  for (const c of await PushCampaign.find({ status: "scheduled", scheduleAt: { $lte: now } }).select("_id createdBy").limit(20).lean()) {
    if (!flagOnFor(c)) continue;
    const r = await PushCampaign.updateOne({ _id: c._id, status: "scheduled", scheduleAt: { $lte: now } }, { $set: { status: "sending", startedAt: now, lockedUntil: null, waitUntil: null } });
    if (r.modifiedCount) await require("../domainEvents").recordSafe("push.campaign.started", `${c._id}:start`, { actor: null, subject: { kind: "PushCampaign", id: c._id } });
  }

  // 2. the lease on one sending campaign (oldest first)
  const free = { $or: [{ lockedUntil: null }, { lockedUntil: { $lt: now } }] };
  const ready = { $or: [{ waitUntil: null }, { waitUntil: { $lte: now } }] };
  const candidates = await PushCampaign.find({ status: "sending", $and: [free, ready] }).select("_id createdBy").sort({ startedAt: 1 }).limit(5).lean();
  let c = null;
  for (const x of candidates) {
    if (!flagOnFor(x)) continue;
    const r = await PushCampaign.updateOne({ _id: x._id, status: "sending", $and: [free, ready] }, { $set: { lockedUntil: new Date(+now + LEASE_MS) } });
    if (r.modifiedCount) { c = await PushCampaign.findById(x._id).lean(); break; }
  }
  if (!c) return { idle: "nothing_to_send" };

  const release = (set = {}) => PushCampaign.updateOne({ _id: c._id }, { $set: { lockedUntil: null, ...set } });
  try {
    if (isQuietHour(now, cfg.push)) {
      const until = nextResume(now);
      await release({ waitUntil: until });
      return { campaign: String(c._id), waiting: until.toISOString() };
    }
    const audience = require("./audience");
    const q = await audience.userQuery(audience.clean(c.audienceSnapshot?.filters || {}), { now });
    let batches = 0; let sent = 0;
    for (; batches < maxBatches; batches += 1) {
      const fresh = await PushCampaign.findById(c._id).select("status cursor").lean();
      if (!fresh || fresh.status !== "sending") { await release(); return { campaign: String(c._id), stopped: fresh?.status || "gone", batches, sent }; }
      c.cursor = fresh.cursor;
      const b = await sendBatch(c, q, now, gateway);
      const inc = { "counts.targeted": b.n, "counts.sent": b.sent, "counts.failed": b.failed, "counts.inbox": b.inbox, "cursor.batches": b.n + b.repeats ? 1 : 0 };
      for (const [k, v] of Object.entries(b.skipped)) inc[`counts.skipped.${k}`] = v;
      // a pause / cancel that came in during the batch keeps its status (the cursor and counts are still saved)
      await PushCampaign.updateOne({ _id: c._id }, { $inc: inc, $set: { "cursor.lastUserId": b.last || null, lockedUntil: b.done ? null : new Date(Date.now() + LEASE_MS) } });
      if (b.done) await PushCampaign.updateOne({ _id: c._id, status: "sending" }, { $set: { status: "sent", finishedAt: new Date() } });
      sent += b.sent;
      if (b.done) {
        await require("../domainEvents").recordSafe("push.campaign.sent", `${c._id}:sent`, { actor: null, subject: { kind: "PushCampaign", id: c._id } });
        return { campaign: String(c._id), finished: true, batches: batches + 1, sent };
      }
    }
    await release();
    return { campaign: String(c._id), batches, sent };
  } catch (e) {
    await release().catch(() => {});
    console.error(`[push campaigns] batch failed (${e?.name})`);
    return { campaign: String(c._id), error: e?.name || "Error" };
  }
}

let timer = null;
let running = false;
function start(everyMs = 60 * 1000) {
  if (timer) return () => {};
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const r = await tick();
      if (r && !r.idle) console.log(`[push campaigns] ${JSON.stringify(r)}`);
    } catch (e) {
      console.error(`[push campaigns] tick failed (${e?.name})`);
    } finally { running = false; }
  };
  timer = setInterval(run, everyMs);
  timer.unref?.();
  return () => { clearInterval(timer); timer = null; };
}

module.exports = { tick, start, BATCH, MAX_BATCHES, _test: { sendBatch } };
