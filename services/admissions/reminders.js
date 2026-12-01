// services/admissions/reminders.js — deadline reminders for saved admissions and saved scholarships (feat/admissions),
// once a day (services/admissions/job.js, 10:00 Karachi). Only for students with admissionsV1 on.
//   14 and 7 days before: "relevant" (the shared daily cap and quiet hours, services/pushBudget.js)
//   1 day before (and on the day): "personal" (no daily cap); quiet hours still apply: nothing is sent between
//     23:00 and 09:00 Karachi (the run stops), owner
//   a missed day still sends the most urgent reminder not yet sent ("closes in 6 days"), once; a moved deadline
//   re-arms them (SavedItem.remindersSent holds "<deadline>:<days>")
//   never for an estimate, a closed / unpublished admission, a hidden programme or a deadline that has passed
//   several deadlines for one student on one run: one push (and one bell row) per class
// The pref "jobsScholarships" (the student's own switch) still applies.
const SavedItem = require("../../models/SavedItem");
const Admission = require("../../models/Admission");
const Exchange = require("../../models/Exchange");
const Notification = require("../../models/Notification");
const User = require("../../models/User");
const flags = require("../../config/featureFlags");
const karachi = require("../../utils/karachiTime");
const C = require("../../config/admissions");
const { statusOf, nowIn, daysBetween, isDay } = require("./status");

const FLAG = "admissionsV1";
const PUSH_TYPE = "admission_deadline";

const when = (d) => (d <= 0 ? "today" : d === 1 ? "tomorrow" : `in ${d} days`);

/** the deadline a saved item reminds about → { deadline, daysLeft, title, route } | null */
function admissionTarget(a, now) {
  if (!a || a.state !== "published" || a.isEstimate || !isDay(a.deadline)) return null;
  const s = statusOf(a, now);
  if (s.code === "closed" || s.daysLeft == null || s.daysLeft < 0) return null;
  const level = C.LABELS.level[a.level] || a.level;
  return { deadline: a.deadline, daysLeft: s.daysLeft, title: `${a.universityName}: ${a.programme || level} (${C.LABELS.call[a.call] || a.call})`, route: { route: "AdmissionDetail", params: { id: String(a._id) } } };
}
function scholarshipTarget(p, now) {
  if (!p || p.active === false) return null;
  const today = karachi.dayKey(now);
  const options = [];
  if (p.scholarship && p.scholarship.active !== false && p.scholarship.deadline) options.push({ day: karachi.dayKey(new Date(p.scholarship.deadline)), what: "scholarship deadline" });
  if (isDay(p.deadline)) options.push({ day: p.deadline, what: "application deadline" });
  const next = options.map((o) => ({ ...o, left: daysBetween(today, o.day) })).filter((o) => o.left >= 0).sort((x, y) => x.left - y.left)[0];
  if (!next) return null;
  return { deadline: next.day, daysLeft: next.left, title: `${p.title} (${next.what})`, route: { route: "Exchange", params: { openProgramId: String(p._id) } } };
}

/** the most urgent reminder due and not sent yet → { days, keys } | null */
function due(target, sent = []) {
  if (!target) return null;
  const eligible = C.REMINDER_DAYS.filter((d) => target.daysLeft <= d).sort((a, b) => a - b);
  if (!eligible.length) return null;
  const keys = eligible.map((d) => `${target.deadline}:${d}`);
  if (sent.includes(keys[0])) return null;
  return { days: eligible[0], keys };
}

/**
 * → { skipped?: "quiet_hours", students, reminders, pushes }
 * gateway: services/engagement/pushGateway (tests pass their own)
 */
async function sendReminders({ now = new Date(), gateway = null } = {}) {
  if (karachi.isQuietHour(now, { quietStart: 23, quietEnd: 9 })) return { skipped: "quiet_hours", students: 0, reminders: 0, pushes: 0 };
  const g = gateway || require("../engagement/pushGateway");
  const saved = await SavedItem.find({ kind: { $in: ["admission", "scholarship"] } }).lean();
  if (!saved.length) return { students: 0, reminders: 0, pushes: 0 };
  const admissions = new Map((await Admission.find({ _id: { $in: saved.filter((s) => s.kind === "admission").map((s) => s.refId) } }).lean()).map((a) => [String(a._id), a]));
  const programmes = new Map((await Exchange.find({ _id: { $in: saved.filter((s) => s.kind === "scholarship").map((s) => s.refId) } }).populate("scholarship").lean()).map((p) => [String(p._id), p]));
  const users = new Map((await User.find({ _id: { $in: [...new Set(saved.map((s) => String(s.user)))] } }).select("_id role").lean()).map((u) => [String(u._id), u]));

  const perUser = new Map(); // id → { personal: [], relevant: [] }
  for (const s of saved) {
    const u = users.get(String(s.user));
    if (!u || !flags.isEnabled(FLAG, { id: String(u._id), role: u.role })) continue;
    const target = s.kind === "admission" ? admissionTarget(admissions.get(String(s.refId)), now) : scholarshipTarget(programmes.get(String(s.refId)), now);
    const d = due(target, s.remindersSent || []);
    if (!d) continue;
    const cls = d.days === 1 ? "personal" : "relevant";
    const box = perUser.get(String(u._id)) || { personal: [], relevant: [] };
    box[cls].push({ saved: s, target, keys: d.keys });
    perUser.set(String(u._id), box);
  }

  let reminders = 0;
  let pushes = 0;
  for (const [userId, box] of perUser) {
    for (const cls of ["personal", "relevant"]) {
      const items = box[cls].sort((a, b) => a.target.daysLeft - b.target.daysLeft);
      if (!items.length) continue;
      const first = items[0].target;
      const title = items.length === 1 ? `deadline ${when(first.daysLeft)}` : `${items.length} saved deadlines coming up`;
      const body = items.length === 1
        ? `${first.title} closes ${when(first.daysLeft)} (${first.deadline}).`
        : items.slice(0, 3).map((i) => `${i.target.title}: ${when(i.target.daysLeft)}`).join(" · ") + (items.length > 3 ? ` · +${items.length - 3} more` : "");
      const data = items.length === 1 ? { ...first.route, reminder: `${first.deadline}:${cls}` } : { route: "SavedDeadlines", params: {} };
      try {
        await Notification.create({ recipient: userId, title, description: body, type: "Reminder", icon: "calendar", mood: "panic", link: "", metadata: { skipPush: true, kind: "deadline_reminder", ...data } });
      } catch (e) {
        console.error(`[admissions] reminder bell row failed: ${e.message}`);
      }
      try {
        const r = await g.send(userId, { type: PUSH_TYPE, budgetClass: cls, pref: "jobsScholarships", essential: cls === "personal", title, body, data });
        if (r?.sent) pushes++;
      } catch (e) {
        console.error(`[admissions] reminder push failed: ${e.message}`);
      }
      for (const i of items) {
        reminders++;
        await SavedItem.updateOne({ _id: i.saved._id }, { $addToSet: { remindersSent: { $each: i.keys } }, $set: { deadline: new Date(`${i.target.deadline}T00:00:00Z`) } });
      }
    }
  }
  console.log(`[admissions] reminders ${karachi.dayKey(now)}: ${perUser.size} students, ${reminders} reminders, ${pushes} pushes`);
  return { students: perUser.size, reminders, pushes };
}

module.exports = { sendReminders, due, admissionTarget, scholarshipTarget, PUSH_TYPE, FLAG };
