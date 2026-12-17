// utils/resumeQualityV3.js — resume coach v3 (flag resumeCoachV3): "resume quality" as a recruiter reads it.
// Shared by the server and the app byte for byte (server: utils/resumeQualityV3.js, app: app/src/utils/resumeQualityV3.js,
// with its helpers utils/roleKits.js, utils/skillTaxonomy.js and utils/plausibility.js; tests check they are identical).
// resumeStrengthV2 (utils/resumeRules.js) stays exactly as it is for the flag off, older clients and resume.strength.
//   resumeQualityV3(resume, { pageGot, spelling }) → { score, label, parts, caps, recruiterFlags, counts }
//     pageGot: the page part from resumeStrengthV2's measured page (0..10), or 0 when not measured
//     spelling: extra misspellings found by the cached AI check [{ word, suggestion }] (optional; the offline list and
//               the skill list are always checked)
//   Parts (100): fit to target 25 · line quality 30 · language 15 · completeness 20 · page 10
//   Caps: a spelling error, a nonsense metric or an empty entry → at most 60; no line saying what the student
//         personally did → at most 50
//   recruiterFlags: the top 3 issues, most serious first: { code, section, entryId, text, fix } (allFlags: every one, for
//   the chat's review; not sent to the app)
//   resumeStrengthV3(resume, page?, { spelling }) → the V3 score in resumeStrengthV2's shape, so the builder ring, the
//     missing list and the gate use it unchanged: { version: 3, score, label, sections (the 5 parts), gaps (required:
//     the minimums), suggestions (advice: the other recruiter flags), page, parts, caps, recruiterFlags, counts }.
//     Minimums (owner, 13 Dec): contact details; education (degree + institute); a target role; fresher: 2 solid
//     entries (a line saying what the student did), at least 1 a project unless "I don't have a project" was chosen
//     (then a role or activity counts); experienced: 1 role with 2 lines (or the fresher alternative when waived); no
//     empty entry (it carries remove: { field, entryId } for the one-tap "remove this empty entry"); no nonsense number;
//     the page as in V2 (measured, one page, full enough).
//   gapsForV3(resume, stepKey, page?, opts?) → the required V3 gaps of one builder step
//   spellingText(resume) → the text the AI spelling check reads (the same text everywhere, so one cached result)
'use strict';
const { linesOf, strongLine, projectContributionIn, trackOf, fullName, VERBS, resumeStrengthV2, STEP, ALTERNATIVES } = require('./resumeRules');
const { kitFor } = require('./roleKits');
const { matchSkill, misspellingsIn, toolsIn, skillByName } = require('./skillTaxonomy');
const { nonsenseMetric, unverifiedClaim, teamOnly } = require('./plausibility');

const str = (v) => (typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim());
const list = (v) => (Array.isArray(v) ? v : []);
const VERB = new Set(VERBS);
const VAGUE = /\b(hard[- ]?working|team player|passionate|go-getter|self-motivated|detail[- ]oriented|quick learner|dynamic|results?[- ](?:oriented|driven))\b/i;
const FIRST_PERSON = /(^|[^a-z])(i|me|my|mine)([^a-z]|$)/i;
const PRESENT_FIRST = /^(manage|lead|build|create|organise|organize|design|develop|handle|run|write|plan|help)\b/i;

function targetRoleOf(r) { return str((r.targetJob && r.targetJob.jobTitle) || (list(r.targetJobs)[0] || {}).jobTitle || (r.personalInfo || {}).title); }

