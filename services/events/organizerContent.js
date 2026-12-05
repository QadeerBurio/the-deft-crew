// services/events/organizerContent.js
// Event Creator Portal (Phase 1): what an organizer may write in an event draft, checked on every save and in full on
// submit. Free events, or (Phase 3b, flag eventPaidV1 for the owner: ctx.paid) paid events where the organizer collects
// on their own account: a price, the payment accounts, a refund policy and a refund contact (services/events/
// organizerPaid.js). Never ticket tiers or external registration links.
//   CONTENT_RULES / REVIEW_CHECKLIST   shown on the create form and in the admin review queue
//   templates()                        the categories an organizer can pick (no ticket-tier categories)
//   cleanContent(input, existing, ctx) { value, errors } for a save (partial drafts are fine)
//   submitErrors(content, ctx)         what's still missing before review
//   changedFields(a, b) / sensitiveChanges(published, next, registeredCount)
//   toEventFields(content, workspace)  the Event fields a publish writes
const { CATEGORIES, GENERIC, BASE_REGISTRATION, getTemplate } = require("../../config/eventCategories");
const { validateDetails, isProjectCloudinaryUrl, validateRegistrationForm } = require("./eventValidation");
const paidRules = require("./organizerPaid");

const CONTENT_RULES = [
  "Free events, or paid events where students pay you directly: payment details go only in the payment section (never in the text), with a refund policy students read before paying.",
  "No alcohol, sheesha, vaping or gambling.",
  "No hate speech, harassment or adult content.",
  "The venue, date and time are accurate. Online events give a working link.",
  "The cover image is yours to use and shows the event.",
  "tdc reviews every event and every change before students see it.",
];
const REVIEW_CHECKLIST = [
  { key: "noAlcoholSheeshaGambling", label: "no alcohol, sheesha, vaping or gambling" },
  { key: "noHateOrAdult", label: "no hate, harassment or adult content" },
  { key: "venueAndDateAccurate", label: "an accurate venue (or online link), date and time" },
  { key: "noExternalPayment", label: "payment details only in the payment section (none in the text); a paid event has a fair refund policy and a refund contact" },
];
// question types an organizer may ask (no phone, e-mail or file: tdc already has the student's contact details, and
// the organizer never sees them)
const QUESTION_TYPES = ["text", "textarea", "number", "select", "multiselect", "date", "time", "url"];
const BASE_KEYS = new Set(BASE_REGISTRATION.map((b) => b.key));

const str = (v) => (v == null ? "" : String(v)).trim();
const templates = () => [...CATEGORIES.filter((c) => !c.usesTicketTiers), GENERIC].map((c) => ({
  name: c.name,
  slug: c.slug,
  // the category's own fields (stored in details); the common fields are the form's own
  detailFields: c.createFields.filter((x) => x.store === "details" && !["fee", "prize", "deadline", "teamSize"].includes(x.key)),
  suggestedQuestions: (c.registrationFields || []).filter((x) => x.store === "answers" && QUESTION_TYPES.includes(x.type)),
}));
const templateNames = () => templates().map((t) => t.name);
const coverFolder = (workspaceId) => `TDC_EventCovers/ws_${workspaceId}`;
const isOwnCover = (url, workspaceId) => isProjectCloudinaryUrl(url) && String(url).includes(`/${coverFolder(workspaceId)}/`);
const isHttps = (v) => { try { return new URL(v).protocol === "https:"; } catch { return false; } };
const toDate = (v) => { if (v === null || v === "") return null; const d = new Date(v); return Number.isNaN(d.getTime()) ? undefined : d; };
// e-mail addresses, phone numbers and payment details in free text (a reviewer still reads everything)
const PAYMENT_TEXT = /\b(iban|easypaisa|easy paisa|jazz ?cash|account (no|number|title)|bank transfer)\b/i;
const CONTACT_TEXT = /[^\s@]+@[^\s@]+\.[^\s@]{2,}|\+?\d[\d\s-]{9,}\d/;

/**
 * A save: cleans what was sent onto the existing content. Partial drafts are fine; wrong values are errors.
 * ctx: { workspaceId, registeredCount, audience } (audience: already checked against the directory by the route,
 * services/events/audience.cleanAudience)
 */
