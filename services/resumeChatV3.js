// services/resumeChatV3.js — resume coach v3 (flag resumeCoachV3; services/resumeChat.js calls in here only when the
// route passes ctx.v3). What changes from the chat interview before it:
//   - discovery: after education, the target role's kit asks 3 memory joggers (utils/roleKits); with fewer than 2 solid
//     entries after them, up to 3 generic fresher joggers (certificate, volunteering, society, family business, freelance)
//   - each entry: what it was → what YOU did → tools → outcome → a challenge when something won't be believed (a tiny or
//     odd number, a speed claim with no test, coding claimed on a non-computing degree) → the coach rewrites it
//     (spelling fixed, professional wording; facts guarded by services/resumeFactGuard) → before/after cards → nothing is
//     saved until the student keeps a line
//   - skills: every name goes through the skill list (utils/skillTaxonomy): exact → its group (hard skills are stored as
//     "technical"); a close spelling → "did you mean …?"; no match → "what is …?" (never added as typed); a skill is added
//     only with evidence in an entry, or when the student says where they used it
//   - the summary is written last, from the kept lines, education, skills and the target role
//   - review: resumeQualityV3's recruiter flags first (each opens the right step on its entry), then the V2 gaps
//   - the coach model (rewrite, summary, probe) is capped per user per day; over the cap: fixed questions, the small model
'use strict';
const { kitFor, GENERIC_JOGGERS } = require('../utils/roleKits');
const { matchSkill, skillByName, toolsIn, misspellingsIn, KNOWN_MISSPELLINGS } = require('../utils/skillTaxonomy');
const { issuesIn, nonsenseMetric, unverifiedClaim, teamOnly, CODING } = require('../utils/plausibility');
const { resumeQualityV3, entriesOf, solidCount, contributionLine, targetRoleOf } = require('../utils/resumeQualityV3');
const { linesOf } = require('../utils/resumeRules');
const coach = () => require('./resumeCoach');
const chat = () => require('./resumeChat');

const str = (v, max = 600) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
const list = (v) => (Array.isArray(v) ? v : []);
const uniq = (xs) => [...new Set(list(xs).filter(Boolean))];
const plainOf = (doc) => JSON.parse(JSON.stringify(doc && doc.toObject ? doc.toObject() : doc));
const userOf = (out) => (out && out.ctx && out.ctx.userId) || null;
const degreeOf = (r) => { const e = list(r.education)[0] || {}; return [str(e.degree), str(e.fieldOfStudy)].filter(Boolean).join(' '); };
const FIELD = { projects: 'projects', experience: 'workExperience', activities: 'activities' };
const TOPIC = { projects: 'projects', workExperience: 'experience', activities: 'activities', volunteering: 'activities' };
const GROUP_LABEL = { tools: 'tools', technical: 'technical', soft: 'soft skills' };

// ---------- the score in chat answers ----------
function pageGot(plain) {
  try {
    const rep = require('../models/Resume').strengthNow(plain);
    const p = (rep.sections || []).find((s) => s.key === 'page');
    return p ? p.got : 0;
  } catch (e) { return 0; }
}
function qualityOf(plain, spelling) {
  const { allFlags, ...q } = resumeQualityV3(plain, { pageGot: pageGot(plain), spelling });
  return q;
}
// round 2: what is stored on resume.quality (nothing reads it yet)
function storedQuality(q) {
  return {
    score: q.score, label: q.label, parts: q.parts, caps: list(q.caps).map((c) => ({ code: c.code, max: c.max })),
    recruiterFlags: list(q.recruiterFlags).map((f) => ({ code: f.code, section: f.section || '', entryId: f.entryId || '', text: f.text || '', fix: f.fix || '' })),
    computedAt: new Date(),
  };
}

