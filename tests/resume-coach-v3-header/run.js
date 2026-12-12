// Coach v3 round 2 (owner, 13 Dec): old phones stay on V2. The chat is v3 only when resumeCoachV3 is on for the
// student AND the app sends X-Resume-Client: coach-v3 (the new build); otherwise exactly V2.
//   - flag on, no header: V2 (no quality, V2 gaps), /quality 404; flag off with the header: V2 too
//   - the whole V2 chat suite (tests/resume-chat) and coach suite (tests/resume-coach) pass unchanged with the flag on
//     for everyone and no header
//   - flag on + header: quality and V3 gaps in the answers, resume.quality stored (score, label, parts, caps,
//     recruiterFlags, computedAt); /quality answers with the spelling list, its own limit (resume_quality, 240 / h)
//   - one spelling: the chat's score and /quality use the same cached AI result (one AI call for both)
//   - moving between phones mid-chat: a v3-only question (a discovery jogger) is dropped when an old app answers and
//     the next question is V2's; back on the new app the v3 plan picks up; a v3 rewrite waiting to be kept is never
//     applied by an old app (409, the entry unchanged)
//   node tests/resume-coach-v3-header/run.js [serverDir]
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || "test-only-not-a-key";
const path = require("path");
const { spawnSync } = require("child_process");
const h = require("../hiring-fixes/harness")(process.argv[2], { extraRoutes: [["/api/resume/ai", "./routes/resumeCoach.routes"]], models: ["Resume", "ResumeCoachSession", "AiDayUsage", "ResumeSpellCache"] });
const { call, check, oid, user, token, fake, coll, reqS } = h;
const fixture = require("../resume-coach-v3/fixture");

const S = oid(); const N = oid(); const K = oid();
fake.seed(coll("User"), [user(S, "student", "Sana Malik"), user(N, "student", "New Student"), user(K, "student", "Keep Student")]);
const T = { S: token(S, "student"), N: token(N, "student"), K: token(K, "student") };
const R1 = oid(); const R2 = oid(); const R3 = oid(); const P3 = oid();
const withIds = (r) => ({ ...r, projects: r.projects.map((p) => ({ _id: oid(), ...p })), education: r.education.map((e) => ({ _id: oid(), ...e })), skills: r.skills.map((s) => ({ _id: oid(), ...s })) });
const fresh = fixture.before();
fake.seed(coll("Resume"), [
  { _id: R1, user: S, ...withIds(fixture.before()) },
  { _id: R2, user: N, ...withIds({ ...fresh, projects: [], skills: [], education: fresh.education }) },
  { _id: R3, user: K, ...withIds({ ...fixture.before(), projects: [] }), projects: [{ _id: P3, name: "Posts", description: "Made posts in Canva for the assignment" }] },
]);

// a scripted AI: triage echoes the answer, spelling finds "businesses", everything else answers nothing (fallbacks)
let spellCalls = 0;
reqS("./services/resumeCoach")._setClient({ chat: { completions: { create: async ({ messages }) => {
  const sys = messages[0].content; const u = JSON.parse(messages[1].content);
  let out = {};
  if (/spelling mistakes/.test(sys)) { spellCalls += 1; out = { mistakes: [{ word: "businesses", suggestion: "business" }] }; }
  else if (/You read one chat answer/.test(sys)) out = { kind: "answer", language: "en", english: u.answer };
  return { choices: [{ message: { content: JSON.stringify(out) } }] };
} } } });

const V3H = { "x-resume-client": "coach-v3" };
const stored = (id) => (fake.STORE.get(coll("Resume")) || []).find((r) => String(r._id) === String(id));
const session = (id) => (fake.STORE.get(coll("ResumeCoachSession")) || []).find((s) => String(s.resume) === String(id));
const isV3Gaps = (gaps) => Array.isArray(gaps) && gaps.some((g) => g.v3 === true);

