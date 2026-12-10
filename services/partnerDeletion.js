// services/partnerDeletion.js
// Account deletion for employers ("employee") and event organizers ("organizer") (feat/partner-delete, owner
// 10 Dec 2026). services/accountDeletion.js runs these inside its transaction, next to the steps every account gets
// (posts, chats, notifications, connections, …). What is kept is only what the law or other people's records need,
// without the person (the deletion's placeholder id), each with a stated period:
//   - hiring billing events (EmployerHiringBillingEvent): amounts and dates, 6 years (tax records), then deleted (TTL)
//   - organizer agreement acceptances: version, date and workspace name, 6 years (proof of the terms), then deleted
//   - students' own records stay theirs: applications, interviews, offers and outcomes keep their stages and dates
//     (the student's history), with the employer replaced; a past event and its tickets stay for the people who went
//   - a paid event's open refunds and disputes stay until they are settled (an admin follows them up)
//   - the organizer activity log (OrganizerAuditLog): append-only, ids / actions / dates, no personal data; the
//     deleted account's entries and those of the workspaces it owned are removed 2 years after the deletion (TTL)
// Everything else goes: jobs are taken down (archived, contact details cleared), company verification and its
// documents, hiring access, plan requests, workspaces, team memberships, invites, drafts, verification documents.
//
// Before the transaction (beforeDelete): an organizer's upcoming published events are cancelled with the normal
// cancel flow (services/events/organizerPublish.js cancel): students registered hear first, paid events open refunds.
// After it (afterDelete): students with an open application, interview or offer hear that the employer left.
const OrganizerMembership = require("../models/OrganizerMembership");
const OrganizerWorkspace = require("../models/OrganizerWorkspace");
const OrganizerTeamMember = require("../models/OrganizerTeamMember");
const OrganizerInvite = require("../models/OrganizerInvite");
const OrganizerAgreementAcceptance = require("../models/OrganizerAgreementAcceptance");
const OrganizerVerificationDocument = require("../models/OrganizerVerificationDocument");
const EventDraft = require("../models/EventDraft");
const { Event } = require("../models/Event");
const Job = require("../models/Job");
const JobApplication = require("../models/JobApplication");
const JobEmbedding = require("../models/JobEmbedding");
const CareerJobAlert = require("../models/CareerJobAlert");
const CareerApplicationEvent = require("../models/CareerApplicationEvent");
const CareerInterview = require("../models/CareerInterview");
const CareerOffer = require("../models/CareerOffer");
const CareerOutcome = require("../models/CareerOutcome");
const CareerMatchSnapshot = require("../models/CareerMatchSnapshot");
const CareerApplicationResumeAttachment = require("../models/CareerApplicationResumeAttachment");
const CareerNotificationOutbox = require("../models/CareerNotificationOutbox");
const CareerRating = require("../models/CareerRating");
const CareerRatingReport = require("../models/CareerRatingReport");
const EmployerCompanyVerification = require("../models/EmployerCompanyVerification");
const EmployerVerificationDocument = require("../models/EmployerVerificationDocument");
const EmployerHiringAccess = require("../models/EmployerHiringAccess");
const EmployerPlanRequest = require("../models/EmployerPlanRequest");
const EmployerHiringTrial = require("../models/EmployerHiringTrial");
const EmployerHiringBillingEvent = require("../models/EmployerHiringBillingEvent");
const Notification = require("../models/Notification");
const OrganizerAuditLog = require("../models/OrganizerAuditLog");

const PARTNER_ROLES = new Set(["employee", "organizer"]);
const LEGAL_YEARS = 6;
const DELETED_EMAIL = "deleted@tdc.invalid";
const OPEN_APPLICATION = ["pending", "reviewed", "shortlisted", "interview"];
const OPEN_INTERVIEW = ["invited", "accepted", "reschedule_requested"];
const legalUntil = (now) => { const d = new Date(now); d.setFullYear(d.getFullYear() + LEGAL_YEARS); return d; };
const LOG_YEARS = OrganizerAuditLog.RETENTION_YEARS_AFTER_DELETION; // 2
const logUntil = (now) => { const d = new Date(now); d.setFullYear(d.getFullYear() + LOG_YEARS); return d; };
const same = (a, b) => a != null && String(a._id || a) === String(b);

