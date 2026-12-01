// services/admissions/lifecycle.js — publishing, estimates and the review queue (feat/admissions).
//   publish(a, by)          draft → published. A confirmed row archives the published estimate for the same university
//                           + intake + call + level + programme; students who saved the estimate now have the confirmed
//                           row saved instead, and get one "dates confirmed" notice (bell row + a relevant push)
//   rollForward(now)        every published confirmed call that has closed and has no row yet for the next intake gets
//                           a DRAFT estimate: same call, dates one year on (29 Feb → 28 Feb), isEstimate, never verified.
//                           An admin publishes it (it always shows as "expected", never as open)
//   propose(a, input, by)   an edit to a published row → a pending AdmissionChange (only the fields that differ); a
//                           newer proposal for the same row supersedes the older pending one
//   approve(change, by)     applies the change (checked again; a duplicate key → 409) ; reject(change, by, note)
const Admission = require("../../models/Admission");
const AdmissionChange = require("../../models/AdmissionChange");
const SavedItem = require("../../models/SavedItem");
const Notification = require("../../models/Notification");
const University = require("../../models/University");
const flags = require("../../config/featureFlags");
const C = require("../../config/admissions");
const { statusOf, addYear, nextIntake } = require("./status");
const { cleanFields, EDITABLE } = require("./fields");

const httpError = (status, code, message) => Object.assign(new Error(message), { status, code });

async function notifyConfirmed(userIds, a, gateway = null) {
  const g = gateway || require("../engagement/pushGateway");
  const User = require("../../models/User");
  const users = await User.find({ _id: { $in: userIds } }).select("_id role").lean();
  const title = "dates confirmed";
  const body = `${a.universityName} ${C.LABELS.level[a.level] || a.level} (${C.LABELS.call[a.call] || a.call}, ${a.intake}) has official dates now${a.deadline ? `: deadline ${a.deadline}` : ""}.`;
  const data = { route: "AdmissionDetail", params: { id: String(a._id) } };
  for (const u of users) {
    if (!flags.isEnabled("admissionsV1", { id: String(u._id), role: u.role })) continue;
    try { await Notification.create({ recipient: u._id, title, description: body, type: "Reminder", icon: "calendar", link: "", metadata: { skipPush: true, kind: "admission_confirmed", ...data } }); } catch (e) { console.error(`[admissions] confirmed bell row failed: ${e.message}`); }
    try { await g.send(u._id, { type: "admission_deadline", budgetClass: "relevant", pref: "jobsScholarships", title, body, data }); } catch (e) { console.error(`[admissions] confirmed push failed: ${e.message}`); }
  }
}

async function publish(a, by, { now = new Date(), gateway = null } = {}) {
  if (a.state === "published") throw httpError(409, "ALREADY_PUBLISHED", "Already published");
  a.state = "published";
  a.publishedAt = now;
  a.publishedBy = by;
  await a.save();
  let moved = 0;
  if (!a.isEstimate) {
    const estimate = await Admission.findOne({ university: a.university, intake: a.intake, call: a.call, level: a.level, programmeKey: a.programmeKey || "", isEstimate: true, state: { $ne: "archived" } });
    if (estimate) {
      estimate.state = "archived";
      await estimate.save();
      const saves = await SavedItem.find({ kind: "admission", refId: estimate._id }).lean();
      const userIds = [];
      for (const s of saves) {
        const has = await SavedItem.findOne({ user: s.user, kind: "admission", refId: a._id }).select("_id").lean();
        if (has) await SavedItem.deleteOne({ _id: s._id });
        else await SavedItem.updateOne({ _id: s._id }, { $set: { refId: a._id, remindersSent: [], deadline: a.deadline ? new Date(`${a.deadline}T00:00:00Z`) : null } });
        userIds.push(s.user);
        moved++;
      }
      if (userIds.length) await notifyConfirmed(userIds, a, gateway);
    }
  }
  return { admission: a, movedSaves: moved };
}

