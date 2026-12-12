const { citySlugOf } = require("./jobCities");
// services/jobs/csvJobImporter.js
// ============================================================
// Reusable Job CSV/XLSX Importer Service
// ============================================================
// Parses CSV and XLSX job/internship files, normalizes fields,
// checks MongoDB for existing jobs (updates if existing, creates if new),
// and triggers OpenAI embedding generation for saved jobs.
// ============================================================

const XLSX = require('xlsx');
const Job = require('../../models/Job');
const { generateJobEmbedding } = require('../jobEmbeddingService');

// Category mapping helper
function mapCategory(department, title) {
  const text = `${department || ''} ${title || ''}`.toLowerCase();
  if (text.includes('cs') || text.includes('software') || text.includes('it') || text.includes('tech') || text.includes('computer') || text.includes('web') || text.includes('developer') || text.includes('robotics') || text.includes('ai')) {
    return 'Technology';
  }
  if (text.includes('market') || text.includes('digital') || text.includes('social media') || text.includes('copywrit') || text.includes('media') || text.includes('adcom') || text.includes('brand')) {
    return 'Marketing';
  }
  if (text.includes('sale') || text.includes('business dev') || text.includes('call center')) {
    return 'Sales';
  }
  if (text.includes('finance') || text.includes('account') || text.includes('audit') || text.includes('tax') || text.includes('bank') || text.includes('banking') || text.includes('fintech')) {
    return 'Finance';
  }
  if (text.includes('hr') || text.includes('human') || text.includes('recruit') || text.includes('talent')) {
    return 'HR';
  }
  if (text.includes('design') || text.includes('graphics') || text.includes('ui') || text.includes('ux') || text.includes('creative') || text.includes('video') || text.includes('editing')) {
    return 'Design';
  }
  if (text.includes('operation') || text.includes('logistics') || text.includes('supply') || text.includes('admin') || text.includes('office') || text.includes('e-commerce') || text.includes('amazon') || text.includes('customer')) {
    return 'Operations';
  }
  return 'Other';
}

// Location type mapping helper
function mapLocationType(location) {
  const loc = (location || '').toLowerCase();
  if (loc.includes('remote')) return 'Remote';
  if (loc.includes('hybrid')) return 'Hybrid';
  return 'On-site';
}

// Job Type mapping helper
function mapJobType(rawType) {
  const typeStr = (rawType || '').toLowerCase();
  if (typeStr.includes('intern') || typeStr.includes('internship')) {
    return 'Internship';
  }
  if (typeStr.includes('contract')) {
    return 'Contract';
  }
  if (typeStr.includes('part-time') || typeStr.includes('part time')) {
    return 'Part-time';
  }
  if (typeStr.includes('temporary')) {
    return 'Temporary';
  }
  return 'Full-time';
}

const jobSkills = require('./skills');

// The row's skills column, if it has one (any of these names)
const SKILL_COLUMNS = ['Skills', 'skills', 'Required Skills', 'required_skills', 'Skill Tags', 'skill_tags'];
function skillsCell(row) {
  for (const k of SKILL_COLUMNS) if (row[k] !== undefined && String(row[k]).trim() !== '') return String(row[k]);
  return null;
}

// Extract skill tags from title & department (rows without a skills column)
function extractSkills(title, department, audience) {
  const text = `${title} ${department} ${audience}`.toLowerCase();
  const skillKeywords = [
    'Python', 'JavaScript', 'React', 'Node.js', 'Web Development', 'Full Stack',
    'AI', 'Data Analyst', 'Blockchain', 'Robotics', 'Finance', 'Taxation',
    'Accounting', 'Audit', 'Digital Marketing', 'Social Media', 'Copywriting',
    'Video Editing', 'Customer Support', 'Sales', 'E-commerce', 'Amazon',
    'Human Resources', 'Supply Chain', 'Media Planning', 'Software Engineering'
  ];
  
  const skills = [];
  skillKeywords.forEach(keyword => {
    if (text.includes(keyword.toLowerCase())) {
      skills.push(keyword);
    }
  });

  if (skills.length === 0) {
    if (department) skills.push(department.trim());
  }
  return [...new Set(skills)];
}

