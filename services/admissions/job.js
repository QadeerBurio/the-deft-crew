// services/admissions/job.js — the admissions daily job (JOB_ADMISSIONS_DAILY, config/featureFlags.js JOBS), feat/admissions.
// Daily at 10:00 Karachi (outside quiet hours), once across servers (JobLock "admissions_daily:<day>"):
//   1. lifecycle.rollForward: draft estimates for the next intake of calls that have closed (an admin publishes them)
//   2. reminders.sendReminders: 14 / 7 / 1-day deadline reminders for saved admissions and scholarships
// Nothing runs for students unless admissionsV1 is on for them (the reminders check it per student).
const { dayKey } = require("../../utils/karachiTime");

async function runDaily({ now = new Date(), gateway = null } = {}) {
  const out = {};
  try { out.estimates = await require("./lifecycle").rollForward(now); } catch (e) { console.error(`[admissions] estimates failed: ${e.message}`); }
  try { out.reminders = await require("./reminders").sendReminders({ now, gateway }); } catch (e) { console.error(`[admissions] reminders failed: ${e.message}`); }
  console.log(dailyLine(out));
  return out;
}

// one line per run, so runs show in the logs without the database (fix/server-batch2)
function dailyLine(out) {
  const est = out.estimates ? `${out.estimates.created || 0} estimates` : "estimates failed";
  const r = out.reminders;
  const rem = !r ? "reminders failed" : `${r.reminders || 0} reminders`;
  const extra = !r ? "" : r.skipped ? ` (reminders skipped: ${r.skipped})` : ` (${r.students || 0} students, ${r.pushes || 0} pushes)`;
  return `[admissions] daily ${out.estimates && r ? "ok" : "finished with errors"}: ${est}, ${rem}${extra}`;
}

let started = false;
function start() {
  if (started) return;
  started = true;
  const cron = require("node-cron");
  const JobLock = require("../../models/JobLock");
  cron.schedule("0 10 * * *", async () => {
    try {
      await JobLock.create({ _id: `admissions_daily:${dayKey()}`, lockedAt: new Date(), owner: process.env.HOSTNAME || "local" });
    } catch (err) {
      if (err?.code === 11000) return; // another server ran it today
      console.error("[admissions] lock failed:", err.message);
      return;
    }
    await runDaily();
  }, { timezone: "Asia/Karachi" });
}

module.exports = { start, runDaily, dailyLine };