// every entry with its lines: projects, roles, activities (volunteering counts as an activity)
function entriesOf(r) {
  const out = [];
  list(r.projects).forEach((p) => out.push({ section: 'projects', field: 'projects', id: p && p._id ? String(p._id) : null, title: str(p && p.name), lines: linesOf(p, 'bullets'), tools: list(p && p.technologies).map(str), entry: p || {} }));
  list(r.workExperience).forEach((w) => out.push({ section: 'experience', field: 'workExperience', id: w && w._id ? String(w._id) : null, title: [str(w && w.position), str(w && w.company)].filter(Boolean).join(' at '), lines: linesOf(w, 'achievements'), tools: [], current: !!(w && w.current), entry: w || {} }));
  [['activities', list(r.activities)], ['volunteering', list(r.volunteering)]].forEach(([field, xs]) => xs.forEach((a) => out.push({ section: 'activities', field, id: a && a._id ? String(a._id) : null, title: [str(a && a.role), str(a && a.organisation)].filter(Boolean).join(', '), lines: linesOf(a, 'bullets'), tools: [], current: !!(a && a.current), entry: a || {} })));
  return out;
}
const isEmptyEntry = (e) => e.lines.length === 0;
const contributionLine = (l) => (projectContributionIn(l) || VERB.has((str(l).match(/^[A-Za-z-]+/) || [''])[0].toLowerCase()) || /^made\s+\S+\s+\S+/i.test(str(l))) && !teamOnly(l);

// a "solid" entry: at least one line that says what the student did (discovery asks more joggers below 2)
function solidCount(r) { return entriesOf(r).filter((e) => e.lines.some(contributionLine)).length; }

function lineScore(l, section) {
  const verb = strongLine(l) ? 1 : 0;
  const own = contributionLine(l) ? 1 : 0;
  const specific = toolsIn(l).length || str(l).split(/\s+/).length >= 6 ? 1 : 0;
  const metric = nonsenseMetric(l) || (section === 'projects' && unverifiedClaim(l)) ? 0 : 1;
  return 0.25 * verb + 0.35 * own + 0.2 * specific + 0.2 * metric;
}

