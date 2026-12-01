// fix/social-notifications: the Social notifications screen shows only social notifications, filtered on the server.
//   GET /api/social/notifications?category=social → only social types (a chat message, a SkillShare offer, an inquiry, a deal-like
//     "System" row are left out), newest first; ?limit + ?before=<createdAt>|<id> pages through them with no gaps or
//     repeats (ties on createdAt included); an unknown category / a bad cursor → 400
//   unread-count, read-all and clear-all with ?category=social count / touch only social rows (a pending request
//     survives clear-all, as before)
//   without ?category (older apps): every row and the full count, as before; ?types= still works (SkillShare screen)
//   the main notification centre (GET /api/notification/unified, bell + social) is unchanged: deals, jobs and loyalty
//     still there; a followed-confession reply row stays out of it
//   a confession mention keeps the confession id (metadata.confessionId); a followed confession's new reply adds one
//     unread confession_reply row per follower (not the one who replied, not with the confessions switch off),
//     replaced (not stacked) by the next reply
//   node tests/social-notifications/run.js [serverDir]
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || "test-only-not-a-key";
const h = require("../hiring-fixes/harness")(process.argv[2], {
  extraRoutes: [["/api/notification", "./routes/notification.routes"], ["/api/social", "./routes/social.routes"]],
  models: ["Notification", "SocialNotification", "Post", "Confession", "University", "Report", "ConfessionFollow", "EngagementProfile", "SafetySettings"],
});
const { call, check, oid, user, token, fake, coll, rows, same, reqS } = h;

const S = oid(); const F = oid(); const B = oid(); const Q = oid();
fake.seed(coll("User"), [user(S, "student", "Sana Malik"), user(F, "student", "Fahad Khan"), user(B, "student", "Bilal Ahmed"), user(Q, "student", "Quiet Qasim")]);
fake.seed(coll("EngagementProfile"), [{ _id: oid(), user: Q, notifPrefs: { confessions: false } }]);
const T = { S: token(S, "student"), B: token(B, "student") };
const base = Date.now() - 3600e3;
const at = (n) => new Date(base + n * 1000);
const soc = (who, type, n, extra = {}) => ({ _id: oid(), recipient: who, sender: F, type, text: `${type} text`, mood: "sorted", readBy: [], status: "accepted", isProcessed: false, metadata: {}, createdAt: at(n), updatedAt: at(n), ...extra });
const bell = (who, type, title, n) => ({ _id: oid(), recipient: who, type, title, description: `${title} body`, mood: "sorted", readBy: [], deletedBy: [], metadata: {}, createdAt: at(n), updatedAt: at(n) });

const ids = {};
// S's social collection: social rows (two share one createdAt, to test ties), and rows that aren't social
const seedSocial = [
  (ids.like = soc(S, "like", 10, { postId: oid() })),
  (ids.comment = soc(S, "comment", 9)),
  (ids.reply = soc(S, "reply", 8)),
  (ids.mention = soc(S, "mention", 7)),
  (ids.follow = soc(S, "follow", 7)), // same second as the mention
  (ids.req = soc(S, "request", 6, { status: "pending" })),
  (ids.accepted = soc(S, "connection_accepted", 5, { readBy: [S] })),
  // not social: a chat message (the chat has its own screen and badge)
  (ids.msg = soc(S, "message", 4)),
  (ids.alert = soc(S, "alert", 3)),
  // not social: SkillShare offers / matches, a listing question, a stray system row
  (ids.offer = soc(S, "new_offer", 11)),
  (ids.offerOk = soc(S, "offer_accepted", 2)),
  (ids.inquiry = soc(S, "Message", 1)),
  (ids.sys = soc(S, "System", 12)),
  soc(B, "like", 13), // someone else's
];
fake.seed(coll("SocialNotification"), seedSocial);
// the bell list: a deal, a job, a loyalty reward (the main centre)
fake.seed(coll("Notification"), [bell(S, "Offer", "50% off at cafe x", 20), bell(S, "Jobs", "new internship for you", 19), bell(S, "System", "you earned a loyalty reward", 18)]);

