// Push targeting phase 3, branch 4: job alerts by place (flag placePushJobs, per student, default off).
//   the flag set nowhere: every matching student is alerted, nothing extra read or logged
//   on by pilot ids: an on-site / hybrid job alerts a pilot student only when their effective city (own → university →
//   none) is the job's city (citySlug, else the one city its location names; aliases); a student with no city always;
//   a student outside the pilot as before; a Remote job and a job with no known city: no place filter
//   the skill match still decides first (a weak resume in the right city gets nothing); alerts still deliver
//   logs: counts only
//   node tests/place-push-jobs/run.js [serverDir]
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
const alerts = reqS("./services/career/jobAlerts");

const D14 = "d14cdf3a-2494-4d4f-bee0-90f862bf3389";
let k = 0;
const pt = () => [{ token: `ExponentPushToken[j${++k}]`, platform: "android", channels: "snd_v2", projectId: D14 }];
const UNI_LHR = oid(); const UNI_ICT = oid(); const UNI_NONE = oid();
fake.seed(coll("University"), [{ _id: UNI_LHR, name: "Sample Lahore University", city: "Lahore" },
  { _id: UNI_ICT, name: "Sample Capital University", city: "ICT" }, { _id: UNI_NONE, name: "Sample Cityless University", city: "" }]);
const ADMIN = oid();
fake.seed(coll("User"), [user(ADMIN, "admin", "Admin One")]);
const S = {};
const SPEC = {
  lahore: ["Lahore", UNI_NONE, true], lhr: ["lhr", null, true], uniLahore: ["", UNI_LHR, true], isb: ["Isb", null, true], uniIct: ["", UNI_ICT, true],
  karachi: ["karachi", UNI_LHR, true], noCity: ["", UNI_NONE, true], noUni: ["", null, true], outside: ["Karachi", null, true], weakLahore: ["Lahore", null, false],
};
const SKILLS = ["JavaScript", "React", "Node.js"];
const cv = (u, skills) => ({ _id: oid(), user: u, isPrimary: true, updatedAt: new Date(), personalInfo: { location: "" }, professionalSummary: { summary: "" }, workExperience: [], education: [],
  projects: [{ name: "Project", description: `Built with ${skills.join(", ")}.`, technologies: skills }], skills: skills.map((n) => ({ name: n, category: "" })), certifications: [], languages: [] });
for (const [who, [city, university, strong]] of Object.entries(SPEC)) {
  S[who] = oid();
  fake.seed(coll("User"), [user(S[who], "student", `Stu ${who}`, { city, university, pushTokens: pt() })]);
  fake.seed(coll("Resume"), [cv(S[who], strong ? SKILLS : ["JavaScript"])]);
}
fake.seed(coll("EngagementProfile"), Object.values(S).map((u) => ({ _id: oid(), user: u, notifPrefs: {}, push: {} })));
const WHO = Object.fromEntries(Object.entries(S).map(([w, id]) => [String(id), w]));
const MATCHING = Object.keys(S).filter((w) => w !== "weakLahore").sort();

const job = (extra) => ({ _id: oid(), title: "React intern", companyName: "Sample Co", location: "Lahore", locationType: "On-site", type: "Internship", skills: SKILLS,
  requirements: [], minExperience: 0, active: true, isExternal: false, postedBy: ADMIN, createdAt: new Date(), ...extra });
const queuedFor = (j) => (fake.STORE.get(coll("CareerJobAlert")) || []).filter((r) => String(r.job) === String(j._id)).map((r) => WHO[String(r.student)]).sort();
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
let day = 0;
// a new day for each job: one alert a day per student, and fresh caps
const fresh = () => {
  day += 1;
  NOW = RealDate.parse("2026-12-14T08:00:00.000Z") + day * 864e5;
  fake.STORE.set(coll("PushLog"), []);
  for (const p of fake.STORE.get(coll("EngagementProfile"))) p.push = {};
};
const live = async (extra) => {
  fresh();
  const j = job(extra);
  fake.seed(coll("Job"), [j]);
  const r = await alerts.onJobLive(j, { drainNow: false });
  return { j, r, who: queuedFor(j) };
};