function resumeQualityV3(resume, opts) {
  const r = resume || {};
  const o = opts || {};
  const pi = r.personalInfo || {};
  const fresher = trackOf(r) === 'fresher';
  const role = targetRoleOf(r);
  const kit = kitFor(role);
  const entries = entriesOf(r);
  const filled = entries.filter((e) => !isEmptyEntry(e));
  const allLines = filled.flatMap((e) => e.lines.map((l) => ({ l, e })));
  const summary = str(r.professionalSummary && r.professionalSummary.summary);
  const skills = list(r.skills).map((s) => (typeof s === 'string' ? { name: s, group: '' } : { name: str(s && s.name), group: str(s && s.group) })).filter((s) => s.name);
  const entryText = filled.map((e) => [e.title, e.tools.join(' '), e.lines.join(' ')].join(' ')).join('\n');
  const flags = [];
  const flag = (sev, code, section, entryId, text, fix) => flags.push({ sev, code, section, entryId: entryId || null, text, fix });

  // ---- fit to target: 25
  let fit = 0;
  if (role) fit += 3; else flag(60, 'no_target', 'target', null, 'no target role: a recruiter can\'t tell what you\'re applying for', 'pick the job you want, e.g. "social media marketing intern"');
  if (kit) {
    const evidenced = kit.core.filter((name) => {
      const s = skillByName(name);
      const keys = [name, ...(s ? s.aliases : [])].map((k) => k.toLowerCase());
      return keys.some((k) => entryText.toLowerCase().includes(k));
    }).length;
    fit += 10 * Math.min(1, evidenced / 3);
    const relevant = filled.filter((e) => kit.keywords.test([e.title, e.tools.join(' '), e.lines.join(' ')].join(' '))).length;
    fit += filled.length ? 8 * (relevant / filled.length) : 0;
    if (filled.length && relevant / filled.length < 0.5) flag(45, 'low_fit', 'projects', null, `most entries don't show ${kit.label} work`, `add or reword an entry to show ${kit.projectHint}`);
  } else if (role) {
    const words = role.toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 3);
    fit += words.some((w) => entryText.toLowerCase().includes(w)) ? 12 : 4;
  }
  const roleWords = role.toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 3);
  if (summary && roleWords.some((w) => summary.toLowerCase().includes(w))) fit += 2;
  if (summary && (kit ? kit.keywords.test(summary) : filled.some((e) => e.title && summary.toLowerCase().includes(e.title.toLowerCase())))) fit += 2;

  // ---- line quality: 30
  const lq = allLines.length ? 30 * (allLines.reduce((a, x) => a + lineScore(x.l, x.e.section), 0) / allLines.length) : 0;
  const nonsense = allLines.map((x) => ({ x, p: nonsenseMetric(x.l) })).filter((y) => y.p);
  nonsense.slice(0, 1).forEach(({ x, p }) => flag(90, 'nonsense_metric', x.e.section, x.e.id, `"${p}" in ${x.e.title || 'an entry'} reads as a typo or a joke to a recruiter`, 'remove the number, or give the real figure and how you know it'));
  const unverified = allLines.filter((x) => x.e.section === 'projects' && !nonsenseMetric(x.l) && unverifiedClaim(x.l));
  unverified.slice(0, 1).forEach((x) => flag(70, 'unverified_claim', 'projects', x.e.id, `"${unverifiedClaim(x.l)}" in ${x.e.title || 'a project'}: a recruiter will ask how you know`, 'say it was a goal or a demo, or how you measured it; otherwise leave it out'));
  const weak = allLines.filter((x) => !strongLine(x.l));
  if (allLines.length && weak.length / allLines.length > 0.5) flag(50, 'weak_lines', weak[0].e.section, weak[0].e.id, `${weak.length} of ${allLines.length} lines don't start with what you did`, 'start each line with a verb: designed, wrote, organised, built');

  // ---- language: 15
  const texts = [summary, ...allLines.map((x) => x.l), ...list(r.education).map((e) => [str(e && e.description), str(e && e.degree)].join(' ')), ...filled.map((e) => e.title)];
  const spell = new Map();
  for (const t of texts) for (const m of misspellingsIn(t)) spell.set(m.word.toLowerCase(), m);
  for (const s of skills) {
    const m = matchSkill(s.name);
    if (m.kind === 'close' && m.skill.name.toLowerCase() !== s.name.toLowerCase() && !m.skill.aliases.some((a) => a.toLowerCase() === s.name.toLowerCase())) spell.set(s.name.toLowerCase(), { word: s.name, suggestion: m.skill.name });
    else if (m.kind === 'none' && /^[A-Za-z]{5,}$/.test(s.name) && !/^[A-Z]{2,}$/.test(s.name)) spell.set(s.name.toLowerCase(), { word: s.name, suggestion: '' });
  }
  for (const m of list(o.spelling)) if (m && m.word) spell.set(String(m.word).toLowerCase(), m);
  const firstPerson = allLines.filter((x) => FIRST_PERSON.test(x.l)).length + (FIRST_PERSON.test(summary) ? 1 : 0);
  const vague = texts.filter((t) => VAGUE.test(t)).length;
  const tense = allLines.filter((x) => !x.e.current && PRESENT_FIRST.test(x.l)).length;
  const lang = Math.max(0, 15 - 5 * spell.size - 2 * firstPerson - 2 * vague - 1 * tense);
  if (spell.size) {
    const words = [...spell.values()].slice(0, 3);
    flag(80, 'spelling', 'language', null, `spelling: ${words.map((m) => `"${m.word}"`).join(', ')}`, words.map((m) => (m.suggestion ? `${m.word} → ${m.suggestion}` : `check "${m.word}"`)).join('; '));
  }
  if (firstPerson) flag(40, 'first_person', 'language', null, 'lines written with "I" or "my"', 'start with the verb instead: "Designed…", not "I designed…"');
  if (vague) flag(35, 'vague', 'language', null, 'words like "hard-working" say little on their own', 'show it with something you did instead');

  // ---- completeness: 20
  let comp = 0;
  comp += 1.25 * [!!fullName(r), !!str(pi.email), !!str(pi.phone), !!(str(pi.city) || str(pi.location))].filter(Boolean).length;
  const edu = list(r.education).filter((e) => e && (str(e.institution) || str(e.degree)));
  if (edu.length && edu.every((e) => str(e.institution) && (str(e.degree) || str(e.fieldOfStudy)))) comp += 3;
  if (edu.length && edu.every((e) => e.startDate || e.endDate || e.current)) comp += 2;
  const lined = fresher ? filled.filter((e) => e.section === 'projects').length : filled.filter((e) => e.section === 'experience' && e.lines.length >= 2).length;
  comp += fresher ? (lined >= 2 ? 5 : lined === 1 ? 2.5 : 0) : (lined >= 1 ? 5 : 0);
  if (skills.length >= 6) comp += 2;
  if (new Set(skills.map((s) => s.group).filter(Boolean)).size >= 2) comp += 1;
  if (summary.length >= 120) comp += 2; else flag(30, 'no_summary', 'summary', null, summary ? 'the summary is shorter than 2 lines' : 'no summary', 'write 2–3 lines about your degree, your best evidence and the role you want');

  const empty = entries.filter(isEmptyEntry);
  empty.slice(0, 1).forEach((e) => flag(85, 'empty_entry', e.section, e.id, `${e.title ? `"${e.title}"` : `a ${e.section === 'projects' ? 'project' : 'entry'}`} has nothing in it`, 'add 1–2 lines on what you did, or remove it'));
  const anyOwn = allLines.some((x) => contributionLine(x.l));
  if (!anyOwn) flag(75, 'no_contribution', filled[0] ? filled[0].section : 'projects', filled[0] ? filled[0].id : null, 'no line says what you personally did', 'for each project, say what you made, wrote or organised yourself');

  // ---- page: 10
  const page = Math.max(0, Math.min(10, Number(o.pageGot) || 0));

  const parts = { fit: round(fit), lines: round(lq), language: round(lang), completeness: round(comp), page: round(page) };
  let score = Math.round(parts.fit + parts.lines + parts.language + parts.completeness + parts.page);
  const caps = [];
  if (spell.size || nonsense.length || empty.length) { caps.push({ code: spell.size ? 'spelling' : nonsense.length ? 'nonsense_metric' : 'empty_entry', max: 60 }); score = Math.min(score, 60); }
  if (!anyOwn) { caps.push({ code: 'no_contribution', max: 50 }); score = Math.min(score, 50); }
  score = Math.max(0, Math.min(100, score));
  const allFlags = flags.sort((a, b) => b.sev - a.sev).map(({ sev, ...f }) => f);
  const recruiterFlags = allFlags.slice(0, 3);
  return {
    score, label: score >= 85 ? 'strong' : score >= 70 ? 'good' : score >= 50 ? 'needs work' : 'weak',
    parts, caps, recruiterFlags, allFlags,
    counts: { spelling: spell.size, nonsense: nonsense.length, empty: empty.length, unverified: unverified.length, lines: allLines.length },
  };
}
const round = (n) => Math.round(n * 10) / 10;

