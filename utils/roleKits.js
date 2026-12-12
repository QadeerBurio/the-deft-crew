// utils/roleKits.js — resume coach v3 (flag resumeCoachV3): one kit per target role we list.
//   kitFor(targetRole) → the kit, or null when the role isn't one of ours (the coach then asks generic questions)
//   kit: { key, label, match, joggers: [{ q, section }] (3, asked in discovery), core: [skill names] (what a
//          recruiter expects; used for fit and skill suggestions), keywords (relevance of an entry), examples (2
//          bullets, shown as examples only, never written onto a resume), projectHint (the project question) }
//   GENERIC_JOGGERS: asked after the kit's 3 when the student has fewer than 2 solid entries (max 3)
//   degreeFamily(degree) → "cs" | "business" | "design" | "other"   (the tech-fit challenge)
'use strict';

const KITS = [
  {
    key: 'smm', label: 'social media / marketing',
    match: /\b(social media|smm|marketing|content|brand|digital|community|influencer|copywrit|seo|advertis|media)\b/i,
    joggers: [
      { q: 'Have you ever run or posted for a page: a society, a small business, a friend\'s shop or your own? Which page, and what did you post?', section: 'activities' },
      { q: 'Did you make posts, reels, videos or designs for anyone, for a class or a client? What were they for?', section: 'projects' },
      { q: 'Any class campaign, brand analysis or marketing plan? Which brand or product was it about?', section: 'projects' },
    ],
    core: ['Social Media Management', 'Content Creation', 'Canva', 'Copywriting', 'Meta Business Suite', 'Market Research', 'Google Analytics', 'Communication'],
    keywords: /\b(social media|instagram|facebook|tiktok|youtube|linkedin|post|posts|reel|reels|content|campaign|brand|marketing|audience|followers|engagement|canva|caption|page|ads?|influencer|promotion|poster|design)\b/i,
    examples: ['Planned and posted 3 weekly Instagram posts for the Business Society during orientation week', 'Designed event posters in Canva and wrote the captions for the society\'s Facebook page'],
    projectHint: 'a class campaign, a brand analysis, posts you made for a page',
  },
  {
    key: 'biz', label: 'business / finance',
    match: /\b(business|finance|financial|account|audit|bank|analyst|operations|consult|management trainee|investment|tax|supply chain|procurement)\b/i,
    joggers: [
      { q: 'Any case study, business plan or financial analysis for a class? Which company or idea was it about?', section: 'projects' },
      { q: 'Have you helped with a family business, a shop or anyone\'s accounts or stock? What did you handle?', section: 'experience' },
      { q: 'Did you work with data or numbers for a project: Excel sheets, a survey, a budget? What was it for?', section: 'projects' },
    ],
    core: ['Microsoft Excel', 'Financial Analysis', 'Data Analysis', 'Market Research', 'Business Planning', 'Report Writing', 'Microsoft PowerPoint', 'Communication'],
    keywords: /\b(business|finance|financial|budget|accounts?|excel|analysis|case study|market|sales|revenue|cost|plan|survey|data|report|stock|inventory|ratio|valuation)\b/i,
    examples: ['Built an Excel budget for the society\'s welcome event and tracked spending against it', 'Analysed a local bakery\'s pricing for a class case study and presented 3 recommendations'],
    projectHint: 'a case study, a business plan, an Excel analysis',
  },
  {
    key: 'swe', label: 'software engineering',
    match: /\b(software|developer|engineer|programmer|frontend|front-end|backend|back-end|full ?stack|web dev|mobile dev|app dev|data scien|machine learning|devops|qa|tester)\b/i,
    joggers: [
      { q: 'Which apps, websites or programs have you built, for a class, a hackathon or yourself? What did it do?', section: 'projects' },
      { q: 'Your final-year or semester project: what is it, and which part do you code?', section: 'projects' },
      { q: 'Have you fixed or built anything for someone else: a society site, a freelance task, a script? What was it?', section: 'experience' },
    ],
    core: ['JavaScript', 'Python', 'Git', 'SQL', 'REST APIs', 'React', 'Problem Solving', 'Teamwork'],
    keywords: /\b(app|website|web|api|code|coded|program|software|database|react|node|python|java|javascript|flutter|backend|frontend|git|deploy|bug|feature|algorithm)\b/i,
    examples: ['Built the login and sign-up screens of a campus ride-sharing app in React Native', 'Wrote a Python script that cleans the class attendance sheet and flags missing entries'],
    projectHint: 'an app or website you built, your semester project',
  },
  {
    key: 'design', label: 'design',
    match: /\b(design|designer|ui|ux|graphic|creative|illustrat|visual|motion|video edit|photograph|art director)\b/i,
    joggers: [
      { q: 'What have you designed: logos, posters, app screens, social posts? Who was it for?', section: 'projects' },
      { q: 'Have you designed for a society, an event or a small business? What did you make?', section: 'activities' },
      { q: 'Any class project where you did the visuals, the slides or the video? What was it?', section: 'projects' },
    ],
    core: ['Figma', 'Adobe Photoshop', 'Adobe Illustrator', 'Canva', 'Graphic Design', 'UI Design', 'Prototyping', 'Creativity'],
    keywords: /\b(design|designed|logo|poster|figma|photoshop|illustrator|canva|ui|ux|screen|prototype|wireframe|brand|visual|video|edit|illustration|typography|layout)\b/i,
    examples: ['Designed the logo and event posters for the university\'s sports gala in Illustrator', 'Made clickable Figma screens for a food ordering app and tested them with 5 classmates'],
    projectHint: 'logos, posters, app screens or videos you made',
  },
  {
    key: 'hr', label: 'human resources',
    match: /\b(hr|human resource|recruit|talent|people|admin|training|payroll)\b/i,
    joggers: [
      { q: 'Have you helped choose or bring in people: society inductions, interviews, volunteer sign-ups? What did you do?', section: 'activities' },
      { q: 'Any HR or organisational behaviour project: a survey, a policy, an interview study? What was it about?', section: 'projects' },
      { q: 'Have you organised a team or an event: schedules, duties, volunteers? What did you handle?', section: 'activities' },
    ],
    core: ['Recruitment', 'Communication', 'Microsoft Excel', 'Onboarding', 'Report Writing', 'Interpersonal Skills', 'Organisation', 'Event Management'],
    keywords: /\b(hr|recruit|recruitment|interview|induction|onboard|hiring|volunteers?|members?|training|survey|policy|team|schedule|attendance|employees?|people)\b/i,
    examples: ['Shortlisted applicants and scheduled interviews for the Business Society\'s induction', 'Ran a survey of 40 students on internship stress for an organisational behaviour project'],
    projectHint: 'an HR survey, a policy study, an interview project',
  },
  {
    key: 'sales', label: 'sales',
    match: /\b(sales|business development|bd|account executive|retail|customer|telesales|merchandis|marketing and sales)\b/i,
    joggers: [
      { q: 'Have you sold anything: at a stall, online, for a family shop or a society fundraiser? What did you sell?', section: 'experience' },
      { q: 'Have you dealt with customers or members: answering questions, taking orders, handling complaints? Where?', section: 'experience' },
      { q: 'Any pitch, sales plan or market visit for a class? What was it for?', section: 'projects' },
    ],
    core: ['Communication', 'Negotiation', 'Customer Service', 'Lead Generation', 'Microsoft Excel', 'CRM Management', 'Presentation Skills', 'Market Research'],
    keywords: /\b(sales|sold|sell|selling|customers?|clients?|orders?|stall|pitch|leads?|deal|targets?|retail|shop|fundraiser|tickets?|crm|market visit)\b/i,
    examples: ['Sold tickets for the society\'s charity dinner at a campus stall over 3 days', 'Took phone orders and answered customer questions at the family pharmacy after classes'],
    projectHint: 'a pitch, a sales plan, a market visit',
  },
];