(async () => {
  const server = start();
  const said = [];
  const realLog = console.log;
  console.log = (...a) => { said.push(a.map(String).join(" ")); realLog(...a); };
  process.env.FLAG_CAREER_MATCHING = "on";

  console.log("── placePushJobs set nowhere: as before");
  let x = await live({});
  check("a Lahore job: every student whose resume matches (any city), not the weak resume", same(x.who, MATCHING), x.who.join(","));
  check("…nothing logged about a place", !said.some((s) => s.startsWith("[place]")));
  await alerts.drain({ limit: 500 }); // delivered today; the next job is tomorrow

  console.log("── placePushJobs on by pilot ids (all but 'outside')");
  process.env.FLAG_PLACE_PUSH_JOBS = `ids:${Object.keys(S).filter((w) => w !== "outside").map((w) => S[w]).join(",")}`;
  x = await live({});
  check("on-site in Lahore: own Lahore, 'lhr', a Lahore university, no city ×2, 'outside' (no flag); not Isb, ICT, Karachi",
    same(x.who, ["lahore", "lhr", "noCity", "noUni", "outside", "uniLahore"]), x.who.join(","));
  check("…the log line is counts only", said.includes("[place] job_alert: place=job cities=1 pilot=9 skipped=3"), said.filter((s) => s.startsWith("[place]")).join(" | "));
  const d = await alerts.drain({ limit: 500 });
  const sentTo = (fake.STORE.get(coll("CareerJobAlert")) || []).filter((r) => String(r.job) === String(x.j._id) && r.status === "sent").map((r) => WHO[String(r.student)]).sort();
  check("…and the alerts are delivered to exactly them", same(sentTo, x.who), `${sentTo.join(",")} (${(d || []).length} rows)`);
  x = await live({ location: "Office in Blue Area", citySlug: "islamabad", locationType: "Hybrid" });
  check("hybrid with citySlug islamabad: 'Isb', the ICT university's student, no city ×2, 'outside'", same(x.who, ["isb", "noCity", "noUni", "outside", "uniIct"]), x.who.join(","));
  x = await live({ location: "Karachi, Sindh" });
  check("'Karachi, Sindh' (no citySlug): Karachi (own city over a Lahore university), no city ×2, 'outside'", same(x.who, ["karachi", "noCity", "noUni", "outside"]), x.who.join(","));
  x = await live({ location: "Remote", locationType: "Remote" });
  check("Remote: no place filter (every matching student)", same(x.who, MATCHING), x.who.join(","));
  check("…logged as place=everyone, nobody skipped", said.includes("[place] job_alert: place=everyone cities=0 pilot=9 skipped=0"));
  x = await live({ location: "Lahore or Karachi" });
  check("a location naming two cities (no citySlug): no place filter", same(x.who, MATCHING), x.who.join(","));
  x = await live({ location: "Quetta" });
  check("a city with no matching student: only no-city and 'outside'", same(x.who, ["noCity", "noUni", "outside"]), x.who.join(","));
  check("no [place] line names a city, a student or an id", !/Lahore|Karachi|Islamabad|Quetta|Stu |[0-9a-f]{24}/i.test(said.filter((s) => s.startsWith("[place]")).join("\n")));

  process.env.FLAG_PLACE_PUSH_JOBS = "on";
  x = await live({});
  check("on for everyone: 'outside' (Karachi) is now left out of a Lahore job", same(x.who, ["lahore", "lhr", "noCity", "noUni", "uniLahore"]), x.who.join(","));
  delete process.env.FLAG_PLACE_PUSH_JOBS;
  x = await live({});
  check("off again: as before", same(x.who, MATCHING), x.who.join(","));
  delete process.env.FLAG_CAREER_MATCHING;
  finish(server);
})().catch((e) => { console.log(`CRASH ${e.stack}`); process.exit(1); });
