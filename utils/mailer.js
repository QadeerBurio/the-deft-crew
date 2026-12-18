// utils/mailer.js
// One place to send email. Works on Railway.
//
// Railway Free/Trial/Hobby plans block outbound SMTP (ports 25/465/587), so
// nodemailer + Hostinger SMTP times out on the live server. This sends over
// HTTPS instead, which is never blocked:
//
//   1. RESEND_API_KEY set  → Resend API   (recommended)
//   2. BREVO_API_KEY set   → Brevo API    (free 300/day)
//   3. otherwise           → SMTP (EMAIL_HOST/PORT/USER/PASS), for local dev
//
// Env:
//   EMAIL_FROM       noreply@gettdc.pk   (must be on a domain verified in Resend/Brevo)
//   EMAIL_FROM_NAME  The Deft Crew       (optional)

const axios = require('axios');

const FROM_EMAIL = process.env.EMAIL_FROM || process.env.EMAIL_USER || '';
const FROM_NAME = process.env.EMAIL_FROM_NAME || 'The Deft Crew';
const TIMEOUT_MS = 15000;

function provider() {
  if (process.env.RESEND_API_KEY) return 'resend';
  if (process.env.BREVO_API_KEY) return 'brevo';
  if (process.env.EMAIL_HOST || process.env.EMAIL_USER) return 'smtp';
  return 'none';
}

const htmlToText = (html = '') =>
  html.replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h\d|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

