// services/admissions/fields.js — checks and normalises an admission's fields (the editor, the import and the review
// queue all go through clean()). Returns { value, errors }: value holds only the fields given; errors is a list of
// { field, message } in plain words for the portal.
//   official links: https, on the university's own domains (University.officialDomains) or a government domain
//   (config/admissions.js); anything else is refused (owner's data rule)
const C = require("../../config/admissions");
const { isDay } = require("./status");

const clean = (s, max = 200) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const programmeKeyOf = (p) => clean(p, 200).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

function hostOf(url) {
  try {
    const u = new URL(String(url || "").trim());
    return u.protocol === "https:" ? u.hostname.toLowerCase().replace(/\.$/, "") : null;
  } catch {
    return null;
  }
}
const onDomain = (host, domain) => {
  const d = String(domain || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^\*?\./, "").replace(/\/.*$/, "");
  return !!d && (host === d || host.endsWith(`.${d}`));
};
/** is this an official link for this university? → null (fine) or the reason */
function officialProblem(url, university) {
  const host = hostOf(url);
  if (!host) return "must be a full https:// link";
  const domains = [...(university?.officialDomains || []), ...C.GOVERNMENT_DOMAINS, ...C.extraDomains()];
  if (domains.some((d) => onDomain(host, d))) return null;
  return (university?.officialDomains || []).length
    ? `${host} isn't one of ${university.name}'s official domains or a government site`
    : `${host} isn't a government site, and ${university?.name || "this university"} has no official domains yet (add them on the universities page)`;
}

const num = (v) => {
  if (v === "" || v === null || v === undefined) return null;
  const n = Number(String(v).replace(/,/g, "."));
  return Number.isFinite(n) ? n : NaN;
};

/**
 * input: the fields to set (any subset when partial; all required ones otherwise)
 * university: the University row (needed for the country and the link check)
 */