// the workspaces this account owns (organizer accounts, and any account that applied as an organizer)
async function ownedWorkspaceIds(id, session) {
  const rows = await OrganizerMembership.find({ userId: id }).session(session || null).select("workspaceId").lean();
  return rows.map((r) => r.workspaceId);
}

// ── before the transaction: cancel upcoming published events (students hear first) ──
async function beforeDelete(user, now = new Date()) {
  const out = { eventsCancelled: 0, studentsNotified: 0 };
  const workspaceIds = await ownedWorkspaceIds(user._id);
  if (!workspaceIds.length) return out;
  const drafts = await EventDraft.find({ workspaceId: { $in: workspaceIds }, publishedEventId: { $ne: null } }).select("_id publishedEventId cancel").lean();
  const { cancel } = require("./events/organizerPublish");
  for (const d of drafts) {
    if (d.cancel?.status === "cancelled") continue;
    const ev = await Event.findById(d.publishedEventId).select("status startAt endAt parsedDate expiredAt").lean();
    if (!ev || ev.status === "cancelled") continue;
    const ends = ev.endAt || ev.startAt || ev.parsedDate;
    if (ev.expiredAt || (ends && new Date(ends) < now)) continue; // already happened: stays for the people who went
    const r = await cancel(d._id, { id: user._id, kind: "organizer" }, "the organizer deleted their account");
    out.eventsCancelled += 1;
    out.studentsNotified += r?.notice?.students || 0;
  }
  return out;
}

// ── inside the transaction ──
async function inDatabase({ id, role, ghost, session, upd, del, add, now }) {
  const o = { session };
  const notices = []; // sent after the commit (afterDelete), so they carry a push
  await employerSteps({ id, ghost, session, o, upd, del, add, now, notices, isEmployer: role === "employee" });
  await organizerSteps({ id, ghost, session, o, upd, del, add, now });
  return notices;
}