// ── Resend (HTTPS) ──
async function sendResend({ to, subject, html, text, replyTo }) {
  const res = await axios.post(
    'https://api.resend.com/emails',
    {
      from: `${FROM_NAME} <${FROM_EMAIL}>`,
      to: Array.isArray(to) ? to : [to],
      subject,
      html,
      text: text || htmlToText(html),
      ...(replyTo ? { reply_to: replyTo } : {}),
    },
    {
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}` },
      timeout: TIMEOUT_MS,
    }
  );
  return { id: res.data?.id };
}

// ── Brevo (HTTPS) ──
async function sendBrevo({ to, subject, html, text, replyTo }) {
  const list = (Array.isArray(to) ? to : [to]).map((email) => ({ email }));
  const res = await axios.post(
    'https://api.brevo.com/v3/smtp/email',
    {
      sender: { name: FROM_NAME, email: FROM_EMAIL },
      to: list,
      subject,
      htmlContent: html,
      textContent: text || htmlToText(html),
      ...(replyTo ? { replyTo: { email: replyTo } } : {}),
    },
    {
      headers: { 'api-key': process.env.BREVO_API_KEY, 'content-type': 'application/json' },
      timeout: TIMEOUT_MS,
    }
  );
  return { id: res.data?.messageId };
}

// ── SMTP (local dev only; blocked on Railway Hobby) ──
let smtpTransport = null;
function getSmtp() {
  if (smtpTransport) return smtpTransport;
  const nodemailer = require('nodemailer');
  smtpTransport = nodemailer.createTransport({
    host: process.env.EMAIL_HOST || 'smtp.hostinger.com',
    port: Number(process.env.EMAIL_PORT || 465),
    secure: process.env.EMAIL_SECURE !== 'false',
    auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASS },
    connectionTimeout: TIMEOUT_MS,
    greetingTimeout: TIMEOUT_MS,
    socketTimeout: TIMEOUT_MS,
  });
  return smtpTransport;
}

async function sendSmtp({ to, subject, html, text, replyTo }) {
  const info = await getSmtp().sendMail({
    from: `"${FROM_NAME}" <${FROM_EMAIL}>`,
    to,
    subject,
    html,
    text: text || htmlToText(html),
    ...(replyTo ? { replyTo } : {}),
  });
  return { id: info.messageId };
}

// ── priority and the daily quota (fix/server-batch2) ──
// The provider's plan has a daily sending quota (Resend: daily_quota_exceeded, 429). Codes come first:
//   priority "critical": sign-up codes, password reset codes, password-changed notices, admin sign-in codes and
//                        invites, safety alerts. Always tried.
//   anything else:       welcome, tickets, career updates. Not sent (error code EMAIL_DEFERRED) once today's mails
//                        (UTC day, all servers: models/MailDay.js) reach MAIL_DAILY_LIMIT - MAIL_CRITICAL_RESERVE
//                        (default 100 - 30), or for an hour after the provider said the quota is used up.
// On a quota 429: "[email] quota_exceeded" is logged, the error has code EMAIL_QUOTA (the auth routes tell the
// student to try again in a few minutes), and the admins get one in-app alert per UTC day.
const CRITICAL = 'critical';
const QUOTA_PAUSE_MS = 60 * 60 * 1000;
const RATE_RETRY_MS = 1100;
const num = (v, d) => { const n = Number(v); return v !== undefined && v !== '' && Number.isFinite(n) && n >= 0 ? n : d; };
const dailyLimit = () => num(process.env.MAIL_DAILY_LIMIT, 100);
const criticalReserve = () => num(process.env.MAIL_CRITICAL_RESERVE, 30);
const utcDay = (now = new Date()) => now.toISOString().slice(0, 10);
const mem = { day: '', sent: 0 }; // this server's count, used when the database isn't connected
let quotaHitAt = 0;
let notifyAdminsFn = null; // tests swap it
let waitFn = (ms) => new Promise((r) => setTimeout(r, ms)); // tests swap it

let dbReadyFn = null; // tests swap it
const dbReady = () => { if (dbReadyFn) return dbReadyFn(); try { return require('mongoose').connection.readyState === 1; } catch { return false; } };
const MailDay = () => require('../models/MailDay');

function memSent(day, add = 0) {
  if (mem.day !== day) { mem.day = day; mem.sent = 0; }
  mem.sent += add;
  return mem.sent;
}

async function sentToday(now) {
  const day = utcDay(now);
  const local = memSent(day);
  if (!dbReady()) return local;
  try {
    const d = await MailDay().findById(day).select('sent').lean();
    return Math.max(d?.sent || 0, local);
  } catch { return local; }
}

/** adds to today's counters; never throws */
async function bump(fields, now) {
  const day = utcDay(now);
  if (fields.sent) memSent(day, fields.sent);
  if (!dbReady()) return;
  try {
    await MailDay().updateOne({ _id: day }, { $inc: fields, $setOnInsert: { createdAt: now, alertedAt: null } }, { upsert: true });
  } catch (e) { console.error(`[email] counter failed: ${e.message}`); }
}

async function notifyAdmins({ title, description, metadata }) {
  const User = require('../models/User');
  const Notification = require('../models/Notification');
  const admins = await User.find({ role: 'admin' }).select('_id').lean();
  for (const a of admins) {
    await Notification.create({ recipient: a._id, title, description, type: 'Alert', icon: 'alert-circle', metadata })
      .catch((e) => console.error(`[email] admin alert failed: ${e.message}`));
  }
  return admins.length;
}

/** the first quota 429 of the UTC day tells the admins (in the app; e-mail is what ran out). Never throws. */
async function alertAdminsOnce(now, name) {
  if (!dbReady()) { console.error('[email] quota_exceeded: admins not alerted (database not connected)'); return false; }
  try {
    const day = utcDay(now);
    await MailDay().updateOne({ _id: day }, { $setOnInsert: { createdAt: now, alertedAt: null } }, { upsert: true });
    const r = await MailDay().updateOne({ _id: day, alertedAt: null }, { $set: { alertedAt: now } });
    if (!r.modifiedCount) return false; // already told today
    const d = await MailDay().findById(day).lean();
    const n = await (notifyAdminsFn || notifyAdmins)({
      title: 'E-mail quota used up',
      description: `The e-mail provider refused to send (${name || 'quota exceeded'}) after ${d?.sent || 0} e-mails today (UTC). Sign-up and password reset codes can't be sent until the quota resets: students are asked to try again in a few minutes. Raise the plan or wait for the reset.`,
      metadata: { kind: 'email_quota', day, provider: provider(), reason: name || null, sentToday: d?.sent || 0 },
    });
    console.error(`[email] quota_exceeded: ${n} admin(s) alerted (once per day)`);
    return true;
  } catch (e) {
    console.error(`[email] admin alert failed: ${e.message}`);
    return false;
  }
}

function mailError(code, p, detail, status) {
  const e = new Error(`Email send failed (${p}): ${detail}`);
  e.code = code;
  e.provider = p;
  if (status) e.status = status;
  return e;
}

const isRateLimit = (err) => err.response?.status === 429 && err.response?.data?.name === 'rate_limit_exceeded';
const isQuota = (err) => err.response?.status === 429 && /quota/i.test(String(err.response?.data?.name || ''));

