// services/jobsWeb/publicJobs.js — the jobs site's job lists (feat/jobs-public-api, flag jobsSiteV1).
// The same jobs as the app's list (GET /api/jobs/public/all: live, before their deadline, import batch not expired,
// in Pakistan or remote), minus jobs held after reports (reportHold). Differences from that route, on purpose:
//   - only listed fields go out (toPublic): never the contact email, who posted it, import bookkeeping, counts
//   - nothing is counted: a list or a page view doesn't add to Job.views (crawlers and previews would inflate it)
//   - the search text is matched literally (escaped), never as a pattern
// Filters (all optional): q, city (a slug from CITIES), kind (internship | job), category (Job's 8), remote (1),
// paid (1), posted (1 | 7 | 30 days), page, limit (max 50).
// paid: no field says it, so it's read from the salary: a number above 0 (salaryMin / salaryMax) or digits in the
// salary text, and never "unpaid" / "no stipend". "Competitive", "negotiable", empty = not known (left out by paid=1).
const Job = require("../../models/Job");

const { CITIES, citySlugOf, cityFilter, escapeRe } = require("../jobs/jobCities");
const CATEGORIES = ["Technology", "Marketing", "Sales", "Finance", "HR", "Operations", "Design", "Other"];
// the app's Pakistan scope (routes/jobs.routes.js public/all), unchanged
const PAKISTAN = new RegExp(`pakistan|${CITIES.join("|")}|pk|remote`, "i");
const UNPAID = /\bunpaid\b|\bno (stipend|salary|pay)\b|\bvolunteer\b/i;
const MAX_LIMIT = 50;

