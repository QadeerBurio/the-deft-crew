// fix/coach-v3-flow (coach v3, flag resumeCoachV3 + X-Resume-Client: coach-v3), on fake-mongo with a scripted AI (no
// network, no key):
//   1. the live transcript: the city question answered with "i made a website" → the website is saved as a project, with
//      a follow-up; the city question is never asked twice in a row; with a city on the profile it's never asked at all
//   2. profile + a saved (V2-format) resume: a "here's what i already have" card, no question about a filled field
//   3. "no" / "nahi" / "none" = "I don't have this": not applicable, the chat goes on (never closed by it)
//   4. finish: "finish" → a confirm → "finish" → a summary; "keep going" → back to the same question
//   5. the missing list leaves out not-applicable items; a fresher with good projects and no job scores fairly
//   6. real off-topic is still redirected (friendly, rephrased, nothing saved); abuse too
//   7. an unfinished chat opens where it stopped
//   8. three sample conversations (fresher, designer, developer), printed for the report
//   node tests/resume-coach-v3-flow/run.js [serverDir]
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || "test-only-not-a-key";
delete process.env.OPENAI_MODEL_COACH;
delete process.env.OPENAI_MODEL;
const h = require("../hiring-fixes/harness")(process.argv[2], { extraRoutes: [["/api/resume/ai", "./routes/resumeCoach.routes"]], models: ["Resume", "ResumeCoachSession", "AiDayUsage", "ResumeSpellCache", "University", "ProfessionalProfile"] });
const { check, oid, user, token, fake, coll, reqS } = h;
const call = (method, url, o = {}) => h.call(method, url, { ...o, headers: { "x-resume-client": "coach-v3", ...(o.headers || {}) } });

// ---------- people ----------
const P = {}; const T = {}; const R = {};
const people = [
  // name, profile extras, resume
  ["live", "Hamza Live", { phone: "0300 1112223" }, {}], // no city on the profile: the live case
  ["city", "Sana City", { phone: "0300 2223334", city: "Karachi" }, {}],
  ["saved", "Ali Saved", { phone: "0300 3334445", city: "Lahore" }, {
    targetJob: { jobTitle: "data analyst intern" },
    education: [{ institution: "LUMS", degree: "BSc Economics", startDate: new Date("2022-09-01"), endDate: new Date("2026-06-01"), description: "- Dean's list 2024" }],
    projects: [{ name: "Sales dashboard", description: "Built a sales dashboard in Excel for a class case study", technologies: ["Excel"] }], // V2 format: a description, no bullets
    skills: [{ name: "Excel", group: "tools" }, { name: "SQL", group: "technical" }],
  }],
  ["fresher", "Zara Fresher", { phone: "0300 4445556", city: "Karachi" }, {}],
  ["designer", "Omar Designer", { phone: "0300 5556667", city: "Lahore" }, {}],
  ["developer", "Hiba Developer", { phone: "0300 6667778", city: "Islamabad" }, {}],
  ["off", "Usman Off", { phone: "0300 7778889", city: "Karachi" }, {}],
  ["noai", "Nida NoAI", { phone: "0300 8889990" }, {}],
  ["edu", "Ayesha Edu", { phone: "0300 9990001", city: "Karachi", universityName: "IBA Karachi", education: [{ school: "IBA Karachi", degree: "BBA", startYear: "2022", endYear: "2026" }] }, {}],
  ["eduuni", "Bilal Uni", { phone: "0300 9990002", city: "Karachi", universityName: "NED University" }, {}],
];
for (const [k, name, extra, resume] of people) {
  P[k] = oid(); R[k] = oid();
  fake.seed(coll("User"), [user(P[k], "student", name, extra)]);
  fake.seed(coll("Resume"), [{ _id: R[k], user: P[k], personalInfo: {}, settings: { track: "fresher" }, education: [], projects: [], skills: [], workExperience: [], activities: [], certifications: [], awards: [], languages: [],
    ...JSON.parse(JSON.stringify(resume)), ...(resume.education ? { education: resume.education.map((e) => ({ _id: oid(), ...e })) } : {}), ...(resume.projects ? { projects: resume.projects.map((p) => ({ _id: oid(), ...p })) } : {}), ...(resume.skills ? { skills: resume.skills.map((s) => ({ _id: oid(), ...s })) } : {}) }]);
  T[k] = token(P[k], "student");
}