/**
 * Parses and imports jobs from a CSV or XLSX file path or Buffer.
 * Upserts matching jobs into MongoDB and triggers background vector embedding.
 * 
 * @param {string|Buffer} filePathOrBuffer - Path to .csv/.xlsx file OR File Buffer
 * @param {string} [originalFilename=''] - Optional original filename for file extension detection
 * Skills: the row's skills column (split like a paste: commas, semicolons, new lines, " - ", bullets; never inside
 * brackets), else tags found in the title / department. A row whose skills break the rules (more than 15, or one over
 * 40 characters) is NOT saved: it's listed in "rejected" with its spreadsheet row number and the reason.
 * @param {object} [opts]
 * @param {{ userId, email, companyName }} [opts.owner] an employer's upload: the jobs are theirs (postedBy, their e-mail,
 *   in-app applications, a missing Company column = their company) and only their own jobs are updated. Without an
 *   owner (tdc's own upload) only jobs without an owner are updated: an employer's job is never touched.
 * @param {() => Promise<boolean>} [opts.beforeCreate] asked before each new job; false = the row isn't saved and is
 *   listed in "rejected" with opts.limitReason
 * @param {boolean} [opts.extendDeadline=true] false: an updated job keeps its deadline and active state
 * @param {boolean} [opts.pendingVerification=false] the employer's company isn't verified yet: new jobs wait (not
 *   live) until tdc approves it (services/jobs/jobStatus.js publishPending); a waiting job is never switched on here
 * @returns {Promise<{ created: number, updated: number, skipped: number, rejected: Array<{ row, title, company, reason }> }>}
 */