async function employerSteps({ id, ghost, session, o, upd, del, add, now, notices, isEmployer }) {
  const q = (query) => query.session(session).lean();
  // jobs: taken down for good (archived, so students' applications keep their job title and company), contact cleared
  const jobs = await q(Job.find({ postedBy: id }).select("_id title companyName"));
  const jobIds = jobs.map((j) => j._id);
  const jobById = new Map(jobs.map((j) => [String(j._id), j]));
  if (jobIds.length) {
    const open = await q(JobApplication.find({ jobId: { $in: jobIds }, status: { $in: OPEN_APPLICATION } }).select("userId jobId"));
    for (const a of open) {
      const job = jobById.get(String(a.jobId));
      notices.push({ recipient: a.userId, type: "Application Status", title: "a job you applied to closed", description: `${job?.title || "A job"}${job?.companyName ? ` at ${job.companyName}` : ""} closed: the employer left tdc. Your application stays in your history.` });
    }
    await upd(Job, { _id: { $in: jobIds } }, { $set: { active: false, archivedAt: now, archivedReason: "account-deleted", archivedBy: null, postedBy: ghost, email: DELETED_EMAIL, companyLogo: "", companyWebsite: "" } }, "archived");
    await del(JobEmbedding, { jobId: { $in: jobIds } });
    await del(CareerJobAlert, { job: { $in: jobIds } });
  }

  // interviews and offers still open are cancelled / withdrawn; the student hears after the commit
  const interviews = await q(CareerInterview.find({ employer: id, status: { $in: OPEN_INTERVIEW }, startsAt: { $gte: now } }).select("candidate"));
  for (const i of interviews) notices.push({ recipient: i.candidate, type: "Interview", title: "interview cancelled", description: "An interview you had coming up was cancelled: the employer left tdc." });
  if (interviews.length) await upd(CareerInterview, { _id: { $in: interviews.map((i) => i._id) } }, { $set: { status: "cancelled" } }, "cancelled");
  const offers = await q(CareerOffer.find({ employer: id, status: "sent" }).select("candidate"));
  for (const x of offers) notices.push({ recipient: x.candidate, type: "Application Status", title: "offer withdrawn", description: "A job offer you had open was withdrawn: the employer left tdc." });
  if (offers.length) await upd(CareerOffer, { _id: { $in: offers.map((x) => x._id) } }, { $set: { status: "withdrawn" } }, "withdrawn");

  // the hiring timeline stays the student's, without the employer (as the 2-year retention does)
  await upd(CareerApplicationEvent, { employer: id }, { $set: { employer: ghost } }, "anonymised");
  await upd(CareerApplicationEvent, { actor: id }, { $set: { actor: ghost }, $unset: { "metadata.note": "", "metadata.internalNote": "", "metadata.reason": "", "metadata.message": "", "metadata.location": "", "metadata.meetingLink": "" } }, "anonymised");
  await upd(CareerInterview, { employer: id }, { $set: { employer: ghost, location: "", meetingLink: "", note: "" } }, "anonymised");
  await upd(CareerOffer, { employer: id }, { $set: { employer: ghost } }, "anonymised");
  await upd(CareerOutcome, { employer: id }, { $set: { employer: ghost } }, "anonymised");
  await del(CareerMatchSnapshot, { employer: id }); // the employer's copy of the match evidence
  await del(CareerApplicationResumeAttachment, { employerId: id }); // resumes students sent this employer
  await del(CareerNotificationOutbox, { recipient: id });
  // ratings they wrote or got, and reports on them
  const ratings = (await q(CareerRating.find({ $or: [{ rater: id }, { ratee: id }, { employer: id }] }).select("_id"))).map((r) => r._id);
  await del(CareerRatingReport, { $or: [{ rating: { $in: ratings } }, { reporter: id }] });
  await del(CareerRating, { _id: { $in: ratings } });

  // company details, verification and its documents, hiring access, plan requests
  await del(EmployerCompanyVerification, { employerUserId: id });
  await del(EmployerVerificationDocument, { employerUserId: id });
  await del(EmployerHiringAccess, { employerUserId: id });
  await del(EmployerPlanRequest, { employerUserId: id });
  // the company's free hire (shared by its employer accounts) stays; only who switched it on is replaced
  const trials = await q(EmployerHiringTrial.find({ $or: [{ activatedBy: id }, { "history.by": id }] }).select("activatedBy history"));
  for (const t of trials) {
    const history = (t.history || []).map((h) => (same(h.by, id) ? { ...h, by: ghost } : h));
    await EmployerHiringTrial.updateOne({ _id: t._id }, { $set: { activatedBy: same(t.activatedBy, id) ? ghost : t.activatedBy, history } }, o);
    add("employerhiringtrials", "anonymised", 1);
  }
  // billing: kept without the person for 6 years (tax records), then deleted by the TTL index
  await upd(EmployerHiringBillingEvent, { employerUserId: id }, { $set: { employerUserId: ghost, note: "", retainUntil: legalUntil(now) } }, "keptForLaw");
  if (isEmployer) add("users", "employer", 1);
}

