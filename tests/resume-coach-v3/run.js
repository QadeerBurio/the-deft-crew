// Resume coach v3 (flag resumeCoachV3): the owner's fresher case (13 Dec), on fake-mongo with a scripted AI (no network).
//   flag off: the chat answers exactly as before (no quality, no before/after cards), /quality → 404
//   the score before fixes (BBA Indus, "delivered within 15 minutes", "grew user base by 1", "Comkincia", "businesses
//     toper", an empty 3rd project, target social media): ≤ 60, flags "grew by 1", "Comkincia" and the empty project
//   the review: each recruiter flag opens the right step; "grew by 1" challenged and dropped; the empty project asked
//     about; "businesses toper" rewritten (before/after card, spelling fixed); skills regrouped (Team work → soft,
//     "Comkincia" asked, never added); the speed claim and the React-on-a-BBA claim challenged
//   a fresh interview (feat/coach-v3-ux, the short order): target, education in one question, the best project, one more
//     entry, the summary, then "keep improving" (skills, roles, the kit's joggers); probing
//     follow-ups; rewrites with no invented number, employer or tool; skills only with evidence; the summary last
//   fact guard: topper → "Top of class" only when the student wrote topper / toper / first position; "ranked" elsewhere
//     dropped; never a new number, employer or tool
//   models: rewrite / summary / probe on OPENAI_MODEL_COACH (default gpt-4o, max_tokens 900 for rewrites); triage and
//     extraction on the small model; over the daily cap: the small model and fixed questions
//   the score after fixes > 60; each cap on its own; the kits and the skill list are well formed
//   node tests/resume-coach-v3/run.js [serverDir]
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || "test-only-not-a-key";
delete process.env.OPENAI_MODEL_COACH;
delete process.env.OPENAI_MODEL;
const h = require("../hiring-fixes/harness")(process.argv[2], { extraRoutes: [["/api/resume/ai", "./routes/resumeCoach.routes"]], models: ["Resume", "ResumeCoachSession", "AiDayUsage", "ResumeSpellCache"] });
const { check, oid, user, token, fake, coll, reqS } = h;
// round 2: the new app sends X-Resume-Client: coach-v3 (without it the chat is V2 even with the flag on; see
// tests/resume-coach-v3-header)
const call = (method, url, o = {}) => h.call(method, url, { ...o, headers: { "x-resume-client": "coach-v3", ...(o.headers || {}) } });
const fixture = require("./fixture");

const S = oid(); const O = oid(); const N = oid();
fake.seed(coll("User"), [user(S, "student", "Sana Malik"), user(O, "student", "Off Student"), user(N, "student", "New Student")]);
const T = { S: token(S, "student"), O: token(O, "student"), N: token(N, "student") };
const R1 = oid(); const R3 = oid(); const R2 = oid();
const withIds = (r) => ({ ...r, projects: r.projects.map((p) => ({ _id: oid(), ...p })), education: r.education.map((e) => ({ _id: oid(), ...e })), skills: r.skills.map((s) => ({ _id: oid(), ...s })) });
fake.seed(coll("Resume"), [
  { _id: R1, user: S, ...withIds(fixture.before()) },
  { _id: R3, user: O, ...withIds(fixture.before()) },
  { _id: R2, user: N, personalInfo: { firstName: "Ali", lastName: "Raza", email: "ali.raza@example.com", phone: "+92 300 2223334", city: "Karachi" }, settings: { track: "fresher" }, education: [], projects: [], skills: [], workExperience: [], activities: [] },
]);

