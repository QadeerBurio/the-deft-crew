// services/resumeChat.js
// Resume full fix (flags resumeV2 + resumeCoach): "build it by chatting", a real interview run on the server.
//   - one question at a time, section by section in the track's order (fresher: contact, target, education, projects,
//     skills, activities, then experience as optional; experienced: contact, target, experience first), covering every
//     section (contact, summary, skills, certifications, awards, languages too), "another project / role?" until the
//     minimums (utils/resumeRules resumeStrengthV2; V3's with coach v3) are met, then the gap check, asking again until it passes
//   - follow-ups when an answer is thin: what did you do, which tools, any result or number (the coach's own questions
//     from services/resumeCoach bullets are used, never ignored)
//   - English, Urdu and Roman Urdu: each answer is first translated to English (triage), the fields are pulled from the
//     translation and checked against it, and the fact guard also checks the ORIGINAL answer: a number, name or employer
//     that isn't in what the student wrote is dropped. Nothing is ever saved from a raw sentence: when nothing can be
//     pulled out, the question is asked again. The resume is always written in English.
//   - a skip is only an answer that is entirely a skip ("no", "nothing", "skip", "nahi", "kuch nahi"); "nothing much but
//     I tutored…" is an answer. Empty, very long, off-topic or abusive: a polite redirect, nothing saved.
//   - every saved item is a card (section, entry id, lines) the app shows and the student can edit; "keep" writes to the
//     entry by its id, never by name. The conversation and the step are saved (ResumeCoachSession): reopening continues.
//   start(user, resumeId, { topic }) / say(user, resumeId, text) / keep(user, resumeId, { entryId, lines }) / next(...)
//     → { messages (new ones), all? , cards, suggestions, state, gaps, done }
const { askJson, coach, corpusOf } = require("./resumeCoach");
const { numbersIn } = require("./resumeStudio/validator");
const { resumeStrengthV2, trackOf, linesOf, projectContributionIn } = require("../utils/resumeRules");
// coach v3 (flag resumeCoachV3, passed in by the route as ctx.v3): see the v3 section below
const v3 = () => require("./resumeChatV3");

class ChatError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }
const str = (v, max = 600) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, max);
const list = (v) => (Array.isArray(v) ? v : []);
const MAX_ANSWER = 1500;

