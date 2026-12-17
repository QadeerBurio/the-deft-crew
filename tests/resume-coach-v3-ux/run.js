// feat/coach-v3-ux (coach v3 + X-Resume-Client: coach-v3), on fake-mongo with a scripted AI (no network, no key):
//   - a fresher's whole chat reaches "finish, or keep improving?" within ~8 questions; an experienced one within ~10
//   - every reply: progress { score, friendly label, 5 section chips done / todo / na, question n of ~N }, tips (the
//     next best fix first, then the rest), quick-reply chips for the question asked
//   - "fix it" (the chat opened on a tip's key) asks that tip's question
//   - ↺ try again: a new rewrite of the same facts, twice at most; skip a draft: nothing written, on to the next
//   - "write my summary for me" (from the kept facts only)
//   - finish: the finish card (score before → after, what was added, the top 1–2 still to do)
//   - reopening an unfinished chat: the question count is back (the app's "continue where you left off" banner)
//   node tests/resume-coach-v3-ux/run.js [serverDir]
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || "test-only-not-a-key";
delete process.env.OPENAI_MODEL_COACH;
delete process.env.OPENAI_MODEL;
const h = require("../hiring-fixes/harness")(process.argv[2], { extraRoutes: [["/api/resume/ai", "./routes/resumeCoach.routes"]], models: ["Resume", "ResumeCoachSession", "AiDayUsage", "ResumeSpellCache", "University", "ProfessionalProfile"] });
const { check, oid, user, token, fake, coll, reqS } = h;
const call = (method, url, o = {}) => h.call(method, url, { ...o, headers: { "x-resume-client": "coach-v3", ...(o.headers || {}) } });

const P = {}; const T = {}; const R = {};
const blank = { personalInfo: {}, education: [], projects: [], skills: [], workExperience: [], activities: [], certifications: [], awards: [], languages: [] };
const people = [
  ["fresher", "Zara Fresher", { phone: "0300 1110001", city: "Karachi" }, { settings: { track: "fresher" } }],
  ["exp", "Kamran Exp", { phone: "0300 1110002", city: "Lahore" }, { settings: { track: "experienced" } }],
  ["tips", "Tara Tips", { phone: "0300 1110003", city: "Karachi" }, { settings: { track: "fresher" }, targetJob: { jobTitle: "data analyst intern" },
    education: [{ institution: "LUMS", degree: "BSc Economics", startDate: new Date("2022-09-01"), endDate: new Date("2026-06-01") }],
    projects: [{ name: "Sales dashboard", description: "", technologies: [] }] }],
  ["retry", "Rafay Retry", { phone: "0300 1110004", city: "Karachi" }, { settings: { track: "fresher" } }],
];
for (const [k, name, extra, resume] of people) {
  P[k] = oid(); R[k] = oid();
  fake.seed(coll("User"), [user(P[k], "student", name, extra)]);
  const r = { ...blank, ...JSON.parse(JSON.stringify(resume)) };
  for (const f of ["education", "projects"]) r[f] = (r[f] || []).map((e) => ({ _id: oid(), ...e }));
  fake.seed(coll("Resume"), [{ _id: R[k], user: P[k], ...r }]);
  T[k] = token(P[k], "student");
}

