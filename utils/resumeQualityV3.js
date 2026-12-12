// utils/resumeQualityV3.js — resume coach v3 (flag resumeCoachV3): "resume quality" as a recruiter reads it.
// Server only. resumeStrengthV2 (utils/resumeRules.js, shared with the app byte for byte) stays exactly as it is for
// older clients and for resume.strength.
//   resumeQualityV3(resume, { pageGot, spelling }) → { score, label, parts, caps, recruiterFlags, counts }
//     pageGot: the page part from resumeStrengthV2's measured page (0..10), or 0 when not measured
//     spelling: extra misspellings found by the cached AI check [{ word, suggestion }] (optional; the offline list and
//               the skill list are always checked)
//   Parts (100): fit to target 25 · line quality 30 · language 15 · completeness 20 · page 10
//   Caps: a spelling error, a nonsense metric or an empty entry → at most 60; no line saying what the student
//         personally did → at most 50
//   recruiterFlags: the top 3 issues, most serious first: { code, section, entryId, text, fix } (allFlags: every one, for
//   the chat's review; not sent to the app)
'use strict';
const { linesOf, strongLine, projectContributionIn, trackOf, fullName, VERBS } = require('./resumeRules');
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
  list(r.projects).forEach((p) => out.push({ section: 'projects', id: p && p._id ? String(p._id) : null, title: str(p && p.name), lines: linesOf(p, 'bullets'), tools: list(p && p.technologies).map(str), entry: p || {} }));
  list(r.workExperience).forEach((w) => out.push({ section: 'experience', id: w && w._id ? String(w._id) : null, title: [str(w && w.position), str(w && w.company)].filter(Boolean).join(' at '), lines: linesOf(w, 'achievements'), tools: [], current: !!(w && w.current), entry: w || {} }));
  list(r.activities).concat(list(r.volunteering)).forEach((a) => out.push({ section: 'activities', id: a && a._id ? String(a._id) : null, title: [str(a && a.role), str(a && a.organisation)].filter(Boolean).join(', '), lines: linesOf(a, 'bullets'), tools: [], current: !!(a && a.current), entry: a || {} }));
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

module.exports = { resumeQualityV3, entriesOf, solidCount, contributionLine, targetRoleOf };
