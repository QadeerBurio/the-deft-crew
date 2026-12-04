// services/events/organizerEmails.js — Event Creator Phase 3a (flag eventTeamV1): e-mails to organizers, through the
// existing mailer at NORMAL priority (utils/mailer.js: never in the reserve kept for sign-up and password codes).
//   applicationDecided(workspace, "approved" | "rejected", reason)
//   eventReviewed(draft, "approved" | "changes_requested", notes)
//   runDaily({ now })      the opt-in daily registration summary (notificationPrefs.dailySummary), only to workspaces
//                          with new registrations in the last 24 hours. start(): daily at 20:00 Karachi, once across
//                          servers (JobLock "organizer_digest:<day>"), JOB_ORGANIZER_DIGEST.
// Sent to the owner's account e-mail. Only when eventTeamV1 is on for the owner; decisions also need the workspace's
// reviewEmails preference (on by default). Never throws: a failed e-mail is logged, the decision stands.
const OrganizerWorkspace = require("../../models/OrganizerWorkspace");
const OrganizerMembership = require("../../models/OrganizerMembership");
const EventDraft = require("../../models/EventDraft");
const { Event, Registration } = require("../../models/Event");
const flags = require("../../config/featureFlags");

const PORTAL = () => (process.env.PORTAL_BASE_URL || "https://gettdc.pk").replace(/\/$/, "");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const page = (title, body) => `<!doctype html><html><body style="margin:0;background:#FAF8F3;font-family:Arial,Helvetica,sans-serif;color:#111111">
<div style="max-width:560px;margin:0 auto;padding:24px">
<div style="font-size:22px;font-weight:700">tdc<span style="color:#F9C349">.</span></div>
<h1 style="font-size:20px;margin:18px 0 8px">${esc(title)}<span style="color:#F9C349">.</span></h1>
${body}
<p style="font-size:12px;color:#6b6b6b;margin-top:28px">You get this because you run events on tdc. Change e-mails in Event Creator → Settings.</p>
</div></body></html>`;
const button = (href, label) => `<p style="margin:20px 0"><a href="${esc(href)}" style="background:#111111;color:#FAF8F3;text-decoration:none;padding:12px 18px;border-radius:10px;font-weight:700;display:inline-block">${esc(label)}</a></p>`;

/** the owner's account (e-mail, id, role) of a workspace */
async function ownerOf(workspaceId) {
  const m = await OrganizerMembership.findOne({ workspaceId, role: "owner" }).select("userId").lean();
  if (!m) return null;
  return require("../../models/User").findById(m.userId).select("email name role").lean();
}
const teamOn = (owner) => !!owner && flags.isEnabled("eventTeamV1", { id: String(owner._id), role: owner.role });

async function send(to, subject, html, text, kind) {
  try {
    const { sendMail } = require("../../utils/mailer");
    await sendMail({ to, subject, html, text, kind }); // normal priority (no "critical")
    return true;
  } catch (e) {
    console.warn(`[organizer-email] ${kind} not sent: ${e.code || ""} ${e.message}`);
    return false;
  }
}

async function applicationDecided(workspace, decision, reason = "") {
  try {
    if (!workspace || !["approved", "rejected"].includes(decision)) return false;
    if (workspace.notificationPrefs?.reviewEmails === false) return false;
    const owner = await ownerOf(workspace._id);
    if (!teamOn(owner) || !owner.email) return false;
    const approved = decision === "approved";
    const subject = approved ? `Your Events workspace "${workspace.name}" is approved` : `Your Events application for "${workspace.name}"`;
    const body = approved
      ? `<p>You can now create events for students. Each event is reviewed by tdc before it goes live.</p>${button(`${PORTAL()}/event-creator`, "open Event Creator")}`
      : `<p>We couldn't approve this application.</p>${reason ? `<p style="background:#fff;border-radius:10px;padding:12px"><b>Reason:</b> ${esc(reason)}</p>` : ""}<p>You can apply again from the portal with the details fixed.</p>`;
    const text = approved ? `Your Events workspace "${workspace.name}" is approved. Open ${PORTAL()}/event-creator` : `We couldn't approve the Events application for "${workspace.name}".${reason ? ` Reason: ${reason}` : ""}`;
    return send(owner.email, subject, page(approved ? "you're approved" : "application not approved", body), text, approved ? "organizer_application_approved" : "organizer_application_rejected");
  } catch (e) { console.warn("[organizer-email] application:", e.message); return false; }
}

