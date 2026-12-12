// services/resumeFactGuard.js — resume coach v3 (flag resumeCoachV3): the fact guard checks FACTS, not words.
// A line the coach wrote may change any wording (spelling, verbs, professional phrasing); it may never add a number, a
// name, a tool, an organisation, a result or a claim that isn't in what the student said.
//   factsOk(text, { originals, facts, english, dropClaims }) → { ok, why: [rule, ...] }
//     originals: the student's own answers (any language); facts: the pulled facts, education, the target role (one
//     string or a list); dropClaims: phrases the student didn't stand behind ("within 15 minutes"): a line with one of
//     them, or one of their numbers, is dropped
//   Rules: every number in the student's ORIGINAL words (Urdu digits too); capitalised names in what they wrote;
//   validator.checkText (new number / date / link / email / name / skill / claim); every taxonomy tool in the
//   evidence; result verbs (grew, increased, reduced…) only when the evidence has them; no first person.
//   Topper (owner, 13 Dec): "Top of class" / "Ranked first in class" is allowed ONLY when the student wrote topper, toper,
//   first position or position holder; "ranked" / "top" anywhere else is still a new claim.
//   Each failure is logged by rule name only, never the text.
'use strict';
const { checkText, numbersIn } = require('./resumeStudio/validator');
const { toolsIn } = require('../utils/skillTaxonomy');

const latinDigits = (t) => String(t || '').replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06F0)).replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));
const flat = (v) => (Array.isArray(v) ? v.flat(3) : [v]).map((x) => (x == null ? '' : typeof x === 'object' ? Object.values(x).join(' ') : String(x))).join('\n');

const TOPPER_EVIDENCE = /\b(?:topper|toper|first position|1st position|position holder)\b/i;
const TOPPER_PHRASE = /\b(?:top of (?:the |my |his |her )?class|ranked first in (?:the |my |his |her )?class)\b/gi;
const RESULT_VERBS = ['grew', 'increased', 'reduced', 'boosted', 'improved', 'doubled', 'tripled', 'saved', 'generated', 'drove', 'cut', 'raised', 'expanded', 'gained'];
const RESULT_STEM = { grew: ['grew', 'grow', 'growth'], increased: ['increas'], reduced: ['reduc'], boosted: ['boost'], improved: ['improv'], doubled: ['doubl'], tripled: ['tripl'], saved: ['sav'], generated: ['generat'], drove: ['drove', 'drive'], cut: ['cut'], raised: ['rais'], expanded: ['expand'], gained: ['gain'] };
const NAME_OK = /^(I|A|An|The|And|Or|In|On|At|For|With|To|Of|By|As|From|Using|Through|Top|Ranked|English|Urdu|AI|CV|BBA|MBA|BS|BSc|MSc|BCom)$/;

function factsOk(text, { originals = [], facts = [], english = '', dropClaims = [] } = {}) {
  const t = String(text || '').trim();
  const why = [];
  if (!t) return { ok: false, why: ['empty'] };
  const orig = latinDigits(flat(originals));
  const support = `${orig}\n${latinDigits(flat(facts))}\n${latinDigits(english)}`;
  const supportLower = support.toLowerCase();

  // dropped claims: the phrase, or any of its numbers
  for (const d of dropClaims.map((x) => String(x || '').trim()).filter(Boolean)) {
    if (t.toLowerCase().includes(d.toLowerCase())) { why.push('dropped_claim'); break; }
    const dn = [...numbersIn(latinDigits(d))];
    if (dn.length && dn.some((n) => numbersIn(latinDigits(t)).has(n))) { why.push('dropped_claim'); break; }
  }
  // numbers: in the student's original words
  const have = numbersIn(orig);
  for (const n of numbersIn(latinDigits(t))) if (!have.has(n)) { why.push('new_number'); break; }

  // the topper mapping: allowed phrases are removed before the claim checks, only when the student said it
  const topper = TOPPER_EVIDENCE.test(support);
  const checked = topper ? t.replace(TOPPER_PHRASE, ' ').replace(/\s+/g, ' ').trim() : t;

  // validator: new number / date / link / email / name / skill / claim (first person checked below)
  const r = checkText(checked || '.', '', support, { kind: 'text' });
  for (const f of r.riskFlags) if (f.flag !== 'much_longer' && f.flag !== 'first_person' && !why.includes(f.flag)) why.push(f.flag);
  if (/(^|[^a-z])(i|me|my|mine|i'm|i've)([^a-z]|$)/i.test(t.replace(/\bI\.T\.?\b/g, ''))) why.push('first_person');

  // tools and technical skills: each in the evidence
  const known = new Set(toolsIn(support).map((s) => s.name));
  if (toolsIn(checked).some((s) => !known.has(s.name))) why.push('new_tool');

  // result verbs: only when the evidence has them
  for (const v of RESULT_VERBS) {
    if (new RegExp(`(^|[^a-z])${v}([^a-z]|$)`, 'i').test(checked) && !RESULT_STEM[v].some((s) => new RegExp(`(^|[^a-z])${s}`, 'i').test(supportLower))) { why.push('new_result'); break; }
  }
  // capitalised words mid-sentence: names, in what the student wrote (any form)
  const caps = (checked.match(/(?<=[a-z,;:]\s)[A-Z][a-zA-Z0-9&.'-]+/g) || []).filter((w) => !NAME_OK.test(w) && !toolsIn(w).length);
  if (caps.some((w) => !supportLower.includes(w.toLowerCase().replace(/[.'-]+$/, '')))) { if (!why.includes('new_name')) why.push('new_name'); }

  if (why.length) console.warn(`[resume-coach-v3] line dropped (${why.join(',')})`);
  return { ok: why.length === 0, why };
}

module.exports = { factsOk, TOPPER_EVIDENCE, TOPPER_PHRASE, latinDigits };