// ---------- the scripted AI ----------
const calls = [];
const PULL = {
  "social media marketing intern": { targetRole: "social media marketing intern" },
  "BBA at Indus University": { programme: "BBA", university: "Indus University" },
  "I made Instagram posts in Canva for a class assignment": { name: "Instagram posts for a class assignment", did: ["made Instagram posts in Canva"], tools: ["Canva"] },
  "it grew user base by 1": { result: "grew user base by 1" },
  "a React food delivery app for class, I made the food delivery app in React, delivered within 15 minutes": { name: "food delivery app", did: ["made the food delivery app in React", "delivered within 15 minutes"], tools: ["React"] },
  "I designed the app screens and planned the launch posts, a friend coded it": { did: ["designed the app screens", "planned the launch posts"], tools: [] },
  "I designed the screens in Figma, a friend coded it": { did: ["designed the screens in Figma"], tools: ["Figma"] },
};
const REWRITE = [
  [/Made posts in Canva for the assignment/i, { bullets: ["Designed posts in Canva for a class assignment", "Grew the user base by 1 with Canva posts", "Designed posts in Canva for 200 users"], fixed: [] }],
  [/businesses toper/i, { bullets: ["Top of class in the BBA programme at Indus University", "Ranked first in class in the BBA programme"], fixed: [{ from: "toper", to: "topper" }, { from: "businesses", to: "business" }] }],
  [/designed the screens in Figma/i, { bullets: ["Designed the screens of a class food delivery app in Figma", "Built the food delivery app in React", "Delivered food within 15 minutes"], fixed: [] }],
  [/made Instagram posts in Canva/i, { bullets: ["Designed Instagram posts in Canva for a class assignment", "Grew the user base by 1 with Instagram posts", "Created 20 Instagram posts in Canva"], fixed: [] }],
  [/designed the app screens/i, { bullets: ["Designed the app screens for a class food delivery app", "Planned the launch posts for the app", "Built the app in React", "Delivered food within 15 minutes", "Designed screens for Foodpanda"], fixed: [] }],
];
reqS("./services/resumeCoach")._setClient({
  chat: { completions: { create: async (req) => {
    const sys = req.messages[0].content; const u = JSON.parse(req.messages[1].content || "{}");
    const kind = /Say what kind it is/.test(sys) ? "triage" : /From a student's answer/.test(sys) ? "pull" : /Rewrite one resume entry as 2 or 3 bullets/.test(sys) ? "rewrite"
      : /Write 2 resume summaries/.test(sys) ? "summaryV3" : /Ask the student one short/.test(sys) ? "probe" : /spelling mistakes/.test(sys) ? "spelling" : "other";
    calls.push({ kind, model: req.model, max: req.max_tokens, u });
    let out = {};
    if (kind === "triage") out = { kind: "answer", language: "en", english: u.answer };
    else if (kind === "pull") out = PULL[u.answer] || {};
    else if (kind === "rewrite") { const text = [...(u.facts.did || [])].join(" | "); out = (REWRITE.find(([re]) => re.test(text)) || [null, { bullets: [] }])[1]; }
    else if (kind === "summaryV3") out = { summaries: ["BBA student at Indus University aiming for a social media marketing internship. Designed Instagram posts in Canva for a class assignment and designed the app screens for a class food delivery app.", "BBA student at Indus University who worked at Foodpanda as a social media marketing intern, designing Instagram posts in Canva and planning launch posts for a class app."] };
    else if (kind === "probe") out = /number/.test(u.entry) ? { question: "Did it reach 500 people?", example: "500 views" } : { question: "Which part did you make yourself?", example: "I designed the posters" };
    else if (kind === "spelling") out = { mistakes: [] };
    return { choices: [{ message: { content: JSON.stringify(out) } }] };
  } } },
});

const Resume = reqS("./models/Resume");
const fresh = async (id) => JSON.parse(JSON.stringify(await Resume.findById(id).lean()));
const say = async (tok, id, text) => { const r = await call("POST", `/api/resume/ai/chat/${id}`, { tok, body: { text } }); if (process.env.DEBUG_CHAT) console.log(`   [${String(text).slice(0, 50)}] → ${r.status} ${(r.json?.data?.messages || []).map((m) => m.text).join(" | ")}`); return r; };
const keepAll = async (tok, id, r) => { const s = r.json.data.suggestions; const k = await call("POST", `/api/resume/ai/chat/${id}/keep`, { tok, body: { entryId: s.entryId, lines: s.items, kind: s.kind === "summary" ? "summary" : undefined } }); if (process.env.DEBUG_CHAT) console.log(`   [keep] → ${k.status} ${(k.json?.data?.messages || []).map((m) => m.text).join(" | ")}`); return k; };
const last = (r) => (r.json?.data?.messages || []).filter((m) => !m.card).map((m) => m.text).pop() || "";
const allText = (r) => (r.json?.data?.messages || []).map((m) => m.text).join(" | ");
const NUM = /\b\d+\b/g;