function cleanContent(input = {}, existing = {}, ctx = {}) {
  const errors = [];
  const out = { ...(existing || {}) };
  const has = (k) => Object.prototype.hasOwnProperty.call(input, k);
  for (const k of ["ticketTiers", "registrationUrl", "externalUrl"]) {
    if (has(k) && input[k] != null && input[k] !== "" && !(Array.isArray(input[k]) && !input[k].length)) errors.push("Ticket tiers and outside registration links aren't available here");
  }
  if (has("category")) {
    const name = str(input.category);
    const t = name ? getTemplate(name) : GENERIC;
    if (!templateNames().includes(t.name)) errors.push("Pick a category from the list");
    else out.category = t.name;
  }
  if (has("title")) { const t = str(input.title); if (t.length > 120) errors.push("The title can be at most 120 characters"); else out.title = t; }
  if (has("description")) { const d = String(input.description ?? "").trim(); if (d.length > 5000) errors.push("The description can be at most 5000 characters"); else out.description = d; }
  if (has("venue")) { const v = str(input.venue); if (v.length > 200) errors.push("The venue can be at most 200 characters"); else out.venue = v; }
  if (has("city")) { const c = str(input.city); if (c.length > 80) errors.push("The city can be at most 80 characters"); else out.city = c; }
  if (has("onlineLink")) {
    const l = str(input.onlineLink);
    if (l && (!isHttps(l) || l.length > 500)) errors.push("The online link must be an https:// link");
    else out.onlineLink = l;
  }
  if (has("image")) {
    const img = str(input.image);
    if (img && !isOwnCover(img, ctx.workspaceId)) errors.push("Upload the cover image here (other links aren't accepted)");
    else out.image = img;
  }
  for (const k of ["startAt", "endAt", "registrationCloses"]) {
    if (!has(k)) continue;
    const d = toDate(input[k]);
    if (d === undefined) errors.push(`${k === "startAt" ? "Start" : k === "endAt" ? "End" : "Registration close"} time must be a date and time`);
    else out[k] = d;
  }
  if (has("capacity")) {
    if (input.capacity === null || input.capacity === "") out.capacity = null;
    else {
      const c = Number(input.capacity);
      if (!Number.isInteger(c) || c < 1 || c > 100000) errors.push("Capacity must be a whole number from 1, or empty for unlimited");
      else if (ctx.registeredCount && c < ctx.registeredCount) errors.push(`Capacity can't be lower than the ${ctx.registeredCount} seats already booked`);
      else out.capacity = c;
    }
  }
  if (has("questions")) {
    const list = Array.isArray(input.questions) ? input.questions : null;
    if (!list) errors.push("Questions must be a list");
    else if (list.length > 10) errors.push("At most 10 registration questions");
    else {
      const bad = list.find((q) => !QUESTION_TYPES.includes(str(q?.type)));
      const base = list.find((q) => BASE_KEYS.has(str(q?.key)));
      if (bad) errors.push(`Question type "${str(bad?.type)}" isn't available (use text, a choice, a number, a date, a time or a link)`);
      else if (base) errors.push(`"${str(base.key)}" is asked by tdc already: pick another question`);
      else {
        const r = validateRegistrationForm(list);
        if (r.errors.length) errors.push(...r.errors);
        else out.questions = r.value.filter((q) => !BASE_KEYS.has(q.key)).map((q) => ({ key: q.key, label: q.label, type: q.type, required: !!q.required, options: q.options || [], helpText: q.helpText || "" }));
      }
    }
  }
  if (ctx.audience) Object.assign(out, ctx.audience);
  else if (has("audience") || has("universityId")) errors.push("Choose the audience again");
  if (has("details")) {
    const d = validateDetails(out.category || "General", input.details || {});
    // a draft may leave required details empty (submit checks them)
    const real = d.errors.filter((e) => !/required|is required|needed/i.test(e));
    if (real.length) errors.push(...real);
    else out.details = d.value || {};
  }
  // Phase 3b: the price, payment accounts, refund policy and refund contact (free events only without ctx.paid.on)
  errors.push(...paidRules.cleanPaid(input, out, existing || {}, ctx));
  return { value: out, errors: [...new Set(errors)] };
}

/** What's still missing or wrong before the draft can go to review. now: a Date (tests) */
function submitErrors(c = {}, ctx = {}) {
  const now = ctx.now || new Date();
  const errors = [];
  if (!c.title || c.title.length < 5) errors.push("Add a title (at least 5 characters)");
  if (!c.description || c.description.length < 30) errors.push("Add a description (at least 30 characters)");
  if (!c.category) errors.push("Pick a category");
  if (!c.venue && !c.onlineLink) errors.push("Add a venue or an online link");
  if (c.venue && !c.city) errors.push("Add the city");
  if (c.audience === "university" && !c.audienceUniversity) errors.push("Choose the university for a university event");
  if (!c.startAt) errors.push("Add the start time");
  if (!c.endAt) errors.push("Add the end time");
  if (c.startAt && c.endAt && new Date(c.endAt) <= new Date(c.startAt)) errors.push("The end time must be after the start time");
  if (c.startAt && new Date(c.startAt) <= now && !ctx.published) errors.push("The start time must be in the future");
  if (c.registrationCloses && c.endAt && new Date(c.registrationCloses) > new Date(c.endAt)) errors.push("Registration must close before the event ends");
  if (c.image && !isOwnCover(c.image, ctx.workspaceId)) errors.push("Upload the cover image here");
  if (ctx.registeredCount && c.capacity != null && c.capacity < ctx.registeredCount) errors.push(`Capacity can't be lower than the ${ctx.registeredCount} seats already booked`);
  const d = validateDetails(c.category || "General", c.details || {});
  errors.push(...d.errors);
  const text = `${c.title || ""}\n${c.description || ""}\n${c.venue || ""}`;
  if (PAYMENT_TEXT.test(text)) errors.push("Remove payment details from the text (a paid event's accounts go in the payment section)");
  errors.push(...paidRules.paidSubmitErrors(c, ctx));
  if (CONTACT_TEXT.test(text)) errors.push("Remove e-mail addresses and phone numbers from the text (your public contact is in Settings)");
  return errors;
}

