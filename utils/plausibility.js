// utils/plausibility.js — resume coach v3 (flag resumeCoachV3): claims a recruiter wouldn't believe, found without AI.
// Shared by the server and the app byte for byte (app: app/src/utils/<same name>; tests check they are identical).
//   nonsenseMetric(text)          → the phrase ("grew user base by 1"), or null: a growth "by 0–2" with no unit,
//                                   growth over 300%, a "user base of 1"
//   unverifiedClaim(text)         → the phrase ("within 15 minutes"), or null: a speed or growth claim with no word saying
//                                   how it was known (tested, measured, survey, demo…)
//   techFit(degree, text, tools)  → { tool } when a non-computing degree claims coding work, else null (the coach asks
//                                   "did you code it yourself, or design / plan / market it?"; never rejects it)
//   teamOnly(text)                → only "we" / "our team", nothing the student did
//   issuesIn({ degree, texts, tools, project }) → [{ code, phrase, tool? }] in the order the coach asks them
'use strict';
const { degreeFamily } = require('./roleKits');
const { toolsIn } = require('./skillTaxonomy');

const GROWTH = '(?:grew|grow|increased|increase|boosted|raised|improved|expanded|gained|added|doubled|tripled)';
const UNIT = '(?:%|percent|x\\b|times|k\\b|thousand|million|lakh|crore|followers|users|customers|members|students|people|orders|sales|views|likes)';
function nonsenseMetric(text) {
  const t = String(text || '');
  let m = t.match(new RegExp(`\\b${GROWTH}\\b[^.;\\n]{0,40}?\\bby\\s+([0-2])\\b(?!\\s*(?:\\.\\d|${UNIT}))`, 'i'));
  if (m) return m[0].trim();
  m = t.match(new RegExp(`\\b${GROWTH}\\b[^.;\\n]{0,40}?\\b(\\d{3,})\\s*(?:%|percent)`, 'i'));
  if (m && Number(m[1]) > 300) return m[0].trim();
  m = t.match(/\b(?:user|customer|follower|client)\s+base\s+of\s+[0-2]\b/i);
  if (m) return m[0].trim();
  return null;
}

const KNOWN = /\b(?:tested|measured|timed|recorded|tracked|survey(?:ed)?|demo|simulation|prototype|analytics|insights|according to|graded|feedback form)\b/i;
function unverifiedClaim(text) {
  const t = String(text || '');
  if (KNOWN.test(t)) return null;
  const m = t.match(/\bwithin\s+\d+\s*(?:minutes?|mins?|hours?|hrs?|days?)\b/i) || t.match(/\b\d+\s*(?:minutes?|mins?)\s+deliver\w*\b/i)
    || t.match(new RegExp(`\\b${GROWTH}\\b[^.;\\n]{0,40}?\\b\\d+(?:\\.\\d+)?\\s*(?:%|percent)`, 'i'));
  return m ? m[0].trim() : null;
}

const CODING = new Set(['JavaScript', 'TypeScript', 'Python', 'Java', 'C++', 'C#', 'Kotlin', 'Swift', 'Dart', 'PHP', 'React', 'React Native', 'Node.js', 'Express', 'Django', 'Flask', 'Flutter', 'Next.js', 'MongoDB', 'PostgreSQL', 'MySQL', 'REST APIs', 'Firebase', 'Machine Learning']);
const CODED = /\b(coded|programmed|wrote the code|developed (?:an?|the) (?:app|website|web app|backend))\b/i;
function techFit(degree, text, tools = []) {
  if (degreeFamily(degree) === 'cs') return null;
  const named = [...toolsIn(text).map((s) => s.name), ...tools.map((x) => String(x))].find((n) => CODING.has(n) || CODING.has((toolsIn(n)[0] || {}).name));
  if (named) return { tool: (toolsIn(named)[0] || {}).name || named };
  return CODED.test(String(text || '')) ? { tool: 'code' } : null;
}

const teamOnly = (text) => /\b(?:we|our team|our group|the team|the group)\b/i.test(text) && !/\b(?:I|my contribution|my part|my role|myself)\b/.test(text);

function issuesIn({ degree, texts = [], tools = [], project = false } = {}) {
  const all = texts.join(' \n ');
  const out = [];
  const n = nonsenseMetric(all);
  if (n) out.push({ code: 'nonsense_metric', phrase: n });
  const u = project ? unverifiedClaim(all) : null;
  if (u && (!n || !n.includes(u))) out.push({ code: 'unverified_claim', phrase: u });
  const tf = techFit(degree, all, tools);
  if (tf) out.push({ code: 'tech_fit', tool: tf.tool, phrase: tf.tool });
  return out;
}

module.exports = { nonsenseMetric, unverifiedClaim, techFit, teamOnly, issuesIn, CODING };
