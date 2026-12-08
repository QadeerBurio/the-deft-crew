const Event = require("../../models/PublicChatEvent");
const { rangeOf } = require("./adminMetrics");

const TOPICS = new Set(["app", "brands", "redeem", "online", "partner", "events", "organizer", "employer", "career", "scholarship", "support", "greeting", "unmatched"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function eventFields(body) {
  const { kind, sessionId, source, topic, answered } = body || {};
  if (typeof sessionId !== "string" || !UUID.test(sessionId)) return null;
  if (kind === "open") return { sessionId, kind };
  if (kind !== "prompt" || !["typed", "suggested"].includes(source) || !TOPICS.has(topic) || typeof answered !== "boolean") return null;
  return { sessionId, kind, source, topic, answered };
}

async function report(preset) {
  const range = rangeOf({ preset: ["today", "7d", "30d"].includes(preset) ? preset : "7d" });
  const [data] = await Event.aggregate([
    { $match: { createdAt: { $gte: range.from, $lte: range.to } } },
    { $facet: {
      sessions: [
        { $group: {
          _id: "$sessionId",
          opens: { $sum: { $cond: [{ $eq: ["$kind", "open"] }, 1, 0] } },
          prompts: { $sum: { $cond: [{ $eq: ["$kind", "prompt"] }, 1, 0] } },
        } },
        { $group: {
          _id: null,
          opens: { $sum: "$opens" },
          openSessions: { $sum: { $cond: [{ $gt: ["$opens", 0] }, 1, 0] } },
          questionSessions: { $sum: { $cond: [{ $gt: ["$prompts", 0] }, 1, 0] } },
          convertedSessions: { $sum: { $cond: [{ $and: [{ $gt: ["$opens", 0] }, { $gt: ["$prompts", 0] }] }, 1, 0] } },
        } },
      ],
      prompts: [
        { $match: { kind: "prompt" } },
        { $group: {
          _id: "$topic",
          total: { $sum: 1 },
          typed: { $sum: { $cond: [{ $eq: ["$source", "typed"] }, 1, 0] } },
          unanswered: { $sum: { $cond: ["$answered", 0, 1] } },
        } },
        { $sort: { total: -1, _id: 1 } },
      ],
    } },
  ]);
  const { opens = 0, openSessions = 0, questionSessions = 0, convertedSessions = 0 } = data?.sessions[0] || {};
  const topics = (data?.prompts || []).map(({ _id, total, typed, unanswered }) => ({ topic: _id, total, typed, suggested: total - typed, unanswered }));
  const sum = (key) => topics.reduce((count, row) => count + row[key], 0);
  return { opens, openSessions, questionSessions, convertedSessions, prompts: sum("total"), typed: sum("typed"), suggested: sum("suggested"), unanswered: sum("unanswered"), topics };
}

module.exports = { eventFields, report, record: (fields) => Event.create(fields) };