async function organizerSteps({ id, ghost, session, o, upd, del, add, now }) {
  const q = (query) => query.session(session).lean();
  const workspaceIds = await ownedWorkspaceIds(id, session);
  if (workspaceIds.length) {
    // the team of a closed workspace hears about it
    const team = await q(OrganizerTeamMember.find({ workspaceId: { $in: workspaceIds }, status: "active" }).select("userId"));
    const people = [...new Set(team.map((t) => String(t.userId)).filter((u) => u !== String(id)))];
    const names = await q(OrganizerWorkspace.find({ _id: { $in: workspaceIds } }).select("name"));
    if (people.length) {
      await Notification.insertMany(people.map((recipient) => ({ recipient, type: "System", title: "event workspace closed", description: `${names.map((w) => w.name).join(", ") || "A workspace"} was closed: its owner deleted their account. Your access ended.`, createdAt: now })), o);
      add("notifications", "teamNotified", people.length);
    }
    await del(OrganizerTeamMember, { workspaceId: { $in: workspaceIds } });
    await del(OrganizerInvite, { workspaceId: { $in: workspaceIds } });
    await del(OrganizerVerificationDocument, { workspaceId: { $in: workspaceIds } });
    // OrganizerAuditLog: unchanged (append-only, no personal data) but removed 2 years from now: see the end
    // drafts go; a published event stays as the public record for the people registered (cancelled if upcoming,
    // beforeDelete), its refund contact kept while refunds or disputes are open
    await del(EventDraft, { workspaceId: { $in: workspaceIds } });
    // agreement: kept without the person for 6 years (proof of the terms), then deleted by the TTL index
    await upd(OrganizerAgreementAcceptance, { workspaceId: { $in: workspaceIds } }, { $set: { userId: ghost, ipHash: "", retainUntil: legalUntil(now) } }, "keptForLaw");
    await del(OrganizerWorkspace, { _id: { $in: workspaceIds } });
    await del(OrganizerMembership, { userId: id });
  }
  // their place in other organizers' teams, and invites
  await del(OrganizerTeamMember, { userId: id });
  await upd(OrganizerTeamMember, { invitedBy: id }, { $set: { invitedBy: ghost } }, "anonymised");
  await upd(OrganizerTeamMember, { removedBy: id }, { $set: { removedBy: ghost } }, "anonymised");
  await upd(OrganizerInvite, { invitedBy: id }, { $set: { invitedBy: ghost } }, "anonymised");
  await upd(OrganizerInvite, { acceptedBy: id }, { $set: { acceptedBy: ghost } }, "anonymised");
  await upd(OrganizerAgreementAcceptance, { userId: id }, { $set: { userId: ghost, ipHash: "", retainUntil: legalUntil(now) } }, "keptForLaw");
  await del(OrganizerVerificationDocument, { userId: id });

  // the activity log: this account's entries and those of the workspaces it owned stay as they are for 2 years, then
  // the TTL index removes them (the model's one retention exception: only purgeAt is set)
  const logFilter = { $or: [{ actorId: id }, ...(workspaceIds.length ? [{ workspaceId: { $in: workspaceIds } }] : [])], purgeAt: { $exists: false } };
  const r = await OrganizerAuditLog.updateMany(logFilter, { $set: { purgeAt: logUntil(now) } }, { ...o, retention: true });
  add(OrganizerAuditLog.collection.collectionName, "removedIn2Years", r.modifiedCount || 0);
}

// counts for the admin's confirm dialog
async function previewCounts(id) {
  const c = (Model, filter) => Model.countDocuments(filter);
  const workspaceIds = await ownedWorkspaceIds(id);
  return {
    jobsTakenDown: await c(Job, { postedBy: id }),
    openInterviewsCancelled: await c(CareerInterview, { employer: id, status: { $in: OPEN_INTERVIEW } }),
    openOffersWithdrawn: await c(CareerOffer, { employer: id, status: "sent" }),
    companyVerifications: await c(EmployerCompanyVerification, { employerUserId: id }),
    workspaces: workspaceIds.length,
    eventDrafts: workspaceIds.length ? await c(EventDraft, { workspaceId: { $in: workspaceIds } }) : 0,
    teamMembers: workspaceIds.length ? await c(OrganizerTeamMember, { workspaceId: { $in: workspaceIds }, status: "active" }) : 0,
  };
}

// ── after the commit: tell the students (Notification.create sends the push too) ──
async function afterDelete(notices = []) {
  let sent = 0;
  for (const n of notices) {
    try { await Notification.create(n); sent += 1; } catch { /* one failed notice never stops the rest */ }
  }
  return { notices: notices.length, sent };
}

module.exports = { PARTNER_ROLES, LEGAL_YEARS, beforeDelete, inDatabase, afterDelete, previewCounts, ownedWorkspaceIds };