const GENERIC_JOGGERS = [
  { q: 'Any certificate, workshop or online course you finished (Coursera, Google, a university workshop)? Which one, and from where?', section: 'certifications' },
  { q: 'Have you volunteered anywhere: a drive, an NGO, a campus event? What did you do there?', section: 'activities' },
  { q: 'Are you in a society, club or team at university? What is your role?', section: 'activities' },
  { q: 'Have you helped in a family business or shop? What did you handle?', section: 'experience' },
  { q: 'Any freelance or paid task: Fiverr, tuition, a design or writing job for someone? What was it?', section: 'experience' },
];

function kitFor(targetRole) {
  const t = String(targetRole || '');
  if (!t.trim()) return null;
  return KITS.find((k) => k.match.test(t)) || null;
}

function degreeFamily(degree) {
  const d = String(degree || '');
  if (/\b(cs|bscs|bsse|bsit|bsds|computer|software|information technology|it|data science|artificial intelligence|ai|computing|cyber)\b/i.test(d)) return 'cs';
  if (/\b(bba|mba|bcom|b\.com|mcom|commerce|business|finance|accounting|acca|ca|marketing|economics|management|banking)\b/i.test(d)) return 'business';
  if (/\b(design|fine arts?|architecture|media|textile|fashion|animation)\b/i.test(d)) return 'design';
  return 'other';
}

module.exports = { KITS, GENERIC_JOGGERS, kitFor, degreeFamily };
