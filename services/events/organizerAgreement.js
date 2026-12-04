// services/events/organizerAgreement.js — the Organizer Agreement (config/organizerAgreement.js) and its acceptance.
//   current()                      { published, version, text, sha256 } (published: false while the file is missing)
//   status(workspaceId)            { published, version, accepted, acceptedAt, acceptedBy } for the current version
//   accept({ workspace, userId, version, ip })   the owner accepts the current version (idempotent per version)
//   submitError(status)            the paid-submission block: not published / not accepted (null = fine)
//   ipHash(ip)                     HMAC of the IP with AGREEMENT_IP_SECRET (or JWT_SECRET): the IP is never stored
const fs = require("fs");
const crypto = require("crypto");
const cfg = require("../../config/organizerAgreement");
const Acceptance = require("../../models/OrganizerAgreementAcceptance");

const NOT_PUBLISHED = "Organizer agreement not published yet";
const NOT_ACCEPTED = "The workspace owner must accept the Organizer Agreement before a paid event can be submitted";

function current() {
  let text = "";
  try { text = fs.readFileSync(cfg.file(cfg.VERSION), "utf8"); } catch { /* not published */ }
  if (!text.trim()) return { published: false, version: cfg.VERSION, text: "", sha256: "" };
  return { published: true, version: cfg.VERSION, text, sha256: crypto.createHash("sha256").update(text).digest("hex") };
}

async function status(workspaceId) {
  const a = current();
  const row = a.published ? await Acceptance.findOne({ workspaceId, version: a.version }).lean() : null;
  return { published: a.published, version: a.version, accepted: !!row, acceptedAt: row?.acceptedAt || null, acceptedBy: row ? String(row.userId) : null };
}

const ipHash = (ip) => (ip ? crypto.createHmac("sha256", process.env.AGREEMENT_IP_SECRET || process.env.JWT_SECRET || "tdc").update(String(ip)).digest("hex") : "");

class AgreementError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }

async function accept({ workspace, userId, version, ip, now = new Date() }) {
  const a = current();
  if (!a.published) throw new AgreementError(409, "NOT_PUBLISHED", NOT_PUBLISHED);
  if (String(version || "") !== a.version) throw new AgreementError(409, "VERSION_CHANGED", "The agreement was updated: read the new version and accept it");
  const existing = await Acceptance.findOne({ workspaceId: workspace._id, version: a.version }).lean();
  if (existing) return { acceptance: existing, created: false };
  try {
    const row = await Acceptance.create({ workspaceId: workspace._id, userId, version: a.version, textSha256: a.sha256, workspaceName: workspace.name || "", ipHash: ipHash(ip), acceptedAt: now });
    return { acceptance: row.toObject ? row.toObject() : row, created: true };
  } catch (e) {
    if (e && e.code === 11000) return { acceptance: await Acceptance.findOne({ workspaceId: workspace._id, version: a.version }).lean(), created: false };
    throw e;
  }
}

const submitError = (s) => (!s ? null : !s.published ? NOT_PUBLISHED : !s.accepted ? NOT_ACCEPTED : null);

module.exports = { current, status, accept, submitError, ipHash, AgreementError, NOT_PUBLISHED, NOT_ACCEPTED };