async function importJobsFromFile(filePathOrBuffer, originalFilename = '', opts = {}) {
  const owner = opts.owner && opts.owner.userId ? opts.owner : null;
  const extendDeadline = opts.extendDeadline !== false;
  let workbook;

  if (Buffer.isBuffer(filePathOrBuffer)) {
    workbook = XLSX.read(filePathOrBuffer, { type: 'buffer', cellDates: true });
  } else if (typeof filePathOrBuffer === 'string') {
    workbook = XLSX.readFile(filePathOrBuffer, { cellDates: true });
  } else {
    throw new Error('Invalid input: Expected file path string or Buffer.');
  }

  const sheetName = workbook.SheetNames[0];
  if (!sheetName) {
    return { created: 0, updated: 0, skipped: 0, rejected: [] };
  }

  const worksheet = workbook.Sheets[sheetName];
  const allRows = XLSX.utils.sheet_to_json(worksheet, { defval: '' });

  let createdCount = 0;
  let updatedCount = 0;
  let skippedCount = 0;
  const rejected = [];
  const processedKeys = new Set();

  for (let index = 0; index < allRows.length; index++) {
    const row = allRows[index];
    const rowNumber = index + 2; // the header is row 1
    // Flexible column-name fallback matching
    const companyName = (
      row['Company'] || row['company'] || row['Company Name'] || row['company_name'] || (owner && owner.companyName) || ''
    ).toString().trim();

    const title = (
      row['Job Title / Program'] || row['Title'] || row['Job Title'] || 
      row['Internship Title'] || row['job_title'] || row['title'] || ''
    ).toString().trim();

    const department = (
      row['Department'] || row['department'] || 'General'
    ).toString().trim();

    const rawType = (
      row['Job Type'] || row['job_type'] || 'Internship'
    ).toString().trim();

    const audience = (
      row['Target Audience'] || row['target_audience'] || ''
    ).toString().trim();

    const applyLink = (
      row['Application Link / Method'] || row['Application Link'] || 
      row['Backup Search Link'] || row['Link'] || row['link'] || ''
    ).toString().trim();

    const csvCity = row.City || row.city;
    const location = (
      row['Location'] || row['location'] || csvCity || 'Pakistan'
    ).toString().trim();

    // Required fields check
    if (!title || !companyName) {
      skippedCount++;
      continue;
    }

    // Deduplication check within current file loop
    const dupKey = `${companyName.toLowerCase()}_${title.toLowerCase()}_${location.toLowerCase()}`;
    if (processedKeys.has(dupKey)) {
      skippedCount++;
      continue;
    }
    processedKeys.add(dupKey);

    const category = mapCategory(department, title);
    const locationType = mapLocationType(location);
    const jobType = mapJobType(rawType);
    const cell = skillsCell(row);
    // typed skills are checked (a bad row is reported); derived ones just leave out a tag that is too long
    const derived = cell === null ? jobSkills.cleanSkills(extractSkills(title, department, audience)).skills.filter((x) => x.length <= jobSkills.MAX_SKILL_LENGTH) : null;
    const checked = cell !== null ? jobSkills.cleanSkills(jobSkills.splitSkillText(cell)) : { skills: derived, errors: [] };
    if (checked.errors.length) {
      rejected.push({ row: rowNumber, title, company: companyName, reason: jobSkills.skillsMessage(checked.errors) });
      continue;
    }
    const skills = checked.skills;

    let description = `${title} at ${companyName}.\n\nDepartment: ${department}`;
    if (audience) description += `\nTarget Audience: ${audience}`;
    if (rawType) description += `\nOpportunity Type: ${rawType}`;
    if (applyLink) description += `\nApply URL: ${applyLink}`;

    const jobData = {
      title,
      companyName,
      department,
      category,
      location,
      citySlug: citySlugOf(csvCity || location),
      locationType,
      type: jobType,
      salary: 'Competitive',
      email: (owner && owner.email) || 'careers@deftcrew.com',
      description: description.trim(),
      skills,
      requirements: audience ? [audience] : ['Relevant qualification or experience'],
      // an employer's own jobs take applications in the app (their pipeline); tdc's uploads link out
      isExternal: !owner,
      externalUrl: applyLink,
      ...(owner ? { postedBy: owner.userId, companyLogo: owner.companyLogo || '' } : {}),
      source: 'manual',
      active: !opts.pendingVerification,
      pendingVerification: !!opts.pendingVerification,
      // Default application deadline set to 60 days from upload date
      applicationDeadline: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000)
    };

    // Database duplicate check (upsert matching title + companyName + location)
    // only the uploader's own jobs (an employer's) or jobs without an owner (tdc's upload); never a deleted one
    const existingJob = await Job.findOne({
      title: jobData.title,
      companyName: jobData.companyName,
      location: jobData.location,
      postedBy: owner ? owner.userId : null,
      archivedAt: null
    });

    let savedJob;
    if (existingJob) {
      existingJob.department = jobData.department;
      existingJob.category = jobData.category;
      existingJob.locationType = jobData.locationType;
      if (jobData.citySlug) existingJob.citySlug = jobData.citySlug;
      existingJob.type = jobData.type;
      existingJob.description = jobData.description;
      existingJob.skills = jobData.skills;
      existingJob.requirements = jobData.requirements;
      existingJob.externalUrl = jobData.externalUrl;
      if (extendDeadline && !existingJob.pendingVerification) {
        existingJob.active = true;
        existingJob.closedAt = null;
        existingJob.closedReason = '';
        existingJob.applicationDeadline = jobData.applicationDeadline;
      }
      existingJob.updatedAt = Date.now();

      savedJob = await existingJob.save();
      updatedCount++;
    } else {
      if (opts.beforeCreate && !(await opts.beforeCreate())) {
        rejected.push({ row: rowNumber, title, company: companyName, reason: opts.limitReason || 'posting limit reached' });
        continue;
      }
      const newJob = new Job(jobData);
      savedJob = await newJob.save();
      createdCount++;
    }

    // Trigger AI vector embedding generation if OpenAI API key is present
    if (savedJob && process.env.OPENAI_API_KEY) {
      setImmediate(() => generateJobEmbedding(savedJob._id.toString()));
    }
  }

  return {
    created: createdCount,
    updated: updatedCount,
    skipped: skippedCount,
    rejected
  };
}

module.exports = {
  importJobsFromFile,
  mapCategory,
  mapLocationType,
  mapJobType,
  extractSkills,
  skillsCell
};