async function eventReviewed(draft, decision, notes = "") {
  try {
    if (!draft || !["approved", "changes_requested"].includes(decision)) return false;
    const ws = await OrganizerWorkspace.findById(draft.workspaceId).lean();
    if (!ws || ws.notificationPrefs?.reviewEmails === false) return false;
    const owner = await ownerOf(ws._id);
    if (!teamOn(owner) || !owner.email) return false;
    const title = draft.content?.title || "your event";
    const link = `${PORTAL()}/event-creator/events/${draft._id}`;
    const approved = decision === "approved";
    const subject = approved ? `"${title}" is live on tdc` : `Changes requested for "${title}"`;
    const body = approved
      ? `<p><b>${esc(title)}</b> was approved and students can see it now.</p>${button(link, "see the event")}`
      : `<p>tdc's reviewer asked for changes to <b>${esc(title)}</b> before it can go live.</p>${notes ? `<p style="background:#fff;border-radius:10px;padding:12px">${esc(notes)}</p>` : ""}${button(link, "edit the event")}`;
    const text = approved ? `"${title}" was approved and is live. ${link}` : `Changes requested for "${title}": ${notes} ${link}`;
    return send(owner.email, subject, page(approved ? "your event is live" : "changes requested", body), text, approved ? "organizer_event_approved" : "organizer_event_changes");
  } catch (e) { console.warn("[organizer-email] review:", e.message); return false; }
}

/** the summary of one workspace for the last 24 hours, or null (no new registrations) */
async function summaryOf(ws, now) {
  const drafts = await EventDraft.find({ workspaceId: ws._id, publishedEventId: { $ne: null } }).select("publishedEventId").lean();
  if (!drafts.length) return null;
  const events = await Event.find({ _id: { $in: drafts.map((d) => d.publishedEventId) }, status: "approved" }).select("title registeredCount capacity startAt").lean();
  if (!events.length) return null;
  const since = new Date(now.getTime() - 24 * 3600e3);
  const rows = [];
  let fresh = 0;
  for (const ev of events) {
    const n = await Registration.countDocuments({ eventId: ev._id, createdAt: { $gte: since } });
    fresh += n;
    rows.push({ title: ev.title, today: n, total: ev.registeredCount || 0, seatsLeft: ev.capacity == null ? null : Math.max(0, ev.capacity - (ev.registeredCount || 0)) });
  }
  return fresh ? { rows, fresh } : null;
}

async function runDaily({ now = new Date() } = {}) {
  const out = { workspaces: 0, sent: 0, skipped: 0 };
  const list = await OrganizerWorkspace.find({ status: "active", "notificationPrefs.dailySummary": true }).lean();
  for (const ws of list) {
    out.workspaces++;
    try {
      const owner = await ownerOf(ws._id);
      if (!teamOn(owner) || !owner.email) { out.skipped++; continue; }
      const s = await summaryOf(ws, now);
      if (!s) { out.skipped++; continue; }
      const table = s.rows.map((r) => `<tr><td style="padding:6px 8px">${esc(r.title)}</td><td style="padding:6px 8px;text-align:right">+${r.today}</td><td style="padding:6px 8px;text-align:right">${r.total}</td><td style="padding:6px 8px;text-align:right">${r.seatsLeft == null ? "–" : r.seatsLeft}</td></tr>`).join("");
      const body = `<p>${s.fresh} new registration${s.fresh === 1 ? "" : "s"} in the last 24 hours.</p><table style="width:100%;border-collapse:collapse;background:#fff;border-radius:10px;font-size:14px"><tr style="text-align:left"><th style="padding:6px 8px">event</th><th style="padding:6px 8px;text-align:right">new</th><th style="padding:6px 8px;text-align:right">total</th><th style="padding:6px 8px;text-align:right">seats left</th></tr>${table}</table>${button(`${PORTAL()}/event-creator`, "open Event Creator")}`;
      const text = `${s.fresh} new registrations in the last 24 hours. ` + s.rows.map((r) => `${r.title}: +${r.today} (total ${r.total})`).join("; ");
      if (await send(owner.email, `${ws.name}: ${s.fresh} new registration${s.fresh === 1 ? "" : "s"} today`, page("today's registrations", body), text, "organizer_daily_summary")) out.sent++;
    } catch (e) { console.warn(`[organizer-email] summary for ${ws._id}: ${e.message}`); }
  }
  console.log(`[organizer-email] daily summary: ${out.sent} sent, ${out.skipped} skipped, ${out.workspaces} opted in`);
  return out;
}

let started = false;
function start() {
  if (started) return;
  started = true;
  const cron = require("node-cron");
  const JobLock = require("../../models/JobLock");
  const { dayKey } = require("../../utils/karachiTime");
  cron.schedule("0 20 * * *", async () => {
    try {
      await JobLock.create({ _id: `organizer_digest:${dayKey()}`, lockedAt: new Date(), owner: process.env.HOSTNAME || "local" });
    } catch (err) {
      if (err?.code === 11000) return;
      console.error("[organizer-email] lock failed:", err.message);
      return;
    }
    try { await runDaily(); } catch (e) { console.error("[organizer-email] daily failed:", e.message); }
  }, { timezone: "Asia/Karachi" });
}

module.exports = { applicationDecided, eventReviewed, runDaily, start, _test: { summaryOf, esc } };
