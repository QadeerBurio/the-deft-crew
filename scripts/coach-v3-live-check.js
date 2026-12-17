// scripts/coach-v3-live-check.js — resume coach v3: run the owner's fresher fixture once against the REAL model.
// Not part of the gate (tests/ use a scripted AI); run it by hand after a prompt or model change:
//   OPENAI_API_KEY=... [OPENAI_MODEL_COACH=gpt-4o] node scripts/coach-v3-live-check.js
//   node scripts/coach-v3-live-check.js --dry      the design only: lists the checks it would run, calls nothing (no key)
// Reads the key from the environment only. Prints PASS / FAIL per check and nothing else: never the key, never the
// student's text, never the model's text; an API error prints its status code only (OpenAI's error messages can echo
// part of the key). No database, no server. About 5 model calls.
'use strict';
const path = require('path');
const root = path.resolve(__dirname, '..');
const fixture = require(path.join(root, 'tests', 'resume-coach-v3', 'fixture'));

// fix/coach-v3-flow: the plan, without a key or a network call
const PLAN = [
  'score before fixes is at most 60 (no model)',
  'flags: nonsense metric, spelling, empty project (no model)',
  'education rewrite: one survives the fact guard; "toper" / "businesses" fixed; no new number',
  'Canva project rewrite: one survives; "grew user base by 1" left out, no number',
  'food app rewrite: one survives; no React, no "15 minutes"',
  'summary: one survives the guard; names the target role; every one passes the guard again',
  'probe: a question with no suggested number',
  'live transcript (fix/coach-v3-flow): the city question answered "i made a website": the real triage says answer or offtopic, and either way the chat keeps it as a project (resumeInfoIn) instead of redirecting',
];
if (process.argv.includes('--dry')) { console.log('DRY RUN: no key read, no model called. The live run would check:'); PLAN.forEach((p, i) => console.log(`  ${i + 1}. ${p}`)); process.exit(0); }
if (!process.env.OPENAI_API_KEY) { console.log('FAIL  OPENAI_API_KEY is not set'); process.exit(1); }
const coach = require(path.join(root, 'services', 'resumeCoach'));
const { resumeQualityV3 } = require(path.join(root, 'utils', 'resumeQualityV3'));
const { factsOk } = require(path.join(root, 'services', 'resumeFactGuard'));
console.warn = () => {}; // the guard logs rule names; keep the output to PASS / FAIL

let failed = 0;
const check = (name, ok) => { if (!ok) failed += 1; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); };
const errCode = (e) => (e && (e.status || e.code)) || 'error';
const user = `live-check-${Date.now()}`;
const nums = (t) => String(t).match(/\b\d+\b/g) || [];

(async () => {
  const before = fixture.before();
  const q0 = resumeQualityV3(before, { pageGot: 0 });
  check('score before fixes is at most 60', q0.score <= 60);
  check('flags: nonsense metric, spelling (Comkincia, toper), empty project', ['nonsense_metric', 'spelling', 'empty_entry'].every((c) => q0.recruiterFlags.some((f) => f.code === c)));

  const run = async (name, fn) => { try { await fn(); } catch (e) { check(`${name} (API ${errCode(e)})`, false); } };

  await run('education rewrite', async () => {
    const lines = ['businesses toper'];
    const r = await coach.rewriteV3({ section: 'education', did: lines, before: lines, originals: [...lines, 'BBA', 'Indus University'], targetRole: 'social media marketing intern', context: ['BBA', 'Indus University'] }, { userId: user });
    check('education: at least one rewrite survives the fact guard', r.suggestions.length > 0);
    check('education: "toper" / "businesses" are fixed', r.suggestions.length > 0 && r.suggestions.every((s) => !/\btoper\b|\bbusinesses\b/i.test(s)));
    check('education: no new number', r.suggestions.every((s) => !nums(s).length));
  });

  await run('Canva project rewrite', async () => {
    const lines = ['Made posts in Canva for the assignment, grew user base by 1'];
    const r = await coach.rewriteV3({ section: 'projects', name: 'Canva assignment', did: ['Made posts in Canva for the assignment'], tools: ['Canva'], before: lines, originals: lines, dropClaims: ['grew user base by 1'], targetRole: 'social media marketing intern' }, { userId: user });
    check('Canva project: at least one rewrite survives', r.suggestions.length > 0);
    check('Canva project: "grew user base by 1" is left out, no number at all', r.suggestions.every((s) => !/by 1\b|user base/i.test(s) && !nums(s).length));
  });

  await run('food app rewrite', async () => {
    const lines = ['Made a food delivery app in React, delivered within 15 minutes'];
    const r = await coach.rewriteV3({ section: 'projects', name: 'Food delivery app', did: ['designed the screens in Figma'], tools: ['Figma'], before: lines, originals: [...lines, 'I designed the screens in Figma, a friend coded it'], dropClaims: ['within 15 minutes', 'React'], targetRole: 'social media marketing intern' }, { userId: user });
    check('food app: at least one rewrite survives', r.suggestions.length > 0);
    check('food app: no React, no "15 minutes"', r.suggestions.every((s) => !/react|15/i.test(s)));
  });

  await run('summary', async () => {
    const after = fixture.after();
    const kept = after.projects.flatMap((p) => p.description.split('\n'));
    const r = await coach.summaryV3({ programme: 'BBA', university: 'Indus University', targetRole: 'social media marketing intern', kept, skills: after.skills.map((s) => s.name), education: after.education[0].description }, { userId: user });
    check('summary: at least one survives the fact guard', r.suggestions.length > 0);
    check('summary: names the target role', r.suggestions.some((s) => /social media/i.test(s)));
    check('summary: every one passes the guard again', r.suggestions.every((s) => factsOk(s, { originals: [kept, 'BBA', 'Indus University', after.education[0].description, after.skills.map((x) => x.name)], facts: ['social media marketing intern'] }).ok));
  });

  await run('probe', async () => {
    const p = await coach.probeV3({ issue: 'what the student personally did', entry: 'Canva assignment. made posts in Canva', targetRole: 'social media marketing intern' }, { userId: user });
    check('probe: a question with no suggested number (or none, and the fixed question is used)', p === null || (p.question.length > 10 && !nums(`${p.question} ${p.example}`).length));
  });

  await run('live transcript', async () => {
    const chat = require(path.join(root, 'services', 'resumeChat'));
    const t = await chat._triage('i made a website', 'which city are you in?');
    check('live transcript: triage reads "i made a website" (answer or offtopic, never abusive)', ['answer', 'offtopic'].includes(t.kind));
    check('live transcript: the chat keeps it as a project, whatever triage said', chat._resumeInfoIn(t.english || 'i made a website') === 'projects');
  });

  console.log(failed ? `${failed} check(s) failed` : 'all live checks passed');
  process.exit(failed ? 1 : 0);
})();
