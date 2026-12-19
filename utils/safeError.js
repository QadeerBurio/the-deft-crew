// utils/safeError.js
// For a 500 answer: logs the real error (Railway log) and returns the text the client gets instead of it.
// res.status(500).json({ error: safeError(err) }) → { error: "Something went wrong. Please try again." }
const GENERIC = "Something went wrong. Please try again.";

function safeError(err) {
  console.error("[500]", err?.stack || err?.message || err);
  return GENERIC;
}

module.exports = safeError;
module.exports.GENERIC = GENERIC;