// ---------- the scripted AI ----------
const PULL = {
  "social media marketing intern": { targetRole: "social media marketing intern" },
  "BBA at IBA Karachi, 2022 – 2026": { programme: "BBA", university: "IBA Karachi" },
  "I ran a survey of 40 students in Google Forms and analysed it in Excel for my marketing class": { name: "Student survey for a marketing class", did: ["ran a survey of 40 students in Google Forms", "analysed it in Excel"], tools: ["Google Forms", "Excel"] },
  "it got an A": { result: "got an A" },
  "I designed 12 Instagram posts in Canva for my brand management class": { name: "Instagram posts for my brand management class", did: ["designed 12 Instagram posts in Canva for my brand management class"], tools: ["Canva"] },
  "the class page got 300 likes": { result: "the class page got 300 likes" },
  "backend engineer": { targetRole: "backend engineer" },
  "Backend Engineer at Sample Payments, Jul 2022 – present, I built the refunds API in Node.js": { organisation: "Sample Payments", role: "Backend Engineer", did: ["built the refunds API in Node.js"] },
  "it handles 400 refunds a day": { result: "handles 400 refunds a day" },
  "BS Computer Science at FAST, 2016 – 2020": { programme: "BS Computer Science", university: "FAST" },
  "I built a URL shortener in Go for a side project": { name: "URL shortener", did: ["built a URL shortener in Go"], tools: ["Go"] },
  "it has 50 users": { result: "has 50 users" },
  "I made the dashboard in Power BI from the sales sheet": { did: ["made the dashboard in Power BI from the sales sheet"], tools: ["Power BI"] },
};
let variant = 0; // ↺ try again: the test asks for another wording
reqS("./services/resumeCoach")._setClient({
  chat: { completions: { create: async (req) => {
    const sys = req.messages[0].content; const u = JSON.parse(req.messages[1].content || "{}");
    const kind = /Say what kind it is/.test(sys) ? "triage" : /From a student's answer/.test(sys) ? "pull" : /Rewrite one resume entry as 2 or 3 bullets/.test(sys) ? "rewrite"
      : /Write 2 resume summaries/.test(sys) ? "summaryV3" : /Ask the student one short/.test(sys) ? "probe" : /spelling mistakes/.test(sys) ? "spelling" : "other";
    let out = {};
    if (kind === "triage") out = { kind: "answer", language: "en", english: u.answer };
    else if (kind === "pull") out = PULL[u.answer] || {};
    else if (kind === "rewrite") { const d = (u.facts && u.facts.did) || []; out = { bullets: d.slice(0, 2).map((x) => { const t = variant ? x.replace(/^(ran|designed|built|made)\b/i, ["Conducted", "Carried out"][variant % 2]) : x; const u2 = t.replace(/\bmy\b/gi, "a"); return u2.charAt(0).toUpperCase() + u2.slice(1); }), fixed: [] }; }
    else if (kind === "summaryV3") out = { summaries: [`${u.programme || "Degree"} student at ${u.university || "university"} aiming for a ${u.targetRole || "role"} role. ${(u.kept || []).slice(0, 3).join(". ")}.`] };
    else if (kind === "probe") out = null;
    else if (kind === "spelling") out = { mistakes: [] };
    return { choices: [{ message: { content: JSON.stringify(out || {}) } }] };
  } } },
});

const Resume = reqS("./models/Resume");
const fresh = async (k) => JSON.parse(JSON.stringify(await Resume.findById(R[k]).lean()));
const qs = (r) => (r.json?.data?.messages || []).filter((m) => !m.card).map((m) => m.text);
const last = (r) => qs(r).pop() || "";
const transcripts = {};
const log = (k, who, t) => { (transcripts[k] = transcripts[k] || []).push(`${who}: ${t}`); };
const show = (k, r) => { for (const m of r.json?.data?.messages || []) log(k, "coach", m.card ? `[card] ${m.card.title}` : m.text); const s = r.json?.data?.suggestions; if (s && s.items) log(k, "coach", `[preview] ${s.items.join(" / ")}`); };
const open = async (k, q = "") => { const r = await call("GET", `/api/resume/ai/chat/${R[k]}${q}`, { tok: T[k] }); show(k, r); return r; };
const say = async (k, text) => { log(k, "student", text); const r = await call("POST", `/api/resume/ai/chat/${R[k]}`, { tok: T[k], body: { text } }); show(k, r); return r; };
const keep = async (k, r) => { const s = r.json.data.suggestions; log(k, "student", "[✓ keep]"); const x = await call("POST", `/api/resume/ai/chat/${R[k]}/keep`, { tok: T[k], body: { entryId: s.entryId, lines: s.items, kind: s.kind === "summary" ? "summary" : undefined } }); show(k, x); return x; };