const SNAP = ["category", "title", "description", "image", "venue", "onlineLink", "city", "startAt", "endAt", "registrationCloses", "capacity", "questions", "details", "audience", "audienceUniversity", "fee", "paymentAccounts", "refundPolicy", "refundContact"];
const valueOf = (v) => (v instanceof Date ? v.toISOString() : v && typeof v === "object" ? JSON.stringify(v) : v ?? null);
const plain = (c) => (c && typeof c.toObject === "function" ? c.toObject() : c || {});
function changedFields(a, b) {
  const x = plain(a); const y = plain(b);
  return SNAP.filter((k) => JSON.stringify(valueOf(x[k] ?? null)) !== JSON.stringify(valueOf(y[k] ?? null)));
}
// after registrations exist: time, venue, capacity and questions changes are called out to the reviewer; time and
// venue changes are sent to the registered students when published
function sensitiveChanges(published, next, registeredCount = 0) {
  if (!published) return [];
  const ch = changedFields(published, next);
  const out = [];
  if (ch.some((k) => ["startAt", "endAt"].includes(k))) out.push("time");
  if (ch.some((k) => ["venue", "onlineLink", "city"].includes(k))) out.push("venue");
  if (ch.includes("capacity")) out.push("capacity");
  if (ch.includes("questions")) out.push("questions");
  if (ch.includes("registrationCloses")) out.push("registration_close");
  return registeredCount > 0 ? out : [];
}

const fmt = (d) => (d ? new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Karachi", weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", hour12: true }).format(new Date(d)) : "");
const displayDate = (start, end) => {
  if (!start) return "TBA";
  const s = fmt(start);
  if (!end) return s;
  const sameDay = new Date(new Date(start).getTime() + 5 * 3600e3).toISOString().slice(0, 10) === new Date(new Date(end).getTime() + 5 * 3600e3).toISOString().slice(0, 10);
  const e = sameDay ? new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Karachi", hour: "numeric", minute: "2-digit", hour12: true }).format(new Date(end)) : fmt(end);
  return `${s} – ${e}`;
};

/** The Event fields a publish writes (the event's id, ownership, counts and status are the publisher's) */
function toEventFields(content, workspace) {
  const c = plain(content);
  // fix/university-match-contact: no e-mail / WhatsApp on an organizer's form (the account's are used, shared only with
  // the student's consent): name, university, student ID and the organizer's own questions
  const form = validateRegistrationForm((c.questions || []).map((q) => ({ ...plain(q), store: "answers" })), { contact: false }).value;
  const closes = c.registrationCloses ? new Date(c.registrationCloses) : null;
  return {
    title: c.title,
    organizer: workspace.name,
    creatorName: workspace.name,
    city: c.city || (c.onlineLink && !c.venue ? "Online" : ""),
    type: c.category || "General",
    description: c.description || "",
    location: c.venue || (c.onlineLink ? "Online" : "Online/Venue TBD"),
    contact: workspace.publicContact || "",
    image: c.image || "https://images.unsplash.com/photo-1523240715632-d984bb4b970e?w=800",
    date: displayDate(c.startAt, c.endAt),
    startAt: c.startAt || null,
    endAt: c.endAt || null,
    parsedDate: c.endAt || c.startAt || null,
    deadline: closes ? `Register by ${closes.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Karachi" })}` : "Limited spots",
    registrationCloses: closes,
    capacity: c.capacity ?? null,
    registrationForm: form,
    details: { ...(c.details || {}), ...(c.onlineLink ? { onlineLink: c.onlineLink } : {}) },
    // Phase 3b: a paid draft's price, accounts and refund texts (a free draft: fee 0 and no accounts, as before)
    ...paidRules.paidEventFields(c),
    ticketTiers: [],
    registrationUrl: "",
    externalUrl: "",
    // Phase 2: the audience (an older draft without it is public)
    audience: c.audience === "university" && c.audienceUniversity ? "university" : "public",
    audienceUniversity: c.audience === "university" && c.audienceUniversity ? c.audienceUniversity : null,
    audienceUniversityName: c.audience === "university" && c.audienceUniversity ? c.audienceUniversityName || "" : "",
  };
}

module.exports = { CONTENT_RULES, REVIEW_CHECKLIST, QUESTION_TYPES, templates, templateNames, coverFolder, isOwnCover, cleanContent, submitErrors, changedFields, sensitiveChanges, toEventFields, displayDate, plain };
