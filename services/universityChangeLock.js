// services/universityChangeLock.js (feat/university-rules, owner 17 Dec 2026): while a university rule lists a
// student's current university or the one they pick, the change waits for an admin (so a rule can't be skipped by
// switching campus). Signup is never held (no current university). Used by PUT /api/universities/mine and POST
// /api/me/audience-prompt; decided on the portal (routes/adminFeatures.routes.js).
//   held(userId, toId)            → null (change now) or the pending request (made or updated)
//   pending()                     the requests waiting, oldest first (names only)
//   decide({ adminId, id, approve, reason })   approve: the change is made then; decline: nothing changes
const mongoose = require("mongoose");
const Request = require("../models/UniversityChangeRequest");
const rules = require("./universityRules");

const model = (name, file) => mongoose.models[name] || require(`../models/${file}`);

async function held(userId, toId, via = "profile") {
  if (!rules.anyRules()) return null;
  const User = model("User", "User");
  const University = model("University", "University");
  const me = await User.findById(userId).select("role university universityName").lean();
  if (!me || (me.role && me.role !== "student")) return null;
  if (!me.university && !me.universityName) return null; // first university: never held
  const current = await require("./events/audience").resolveStudentUniversity(userId);
  const covered = rules.coversUniversity(toId) || (current && rules.coversUniversity(current.id)) || rules.coversUniversity(me.university);
  if (!covered) return null;
  if (current && String(current.id) === String(toId)) return null; // no change
  const to = await University.findById(toId).select("name").lean();
  const row = await Request.findOneAndUpdate(
    { user: userId, status: "pending" },
    { $set: { from: me.university || null, fromName: me.universityName || current?.name || "", to: toId, toName: to?.name || "", via } },
    { upsert: true, returnDocument: "after", setDefaultsOnInsert: true },
  ).lean();
  return row;
}

async function pending() {
  const rows = await Request.find({ status: "pending" }).sort({ createdAt: 1 }).limit(200).populate("user", "name").lean();
  return rows.map((r) => ({ id: String(r._id), student: r.user?.name || "(student)", fromName: r.fromName, toName: r.toName, via: r.via, at: r.createdAt }));
}

async function decide({ adminId, id, approve, reason, requestId }) {
  const why = String(reason ?? "").trim();
  if (why.length < 3 || why.length > 500) throw new rules.RuleError(400, "REASON", "A reason (3 to 500 characters) is required");
  const row = await Request.findById(id).lean();
  if (!row || row.status !== "pending") throw new rules.RuleError(404, "NOT_FOUND", "Request not found");
  const now = new Date();
  if (approve) {
    const University = model("University", "University");
    const User = model("User", "User");
    const to = await University.findById(row.to).lean();
    if (!to || to.status !== "approved") throw new rules.RuleError(400, "BAD_UNIVERSITY", "That university isn't available any more");
    await User.updateOne({ _id: row.user }, { $set: { university: to._id, universityName: to.name } });
    await require("./universities").recount([row.from, to._id]).catch(() => {});
  }
  await Request.updateOne({ _id: id }, { $set: { status: approve ? "approved" : "declined", decidedBy: adminId || null, decidedAt: now, reason: why } });
  await require("./adminActionLog").record({
    adminId, action: approve ? "university.change_approved" : "university.change_declined", targetType: "UniversityChangeRequest", targetId: String(id),
    before: { from: row.fromName }, after: { to: row.toName, status: approve ? "approved" : "declined" }, reason: why, requestId,
  });
  if (approve) await rules.load().catch(() => {});
  return { id: String(id), status: approve ? "approved" : "declined" };
}

module.exports = { held, pending, decide };