// ---------- discovery ----------
function nextJogger(st, resume) {
  const kit = kitFor(targetRoleOf(resume));
  st.disc = st.disc || { k: 0, g: 0 };
  const kj = kit ? kit.joggers : [];
  if (st.disc.k < kj.length) return { ...kj[st.disc.k], kind: 'kit' };
  if (solidCount(resume) < 2 && st.disc.g < 3 && st.disc.g < GENERIC_JOGGERS.length) return { ...GENERIC_JOGGERS[st.disc.g], kind: 'generic' };
  return null;
}
async function joggerAnswer(st, doc, text, original, out, skip, h) {
  const j = st.jogger || {};
  delete st.jogger;
  st.disc = st.disc || { k: 0, g: 0 };
  if (j.kind === 'generic') st.disc.g += 1; else st.disc.k += 1;
  if (skip || !j.section) { st.phase = null; return; }
  const guess = (h.ALT_SECTION.find(([re]) => re.test(text)) || [null, null])[1];
  const section = j.section === 'certifications' ? 'certifications' : guess || j.section;
  st.fromDiscovery = true;
  if (section === 'certifications') {
    Object.assign(st, { topic: 'certifications', phase: 'ask', facts: {}, originals: [], tries: 0 });
    return h.handleAnswer(st, doc, text, original, out);
  }
  Object.assign(st, { topic: section, phase: 'entry', facts: {}, originals: [original], tries: 0, asked: 1, entryId: null, field: null, askedTools: false, askedResult: false, challenged: [] });
  return h.entryAnswer(st, doc, text, original, out, false, h.nameIn(original, text));
}

// ---------- entry questions ----------
const projectFactsV3 = (st) => list(st.facts.did).filter((l) => contributionLine(str(l).replace(/^I\s+(?:personally\s+)?/i, '')) && !teamOnly(l));
function toolsQuestion(resume) {
  const kit = kitFor(targetRoleOf(resume));
  const eg = kit ? kit.core.map((n) => skillByName(n)).filter((s) => s && s.group === 'tools').slice(0, 3).map((s) => s.name) : [];
  return eg.length ? `which tools, apps or software did you use? (e.g. ${eg.join(', ')})` : chat().QUESTIONS.tools;
}
function projectAsk(resume, have) {
  const kit = kitFor(targetRoleOf(resume));
  if (!kit) return `tell me about your ${have ? 'next' : 'best'} project: what was it, and what did you make? e.g. a class assignment or a personal project`;
  // feat/coach-v3-ux: two short lines and an e.g. (the app shows it in grey)
  return `tell me about your ${have ? 'next' : 'best'} project: what was it, and what did you make? e.g. ${kit.projectHint}`;
}
async function ownQuestion(st, resume, out, fixed) {
  if (st.facts.probed) return fixed;
  st.facts.probed = true;
  const p = await coach().probeV3({ issue: 'what the student personally did', entry: [st.facts.name, ...list(st.facts.did)].filter(Boolean).join('. '), targetRole: targetRoleOf(resume) }, { userId: userOf(out) });
  return p ? `${p.question}${p.example ? ` Example: "${p.example}"` : ''}` : fixed;
}
function challengeQuestion(i, degree) {
  if (i.code === 'nonsense_metric') return `"${i.phrase}": what really changed, and how do you know? You can say skip and I'll leave the number out.`;
  if (i.code === 'unverified_claim') return `"${i.phrase}": did that really happen, or was it the goal or a demo? I'll only write what happened. Say skip and I'll leave it out.`;
  return `You study ${degree || 'a non-computing subject'} and mention ${i.tool === 'code' ? 'coding' : i.tool}: did you code it yourself, or did you design, plan or market it? Either is a good bullet.`;
}
const isCoding = (n) => CODING.has(n) || CODING.has((toolsIn(n)[0] || {}).name);
const stripPhrase = (l, phrase) => str(String(l).replace(new RegExp(phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'ig'), ' ').replace(/\s*[,;]\s*(?=[,;]|$)/g, '').replace(/^[,;\s]+|[,;\s]+$/g, ''));

