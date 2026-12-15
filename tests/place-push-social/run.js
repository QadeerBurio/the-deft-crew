// Push targeting phase 3, branch 5: new posts and skillshare listings by place (flag placePushSocial, per student,
// default off). services/socialPush.js sends on its own (not the engagement gateway) and keeps its daily ceiling.
//   the flag set nowhere: every student but the author, nothing extra read or logged
//   on by pilot ids: a pilot student gets a post / listing only when their effective city (own → university → none)
//   is the author's (aliases; a listing has no city of its own); students with no city always; students outside the
//   pilot as before; an author with no city → everyone
//   confessions: unchanged (the author's university only, flag or not)
//   the daily ceiling (SOCIAL_PUSH_DAILY_MAX) still applies to the students left
//   logs: counts only
//   node tests/place-push-social/run.js [serverDir]
const path = require("path");
const RealDate = Date;
let NOW = RealDate.parse("2026-12-14T08:00:00.000Z"); // 13:00 Karachi
global.Date = class Date extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(NOW); }
  static now() { return NOW; }
};
const h = require(path.join(__dirname, "..", "hiring-fixes", "harness"))(process.argv[2]);
const { reqS, check, oid, user, fake, coll, start, finish } = h;
const { Expo } = reqS("expo-server-sdk");
Expo.isExpoPushToken = (t) => typeof t === "string" && t.startsWith("ExponentPushToken[");
const social = reqS("./services/socialPush");
social._test.setClock(() => new Date());

const D14 = "d14cdf3a-2494-4d4f-bee0-90f862bf3389";
let k = 0;
const pt = () => [{ token: `ExponentPushToken[s${++k}]`, platform: "android", channels: "snd_v2", projectId: D14 }];
const UNI_LHR = oid(); const UNI_ICT = oid(); const UNI_NONE = oid();
fake.seed(coll("University"), [{ _id: UNI_LHR, name: "Sample Lahore University", city: "Lahore" },
  { _id: UNI_ICT, name: "Sample Capital University", city: "ICT" }, { _id: UNI_NONE, name: "Sample Cityless University", city: "" }]);
const S = {};
const SPEC = {
  lahore: ["Lahore", UNI_NONE], lhr: ["lhr", null], uniLahore: ["", UNI_LHR], isb: ["Isb", UNI_LHR], uniIct: ["", UNI_ICT], karachi: ["Karachi", UNI_LHR],
  noCity: ["", UNI_NONE], noUni: ["", null], outside: ["Karachi", null],
  authorLhr: ["", UNI_LHR], authorIsb: ["islamabad", null], authorNone: ["", null], authorLhrUni: ["Lahore", UNI_LHR],
};
for (const [who, [city, university]] of Object.entries(SPEC)) {
  S[who] = oid();
  fake.seed(coll("User"), [user(S[who], "student", `Stu ${who}`, { city, university, pushTokens: pt() })]);
}
fake.seed(coll("EngagementProfile"), Object.values(S).map((u) => ({ _id: oid(), user: u, notifPrefs: {}, push: {} })));
const WHO = Object.fromEntries(Object.entries(S).map(([w, id]) => [String(id), w]));
const STUDENTS = Object.keys(S).sort();
const daily = () => coll("SocialPushDaily");
const reached = () => (fake.STORE.get(daily()) || []).map((r) => WHO[String(r.user)]).sort();
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const but = (...out) => STUDENTS.filter((w) => !out.includes(w));
let day = 0;
const fresh = () => {
  day += 1;
  NOW = RealDate.parse("2026-12-14T08:00:00.000Z") + day * 864e5;
  fake.STORE.set(daily(), []);
};
const post = async (author) => {
  fresh();
  const id = oid();
  fake.seed(coll("Post"), [{ _id: id, author: S[author], text: "Anyone at the library?", createdAt: new Date() }]);
  return social.enqueue("post", { id, authorId: S[author], authorName: `Stu ${author}`, text: "Anyone at the library?" });
};
const listing = async (author) => {
  fresh();
  const id = oid();
  fake.seed(coll("Listing"), [{ _id: id, user: S[author], title: "Guitar lessons", status: "open", createdAt: new Date() }]);
  return social.enqueue("listing", { id, authorId: S[author], title: "Guitar lessons" });
};
const confession = async (author, uni) => {
  fresh();
  const id = oid();
  fake.seed(coll("Confession"), [{ _id: id, author: S[author], text: "x", createdAt: new Date() }]);
  return social.enqueue("confession", { id, authorId: S[author], universityId: uni });
};