(async () => {
  const server = h.start();
  process.env.FLAG_RESUME_V2 = `ids:${S},${O},${N}`;
  process.env.FLAG_RESUME_COACH = `ids:${S},${O},${N}`;

  console.log("-- flag off: exactly as before");
  let r = await call("GET", `/api/resume/ai/quality/${R3}`, { tok: T.O });
  check("resumeCoachV3 off → /quality 404", r.status === 404);
  r = await call("GET", `/api/resume/ai/chat/${R3}?review=1`, { tok: T.O });
  check("off: the chat answers with no quality and no v3 fields", r.status === 200 && r.json.data.quality === undefined && !(r.json.data.suggestions && r.json.data.suggestions.cards), allText(r));
  check("off: the review starts from the V2 gaps (no recruiter-flag challenge)", !/what really changed/.test(allText(r)), allText(r));
  process.env.FLAG_RESUME_COACH_V3 = `ids:${S},${N}`;

  console.log("-- the score before fixes");
  r = await call("GET", `/api/resume/ai/quality/${R1}`, { tok: T.S });
  const q0 = r.json?.data || {};
  const codes = (q0.recruiterFlags || []).map((f) => f.code);
  check(`score ≤ 60 before fixes (${q0.score})`, r.status === 200 && q0.score <= 60, JSON.stringify(q0.parts));
  check("flags \"grew user base by 1\" (nonsense metric)", (q0.recruiterFlags || []).some((f) => f.code === "nonsense_metric" && /grew user base by 1/.test(f.text)), JSON.stringify(q0.recruiterFlags));
  check("flags \"Comkincia\" (spelling) and \"toper\"", (q0.recruiterFlags || []).some((f) => f.code === "spelling" && /Comkincia/.test(f.text) && /toper/.test(f.text) && /toper → topper/.test(f.fix)), JSON.stringify(q0.recruiterFlags));
  check("flags the empty 3rd project", (q0.recruiterFlags || []).some((f) => f.code === "empty_entry" && /Project 3/.test(f.text)), JSON.stringify(q0.recruiterFlags));
  check("exactly the top 3 flags, each with a fix; the cap is recorded", codes.length === 3 && q0.recruiterFlags.every((f) => f.fix) && q0.caps.some((c) => c.max === 60) && q0.allFlags === undefined);

  console.log("-- the review: one recruiter flag at a time");
  r = await call("GET", `/api/resume/ai/chat/${R1}?review=1`, { tok: T.S });
  check("v3 on: the answer carries quality", r.status === 200 && typeof r.json.data.quality?.score === "number" && r.json.data.quality.score <= 60);
  check("first: the nonsense metric is challenged", /"grew user base by 1": what really changed/.test(last(r)), allText(r));
  r = await say(T.S, R1, "skip");
  let s = r.json.data.suggestions || {};
  check("skip → the claim is dropped: only the honest line comes back (the \"by 1\" line and an invented \"200 users\" line are dropped)", JSON.stringify(s.items) === JSON.stringify(["Designed posts in Canva for a class assignment"]), JSON.stringify(s.items));
  check("before/after card: the student's old line above the new one; it will replace the old line", s.cards?.[0]?.before === "Made posts in Canva for the assignment, grew user base by 1" && s.cards[0].after === s.items[0] && s.replace === true, JSON.stringify(s.cards));
  let doc = await fresh(R1);
  check("nothing saved before keep", /grew user base by 1/.test(doc.projects[1].description));
  r = await keepAll(T.S, R1, r);
  doc = await fresh(R1);
  check("kept: the old line is replaced by the kept one", doc.projects[1].description === "Designed posts in Canva for a class assignment", doc.projects[1].description);
  check("next: the empty 3rd project is asked about", /"Project 3" is empty/.test(last(r)), allText(r));
  r = await say(T.S, R1, "skip");
  check("skip: left as it is (no claim added); next the education spelling rewrite", /fixed the wording of your education line/.test(allText(r)), allText(r));
  s = r.json.data.suggestions || {};
  check("toper/businesses fixed in the rewrite: \"Top of class…\" (topper) and \"Ranked first in class…\"", s.items?.length === 2 && s.items.every((x) => !/toper|businesses/i.test(x)) && /Top of class/.test(s.items[0]), JSON.stringify(s.items));
  check("the card shows \"businesses toper\" before, and the corrected words", s.cards?.[0]?.before === "businesses toper" && s.cards[0].fixed.some((f) => f.from === "toper" && f.to === "topper"), JSON.stringify(s.cards));
  r = await call("POST", `/api/resume/ai/chat/${R1}/keep`, { tok: T.S, body: { entryId: s.entryId, lines: [s.items[0]] } });
  doc = await fresh(R1);
  check("kept one line: the education line is replaced", doc.education[0].description === "Top of class in the BBA programme at Indus University", doc.education[0].description);
  r = await call("POST", `/api/resume/ai/chat/${R1}/next`, { tok: T.S });
  check("next: skills are tidied (Team work → Teamwork, soft skills)", /"Team work" → Teamwork \(soft skills\)/.test(last(r)), allText(r));
  r = await say(T.S, R1, "yes");
  doc = await fresh(R1);
  check("regrouped: Teamwork is a soft skill, Canva a tool", doc.skills.some((x) => x.name === "Teamwork" && x.group === "soft") && doc.skills.some((x) => x.name === "Canva" && x.group === "tools") && !doc.skills.some((x) => x.name === "Team work"));
  check("\"Comkincia\" is asked about, never accepted as typed", /what is "Comkincia"\?/.test(last(r)), allText(r));
  r = await say(T.S, R1, "communication");
  doc = await fresh(R1);
  check("its meaning confirmed and backed by an entry: Communication (soft) replaces Comkincia", doc.skills.some((x) => x.name === "Communication" && x.group === "soft") && !doc.skills.some((x) => /comkincia/i.test(x.name)), JSON.stringify(doc.skills.map((x) => `${x.name}/${x.group}`)));
  check("next: the speed claim on the food app is challenged", /"within 15 minutes": did that really happen/.test(allText(r)), allText(r));
  r = await say(T.S, R1, "it was the app's goal, we never tested it");
  // fix/coach-v3-flow: the tdc voice (lower-case sentence starts) for every v3 coach line
  check("then the React claim on a BBA: \"did you code it yourself…?\"", /you study BBA and mention React: did you code it yourself, or did you design, plan or market it\?/.test(last(r)), allText(r));
  r = await say(T.S, R1, "I designed the screens in Figma, a friend coded it");
  s = r.json.data.suggestions || {};
  check("only what she did: the React and 15-minute lines are dropped", JSON.stringify(s.items) === JSON.stringify(["Designed the screens of a class food delivery app in Figma"]), JSON.stringify(s.items));
  doc = await fresh(R1);
  check("React is taken off the project's tools, Figma added", !doc.projects[0].technologies.includes("React") && doc.projects[0].technologies.includes("Figma"), JSON.stringify(doc.projects[0].technologies));
  r = await keepAll(T.S, R1, r);
  r = await call("GET", `/api/resume/ai/quality/${R1}`, { tok: T.S });
  check(`after the review the score rises (${q0.score} → ${r.json.data.score}) and "grew by 1" / "Comkincia" are gone`, r.json.data.score > q0.score && !r.json.data.recruiterFlags.some((f) => f.code === "nonsense_metric" || /Comkincia/.test(f.text)), JSON.stringify(r.json.data.recruiterFlags));

  console.log("-- a fresh interview (feat/coach-v3-ux: the short order): target → education → the best project → one more → summary, then keep improving");
  r = await call("GET", `/api/resume/ai/chat/${R2}`, { tok: T.N });
  check("starts with the target role", /job or internship do you want/.test(last(r)), allText(r));
  r = await say(T.N, R2, "social media marketing intern");
  check("education in one question (degree, where, until when)", /what are you studying, where, and until when\?/.test(last(r)), allText(r));
  r = await say(T.N, R2, "BBA at Indus University");
  check("only the missing years after that", /when did you start, and when do you finish/.test(last(r)), allText(r));
  r = await say(T.N, R2, "2022 to 2026");
  check("then the best project, with the social media kit's hint (no jogger questions first, no education extras)", /tell me about your best project: what was it, and what did you make\? e\.g\. a class campaign, a brand analysis, posts you made for a page/.test(last(r)), allText(r));
  r = await say(T.N, R2, "I made Instagram posts in Canva for a class assignment");
  check("a project is started from the answer; outcome asked", (await fresh(R2)).projects.length === 1 && /what came out of it/.test(last(r)), allText(r));
  r = await say(T.N, R2, "it grew user base by 1");
  check("\"grew user base by 1\" is challenged", /"grew user base by 1": what really changed/.test(last(r)), allText(r));
  r = await say(T.N, R2, "skip");
  s = r.json.data.suggestions || {};
  check("the rewrite: no \"by 1\", no invented \"20 posts\"", JSON.stringify(s.items) === JSON.stringify(["Designed Instagram posts in Canva for a class assignment"]) && s.cards?.length === 1, JSON.stringify(s.items));
  r = await keepAll(T.N, R2, r);
  check("then one more entry: a project, job or society role", /one more project, job or society role\?/.test(last(r)), allText(r));
  r = await say(T.N, R2, "a React food delivery app for class, I made the food delivery app in React, delivered within 15 minutes");
  check("a project given there is kept as a project (outcome asked)", (await fresh(R2)).projects.length === 2 && /what came out of it/.test(last(r)), allText(r));
  r = await say(T.N, R2, "skip");
  check("the speed claim is challenged first", /"within 15 minutes": did that really happen/.test(last(r)), allText(r));
  r = await say(T.N, R2, "skip");
  check("then the tech fit: a BBA student and React", /you study BBA and mention React/.test(last(r)), allText(r));
  r = await say(T.N, R2, "I designed the app screens and planned the launch posts, a friend coded it");
  s = r.json.data.suggestions || {};
  check("never an invented number, employer or tool: React, 15 minutes and Foodpanda lines dropped", JSON.stringify(s.items) === JSON.stringify(["Designed the app screens for a class food delivery app", "Planned the launch posts for the app"]), JSON.stringify(s.items));
  r = await keepAll(T.N, R2, r);
  const sumCall = calls.filter((c) => c.kind === "summaryV3").pop();
  check("the summary comes in the short chat, from the kept lines", !!sumCall && sumCall.u.kept.includes("Designed Instagram posts in Canva for a class assignment"), JSON.stringify(sumCall && sumCall.u));
  s = r.json.data.suggestions || {};
  check("summary: aimed at the role; the one with an invented employer (Foodpanda) is dropped", s.kind === "summary" && s.items.length === 1 && /social media marketing/.test(s.items[0]) && !/Foodpanda/.test(s.items[0]), JSON.stringify(s.items));
  r = await keepAll(T.N, R2, r);
  check("then the question budget: finish, or keep improving", /want to finish now, or keep improving\?/.test(last(r)) && r.json.data.progress.question.n <= 10, allText(r) + " " + JSON.stringify(r.json.data.progress));
  r = await say(T.N, R2, "keep improving");
  check("keep improving → skills: the kit's evidenced skills are offered (Canva, Communication)", /your entries also show Canva, Communication/.test(last(r)), allText(r));
  r = await say(T.N, R2, "yes");
  check("then the student's own skills", /any other skills/.test(last(r)), allText(r));
  r = await say(T.N, R2, "Comkincia, Team work, content creation, Figma");
  check("\"Comkincia\": asked what it is", /what is "Comkincia"\?/.test(last(r)), allText(r));
  r = await say(T.N, R2, "skip");
  check("Team work has no evidence yet: asked where", /where did you use Teamwork\?/.test(last(r)), allText(r));
  r = await say(T.N, R2, "with my class group on the food app");
  check("Content Creation: asked where", /where did you use Content Creation\?/.test(last(r)), allText(r));
  r = await say(T.N, R2, "skip");
  check("Figma: asked where", /where did you use Figma\?/.test(last(r)), allText(r));
  r = await say(T.N, R2, "skip");
  doc = await fresh(R2);
  const sk = doc.skills.map((x) => `${x.name}/${x.group}`).sort();
  check("skills grouped correctly and evidence-backed only (no Comkincia, no unbacked Content Creation / Figma)", JSON.stringify(sk) === JSON.stringify(["Canva/tools", "Communication/soft", "Teamwork/soft"]), JSON.stringify(sk));
  r = await say(T.N, R2, "skip");
  r = await say(T.N, R2, "skip");
  check("still later: the social media kit's memory joggers (after the short chat)", /run or posted for a page/.test(last(r)), allText(r));
  doc = await fresh(R2);
  const said = ["social media marketing intern", "BBA at Indus University", "2022 to 2026", "I made Instagram posts in Canva for a class assignment", "it grew user base by 1", "a React food delivery app for class, I made the food delivery app in React, delivered within 15 minutes", "I designed the app screens and planned the launch posts, a friend coded it", "with my class group on the food app"].join(" ");
  const resumeText = [doc.professionalSummary.summary, ...doc.projects.map((p) => p.description)].join(" ");
  const nums = (resumeText.match(NUM) || []).filter((n) => !(said.match(NUM) || []).includes(n));
  check("the whole resume: no number, employer or tool the student didn't give", !nums.length && !/Foodpanda|Daraz|React/.test(resumeText), resumeText);

  console.log("-- the fact guard: topper, ranked");
  const { factsOk } = reqS("./services/resumeFactGuard");
  const topper = { originals: ["BBA at Indus, businesses toper"], facts: [] };
  const noTopper = { originals: ["BBA at Indus, I designed posters for my society"], facts: [] };
  check("toper in the student's text → \"Top of class\" and \"Ranked first in class\" accepted", factsOk("Top of class in the BBA programme", topper).ok && factsOk("Ranked first in class for BBA", topper).ok);
  check("first position also counts", factsOk("Ranked first in class", { originals: ["I got first position in my class"] }).ok);
  check("no topper in the text → both are dropped", !factsOk("Top of class in the BBA programme", noTopper).ok && !factsOk("Ranked first in class", noTopper).ok);
  check("\"ranked\" anywhere else is still a new claim, even for a topper", !factsOk("Ranked among the top designers in the university", topper).ok && !factsOk("Ranked 1st in the national competition", topper).ok);
  check("wording may change freely; a new number, employer, tool or result may not", factsOk("Designed society posters", noTopper).ok && !factsOk("Designed posters for 300 students", noTopper).ok && !factsOk("Designed posters for Daraz", noTopper).ok && !factsOk("Designed posters in Figma", noTopper).ok && !factsOk("Increased society engagement with posters", noTopper).ok);

  console.log("-- models and the daily cap");
  const rw = calls.filter((c) => c.kind === "rewrite");
  check("rewrites run on the coach model (gpt-4o by default) with max_tokens 900", rw.length >= 5 && rw.every((c) => c.model === "gpt-4o" && c.max === 900), JSON.stringify(rw.map((c) => [c.model, c.max])));
  check("the summary runs on the coach model", calls.filter((c) => c.kind === "summaryV3").every((c) => c.model === "gpt-4o"));
  check("triage and extraction stay on the small model", calls.filter((c) => c.kind === "triage" || c.kind === "pull").every((c) => c.model === "gpt-4o-mini"));
  const coachSvc = reqS("./services/resumeCoach");
  process.env.OPENAI_MODEL_COACH = "gpt-4o-2024-11-20";
  process.env.RATE_LIMIT_RESUME_AI_COACH_DAY_MAX = "1";
  const capUser = String(oid());
  const f1 = { section: "projects", did: ["designed the screens in Figma"], tools: ["Figma"], originals: ["I designed the screens in Figma"], before: ["designed the screens in Figma"] };
  const a1 = await coachSvc.rewriteV3(f1, { userId: capUser });
  const m1 = calls[calls.length - 1].model;
  const a2 = await coachSvc.rewriteV3(f1, { userId: capUser });
  const m2 = calls[calls.length - 1].model;
  check("OPENAI_MODEL_COACH is used while the user's daily budget lasts", m1 === "gpt-4o-2024-11-20" && !a1.capped, m1);
  check("over the cap: the small model, flagged as capped", m2 === "gpt-4o-mini" && a2.capped === true && a2.suggestions.length === 1, m2);
  const before = calls.length;
  const p = await coachSvc.probeV3({ issue: "what you did", entry: "posters" }, { userId: capUser });
  check("over the cap: no probe call (the chat uses its fixed question)", p === null && calls.length === before);
  const otherUser = String(oid());
  const p2 = await coachSvc.probeV3({ issue: "what you did", entry: "posters" }, { userId: otherUser });
  const p3 = await coachSvc.probeV3({ issue: "what you did", entry: "a number of posters" }, { userId: String(oid()) });
  check("a probe in budget is used; one that suggests a number is refused", p2 && /Which part/.test(p2.question) && p3 === null);
  delete process.env.RATE_LIMIT_RESUME_AI_COACH_DAY_MAX;
  delete process.env.OPENAI_MODEL_COACH;

  console.log("-- the score after fixes, and each cap");
  const { resumeQualityV3 } = reqS("./utils/resumeQualityV3");
  const qa = resumeQualityV3(fixture.after(), { pageGot: 10 });
  check(`after fixes: > 60 (${qa.score}), no caps`, qa.score > 60 && !qa.caps.length, JSON.stringify(qa));
  const only = (mut) => { const x = fixture.after(); mut(x); return resumeQualityV3(x, { pageGot: 10 }); };
  check("a spelling error alone → at most 60", only((x) => { x.projects[2].description += "\nPresented the reserch to the class"; }).score <= 60);
  check("a nonsense metric alone → at most 60", only((x) => { x.projects[1].description += "\nGrew the page's followers by 2"; }).score <= 60);
  check("an empty entry alone → at most 60", only((x) => { x.projects.push({ name: "Side project", description: "" }); }).score <= 60);
  check("no personal-contribution line → at most 50", only((x) => { x.projects.forEach((pp) => { pp.description = "The team worked on this project"; }); }).score <= 50);
  check("V2 is unchanged and still the stored strength", typeof reqS("./utils/resumeRules").resumeStrengthV2(fixture.before(), null).score === "number");

  console.log("-- the kits and the skill list");
  const { KITS, GENERIC_JOGGERS, kitFor } = reqS("./utils/roleKits");
  const tax = reqS("./utils/skillTaxonomy");
  check("11 kits (round 2: + accounting / finance, data, content writing, teaching, customer support), each with 3 joggers, ≥ 6 expected skills from the skill list and 2 example bullets", KITS.length === 11 && KITS.every((k) => k.joggers.length === 3 && k.core.length >= 6 && k.core.every((n) => tax.skillByName(n)) && k.examples.length === 2));
  check("the target roles map to their kits", kitFor("social media marketing intern").key === "smm" && kitFor("software engineer").key === "swe" && kitFor("HR intern").key === "hr" && kitFor("graphic designer").key === "design" && kitFor("finance analyst").key === "acct" && kitFor("business analyst").key === "biz" && kitFor("sales executive").key === "sales");
  check("5 generic fresher joggers (certificate, volunteering, society, family business, freelance)", GENERIC_JOGGERS.length === 5);
  const keys = new Map();
  let dup = null;
  for (const s2 of tax.SKILLS) for (const k of [s2.name, ...s2.aliases]) { const n = tax.norm(k); if (keys.has(n) && keys.get(n) !== s2.name) dup = `${k} (${keys.get(n)} / ${s2.name})`; keys.set(n, s2.name); }
  check("the skill list: no name or alias used twice; groups valid; hard skills stored as technical", !dup && tax.SKILLS.every((s2) => ["tools", "hard", "soft"].includes(s2.group) && s2.stored === { tools: "tools", hard: "technical", soft: "soft" }[s2.group]), dup);
  check("spelling: \"Team work\" → Teamwork (soft); \"Comunication\" → did you mean Communication; \"Comkincia\" → no match", tax.matchSkill("Team work").skill.name === "Teamwork" && tax.matchSkill("Comunication").kind === "close" && tax.matchSkill("Comkincia").kind === "none");

  h.finish(server);
})().catch((e) => { console.error(e); process.exit(1); });