(async () => {
  const server = h.start();
  process.env.FLAG_RESUME_COACH_V3 = "on"; process.env.FLAG_RESUME_COACH = "on"; process.env.FLAG_RESUME_V2 = "on";
  let r; let d;

  console.log("-- a fresher's whole chat: ~8 questions");
  r = await open("fresher");
  d = r.json.data;
  check("every reply: progress (score, friendly label, 5 section chips, question count)", d.progress && typeof d.progress.score === "number" && ["getting started", "getting there", "good", "strong"].includes(d.progress.label) && d.progress.sections.map((x) => x.key).join() === "role,education,projects,experience,summary" && d.progress.question.of === 8, JSON.stringify(d.progress));
  check("chips: target roles for the target question", /what job or internship/.test(last(r)) && d.chips.includes("social media marketing intern") && d.chips.length >= 3, JSON.stringify(d.chips));
  check("role chip: to do", d.progress.sections.find((x) => x.key === "role").status === "todo");
  r = await say("fresher", "social media marketing intern"); // a chip
  check("…sent as an answer: the role chip is done", r.json.data.progress.sections.find((x) => x.key === "role").status === "done");
  check("education in one question", /what are you studying, where, and until when\?/.test(last(r)), last(r));
  r = await say("fresher", "BBA at IBA Karachi, 2022 – 2026");
  check("degree + years in one answer: no separate years question", !/when did you start/.test(last(r)) && /best project/.test(last(r)), last(r));
  r = await say("fresher", "I ran a survey of 40 students in Google Forms and analysed it in Excel for my marketing class");
  check("result asked, with a skip chip", /what came out of it/.test(last(r)) && r.json.data.chips.includes("skip"), JSON.stringify(r.json.data.chips));
  r = await say("fresher", "it got an A");
  check("the rewrite comes back as a preview (bullet items)", (r.json.data.suggestions || {}).items?.length >= 1, JSON.stringify(r.json.data.suggestions));
  r = await keep("fresher", r);
  check("then one more entry", /one more project, job or society role/.test(last(r)), last(r));
  r = await say("fresher", "I designed 12 Instagram posts in Canva for my brand management class");
  r = await say("fresher", "the class page got 300 likes");
  if (r.json.data.suggestions) r = await keep("fresher", r);
  check("then the summary (offered: \"write my summary for me\")", (r.json.data.suggestions || {}).kind === "summary" || r.json.data.chips.includes("write my summary for me"), last(r) + " " + JSON.stringify(r.json.data.chips));
  check("…a summary from the kept lines only (\"write my summary for me\" or offered)", (r.json.data.suggestions || {}).kind === "summary" && r.json.data.suggestions.items.every((x) => /Ran a survey of 40 students/.test(x) && !/\b(?!40\b|12\b)\d+\b/.test(x)), JSON.stringify(r.json.data.suggestions));
  if ((r.json.data.suggestions || {}).kind === "summary") r = await keep("fresher", r);
  const nF = r.json.data.progress.question.n;
  check(`fresher: "finish, or keep improving?" within ~8 questions (${nF})`, /want to finish now, or keep improving\?/.test(last(r)) && nF <= 8 && r.json.data.chips.join() === "finish,keep improving", `${nF} ${last(r)} ${JSON.stringify(r.json.data.chips)}`);
  r = await say("fresher", "finish");
  d = r.json.data;
  check("finish: done, with the finish card", d.done && d.finish && typeof d.finish.before === "number" && typeof d.finish.after === "number", JSON.stringify(d.finish));
  check("finish card: before → after (the score went up), friendly labels", d.finish.after > d.finish.before && d.finish.after === d.quality.score && typeof d.finish.afterLabel === "string", JSON.stringify(d.finish));
  check("finish card: what was added (education, 2 projects or roles)", d.finish.added.some((a) => a.section === "education") && d.finish.added.filter((a) => ["projects", "experience", "activities"].includes(a.section)).reduce((n, a) => n + a.n, 0) >= 2, JSON.stringify(d.finish.added));
  check("finish card: at most 2 things still worth doing, in plain words", d.finish.next.length <= 2 && d.finish.next.every((x) => x.text && !/more entries/.test(x.text)), JSON.stringify(d.finish.next));

  console.log("-- an experienced student: ~10 questions");
  r = await open("exp");
  check("experienced: question budget ~10", r.json.data.progress.question.of === 10);
  r = await say("exp", "backend engineer");
  check("experienced: experience before education", /job, internship, tutoring or freelance work/.test(last(r)), last(r));
  r = await say("exp", "Backend Engineer at Sample Payments, Jul 2022 – present, I built the refunds API in Node.js");
  { const d0 = await fresh("exp"); check("a job answer to the job question stays a job (\"built the API\" is not a project)", d0.workExperience.length === 1 && d0.projects.length === 0 && !/nice, a project/.test(last(r)), last(r)); }
  check("…its result question: the short one", /what came out of it\?/.test(last(r)) && !/or say skip/.test(last(r)), last(r));
  for (let i = 0; i < 4 && !(r.json.data.suggestions); i++) r = await say("exp", /what came out/.test(last(r)) ? "it handles 400 refunds a day" : "skip");
  if (r.json.data.suggestions) r = await keep("exp", r);
  let eduSkips = 0;
  for (let i = 0; i < 12 && !/want to finish now/.test(last(r)) && !r.json.data.done; i++) {
    const q = last(r);
    if (/studying/.test(q) && eduSkips++ === 0) { r = await say("exp", "skip"); check("education skip: one short reminder, asked once more", /recruiters check education first\. what are you studying, and where\?/.test(last(r)) && r.json.data.messages.length === 1, JSON.stringify(r.json.data.messages.map((m) => m.text))); continue; }
    r = await say("exp", /studying/.test(q) ? "BS Computer Science at FAST, 2016 – 2020" : /project/.test(q) ? "I built a URL shortener in Go for a side project" : /what came out/.test(q) ? "it has 50 users" : "skip");
    if (r.json.data.suggestions) r = await keep("exp", r);
  }
  const nE = r.json.data.progress.question.n;
  check("no degree challenge before the degree is known", !transcripts.exp.some((l) => /non-computing subject/.test(l)), "");
  check("the job keeps its tool (\"in Node.js\")", (await fresh("exp")).workExperience[0].achievements.some((a) => /Node\.js/.test(a)), JSON.stringify((await fresh("exp")).workExperience[0].achievements));
  check(`experienced: "finish, or keep improving?" within ~10 questions (${nE})`, /want to finish now, or keep improving\?/.test(last(r)) && nE <= 10, `${nE} ${last(r)}`);

  console.log("-- tips: the next best fix, see all, fix it");
  r = await open("tips");
  d = r.json.data;
  check("tips: most useful first, more than one (\"see all tips\")", Array.isArray(d.tips) && d.tips.length >= 2 && d.tips[0].text, JSON.stringify(d.tips));
  const fixTip = d.tips.find((t) => t.key === "empty_entry" || t.key === "project_detail" || t.key === "projects") || d.tips[0];
  r = await open("tips", `?topic=${encodeURIComponent(fixTip.key)}${fixTip.entryId ? `&entryId=${fixTip.entryId}` : ""}`);
  check("\"fix it\" on the empty project: asks about that project", r.status === 200 && /Sales dashboard|project/i.test(last(r)), `${fixTip.key} → ${last(r)}`);
  r = await say("tips", "I made the dashboard in Power BI from the sales sheet");
  check("…the answer goes to that project", (await fresh("tips")).projects.length === 1, JSON.stringify((await fresh("tips")).projects));

  console.log("-- ↺ try again, skip a draft, write my summary");
  r = await open("retry");
  r = await say("retry", "social media marketing intern");
  r = await say("retry", "BBA at IBA Karachi, 2022 – 2026");
  r = await say("retry", "I ran a survey of 40 students in Google Forms and analysed it in Excel for my marketing class");
  r = await say("retry", "it got an A");
  const first = (r.json.data.suggestions || {}).items || [];
  variant = 1;
  r = await say("retry", "try again");
  const second = (r.json.data.suggestions || {}).items || [];
  check("↺ try again: a new rewrite of the same facts", second.length >= 1 && JSON.stringify(second) !== JSON.stringify(first), `${JSON.stringify(first)} → ${JSON.stringify(second)}`);
  variant = 2;
  r = await say("retry", "try again");
  r = await say("retry", "try again");
  variant = 0;
  check("…twice at most, then plainly", /best i can write without guessing/.test(last(r)), last(r));
  r = await say("retry", "skip");
  const doc = await fresh("retry");
  check("skip the draft: nothing written to the project, on to the next thing", doc.projects.length === 1 && !(doc.projects[0].description || "").trim() && /one more project, job or society role/.test(last(r)), last(r));
  r = await say("retry", "write my summary for me");
  check("\"write my summary for me\" with nothing kept yet: an honest \"not without guessing\", nothing invented", !(r.json.data.suggestions || {}).items && /couldn't write a summary from what we have without guessing/.test(last(r)), last(r) + " " + JSON.stringify(r.json.data.suggestions));

  console.log("-- reopening an unfinished chat: the question count is back (the banner)");
  const before = r.json.data.progress.question.n;
  r = await open("retry");
  check("reopen: no new message, the same question count and progress", (r.json.data.messages || []).length === 0 && r.json.data.progress.question.n === before && Array.isArray(r.json.data.chips), `${before} vs ${r.json.data.progress?.question?.n}`);

  for (const k of ["fresher", "exp"]) console.log(`\n==== transcript: ${k}\n${transcripts[k].join("\n")}`);
  h.finish(server);
})().catch((e) => { console.error(e); process.exit(1); });
