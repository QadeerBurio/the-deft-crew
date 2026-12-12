// Coach v3 round 2 (owner, 13 Dec): one score everywhere. utils/resumeQualityV3.js and its helpers (roleKits,
// skillTaxonomy, plausibility) are shared with the app byte for byte, and resumeStrengthV3 gives the V3 score in V2's
// shape so the builder ring, the missing list and the gate use it unchanged.
//   - the app's copies are identical (TDC_APP_DIR, else ../Testting; checked here and by the app's own test)
//   - resumeStrengthV3: V2's shape; the minimums (contact, education, a target role, fresher 2 solid entries with a
//     project or the waiver, experienced 1 role with 2 lines, no empty entry, no nonsense number, the page); empty
//     entries carry remove { field, entryId } (one tap); the other recruiter flags are advice; spelling is advice
//   - gapsForV3 per step; spellingText is the same text every time (one cached spelling result)
//   - 11 role kits: specific kits first (writing before social media, accounting / data before business, support
//     before sales, teaching before HR), each well formed, each new kit fits its own example entry
//   node tests/resume-quality-shared/run.js [serverDir]
const fs = require("fs");
const path = require("path");

const SERVER = path.resolve(process.argv[2] || path.join(__dirname, "..", ".."));
const req = (p) => require(path.join(SERVER, p));
let pass = 0; let fails = 0;
const check = (name, ok, detail) => { if (ok) pass += 1; else fails += 1; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${!ok && detail !== undefined ? `  (${typeof detail === "string" ? detail : JSON.stringify(detail)})` : ""}`); };

const SHARED = ["resumeQualityV3.js", "roleKits.js", "skillTaxonomy.js", "plausibility.js"];
const Q = req("utils/resumeQualityV3.js");
const { resumeStrengthV2 } = req("utils/resumeRules.js");
const { KITS, kitFor } = req("utils/roleKits.js");
const tax = req("utils/skillTaxonomy.js");
const fixture = require("../resume-coach-v3/fixture");

let n = 0;
const id = () => (++n).toString(16).padStart(24, "0");
const base = () => ({
  personalInfo: { firstName: "Sana", lastName: "Malik", email: "sana@example.com", phone: "0300 1234567", city: "Karachi" },
  targetJob: { jobTitle: "social media marketing intern" },
  settings: { track: "fresher" },
  education: [{ _id: id(), degree: "BBA", institution: "Indus University", startDate: new Date("2022-09-01"), endDate: new Date("2026-06-01"), description: "Dean's list" }],
  projects: [], workExperience: [], activities: [], volunteering: [], skills: [],
});
const keys = (rep) => rep.gaps.map((g) => g.key).sort().join(",");

console.log("-- the app's copies are identical");
const appDir = path.resolve(process.env.TDC_APP_DIR || path.join(SERVER, "..", "Testting"));
const appUtils = path.join(appDir, "app", "src", "utils");
if (!fs.existsSync(path.join(appDir, "app", "src"))) console.log(`SKIP  the app repo is not at ${appDir} (set TDC_APP_DIR)`);
else for (const f of SHARED) {
  const a = path.join(appUtils, f);
  const norm = (p) => fs.readFileSync(p, "utf8").replace(/\r\n/g, "\n");
  check(`app/src/utils/${f} is the server's utils/${f}`, fs.existsSync(a) && norm(a) === norm(path.join(SERVER, "utils", f)), fs.existsSync(a) ? "differs" : "missing in the app");
}
for (const f of SHARED) {
  const src = fs.readFileSync(path.join(SERVER, "utils", f), "utf8");
  check(`utils/${f} says it is shared byte for byte`, /byte for byte/.test(src.split("\n").slice(0, 5).join("\n")));
  check(`utils/${f} needs nothing from the server (only ./resumeRules and the other shared files)`, (src.match(/require\(['"]([^'"]+)['"]\)/g) || []).every((r) => /\.\/(resumeRules|roleKits|skillTaxonomy|plausibility)['"]/.test(r)), (src.match(/require\(['"]([^'"]+)['"]\)/g) || []).join(" "));
  check(`utils/${f} uses no regex lookbehind or \\p{} (older phone JS engines)`, !/\(\?<[=!]|\\p\{/.test(src));
}

console.log("-- resumeStrengthV3: V2's shape");
const before = Q.resumeStrengthV3(fixture.before(), null, {});
const v2 = resumeStrengthV2(fixture.before(), null);
check("same top-level keys as V2 (score, label, sections, gaps, suggestions, page) plus version 3", ["score", "label", "sections", "gaps", "suggestions", "page"].every((k) => k in before && k in v2) && before.version === 3);
check("sections are the 5 V3 parts (25 / 30 / 15 / 20 / 10)", before.sections.map((s) => `${s.key}:${s.points}`).join(",") === "fit:25,lines:30,language:15,completeness:20,page:10");
check("the score and label are resumeQualityV3's", before.score === Q.resumeQualityV3(fixture.before(), { pageGot: 0 }).score && before.label === "weak", before.score);
check("every gap has V2's fields (key, section, stepKey, required, text, why, example)", [...before.gaps, ...before.suggestions].every((g) => g.key && g.section && "stepKey" in g && typeof g.required === "boolean" && typeof g.text === "string" && "why" in g && g.example && "fresher" in g.example));
check("the owner's fresher case: required = page, the empty project, \"by 1\"", keys(before) === "empty_entry,nonsense_metric,page_unmeasured", keys(before));
check("spelling and the unverified claim are advice, not minimums", before.suggestions.some((g) => g.key === "spelling") && before.suggestions.some((g) => g.key === "unverified_claim") && !before.gaps.some((g) => g.key === "spelling"));
const after = Q.resumeStrengthV3(fixture.after(), { fill: 0.9, pages: 1 }, {});
check("after the fixes, with a full page: no required gap, strong", after.gaps.length === 0 && after.label === "strong" && after.score >= 85, `${after.score} ${keys(after)}`);
check("the recruiter flags come with it (top 3)", Array.isArray(before.recruiterFlags) && before.recruiterFlags.length === 3);
check("the AI spelling list is used (a new misspelling becomes advice)", Q.resumeStrengthV3(fixture.after(), { fill: 0.9, pages: 1 }, { spelling: [{ word: "Designed", suggestion: "Designed" }, { word: "Instagram", suggestion: "Instagramm" }] }).suggestions.some((g) => g.key === "spelling"));

console.log("-- the minimums");
const solidProject = (name) => ({ _id: id(), name, description: "Designed 6 Instagram posts in Canva for the society page", technologies: ["Canva"] });
const solidActivity = () => ({ _id: id(), role: "Volunteer", organisation: "Edhi", bullets: ["Organised a clothes drive for 40 families"] });
let r = base(); r.projects = [solidProject("Posts"), solidProject("Campaign")];
let rep = Q.resumeStrengthV3(r, { fill: 0.9, pages: 1 });
check("fresher, contact, education, target, 2 solid projects, full page: nothing required", rep.gaps.length === 0, keys(rep));
r = base(); r.projects = [solidProject("Posts")];
rep = Q.resumeStrengthV3(r, { fill: 0.9, pages: 1 });
check("1 solid entry: 1 more entry needed", rep.gaps.length === 1 && rep.gaps[0].key === "projects" && rep.gaps[0].need === 1, rep.gaps);
r.activities = [solidActivity()];
check("a solid society or volunteer role counts as the second entry", Q.resumeStrengthV3(r, { fill: 0.9, pages: 1 }).gaps.length === 0);
r = base(); r.activities = [solidActivity(), solidActivity()];
rep = Q.resumeStrengthV3(r, { fill: 0.9, pages: 1 });
check("2 solid activities but no project: a project is needed", keys(rep) === "projects" && /project/.test(rep.gaps[0].text), rep.gaps);
r.settings.waived = ["projects"];
check("…unless \"I don't have a project\" was chosen (then a role or activity counts)", Q.resumeStrengthV3(r, { fill: 0.9, pages: 1 }).gaps.length === 0);
r = base(); r.projects = [solidProject("Posts"), { _id: id(), name: "Group work", description: "The team worked on this project" }];
rep = Q.resumeStrengthV3(r, { fill: 0.9, pages: 1 });
check("a project without a line on what they did doesn't count; its fix is offered", rep.gaps.some((g) => g.key === "projects") && rep.gaps.some((g) => g.key === "project_detail" && g.entry === "Group work"), keys(rep));
r = base(); delete r.targetJob;
check("no target role: required", Q.resumeStrengthV3({ ...r, projects: [solidProject("A"), solidProject("B")] }, { fill: 0.9, pages: 1 }).gaps.map((g) => g.key).join() === "target");
r = base(); r.personalInfo.phone = ""; r.projects = [solidProject("A"), solidProject("B")];
check("contact details are required (V2's items)", keys(Q.resumeStrengthV3(r, { fill: 0.9, pages: 1 })) === "phone");
r = base(); r.education = []; r.projects = [solidProject("A"), solidProject("B")];
check("education is required", keys(Q.resumeStrengthV3(r, { fill: 0.9, pages: 1 })) === "education");
r = base(); r.projects = [solidProject("A"), solidProject("B")];
check("the page as in V2: not measured → required", keys(Q.resumeStrengthV3(r, null)) === "page_unmeasured");
check("…two pages → required", keys(Q.resumeStrengthV3(r, { fill: 1.4, pages: 2 })) === "page_over");
const emptyId = id();
r.projects.push({ _id: emptyId, name: "Project 3", description: "" });
rep = Q.resumeStrengthV3(r, { fill: 0.9, pages: 1 });
const empty = rep.gaps.find((g) => g.key === "empty_entry");
check("an empty entry is required, and offers one-tap remove { field, entryId }", !!empty && empty.removable === true && empty.remove && empty.remove.field === "projects" && empty.remove.entryId === emptyId, empty);
r.projects.pop(); r.volunteering = [{ _id: emptyId, role: "Helper", organisation: "NGO", bullets: [] }];
const ev = Q.resumeStrengthV3(r, { fill: 0.9, pages: 1 }).gaps.find((g) => g.key === "empty_entry");
check("…for volunteering the field is volunteering", ev && ev.remove.field === "volunteering", ev);
r = base(); r.projects = [solidProject("A"), { _id: id(), name: "B", description: "Made posts in Canva and grew user base by 1" }];
rep = Q.resumeStrengthV3(r, { fill: 0.9, pages: 1 });
check("a nonsense number is required (fix: remove it or give the real figure)", rep.gaps.some((g) => g.key === "nonsense_metric" && g.phrase === "grew user base by 1"), keys(rep));
const exp = base(); exp.settings.track = "experienced"; exp.targetJob = { jobTitle: "backend engineer" };
exp.workExperience = [{ _id: id(), position: "Developer", company: "Sample Co", startDate: new Date("2024-01-01"), current: true, achievements: ["Built the refunds API in Node.js"] }];
rep = Q.resumeStrengthV3(exp, { fill: 0.9, pages: 1 });
check("experienced: a role with 1 line → add 1 more line", keys(rep) === "experience_bullets" && rep.gaps[0].need === 1, keys(rep));
exp.workExperience[0].achievements.push("Wrote tests for the payment service");
check("…with 2 lines: met", Q.resumeStrengthV3(exp, { fill: 0.9, pages: 1 }).gaps.length === 0, keys(Q.resumeStrengthV3(exp, { fill: 0.9, pages: 1 })));
exp.workExperience = [];
check("experienced with no role: add one", keys(Q.resumeStrengthV3(exp, { fill: 0.9, pages: 1 })) === "experience");

console.log("-- per step, and the spelling text");
r = base(); r.personalInfo.email = ""; r.projects = [solidProject("A")];
check("gapsForV3: personal → email; projects → the entry count; skills → none", Q.gapsForV3(r, "personal", { fill: 0.9, pages: 1 }).map((g) => g.key).join() === "email" && Q.gapsForV3(r, "projects", { fill: 0.9, pages: 1 }).map((g) => g.key).join() === "projects" && Q.gapsForV3(r, "skills", { fill: 0.9, pages: 1 }).length === 0);
const t1 = Q.spellingText(fixture.before());
check("spellingText: the same text every time, with the summary, titles, lines and education", t1 === Q.spellingText(JSON.parse(JSON.stringify(fixture.before()))) && /toper/.test(t1) && /Food delivery app/.test(t1) && t1.length <= 6000);
check("…and a changed line changes it", Q.spellingText(fixture.after()) !== t1);

console.log("-- 11 role kits");
check("11 kits, in match order: the specific ones first", KITS.map((k) => k.key).join(",") === "writing,acct,data,support,teach,smm,biz,swe,design,hr,sales", KITS.map((k) => k.key).join(","));
for (const k of KITS) check(`${k.key}: 3 joggers with a valid section, ≥ 6 core skills from the skill list, keywords, 2 examples, a project hint`, k.joggers.length === 3 && k.joggers.every((j) => j.q && ["projects", "experience", "activities", "certifications"].includes(j.section)) && k.core.length >= 6 && k.core.every((s) => tax.skillByName(s)) && k.keywords instanceof RegExp && k.examples.length === 2 && !!k.projectHint && !!k.label, k.core.filter((s) => !tax.skillByName(s)));
const ROLES = {
  "content writer": "writing", "copywriter": "writing", "blog writer intern": "writing", "content creator": "smm", "social media marketing intern": "smm",
  "accountant": "acct", "audit trainee": "acct", "finance intern": "acct", "financial analyst": "acct", "tax associate": "acct", "investment banking analyst": "acct",
  "business analyst": "biz", "operations intern": "biz", "management trainee": "biz", "data analyst": "data", "data entry operator": "data", "business intelligence intern": "data",
  "customer support representative": "support", "customer service officer": "support", "call center agent": "support", "sales executive": "sales", "retail associate": "sales",
  "maths tutor": "teach", "teacher": "teach", "corporate trainer": "teach", "hr intern": "hr", "training coordinator": "hr", "software engineer": "swe", "ui designer": "design",
};
const wrong = Object.entries(ROLES).filter(([role, key]) => (kitFor(role) || {}).key !== key).map(([role, key]) => `${role} → ${(kitFor(role) || {}).key} (want ${key})`);
check("target roles go to the right kit (finance roles to accounting, business roles stay business)", wrong.length === 0, wrong.join("; "));
check("a role we have no kit for → null (generic questions)", kitFor("doctor") === null && kitFor("") === null);
const SAMPLE = {
  writing: ["content writer", "Wrote 6 blog posts on study tips for the society website and edited the newsletter"],
  acct: ["accounting intern", "Recorded daily sales and expenses in Excel for the family shop and reconciled the ledger weekly"],
  data: ["data analyst intern", "Cleaned 300 survey responses in Excel and built a Power BI dashboard of the results"],
  support: ["customer support representative", "Answered customer questions and resolved complaints on the shop's phone line"],
  teach: ["maths tutor", "Tutored 3 O level students in maths and prepared weekly worksheets"],
};
for (const [key, [role, line]] of Object.entries(SAMPLE)) {
  const rr = base(); rr.targetJob = { jobTitle: role }; rr.projects = [{ _id: id(), name: "Work", description: line }];
  const fit = Q.resumeQualityV3(rr, { pageGot: 0 });
  check(`${key}: an entry of that kind reads as a fit (no low-fit flag)`, kitFor(role).key === key && !Q.resumeQualityV3(rr, { pageGot: 0 }).allFlags.some((f) => f.code === "low_fit") && fit.parts.fit >= 10, fit.parts);
}

console.log(`\n${pass}/${pass + fails} passed`);
process.exit(fails ? 1 : 0);