// ---------- the scripted AI ----------
const PULL = {
  "i made a website": { name: "website", did: [], tools: [] },
  "a website for my uncle's bakery so people can see the menu. i built the pages in html and css": { did: ["built the pages in html and css", "a website for my uncle's bakery so people can see the menu"], tools: ["HTML", "CSS"] },
  "social media marketing intern": { targetRole: "social media marketing intern" },
  "ui ux designer intern": { targetRole: "ui ux designer intern" },
  "junior web developer": { targetRole: "junior web developer" },
  "BBA at IBA Karachi": { programme: "BBA", university: "IBA Karachi" },
  "BS Design at NCA": { programme: "BS Design", university: "NCA" },
  "BS Computer Science at FAST": { programme: "BS Computer Science", university: "FAST" },
  "Lahore": { city: "Lahore" },
  "BE Civil Engineering": { programme: "BE Civil Engineering" },
  "civil engineer trainee": { targetRole: "civil engineer trainee" },
};
const TRIAGE_OFF = /cricket|weather|joke|movie|biryani/i;
const calls = [];
const CLIENT = {
  chat: { completions: { create: async (req) => {
    const sys = req.messages[0].content; const u = JSON.parse(req.messages[1].content || "{}");
    const kind = /Say what kind it is/.test(sys) ? "triage" : /From a student's answer/.test(sys) ? "pull" : /Rewrite one resume entry as 2 or 3 bullets/.test(sys) ? "rewrite"
      : /Write 2 resume summaries/.test(sys) ? "summaryV3" : /Ask the student one short/.test(sys) ? "probe" : /spelling mistakes/.test(sys) ? "spelling" : "other";
    calls.push({ kind });
    let out = {};
    if (kind === "triage") out = TRIAGE_OFF.test(u.answer) ? { kind: "offtopic", language: "en", english: u.answer } : { kind: "answer", language: "en", english: u.answer };
    else if (kind === "pull") out = PULL[u.answer] || {};
    else if (kind === "rewrite") out = { bullets: (u.facts && u.facts.did || []).slice(0, 2).map((d) => d.charAt(0).toUpperCase() + d.slice(1)), fixed: [] };
    else if (kind === "summaryV3") out = { summaries: [] };
    else if (kind === "probe") out = { question: "Which part did you make yourself?", example: "I designed the posters" };
    else if (kind === "spelling") out = { mistakes: [] };
    return { choices: [{ message: { content: JSON.stringify(out) } }] };
  } } },
};
reqS("./services/resumeCoach")._setClient(CLIENT);

const Resume = reqS("./models/Resume");
const fresh = async (k) => JSON.parse(JSON.stringify(await Resume.findById(R[k]).lean()));
const texts = (r) => (r.json?.data?.messages || []).map((m) => m.text);
const questions = (r) => (r.json?.data?.messages || []).filter((m) => !m.card).map((m) => m.text);
const last = (r) => questions(r).pop() || "";
const transcripts = {};
const log = (k, who, t) => { (transcripts[k] = transcripts[k] || []).push(`${who}: ${t}`); };
const open = async (k, q = "") => { const r = await call("GET", `/api/resume/ai/chat/${R[k]}${q}`, { tok: T[k] }); for (const m of r.json?.data?.messages || []) log(k, "coach", m.card ? `[card] ${m.card.title}${m.card.lines?.length ? ` — ${m.card.lines.join(" · ")}` : ""}` : m.text); return r; };
const say = async (k, text) => { log(k, "student", text); const r = await call("POST", `/api/resume/ai/chat/${R[k]}`, { tok: T[k], body: { text } }); for (const m of r.json?.data?.messages || []) log(k, "coach", m.card ? `[card] ${m.card.title}${m.card.lines?.length ? ` — ${m.card.lines.join(" · ")}` : ""}` : m.text); return r; };