async function sendVia(p, msg) {
  const once = () => (p === 'resend' ? sendResend(msg) : p === 'brevo' ? sendBrevo(msg) : sendSmtp(msg));
  try {
    return await once();
  } catch (err) {
    if (!isRateLimit(err)) throw err;
    await waitFn(RATE_RETRY_MS); // too many per second (not the daily quota): one more try
    return once();
  }
}

/**
 * sendMail({ to, subject, html, text?, replyTo?, priority?: "critical", kind?: "signup_code" | ... }) → { ok, id, provider }
 * or throws: error.code EMAIL_QUOTA (provider quota used up), EMAIL_DEFERRED (normal mail held back for the
 * codes' reserve), EMAIL_FAILED (anything else).
 */
async function sendMail(msg) {
  const p = provider();
  if (!msg?.to) throw new Error('sendMail: "to" is required');
  if (p === 'none') throw new Error('No email provider configured (set RESEND_API_KEY)');
  if (!FROM_EMAIL) throw new Error('EMAIL_FROM is not set');

  const now = new Date();
  const priority = msg.priority === CRITICAL ? CRITICAL : 'normal';
  const kind = String(msg.kind || 'other');
  const { priority: _p, kind: _k, ...out } = msg;

  if (priority !== CRITICAL) {
    const paused = quotaHitAt > 0 && now.getTime() - quotaHitAt < QUOTA_PAUSE_MS;
    const used = paused ? null : await sentToday(now);
    if (paused || used >= dailyLimit() - criticalReserve()) {
      await bump({ deferred: 1 }, now);
      const why = paused ? 'the quota was used up less than an hour ago' : `${used} sent today, the last ${criticalReserve()} of ${dailyLimit()} are kept for codes`;
      console.warn(`[email] deferred ${kind} "${msg.subject}": ${why}`);
      throw mailError('EMAIL_DEFERRED', p, `not sent, ${why}`);
    }
  }

  try {
    const r = await sendVia(p, out);
    await bump({ sent: 1, [priority]: 1 }, now);
    console.log(`📧 [mail:${p}] sent ${kind} "${msg.subject}" → ${msg.to} (${r.id || 'no id'})`);
    return { ok: true, id: r.id, provider: p };
  } catch (err) {
    const detail = err.response?.data ? JSON.stringify(err.response.data) : err.message;
    console.error(`❌ [mail:${p}] failed ${kind} "${msg.subject}" → ${msg.to}: ${detail}`);
    if (isQuota(err)) {
      quotaHitAt = Date.now();
      console.error(`[email] quota_exceeded (${err.response.data.name}) ${priority} ${kind} "${msg.subject}"`);
      await bump({ quotaHits: 1 }, now);
      alertAdminsOnce(now, err.response.data.name).catch(() => {}); // doesn't hold the student's reply
      throw mailError('EMAIL_QUOTA', p, detail, 429);
    }
    throw mailError('EMAIL_FAILED', p, detail, err.response?.status);
  }
}

// Logs which provider is active at startup. Never blocks or crashes boot.
function logMailerStatus() {
  const p = provider();
  if (p === 'none') {
    console.warn('⚠️  [mail] no provider configured. Set RESEND_API_KEY + EMAIL_FROM.');
  } else if (p === 'smtp') {
    console.log('📧 [mail] using SMTP (fine locally; Railway Hobby blocks SMTP, use RESEND_API_KEY there)');
    getSmtp().verify().then(
      () => console.log('✅ [mail] SMTP ready'),
      (e) => console.error('❌ [mail] SMTP not reachable:', e.message)
    );
  } else {
    console.log(`📧 [mail] using ${p} API, from ${FROM_NAME} <${FROM_EMAIL}>`);
  }
}

module.exports = {
  sendMail,
  logMailerStatus,
  mailProvider: provider,
  CRITICAL,
  _forTests: {
    alertAdminsOnce,
    setNotifyAdmins: (fn) => { notifyAdminsFn = fn; },
    setWait: (fn) => { waitFn = fn; },
    setDbReady: (fn) => { dbReadyFn = fn; },
    reset: () => { mem.day = ''; mem.sent = 0; quotaHitAt = 0; notifyAdminsFn = null; dbReadyFn = null; },
  },
};
