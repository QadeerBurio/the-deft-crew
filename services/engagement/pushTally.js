// services/engagement/pushTally.js
// Counts the results of many pushGateway sends the same way everywhere an admin sends in bulk:
//   sent    – the gateway reported sent: true
//   failed  – Expo did not take it (send_failed, every device rejected, an error thrown)
//   skipped – the gateway chose not to send, with its reason (no_token, suspended, pref_off, push_copy_v2_off...)
// reasons: { <reason>: count } for skipped and failed together. Counts only: no user data.
const FAILED = new Set(["send_failed", "exception", "error", "expo_rejected"]);

function tally() {
  return { total: 0, sent: 0, skipped: 0, failed: 0, reasons: {} };
}

function add(t, result, error = null) {
  t.total += 1;
  if (error) {
    t.failed += 1;
    t.reasons.error = (t.reasons.error || 0) + 1;
    return t;
  }
  if (result && result.sent) {
    t.sent += 1;
    return t;
  }
  const reason = String((result && result.reason) || "unknown");
  // a reason from Expo itself (DeviceNotRegistered, InvalidCredentials...) or a send error counts as failed
  if (FAILED.has(reason) || /^[A-Z]/.test(reason)) t.failed += 1;
  else t.skipped += 1;
  t.reasons[reason] = (t.reasons[reason] || 0) + 1;
  return t;
}

/** run fn(item) over items, `concurrency` at a time; each result (or error) goes into the tally */
async function runAll(items, fn, { concurrency = 5 } = {}) {
  const t = tally();
  let i = 0;
  const worker = async () => {
    while (i < items.length) {
      const item = items[i++];
      try {
        add(t, await fn(item));
      } catch (e) {
        add(t, null, e);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, worker));
  return t;
}

module.exports = { tally, add, runAll, FAILED };
