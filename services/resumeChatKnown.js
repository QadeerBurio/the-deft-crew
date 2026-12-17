// services/resumeChatKnown.js (fix/coach-v3-flow): what tdc already knows when the coach chat opens, so it never asks a
// filled field.
//   profileFacts(userId)      the account (name, email, phone, city / location, university, education) and the
//                             professional profile (university, field of study, links), read only
//   prefill(doc, facts)       copies those into the resume ONLY where the resume's own field is empty (contact, the first
//                             education entry, links); returns what it filled. Nothing already on the resume is changed.
//   knownCard(resume)         the "here's what i already have" card: one item per known thing (contact, target role,
//                             education, each project / role / activity, skills, links), each with the builder step to
//                             edit it. Values are the student's own; no personal data is logged.
// V2-format resumes need no conversion here: every reader (entriesOf / linesOf) takes a project's description or
// bullets, a role's achievements and an activity's bullets alike.
'use strict';
const str = (v, max = 160) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
const list = (v) => (Array.isArray(v) ? v : []);

async function profileFacts(userId) {
  const User = require('../models/User');
  let user = null;
  try {
    user = await User.findById(userId).select('name email phone city location university universityName education').populate({ path: 'university', select: 'name city' }).lean();
  } catch (e) { user = null; }
  let profile = null;
  try { profile = await require('../models/ProfessionalProfile').findOne({ userId }).select('fullName university fieldOfStudy portfolioLinks').lean(); } catch (e) { profile = null; }
  return { user: user || {}, profile: profile || {} };
}

const cityOf = (u) => str(u.city) || str(String(u.location || '').split(',')[0]);
const universityOf = (u, p) => str(p.university) || str(u.university && u.university.name) || str(u.universityName) || str(list(u.education)[0] && list(u.education)[0].school);

/** fill the resume's EMPTY fields from the account / profile; returns [{ key, label }] of what was filled */
function prefill(doc, facts) {
  const u = (facts && facts.user) || {};
  const p = (facts && facts.profile) || {};
  const filled = [];
  const pi = doc.personalInfo || (doc.personalInfo = {});
  const name = str(p.fullName) || str(u.name);
  if (!str(pi.firstName) && name) {
    const [first, ...rest] = name.split(' ');
    pi.firstName = first;
    if (!str(pi.lastName) && rest.length) pi.lastName = rest.join(' ');
    filled.push({ key: 'name', label: 'name' });
  }
  if (!str(pi.email) && str(u.email)) { pi.email = str(u.email).toLowerCase(); filled.push({ key: 'email', label: 'email' }); }
  if (!str(pi.phone) && str(u.phone)) { pi.phone = str(u.phone, 30); filled.push({ key: 'phone', label: 'phone' }); }
  if (!str(pi.city) && !str(pi.location) && cityOf(u)) { pi.city = cityOf(u); filled.push({ key: 'city', label: 'city' }); }
  const links = list(p.portfolioLinks).map((l) => str(typeof l === 'string' ? l : l && l.url, 300)).filter(Boolean);
  const linkedin = links.find((l) => /linkedin\.com\//i.test(l));
  if (!str(pi.linkedin) && linkedin) { pi.linkedin = linkedin; filled.push({ key: 'linkedin', label: 'linkedin' }); }
  if (typeof doc.markModified === 'function') doc.markModified('personalInfo');
  const uni = universityOf(u, p);
  const degree = str(p.fieldOfStudy) || str(list(u.education)[0] && list(u.education)[0].degree);
  if (!list(doc.education).length && (uni || degree)) {
    const e0 = list(u.education)[0] || {};
    const year = (y) => (/^(19|20)\d{2}$/.test(str(y)) ? new Date(Date.UTC(+str(y), 0, 1)) : undefined);
    const entry = { institution: uni, degree };
    if (year(e0.startYear)) entry.startDate = year(e0.startYear);
    if (year(e0.endYear)) entry.endDate = year(e0.endYear);
    if (doc.education && typeof doc.education.push === 'function') doc.education.push(entry); else doc.education = [entry];
    filled.push({ key: 'education', label: 'education' });
  }
  return filled;
}

const STEP = { contact: 'personal', target: 'summary', education: 'education', projects: 'projects', experience: 'experience', activities: 'activities', skills: 'skills', links: 'personal' };
/** "here's what i already have": the known items, each with the builder step that edits it (null when nothing is known) */
function knownCard(resume) {
  const r = resume || {};
  const pi = r.personalInfo || {};
  const items = [];
  const add = (section, label, value) => { if (str(value)) items.push({ section, step: STEP[section], label, value: str(value) }); };
  add('contact', 'name', [str(pi.firstName), str(pi.lastName)].filter(Boolean).join(' '));
  add('contact', 'email', pi.email);
  add('contact', 'phone', pi.phone);
  add('contact', 'city', pi.city || pi.location);
  add('target', 'target role', (r.targetJob && r.targetJob.jobTitle) || (list(r.targetJobs)[0] || {}).jobTitle);
  list(r.education).slice(0, 2).forEach((e) => add('education', 'education', [str(e.degree), str(e.institution)].filter(Boolean).join(', ')));
  list(r.projects).slice(0, 4).forEach((p) => add('projects', 'project', p && p.name));
  list(r.workExperience).slice(0, 3).forEach((w) => add('experience', 'role', [str(w && w.position), str(w && w.company)].filter(Boolean).join(' at ')));
  list(r.activities).slice(0, 3).forEach((a) => add('activities', 'activity', [str(a && a.role), str(a && a.organisation)].filter(Boolean).join(', ')));
  const skills = list(r.skills).map((s) => str(s && s.name, 40)).filter(Boolean);
  if (skills.length) add('skills', 'skills', skills.slice(0, 8).join(', ') + (skills.length > 8 ? ` +${skills.length - 8}` : ''));
  add('links', 'linkedin', pi.linkedin);
  if (!items.length) return null;
  return { section: 'known', field: 'known', entryId: null, title: "here's what i already have", lines: items.map((i) => `${i.label}: ${i.value}`), items };
}

module.exports = { profileFacts, prefill, knownCard };
