// services/admissions/view.js — what the app and the portal see of an admission (feat/admissions).
//   card(a)            the list row: status, dates, fee, English, CGPA, extra-step kinds, last verified
//   detail(a)          everything (links, documents, steps, notes)
//   related(a)         active scholarship / exchange programmes at the same university or in the same country
//   countryName(code)  "IT" → "Italy"
const Exchange = require("../../models/Exchange");
const { keyOf } = require("../universities");
const { statusOf } = require("./status");
const C = require("../../config/admissions");

let names = null;
function countryName(code) {
  const c = String(code || "").toUpperCase();
  try { names = names || new Intl.DisplayNames(["en"], { type: "region" }); return names.of(c) || c; } catch { return c; }
}

const id = (x) => (x ? String(x) : null);

function card(a, now = new Date()) {
  const status = statusOf(a, now);
  return {
    id: id(a._id),
    university: { id: id(a.university?._id || a.university), name: a.universityName },
    country: a.country,
    countryName: countryName(a.country),
    city: a.city || "",
    intake: a.intake,
    call: a.call,
    callLabel: C.LABELS.call[a.call] || a.call,
    level: a.level,
    levelLabel: C.LABELS.level[a.level] || a.level,
    programme: a.programme || "",
    opens: a.opens || null,
    deadline: a.deadline || null,
    deadlineTime: a.deadlineTime || "",
    timezone: a.timezone || C.DEFAULT_TZ,
    status,
    isEstimate: !!a.isEstimate,
    estimateNote: a.isEstimate ? `expected: based on last cycle's dates, not confirmed yet` : "",
    fee: a.fee?.none ? { none: true } : { none: false, amount: a.fee?.amount ?? null, currency: a.fee?.currency || "" },
    english: { tests: (a.english?.tests || []).map((t) => ({ test: t.test, min: t.min })), moiAccepted: a.english?.moiAccepted || "unknown" },
    cgpa: (a.cgpa || []).map((c) => ({ min: c.min, scale: c.scale, appliesTo: c.appliesTo })),
    steps: (a.extraSteps || []).map((s) => s.kind),
    lastVerifiedAt: a.lastVerifiedAt || null,
  };
}

function detail(a, now = new Date()) {
  return {
    ...card(a, now),
    extraSteps: (a.extraSteps || []).map((s) => ({ kind: s.kind, label: s.label || C.LABELS.step[s.kind] || s.kind, url: s.url || "", deadline: s.deadline || null })),
    documents: a.documents || [],
    applyUrl: a.applyUrl,
    sourceUrl: a.sourceUrl,
    notes: a.notes || "",
  };
}

/** active programmes with a scholarship (or any programme) at this university, then in this country; up to 10 */
async function related(a, university = null) {
  const keys = new Set([a.universityName, university?.name, university?.shortName, ...(university?.aliases || [])].map(keyOf).filter(Boolean));
  const country = keyOf(countryName(a.country));
  const list = await Exchange.find({ active: true }).populate("scholarship").lean();
  const sameUni = [];
  const sameCountry = [];
  for (const p of list) {
    const view = {
      id: id(p._id), title: p.title, university: p.university, location: p.location, deadline: p.deadline,
      scholarship: p.scholarship && p.scholarship.active !== false ? { name: p.scholarship.name, amount: p.scholarship.amount || "", currency: p.scholarship.currency || "", deadline: p.scholarship.deadline || null } : null,
    };
    if (keys.has(keyOf(p.university))) sameUni.push({ ...view, match: "university" });
    else if (country && keyOf(p.location).split(" ").join(" ").includes(country)) sameCountry.push({ ...view, match: "country" });
  }
  const byScholarship = (x, y) => (y.scholarship ? 1 : 0) - (x.scholarship ? 1 : 0);
  return [...sameUni.sort(byScholarship), ...sameCountry.sort(byScholarship)].slice(0, 10);
}

module.exports = { card, detail, related, countryName };