async function challengeAnswer(st, doc, text, original, out, skip, h) {
  const c = st.challenge || {};
  delete st.challenge;
  const e = chat().entryOf(doc, st.field || FIELD[st.topic], st.entryId);
  if (c.code === 'tech_fit') {
    st.askedTools = true; // they've just said what their part was
    const coded = !skip && /\b(?:i\s+(?:coded|wrote|programmed|built|developed)|myself|yes|yeah|haan|ji)\b/i.test(text) && !/\b(?:design|designed|planned|plan|market|marketed|promoted|didn'?t code|did not code|not coded|no)\b/i.test(text);
    if (coded) return;
    st.facts.tools = list(st.facts.tools).filter((x) => !isCoding(x));
    if (e && st.topic === 'projects') e.technologies = list(e.technologies).filter((x) => !isCoding(x));
    if (c.tool && c.tool !== 'code') st.facts.dropClaims = uniq([...list(st.facts.dropClaims), c.tool]);
    st.facts.did = list(st.facts.did).map((l) => toolsIn(l).filter((s) => isCoding(s.name)).reduce((acc, s) => stripPhrase(acc.replace(/\s+(?:in|with|using)\s+(?=$|[,;.])/i, ''), s.name), l)).map((l) => str(l.replace(/\s+(?:in|with|using)\s*$/i, ''))).filter((l) => l.split(/\s+/).length >= 3 && !/\b(coded|programmed)\b/i.test(l));
    if (!skip) {
      const f = await h.pull(['did', 'tools'], 'list what the student personally did, as short phrases in their words, and any tools named.', text, original);
      st.facts.did = uniq([...st.facts.did, ...list(f.did)]);
      const tools = list(f.tools).filter((x) => !isCoding(x));
      st.facts.tools = uniq([...list(st.facts.tools), ...tools]);
      if (e && st.topic === 'projects' && tools.length) e.technologies = uniq([...list(e.technologies), ...tools]);
    }
    return;
  }
  const phrase = str(c.phrase);
  if (phrase) st.facts.dropClaims = uniq([...list(st.facts.dropClaims), phrase]);
  const clean = (l) => { let x = phrase ? stripPhrase(l, phrase) : str(l); const n = nonsenseMetric(x); if (n) x = stripPhrase(x, n); const u = c.code === 'unverified_claim' ? unverifiedClaim(x) : null; if (u) x = stripPhrase(x, u); return x; };
  st.facts.did = list(st.facts.did).map(clean).filter((l) => l.split(/\s+/).length >= 3);
  if (st.facts.result) { st.facts.result = clean(st.facts.result); if (st.facts.result.split(/\s+/).length < 2) st.facts.result = ''; }
  if (!skip) {
    const f = await h.pull(['result'], 'extract what was actually observed, tested, submitted or graded, or a concrete deliverable. Preserve context such as in a demo or test. Leave empty for guesses, targets or unclear numbers.', text, original);
    if (f.result && !nonsenseMetric(f.result) && !unverifiedClaim(f.result)) {
      st.facts.result = f.result;
      const mine = new Set(String(f.result).match(/\d+/g) || []);
      st.facts.dropClaims = list(st.facts.dropClaims).filter((d) => !(String(d).match(/\d+/g) || []).some((n) => mine.has(n)));
    }
  }
}

// facts are in: a challenge if one is still open, else the coach's rewrite (before/after cards; kept by the student)
async function challengeOrRewrite(st, doc, out, did, h) {
  const t = st.topic;
  const plain = plainOf(doc);
  const degree = degreeOf(plain);
  const issues = issuesIn({ degree, texts: [...list(st.facts.did), st.facts.result || ''], tools: list(st.facts.tools), project: t === 'projects' }).filter((i) => !list(st.challenged).includes(i.code))
    .filter((i) => i.code !== 'tech_fit' || degree); // feat/coach-v3-ux: no degree yet (experienced: asked after the job): nothing to check against
  if (issues.length) {
    const i = issues[0];
    st.challenged = [...list(st.challenged), i.code];
    st.challenge = i;
    st.phase = 'challenge';
    out.messages.push(challengeQuestion(i, degree));
    out.waiting = true;
    return;
  }
  const e = h.entryOf(doc, st.field || h.ENTRY[t].field, st.entryId);
  const e0 = list(plain.education)[0] || {};
  const facts = did.length ? did : list(st.facts.did);
  const r = await coach().rewriteV3({
    section: t, role: st.facts.role, organisation: st.facts.organisation, name: st.facts.name, did: facts, tools: list(st.facts.tools),
    outcome: st.facts.result || '', current: !!(e && e.current), targetRole: targetRoleOf(plain), dropClaims: list(st.facts.dropClaims),
    originals: list(st.originals), before: list(st.facts.before).length ? st.facts.before : facts, context: [degree, str(e0.institution)],
  }, { userId: userOf(out) });
  let items = r.suggestions;
  let cards = r.cards;
  if (!items.length) {
    items = fallbackLines(facts, st, plain);
    cards = items.map((after, k) => ({ before: facts[k] || facts[0] || '', after, fixed: [] }));
  }
  if (!items.length) {
    if ((st.tries += 1) > 1) { out.messages.push("i couldn't write lines from that without guessing. you can add them in the builder."); return h.afterEntry(st, doc, out); }
    st.phase = 'did';
    out.messages.push("tell me a bit more about what you did, and i'll write it up.");
    out.waiting = true;
    return;
  }
  st.phase = 'keep';
  out.suggestions = { kind: 'bullets', section: t, field: st.field || h.ENTRY[t].field, entryId: st.entryId, items, cards, replace: st.facts.replace ? true : undefined };
  out.messages.push(st.facts.replace ? "here's that entry rewritten, with your old lines above each new one. keep what's accurate: kept lines replace the old ones." : "here's your entry, rewritten from your answers. your words are above each line: keep what's accurate, or edit it.");
  out.waiting = true;
}
// no coach lines: the student's own facts, spelling fixed, capitalised, each checked
function fallbackLines(facts, st, plain) {
  const { factsOk } = require('./resumeFactGuard');
  return facts.slice(0, 3).map((fact) => {
    let line = str(fact).replace(/^I\s+(?:personally\s+)?/i, '').replace(/[.!?]+$/, '');
    for (const m of misspellingsIn(line)) line = line.replace(new RegExp(`\\b${m.word}\\b`, 'g'), m.suggestion);
    return line ? `${line.charAt(0).toUpperCase()}${line.slice(1)}.` : '';
  }).filter((l) => l && !nonsenseMetric(l) && factsOk(l, { originals: [list(st.originals), facts, KNOWN_MISSPELLINGS_VALUES], facts: [degreeOf(plain)], dropClaims: list(st.facts.dropClaims) }).ok);
}
const KNOWN_MISSPELLINGS_VALUES = Object.values(KNOWN_MISSPELLINGS).join(' ');

// ---------- skills ----------
const SOFT_EVIDENCE = {
  Teamwork: /\b(team|group|together|volunteer\w*|committee|society|club|members?|classmates?)\b/i,
  Communication: /\b(present\w*|speak\w*|spoke|host\w*|debat\w*|wrote|writ\w*|captions?|content|teach\w*|taught|tutor\w*|customers?|posts?)\b/i,
  Leadership: /\b(lead|led|head\w*|president|captain|coordinat\w*|in charge|managed)\b/i,
  Organisation: /\b(organi[sz]\w*|events?|plann\w*|schedul\w*|arrang\w*)\b/i,
  'Problem Solving': /\b(fix\w*|solv\w*|debug\w*|built|design\w*)\b/i,
  'Time Management': /\b(part-time|deadlines?|while studying|freelanc\w*|shifts?)\b/i,
  'Presentation Skills': /\bpresent\w*/i,
  'Public Speaking': /\b(speak\w*|spoke|host\w*|debat\w*|mc)\b/i,
  Creativity: /\b(design\w*|created|reels?|videos?|posters?|content)\b/i,
};
function evidenceText(r) {
  return entriesOf(r).map((e) => [e.title, e.tools.join(' '), e.lines.join(' ')].join(' ')).join('\n');
}
function evidenced(r, name) {
  const s = skillByName(name);
  if (!s) return false;
  const text = evidenceText(r);
  if (s.group === 'soft') return !!(SOFT_EVIDENCE[s.name] && SOFT_EVIDENCE[s.name].test(text));
  const low = text.toLowerCase();
  return [s.name, ...s.aliases].some((k) => k.length > 1 && new RegExp(`(^|[^a-z0-9+#])${k.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9+#])`).test(low));
}
function addSkill(doc, name, replaceTok) {
  const s = skillByName(name);
  if (!s) return;
  doc.skills = list(doc.skills).filter((x) => { const n = str(x && x.name).toLowerCase(); return n !== s.name.toLowerCase() && (!replaceTok || n !== String(replaceTok).toLowerCase()); });
  doc.skills.push({ name: s.name, group: s.stored, level: '' });
}
function skillsCard(doc) {
  const sk = list(doc.skills);
  return { section: 'skills', field: 'skills', entryId: null, title: `${sk.length} skills`, lines: [['technical', 'technical'], ['tools', 'tools'], ['soft', 'soft skills']].map(([g, l]) => { const xs = sk.filter((s) => s.group === g).map((s) => s.name); return xs.length ? `${l}: ${xs.join(', ')}` : ''; }).filter(Boolean) };
}
function headQuestion(h) {
  if (h.ask === 'confirm') return `did you mean "${h.suggest}"? (yes / no)`;
  if (h.ask === 'where') return `where did you use ${h.skill}? one project, role or activity is enough (or say skip).`;
  return `what is "${h.tok}"? say the skill or tool in a few words (e.g. "communication" or "Canva"), or say skip.`;
}
// work through the queue until a question is needed (returns true when one was asked)
function drain(st, doc, out) {
  let added = false;
  while (list(st.skillQ).length) {
    const h = st.skillQ[0];
    if (h.skill) {
      if (h.where || evidenced(plainOf(doc), h.skill)) { addSkill(doc, h.skill, h.existing ? h.tok : null); st.skillQ.shift(); added = true; continue; }
      h.ask = 'where';
    } else {
      const m = matchSkill(h.tok);
      if (m.kind === 'exact') { h.skill = m.skill.name; continue; }
      if (m.kind === 'close') { h.ask = 'confirm'; h.suggest = m.skill.name; } else h.ask = 'unknown';
    }
    if (added) { doc.markModified('skills'); out.cards.push(skillsCard(doc)); }
    st.phase = 'skill_q';
    out.messages.push(headQuestion(h));
    out.waiting = true;
    return true;
  }
  if (added) { doc.markModified('skills'); out.cards.push(skillsCard(doc)); }
  st.phase = null;
  return false;
}
function kitSuggestions(r) {
  const kit = kitFor(targetRoleOf(r));
  if (!kit) return [];
  const have = new Set(list(r.skills).map((s) => str(s && s.name).toLowerCase()));
  return kit.core.filter((n) => !have.has(n.toLowerCase()) && evidenced(r, n)).slice(0, 4);
}
// the skills step (sync, from advance): tidy what's listed, then the queue, the kit's evidenced skills, then "more"
function askSkills(st, resume, out) {
  const sk = list(resume.skills).filter((s) => str(s && s.name));
  if (!st.skillFix) {
    st.skillFix = true;
    const changes = [];
    const queue = [];
    for (const s of sk) {
      const m = matchSkill(s.name);
      if (m.kind === 'exact') { if (m.skill.name !== s.name || m.skill.stored !== s.group) changes.push({ from: s.name, to: m.skill.name, group: m.skill.stored }); }
      else queue.push({ tok: s.name, existing: true });
    }
    st.skillQ = [...queue, ...list(st.skillQ)];
    if (changes.length) {
      st.skillChanges = changes;
      st.phase = 'skill_regroup';
      out.messages.push(`I'd tidy your skills: ${changes.map((c) => (c.from === c.to ? `${c.to} → ${GROUP_LABEL[c.group]}` : `"${c.from}" → ${c.to} (${GROUP_LABEL[c.group]})`)).join(', ')}. OK? (yes / no)`);
      out.waiting = true;
      return true;
    }
  }
  if (list(st.skillQ).length) { const h = st.skillQ[0]; if (!h.ask) { const m = matchSkill(h.tok); h.ask = h.skill ? 'where' : m.kind === 'close' ? 'confirm' : m.kind === 'exact' ? 'where' : 'unknown'; if (m.kind === 'close') h.suggest = m.skill.name; if (m.kind === 'exact') h.skill = m.skill.name; } st.phase = 'skill_q'; out.messages.push(headQuestion(h)); out.waiting = true; return true; }
  if (!st.skillSuggested) {
    st.skillSuggested = true;
    const sug = kitSuggestions(resume);
    if (sug.length) { st.skillSuggest = sug; st.phase = 'skill_suggest'; out.messages.push(`Your entries also show ${sug.join(', ')}. Add ${sug.length === 1 ? 'it' : 'them'} to your skills? (yes / name the ones you want / skip)`); out.waiting = true; return true; }
  }
  if (sk.length < 6 && (st.skillMore || 0) < 2) {
    st.skillMore = (st.skillMore || 0) + 1;
    st.phase = sk.length ? 'more' : 'list';
    out.messages.push(sk.length ? chat().QUESTIONS.skills_more : chat().QUESTIONS.skills);
    out.waiting = true;
    return true;
  }
  return false;
}
const tokensOf = (text) => String(text || '').split(/,|;|\n|\/|\band\b|\baur\b/i).map((x) => str(x, 60).replace(/^(?:and|also|plus)\s+/i, '').replace(/[.!]+$/, '')).filter((x) => x.length > 1 && x.length <= 40).slice(0, 12);
async function skillsAnswer(st, doc, text, original, out, skip) {
  const { YES_RE } = chat();
  const ph = st.phase;
  if (ph === 'skill_regroup') {
    if (YES_RE.test(original) || /^\s*(ok|okay|theek|thik)\b/i.test(original)) {
      for (const c of list(st.skillChanges)) addSkill(doc, c.to, c.from);
      doc.markModified('skills');
      out.cards.push(skillsCard(doc));
    }
    delete st.skillChanges;
    if (!drain(st, doc, out)) st.phase = null;
    return;
  }
  if (ph === 'skill_q') {
    const h = list(st.skillQ)[0];
    if (!h) { st.phase = null; return; }
    if (h.ask === 'confirm') {
      if (YES_RE.test(original)) { h.skill = h.suggest; delete h.ask; } else { h.ask = 'unknown'; out.messages.push(headQuestion(h)); out.waiting = true; return; }
    } else if (h.ask === 'where') {
      if (skip) st.skillQ.shift(); else { h.where = true; delete h.ask; }
    } else {
      if (skip) st.skillQ.shift();
      else {
        const m = tokensOf(text).map(matchSkill).find((x) => x.kind !== 'none') || matchSkill(text);
        if (m.kind === 'none') { out.messages.push(`I don't know "${str(text, 40)}" as a skill, so I'll leave it out.`); st.skillQ.shift(); }
        else { h.skill = m.skill.name; delete h.ask; }
      }
    }
    if (!drain(st, doc, out)) st.phase = null;
    return;
  }
  if (ph === 'skill_suggest') {
    const sug = list(st.skillSuggest);
    delete st.skillSuggest;
    const pick = skip ? [] : YES_RE.test(original) ? sug : sug.filter((n) => tokensOf(text).some((tok) => { const m = matchSkill(tok); return m.kind !== 'none' && m.skill.name === n; }));
    for (const n of pick) addSkill(doc, n);
    if (pick.length) { doc.markModified('skills'); out.cards.push(skillsCard(doc)); }
    st.phase = null;
    return;
  }
  // "list" / "more": each name through the skill list
  if (skip) { st.skillMore = 99; st.phase = null; return; }
  const toks = tokensOf(text);
  if (!toks.length) { out.messages.push('list them with commas, like "Canva, content writing, teamwork"'); out.waiting = true; return; }
  st.skillQ = [...list(st.skillQ), ...toks.map((tok) => ({ tok }))];
  if (!drain(st, doc, out)) st.phase = null;
}

// ---------- the summary, last ----------
async function writeSummaryV3(st, doc, out, role) {
  const r = plainOf(doc);
  const e = list(r.education)[0] || {};
  const kept = [...entriesOf(r).flatMap((x) => x.lines), ...list(st.facts.strengths)].slice(0, 12);
  const s = await coach().summaryV3({ programme: [str(e.degree), str(e.fieldOfStudy)].filter(Boolean).join(', '), university: str(e.institution), targetRole: role, kept, skills: list(r.skills).map((x) => x.name), education: str(e.description), originals: list(st.originals) }, { userId: userOf(out) });
  if (!s.suggestions.length) { out.messages.push("i couldn't write a summary from what we have without guessing. tell me in a line or two what you're good at."); st.phase = 'summary_facts'; out.waiting = true; return; }
  st.phase = 'keep_summary';
  out.suggestions = { kind: 'summary', section: 'summary', field: 'professionalSummary', entryId: null, items: s.suggestions, single: true };
  out.messages.push('last one: your summary, written from the lines you kept. keep the one that sounds like you:');
  out.waiting = true;
}

// ---------- review: the recruiter flags, one at a time ----------
function findEntry(resume, section, id) {
  const fields = section === 'activities' ? ['activities', 'volunteering'] : [FIELD[section]];
  for (const field of fields) {
    const e = list(resume[field]).find((x) => x && String(x._id) === String(id));
    if (e) return { field, e };
  }
  return null;
}
const linesKey = (field) => (field === 'workExperience' ? 'achievements' : field === 'projects' ? 'bullets' : 'bullets');
function reviewFlag(st, resume, out) {
  const { allFlags } = resumeQualityV3(resume, { pageGot: 0 });
  st.flagsDone = list(st.flagsDone);
  for (const fl of allFlags) {
    for (const job of jobsFor(fl, resume)) {
      if (st.flagsDone.includes(job.key)) continue;
      st.flagsDone.push(job.key);
      if (startJob(st, resume, out, job)) return true;
    }
  }
  return false;
}
function jobsFor(fl, resume) {
  const key = (x) => `${fl.code}:${x}`;
  if (fl.code === 'spelling') {
    const jobs = [];
    list(resume.education).forEach((e) => { if (e && misspellingsIn(`${str(e.description)} ${str(e.degree)}`).length) jobs.push({ code: 'rewrite', kind: 'education', id: String(e._id), key: key(`education:${e._id}`) }); });
    entriesOf(resume).forEach((e) => { if (e.id && misspellingsIn([e.title, ...e.lines].join(' ')).length) jobs.push({ code: 'rewrite', section: e.section, id: e.id, key: key(e.id) }); });
    if (list(resume.skills).some((s) => matchSkill(str(s && s.name)).kind !== 'exact')) jobs.push({ code: 'skills', key: key('skills') });
    return jobs;
  }
  if (['weak_lines', 'first_person', 'vague'].includes(fl.code)) {
    const e = entriesOf(resume).find((x) => x.id && (fl.entryId ? x.id === fl.entryId : x.lines.length));
    return e ? [{ code: 'rewrite', section: e.section, id: e.id, key: key(e.id) }] : [];
  }
  return [{ code: fl.code, section: fl.section, id: fl.entryId, key: key(fl.entryId || fl.section) }];
}
function startJob(st, resume, out, job) {
  const base = { focus: true, tries: 0, askedTools: true, askedResult: true, challenged: [] };
  if (job.code === 'nonsense_metric' || job.code === 'unverified_claim') {
    const f = findEntry(resume, job.section, job.id);
    if (!f) return false;
    const lines = linesOf(f.e, linesKey(f.field));
    const phrase = job.code === 'nonsense_metric' ? lines.map(nonsenseMetric).find(Boolean) : lines.map(unverifiedClaim).find(Boolean);
    if (!phrase) return false;
    Object.assign(st, base, { topic: TOPIC[f.field], phase: 'challenge', entryId: job.id, field: f.field, facts: { name: str(f.e.name), organisation: str(f.e.company || f.e.organisation), role: str(f.e.position || f.e.role), did: lines, before: lines, tools: list(f.e.technologies), result: '', replace: true }, originals: lines.slice(), challenged: [job.code], challenge: { code: job.code, phrase } });
    out.messages.push(challengeQuestion({ code: job.code, phrase }, degreeOf(resume)));
    out.waiting = true;
    return true;
  }
  if (job.code === 'empty_entry' || job.code === 'no_contribution') {
    const f = findEntry(resume, job.section, job.id);
    if (!f) return false;
    const lines = linesOf(f.e, linesKey(f.field));
    const name = str(f.e.name || f.e.company || f.e.organisation || f.e.role);
    Object.assign(st, base, { topic: TOPIC[f.field], phase: 'did', entryId: job.id, field: f.field, askedTools: !!list(f.e.technologies).length, askedResult: false, facts: { name, organisation: str(f.e.company || f.e.organisation), role: str(f.e.position || f.e.role), did: [], before: lines, tools: list(f.e.technologies), replace: lines.length ? true : undefined }, originals: [] });
    const q = TOPIC[f.field] === 'projects' ? `For ${name ? `"${name}"` : 'this project'}, ${chat().QUESTIONS.did_project}` : chat().QUESTIONS.did;
    out.messages.push(job.code === 'empty_entry' ? `${name ? `"${name}"` : 'One entry'} is empty on your resume. ${q} Or say skip and remove it in the builder.` : q);
    out.waiting = true;
    return true;
  }
  if (job.code === 'rewrite') {
    Object.assign(st, base, { topic: job.kind === 'education' ? 'education' : job.section, phase: 'rewrite', entryId: job.id, field: job.kind === 'education' ? 'education' : null, facts: {} });
    out.needRewrite = job;
    return true;
  }
  if (job.code === 'skills') {
    Object.assign(st, base, { topic: 'skills', phase: null, facts: {}, skillFix: false, skillSuggested: true, skillMore: 99 });
    return askSkills(st, resume, out);
  }
  if (job.code === 'no_summary') { Object.assign(st, base, { topic: 'summary', phase: 'write', facts: {} }); out.needSummary = true; return true; }
  if (job.code === 'no_target') { Object.assign(st, base, { topic: 'target', phase: 'ask', facts: {} }); out.messages.push(chat().QUESTIONS.target); out.waiting = true; return true; }
  return false;
}
// round 2: a V3 missing item picked in the app ("help me with this") opens the same job the review would
const FOCUS_V3 = new Set(['target', 'empty_entry', 'nonsense_metric', 'spelling', 'weak_lines', 'first_person', 'vague', 'unverified_claim', 'no_contribution', 'no_summary', 'low_fit']);
function focusV3(st, resume, g, out) {
  st.flagsDone = list(st.flagsDone);
  if (g.key === 'low_fit') {
    Object.assign(st, { topic: 'projects', phase: 'entry', facts: {}, originals: [], tries: 0, asked: 1, entryId: null, field: null, focus: true, askedTools: false, askedResult: false, challenged: [] });
    out.messages.push(projectAsk(resume, list(resume.projects).length));
    out.waiting = true;
    return true;
  }
  const code = g.key === 'target' ? 'no_target' : g.key;
  const fl = { code, section: code === 'no_target' ? 'target' : g.section, entryId: g.entryId || null };
  for (const job of jobsFor(fl, resume)) if (startJob(st, resume, out, job)) return true;
  return false;
}

// a rewrite the review asked for: an entry's lines, or an education line, with before/after cards
async function reviewRewrite(st, doc, out, job, h) {
  const plain = plainOf(doc);
  const isEdu = job.kind === 'education';
  const f = isEdu ? { field: 'education', e: list(plain.education).find((x) => String(x._id) === String(job.id)) } : findEntry(plain, job.section, job.id);
  const lines = f && f.e ? (isEdu ? str(f.e.description).split(/\n+/).map((l) => str(l.replace(/^\s*[-•*]\s*/, ''))).filter(Boolean) : linesOf(f.e, linesKey(f.field))) : [];
  const e0 = list(plain.education)[0] || {};
  let r = { suggestions: [], cards: [] };
  if (lines.length) {
    r = await coach().rewriteV3({
      section: isEdu ? 'education' : job.section, name: str(f.e.name), organisation: str(f.e.company || f.e.organisation || f.e.institution), role: str(f.e.position || f.e.role || f.e.degree),
      did: lines, tools: list(f.e.technologies), outcome: '', current: !!f.e.current, targetRole: targetRoleOf(plain), originals: [...lines, str(f.e.degree), str(f.e.institution)], before: lines, context: [degreeOf(plain), str(e0.institution)],
    }, { userId: userOf(out) });
  }
  if (!r.suggestions.length) {
    out.messages.push("I couldn't rewrite that without guessing. You can fix it in the builder.");
    st.focus = true;
    h.nextTopic(st);
    h.advance(st, plain, out);
    return;
  }
  st.field = f.field;
  st.entryId = job.id;
  st.phase = 'keep';
  out.suggestions = { kind: 'bullets', section: isEdu ? 'education' : job.section, field: f.field, entryId: job.id, items: r.suggestions, cards: r.cards, replace: true };
  out.messages.push(isEdu ? 'I fixed the wording of your education line. Your old line is shown above it: keep it if it is accurate.' : 'Here is that entry rewritten, with your old lines above each new one. Keep what is accurate: kept lines replace the old ones.');
  out.waiting = true;
}

module.exports = {
  qualityOf, storedQuality, focusV3, FOCUS_V3, nextJogger, joggerAnswer, projectFactsV3, toolsQuestion, projectAsk, ownQuestion, challengeAnswer, challengeOrRewrite,
  askSkills, skillsAnswer, writeSummaryV3, reviewFlag, reviewRewrite, challengeQuestion, evidenced, tokensOf,
};
