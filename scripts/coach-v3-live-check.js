// scripts/coach-v3-live-check.js — resume coach v3: run the owner's fresher fixture once against the REAL model.
// Not part of the gate (tests/ use a scripted AI); run it by hand after a prompt or model change:
//   OPENAI_API_KEY=... [OPENAI_MODEL_COACH=gpt-4o] node scripts/coach-v3-live-check.js
// Reads the key from the environment only. Prints PASS / FAIL per check and nothing else: never the key, never the
// student's text, never the model's text; an API error prints its status code only (OpenAI's error messages can echo
// part of the key). No database, no server. About 5 model calls.
'use strict';
const path = require('path');
const root = path.resolve(__dirname, '..');
const fixture = require(path.join(root, 'tests', 'resume-coach-v3', 'fixture'));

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

  console.log(failed ? `${failed} check(s) failed` : 'all live checks passed');
  process.exit(failed ? 1 : 0);
})();