function cleanFields(input = {}, university, { partial = false } = {}) {
  const v = {};
  const errors = [];
  const err = (field, message) => errors.push({ field, message });
  const has = (k) => Object.prototype.hasOwnProperty.call(input, k);
  const need = (k) => !partial || has(k);

  if (university) {
    v.university = university._id;
    v.universityName = university.name;
    v.country = String(university.country || "PK").toUpperCase();
    if (!partial || has("city")) v.city = clean(input.city, 80) || university.city || "";
  }
  if (need("intake")) {
    const s = clean(input.intake, 10);
    if (!/^\d{4}\/\d{2}$/.test(s) || (Number(s.slice(0, 4)) + 1) % 100 !== Number(s.slice(5))) err("intake", "Intake must look like 2027/28");
    else v.intake = s;
  }
  if (need("call")) {
    const s = clean(input.call, 20).toLowerCase();
    if (!C.CALLS.includes(s)) err("call", `Call must be one of: ${C.CALLS.join(", ")}`);
    else v.call = s;
  }
  if (need("level")) {
    const s = clean(input.level, 20).toLowerCase().replace(/[\s-]+/g, "_");
    const map = { bachelors: "bachelor", masters: "master", single_cycle_master: "single_cycle", ciclo_unico: "single_cycle", doctorate: "phd" };
    const lvl = map[s] || s;
    if (!C.LEVELS.includes(lvl)) err("level", `Level must be one of: ${C.LEVELS.join(", ")}`);
    else v.level = lvl;
  }
  if (has("programme") || !partial) {
    v.programme = clean(input.programme, 200);
    v.programmeKey = programmeKeyOf(v.programme);
  }
  for (const k of ["opens", "deadline"]) {
    if (!has(k) && partial) continue;
    const s = clean(input[k], 20);
    if (!s) v[k] = null;
    else if (!isDay(s)) err(k, `${k === "opens" ? "Opens" : "Deadline"} must be a date like 2027-03-31, or blank`);
    else v[k] = s;
  }
  if (!errors.some((e) => e.field === "opens" || e.field === "deadline") && v.opens && v.deadline && v.opens > v.deadline) err("deadline", "Deadline is before the opening date");
  if (has("deadlineTime") || !partial) {
    const s = clean(input.deadlineTime, 5);
    if (s && !/^([01]\d|2[0-3]):[0-5]\d$/.test(s)) err("deadlineTime", "Deadline time must look like 13:00, or blank");
    else v.deadlineTime = s;
  }
  if (has("timezone") || !partial) {
    const tz = clean(input.timezone, 60) || C.DEFAULT_TZ;
    try { new Intl.DateTimeFormat("en", { timeZone: tz }); v.timezone = tz; } catch { err("timezone", "Unknown time zone"); }
  }
  if (has("fee") || !partial) {
    const f = input.fee || {};
    const none = f.none === true || f.none === "true" || f.none === "yes";
    const amount = num(f.amount);
    const currency = clean(f.currency, 3).toUpperCase();
    if (none && amount) err("fee", "Choose either a fee or no fee, not both");
    else if (none) v.fee = { none: true, amount: null, currency: "" };
    else if (amount === null) err("fee", "Give the application fee and currency, or mark it no fee");
    else if (Number.isNaN(amount) || amount < 0) err("fee", "Fee must be a number");
    else if (!/^[A-Z]{3}$/.test(currency)) err("fee", "Fee currency must be a 3-letter code like EUR");
    else v.fee = { none: false, amount, currency };
  }
  if (has("english") || !partial) {
    const e = input.english || {};
    const tests = [];
    for (const t of Array.isArray(e.tests) ? e.tests : []) {
      const name = C.TESTS.find((x) => x.toLowerCase() === clean(t?.test, 20).toLowerCase().replace(/\s+/g, "_").replace(/^toefl$/, "toefl_ibt"));
      const min = num(t?.min);
      if (!name) err("english", `Unknown English test "${clean(t?.test, 20)}" (use ${C.TESTS.join(", ")})`);
      else if (min === null || Number.isNaN(min) || min <= 0) err("english", `${name} needs a minimum score`);
      else tests.push({ test: name, min });
    }
    const moi = clean(e.moiAccepted, 10).toLowerCase() || "unknown";
    if (!C.MOI.includes(moi)) err("english", "MOI / English proficiency letter accepted must be yes, no or unknown");
    v.english = { tests, moiAccepted: C.MOI.includes(moi) ? moi : "unknown" };
  }
  if (has("cgpa") || !partial) {
    const out = [];
    for (const c of Array.isArray(input.cgpa) ? input.cgpa : []) {
      const min = num(c?.min);
      const scale = num(c?.scale) ?? 4;
      const appliesTo = clean(c?.appliesTo, 3).toUpperCase() || "ALL";
      if (min === null || Number.isNaN(min) || min <= 0) { err("cgpa", "Minimum CGPA must be a number"); continue; }
      if (!C.CGPA_SCALES.includes(scale)) { err("cgpa", `CGPA scale must be one of ${C.CGPA_SCALES.join(", ")}`); continue; }
      if (min > scale) { err("cgpa", `Minimum CGPA ${min} is above its scale ${scale}`); continue; }
      if (appliesTo !== "ALL" && !/^[A-Z]{2}$/.test(appliesTo)) { err("cgpa", "CGPA \"applies to\" must be all or a country code like PK"); continue; }
      out.push({ min, scale, appliesTo: appliesTo === "ALL" ? "all" : appliesTo });
    }
    v.cgpa = out;
  }
  if (has("extraSteps") || !partial) {
    const out = [];
    for (const s of Array.isArray(input.extraSteps) ? input.extraSteps : []) {
      const kind = clean(s?.kind, 20).toLowerCase();
      if (!C.STEP_KINDS.includes(kind)) { err("extraSteps", `Unknown extra step "${clean(s?.kind, 20)}" (use ${C.STEP_KINDS.join(", ")})`); continue; }
      const url = clean(s?.url, 500);
      const deadline = clean(s?.deadline, 20) || null;
      if (url) { const p = officialProblem(url, university); if (p) { err("extraSteps", `${C.LABELS.step[kind]} link ${p}`); continue; } }
      if (deadline && !isDay(deadline)) { err("extraSteps", `${C.LABELS.step[kind]} deadline must be a date like 2027-03-31`); continue; }
      out.push({ kind, label: clean(s?.label, 120), url, deadline });
    }
    v.extraSteps = out;
  }
  if (has("documents") || !partial) v.documents = (Array.isArray(input.documents) ? input.documents : []).map((d) => clean(d, 200)).filter(Boolean).slice(0, 40);
  for (const k of ["applyUrl", "sourceUrl"]) {
    if (!has(k) && partial) continue;
    const url = clean(input[k], 500);
    const label = k === "applyUrl" ? "Apply link" : "Source link";
    if (!url) { err(k, `${label} is required (the official page)`); continue; }
    const p = officialProblem(url, university);
    if (p) err(k, `${label} ${p}`);
    else v[k] = url;
  }
  if (has("notes") || !partial) v.notes = clean(input.notes, 1000);
  if (has("isEstimate") || !partial) v.isEstimate = input.isEstimate === true || input.isEstimate === "true" || input.isEstimate === "yes";
  return { value: v, errors };
}

// the fields an admin may change (the review queue compares and applies these)
const EDITABLE = ["city", "intake", "call", "level", "programme", "opens", "deadline", "deadlineTime", "timezone", "fee", "english", "cgpa", "extraSteps", "documents", "applyUrl", "sourceUrl", "notes"];

module.exports = { cleanFields, officialProblem, hostOf, programmeKeyOf, EDITABLE };