const slugify = (s) => String(s || "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);

/** live and listable now (what the app lists) */
function liveQuery(now = new Date()) {
  return {
    active: true,
    archivedAt: null,
    pendingVerification: { $ne: true },
    reportHold: { $ne: true },
    applicationDeadline: { $gte: now },
    $or: [{ batchExpiresAt: { $gte: now } }, { batchExpiresAt: { $exists: false } }, { batchExpiresAt: null }],
    $and: [{ $or: [{ citySlug: { $in: CITIES } }, { location: { $regex: PAKISTAN.source, $options: "i" } }] }],
  };
}

const PAID_QUERY = {
  $and: [
    { $or: [{ salaryMin: { $gt: 0 } }, { salaryMax: { $gt: 0 } }, { salary: { $regex: "\\d" } }] },
    { salary: { $not: UNPAID } },
  ],
};

/** the Mongo query for a list request; unknown values are ignored (never an error) */
function listQuery(f = {}, now = new Date()) {
  const q = liveQuery(now);
  const and = q.$and.slice();
  const text = String(f.q || "").trim().slice(0, 80);
  if (text) {
    const re = { $regex: escapeRe(text), $options: "i" };
    and.push({ $or: [{ title: re }, { companyName: re }, { department: re }, { category: re }, { skills: re }, { location: re }, { citySlug: re }] });
  }
  const city = String(f.city || "").toLowerCase();
  if (CITIES.includes(city)) and.push(cityFilter(city));
  if (f.kind === "internship") q.type = "Internship";
  else if (f.kind === "job") q.type = { $ne: "Internship" };
  if (CATEGORIES.includes(f.category)) q.category = f.category;
  if (String(f.remote) === "1" || f.remote === true) q.locationType = "Remote";
  if (String(f.paid) === "1" || f.paid === true) and.push(PAID_QUERY);
  const days = Number(f.posted);
  if ([1, 7, 30].includes(days)) q.createdAt = { $gte: new Date(now.getTime() - days * 864e5) };
  if (and.length) q.$and = and;
  return q;
}

const cityOf = citySlugOf;
function paidOf(job) {
  const text = String(job.salary || "");
  if (UNPAID.test(text)) return "unpaid";
  if (job.salaryMin > 0 || job.salaryMax > 0 || /\d/.test(text)) return "paid";
  return "unspecified";
}
function statusOf(job, now = new Date()) {
  if (!job.active || (job.applicationDeadline && new Date(job.applicationDeadline) < now)) return "closed";
  if (job.batchExpiresAt && new Date(job.batchExpiresAt) < now) return "closed";
  return "open";
}

const SELECT = "title department category location locationType type salary salaryMin salaryMax currency description requirements responsibilities benefits experienceLevel minExperience education skills active featured urgent applicationDeadline companyName companyLogo companyWebsite isExternal externalUrl batchExpiresAt createdAt publishedAt";
const SELECT_LIST = "title department category location locationType type salary salaryMin salaryMax currency experienceLevel skills active featured urgent applicationDeadline companyName companyLogo isExternal externalUrl batchExpiresAt createdAt publishedAt";
const safeUrl = (u) => (/^https?:\/\//i.test(String(u || "")) ? String(u) : "");

/** a job as the public sees it: listed fields only */
function toPublic(job, { full = true, now = new Date() } = {}) {
  const out = {
    id: String(job._id),
    title: job.title,
    company: { name: job.companyName || "", slug: slugify(job.companyName), logo: safeUrl(job.companyLogo) },
    location: job.location || "",
    city: job.citySlug ?? cityOf(job.location),
    remote: job.locationType === "Remote",
    locationType: job.locationType,
    type: job.type,
    kind: job.type === "Internship" ? "internship" : "job",
    category: job.category,
    department: job.department || "",
    salary: job.salary || "",
    salaryMin: job.salaryMin || 0,
    salaryMax: job.salaryMax || 0,
    currency: job.currency || "PKR",
    paid: paidOf(job),
    experienceLevel: job.experienceLevel,
    skills: (job.skills || []).slice(0, 15),
    featured: !!job.featured,
    urgent: !!job.urgent,
    postedAt: job.publishedAt || job.createdAt || null,
    deadline: job.applicationDeadline || null,
    status: statusOf(job, now),
    // imported jobs: "Apply on company site" (the source link); everything else applies on tdc
    external: !!job.isExternal,
    applyUrl: job.isExternal ? safeUrl(job.externalUrl) : "",
  };
  if (full) {
    out.company.website = safeUrl(job.companyWebsite);
    Object.assign(out, {
      description: job.description || "",
      requirements: job.requirements || [],
      responsibilities: job.responsibilities || [],
      benefits: job.benefits || [],
      education: job.education || "",
      minExperience: job.minExperience || 0,
    });
  }
  return out;
}

const SORT = { featured: -1, urgent: -1, createdAt: -1, _id: 1 };

async function list(f = {}, now = new Date()) {
  const limit = Math.min(MAX_LIMIT, Math.max(1, parseInt(f.limit, 10) || 20));
  const page = Math.min(500, Math.max(1, parseInt(f.page, 10) || 1));
  const q = { ...listQuery(f, now), ...(await require("../suspension").ownerNin("postedBy")) }; // feat/account-suspension: suspended employers' jobs hidden
  const [jobs, total] = await Promise.all([
    Job.find(q).select(SELECT_LIST).sort(SORT).skip((page - 1) * limit).limit(limit).lean(),
    Job.countDocuments(q),
  ]);
  return { jobs: jobs.map((j) => toPublic(j, { full: false, now })), total, page, totalPages: Math.ceil(total / limit), limit };
}

/** one job: open or closed (the page says "closed"); null when deleted, held, waiting for verification or not listable */
async function one(id, now = new Date()) {
  if (!/^[0-9a-f]{24}$/i.test(String(id || ""))) return null;
  const job = await Job.findById(id).select(`${SELECT} archivedAt pendingVerification reportHold`).lean();
  if (!job || job.archivedAt || job.pendingVerification || job.reportHold) return null;
  if (!PAKISTAN.test(String(job.location || ""))) return null;
  if (await require("../suspension").hiddenJobIds().then((ids) => ids.has(String(job._id)))) return null; // feat/account-suspension
  return toPublic(job, { now });
}

/** a company's page: its name, logo, website and open jobs (from its jobs: there is no public company record) */
async function company(slug, now = new Date()) {
  const s = slugify(slug);
  if (!s) return null;
  const parts = s.split("-").filter(Boolean).map(escapeRe);
  const q = { ...liveQuery(now), ...(await require("../suspension").ownerNin("postedBy")), companyName: { $regex: `^[^a-z0-9]*${parts.join("[^a-z0-9]+")}[^a-z0-9]*$`, $options: "i" } };
  const jobs = await Job.find(q).select(SELECT_LIST + " companyWebsite").sort(SORT).limit(100).lean();
  const mine = jobs.filter((j) => slugify(j.companyName) === s);
  if (!mine.length) return null;
  const withLogo = mine.find((j) => safeUrl(j.companyLogo)) || mine[0];
  const withSite = mine.find((j) => safeUrl(j.companyWebsite));
  return {
    company: { name: mine[0].companyName, slug: s, logo: safeUrl(withLogo.companyLogo), website: withSite ? safeUrl(withSite.companyWebsite) : "" },
    jobs: mine.map((j) => toPublic(j, { full: false, now })),
  };
}

// counts for the filters (cities, categories, internships): cached 5 minutes (one set for everyone)
let facetCache = { at: 0, value: null };
async function facets(now = new Date()) {
  if (facetCache.value && now.getTime() - facetCache.at < 5 * 60e3) return facetCache.value;
  const base = { ...liveQuery(now), ...(await require("../suspension").ownerNin("postedBy")) }; // suspension batch 2: counts match the list
  const [byCategory, internships, remote, total, ...byCity] = await Promise.all([
    Promise.all(CATEGORIES.map((c) => Job.countDocuments({ ...base, category: c }))),
    Job.countDocuments({ ...base, type: "Internship" }),
    Job.countDocuments({ ...base, locationType: "Remote" }),
    Job.countDocuments(base),
    ...CITIES.map((c) => Job.countDocuments({ ...base, $and: [...base.$and, cityFilter(c)] })),
  ]);
  const value = {
    total,
    internships,
    remote,
    categories: CATEGORIES.map((c, i) => ({ value: c, count: byCategory[i] })),
    cities: CITIES.map((c, i) => ({ value: c, label: c[0].toUpperCase() + c.slice(1), count: byCity[i] })).filter((x) => x.count > 0),
  };
  facetCache = { at: now.getTime(), value };
  return value;
}
const _resetCache = () => { facetCache = { at: 0, value: null }; };

module.exports = { CITIES, CATEGORIES, PAKISTAN, liveQuery, listQuery, list, one, company, facets, toPublic, paidOf, cityOf, statusOf, slugify, escapeRe, _resetCache };