const SOCIAL_IDS = [ids.like, ids.comment, ids.mention, ids.follow, ids.reply, ids.req, ids.accepted, ids.alert];
const NOT_SOCIAL = [ids.msg, ids.offer, ids.offerOk, ids.inquiry, ids.sys];
const idsOf = (list) => (Array.isArray(list) ? list.map((n) => String(n._id)) : []);
const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const server = h.start();

  console.log("-- the social list");
  let r = await call("GET", "/api/social/notifications?category=social", { tok: T.S });
  const got = idsOf(r.json);
  check("200, only social types", r.status === 200 && got.length === SOCIAL_IDS.length && SOCIAL_IDS.every((x) => got.includes(String(x._id))), JSON.stringify(Array.isArray(r.json) ? r.json.map((n) => n.type) : r.text));
  check("a chat message, a SkillShare offer, an offer result, a listing question and a system row are left out", NOT_SOCIAL.every((x) => !got.includes(String(x._id))));
  check("newest first", r.json.every((n, i, a) => i === 0 || new Date(a[i - 1].createdAt) >= new Date(n.createdAt)));
  check("read state and request status as before", r.json.find((n) => n._id === String(ids.accepted._id))?.isUnread === false && r.json.find((n) => n._id === String(ids.req._id))?.status === "pending");
  check("sender populated as before", r.json.find((n) => n._id === String(ids.like._id))?.sender?.name === "Fahad Khan");

  console.log("-- paging");
  const seen = [];
  let before = "";
  for (let page = 0; page < 10; page += 1) {
    r = await call("GET", `/api/social/notifications?category=social&limit=4${before ? `&before=${encodeURIComponent(before)}` : ""}`, { tok: T.S });
    if (r.status !== 200) break;
    seen.push(...idsOf(r.json));
    if (r.json.length < 4) break;
    const last = r.json[r.json.length - 1];
    before = `${new Date(last.createdAt).toISOString()}|${last._id}`;
  }
  check("pages of 4 cover every social row once (no gaps, no repeats, ties on createdAt included)", seen.length === SOCIAL_IDS.length && new Set(seen).size === seen.length && SOCIAL_IDS.every((x) => seen.includes(String(x._id))), seen.length);
  check("paging is social-only (no other type slips into a page)", NOT_SOCIAL.every((x) => !seen.includes(String(x._id))));
  r = await call("GET", "/api/social/notifications?category=social&limit=4", { tok: T.S });
  check("limit", r.json.length === 4);
  r = await call("GET", `/api/social/notifications?category=social&before=${encodeURIComponent(at(7).toISOString())}`, { tok: T.S });
  check("before=<date> alone: only older rows", r.status === 200 && r.json.every((n) => new Date(n.createdAt) < at(7)) && r.json.length === 3, r.json.length);
  r = await call("GET", "/api/social/notifications?category=social&before=nonsense", { tok: T.S });
  check("a bad cursor → 400", r.status === 400);
  r = await call("GET", "/api/social/notifications?category=deals", { tok: T.S });
  check("an unknown category → 400", r.status === 400);
  r = await call("GET", "/api/social/notifications?category=toString", { tok: T.S });
  check("a prototype key is not a category → 400", r.status === 400);

  console.log("-- older apps and the SkillShare screen");
  r = await call("GET", "/api/social/notifications", { tok: T.S });
  check("no category: every row, as before", r.status === 200 && r.json.length === SOCIAL_IDS.length + NOT_SOCIAL.length, r.json.length);
  r = await call("GET", "/api/social/notifications?types=new_offer,offer_accepted", { tok: T.S });
  check("?types= still works (SkillShare)", JSON.stringify(idsOf(r.json).sort()) === JSON.stringify([ids.offer, ids.offerOk].map((x) => String(x._id)).sort()));
  r = await call("GET", "/api/social/notifications?category=social&types=like,new_offer", { tok: T.S });
  check("category + types: only types in both", JSON.stringify(idsOf(r.json)) === JSON.stringify([String(ids.like._id)]));

  console.log("-- unread count");
  r = await call("GET", "/api/social/notifications/unread-count?category=social", { tok: T.S });
  check("social unread: 7 (8 social rows, 1 read; the 5 non-social unread rows, the chat message included, not counted)", r.status === 200 && r.json.unreadCount === 7, r.text);
  r = await call("GET", "/api/social/notifications/unread-count", { tok: T.S });
  check("no category: the full count, as before (12)", r.json.unreadCount === 12, r.text);
  r = await call("GET", "/api/social/notifications/unread-count?category=nope", { tok: T.S });
  check("unread-count: unknown category → 400", r.status === 400);

  console.log("-- the main notification centre before mark-all-read");
  process.env.FLAG_UNIFIED_INBOX = `ids:${S}`;
  r = await call("GET", "/api/notification/unified", { tok: T.S });
  const centre = (r.json.items || []).map((i) => `${i.source}:${i.type}`);
  check("still shows the deal, the job and the loyalty reward (bell list)", ["bell:Offer", "bell:Jobs", "bell:System"].every((x) => centre.includes(x)), centre.join(","));
  check("and the social rows it showed before (messages still left out)", centre.includes("social:like") && centre.includes("social:new_offer") && !centre.includes("social:message"));
  const centreUnreadBefore = r.json.unread.all;

  console.log("-- mark all read on the social screen");
  r = await call("PUT", "/api/social/notifications/read-all?category=social", { tok: T.S });
  check("200", r.status === 200);
  const soc_ = (x) => rows("SocialNotification", (n) => same(n._id, x._id))[0];
  const readByS = (x) => (soc_(x).readBy || []).some((id) => same(id, S));
  check("every social row is read", SOCIAL_IDS.every(readByS));
  check("the SkillShare / other rows stay unread", NOT_SOCIAL.every((x) => !readByS(x)));
  r = await call("GET", "/api/social/notifications/unread-count?category=social", { tok: T.S });
  check("social unread is 0 after", r.json.unreadCount === 0);
  check("bell rows untouched", rows("Notification", (n) => same(n.recipient, S)).every((n) => !(n.readBy || []).length));
  check("someone else's rows untouched", rows("SocialNotification", (n) => same(n.recipient, B)).every((n) => !(n.readBy || []).length));
  r = await call("GET", "/api/notification/unified", { tok: T.S });
  check("the centre's unread drops only by the 7 social rows marked read", r.json.unread.all === centreUnreadBefore - 7, `${centreUnreadBefore} → ${r.json.unread.all}`);
  r = await call("PUT", "/api/social/notifications/read-all?category=bad", { tok: T.S });
  check("read-all: unknown category → 400 (nothing marked)", r.status === 400);

  console.log("-- clear all on the social screen");
  r = await call("DELETE", "/api/social/notifications/clear-all?category=social", { tok: T.S });
  const left = rows("SocialNotification", (n) => same(n.recipient, S)).map((n) => String(n._id));
  check("social rows gone except the pending request", r.status === 200 && left.includes(String(ids.req._id)) && SOCIAL_IDS.filter((x) => x !== ids.req).every((x) => !left.includes(String(x._id))), left.length);
  check("SkillShare / other rows kept", NOT_SOCIAL.every((x) => left.includes(String(x._id))));

  console.log("-- confessions");
  const svc = reqS("./services/confessionFollows");
  const conf = oid();
  fake.seed(coll("ConfessionFollow"), [S, F, Q, B].map((u) => ({ _id: oid(), user: u, confession: conf, on: true, author: false, createdAt: new Date() })));
  process.env.FLAG_CONFESSION_FOLLOW = `ids:${[S, F, Q].join(",")}`; // B has the flag off
  const pushes = [];
  const send = async (u) => { pushes.push(String(u)); return { sent: true }; };
  await svc.notifyReply({ confessionId: conf, commenterId: F, send });
  const replyRows = () => rows("SocialNotification", (n) => n.type === "confession_reply");
  check("a reply on a followed confession: one row for S (not the one who replied, not with the switch off, not without the flag)", replyRows().length === 1 && same(replyRows()[0].recipient, S), replyRows().map((n) => String(n.recipient)));
  check("the row: anonymous sender, the push wording, the confession to open", String(replyRows()[0].sender) === "000000000000000000000a00" && replyRows()[0].text === "new reply on a confession you follow" && replyRows()[0].metadata.confessionId === String(conf));
  check("the push still goes out as before", JSON.stringify(pushes) === JSON.stringify([String(S)]));
  await svc.notifyReply({ confessionId: conf, commenterId: F, send });
  check("a second reply replaces the unread row (no stacking); the push is still throttled", replyRows().length === 1 && pushes.length === 1);
  r = await call("GET", "/api/social/notifications?category=social", { tok: T.S });
  check("it shows on the social screen", idsOf(r.json).includes(String(replyRows()[0]._id)));
  r = await call("GET", "/api/notification/unified", { tok: T.S });
  check("and not in the main centre (unchanged)", !(r.json.items || []).some((i) => i.type === "confession_reply"));
  await call("PUT", `/api/social/notifications/read/${replyRows()[0]._id}`, { tok: T.S });
  await svc.notifyReply({ confessionId: conf, commenterId: F, send });
  check("once read, the next reply adds a new unread row", replyRows().length === 2 && replyRows().filter((n) => !(n.readBy || []).length).length === 1);

  // a confession mention keeps the confession id
  process.env.FLAG_CONFESSIONS_V2 = "all";
  const cid = oid();
  const uni = oid(); fake.seed(coll("University"), [{ _id: uni, name: "Alpha University", status: "approved" }]);
  fake.seed(coll("Confession"), [{ _id: cid, text: "hello campus", user: F, university: uni, status: "live", comments: [], createdAt: new Date(), updatedAt: new Date() }]);
  fake.seed(coll("User"), [user(oid(), "student", "Mona Mention", { username: "mona" })]);
  const mona = rows("User", (u) => u.username === "mona")[0];
  r = await call("POST", `/api/social/confessions/comment/${cid}`, { tok: T.B, body: { text: "@mona look at this", mentions: [String(mona._id)] } });
  await tick(80);
  const mentionRow = rows("SocialNotification", (n) => n.type === "mention" && same(n.recipient, mona._id))[0];
  if (r.status >= 400 || !mentionRow) console.log("   (comment route:", r.status, r.text.slice(0, 160), ")");
  check("a confession mention: anonymous, with metadata.confessionId", !!mentionRow && String(mentionRow.sender) === "000000000000000000000a00" && mentionRow.metadata?.confessionId === String(cid));

  delete process.env.FLAG_UNIFIED_INBOX; delete process.env.FLAG_CONFESSION_FOLLOW; delete process.env.FLAG_CONFESSIONS_V2;
  h.finish(server);
})().catch((e) => { console.error(e); process.exit(1); });