async function rollForward(now = new Date()) {
  const rows = await Admission.find({ state: "published", isEstimate: false }).lean();
  let created = 0;
  for (const a of rows) {
    if (statusOf(a, now).code !== "closed") continue;
    const intake = nextIntake(a.intake);
    if (!intake) continue;
    const key = { university: a.university, intake, call: a.call, level: a.level, programmeKey: a.programmeKey || "" };
    if (await Admission.findOne(key).select("_id").lean()) continue; // confirmed or estimated, any state: there is one
    const steps = (a.extraSteps || []).map((s) => ({ kind: s.kind, label: s.label, url: s.url, deadline: s.deadline ? addYear(s.deadline) : null }));
    try {
      await Admission.create({
        ...key, universityName: a.universityName, country: a.country, city: a.city, programme: a.programme,
        opens: a.opens ? addYear(a.opens) : null, deadline: a.deadline ? addYear(a.deadline) : null, deadlineTime: a.deadlineTime, timezone: a.timezone,
        fee: a.fee, english: a.english, cgpa: a.cgpa, extraSteps: steps, documents: a.documents,
        applyUrl: a.applyUrl, sourceUrl: a.sourceUrl, notes: "",
        isEstimate: true, estimatedFrom: a._id, state: "draft", source: "estimate", lastVerifiedAt: null, verifiedBy: null,
      });
      created++;
    } catch (e) {
      if (e?.code !== 11000) throw e;
    }
  }
  if (created) console.log(`[admissions] ${created} estimate${created === 1 ? "" : "s"} drafted for the next intake`);
  return { created };
}

const plain = (v) => JSON.parse(JSON.stringify(v ?? null));
const sameValue = (x, y) => JSON.stringify(plain(x)) === JSON.stringify(plain(y));

async function universityOf(a) {
  const u = await University.findById(a.university).lean();
  if (!u) throw httpError(400, "UNIVERSITY_MISSING", "This admission's university is no longer on the list");
  return u;
}

async function propose(a, input, by) {
  const fields = Object.fromEntries(Object.entries(input || {}).filter(([k]) => EDITABLE.includes(k)));
  if (!Object.keys(fields).length) throw httpError(400, "NO_CHANGES", "Nothing to change");
  const { value, errors } = cleanFields(fields, await universityOf(a), { partial: true });
  if (errors.length) throw Object.assign(httpError(400, "INVALID", errors[0].message), { errors });
  const changes = {};
  const current = a.toObject ? a.toObject() : a;
  for (const k of EDITABLE) if (k in value && !sameValue(current[k], value[k])) changes[k] = { from: plain(current[k]), to: plain(value[k]) };
  if (!Object.keys(changes).length) throw httpError(400, "NO_CHANGES", "Nothing changes");
  await AdmissionChange.updateMany({ admission: a._id, status: "pending" }, { $set: { status: "superseded" } });
  return AdmissionChange.create({ admission: a._id, changes, source: "editor", proposedBy: by, note: String(input?.note || "").slice(0, 500) });
}

async function approve(change, by, { now = new Date() } = {}) {
  if (change.status !== "pending") throw httpError(409, "NOT_PENDING", "This change was already decided");
  const a = await Admission.findById(change.admission);
  if (!a) throw httpError(404, "NOT_FOUND", "Admission not found");
  const input = Object.fromEntries(Object.entries(change.changes || {}).filter(([k]) => EDITABLE.includes(k)).map(([k, v]) => [k, v.to]));
  const { value, errors } = cleanFields(input, await universityOf(a), { partial: true }); // checked again: a domain may have been removed since
  if (errors.length) throw Object.assign(httpError(400, "INVALID", errors[0].message), { errors });
  const { university, universityName, country, ...rest } = value;
  Object.assign(a, rest);
  try {
    await a.save();
  } catch (e) {
    if (e?.code === 11000) throw httpError(409, "DUPLICATE", "Another admission already has this university + intake + call + level + programme");
    throw e;
  }
  change.status = "approved";
  change.reviewedBy = by;
  change.reviewedAt = now;
  await change.save();
  return a;
}

async function reject(change, by, note = "", { now = new Date() } = {}) {
  if (change.status !== "pending") throw httpError(409, "NOT_PENDING", "This change was already decided");
  change.status = "rejected";
  change.reviewedBy = by;
  change.reviewedAt = now;
  change.reviewNote = String(note || "").slice(0, 500);
  await change.save();
  return change;
}

module.exports = { publish, rollForward, propose, approve, reject, notifyConfirmed, httpError };
