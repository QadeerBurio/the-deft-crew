// services/crew/webApplication.js
// The campus ambassador form on the public website (/ambassador): checked here, kept in AmbassadorWebApplication (so it
// shows in the admin Crew Inbox) and e-mailed to the HR mailbox (CREW_HR_EMAIL, default hr@gettdc.pk), with Reply-To
// set to the applicant. The application is kept even when the e-mail can't go out (the mail quota, no provider): the
// Inbox is the record, the e-mail a copy. hrEmail on the document says which.
//
//   submit(body) → { id, duplicate }      throws WebApplicationError (400) with the fields that are wrong
//   the same e-mail sending again while the first is still pending updates that one (no second Inbox row); HR gets
//   the update by e-mail only if the last copy is over an hour old or didn't go out
const AmbassadorWebApplication = require('../../models/AmbassadorWebApplication');

const { LEVELS, CITIES } = AmbassadorWebApplication;
const HOUR = 3600e3;
const hrAddress = () => String(process.env.CREW_HR_EMAIL || 'hr@gettdc.pk').trim();

class WebApplicationError extends Error {
  constructor(fields) {
    super('check the highlighted fields');
    this.status = 400;
    this.code = 'INVALID';
    this.fields = fields;
  }
}

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

// the same rules as the form (edu-boost src/screens/Ambassador.js), so what the page accepts the server accepts
function validate(body = {}) {
  const v = {
    name: str(body.name, 100),
    email: str(body.email, 200).toLowerCase(),
    phone: str(body.phone, 20).replace(/[\s-]/g, ''),
    institute: str(body.institute, 150),
    level: LEVELS.includes(body.level) ? body.level : 'university',
    city: CITIES.includes(body.city) ? body.city : 'Other',
    program: str(body.program, 100),
    instagram: str(body.instagram, 60),
    why: str(body.why, 2000),
  };
  const fields = [];
  if (v.name.length < 2) fields.push('name');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.email)) fields.push('email');
  if (!/^0\d{10}$/.test(v.phone)) fields.push('phone');
  if (v.institute.length < 2) fields.push('institute');
  if (v.why.length < 20) fields.push('why');
  if (fields.length) throw new WebApplicationError(fields);
  return v;
}

const esc = (s) => String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function hrMail(app, updated) {
  const rows = [
    ['name', app.name],
    ['email', app.email],
    ['phone', app.phone],
    ['institute', `${app.institute} (${app.level})`],
    ['city', app.city],
    ['program / year', app.program || '-'],
    ['instagram', app.instagram || '-'],
  ];
  const subject = `${updated ? 'updated ' : ''}ambassador application: ${app.name}, ${app.institute}`;
  const html = `<p>${updated ? 'an applicant sent the form again (updated details below).' : 'a new campus ambassador application from the website.'}</p>`
    + `<table cellpadding="4" style="border-collapse:collapse">${rows.map(([k, val]) => `<tr><td><strong>${esc(k)}</strong></td><td>${esc(val)}</td></tr>`).join('')}</table>`
    + `<p><strong>why me:</strong><br>${esc(app.why).replace(/\n/g, '<br>')}</p>`
    + '<p>it is also in the admin portal: crew, inbox. reply to this e-mail to answer the applicant.</p>';
  const text = [
    updated ? 'an applicant sent the form again (updated details below).' : 'a new campus ambassador application from the website.',
    '',
    ...rows.map(([k, val]) => `${k}: ${val}`),
    '',
    'why me:',
    app.why,
    '',
    'it is also in the admin portal: crew, inbox. reply to this e-mail to answer the applicant.',
  ].join('\n');
  return { to: hrAddress(), subject, html, text, replyTo: app.email, kind: 'crew_web_application' };
}

// sends the HR copy and records the result on the application; never throws
async function emailHr(app, updated = false) {
  let set;
  try {
    await require('../../utils/mailer').sendMail(hrMail(app, updated)); // normal priority (never the codes' reserve)
    set = { 'hrEmail.sent': true, 'hrEmail.at': new Date(), 'hrEmail.error': '' };
  } catch (e) {
    console.warn(`[crew/web-application] HR e-mail not sent: ${e.code || ''} ${e.message}`);
    set = { 'hrEmail.sent': false, 'hrEmail.at': new Date(), 'hrEmail.error': String(e.code || 'EMAIL_FAILED').slice(0, 40) };
  }
  try {
    await AmbassadorWebApplication.updateOne({ _id: app._id }, { $set: set });
  } catch (e) {
    console.warn('[crew/web-application] could not record the HR e-mail:', e.message);
  }
  return set['hrEmail.sent'];
}

async function submit(body, { wait = false } = {}) {
  const v = validate(body);
  const now = new Date();
  const open = await AmbassadorWebApplication.findOne({ email: v.email, status: 'pending' }).sort({ createdAt: -1 });
  let app;
  let duplicate = false;
  let mail = true;
  if (open) {
    duplicate = true;
    const lastMail = open.hrEmail?.at ? new Date(open.hrEmail.at).getTime() : 0;
    mail = !open.hrEmail?.sent || now.getTime() - lastMail > HOUR;
    Object.assign(open, v, { submissions: (open.submissions || 1) + 1, lastSubmittedAt: now });
    app = await open.save();
  } else {
    app = await AmbassadorWebApplication.create({ ...v, lastSubmittedAt: now });
  }
  // the e-mail doesn't hold the applicant's answer (the provider may take seconds); tests pass wait
  const sending = mail ? emailHr(app, duplicate) : Promise.resolve(null);
  if (wait) await sending;
  return { id: String(app._id), duplicate };
}

// the admin Inbox's row for one (adminCrew.routes.js GET /inbox)
function inboxItem(a) {
  return {
    _id: a._id,
    kind: 'web_application',
    user: { name: a.name, email: a.email },
    summary: 'website application',
    createdAt: a.createdAt,
    source: 'website',
    name: a.name,
    email: a.email,
    phone: a.phone,
    institute: a.institute,
    university: a.institute,
    level: a.level,
    city: a.city,
    program: a.program || '',
    instagram: a.instagram || '',
    handle: a.instagram || '',
    why: a.why,
    submissions: a.submissions || 1,
    appliedAt: a.lastSubmittedAt || a.createdAt,
    hrEmailSent: !!a.hrEmail?.sent,
  };
}

async function review(id, status, note, adminId) {
  if (!['approved', 'rejected'].includes(status)) return { error: 400, message: 'status must be approved or rejected' };
  if (!/^[0-9a-f]{24}$/i.test(String(id || ''))) return { error: 404, message: 'application not found' };
  const set = { status, reviewedBy: adminId, reviewedAt: new Date() };
  if (typeof note === 'string') set.reviewNote = note.trim().slice(0, 500);
  const app = await AmbassadorWebApplication.findOneAndUpdate({ _id: id }, { $set: set }, { returnDocument: 'after' });
  if (!app) return { error: 404, message: 'application not found' };
  return { app };
}

module.exports = { submit, validate, review, inboxItem, emailHr, hrMail, hrAddress, WebApplicationError };