(async () => {
  const server = start();
  const said = [];
  const realLog = console.log;
  console.log = (...a) => { said.push(a.map(String).join(" ")); realLog(...a); };
  process.env.SOCIAL_PUSH_POSTS = "true"; process.env.SOCIAL_PUSH_SKILLSHARE = "true"; process.env.SOCIAL_PUSH_CONFESSIONS = "true";

  console.log("── placePushSocial set nowhere: as before");
  let r = await post("authorLhr");
  check("a post: every student but its author", r.queued && same(reached(), but("authorLhr")), reached().join(","));
  check("…nothing logged about a place", !said.some((s) => s.startsWith("[place]")));

  console.log("── placePushSocial on by pilot ids (all but 'outside')");
  process.env.FLAG_PLACE_PUSH_SOCIAL = `ids:${STUDENTS.filter((w) => w !== "outside").map((w) => S[w]).join(",")}`;
  r = await post("authorLhr");
  check("a post by a Lahore-university author (no own city): Lahore students (own, 'lhr', university, own Lahore author), no city ×2, 'outside'",
    same(reached(), ["authorLhrUni", "authorNone", "lahore", "lhr", "noCity", "noUni", "outside", "uniLahore"]), reached().join(","));
  check("…the log line is counts only", said.includes("[place] social_post: place=author cities=1 pilot=11 skipped=4"), said.filter((s) => s.startsWith("[place]")).join(" | "));
  r = await post("authorIsb");
  check("a post by an Islamabad author: 'Isb' (own over a Lahore university), the ICT university's student, no city ×3, 'outside'",
    same(reached(), ["authorNone", "isb", "noCity", "noUni", "outside", "uniIct"]), reached().join(","));
  r = await listing("authorLhrUni");
  check("a listing (no city of its own): the author's city (Lahore)", same(reached(), ["authorLhr", "authorNone", "lahore", "lhr", "noCity", "noUni", "outside", "uniLahore"]), reached().join(","));
  r = await post("authorNone");
  check("an author with no city: every student but the author", same(reached(), but("authorNone")), reached().join(","));
  check("…logged as place=everyone", said.includes("[place] social_post: place=everyone cities=0 pilot=11 skipped=0"));

  console.log("── confessions: unchanged");
  r = await confession("authorIsb", UNI_LHR);
  check("a confession: the author's university's students only (flag on makes no difference)", same(reached(), ["authorLhr", "authorLhrUni", "isb", "karachi", "uniLahore"]), reached().join(","));
  check("…no place line for a confession", !said.some((s) => s.startsWith("[place] social_confession")));

  console.log("── the daily ceiling still applies");
  process.env.SOCIAL_PUSH_DAILY_MAX = "1";
  fresh();
  const id1 = oid(); const id2 = oid();
  fake.seed(coll("Post"), [{ _id: id1, author: S.authorIsb, text: "a", createdAt: new Date() }, { _id: id2, author: S.authorIsb, text: "b", createdAt: new Date() }]);
  await social.enqueue("post", { id: id1, authorId: S.authorIsb, authorName: "x", text: "a" });
  const before = (fake.STORE.get(daily()) || []).length;
  await social.enqueue("post", { id: id2, authorId: S.authorIsb, authorName: "x", text: "b" });
  check("a second post the same day: everyone in the place already at the ceiling (1), nobody new", before === 6 && (fake.STORE.get(daily()) || []).every((d) => d.count === 1), `${before} ${(fake.STORE.get(daily()) || []).map((d) => d.count).join(",")}`);
  check("…its socialPush log counts the capped students", said.some((s) => /\[socialPush\] post x1 → 0 students, 0 devices, 0 failed, 6 at the daily ceiling/.test(s)), said.filter((s) => s.startsWith("[socialPush]")).slice(-1).join(""));
  delete process.env.SOCIAL_PUSH_DAILY_MAX;

  check("no [place] line names a city, a student or an id", !/Lahore|Karachi|Islamabad|Stu |[0-9a-f]{24}/i.test(said.filter((s) => s.startsWith("[place]")).join("\n")));
  delete process.env.FLAG_PLACE_PUSH_SOCIAL;
  r = await post("authorIsb");
  check("flag removed: every student but the author again", same(reached(), but("authorIsb")), reached().join(","));
  delete process.env.SOCIAL_PUSH_POSTS; delete process.env.SOCIAL_PUSH_SKILLSHARE; delete process.env.SOCIAL_PUSH_CONFESSIONS;
  finish(server);
})().catch((e) => { console.log(`CRASH ${e.stack}`); process.exit(1); });
