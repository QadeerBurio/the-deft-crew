// config/admissions.js — the fixed lists for the admissions tracker (feat/admissions, flag admissionsV1).
// Data rule (owner): only official university / government sources, never copied third-party tables. An apply,
// source or extra-step link must be https and on one of the university's own domains (University.officialDomains) or
// on a government domain below. More government / regional scholarship (DSU) agency domains: the Railway variable
// ADMISSIONS_OFFICIAL_DOMAINS="domain-a.it,domain-b.it" (a restart applies it), added only after checking they are
// the official agency.
const CALLS = ["first", "second", "third", "limited", "rolling"];
const LEVELS = ["bachelor", "master", "single_cycle", "phd", "foundation"];
const STATES = ["draft", "published", "archived"];
const MOI = ["yes", "no", "unknown"];
const TESTS = ["IELTS", "TOEFL_iBT", "PTE", "Duolingo", "Cambridge"];
const STEP_KINDS = ["universitaly", "dsu", "cimea", "visa", "other"];
const CGPA_SCALES = [4, 5, 10, 100];

const LABELS = {
  call: { first: "first call", second: "second call", third: "third call", limited: "limited call", rolling: "rolling" },
  level: { bachelor: "bachelor", master: "master", single_cycle: "single-cycle master", phd: "phd", foundation: "foundation" },
  step: { universitaly: "Universitaly pre-enrolment", dsu: "DSU regional scholarship", cimea: "CIMEA / statement of comparability", visa: "study visa", other: "other" },
};

// government and national portals (official sources that aren't a university)
const GOVERNMENT_DOMAINS = [
  "universitaly.it",       // the Italian ministry's university portal (pre-enrolment)
  "studyinitaly.esteri.it", // Italian foreign ministry, study visas
  "esteri.it",
  "mur.gov.it",            // Italian ministry of universities and research
  "gov.it",
  "cimea.it",              // Italian ENIC-NARIC centre (statements of comparability)
];

function extraDomains() {
  return String(process.env.ADMISSIONS_OFFICIAL_DOMAINS || "")
    .split(/[\s,;]+/).map((d) => d.trim().toLowerCase().replace(/^\*?\./, "")).filter((d) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d));
}

const REMINDER_DAYS = [14, 7, 1]; // before the deadline; 1 day = personal (no daily cap), 14 / 7 = relevant
const CLOSING_SOON_DAYS = 14;
const STALE_DAYS = 30;
const DEFAULT_TZ = "Europe/Rome";

module.exports = {
  CALLS, LEVELS, STATES, MOI, TESTS, STEP_KINDS, CGPA_SCALES, LABELS,
  GOVERNMENT_DOMAINS, extraDomains, REMINDER_DAYS, CLOSING_SOON_DAYS, STALE_DAYS, DEFAULT_TZ,
};
