// services/metaSheetAb.js
// The Meta consent sheet A/B test (feat/meta-sheet-ab, flag metaSheetEarlyV1). A student's group comes from a stable hash
// of the account id, so the same student is always in the same group, on any phone, and the app and the server agree
// without storing or sending the group: FNV-1a (32 bit) of "metaSheetEarlyV1:<id>", even = A, odd = B. The app has the
// same function (app/src/analytics/metaSheetAb.js); tests/meta-sheet-ab checks both give the same groups.
//   A: the sheet after value (today's rule)
//   B: the sheet on Home ~1.5 s after the onboarding tour ends or is skipped (accounts that signed up on that phone)
const FLAG = "metaSheetEarlyV1";
const EVENTS = ["shown", "yes", "not_now"];

function fnv1a(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}
const groupOf = (accountId) => (fnv1a(`${FLAG}:${String(accountId)}`) % 2 === 0 ? "A" : "B");

module.exports = { FLAG, EVENTS, groupOf, fnv1a };
