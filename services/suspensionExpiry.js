// services/suspensionExpiry.js: feat/account-suspension. Every minute (and 15 s after start): suspensions made from
// the portal whose end has passed are lifted (services/suspension.autoLift), then the "your account is active
// again" push and e-mail go out once each (sendLiftNotices: each is claimed before it is sent, so a restart never
// sends one twice). Ends are stored as moments; the portal and the app show them in Karachi time. Older suspensions
// (from the report flows, no User.suspension) are never written here: they end as before, on the next request.
//   start()   job "suspensionExpiry" (config/featureFlags.js)
const suspension = require("./suspension");

async function tick(now = new Date()) {
  const lifted = await suspension.autoLift(now);
  const sent = await suspension.sendLiftNotices(now);
  if (lifted || sent) console.log(`[suspension] lifted ${lifted}, notices sent ${sent}`);
  return { lifted, sent };
}

let timer = null;
function start() {
  if (timer) return;
  const run = () => tick().catch((err) => console.error("[suspension] expiry pass failed:", err?.message || err));
  setTimeout(run, 15000).unref?.();
  timer = setInterval(run, 60000);
  timer.unref?.();
}

module.exports = { tick, start };