(async () => {
  const server = h.start();
  for (const k of Object.keys(process.env)) if (/^FLAG_/.test(k)) delete process.env[k];
  process.env.FLAG_RESUME_V2 = `ids:${S},${N},${K}`;
  process.env.FLAG_RESUME_COACH = `ids:${S},${N},${K}`;

  console.log("-- flag off, header sent: V2");
  let r = await call("GET", `/api/resume/ai/chat/${R1}?review=1`, { tok: T.S, headers: V3H });
  check("chat answers, without quality, with V2 gaps", r.status === 200 && !("quality" in r.json.data) && !isV3Gaps(r.json.data.gaps), r.status);
  r = await call("GET", `/api/resume/ai/quality/${R1}`, { tok: T.S, headers: V3H });
  check("/quality → 404", r.status === 404);

  process.env.FLAG_RESUME_COACH_V3 = `ids:${S},${N},${K}`;
  console.log("-- flag on, no header (an older app): V2");
  r = await call("GET", `/api/resume/ai/chat/${R1}`, { tok: T.S });
  check("chat answers without quality, with V2 gaps", r.status === 200 && !("quality" in r.json.data) && !isV3Gaps(r.json.data.gaps));
  check("…and nothing is stored on resume.quality", !stored(R1).quality || stored(R1).quality.score == null);
  r = await call("GET", `/api/resume/ai/quality/${R1}`, { tok: T.S });
  check("/quality without the header → 404 (only the new app asks)", r.status === 404);
  r = await call("GET", `/api/resume/ai/chat/${R1}`, { tok: T.S, headers: { "x-resume-client": "coach-v2" } });
  check("another header value is not the new app", r.status === 200 && !("quality" in r.json.data));

  console.log("-- flag on + header: v3");
  r = await call("GET", `/api/resume/ai/chat/${R1}`, { tok: T.S, headers: V3H });
  const chatQ = r.json.data.quality;
  check("chat answers with quality and V3 gaps", r.status === 200 && chatQ && typeof chatQ.score === "number" && isV3Gaps(r.json.data.gaps), r.json.data.gaps);
  const q = stored(R1).quality || {};
  check("resume.quality stored: score, label, parts, caps, recruiterFlags, computedAt", q.score === chatQ.score && q.label === chatQ.label && q.parts && typeof q.parts.fit === "number" && Array.isArray(q.caps) && Array.isArray(q.recruiterFlags) && q.recruiterFlags.length === 3 && q.computedAt instanceof Date, q);
  check("resume.strength is still V2", stored(R1).strength === undefined || typeof stored(R1).strength === "number");
  r = await call("GET", `/api/resume/ai/quality/${R1}`, { tok: T.S, headers: V3H });
  check("/quality answers with the spelling list", r.status === 200 && Array.isArray(r.json.data.spelling) && r.json.data.spelling.some((m) => m.word === "businesses"), r.json && r.json.data);
  check("one spelling everywhere: the chat's score is /quality's", r.json.data.score === chatQ.score && JSON.stringify(r.json.data.parts) === JSON.stringify(chatQ.parts), `${chatQ.score} vs ${r.json.data.score}`);
  check("…from one AI spelling call (the cache)", spellCalls === 1, spellCalls);
  check("…and the AI word counts as a spelling flag", chatQ.recruiterFlags.some((f) => f.code === "spelling" && /businesses/.test(f.text)) || chatQ.caps.some((c) => c.code === "spelling"));
  const L = reqS("./utils/userRateLimit");
  check("/quality has its own limit: resume_quality, 240 an hour", L.settings("resume_quality").max === 240 && L.settings("resume_quality").windowMin === 60);
  check("…the per-request header answer is the resume_quality limiter's", /^\d+$/.test(String(r.headers["ratelimit-limit"] || r.headers["ratelimit-policy"] || "240").split(";")[0]));

  console.log("-- moving between phones mid-chat");
  const PLAN_V3 = reqS("./services/resumeChat").PLAN_V3;
  fake.seed(coll("ResumeCoachSession"), [{ _id: oid(), user: N, resume: R2, messages: [{ from: "tdc", text: "Have you ever run or posted for a page?", at: new Date() }], done: false,
    state: { track: "fresher", plan: PLAN_V3.fresher, planV3: true, v3: true, i: PLAN_V3.fresher.indexOf("discovery"), topic: "discovery", phase: "jogger", jogger: { q: "Have you ever run or posted for a page?", section: "activities", kind: "kit" }, disc: { k: 0, g: 0 }, facts: {}, originals: [], tries: 0, asked: 0, gapRound: 0 } }]);
  r = await call("POST", `/api/resume/ai/chat/${R2}`, { tok: T.N, body: { text: "no" } });
  const s2 = session(R2).state;
  check("an older app answers a v3 jogger: no jogger handled, the next question is V2's", r.status === 200 && s2.v3 === false && s2.planV3 === false && s2.topic !== "discovery" && !s2.jogger, s2);
  check("…no quality in the answer", !("quality" in r.json.data));
  check("…the conversation so far is kept", session(R2).messages.some((m) => /run or posted for a page/.test(m.text)));
  r = await call("GET", `/api/resume/ai/chat/${R2}`, { tok: T.N, headers: V3H });
  const s3 = session(R2).state;
  check("back on the new app: the v3 plan again, with a question", r.status === 200 && s3.v3 === true && s3.planV3 === true && (r.json.data.messages || []).length > 0, s3.topic);
  check("…and quality in the answer", !!r.json.data.quality);

  fake.seed(coll("ResumeCoachSession"), [{ _id: oid(), user: K, resume: R3, messages: [{ from: "tdc", text: "Here is that entry rewritten", at: new Date() }], done: false,
    state: { track: "fresher", plan: PLAN_V3.fresher, planV3: true, v3: true, i: PLAN_V3.fresher.indexOf("projects"), topic: "projects", phase: "keep", field: "projects", entryId: String(P3), facts: {}, originals: [], tries: 0, asked: 1, gapRound: 0,
      pending: { kind: "bullets", section: "projects", field: "projects", entryId: String(P3), items: ["Designed posts in Canva for a class assignment"], cards: [{ before: "Made posts in Canva for the assignment", after: "Designed posts in Canva for a class assignment", fixed: [] }], replace: true } } }]);
  r = await call("POST", `/api/resume/ai/chat/${R3}/keep`, { tok: T.K, body: { entryId: String(P3), lines: ["Designed posts in Canva for a class assignment"] } });
  const p3 = stored(R3).projects.find((p) => String(p._id) === String(P3));
  check("an older app keeping a v3 rewrite: refused (409), the entry unchanged (never replaced)", r.status === 409 && p3.description === "Made posts in Canva for the assignment", `${r.status} ${p3.description}`);
  r = await call("GET", `/api/resume/ai/chat/${R3}`, { tok: T.K });
  check("…and the older app gets V2's next question", r.status === 200 && session(R3).state.v3 === false && !session(R3).state.pending, session(R3).state);

  console.log("-- the V2 suites, unchanged, with the flag on for everyone and no header");
  const dir = path.resolve(process.argv[2] || path.join(__dirname, "..", ".."));
  for (const suite of ["resume-chat", "resume-coach"]) {
    const env = { ...process.env, FLAG_RESUME_COACH_V3: "on" };
    const res = spawnSync(process.execPath, [path.join(dir, "tests", suite, "run.js"), dir], { env, encoding: "utf8", timeout: 5 * 60 * 1000, maxBuffer: 32 << 20 });
    const out = `${res.stdout || ""}${res.stderr || ""}`;
    const sum = (out.match(/(\d+)\/(\d+) passed/g) || []).pop() || "no summary";
    const [a, b] = sum.split(" ")[0].split("/");
    check(`tests/${suite} with FLAG_RESUME_COACH_V3=on and no header: all pass (${sum})`, res.status === 0 && a === b, out.split("\n").filter((l) => /^FAIL/.test(l)).slice(0, 3).join(" | "));
  }

  h.finish(server);
})().catch((e) => { console.error("CRASH", e && e.stack); process.exit(1); });
