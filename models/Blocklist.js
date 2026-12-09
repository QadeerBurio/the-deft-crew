// models/Blocklist.js
// E-mails and phone numbers that can't sign up again (plan P4-1b "blacklist"). Only hashes are stored (sha256 of the
// normalised value), never the e-mail or number itself. Written by the safety e-mail's blacklist action, an admin, and
// (owner, 10 Dec 2026) a suspended or banned account deleting itself (services/accountDeletion.js keepBanRecord: no
// account id, expiresAt = the suspension's end, none for a ban); read by every sign-up.
const mongoose = require("mongoose");

const blocklistSchema = new mongoose.Schema(
  {
    kind: { type: String, enum: ["email", "phone"], required: true },
    hash: { type: String, required: true },
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User" }, // the account that was blacklisted
    reason: { type: String, maxlength: 200 },
    source: { type: String, enum: ["safety", "deleted-account", null], default: null },
    expiresAt: { type: Date, default: null }, // a suspended account's record goes when the suspension would have ended
  },
  { timestamps: true }
);
blocklistSchema.index({ kind: 1, hash: 1 }, { unique: true });
blocklistSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model("Blocklist", blocklistSchema);