(async () => {
  const server = h.start();
  process.env.FLAG_RESUME_COACH_V3 = "on";
  process.env.FLAG_RESUME_COACH = "on";
  process.env.FLAG_RESUME_V2 = "on";
  let r;

  console.log("-- 1. the live transcript");
  r = await open("live");
  check("opens with what's known (the card) and asks only the missing city", r.status === 200 && r.json.data.messages.some((m) => m.card && m.card.section === "known") && /which city/.test(last(r)), texts(r).join(" | "));
  const cityQ = last(r);
  r = await say("live", "i made a website");
  let doc = await fresh("live");
  const site = (doc.projects || []).find((p) => /website/i.test(p.name));
  check("\"i made a website\" to the city question: saved as a project", !!site, JSON.stringify(doc.projects));
  check("…with a follow-up about it", /what did you build, and who was it for/.test(last(r)), last(r));
  check("…not the redirect, and not the city question again", !texts(r).some((t) => /only help with your resume/.test(t)) && !texts(r).some((t) => t === cityQ), texts(r).join(" | "));
  r = await say("live", "a website for my uncle's bakery so people can see the menu. i built the pages in html and css");
  doc = await fresh("live");
  check("the follow-up answer goes to the same project", (doc.projects || []).length === 1, JSON.stringify(doc.projects));
  let prev = "";
  let twice = false;
  for (const t of transcripts.live.filter((x) => x.startsWith("coach: ") && !x.startsWith("coach: [card]"))) { if (t === prev) twice = true; prev = t; }
  check("no identical question twice in a row (whole conversation)", !twice, transcripts.live.join(" || "));

  r = await open("city");
  check("a city on the profile: the city question is never asked; the first question is the target role", !texts(r).some((t) => /which city/.test(t)) && /what job or internship/.test(last(r)), texts(r).join(" | "));
  check("…the card shows the city", r.json.data.messages.some((m) => m.card && m.card.section === "known" && m.card.lines.some((l) => l === "city: Karachi")));
  doc = await fresh("city");
  check("…and it's on the resume (filled from the profile, only because it was empty)", doc.personalInfo.city === "Karachi" && doc.personalInfo.firstName === "Sana");

  console.log("-- education from the profile: only the missing part is asked");
  r = await open("edu");
  doc = await fresh("edu");
  const e0 = (doc.education || [])[0] || {};
  check("profile university + degree + years: education filled on the resume", e0.institution === "IBA Karachi" && e0.degree === "BBA" && String(e0.startDate).startsWith("2022") && String(e0.endDate).startsWith("2026"), JSON.stringify(doc.education));
  r = await say("edu", "social media marketing intern");
  check("…never \"what are you studying?\" nor the years; the next is the best project (feat/coach-v3-ux: no education extras in the short chat)", !transcripts.edu.some((t) => /what are you studying|when did you start/.test(t)) && /tell me about your best project/.test(last(r)), transcripts.edu.join(" || "));
  check("…the card shows the education", transcripts.edu.some((t) => /education: BBA, IBA Karachi/.test(t)));
  r = await open("eduuni");
  r = await say("eduuni", "civil engineer trainee");
  check("only the university on the profile: just the degree is asked (named with the university)", /which degree are you studying at NED University\?/.test(last(r)) && !transcripts.eduuni.some((t) => /what are you studying, and where/.test(t)), last(r));
  r = await say("eduuni", "BE Civil Engineering");
  doc = await fresh("eduuni");
  check("…saved to that entry, then only the years", (doc.education || []).length === 1 && doc.education[0].degree === "BE Civil Engineering" && doc.education[0].institution === "NED University" && /when did you start/.test(last(r)), JSON.stringify(doc.education) + " " + last(r));

  console.log("-- tdc voice and plain missing items");
  check("every v3 coach line starts lower case (the voice), outside quotes", Object.values(transcripts).flat().filter((t) => t.startsWith("coach: ") && !t.startsWith("coach: [card]")).every((t) => !/^coach: [A-Z][a-z]/.test(t)), Object.values(transcripts).flat().filter((t) => /^coach: [A-Z][a-z]/.test(t)).slice(0, 3).join(" || "));
  check("missing items in plain words (never \"add 2 more entries\")", !Object.values(transcripts).flat().some((t) => /more entries/.test(t)));

  console.log("-- 2. profile + a saved (V2-format) resume");
  const before = await fresh("saved");
  r = await open("saved");
  const asked = questions(r).join(" | ");
  check("no question about a filled field (contact, target, education)", !/which city|full name|what email|phone number|what job or internship|what are you studying|when did you start/.test(asked), asked);
  const card = r.json.data.messages.find((m) => m.card && m.card.section === "known")?.card;
  check("the card lists the target role, education, the project and skills, each with its builder step", card && ["target role: data analyst intern", "education: BSc Economics, LUMS", "project: Sales dashboard"].every((l) => card.lines.includes(l)) && card.lines.some((l) => /^skills: Excel, SQL/.test(l)) && card.items.every((i) => i.step), JSON.stringify(card));
  doc = await fresh("saved");
  check("nothing on the saved resume was changed (only empty contact fields filled)", JSON.stringify(doc.education) === JSON.stringify(before.education) && JSON.stringify(doc.projects) === JSON.stringify(before.projects) && doc.targetJob.jobTitle === "data analyst intern" && doc.personalInfo.city === "Lahore");

  console.log("-- 3. \"no\" = I don't have this; 4. finish");
  r = await open("fresher");
  r = await say("fresher", "social media marketing intern");
  r = await say("fresher", "BBA at IBA Karachi");
  // walk to the experience question (answering "no" / "nahi" / "none" on the way)
  const NO = ["no", "nahi", "none", "nope", "na", "I don't have"];
  let n = 0; let sawExperience = false; let closedByNo = false;
  for (let i = 0; i < 25; i++) {
    const q = last(r);
    if (/one more project, job or society role|job, internship|worked, interned/i.test(q)) sawExperience = true;
    if (r.json.data.done) { closedByNo = true; break; }
    if (/want to finish now/.test(q)) break;
    r = await say("fresher", NO[n++ % NO.length]);
  }
  doc = await fresh("fresher");
  check("the experience question came, and \"no\" was taken as I don't have this (not applicable)", sawExperience && (doc.settings.waived || []).includes("experience"), JSON.stringify(doc.settings));
  check("\"no\" never closed the chat", !closedByNo, transcripts.fresher.slice(-6).join(" || "));
  check("experience \"no\": a fresher-friendly next step", transcripts.fresher.some((t) => /let's add a project or course instead/.test(t)));
  check("the reply lists not-applicable items, never as missing", (r.json.data.notApplicable || []).some((x) => x.key === "experience") && !(r.json.data.gaps || []).some((g) => g.section === "experience"), JSON.stringify({ na: r.json.data.notApplicable, gaps: (r.json.data.gaps || []).map((g) => g.key) }));
  check("when only skipped items are left (or the short chat is done): the student is asked, not closed", /want to finish now, or keep improving\? you can come back anytime/.test(last(r)) && !r.json.data.done, last(r));
  r = await say("fresher", "keep going");
  check("\"keep going\": the chat carries on", !r.json.data.done && questions(r).length > 0, texts(r).join(" | "));
  r = await say("fresher", "finish");
  check("explicit \"finish\": a confirm first", /want to finish now/.test(last(r)) && !r.json.data.done, last(r));
  r = await say("fresher", "finish");
  check("…confirmed: done, with a summary (what to fix, what's not applicable)", r.json.data.done && /done for now/.test(last(r)) && /not applicable: .*work experience/.test(last(r)), last(r));

  console.log("-- \"keep going\" returns to the question it left");
  r = await open("designer");
  r = await say("designer", "ui ux designer intern");
  const qBefore = last(r);
  r = await say("designer", "done");
  check("\"done\" mid-chat: confirm", /want to finish now/.test(last(r)));
  r = await say("designer", "keep going");
  check("\"keep going\": the same question back (not closed)", !r.json.data.done && last(r).includes(qBefore.replace(/^let me put it another way: /, "").slice(0, 30)), `${qBefore} → ${last(r)}`);

  console.log("-- 5. a fresher with good projects and no job: a fair score");
  const Q = reqS("./utils/resumeQualityV3");
  const strong = { personalInfo: { firstName: "Zara", lastName: "Khan", email: "zara.khan@example.com", phone: "0300 1234567", city: "Karachi" }, settings: { track: "fresher", waived: ["experience"] }, targetJob: { jobTitle: "social media marketing intern" },
    education: [{ institution: "IBA Karachi", degree: "BBA", startDate: "2022-09-01", endDate: "2026-06-01", description: "- Dean's list 2024" }],
    projects: [{ name: "Campus food survey", bullets: ["Designed a survey for 120 students and analysed the answers in Excel", "Presented the findings to the student council"], technologies: ["Excel"] },
      { name: "Society Instagram page", bullets: ["Created 24 Instagram posts in Canva for the Business Society's orientation week", "Wrote captions and scheduled posts in Meta Business Suite"], technologies: ["Canva"] }],
    skills: [{ name: "Excel", group: "tools" }, { name: "Canva", group: "tools" }, { name: "Content creation", group: "technical" }, { name: "Market research", group: "technical" }, { name: "Teamwork", group: "soft" }, { name: "Communication", group: "soft" }],
    professionalSummary: { summary: "BBA student at IBA Karachi aiming for a social media marketing internship. Ran a 120-student survey in Excel and created 24 posts in Canva for the Business Society's orientation week." } };
  const q = Q.resumeQualityV3(strong, { pageGot: 8 });
  check("no job (not applicable) + 2 strong projects: not \"weak\" (score ≥ 70)", q.score >= 70 && q.label !== "weak", JSON.stringify({ score: q.score, label: q.label, parts: q.parts }));
  check("…and no gap for experience", !Q.resumeStrengthV3(strong, null).gaps.some((g) => g.section === "experience"));

  console.log("-- 6. real off-topic is still redirected");
  r = await open("off");
  const offQ = last(r);
  r = await say("off", "mujhe cricket pasand hai");
  doc = await fresh("off");
  check("off-topic: a friendly redirect, the question rephrased (example + skip), nothing saved", /i'd love to help with your resume/.test(last(r)) && /for example:/.test(last(r)) && /or say "skip"/.test(last(r)) && !(doc.targetJob && doc.targetJob.jobTitle), last(r));
  check("…not the same text as the question before", last(r) !== offQ);
  r = await say("off", "you idiot bc");
  check("abuse: redirected too", /keep it friendly/.test(last(r)));

  console.log("-- 7. an unfinished chat opens where it stopped");
  const before7 = (await reqS("./models/ResumeCoachSession").findOne({ resume: R.designer }).lean()).messages.length;
  r = await open("designer");
  check("reopening: the whole conversation back, no new question added", r.status === 200 && (r.json.data.all || []).length === before7 && (r.json.data.messages || []).length === 0, `${before7} vs ${(r.json.data.all || []).length}`);

  console.log("-- fallback: the AI is down (over the cap or an outage): the same flow on the fixed questions");
  const coachSvc = reqS("./services/resumeCoach");
  coachSvc._setClient({ chat: { completions: { create: async () => { throw Object.assign(new Error("down"), { status: 503 }); } } } });
  r = await open("noai");
  check("AI down: the chat still opens and asks only the missing city", r.status === 200 && /which city/.test(last(r)), texts(r).join(" | "));
  r = await say("noai", "i made a website");
  doc = await fresh("noai");
  check("AI down: \"i made a website\" is still kept as a project with its follow-up", (doc.projects || []).some((p) => /website/i.test(p.name)) && /what did you build/.test(last(r)), texts(r).join(" | "));
  coachSvc._setClient(CLIENT);

  console.log("-- 8. three sample conversations");
  r = await open("developer");
  r = await say("developer", "junior web developer");
  r = await say("developer", "i made a website"); // to the education question: out of order
  doc = await fresh("developer");
  check("developer: \"i made a website\" to the education question: saved as a project, follow-up asked", (doc.projects || []).some((p) => /website/i.test(p.name)) && /what did you build, and who was it for/.test(last(r)), texts(r).join(" | "));
  r = await say("developer", "a website for my uncle's bakery so people can see the menu. i built the pages in html and css");
  r = await say("developer", "skip");
  r = await say("developer", "finish");
  r = await say("developer", "finish");
  check("developer: finished with a summary", r.json.data.done && /done for now/.test(last(r)));
  // a real education answer that mentions a project stays an education answer
  r = await open("designer");
  r = await say("designer", "BS Design at NCA");
  doc = await fresh("designer");
  check("designer: a real degree answer is saved as education (not taken as a project)", (doc.education || []).some((e) => /NCA/.test(e.institution)), JSON.stringify(doc.education));
  r = await say("designer", "2022 – 2026");
  r = await say("designer", "finish");
  r = await say("designer", "finish");
  for (const k of ["fresher", "designer", "developer", "live"]) console.log(`\n==== sample: ${k}\n${transcripts[k].join("\n")}`);
  h.finish(server);
})().catch((e) => { console.error(e); process.exit(1); });