// ---------- input checks ----------
const SKIP_RE = /^\s*(no+|nope|nah|na|none|none yet|nothing|nothing yet|not yet|not really|skip|skip it|pass|n\/a|nahi+|nahin|nai|nhi|kuch nahi|kuch bhi nahi|koi nahi|abhi nahi|nahi hai|no thanks|no thank you|i (?:don'?t|do not) have(?: (?:any|one|it|this|that|anything))?(?: yet)?|(?:i )?(?:don'?t|do not) have (?:any|one|it|this|that)(?: yet)?|nothing to add|not applicable|mere paas nahi(?: hai)?)\s*[.!]*\s*$/i;
const YES_RE = /^\s*(yes|yeah|yep|yup|sure|ok|okay|haan|han|ji|ji haan|jee|of course)\s*[.!]*\s*$/i;
// fix/coach-v3-flow: the student ends the chat (the app's finish button sends "finish"); a confirm comes first
const FINISH_RE = /^\s*(finish|finished|finish now|done|i'?m done|i am done|stop|end|end chat|that'?s all|that'?s it|bas|khatam|khatam karo|bas karo)\s*[.!]*\s*$/i;
const KEEP_GOING_RE = /^\s*(no|nope|nah|keep going|keep improving|improve|continue|not yet|go on|carry on|nahi|nahin|abhi nahi)\s*[.!]*\s*$/i;
// fix/coach-v3-flow: resume information given out of order ("i made a website" to the city question): which section
const RESUME_INFO = [
  [/\b(?:i|we)\s+(?:have\s+)?(?:made|built|build|created|developed|designed|coded|programmed|launched|wrote|write|make)\b[^.]*\b(?:website|web\s?site|app|application|game|bot|blog|portfolio|store|shop|tool|system|model|dashboard|project|page|prototype|api)\b|\bmy\s+(?:project|website|app|portfolio)\b|\b(?:final[- ]year|fyp|semester|class)\s+project\b/i, "projects"],
  [/\b(?:i\s+)?(?:worked|work|working|interned|interning)\s+(?:at|for|as|in)\b|\binternship\b|\bpart[- ]time\s+job\b|\bi\s+(?:freelance|freelanced|tutor|tutored|teach|taught)\b/i, "experience"],
  [/\b(?:society|club|volunteer(?:ed|ing)?|organi[sz]ed\s+(?:a|an|the)\s+\w*\s*(?:event|drive|session|workshop)|class\s+rep(?:resentative)?)\b/i, "activities"],
  [/\b(?:i\s+(?:did|took|completed|finished|passed)\s+(?:a|an|the)?\s*(?:course|certificate|certification|workshop|bootcamp)|certificate\s+(?:in|from)|certified\s+in|coursera|udemy|edx|google\s+certificate)\b/i, "certifications"],
  [/\b(?:i\s+won|won\s+(?:a|an|the|first|second|third)|award(?:ed)?|scholarship|dean'?s\s+list|first\s+position|gold\s+medal)\b/i, "awards"],
];
// feat/coach-v3-ux: words that make an answer to the job question a job (so "Backend Engineer at X, I built the API" stays a job)
const JOB_WORDS = /\b(?:intern|internship|engineer|developer|manager|analyst|officer|associate|assistant|executive|consultant|designer|tutor|teacher|coordinator|representative|trainee|job|company|present|currently)\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{4}\b/i;
// words that make an answer an education answer (so "BS CS at FAST, I made a website" stays an education answer)
const EDU_WORDS = /\b(?:bs|bsc|ba|bba|mba|bcom|ms|msc|mphil|phd|be|bds|mbbs|llb|degree|bachelor|master|diploma|university|uni|college|school|institute|matric|intermediate|inter|o[- ]?levels?|a[- ]?levels?|fsc|ics|semester|year)\b/i;
const resumeInfoIn = (text) => { const t = String(text || ""); for (const [re, section] of RESUME_INFO) if (re.test(t)) return section; return null; };
const NA_LABEL = { experience: "work experience", projects: "projects", activities: "activities", certifications: "certificates", awards: "awards", languages: "languages" };
const NONE_MESSAGE = {
  experience: "no problem: lots of students don't have a job yet. let's add a project or course instead.",
  projects: "no problem: a course, certificate or society role can show what you can do instead.",
  activities: "no problem, i'll mark that as not applicable.",
  certifications: "no problem, i'll mark that as not applicable.",
  awards: "no problem, i'll mark that as not applicable.",
  languages: "no problem.",
};
const ABUSE_RE = /\b(fuck\w*|shit\w*|bitch\w*|bastard|asshole|dick|cunt|whore|slut|chutiy\w*|bhen ?chod|bhenchod|madar ?chod|madarchod|gandu|harami|haramzad\w*|kutt[ae]y?|randi|bc|mc)\b/i;
const URDU_SCRIPT = /[؀-ۿݐ-ݿ]/;
const ROMAN_URDU = /\b(main|mein|mera|meri|mere|hai|hain|tha|thi|kiya|kia|kar|karta|karti|kartay|liya|diya|aur|ka|ki|ke|ko|se|par|bhi|hum|hamari|wala|wali|kaam|naukri|parhai|parha|parhta|seekha|banaya|banai|sath|saath)\b/i;
// Urdu / Arabic-Indic digits as Latin digits (so "۵۰" counts as "50" in the number guard)
const latinDigits = (t) => String(t || "").replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06F0)).replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));
const fold = (t) => latinDigits(t).toLowerCase().replace(/[^\p{L}\p{N}@.+#-]+/gu, " ").replace(/\s+/g, " ").trim();

// ---------- the AI helpers (each checked; with no AI the chat still works on the student's English) ----------
async function triage(text, question) {
  const looksEnglish = !URDU_SCRIPT.test(text) && !ROMAN_URDU.test(text);
  try {
    const out = await askJson("You read one chat answer a student gave to a resume question. Say what kind it is: \"answer\" (it answers or partly answers), \"question\" (they ask for help or an example), \"offtopic\" (unrelated to the question or to their resume), \"abusive\". Give the language (\"en\", \"ur\" for Urdu script, \"roman_ur\" for Urdu in Latin letters, or \"mixed\"). Translate it faithfully into plain English: keep every name, number and detail exactly, add nothing.",
      { question, answer: text, format: { kind: "answer", language: "en", english: "..." } }, 400);
    const kind = ["answer", "question", "offtopic", "abusive"].includes(out.kind) ? out.kind : "answer";
    const english = str(out.english, MAX_ANSWER) || (looksEnglish ? text : "");
    return { kind, language: str(out.language, 12) || (looksEnglish ? "en" : "mixed"), english };
  } catch (e) {
    return { kind: "answer", language: looksEnglish ? "en" : "mixed", english: looksEnglish ? text : "", aiDown: true };
  }
}

// the student said it: in the English text (or, for names and numbers, in the original answer too)
const saidIn = (text) => { const a = fold(text); return (v) => { const s = fold(v); if (!s) return false; return a.includes(s) || s.split(" ").filter((w) => w.length > 2).every((w) => a.includes(w)); }; };
// names / employers / schools: each proper name (a word written with a capital in the English and never in lower case
// there) must be in the student's ORIGINAL answer: a translation never adds an employer. Plain words ("my father's
// shop") come from the translation and are fine.
const nameIn = (original, english) => {
  const a = fold(original);
  const enTokens = new Set(String(english == null ? original : english).split(/[^\p{L}\p{N}'-]+/u).filter(Boolean));
  return (v) => {
    const raw = String(v || "").split(/\s+/).filter(Boolean);
    if (!raw.length) return false;
    return raw.every((w) => {
      const bare = w.replace(/[^\p{L}\p{N}&'-]/gu, "");
      if (bare.length < 2 || /^(the|and|of|at|in|for|pvt|ltd|my|a|an)$/i.test(bare)) return true;
      // a proper name: capitalised here, and the English never writes it in lower case
      const proper = /^\p{Lu}/u.test(bare) && !enTokens.has(bare.toLowerCase());
      return !proper || a.includes(fold(bare));
    });
  };
};
// numbers: each number in the value must be in the original answer (or earlier answers about this entry)
const numbersOk = (value, originals) => { const have = new Set([...numbersIn(latinDigits(originals.join(" ")))]); for (const n of numbersIn(latinDigits(value))) if (!have.has(n)) return false; return true; };

const ARRAY_FIELDS = new Set(["did", "tools", "achievements", "courses", "names", "issuers", "languages", "technical", "soft"]);
async function pull(fields, ask, english, original, nameFields = []) {
  if (!english) return {};
  let out = {};
  try {
    out = await askJson(`From a student's answer (already in English), ${ask} Copy their words; leave a field empty ("" or []) if they didn't say it. Never add anything.`,
      { answer: english, format: Object.fromEntries(fields.map((f) => [f, ARRAY_FIELDS.has(f) ? ["..."] : "..."])) }, 400);
  } catch (e) { out = {}; }
  const said = saidIn(english);
  const named = nameIn(original || english, english);
  const res = {};
  for (const f of fields) {
    const v = out[f];
    if (Array.isArray(v)) {
      const xs = v.map((x) => str(x, 160)).filter((x) => x && said(x) && numbersOk(x, [original, english]) && (!nameFields.includes(f) || named(x)));
      if (xs.length) res[f] = [...new Set(xs)].slice(0, 12);
    } else if (typeof v === "string" && str(v) && said(v) && numbersOk(v, [original, english]) && (!nameFields.includes(f) || named(v))) res[f] = str(v, 160);
  }
  return res;
}

// a bullet / summary the coach wrote: also checked against what the student ORIGINALLY wrote (numbers, names)
function keepOriginal(lines, originals, english) {
  const named = nameIn(originals.join(" "), english == null ? originals.join(" ") : english);
  return list(lines).filter((l) => {
    if (!numbersOk(l, originals)) return false;
    // capitalised words mid-sentence look like names: each must be in what the student wrote
    const caps = (l.match(/(?<=[a-z,;:]\s)[A-Z][a-zA-Z0-9&.'-]+/g) || []).filter((w) => !/^(I|A|An|The|And|Or|In|On|At|For|With|To|Of|By|As|From|Using|English|Urdu|Excel|Python|Java|JavaScript|React|Node|SQL|Figma|Canva|Word|PowerPoint|Instagram|Facebook|LinkedIn|Google|Microsoft|Office|AI)$/.test(w));
    return caps.every((w) => named(w) || nameIn(originals.join(" "))(w));
  });
}

// ---------- dates in an answer: "Jun 2024 – Aug 2024", "2022 to 2026", "still there" ----------
const MON = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
function datesIn(text, original) {
  const t = latinDigits(text).toLowerCase();
  const found = [...t.matchAll(/\b(?:(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+)?((?:19|20)\d{2})\b/g)];
  const orig = latinDigits(original || text);
  const ds = found.filter((m) => orig.includes(m[2])).map((m) => new Date(Date.UTC(+m[2], m[1] ? MON[m[1].slice(0, 3)] : 0, 1)));
  const current = /\b(still|current|currently|present|now|ongoing|abhi|ab tak|jaari)\b/.test(t);
  const out = {};
  if (ds[0]) out.startDate = ds[0];
  if (ds[1]) out.endDate = ds[1];
  if (current) { out.current = true; delete out.endDate; }
  return out;
}

// ---------- the plan ----------
const PLAN = {
  fresher: ["contact", "target", "education", "projects", "skills", "activities", "experience", "certifications", "awards", "languages", "summary"],
  experienced: ["contact", "target", "experience", "education", "projects", "skills", "certifications", "awards", "languages", "summary"],
};
// coach v3: discovery (the role kit's memory joggers) after education; skills after every entry (evidence first);
// the summary last
// feat/coach-v3-ux: the most valuable first (target → the best project → one more project, job or role → summary); what
// follows comes after the question budget, when the student chooses "keep improving"
const PLAN_V3 = {
  fresher: ["contact", "target", "education", "projects", "experience", "summary", "skills", "activities", "discovery", "certifications", "awards", "languages"],
  experienced: ["contact", "target", "experience", "education", "projects", "summary", "skills", "certifications", "awards", "languages"],
};
// feat/coach-v3-ux: v3's own short wording (two short lines at most, an e.g. the app shows in grey); V2 keeps QUESTIONS
const QUESTIONS_V3 = {
  target: "what job or internship do you want next?",
  education_study: "what are you studying, where, and until when? e.g. BBA at IBA Karachi, 2022 – 2026",
  education_years: "when did you start, and when do you finish? e.g. 2022 – 2026",
  experience: "any job, internship, tutoring or freelance work? what was your role? e.g. tutor, 3 O level students",
  activities: "any society, club or volunteer role? what did you do? e.g. events team, business society",
  result: "what came out of it? a demo, a grade, a number? e.g. used by 30 customers",
  another: "one more project, job or society role? tell me what you did. e.g. organised a charity drive",
};
const ux = () => require("./resumeChatUx");
const RETRY_RE = /^\s*(try again|retry|another version|rewrite it|write it again|again)\s*[.!]*\s*$/i;
const SUMMARY_RE = /^\s*(?:please\s+)?write\s+(?:my\s+)?summary(?:\s+for\s+me)?\s*[.!]*\s*$/i;
const ENTRY = {
  projects: { field: "projects", lines: "description", noun: "project", ask: "tell me about a project: a class assignment, presentation, final-year or personal project counts. What was the topic, and what did you make or investigate?", again: "what was the project called, or what did it do? (e.g. \"a weather app for my class\")" },
  experience: { field: "workExperience", lines: "achievements", noun: "role", ask: "where have you worked, interned, tutored or freelanced, and what was your role? (or say no)", again: "where was it, and what was your role? (e.g. \"intern at Daraz\" or \"tutor for O level maths\")" },
  activities: { field: "activities", lines: "bullets", noun: "activity", ask: "any society, club, team or volunteer role? helping organise a campus event or supporting a community group counts. What did you help with? (or say no).", again: "which society, club or team, and what was your role? (e.g. \"events lead, IEEE\")" },
};
const SOFT_SKILL = /^(?:team\s*work|team collaboration|communication|leadership|time management|problem.solving|adaptability|public speaking|presentation skills?)$/i;
const CREATIVE_SKILL = /^(?:content creation|social media|social media management|photography|copywriting)$/i;
const OPTIONAL = new Set(["certifications", "awards", "languages", "activities"]);
const QUESTIONS = {
  contact_name: "hi! let's build your resume together, one question at a time. first: what's your full name?",
  contact_email: "what email should employers use? (a firstname.lastname one is best)",
  contact_phone: "and your phone number? (e.g. 0300 1234567)",
  contact_city: "which city are you in?",
  contact_linkedin: "do you have a LinkedIn link? paste it, or say skip.",
  target: "what job or internship do you want next? (e.g. marketing intern, software engineer)",
  education_study: "what are you studying, and where? (e.g. \"BBA at IBA Karachi\")",
  education_years: "when did you start, and when do you finish (or expect to)? e.g. 2022 – 2026",
  education_grade: "your CGPA or marks so far? (or say skip)",
  education_extra: "one achievement from your degree (dean's list, a top grade, a prize), or 2–3 relevant courses?",
  dates: "when was it? e.g. \"Jun 2024 – Aug 2024\", or \"still doing it\" (or say skip)",
  did: "what did you do there? say it simply: what you handled, built or organised, and for whom.",
  did_project: "what did you personally make, research or test? Rough notes are enough. I can turn them into a resume bullet.",
  tools: "which tools, languages or software did you use? (e.g. Excel, Canva, React)",
  result: "any result or number? e.g. \"120 users\", \"grade A\", \"3 events\", \"30 customers a day\" (or say skip)",
  skills: "which skills did you actually use in your projects, coursework or activities? Tools, hard skills and soft skills all count. An example helps me show the skill in your CV.",
  skills_more: "any other skills you can show? If you mention teamwork, tell me what you coordinated or delivered with your group. You can also say skip.",
  certifications: "any certificates, workshops or online courses you finished? Tell me the course and provider and I can format it for the CV (or say no).",
  awards: "any awards, competitions, scholarships or dean's list? (or say no)",
  languages: "which languages do you speak, and how well? e.g. \"English (fluent), Urdu (native)\"",
};

// ---------- reading and writing the resume ----------
const Resume = () => require("../models/Resume");
const Session = () => require("../models/ResumeCoachSession");
const plainOf = (doc) => JSON.parse(JSON.stringify(doc.toObject ? doc.toObject() : doc));
function entryOf(doc, field, id) { return list(doc[field]).find((e) => String(e._id) === String(id)) || null; }
function cardOf(field, e) {
  if (!e) return null;
  const sec = { workExperience: "experience", projects: "projects", activities: "activities", volunteering: "volunteering", education: "education", certifications: "certifications", awards: "awards", languages: "languages", skills: "skills" }[field] || field;
  const title = field === "workExperience" ? [str(e.position), str(e.company)].filter(Boolean).join(" at ")
    : field === "projects" ? str(e.name) : field === "education" ? [str(e.degree), str(e.institution)].filter(Boolean).join(", ")
      : field === "certifications" ? str(e.name) : field === "awards" ? str(e.title) : field === "languages" ? str(e.name) : [str(e.role), str(e.organisation)].filter(Boolean).join(", ");
  const lines = field === "workExperience" ? list(e.achievements) : field === "activities" || field === "volunteering" ? list(e.bullets) : field === "projects" ? [str(e.description), list(e.technologies).length ? `tools: ${list(e.technologies).join(", ")}` : ""].filter(Boolean) : field === "education" ? [str(e.description)].filter(Boolean) : [];
  return { section: sec, field, entryId: e._id ? String(e._id) : null, title: title || sec, lines: lines.map((l) => str(l, 300)).filter(Boolean) };
}

// ---------- the interview ----------
function initialState(resume) {
  const track = trackOf(resume) === "fresher" ? "fresher" : "experienced";
  return { track, plan: PLAN[track], i: 0, topic: null, phase: null, entryId: null, field: null, facts: {}, originals: [], tries: 0, asked: 0, gapRound: 0 };
}
const firstMissingContact = (r) => {
  const pi = r.personalInfo || {};
  if (!str(pi.firstName)) return "name";
  if (!str(pi.email)) return "email";
  if (!str(pi.phone)) return "phone";
  if (!str(pi.city) && !str(pi.location)) return "city";
  return null;
};
// coach v3 round 2: with v3 active (flag + the new app's X-Resume-Client header) the chat's gaps and minimums are the
// V3 score's (utils/resumeQualityV3 resumeStrengthV3, the same as the app's builder); otherwise V2, exactly as before.
// st.spell: the AI spelling result of the resume's current text (by hash), refreshed in finish(); the minimums never
// depend on it (spelling is advice), so a stale one only changes the score until the next answer.
const spellKey = (resume) => require("crypto").createHash("sha256").update(require("../utils/resumeQualityV3").spellingText(resume)).digest("hex").slice(0, 32);
const spellOf = (st, resume) => (st && st.spell && st.spell.key && st.spell.key === spellKey(resume) ? list(st.spell.words) : []);
function strengthOf(st, resume) {
  if (!(st && st.v3)) return resumeStrengthV2(resume, null);
  return require("../utils/resumeQualityV3").resumeStrengthV3(resume, null, { spelling: spellOf(st, resume) });
}
async function refreshSpell(st, resume, userId) {
  const key = spellKey(resume);
  if (st.spell && st.spell.key === key) return;
  const words = await require("./resumeCoach").spelling(require("../utils/resumeQualityV3").spellingText(resume), { userId });
  st.spell = { key, words: list(words).slice(0, 12) };
}
const minimumMet = (resume, topic, st) => {
  if (st && st.v3) {
    const Q = require("../utils/resumeQualityV3");
    // V3 (fresher): a project that says what the student did, and 2 such entries in all (a society or work role
    // counts as the second; "I don't have a project" waives the project); experience: V3's experience minimum
    if (topic === "projects") {
      if (trackOf(resume) !== "fresher") return true;
      const solid = Q.entriesOf(resume).filter((e) => e.lines.some(Q.contributionLine));
      return solid.length >= 2 && (list(resume.settings && resume.settings.waived).includes("projects") || solid.some((e) => e.section === "projects"));
    }
    return !strengthOf(st, resume).gaps.some((g) => g.key === "experience" || g.key === "experience_bullets");
  }
  const gaps = resumeStrengthV2(resume, null).gaps.filter((g) => g.section === ({ projects: "projects", experience: "experience" })[topic]);
  return gaps.filter((g) => g.key === "projects" || g.key === "experience").length === 0;
};

const gapIdentity = (gap) => [gap.key, gap.entryId || gap.entry || ""].join(":");
const contentGaps = (resume, st) => strengthOf(st, resume).gaps.filter((gap) => gap.section !== "page");

function advanceReview(st, resume, out) {
  if (st.v3 && v3().reviewFlag(st, resume, out)) return;
  const gaps = contentGaps(resume, st);
  const priority = ["personal", "education", ...(st.track === "fresher" ? ["projects", "experience"] : ["experience", "projects"]), "skills", "summary"];
  const ordered = [...gaps].sort((a, b) => priority.indexOf(a.section) - priority.indexOf(b.section));
  for (const gap of ordered) {
    const identity = gapIdentity(gap);
    if (list(st.deferredGaps).includes(identity)) continue;
    if (focusGap(st, resume, gap, out) !== true) continue;
    st.activeGap = identity;
    if (out.messages.length) out.messages[out.messages.length - 1] = gapQuestion(st, gap, out.messages[out.messages.length - 1]);
    return;
  }
  nextTopic(st);
  delete st.activeGap;
  st.topic = "done";
  out.done = true;
  out.messages.push(gaps.length
    ? "You can find the remaining items under What's missing. Pick any item to work on it."
    : "Your resume has the required content. Open the preview to check the page layout.");
}

// the next question from where the state is; moves through the plan, skipping what is already there
function advance(st, resume, out) {
  if (st.topic === "finish") return; // waiting for "finish" / "keep going"
  if (st.review) return advanceReview(st, resume, out);
  for (let guard = 0; guard < 40; guard += 1) {
    if (st.topic === "gaps") {
      if (st.v3 && v3().reviewFlag(st, resume, out)) return;
      const gaps = strengthOf(st, resume).gaps.filter((g) => g.section !== "page");
      if (!gaps.length) { st.topic = "done"; st.phase = null; out.done = true; out.messages.push("your resume has what it needs. open the builder to check how full the page is, then pick a template."); return; }
      // fix/coach-v3-flow: a gap the student skipped waits ("deferred"); when only those are left, the student chooses:
      // finish (the rest stays under what's missing) or keep going
      const open = gaps.filter((g) => !list(st.deferredGaps).includes(gapIdentity(g)));
      if (st.v3) {
        if (!open.length) { askFinish(st, out, "that's everything i can ask about for now.", "", true); return; }
        const g = open[0];
        st.activeGap = gapIdentity(g);
        out.messages.push(`one thing left: ${g.text}.`);
        const fr = focusGap(st, resume, g, out);
        if (fr === true) return;
        if (fr === "advance") continue;
        st.deferredGaps = [...list(st.deferredGaps), gapIdentity(g)];
        continue;
      }
      // still missing after many rounds (the student keeps skipping): say so honestly, never "done"
      if (st.gapRound > 3 * gaps.length + 2) { st.topic = "done"; st.phase = null; out.done = true; out.messages.push(`${gaps.length} ${gaps.length === 1 ? "thing is" : "things are"} still missing. open the builder: the checklist there shows each one with an example.`); return; }
      // one gap after another (a skipped one comes back after the others), never the same one twice in a row
      const g = gaps[st.gapRound % gaps.length];
      st.gapRound += 1;
      st.activeGap = gapIdentity(g);
      out.messages.push(`one thing left: ${g.text}.`);
      const fr = focusGap(st, resume, g, out);
      if (fr === true) return;
      if (fr === "advance") continue;
      st.topic = "done"; st.phase = null; out.done = true; out.messages.push("the rest is best done in the builder: open it to finish."); return;
    }
    if (!st.topic) {
      // feat/coach-v3-ux: the question budget (fresher ~8, experienced ~10): then the student chooses
      if (st.v3 && !st.extended && st.i < st.plan.length && (((st.qn || 0) >= ux().budgetOf(st) && st.plan[st.i] !== "summary") || (st.plan.indexOf("summary") >= 0 && st.i > st.plan.indexOf("summary")))) { st.resumeTo = { budget: true }; st.topic = "finish"; st.phase = "confirm"; out.messages.push("that's the key stuff done. want to finish now, or keep improving? you can come back anytime."); out.waiting = true; return; }
      if (st.i >= st.plan.length) { st.topic = "gaps"; continue; }
      st.topic = st.plan[st.i]; st.phase = null; st.entryId = null; st.facts = {}; st.originals = []; st.tries = 0;
    }
    const t = st.topic;
    if (t === "contact") {
      const miss = firstMissingContact(resume);
      if (!miss) { nextTopic(st); continue; }
      st.phase = miss; out.messages.push(QUESTIONS[`contact_${miss}`]); return;
    }
    if (t === "target") {
      if (str(resume.targetJob && resume.targetJob.jobTitle) || str(list(resume.targetJobs)[0] && resume.targetJobs[0].jobTitle)) { nextTopic(st); continue; }
      st.phase = "ask"; out.messages.push(st.v3 ? QUESTIONS_V3.target : QUESTIONS.target); return;
    }
    if (t === "education") {
      const e = list(resume.education)[0];
      if (!e) { st.phase = "study"; out.messages.push(st.v3 ? QUESTIONS_V3.education_study : QUESTIONS.education_study); return; }
      st.entryId = String(e._id || "");
      // fix/coach-v3-flow: part of it known (e.g. the university from the profile): only the missing part is asked
      if (st.v3 && !str(e.degree) && !str(e.fieldOfStudy) && !st.askedDegree) { st.phase = "degree"; out.messages.push(`which degree are you studying${str(e.institution) ? ` at ${str(e.institution)}` : ""}? (e.g. BBA, BS Computer Science)`); return; }
      if (st.v3 && !str(e.institution) && !st.askedSchool) { st.phase = "school"; out.messages.push(`where are you studying ${str(e.degree || e.fieldOfStudy) || "it"}? (e.g. IBA Karachi)`); return; }
      if (!(e.startDate || e.endDate || e.current) && !st.askedYears) { st.phase = "years"; out.messages.push(QUESTIONS.education_years); return; }
      const extra = str(e.description) || list(resume.coursework).length;
      if (!extra && !st.askedExtra && !st.v3) { st.phase = "extra"; out.messages.push(QUESTIONS.education_extra); return; } // v3: a tip, not a chat question
      nextTopic(st); continue;
    }
    if (t === "discovery") {
      const q = st.v3 ? v3().nextJogger(st, resume) : null;
      if (!q) { nextTopic(st); continue; }
      st.phase = "jogger"; st.jogger = q; out.messages.push(q.q); return;
    }
    if (ENTRY[t]) {
      if (!st.phase) {
        // experience on the experienced track, projects always: the minimum decides whether to ask "another?"
        const have = list(resume[ENTRY[t].field]).length;
        if (have && !st.entryId && st.asked === 0 && minimumMet(resume, t, st)) { st.phase = "more"; out.messages.push(`you have ${have} ${have === 1 ? ENTRY[t].noun : `${ENTRY[t].noun === "activity" ? "activities" : `${ENTRY[t].noun}s`}`} already. another one? (or say no)`); return; }
        st.phase = "entry"; out.messages.push(st.v3 && t === "projects" ? v3().projectAsk(resume, have) : st.v3 && t === "experience" ? (st.track === "fresher" ? QUESTIONS_V3.another : QUESTIONS_V3.experience) : st.v3 && t === "activities" ? QUESTIONS_V3.activities : have ? `let's add another ${ENTRY[t].noun}. ${ENTRY[t].ask.replace(/^tell me about a project: /, "")}` : ENTRY[t].ask); return;
      }
      return; // a phase is waiting for an answer
    }
    if (t === "skills" && st.v3) { if (v3().askSkills(st, resume, out)) return; nextTopic(st); continue; }
    if (t === "skills") {
      const n = list(resume.skills).length;
      if (n >= 6 && list(resume.skills).some((s) => s.group)) { nextTopic(st); continue; }
      const tools = st.track === "fresher" ? projectToolsToConfirm(resume) : [];
      if (tools.length && !st.askedProjectTools) {
        st.askedProjectTools = true;
        st.phase = "confirm_project_tools";
        out.messages.push("I found these tools in your project notes: " + tools.join(", ") + ". Want me to add them to Skills? Say yes, list only the ones you used, or say skip.");
        return;
      }
      st.phase = n ? "more" : "list"; out.messages.push(n ? QUESTIONS.skills_more : QUESTIONS.skills); return;
    }
    if (t === "certifications" || t === "awards" || t === "languages") {
      const have = list(resume[t]).length;
      if (have) { nextTopic(st); continue; }
      st.phase = "ask"; out.messages.push(QUESTIONS[t]); return;
    }
    if (t === "summary") {
      if (str(resume.professionalSummary && resume.professionalSummary.summary).length >= 120) { nextTopic(st); continue; }
      st.phase = "write"; out.needSummary = true; return;
    }
    nextTopic(st);
  }
}
function nextTopic(st) { if (st.focus) st.focus = false; else if (st.fromDetour) st.fromDetour = false; else if (st.fromDiscovery) st.fromDiscovery = false; else if (st.topic !== "gaps" && st.topic !== "alt") st.i += 1; st.topic = null; st.phase = null; st.entryId = null; st.facts = {}; st.originals = []; st.tries = 0; st.asked = 0; if (st.v3) { st.askedTools = false; st.askedResult = false; st.challenged = []; } }

// the gap check sends the chat to one gap ("help me write this"): the right topic and phase
function focusGap(st, resume, g, out) {
  const back = (topic, phase, msg, extra = {}) => { Object.assign(st, { topic, phase, facts: {}, originals: [], tries: 0, asked: 1, askedTools: false, askedResult: false, entryId: null, focus: true }, extra); if (msg) out.messages.push(msg); return true; };
  const findEntry = (field) => list(resume[field]).find((e) => g.entryId
    ? String(e._id) === g.entryId
    : [e.name, e.company, e.position, e.organisation, e.role].some((x) => str(x) && g.entry && g.entry.includes(str(x))));
  if (st.v3 && v3().FOCUS_V3.has(g.key)) return v3().focusV3(st, resume, g, out); // round 2: V3 missing items
  switch (g.key) {
    case "name": case "email": case "phone": case "city": case "linkedin": return back("contact", g.key, QUESTIONS[`contact_${g.key}`]);
    case "summary": case "summary_role": return back("summary", "write", null, { rewrite: true }) && ((out.needSummary = true));
    case "education": return back("education", "study", QUESTIONS.education_study);
    case "education_degree": case "education_dates": case "education_grade": {
      const schools = list(resume.education);
      const phase = g.key === "education_dates" ? "years" : g.key === "education_grade" ? "grade" : "study";
      const school = schools.find((entry) => g.entryId && String(entry._id) === String(g.entryId)) || (phase === "years" ? schools.find((e) => !e.startDate && !e.endDate && !e.current)
        : phase === "study" ? schools.find((e) => !str(e.institution) || (!str(e.degree) && !str(e.fieldOfStudy))) : schools[0]) || schools[0];
      const details = school && [str(school.degree || school.fieldOfStudy), str(school.institution)].filter(Boolean).join(" at ");
      const question = phase === "years" && details
        ? `When did you start ${details}, and when did you finish or expect to finish? You can also say it is ongoing.`
        : phase === "grade" && details
          ? `Optional: What CGPA, percentage or grade should I list for ${details}? You can skip this.`
          : QUESTIONS[`education_${phase}`];
      return back("education", phase, question, { entryId: school ? String(school._id) : null });
    }
    case "education_extra": { const e = list(resume.education)[0]; return back("education", "extra", st.alt ? `no problem. ${require("../utils/resumeRules").ALTERNATIVES.education_extra} works too. which do you have?` : QUESTIONS.education_extra, { entryId: e ? String(e._id) : null }); }
    case "projects": return back("projects", "entry", ENTRY.projects.ask);
    case "activities": return back("activities", "entry", ENTRY.activities.ask);
    case "extras": return back("certifications", "ask", QUESTIONS.certifications);
    case "experience": return back("experience", "entry", ENTRY.experience.ask);
    case "project_detail": {
      const p = findEntry("projects");
      if (!p) return back("projects", "entry", ENTRY.projects.ask);
      const phase = "did";
      return back("projects", phase, phase === "did" ? projectQuestion(p.name) : QUESTIONS[phase], {
        entryId: String(p._id), field: "projects",
        facts: { name: str(p.name), did: str(p.description) ? [str(p.description)] : [], tools: list(p.technologies) },
      });
    }
    case "experience_bullets": case "experience_strong": case "experience_result": {
      const w = findEntry("workExperience");
      if (!w) return back("experience", "entry", ENTRY.experience.ask);
      const result = g.key === "experience_result";
      return back("experience", result ? "result" : "did", result ? QUESTIONS.result : QUESTIONS.did, {
        entryId: String(w._id), field: "workExperience",
        facts: { organisation: str(w.company), role: str(w.position), did: result ? linesOf(w, "achievements") : [] },
      });
    }
    case "experience_dates": { const w = findEntry("workExperience"); return back("experience", "dates", QUESTIONS.dates, { entryId: w ? String(w._id) : null, field: "workExperience" }); }
    case "skills": return back("skills", list(resume.skills).length ? "more" : "list", list(resume.skills).length ? QUESTIONS.skills_more : QUESTIONS.skills);
    case "skills_groups": return back("skills", "more", "let's group your skills. which tools or software do you use, and which soft skills (teamwork, presenting…)?");
    case "skills_backed": return back("projects", "entry", "your skills need backing: a project or a job where you used them. tell me about one: what was it, and which skills did you use?");
    default: return false;
  }
}

function gapQuestion(st, gap, question) {
  const example = gap.example?.[st.track];
  const forEntry = gap.entry ? ` For ${gap.entry}.` : "";
  if (st.topic === "experience" && st.phase === "did") {
    return `Give me 1?2 short lines about what you did for ${gap.entry || "this role"}. Include who you helped or what changed, if you know. I'll turn your details into resume bullets you can review.${example ? ` Example reply: "${example}".` : ""}`;
  }
  if (st.phase === "result") {
    return `${question}${forEntry} Tell me what changed or who benefited. A real number helps if you have one. I'll suggest a line from what you share.`;
  }
  if (st.phase === "dates") return `${question}${forEntry} Send the start and end month and year, or say if it's ongoing.`;
  if (st.topic === "projects" && st.phase === "did") {
    return `Give me 1?2 short lines about ${gap.entry || "your project"}: what it does and what you personally built or contributed. I'll help turn that into a resume bullet.`;
  }
  if (st.phase === "tools") return `${question}${forEntry} Send a comma-separated list of the tools you actually used.`;
  return example ? `${question} Example reply: "${example}".` : question;
}

// ---------- one answer ----------
async function handleAnswer(st, doc, text, original, out) {
  const r = plainOf(doc);
  const t = st.topic;
  const skip = SKIP_RE.test(original);
  const named = nameIn(original, text);
  st.originals.push(original);

  if (t === "contact") {
    if (skip) { if (st.phase === "linkedin") st.askedLinkedin = true; else out.messages.push("employers need this to reach you, so i'll ask again later."); if (st.phase !== "linkedin") st.contactSkipped = (st.contactSkipped || 0) + 1; if (st.contactSkipped > 1 || st.phase === "linkedin") { nextTopic(st); } return; }
    const pi = doc.personalInfo || (doc.personalInfo = {});
    if (st.phase === "email") { const m = original.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/); if (!m) return askAgain(st, out, "that didn't look like an email. type it like name@example.com"); pi.email = m[0].toLowerCase(); }
    else if (st.phase === "phone") { const m = latinDigits(original).match(/\+?\d[\d\s-]{8,15}\d/); if (!m) return askAgain(st, out, "type the number with its digits, like 0300 1234567"); pi.phone = m[0].replace(/\s+/g, " ").trim(); }
    else if (st.phase === "linkedin") { const m = original.match(/(https?:\/\/)?([a-z]{2,3}\.)?linkedin\.com\/[^\s,]+/i); if (!m) return askAgain(st, out, "paste the link (linkedin.com/in/…), or say skip"); pi.linkedin = m[0]; st.askedLinkedin = true; }
    else if (st.phase === "name") { const f = await pull(["firstName", "lastName"], "pull out the student's first name and last name.", text, original, ["firstName", "lastName"]); if (!f.firstName) return askAgain(st, out, "what's your full name, in English letters?"); pi.firstName = f.firstName; pi.lastName = f.lastName || pi.lastName || ""; }
    else if (st.phase === "city") { const f = await pull(["city"], "pull out the city they live in.", text, original, ["city"]); if (!f.city) return askAgain(st, out, "which city? (e.g. Lahore)"); pi.city = f.city; }
    doc.markModified("personalInfo");
    st.phase = null; return;
  }
  if (t === "target") {
    if (skip) { delete st.summaryAfterTarget; nextTopic(st); return; }
    const f = await pull(["targetRole"], "pull out the job or internship the student wants next.", text, original);
    if (!f.targetRole) return askAgain(st, out, "which job or internship? one or two words is fine (e.g. \"HR intern\")");
    doc.set("targetJob.jobTitle", f.targetRole);
    doc.targetJobs = [{ jobTitle: f.targetRole }];
    out.cards.push({ section: "target", field: "targetJob", entryId: null, title: `aiming for: ${f.targetRole}`, lines: [] });
    if (st.summaryAfterTarget) {
      delete st.summaryAfterTarget;
      st.topic = "summary";
      st.phase = "write";
      out.needSummary = true;
      return;
    }
    nextTopic(st); return;
  }
  if (t === "education") {
    if (st.phase === "study") {
      // feat/coach-v3-ux: one short reminder, then on (education comes back as a tip)
      if (skip && st.v3) { if (st.tries >= 1) { out.messages.push("ok, we'll come back to education later."); nextTopic(st); return; } return askAgain(st, out, "recruiters check education first. what are you studying, and where? e.g. BBA at IBA Karachi"); }
      if (skip) { out.messages.push("education is the first thing a recruiter checks, so we need it."); return askAgain(st, out, QUESTIONS.education_study); }
      const f = await pull(["programme", "university", "year"], "pull out the programme (degree / subject), the university or college, and the year or semester.", text, original, ["university"]);
      if (!f.programme && !f.university) return askAgain(st, out, "what is the degree, and which university or college? (e.g. \"BS Computer Science at FAST\")");
      const same = (st.focus && entryOf(doc, "education", st.entryId)) || list(doc.education).find((e) => f.university && str(e.institution).toLowerCase() === f.university.toLowerCase());
      if (same) { if (!str(same.institution) && f.university) same.institution = f.university; if (!str(same.degree) && f.programme) same.degree = f.programme; st.entryId = String(same._id); }
      else { doc.education.push({ institution: f.university || "", degree: f.programme || "" }); st.entryId = String(doc.education[doc.education.length - 1]._id); } // no "current" unless they say so
      Object.assign(doc.education.find((e) => String(e._id) === st.entryId) || {}, datesIn(text, original));
      out.cards.push(cardOf("education", entryOf(doc, "education", st.entryId)));
      st.phase = null; return;
    }
    const e = entryOf(doc, "education", st.entryId) || list(doc.education)[0];
    if (!e) { st.phase = null; return; }
    if (st.phase === "degree") {
      st.askedDegree = true;
      if (skip) { st.phase = null; return; }
      const f = await pull(["programme"], "pull out the degree or programme (e.g. BBA, BS Computer Science).", text, original);
      if (!f.programme) return askAgain(st, out, "which degree? one or two words is fine (e.g. \"BBA\")");
      e.degree = f.programme;
      out.cards.push(cardOf("education", e));
      st.phase = null; return;
    }
    if (st.phase === "school") {
      st.askedSchool = true;
      if (skip) { st.phase = null; return; }
      const f = await pull(["university"], "pull out the university, college or school.", text, original, ["university"]);
      if (!f.university) return askAgain(st, out, "which university or college? (e.g. \"IBA Karachi\")");
      e.institution = f.university;
      out.cards.push(cardOf("education", e));
      st.phase = null; return;
    }
    if (st.phase === "years") { st.askedYears = true; if (skip) { st.phase = null; return; } const d = datesIn(text, original); if (!d.startDate && !d.endDate) return askAgain(st, out, "type the years, like \"2022 – 2026\""); Object.assign(e, d); if (d.endDate) e.current = false; out.cards.push(cardOf("education", e)); st.phase = null; return; }
    if (st.phase === "grade") {
      if (skip) { nextTopic(st); return; }
      const grade = latinDigits(original).trim().match(/^(?:my\s+)?(?:(?:cgpa|gpa|grade|marks)\s*(?:is|:)?\s*)?(\d{1,3}(?:\.\d{1,2})?\s*(?:\/\s*\d{1,3}(?:\.\d{1,2})?|%)?|[A-F][+-]?|(?:first|second|third) division)[.!]?$/i);
      if (!grade) return askAgain(st, out, "Enter a CGPA, percentage or grade, such as 3.5/4, 85% or A, or say skip.");
      e.grade = grade[1].replace(/\s*\/\s*|\s*%/g, (match) => match.trim());
      out.cards.push({ ...cardOf("education", e), entryId: null, lines: [`Grade: ${e.grade}`] });
      nextTopic(st);
      return;
    }
    if (st.phase === "extra") {
      st.askedExtra = true;
      if (skip) { st.phase = null; return; }
      const f = await pull(["achievements", "courses"], "pull out achievements (awards, dean's list, top grades) and relevant course names.", text, original);
      if (!f.achievements && !f.courses) return askAgain(st, out, "name one achievement, or 2–3 courses from your degree (e.g. \"Marketing, Statistics\")");
      if (f.achievements) e.description = [str(e.description), ...f.achievements.map((a) => `- ${a.charAt(0).toUpperCase()}${a.slice(1)}`)].filter(Boolean).join("\n");
      if (f.courses) doc.coursework = [...new Set([...list(doc.coursework), ...f.courses])].slice(0, 12);
      out.cards.push(cardOf("education", e));
      st.phase = null; return;
    }
    st.phase = null; return;
  }
  if (t === "discovery") return v3().joggerAnswer(st, doc, text, original, out, skip, { entryAnswer, handleAnswer, nameIn, ALT_SECTION });
  if (ENTRY[t]) return entryAnswer(st, doc, text, original, out, skip, named);
  if (t === "skills" && st.v3) return v3().skillsAnswer(st, doc, text, original, out, skip);
  if (t === "skills") {
    const confirmingTools = st.phase === "confirm_project_tools";
    if (confirmingTools && skip) { st.phase = list(doc.skills).length ? "more" : "list"; out.messages.push(QUESTIONS.skills); out.waiting = true; return; }
    if (skip) { nextTopic(st); return; }
    const f = confirmingTools && YES_RE.test(original) ? { tools: projectToolsToConfirm(plainOf(doc)) }
      : await pull(["technical", "tools", "soft"], "sort skills the student actually lists into technical skills, tools or software, and soft skills. Leave vague placeholders and unrecognised fragments empty.", text, original);
    const add = [["technical", f.technical], ["tools", f.tools], ["soft", f.soft]].flatMap(([group, xs]) =>
      list(xs).map((name) => ({
        name: /^team\s*work$/i.test(name) ? "Teamwork" : name.charAt(0).toUpperCase() + name.slice(1),
        group: SOFT_SKILL.test(name) ? "soft" : CREATIVE_SKILL.test(name) ? "technical" : group,
        level: "",
      })));
    if (!add.length) return askAgain(st, out, "list them with commas, like \"Excel, Canva, teamwork\"");
    const have = new Set(list(doc.skills).map((s) => str(s.name).toLowerCase()));
    for (const s of add) if (!have.has(s.name.toLowerCase())) { doc.skills.push(s); have.add(s.name.toLowerCase()); }
    out.cards.push({ section: "skills", field: "skills", entryId: null, title: `${doc.skills.length} skills`, lines: [["technical", "technical"], ["tools", "tools"], ["soft", "soft skills"]].map(([g, l]) => { const xs = list(doc.skills).filter((s) => s.group === g).map((s) => s.name); return xs.length ? `${l}: ${xs.join(", ")}` : ""; }).filter(Boolean) });
    st.phase = list(doc.skills).length >= 6 ? null : "more";
    if (!st.phase) nextTopic(st); else if ((st.tries += 1) > 2) nextTopic(st); else { out.messages.push(`that's ${list(doc.skills).length}. ${QUESTIONS.skills_more}`); out.waiting = true; }
    return;
  }
  if (t === "certifications" || t === "awards" || t === "languages") {
    if (skip) { markNone(doc, t); if (NONE_MESSAGE[t] && t !== "languages") out.messages.push(NONE_MESSAGE[t]); nextTopic(st); return; }
    if (t === "languages") {
      const f = await pull(["languages"], "list each language with how well they speak it, as \"Name (level)\".", text, original);
      const items = list(f.languages).map((x) => { const m = x.match(/^([^()]+?)\s*(?:\(([^)]+)\))?$/); return m ? { name: str(m[1], 40), proficiency: str(m[2] || "", 30) } : null; }).filter((x) => x && x.name);
      if (!items.length) return askAgain(st, out, "which languages? e.g. \"English (fluent), Urdu (native)\"");
      items.forEach((x) => doc.languages.push(x));
      out.cards.push({ section: "languages", field: "languages", entryId: null, title: "languages", lines: items.map((x) => (x.proficiency ? `${x.name} (${x.proficiency})` : x.name)) });
    } else {
      const f = await pull(["names", "issuers"], t === "awards" ? "list the award, competition or scholarship names, and who gave each." : "list the certificate or course names, and the platform or organisation for each.", text, original, ["issuers"]);
      if (!f.names) return askAgain(st, out, t === "awards" ? "what was it called? (e.g. \"Dean's list, Fall 2024\")" : "what's the course called, and where from? (e.g. \"Google Data Analytics, Coursera\")");
      f.names.forEach((n, i) => doc[t].push(t === "awards" ? { title: n, issuer: list(f.issuers)[i] || "" } : { name: n, organization: list(f.issuers)[i] || "" }));
      out.cards.push({ section: t, field: t, entryId: null, title: t, lines: f.names });
    }
    nextTopic(st); return;
  }
  if (t === "summary") { st.phase = "write"; out.needSummary = true; return; }
  nextTopic(st);
}

// fix/coach-v3-flow: "I don't have this" for a whole section (settings.waived: experience / projects keep their
// fresher alternative in the minimums; the others are only shown as "not applicable")
function markNone(doc, section) {
  const key = { experience: "experience", projects: "projects", activities: "activities", certifications: "certifications", awards: "awards", languages: "languages" }[section];
  if (!key) return;
  const w = list(doc.settings && doc.settings.waived);
  if (!w.includes(key)) { doc.set("settings.waived", [...w, key]); }
}
const notApplicable = (resume) => list(resume && resume.settings && resume.settings.waived).filter((k) => NA_LABEL[k]).map((k) => ({ key: k, label: NA_LABEL[k] }));

// fix/coach-v3-flow: resume information given out of order is kept: saved to its own section, followed up there, and
// the plan comes back to the question it left (asked again later only if still missing)
async function detour(st, doc, section, english, original, out) {
  const back = { topic: st.topic, phase: st.phase };
  for (const k of ["jogger", "challenge", "skillQ", "summaryAfterTarget", "collectSummaryFacts"]) delete st[k];
  Object.assign(st, { topic: section, phase: section === "certifications" || section === "awards" ? "ask" : "entry", entryId: null, field: null, facts: {}, originals: [], tries: 0, asked: 0, askedTools: false, askedResult: false, challenged: [], fromDetour: !!back.topic && back.topic !== section && !(ENTRY[back.topic] && back.phase === "entry") });
  st.originals.push(original); // the student's own words: the fact guard checks numbers and names against them
  if (section === "projects") {
    const f = await pull(["name", "did", "tools"], "pull out what the project was (a short name or description, e.g. \"website\"), what the student personally did in it, and any tools or technologies named.", english, original);
    const generic = (english.match(/\b(website|web\s?site|mobile app|app|application|game|bot|blog|portfolio|online store|store|dashboard|tool|prototype)\b/i) || [])[1];
    const name = str(f.name, 80) || (generic ? generic : "");
    if (!name) return askAgain(st, out, "nice, a project! what was it, and what did you make?");
    // feat/coach-v3-ux: it already says what they did: the normal project steps (result, challenges, the rewrite)
    if (list(f.did).length && str(f.name)) { st.phase = "entry"; st.asked = 0; return entryAnswer(st, doc, english, original, out, false, nameIn(original, english)); }
    doc.projects.push({ name: name.charAt(0).toUpperCase() + name.slice(1), description: "", technologies: list(f.tools) });
    st.entryId = String(doc.projects[doc.projects.length - 1]._id);
    st.field = "projects";
    st.facts = { name, organisation: name, role: "", did: list(f.did), tools: list(f.tools) };
    st.asked = 1;
    out.cards.push(cardOf("projects", entryOf(doc, "projects", st.entryId)));
    st.phase = "did";
    out.messages.push(`nice, i've added that to your projects. what did you build, and who was it for?`);
    out.waiting = true;
    return;
  }
  const before = out.messages.length;
  if (ENTRY[section]) { st.asked = 0; await entryAnswer(st, doc, english, original, out, false, nameIn(original, english)); }
  else await handleAnswer(st, doc, english, original, out);
  if (out.messages.length > before) out.messages[before] = `nice, i've noted that. ${out.messages[before]}`;
  else out.messages.push("nice, i've added that.");
}

// fix/coach-v3-flow: the end of the chat is the student's choice: a confirm first ("you can come back anytime")
const RESUME_KEYS = ["topic", "phase", "entryId", "field", "facts", "originals", "tries", "asked", "focus", "fromDiscovery", "fromDetour", "activeGap", "jogger", "askedTools", "askedResult", "challenged"];
function askFinish(st, out, lead, question, fromGaps = false) {
  if (st.topic !== "finish") st.resumeTo = fromGaps ? { fromGaps: true } : { ...Object.fromEntries(RESUME_KEYS.filter((k) => st[k] !== undefined).map((k) => [k, st[k]])), question: question || "" };
  st.topic = "finish"; st.phase = "confirm";
  out.messages.push(`${lead ? `${lead} ` : ""}want to finish now, or keep improving? you can come back anytime.`);
  out.waiting = true;
}
function finishNow(st, doc, out) {
  const plain = plainOf(doc);
  const gaps = strengthOf(st, plain).gaps.filter((g) => g.section !== "page");
  const na = notApplicable(plain);
  delete st.resumeTo;
  st.topic = "done"; st.phase = null; out.done = true;
  out.messages.push(["done for now: your resume is saved.",
    gaps.length ? `still worth fixing: ${gaps.slice(0, 4).map((g) => g.text).join("; ")}. tap any item under what's missing to fix it.` : "it has everything it needs. open the preview to check the page.",
    na.length ? `marked not applicable: ${na.map((x) => x.label).join(", ")}.` : ""].filter(Boolean).join(" "));
}
function keepGoing(st, doc, out) {
  const back = st.resumeTo || {};
  delete st.resumeTo;
  // feat/coach-v3-ux: past the question budget: carry on with the rest of the plan (no more budget stops)
  if (back.budget) { st.extended = true; st.topic = back.topic || null; st.phase = null; out.messages.push("ok, let's keep improving."); return; }
  if (!back.fromGaps && back.topic && back.topic !== "finish" && back.topic !== "done") {
    for (const k of RESUME_KEYS) { if (k in back) st[k] = back[k]; else delete st[k]; }
    out.messages.push(back.question ? `ok, let's keep going. ${back.question}` : "ok, let's keep going.");
    out.waiting = !!back.question;
    return;
  }
  // from the end of the gap check: go through the skipped items once more
  st.deferredGaps = [];
  st.topic = "gaps"; st.phase = null;
  out.messages.push("ok, let's keep going.");
}

function projectToolsToConfirm(resume) {
  const existing = new Set(list(resume.skills).map((skill) => str(skill.name).toLowerCase()));
  const tools = new Map();
  for (const project of list(resume.projects)) {
    if (!linesOf(project, "bullets").some(projectContributionIn)) continue;
    for (const tool of list(project.technologies)) {
      const name = str(tool, 60);
      if (name && !existing.has(name.toLowerCase())) tools.set(name.toLowerCase(), name);
    }
  }
  return [...tools.values()].slice(0, 6);
}

function askAgain(st, out, text) {
  st.tries += 1;
  if (st.tries > 2) { if (st.review && st.activeGap) st.deferredGaps = [...new Set([...list(st.deferredGaps), st.activeGap])]; out.messages.push("let's leave that for now. we'll come back to it."); nextTopic(st); return; }
  out.messages.push(text);
  out.waiting = true;
}

async function entryAnswer(st, doc, text, original, out, skip, named) {
  const t = st.topic;
  const E = ENTRY[t];
  if (st.phase === "more") {
    if (skip) { nextTopic(st); return; }
    if (YES_RE.test(original)) { st.phase = "entry"; out.messages.push(E.again); out.waiting = true; return; }
    st.phase = "entry"; // the answer is the next entry itself
  }
  if (st.phase === "entry") {
    if (skip) {
      // fix/coach-v3-flow: "no" / "none" / "nahi" here = "I don't have this": recorded as not applicable, never a red
      // flag; the chat goes on (experience → a project or course instead)
      if (st.asked === 0 && !st.entryId) { markNone(doc, t); out.messages.push(NONE_MESSAGE[t] || "no problem."); }
      nextTopic(st); return;
    }
    const f = t === "projects"
      ? await pull(["name", "did", "tools"], "pull out the project's name (or a short description of what it was), what the student personally did in it, and any tools or technologies named. If they only describe what the team or app did, leave did empty.", text, original)
      : await pull(["organisation", "role", "did"], t === "experience" ? "pull out where the student worked / interned / tutored / freelanced (the organisation, platform or 'family business'), their role, and what they did." : "pull out the society / club / team / organisation name, the student's role in it, and what they did.", text, original, ["organisation"]);
    const title = t === "projects" ? f.name : f.organisation || f.role;
    if (t === "projects" && (!title || /^(?:(?:class|uni(?:versity)?|group|final|final.year|a|an|my|the)\s+)*(?:assignment|project|presentation|coursework|work|app|website|report|nothing|stuff)[.!]?$/i.test(title))) {
      return askAgain(st, out, "An assignment counts. What was the topic and what did you hand in? For example: a competitor analysis for a marketing class, or a prototype of a campus ride-sharing app.");
    }
    if (!title) return askAgain(st, out, E.again);
    const entry = t === "projects" ? { name: f.name.charAt(0).toUpperCase() + f.name.slice(1), description: "", technologies: list(f.tools) }
      : t === "experience" ? { company: f.organisation || "", position: f.role || "", achievements: [], ...datesIn(text, original) } : { organisation: f.organisation || "", role: f.role || "", bullets: [], ...datesIn(text, original) };
    doc[E.field].push(entry);
    st.entryId = String(doc[E.field][doc[E.field].length - 1]._id);
    st.field = E.field;
    st.tries = 0;
    st.facts = { name: f.name || "", organisation: f.organisation || f.name || "", role: f.role || "", did: t === "projects" && onlyTeamClaim(text) ? [] : list(f.did), tools: list(f.tools) };
    st.asked += 1;
    out.cards.push(cardOf(E.field, entryOf(doc, E.field, st.entryId)));
    st.phase = t !== "projects" && !(entry.startDate || entry.current) ? "dates" : "did";
    if (st.phase === "did" && (t === "projects" ? !factsFor(st).length : thin(st.facts.did))) { out.messages.push(st.v3 ? await v3().ownQuestion(st, plainOf(doc), out, t === "projects" ? projectQuestionFor(st, st.facts.name) : QUESTIONS.did) : t === "projects" ? projectQuestionFor(st, st.facts.name) : QUESTIONS.did); out.waiting = true; return; }
    if (st.phase === "dates") { out.messages.push(QUESTIONS.dates); out.waiting = true; return; }
    return followUp(st, doc, out);
  }
  const e = entryOf(doc, st.field || E.field, st.entryId);
  if (!e) { nextTopic(st); return; }
  if (st.phase === "dates") {
    if (!skip) { const d = datesIn(text, original); if (!d.startDate && !d.current) return askAgain(st, out, "type it like \"Jun 2024 – Aug 2024\", or say skip"); Object.assign(e, d); }
    st.phase = "did";
    if (thin(st.facts.did)) { out.messages.push(QUESTIONS.did); out.waiting = true; return; }
    return followUp(st, doc, out);
  }
  if (st.phase === "did") {
    if (skip && t === "projects" && !factsFor(st).length) {
      out.messages.push("I will leave this project as a draft without adding a claim. You can come back to it from Missing.");
      return afterEntry(st, doc, out);
    }
    if (skip && thin(st.facts.did)) { out.messages.push("even one thing helps: what did you do most days?"); if ((st.tries += 1) > 1) { nextTopic(st); return; } out.waiting = true; return; }
    if (!skip) {
      if (t === "projects" && onlyTeamClaim(text)) return askAgain(st, out, projectQuestionFor(st, st.facts.name));
      const f = await pull(["did", "tools"], "list what the student personally did, as short phrases in their words, and any tools named. Do not assign team actions to the student.", text, original);
      st.facts.did = [...new Set([...list(st.facts.did), ...list(f.did)])];
      st.facts.tools = [...new Set([...list(st.facts.tools), ...list(f.tools)])];
      if (!list(f.did).length && thin(st.facts.did)) return askAgain(st, out, t === "projects" ? projectQuestionFor(st, st.facts.name) : QUESTIONS.did);
    }
    if (t === "projects" && list(st.facts.tools).length) e.technologies = [...new Set([...list(e.technologies), ...st.facts.tools])];
    return followUp(st, doc, out);
  }
  if (st.phase === "tools") {
    if (!skip) { const f = await pull(["tools"], "list the tools, languages, software or platforms named.", text, original); if (!f.tools) return askAgain(st, out, "name them with commas, like \"Excel, Canva\" (or say skip)"); st.facts.tools = [...new Set([...list(st.facts.tools), ...f.tools])]; if (t === "projects") e.technologies = [...new Set([...list(e.technologies), ...f.tools])]; }
    st.askedTools = true;
    return followUp(st, doc, out);
  }
  if (st.phase === "result") {
    st.askedResult = true;
    if (!skip) {
      const f = await pull(["result"], "extract what was actually observed, tested, submitted or graded, or a concrete deliverable. Preserve context such as in a prototype or test. Leave empty for guesses, targets or unclear numbers.", text, original);
      if (f.result && t === "projects" && !st.v3 && (unverifiedPerformance(f.result) || /\b(?:goal|target|hope|estimate|probably|maybe|planned)\b/i.test(f.result))) {
        st.askedResult = false;
        return askAgain(st, out, "What actually happened, and how did you verify it? A demo or test counts. You can say skip and I will leave the claim out.");
      }
      if (f.result) st.facts.result = f.result;
    }
    return followUp(st, doc, out, true);
  }
  if (st.phase === "challenge" && st.v3) { await v3().challengeAnswer(st, doc, text, original, out, skip, { pull }); return followUp(st, doc, out, true); }
  if (st.phase === "keep") { out.messages.push("keep the lines you like above, then tap \"next\"."); out.waiting = true; return; }
  nextTopic(st);
}
const onlyTeamClaim = (text) => /\b(?:we|our team|our group|the team|the group)\b/i.test(text) &&
  !/\b(?:I|my contribution|my part|my role)\b/i.test(text);

// feat/coach-v3-ux: v3's short version (the app shows the e.g. in grey)
const projectQuestionFor = (st, name) => (st && st.v3 ? `what did you do yourself in ${name || "this project"}? e.g. "i built the menu page in html"` : projectQuestion(name));
function projectQuestion(name) {
  return "For " + (name || "this project") + ", " + QUESTIONS.did_project +
    ' Example: "I built the ride request screen so students could enter their pickup point."';
}

const unverifiedPerformance = (text) =>
  /\b(?:grew|increased|reduced|boosted|improved|within\s+\d|\d+\s*(?:minutes?|hours?))\b/i.test(text) &&
  !/\b(?:tested|measured|timed|prototype|simulation|survey|demo|recorded)\b/i.test(text);

const projectFacts = (st) => list(st.facts.did).filter((line) => projectContributionIn(line) && !unverifiedPerformance(line));
const factsFor = (st) => (st.v3 ? v3().projectFactsV3(st) : projectFacts(st));

const thin = (did) => list(did).join(" ").split(/\s+/).filter(Boolean).length < 3;

// after the facts: tools (projects) → a result or number → the coach writes the lines (the student keeps them)
async function followUp(st, doc, out, afterResult = false) {
  const t = st.topic;
  const did = t === "projects" ? (st.v3 ? v3().projectFactsV3(st) : projectFacts(st)) : list(st.facts.did);
  if (t === "projects" && !did.length) {
    st.phase = "did";
    return askAgain(st, out, projectQuestionFor(st, st.facts.name));
  }
  if (t === "projects" && !list(st.facts.tools).length && !st.askedTools && !st.v3) { st.phase = "tools"; out.messages.push(st.v3 ? v3().toolsQuestion(plainOf(doc)) : QUESTIONS.tools); out.waiting = true; return; }
  const hasNumber = numbersIn(latinDigits([...list(st.facts.did), st.facts.result || ""].join(" "))).size > 0 || !!st.facts.result;
  if ((t === "projects" || !hasNumber) && !st.askedResult && !afterResult) {
    st.phase = "result";
    out.messages.push(t === "projects"
      ? (!st.v3 && list(st.facts.did).some(unverifiedPerformance)
        ? "Was that a goal, a prototype test, or something you measured with real users? Tell me how you know, or say skip and I will write the bullet without that claim."
        : st.v3 ? QUESTIONS_V3.result : "What came out of it? A submitted report, working demo, class presentation, test or grade all count. A result or number is optional. Say skip if unsure.")
      : st.v3 ? QUESTIONS_V3.result : QUESTIONS.result);
    out.waiting = true;
    return;
  }
  if (st.v3) return v3().challengeOrRewrite(st, doc, out, did, { afterEntry, askAgain, projectQuestion, entryOf, ENTRY });
  const section = { projects: "projects", experience: "workExperience", activities: "activities" }[t];
  let r = {};
  try { r = await coach({ action: "bullets", facts: { section, role: st.facts.role, organisation: st.facts.organisation || st.facts.name, did, tools: list(st.facts.tools), size: t === "projects" ? "" : st.facts.result || "", proud: t === "projects" ? st.facts.result || "" : "" } }); } catch (e) { r = {}; }
  let lines = keepOriginal(list(r.suggestions), st.originals, [...list(st.facts.did), st.facts.organisation || "", st.facts.role || "", st.facts.name || "", st.facts.result || "", ...list(st.facts.tools)].join(" "));
  if (t === "projects") {
    lines = lines.filter((line) => projectContributionIn(line) &&
      (!unverifiedPerformance(line) || did.some((fact) => saidIn(fact)(line)) || saidIn(st.facts.result || "")(line)));
    if (!lines.length) lines = did.slice(0, 2).map((fact) => {
      const line = fact.replace(/^I (?:personally )?/i, "").replace(/[.!?]+$/, "");
      return line.charAt(0).toUpperCase() + line.slice(1) + ".";
    });
  }
  const q = list(r.questions).find((x) => x.key === "size");
  if (!lines.length) {
    if ((st.tries += 1) > 1) { out.messages.push("i couldn't write lines from that without guessing. you can add them in the builder."); return afterEntry(st, doc, out); }
    st.phase = "did"; out.messages.push("tell me a bit more about what you did, and i'll write it up."); out.waiting = true; return;
  }
  st.phase = "keep";
  out.suggestions = { kind: "bullets", section: t, field: st.field || ENTRY[t].field, entryId: st.entryId, items: lines };
  out.messages.push(t === "projects"
    ? "Here is a CV draft showing your contribution. Keep it if accurate, or edit the wording before adding it."
    : "Here is how I would write it. Keep what is accurate." + (q && !st.facts.result ? " You can add a real result with Edit." : ""));
  out.waiting = true;
}

// after one entry: another one until the minimum is met, then "another? (or say no)" once
function afterEntry(st, doc, out) {
  if (st.review || st.focus || st.fromDiscovery || st.fromDetour) { nextTopic(st); return; }
  const t = st.topic;
  const met = t === "projects" ? minimumMet(plainOf(doc), "projects", st) : t === "experience" ? minimumMet(plainOf(doc), "experience", st) || trackOf(plainOf(doc)) === "fresher" : true;
  if (st.v3) { delete st.retries; nextTopic(st); return; } // feat/coach-v3-ux: on to the next most useful thing (one more entry is the next step's question)
  Object.assign(st, { phase: met ? "more" : "entry", entryId: null, field: null, facts: {}, originals: [], tries: 0, askedTools: false, askedResult: false });
  out.messages.push(met ? `another ${ENTRY[t].noun}? (or say no)` : st.v3 ? `let's add one more ${ENTRY[t].noun}: freshers need 2 entries that say what they did (a society or work role counts too). ${ENTRY[t].again}` : `let's add one more ${ENTRY[t].noun}: freshers need at least 2. ${ENTRY[t].again}`);
  out.waiting = true;
}

// the summary: written from the student's own facts (coach summary, fact-checked), kept as one line
async function writeSummary(st, doc, out) {
  const r = plainOf(doc);
  const e = list(r.education)[0] || {};
  const role = str((r.targetJob && r.targetJob.jobTitle) || (list(r.targetJobs)[0] || {}).jobTitle);
  if (!role) { st.topic = "target"; st.phase = "ask"; st.summaryAfterTarget = true; out.messages.push(QUESTIONS.target); out.waiting = true; return; }
  if (st.collectSummaryFacts) {
    delete st.collectSummaryFacts;
    st.phase = "summary_facts";
    out.messages.push(`Give me 1?2 short lines about your background and a skill or achievement relevant to ${role}. I'll draft a short summary for you to review. Example reply: "Final-year BBA student. Managed my society's Instagram and organised two events."`);
    out.waiting = true;
    return;
  }
  if (st.v3) return v3().writeSummaryV3(st, doc, out, role);
  const strengths = [...list(st.facts.strengths), ...list(r.workExperience).flatMap((w) => list(w.achievements)), ...list(r.activities).flatMap((a) => list(a.bullets)), ...list(r.projects).map((p) => str(p.description))].filter(Boolean).slice(0, 6);
  let s = {};
  try { s = await coach({ action: "summary", facts: { programme: [str(e.degree), str(e.fieldOfStudy)].filter(Boolean).join(", "), university: str(e.institution), targetRole: role, strengths, skills: list(r.skills).map((x) => x.name) } }); } catch (err) { s = {}; }
  const items = keepOriginal(list(s.suggestions), [JSON.stringify(r), ...list(st.originals)], list(st.facts.strengths).join(" ")).filter((x) => x.length >= 100);
  if (!items.length) { out.messages.push("i couldn't write a summary from what we have without guessing. tell me in a line or two what you're good at."); st.phase = "summary_facts"; out.waiting = true; return; }
  st.phase = "keep_summary";
  out.suggestions = { kind: "summary", section: "summary", field: "professionalSummary", entryId: null, items, single: true };
  out.messages.push("last one: your summary, written from your answers. keep the one that sounds like you:");
  out.waiting = true;
}

// ---------- the session ----------
async function load(userId, resumeId) {
  const doc = await Resume().findOne({ _id: resumeId, user: userId });
  if (!doc) throw new ChatError(404, "NOT_FOUND", "resume not found");
  let session = await Session().findOne({ user: userId, resume: resumeId });
  if (!session) session = await Session().create({ user: userId, resume: resumeId, messages: [], state: initialState(plainOf(doc)) });
  return { doc, session };
}
function publicState(st) { return { topic: st.topic, phase: st.phase, entryId: st.entryId || null, track: st.track }; }
async function finish(doc, session, st, out) {
  if (out.needSummary) { delete out.needSummary; await writeSummary(st, doc, out); }
  if (!out.waiting && !out.done && !out.suggestions) advance(st, plainOf(doc), out);
  if (out.needSummary) { delete out.needSummary; await writeSummary(st, doc, out); }
  for (let n = 0; out.needRewrite && st.v3 && n < 12; n += 1) { const job = out.needRewrite; delete out.needRewrite; await v3().reviewRewrite(st, doc, out, job, { entryOf, nextTopic, advance }); }
  delete st.modeSwitched;
  if (st.v3) { // round 2: the same cached AI spelling as /quality, and the result stored on the resume (nothing reads it yet)
    const before = plainOf(doc);
    await refreshSpell(st, before, out.ctx && out.ctx.userId);
    doc.set("quality", v3().storedQuality(v3().qualityOf(before, spellOf(st, before))));
  }
  doc.set("settings.gate", true); // made / edited with the gap check
  await doc.save();
  const now = new Date();
  // feat/coach-v3-ux: "question n of ~8": counted once per new question
  if (st.v3 && !out.done && out.messages.length && st.topic && !["finish", "done", "gaps"].includes(st.topic) && st.phase !== "keep" && st.phase !== "keep_summary") {
    const key = `${st.topic}:${st.phase}:${st.entryId || ""}`;
    if (key !== st.lastQKey) { st.qn = (st.qn || 0) + 1; st.lastQKey = key; }
  }
  // fix/coach-v3-flow: never the exact same question twice in a row (rephrased with an example and "skip")
  let prevQ = ([...list(session.messages)].reverse().find((m) => m.from === "tdc" && !m.card) || {}).text || "";
  if (st.v3) out.messages = out.messages.map((t) => { const next = prevQ && sameQuestion(t, prevQ) ? rephrase(st, t) : t; prevQ = next; return tdcVoice(next); });
  const fresh = [...out.cards.filter(Boolean).map((c) => ({ from: "tdc", text: c.section === "known" ? c.title : `added to ${c.section} ✓`, card: c, at: now })), ...out.messages.map((t) => ({ from: "tdc", text: t, at: now }))];
  session.messages = [...list(session.messages), ...fresh].slice(-300);
  session.state = { ...st, pending: out.suggestions || null };
  session.done = st.topic === "done";
  session.markModified("messages"); session.markModified("state");
  await session.save();
  const plain = plainOf(doc);
  const res = { messages: fresh, suggestions: out.suggestions || null, state: publicState(st), done: session.done, gaps: strengthOf(st, plain).gaps.filter((g) => g.section !== "page"), notApplicable: notApplicable(plain), resume: plain };
  if (st.v3) {
    res.quality = v3().qualityOf(plain, spellOf(st, plain));
    Object.assign(res, uxOf(st, plain, res.quality, session, res.gaps));
  }
  return res;
}
// feat/coach-v3-ux: what the redesigned chat shows around the messages (services/resumeChatUx.js)
function uxOf(st, plain, quality, session, gaps) {
  const u = ux();
  const strength = strengthOf(st, plain);
  const out = { progress: u.progressOf(st, plain, quality), tips: u.tipsOf(st, plain, strength), chips: u.chipsFor(st, plain) };
  if (session && session.done) out.finish = u.finishCardOf(st, plain, session, quality, gaps || strength.gaps);
  return out;
}

/** open the chat (first question, or where it left off); topic: a gap key from the gap check ("help me write this"),
 *  alt: the student said "I really don't have this" for that gap (the coach offers the fresher alternative) */
function withCtx(st, ctx) {
  const was = !!st.v3;
  st.v3 = !!(ctx && ctx.v3);
  // round 2: the student moved between the new app (v3) and an older one (v2) mid-chat. The other mode's open question
  // (discovery, a challenge, a skills question, a rewrite waiting to be kept) is dropped; the next question comes from
  // this mode's plan. The conversation so far stays.
  if (was !== st.v3 && st.topic && st.topic !== "done") {
    Object.assign(st, { topic: null, phase: null, entryId: null, field: null, facts: {}, originals: [], tries: 0, asked: 0, askedTools: false, askedResult: false, challenged: [] });
    for (const k of ["jogger", "challenge", "skillQ", "skillChanges", "skillSuggest", "fromDiscovery", "focus", "activeGap", "pending"]) delete st[k];
    st.modeSwitched = true;
  }
  if (st.v3 && !st.planV3) { const cur = st.plan && st.plan[st.i]; st.plan = PLAN_V3[st.track] || st.plan; st.planV3 = true; const j = cur ? st.plan.indexOf(cur) : -1; st.i = j >= 0 ? j : Math.min(st.i, st.plan.length); }
  else if (!st.v3 && st.planV3) { const cur = st.plan && st.plan[st.i]; st.plan = PLAN[st.track] || st.plan; st.planV3 = false; const j = cur ? st.plan.indexOf(cur) : -1; st.i = j >= 0 ? j : Math.min(st.i, st.plan.length); }
  return st;
}
async function start(userId, resumeId, { topic, entryId, alt, review } = {}, ctx = {}) {
  const { doc, session } = await load(userId, resumeId);
  const st = withCtx({ ...initialState(plainOf(doc)), ...(session.state || {}) }, ctx);
  const out = { messages: [], cards: [], suggestions: null, ctx: { ...ctx, userId } };
  // fix/coach-v3-flow: a fresh chat starts from what tdc already knows (the account and profile fill only empty fields),
  // shows it ("here's what i already have", each item editable) and then asks only for what's missing
  if (st.v3 && typeof st.scoreStart !== "number") st.scoreStart = v3().qualityOf(plainOf(doc), []).score; // feat/coach-v3-ux: "before" on the finish screen
  if (st.v3 && !list(session.messages).length && !st.knownShown) {
    const known = require("./resumeChatKnown");
    known.prefill(doc, await known.profileFacts(userId));
    const card = known.knownCard(plainOf(doc));
    st.knownShown = true;
    if (card) { out.cards.push(card); out.messages.push("here's what i already have. tap edit on anything that's wrong: i'll only ask about what's missing."); }
  }
  const plainResume = plainOf(doc);
  const openingReview = !st.review && (review || !!plainResume.uploadedResume?.uploadDate);
  if (openingReview) st.review = true;
  if (topic) {
    const report = strengthOf(st, plainOf(doc));
    const gap = [...report.gaps, ...report.suggestions].find((x) => x.key === topic && (!entryId || x.entryId === entryId));
    if ((entryId || (review && !alt)) && !gap) throw new ChatError(404, "GAP_NOT_FOUND", "this missing item has changed. go back and choose an item from the updated list.");
    const g = gap || { key: topic };
    delete st.activeGap;
    if (gap) st.activeGap = gapIdentity(gap);
    st.alt = !!alt;
    delete st.summaryAfterTarget;
    delete st.collectSummaryFacts;
    if (alt && ["experience", "projects"].includes(topic)) {
      Object.assign(st, { topic: "alt", phase: "which", facts: {}, originals: [], tries: 0 });
      out.messages.push(`no problem. ${require("../utils/resumeRules").ALTERNATIVES[topic]} all count. which one do you have? tell me about it.`);
      out.waiting = true;
    } else {
      const fr = focusGap(st, plainOf(doc), g, out);
      if (fr === true) {
        out.waiting = !out.needSummary;
        if (gap) {
          if (st.topic === "summary") st.collectSummaryFacts = true;
          else if (out.messages.length) out.messages[out.messages.length - 1] = gapQuestion(st, gap, out.messages[out.messages.length - 1]);
          const text = `Help me with this missing item: ${gap.text}`;
          const messages = list(session.messages);
          const latestRequest = [...messages].reverse().find((m) => m.from === "me");
          if (latestRequest?.text !== text || (session.state || {}).entryId !== st.entryId) {
            session.messages = [...messages, { from: "me", text, at: new Date() }];
          }
        }
      }
    }
  }
  const report = st.review ? strengthOf(st, plainResume) : null;
  const outdated = report && st.activeGap && !st.pending
    && ![...report.gaps, ...report.suggestions].some((gap) => gapIdentity(gap) === st.activeGap);
  const resumeReview = !topic && !st.pending && (openingReview || outdated || (st.review && session.done && contentGaps(plainResume, st).some((gap) => !list(st.deferredGaps).includes(gapIdentity(gap)))));
  if (resumeReview) {
    nextTopic(st);
    delete st.activeGap;
  }
  if (!list(session.messages).length || topic || resumeReview || st.modeSwitched) {
    const res = await finish(doc, session, st, out);
    return { ...res, all: session.messages };
  }
  const pending = (session.state || {}).pending || null;
  const plain = plainOf(doc);
  const res = { messages: [], all: session.messages, suggestions: pending, state: publicState(st), done: !!session.done, gaps: strengthOf(st, plain).gaps.filter((g) => g.section !== "page"), notApplicable: notApplicable(plain), resume: plain };
  if (st.v3) {
    const before = st.spell && st.spell.key;
    await refreshSpell(st, plain, userId);
    res.quality = v3().qualityOf(plain, spellOf(st, plain));
    res.gaps = strengthOf(st, plain).gaps.filter((g) => g.section !== "page");
    Object.assign(res, uxOf(st, plain, res.quality, session, res.gaps));
    await Resume().updateOne({ _id: doc._id, user: userId }, { $set: { quality: v3().storedQuality(res.quality) } });
    if (before !== st.spell.key) { session.state = { ...(session.state || {}), spell: st.spell }; session.markModified("state"); await session.save(); }
  }
  return res;
}

// the alternative ("I don't have experience / projects"): the answer says which kind; it goes to that section
const ALT_SECTION = [[/\b(society|club|team|captain|volunteer|ngo|drive|class rep|cr\b|event)/i, "activities"], [/\b(freelanc|fiverr|upwork|family|shop|business|tuition|tutor|teach|part[- ]time|job|intern)/i, "experience"], [/\b(hackathon|competition|contest|olympiad|award|prize)/i, "projects"], [/\b(project|fyp|assignment|app|website|research|thesis)/i, "projects"]];

/** the student's answer (typed, or speak mode's text) */
async function say(userId, resumeId, raw, ctx = {}) {
  const original = str(raw, 5000);
  const { doc, session } = await load(userId, resumeId);
  const st = withCtx({ ...initialState(plainOf(doc)), ...(session.state || {}) }, ctx);
  delete st.pending;
  const out = { messages: [], cards: [], suggestions: null, ctx: { ...ctx, userId } };
  const lastQ = [...list(session.messages)].reverse().find((m) => m.from === "tdc" && !m.card);
  const question = lastQ ? lastQ.text : "";
  const me = { from: "me", text: original.slice(0, 1500), at: new Date() };
  session.messages = [...list(session.messages), me];
  // fix/coach-v3-flow: never the same question again as it was: rephrased, with an example and "skip"
  const repeat = (prefix) => { out.messages.push(`${prefix}${question ? ` ${st.v3 ? rephrase(st, question) : question}` : ""}`.trim()); out.waiting = true; };
  if (!original) repeat("type or say your answer, or say skip.");
  else if (original.length > MAX_ANSWER) repeat("that's a lot at once. tell me in a few lines and i'll take it from there.");
  else if (ABUSE_RE.test(original)) repeat("let's keep it friendly so i can help with your resume.");
  else if (/^show (?:me )?an example[.!]?$/i.test(original) && st.topic && st.topic !== "done") repeat(`Example reply: ${exampleFor(st)}.`);
  else if (st.topic === "finish") {
    if (FINISH_RE.test(original) || YES_RE.test(original)) finishNow(st, doc, out);
    else if (KEEP_GOING_RE.test(original)) keepGoing(st, doc, out);
    else { out.messages.push("say \"finish\" to end for now, or \"keep going\" to carry on."); out.waiting = true; }
  }
  else if (FINISH_RE.test(original) && st.topic !== "done") askFinish(st, out, "", question);
  else if (SKIP_RE.test(original) && st.activeGap && (st.review || st.v3 || st.topic === "education" && st.phase === "grade") && st.phase !== "keep" && st.phase !== "keep_summary") {
    // fix/coach-v3-flow: "no" to a whole missing section = I don't have this (not applicable), not a red flag
    const none = ENTRY[st.topic] && st.phase === "entry" && !st.entryId;
    if (none) { markNone(doc, st.topic); out.messages.push(NONE_MESSAGE[st.topic] || "no problem."); }
    st.deferredGaps = [...new Set([...list(st.deferredGaps), st.activeGap])];
    delete st.activeGap;
    delete st.summaryAfterTarget;
    delete st.collectSummaryFacts;
    nextTopic(st);
    if (!none) out.messages.push("Skipped for now.");
  }
  else if (st.v3 && st.phase === "keep" && RETRY_RE.test(original)) {
    // feat/coach-v3-ux: ↺ try again: the same facts, a new rewrite (twice at most)
    if ((st.retries || 0) >= 2) { out.messages.push("that's the best i can write without guessing. keep it, or edit it."); out.waiting = true; }
    else { st.retries = (st.retries || 0) + 1; await followUp(st, doc, out, true); }
  }
  else if (st.v3 && (st.phase === "keep" || st.phase === "keep_summary") && SKIP_RE.test(original)) {
    // feat/coach-v3-ux: skip a draft: nothing written; on to the next thing (it can be added later)
    const wasSummary = st.phase === "keep_summary" || st.topic === "summary";
    out.messages.push(wasSummary ? "ok, you can add a summary later." : "ok, i've left those lines out. you can add them later.");
    if (wasSummary) nextTopic(st); else afterEntry(st, doc, out);
  }
  else if (st.v3 && SUMMARY_RE.test(original) && st.topic !== "finish") {
    // feat/coach-v3-ux: "write my summary for me": written from the kept facts only (the fact guard as always)
    for (const k of ["jogger", "challenge", "skillQ"]) delete st[k];
    Object.assign(st, { topic: "summary", phase: "write", entryId: null, facts: {}, originals: [], tries: 0 });
    out.needSummary = true;
  }
  else if (st.phase === "keep" || st.phase === "keep_summary") { out.messages.push(st.phase === "keep" ? "keep the lines you like above, then tap \"next\" (or tell me what to change)." : "keep the summary you like above, then tap \"next\"."); out.waiting = true; out.suggestions = (session.state || {}).pending || null; }
  else {
    const tri = SKIP_RE.test(original) ? { kind: "answer", english: original } : await triage(original, question);
    // fix/coach-v3-flow: resume information out of order (a project, job, course, achievement) is kept, wherever it comes
    let info = st.v3 && tri.kind !== "abusive" && !SKIP_RE.test(original) ? resumeInfoIn(tri.english || original) : null;
    // feat/coach-v3-ux: the fresher's "one more project, job or society role?": a job or a role when it reads like one,
    // else a project
    if (st.v3 && st.topic === "experience" && st.phase === "entry" && info && info !== "experience" && JOB_WORDS.test(tri.english || original)) info = null;
    if (st.v3 && st.track === "fresher" && st.topic === "experience" && st.phase === "entry" && !st.entryId && !SKIP_RE.test(original) && tri.kind === "answer" && !info && !JOB_WORDS.test(tri.english || original)) info = "projects";
    const offPlan = info && (tri.kind === "offtopic" || (ENTRY[st.topic] && st.phase === "entry") || st.topic === "contact" || st.topic === "target" || (st.topic === "education" && (st.phase !== "study" || !EDU_WORDS.test(tri.english || original))));
    if (tri.kind === "abusive") repeat("let's keep it friendly so i can help with your resume.");
    else if (offPlan && info !== st.topic) await detour(st, doc, info, tri.english || original, original, out);
    else if (tri.kind === "offtopic") repeat(st.v3 ? "that's not something i can help with here, but i'd love to help with your resume." : "i can only help with your resume here.");
    else if (tri.kind === "question") repeat(`good question. here's an example: ${exampleFor(st)}.`);
    else if (!tri.english && !SKIP_RE.test(original)) repeat("i couldn't read that. could you say it again, in English or Roman Urdu?");
    else if (st.topic === "alt") {
      const section = (ALT_SECTION.find(([re]) => re.test(tri.english)) || [null, "projects"])[1];
      Object.assign(st, { topic: section, phase: "entry", facts: {}, originals: [], tries: 0, asked: 1 });
      await entryAnswer(st, doc, tri.english, original, out, false, nameIn(original, tri.english));
    } else if (st.phase === "summary_facts") {
      if (SKIP_RE.test(original)) nextTopic(st);
      else {
        st.facts.strengths = [...list(st.facts.strengths), tri.english];
        st.originals = [...list(st.originals), original];
        st.phase = "write";
        await writeSummary(st, doc, out);
      }
    } else {
      if (!st.topic) advance(st, plainOf(doc), { messages: [], cards: [] });
      await handleAnswer(st, doc, tri.english || original, original, out);
    }
  }
  const res = await finish(doc, session, st, out);
  return { ...res, messages: res.messages };
}
// fix/coach-v3-flow: the tdc voice for every v3 coach line: sentences start lower case and "I" is "i", as in the rest
// of the app. Quoted text (examples, the student's own words) and acronyms (CV, CGPA, BBA) are left as they are; so are
// the words after "e.g." / "i.e." (often a name, e.g. Lahore).
function tdcVoice(text) {
  return String(text || "").split(/("[^"]*"|\u201c[^\u201d]*\u201d)/).map((part, i) => {
    if (i % 2 === 1) return part; // a quoted part
    return part
      .replace(/(^|[.!?]\s+|:\s+(?=[A-Z][a-z]+\s))(?<!e\.g\.\s+|i\.e\.\s+)([A-Z])([a-z']*)/g, (m, lead, first, rest) => lead + first.toLowerCase() + rest)
      .replace(/(^|[\s(])I(?=[\s'\u2019,.!?)])/g, "$1i");
  }).join("");
}
// fix/coach-v3-flow: the same question as the last one (ignoring case, spaces and an added lead-in)
const qNorm = (t) => String(t || "").toLowerCase().replace(/\s+/g, " ").trim();
const sameQuestion = (t, prev) => { const a = qNorm(t), b = qNorm(prev); return !!a && !!b && (a === b || (b.length > 12 && a.endsWith(b))); };
function rephrase(st, q) {
  const core = String(q || "").replace(/\s*\((?:or say (?:skip|no))\)\.?\s*$/i, "").replace(/^let me put it another way: /i, "").trim();
  return `let me put it another way: ${core} for example: ${exampleFor(st)}. or say "skip".`;
}
function exampleFor(st) {
  if (st.phase === "grade") return '"3.5/4", "85%" or "A"';
  if (st.phase === "years" || st.phase === "dates") return '"September 2022 to June 2026" or "September 2022, still ongoing"';
  if (st.phase === "did") return st.topic === "projects"
    ? '"I designed the survey and analysed the responses in Excel"'
    : '"I organised the welcome event and coordinated volunteers"';
  if (st.phase === "result") return '"The event welcomed 40 new students"';
  if (st.phase === "tools") return '"Excel and Canva"';
  if (st.topic === "contact") return { name: '"Sara Ahmed"', email: '"sara.ahmed@gmail.com"', phone: '"0300 1234567"', city: '"Karachi"', linkedin: '"linkedin.com/in/sara-ahmed"' }[st.phase] || '"Karachi"';
  if (st.topic === "target") return '"marketing intern" or "junior web developer"';
  const ex = { projects: "\"Campus Ride: a React Native app that matches students going the same way; I built the login\"", experience: "\"Tutor, 3 O level students, maths, after college\"", activities: "\"Marketing lead, Business Society: ran the Instagram\"", skills: "\"Excel, Canva, SQL, teamwork, presenting\"", education: "\"BBA at IBA Karachi, 2022 – 2026\"", target: "\"marketing intern\"" };
  return ex[st.topic] || "a short, plain answer is enough";
}

/** keep lines the coach wrote: written to the entry by its id (never by name); summary: the one kept */
async function keep(userId, resumeId, { entryId, lines, originals, kind } = {}, ctx = {}) {
  const { doc, session } = await load(userId, resumeId);
  const st = withCtx({ ...initialState(plainOf(doc)), ...(session.state || {}) }, ctx);
  const pending = st.pending || {};
  const kept = list(lines).map((l) => str(l, 400)).filter(Boolean).slice(0, 6);
  if (!kept.length) throw new ChatError(400, "NOTHING_KEPT", "pick a line to keep");
  const out = { messages: [], cards: [], suggestions: null, ctx: { ...ctx, userId } };
  if ((kind || pending.kind) === "summary") {
    doc.set("professionalSummary.summary", kept[0]);
    out.cards.push({ section: "summary", field: "professionalSummary", entryId: null, title: "summary", lines: [kept[0]] });
    st.pending = null;
    nextTopic(st);
    delete st.pending;
    return finish(doc, session, st, out);
  }
  const field = pending.field || st.field;
  const id = entryId || pending.entryId;
  if (!field || !id || !pending.items?.length || String(id) !== String(pending.entryId)) throw new ChatError(409, "NOTHING_PENDING", "there's nothing to keep right now for that entry");
  const e = entryOf(doc, field, id);
  if (!e) throw new ChatError(404, "ENTRY_GONE", "that entry isn't on your resume any more");
  const replace = st.v3 && pending.replace && !pending.replaced;
  if (field === "workExperience") { e.achievements = [...(replace ? [] : list(e.achievements)), ...kept]; if (replace) e.description = ""; }
  else if (field === "activities" || field === "volunteering") { e.bullets = [...(replace ? [] : list(e.bullets)), ...kept]; if (replace) e.description = ""; }
  else if (field === "projects") { e.description = [replace ? "" : str(e.description), ...kept].filter(Boolean).join("\n"); if (replace) e.bullets = []; }
  else if (field === "education" && st.v3) e.description = [replace ? "" : str(e.description), ...kept].filter(Boolean).join("\n");
  doc.markModified(field);
  out.cards.push(cardOf(field, e));
  // the rest of the lines stay pending until "next"
  const replaced = list(originals).slice(0, kept.length).map((line) => str(line, 400));
  const left = list(pending.items).filter((line) => !kept.includes(line) && !replaced.includes(line));
  out.suggestions = left.length ? { ...pending, items: left, cards: list(pending.cards).filter((c) => left.includes(c.after)), replaced: pending.replace ? true : undefined } : null;
  out.waiting = true;
  if (!left.length) { out.suggestions = null; delete out.waiting; afterEntry(st, doc, out); }
  return finish(doc, session, st, out);
}

/** "next question": done with the coach's lines (or the summary) */
async function next(userId, resumeId, ctx = {}) {
  const { doc, session } = await load(userId, resumeId);
  const st = withCtx({ ...initialState(plainOf(doc)), ...(session.state || {}) }, ctx);
  const out = { messages: [], cards: [], suggestions: null, ctx: { ...ctx, userId } };
  if (st.review && st.activeGap) {
    st.deferredGaps = [...new Set([...list(st.deferredGaps), st.activeGap])];
  }
  if (st.phase === "keep" && ENTRY[st.topic]) afterEntry(st, doc, out);
  else nextTopic(st);
  delete st.pending;
  return finish(doc, session, st, out);
}

module.exports = {
  strengthOf, minimumMet, spellKey, start, say, keep, next, ChatError, SKIP_RE, YES_RE, ABUSE_RE, triage, datesIn, keepOriginal, nameIn, numbersOk, PLAN, PLAN_V3, str, list, plainOf, cardOf, entryOf, QUESTIONS, ENTRY,
  FINISH_RE, resumeInfoIn, _triage: triage, _resumeInfoIn: resumeInfoIn };
