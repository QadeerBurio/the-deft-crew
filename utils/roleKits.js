// utils/roleKits.js — resume coach v3 (flag resumeCoachV3): one kit per target role we list.
// Shared by the server and the app byte for byte (app: app/src/utils/<same name>; tests check they are identical).
//   kitFor(targetRole) → the kit, or null when the role isn't one of ours (the coach then asks generic questions).
//   The first kit whose match fits wins, so the specific kits come first: content writing before social media
//   ("content writer" vs "content creator"), accounting / finance and data before business, customer support before
//   sales, teaching before HR ("trainer" vs "training"). 11 kits (round 2, owner 13 Dec: finance roles moved from
//   business to accounting / finance).
//   kit: { key, label, match, joggers: [{ q, section }] (3, asked in discovery), core: [skill names] (what a
//          recruiter expects; used for fit and skill suggestions), keywords (relevance of an entry), examples (2
//          bullets, shown as examples only, never written onto a resume), projectHint (the project question) }
//   GENERIC_JOGGERS: asked after the kit's 3 when the student has fewer than 2 solid entries (max 3)
//   degreeFamily(degree) → "cs" | "business" | "design" | "other"   (the tech-fit challenge)
'use strict';

const KITS = [
  {
    key: 'writing', label: 'content writing',
    match: /\b(content writ\w*|writer|writing|copywrit\w*|blog\w*|editor|editorial|proofread\w*|journalis\w*|technical writ\w*|ghostwrit\w*)\b/i,
    joggers: [
      { q: 'What have you written that someone else read: articles, blog posts, a society newsletter, captions? Where was it published?', section: 'projects' },
      { q: 'Have you written or edited for anyone: a client, a society, a magazine, a website? What did you write?', section: 'experience' },
      { q: 'Any class report, research paper or essay you are proud of? What was it about?', section: 'projects' },
    ],
    core: ['Content Writing', 'Copywriting', 'SEO', 'WordPress', 'Proofreading', 'Blogging', 'Research Writing', 'Communication'],
    keywords: /\b(wrote|written|writing|write|article|articles|blog|post|posts|newsletter|caption|captions|copy|content|seo|edited|editing|proofread|wordpress|magazine|essay|research|report)\b/i,
    examples: ['Wrote 6 blog posts on study tips for the university society\'s website', 'Edited and proofread the monthly newsletter of the Literary Society'],
    projectHint: 'articles, blog posts or reports you wrote',
  },
  {
    key: 'acct', label: 'accounting / finance',
    match: /\b(account\w*|audit\w*|financ\w*|tax\w*|bookkeep\w*|bank\w*|investment|treasury|credit analyst|acca|ca trainee|chartered|payroll officer)\b/i,
    joggers: [
      { q: 'Have you kept accounts or records for anyone: a family business, a shop, a society\'s funds? What did you record?', section: 'experience' },
      { q: 'Any accounting, audit or finance assignment: financial statements, ratio analysis, a valuation? Which company was it about?', section: 'projects' },
      { q: 'Have you used Excel, QuickBooks or Tally for a budget, a ledger or a report? What was it for?', section: 'projects' },
    ],
    core: ['Accounting', 'Bookkeeping', 'Financial Reporting', 'Microsoft Excel', 'QuickBooks', 'Tally', 'Taxation', 'Attention to Detail'],
    keywords: /\b(accounts?|accounting|ledger|journal|bookkeeping|invoice|invoices|audit|tax|budget|finance|financial|statements?|balance sheet|ratio|valuation|reconcil\w*|excel|quickbooks|tally|cash|expenses?)\b/i,
    examples: ['Recorded daily sales and expenses in Excel for the family shop and reconciled them each week', 'Prepared a ratio analysis of a listed cement company\'s financial statements for a class assignment'],
    projectHint: 'financial statements, a ratio analysis, a budget or ledger you kept',
  },
  {
    key: 'data', label: 'data / analytics',
    match: /\b(data analy\w*|data entry|analytics|business intelligence|bi analyst|bi developer|reporting analyst|insights analyst|mis officer|data officer)\b/i,
    joggers: [
      { q: 'Have you collected or cleaned data for anything: a survey, a class project, a society sign-up sheet? What was it about?', section: 'projects' },
      { q: 'Have you made charts, a dashboard or a report from data, in Excel, Power BI or Python? What did it show?', section: 'projects' },
      { q: 'Have you kept records or sheets for anyone: a shop, an office, a society? What did you track?', section: 'experience' },
    ],
    core: ['Microsoft Excel', 'SQL', 'Power BI', 'Tableau', 'Python', 'Data Cleaning', 'Data Visualization', 'Statistics'],
    keywords: /\b(data|dataset|survey|excel|sheet|sheets|sql|python|power bi|tableau|dashboard|chart|charts|analysis|analysed|analyzed|statistics|records?|cleaned|report|trend|insights?)\b/i,
    examples: ['Cleaned 300 survey responses in Excel and charted the main findings for a marketing class', 'Built a Power BI dashboard of the society\'s event attendance by semester'],
    projectHint: 'a survey you analysed, a dashboard, a data report',
  },
  {
    key: 'support', label: 'customer support',
    match: /\b(customer (?:support|service|care|success|experience)|call cent\w*|contact cent\w*|support (?:agent|associate|executive|representative|specialist|officer)|help ?desk|csr|chat support|client support)\b/i,
    joggers: [
      { q: 'Have you helped customers or members with questions or problems: at a shop, a desk, online or on the phone? Where?', section: 'experience' },
      { q: 'Have you handled complaints or requests for anyone: a society, an event, a family business? What did you do?', section: 'experience' },
      { q: 'Have you answered messages or emails for a page, a society or a small business? What did people ask?', section: 'activities' },
    ],
    core: ['Customer Service', 'Complaint Handling', 'Ticket Handling', 'Live Chat Support', 'Zendesk', 'CRM Management', 'Communication', 'Active Listening'],
    keywords: /\b(customers?|clients?|members?|queries|questions|complaints?|requests?|tickets?|calls?|phone|chat|messages|emails?|help ?desk|support|resolved|answered|orders?)\b/i,
    examples: ['Answered customer questions and took phone orders at the family pharmacy after classes', 'Replied to members\' messages on the society\'s Instagram page during admissions week'],
    projectHint: 'helping customers, handling questions or complaints',
  },
  {
    key: 'teach', label: 'teaching / tutoring',
    match: /\b(teach\w*|tutor\w*|tuition|lecturer|instructor|trainer|educator|teaching assistant|ta\b|coach(?:ing)? (?:for|of) students)\b/i,
    joggers: [
      { q: 'Have you taught or tutored anyone: tuition, younger siblings, an NGO class, a study group? Which subject and level?', section: 'experience' },
      { q: 'Have you explained something to a group: a workshop, a class presentation, a society session? What was it on?', section: 'activities' },
      { q: 'Have you made learning material: notes, worksheets, slides or a quiz? Who used it?', section: 'projects' },
    ],
    core: ['Tutoring', 'Lesson Planning', 'Classroom Management', 'Curriculum Development', 'Google Classroom', 'Presentation Skills', 'Communication', 'Patience'],
    keywords: /\b(taught|teach|teaching|tutor|tutored|tutoring|tuition|students?|class|lesson|lessons|worksheets?|quiz|subject|o level|a level|matric|workshop|session|explained|notes)\b/i,
    examples: ['Tutored 3 O level students in maths and prepared weekly practice tests', 'Ran a 2-session Excel workshop for first-year students in the Business Society'],
    projectHint: 'tuition you gave, a workshop you ran, learning material you made',
  },
  {
    key: 'smm', label: 'social media / marketing',
    match: /\b(social media|smm|marketing|content|brand|digital|community|influencer|seo|advertis|media)\b/i,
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
    key: 'biz', label: 'business',
    match: /\b(business|analyst|operations|consult|management trainee|supply chain|procurement|strategy|entrepreneur|admin(?:istration)? officer|project coordinator)\b/i,
    joggers: [
      { q: 'Any case study, business plan or financial analysis for a class? Which company or idea was it about?', section: 'projects' },
      { q: 'Have you helped with a family business, a shop or anyone\'s accounts or stock? What did you handle?', section: 'experience' },
      { q: 'Did you work with data or numbers for a project: Excel sheets, a survey, a budget? What was it for?', section: 'projects' },
    ],
    core: ['Microsoft Excel', 'Market Research', 'Business Planning', 'Competitor Analysis', 'Data Analysis', 'Report Writing', 'Microsoft PowerPoint', 'Communication'],
    keywords: /\b(business|budget|excel|analysis|case study|market|sales|revenue|cost|plan|survey|data|report|stock|inventory|operations|strategy|competitor|process)\b/i,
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