// ---------- shared by the chat, /quality and the builder ----------
// the text the AI spelling check reads: the summary, every entry's title and lines, the education lines (one line each)
function spellingText(resume) {
  const r = resume || {};
  const parts = [str(r.professionalSummary && r.professionalSummary.summary)];
  entriesOf(r).forEach((e) => { parts.push(e.title); e.lines.forEach((l) => parts.push(l)); });
  list(r.education).forEach((e) => { parts.push(str(e && e.degree)); parts.push(str(e && e.description)); });
  return parts.map((x) => str(x).replace(/\s+/g, ' ')).filter(Boolean).join('\n').slice(0, 6000);
}

// ---------- the V3 score in V2's shape (the builder ring, the missing list, the gate) ----------
const waivedKey = (r, key) => list(r && r.settings && r.settings.waived).indexOf(key) >= 0;
const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);
const GAP_TEXT_V3 = {
  target: { why: 'a recruiter reads every line against the job you want; without one nothing reads as relevant.', fresher: 'Social media marketing intern', experienced: 'Backend engineer' },
  projects: { why: 'a solid entry says what you made, wrote or organised yourself; that is what a recruiter shortlists on.', fresher: 'Designed 12 Instagram posts in Canva for the Business Society\'s orientation week', experienced: 'Built the refunds screen of the payments app in React' },
  project_detail: { why: 'a project only counts when one line says what you personally did.', fresher: 'Wrote the survey and analysed 40 responses in Excel', experienced: 'Wrote the API for order tracking' },
  experience: { why: 'experienced resumes are read for what you did at work.', fresher: 'Tutor (part-time): taught O level maths to 3 students', experienced: 'Backend Engineer, Sample Payments, Jul 2024 – Present' },
  experience_bullets: { why: '2–4 lines per role show what you did; one line looks thin.', fresher: 'Taught O level maths to 3 students and prepared weekly tests', experienced: 'Built the refunds service used by 40 merchants' },
  empty_entry: { why: 'an empty entry looks unfinished to a recruiter: fill it or remove it.', fresher: 'Made posters in Canva for the society\'s charity drive', experienced: 'Maintained the billing service' },
  nonsense_metric: { why: 'a number that can\'t be true (or "by 1") makes a recruiter doubt the rest.', fresher: 'Posted 3 times a week on the society page', experienced: 'Cut page load time from 3 s to 1 s' },
};
function resumeStrengthV3(resume, page, opts) {
  const r = resume || {};
  const o = opts || {};
  const v2 = resumeStrengthV2(r, page);
  const pageSec = v2.sections.find((s) => s.key === 'page') || { got: 0, points: 10, ok: false };
  const q = resumeQualityV3(r, { pageGot: pageSec.got, spelling: o.spelling });
  const fresher = trackOf(r) === 'fresher';
  const gaps = [];
  const suggestions = [];
  function gap(key, section, required, text, extra) {
    const tx = GAP_TEXT_V3[key] || {};
    const g = { key: key, section: section, step: STEP[section] || null, stepKey: section, required: !!required, text: text, why: tx.why || '', example: { fresher: tx.fresher || '', experienced: tx.experienced || '' }, waivable: !!ALTERNATIVES[key], v3: true };
    if (g.waivable) g.alternative = ALTERNATIVES[key];
    if (extra) for (const k in extra) g[k] = extra[k];
    (required ? gaps : suggestions).push(g);
    return g;
  }
  // contact details, education and the page: V2's own items (same keys, texts and examples)
  const KEEP = ['name', 'email', 'phone', 'city', 'education', 'education_degree', 'page_unmeasured', 'page_over', 'page_fill'];
  v2.gaps.filter((g) => KEEP.indexOf(g.key) >= 0).forEach((g) => gaps.push(g));
  v2.suggestions.filter((g) => ['linkedin', 'education_grade', 'extras', 'activities'].indexOf(g.key) >= 0).forEach((g) => suggestions.push(g));
  if (!targetRoleOf(r)) gap('target', 'summary', true, 'pick the job you want (e.g. "marketing intern")');

  const es = entriesOf(r);
  const solid = es.filter((e) => e.lines.some(contributionLine));
  if (fresher) {
    const waivedP = waivedKey(r, 'projects');
    const needCount = Math.max(0, 2 - solid.length);
    const needProject = !waivedP && !solid.some((e) => e.section === 'projects');
    const need = Math.max(needCount, needProject ? 1 : 0);
    if (need) {
      // fix/coach-v3-flow: the missing items in plain words (an entry is a project, a job or a society / volunteer role)
      const text = needProject
        ? (need === 1 ? 'add a project with a line on what you made or did' : 'add a project and one more project, job or society role, each with a line on what you did')
        : (need === 1 ? 'add one more project, job or society role with a line on what you did' : 'add two of these, each with a line on what you did: a project, a job or a society role');
      gap('projects', 'projects', true, text, { need: need });
      // a project that is there but doesn't say what they did can count once it does: offer that too
      es.filter((e) => e.section === 'projects' && e.lines.length && !e.lines.some(contributionLine)).forEach((e) => {
        gap('project_detail', 'projects', true, 'explain what you personally made, researched or tested for "' + (e.title || 'your project') + '"', { entry: e.title, entryId: e.id || undefined, short: 'explain what you personally made, researched or tested' });
      });
    }
  } else {
    const roles = es.filter((e) => e.section === 'experience');
    const met = roles.some((e) => e.lines.length >= 2) || (waivedKey(r, 'experience') && solid.length >= 1);
    if (!met) {
      const w = roles.filter((e) => e.lines.length > 0)[0];
      if (w) gap('experience_bullets', 'experience', true, 'add ' + plural(2 - w.lines.length, 'more line', 'more lines') + ' to ' + (w.title || 'your role'), { need: 2 - w.lines.length, entry: w.title, entryId: w.id || undefined, short: 'add ' + plural(2 - w.lines.length, 'more line', 'more lines') });
      else gap('experience', 'experience', true, waivedKey(r, 'experience') ? 'add ' + ALTERNATIVES.experience : roles.length ? 'add 2 lines on what you did to one of your roles' : 'add an internship, job or volunteer role');
    }
  }
  // never blocks for long: each empty entry offers "remove this empty entry" (remove: the entry to delete)
  es.filter(isEmptyEntry).forEach((e) => {
    const name = e.title ? '"' + e.title + '"' : 'an empty ' + (e.section === 'projects' ? 'project' : e.section === 'experience' ? 'role' : 'activity');
    gap('empty_entry', e.section, true, name + ' has nothing in it: add 1–2 lines on what you did, or remove it', { entry: e.title, entryId: e.id || undefined, short: 'add 1–2 lines, or remove it', removable: !!e.id, remove: e.id ? { field: e.field, entryId: e.id } : undefined });
  });
  es.forEach((e) => {
    const hit = e.lines.map(nonsenseMetric).filter(Boolean)[0];
    if (hit) gap('nonsense_metric', e.section, true, '"' + hit + '" in ' + (e.title || 'an entry') + ' reads as a typo or a joke: remove the number, or give the real figure', { entry: e.title, entryId: e.id || undefined, phrase: hit, short: 'remove "' + hit + '" or give the real figure' });
  });
  // the other recruiter flags: advice, most serious first (the minimums above already cover these codes)
  const COVERED = ['empty_entry', 'nonsense_metric', 'no_target'];
  q.allFlags.filter((f) => COVERED.indexOf(f.code) < 0).forEach((f) => {
    const section = f.section === 'target' ? 'summary' : f.section || 'language';
    gap(f.code, section, false, f.text, { why: f.fix || '', entryId: f.entryId || undefined, recruiter: true });
  });

  const parts = q.parts;
  const sections = [
    { key: 'fit', label: 'fit to the job', points: 25, got: parts.fit, ok: parts.fit >= 20, optional: false },
    { key: 'lines', label: 'line quality', points: 30, got: parts.lines, ok: parts.lines >= 24, optional: false },
    { key: 'language', label: 'language', points: 15, got: parts.language, ok: parts.language >= 15, optional: false },
    { key: 'completeness', label: 'completeness', points: 20, got: parts.completeness, ok: parts.completeness >= 16, optional: false },
    { key: 'page', label: 'page fill', points: 10, got: parts.page, ok: !!pageSec.ok, optional: false },
  ];
  return { version: 3, score: q.score, label: q.label, sections: sections, gaps: gaps, suggestions: suggestions, page: v2.page, parts: parts, caps: q.caps, recruiterFlags: q.recruiterFlags, counts: q.counts };
}
// the required V3 gaps of one builder step (page gaps belong to the final check), like resumeRules gapsFor
function gapsForV3(resume, stepKey, page, opts) {
  const map = { personal: ['personal'], summary: ['summary'], education: ['education'], experience: ['experience'], projects: ['projects'], skills: ['skills'], activities: ['activities'] };
  const keys = map[stepKey] || [];
  return resumeStrengthV3(resume, page, opts).gaps.filter((x) => keys.indexOf(x.section) >= 0);
}

module.exports = { resumeQualityV3, resumeStrengthV3, gapsForV3, spellingText, entriesOf, solidCount, contributionLine, targetRoleOf };
