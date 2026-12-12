// utils/skillTaxonomy.js — resume coach v3 (flag resumeCoachV3): the curated skill list the coach matches against.
// Shared by the server and the app byte for byte (app: app/src/utils/<same name>; tests check they are identical).
//   matchSkill(text) → { kind: "exact", skill } | { kind: "close", skill } (a likely spelling: ask "did you mean …?")
//                      | { kind: "none" } (ask what it is; never added as typed)
//   skill: { name, group: "tools" | "hard" | "soft", stored: "tools" | "technical" | "soft", roles: [...] }
//   Hard skills are stored in the resume's existing "technical" group (owner, 13 Dec: no schema change).
//   toolsIn(text) → the taxonomy tools / technical skills named in a text (the fact guard: never add one)
//   KNOWN_MISSPELLINGS: common resume misspellings, for the offline language check (no AI needed)
// Roles: smm (social media / marketing), biz (business), swe (software), design, hr, sales, acct (accounting / finance),
// data (data / analytics), writing (content writing), teach (teaching / tutoring), support (customer support).
'use strict';

// name | group | aliases (comma) | roles (comma)
const RAW = `
Canva|tools|canva design|smm,design,biz,sales,hr
Figma|tools||design,swe,smm
Adobe Photoshop|tools|photoshop,ps|design,smm
Adobe Illustrator|tools|illustrator|design,smm
Adobe Premiere Pro|tools|premiere,premiere pro|smm,design
Adobe After Effects|tools|after effects|smm,design
Adobe XD|tools|xd|design
Adobe InDesign|tools|indesign|design
Adobe Lightroom|tools|lightroom|design,smm
CapCut|tools|cap cut|smm,design
Final Cut Pro|tools|final cut|smm,design
Microsoft Excel|tools|excel,ms excel,msexcel|biz,hr,sales,smm,acct,data
Microsoft Word|tools|ms word,msword|biz,hr,sales
Microsoft PowerPoint|tools|powerpoint,ms powerpoint,ppt|biz,hr,sales,smm
Microsoft Office|tools|ms office,office|biz,hr,sales
Google Sheets|tools|sheets|biz,hr,sales,smm,acct,data
Google Docs|tools||biz,hr,smm
Google Slides|tools||biz,smm
Google Analytics|tools|ga4,google analytics 4|smm,biz
Google Ads|tools|adwords|smm,sales
Meta Business Suite|tools|facebook business suite,business suite|smm
Meta Ads Manager|tools|facebook ads,ads manager,facebook ads manager|smm,sales
Hootsuite|tools||smm
Buffer|tools||smm
Mailchimp|tools|mail chimp|smm,sales
HubSpot|tools|hub spot|smm,sales
Salesforce|tools|sales force|sales,biz
Zoho CRM|tools|zoho|sales,biz
Notion|tools||swe,design,biz
Trello|tools||biz,hr,smm
Asana|tools||biz,hr
Jira|tools||swe
Slack|tools||swe
Tableau|tools||biz,data
Power BI|tools|powerbi|biz,data
SPSS|tools||biz,hr
QuickBooks|tools|quick books|biz,acct
SAP|tools||biz
WordPress|tools|word press|smm,swe,writing
Shopify|tools||smm,sales,biz
Wix|tools||smm,design
Git|tools||swe
GitHub|tools|git hub|swe
VS Code|tools|vscode,visual studio code|swe
Postman|tools||swe
Docker|tools||swe
Firebase|tools|fire base|swe
AWS|tools|amazon web services|swe
Linux|tools||swe
BambooHR|tools|bamboo hr|hr
Workday|tools||hr
LinkedIn Recruiter|tools||hr
ChatGPT|tools|chat gpt|smm,biz,swe
Instagram|tools|insta,ig|smm
Facebook|tools|fb|smm
TikTok|tools|tik tok|smm
YouTube|tools|you tube|smm
LinkedIn|tools|linked in|smm,hr,sales
JavaScript|hard|js,java script|swe
TypeScript|hard|ts|swe
Python|hard||swe,biz,data
Java|hard||swe
C++|hard|cpp|swe
C#|hard|csharp|swe
Kotlin|hard||swe
Swift|hard||swe
Dart|hard||swe
PHP|hard||swe
SQL|hard||swe,biz,data
HTML|hard|html5|swe,design
CSS|hard|css3|swe,design
React|hard|react.js,reactjs,react js|swe
React Native|hard|reactnative|swe
Node.js|hard|node,nodejs,node js|swe
Express|hard|express.js,expressjs|swe
Django|hard||swe
Flask|hard||swe
Flutter|hard||swe
Next.js|hard|nextjs,next js|swe
MongoDB|hard|mongo|swe
MySQL|hard|my sql|swe
PostgreSQL|hard|postgres|swe
REST APIs|hard|rest api,rest apis,api,apis|swe
Machine Learning|hard|ml|swe
Data Analysis|hard|data analytics,analysing data,analyzing data|biz,swe,data
Data Visualization|hard|data visualisation|biz,data
Statistics|hard|stats|biz,data
Financial Analysis|hard||biz,acct
Financial Modelling|hard|financial modeling|biz,acct
Accounting|hard||biz,acct
Bookkeeping|hard|book keeping|biz,acct
Budgeting|hard||biz
Market Research|hard|marketing research|smm,biz,sales
Digital Marketing|hard||smm,sales
Social Media Marketing|hard|smm|smm
Social Media Management|hard|social media|smm
Content Creation|hard|content creating|smm
Content Writing|hard|content writer|smm,writing
Copywriting|hard|copy writing|smm,sales,writing
SEO|hard|search engine optimization,search engine optimisation|smm,swe,writing
Email Marketing|hard||smm,sales
Community Management|hard||smm
Influencer Marketing|hard||smm
Campaign Planning|hard|campaign management|smm
Competitor Analysis|hard|competitive analysis|smm,biz,sales
Branding|hard|brand management|smm,design
Video Editing|hard||smm,design
Photo Editing|hard|photo editing|smm,design
Photography|hard||smm,design
Graphic Design|hard|graphic designing,graphics|design,smm
UI Design|hard|ui|design,swe
UX Design|hard|ux|design,swe
User Research|hard|ux research|design
Wireframing|hard|wireframes|design
Prototyping|hard|prototypes|design,swe
Illustration|hard||design
Typography|hard||design
Recruitment|hard|recruiting,hiring|hr
Talent Acquisition|hard||hr
Onboarding|hard||hr
Employee Relations|hard||hr
HR Administration|hard|hr admin|hr
Payroll|hard||hr,biz
Lead Generation|hard|lead gen|sales,smm
Cold Calling|hard||sales
CRM Management|hard|crm|sales
Customer Service|hard|customer support,customer care|sales,hr,support
Business Development|hard|bd|sales,biz
Business Planning|hard|business plan|biz
Report Writing|hard||biz,hr,acct,data
Project Management|hard||biz,swe
Event Management|hard|event planning,events|smm,hr,biz
Inventory Management|hard||biz
Data Entry|hard||biz,hr,data,support
Public Relations|hard|pr|smm
Tally|tools|tally erp,tally prime|acct
Xero|tools||acct
Looker Studio|tools|google data studio,data studio|data,smm
Zendesk|tools|zen desk|support
Freshdesk|tools|fresh desk|support
Intercom|tools||support
Google Classroom|tools||teach
Zoom|tools||teach,support,hr
Microsoft Teams|tools|ms teams|teach,hr,biz
Financial Reporting|hard|financial statements|acct
Taxation|hard|tax filing,tax returns|acct
Auditing|hard|internal audit|acct
Data Cleaning|hard|data cleansing|data
Dashboard Reporting|hard|dashboards|data,biz
Proofreading|hard|proof reading|writing
Copy Editing|hard|copyediting|writing
Blogging|hard|blog writing|writing,smm
Technical Writing|hard||writing,swe
Research Writing|hard|academic writing|writing
Lesson Planning|hard|lesson plans|teach
Classroom Management|hard||teach
Tutoring|hard|private tutoring|teach
Curriculum Development|hard|curriculum design|teach
Complaint Handling|hard|handling complaints,complaints handling|support,sales
Ticket Handling|hard|support tickets,ticketing|support
Live Chat Support|hard|chat support,live chat|support
Communication|soft|communication skills,communicating|smm,biz,swe,design,hr,sales,writing,teach,support
Teamwork|soft|team work,team player,collaboration,team collaboration|smm,biz,swe,design,hr,sales
Leadership|soft|leading|smm,biz,swe,design,hr,sales
Time Management|soft||smm,biz,swe,design,hr,sales
Problem Solving|soft|problem-solving|smm,biz,swe,design,hr,sales,data,support
Critical Thinking|soft||biz,swe,data
Adaptability|soft|flexibility|smm,biz,swe,design,hr,sales
Public Speaking|soft||smm,hr,sales
Presentation Skills|soft|presenting,presentations,presentation|smm,biz,hr,sales,teach
Creativity|soft|creative|smm,design
Attention to Detail|soft|detail oriented|biz,design,hr,acct,data,writing
Organisation|soft|organization,organisational skills,organizational skills,organising|smm,biz,hr
Negotiation|soft|negotiating|sales,hr,biz
Interpersonal Skills|soft|people skills|hr,sales
Active Listening|soft|listening|hr,sales,support
Conflict Resolution|soft||hr
Empathy|soft||hr,design
Patience|soft||support,teach
`;

const norm = (s) => String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9+#.\s-]/g, ' ').replace(/[.-](?![a-z0-9])/g, ' ').replace(/\s+/g, ' ').trim();
const STORED = { tools: 'tools', hard: 'technical', soft: 'soft' };

const SKILLS = RAW.trim().split('\n').map((line) => {
  const [name, group, aliases, roles] = line.split('|');
  return { name, group, stored: STORED[group], aliases: (aliases || '').split(',').map((a) => a.trim()).filter(Boolean), roles: (roles || '').split(',').filter(Boolean) };
});
const BY_KEY = new Map();
for (const s of SKILLS) for (const k of [s.name, ...s.aliases]) { const key = norm(k); if (!BY_KEY.has(key)) BY_KEY.set(key, s); }

function distance(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 3;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j += 1) d[0][j] = j;
  for (let i = 1; i <= a.length; i += 1) for (let j = 1; j <= b.length; j += 1) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
  }
  return d[a.length][b.length];
}

function matchSkill(text) {
  const key = norm(text);
  if (!key) return { kind: 'none' };
  if (BY_KEY.has(key)) return { kind: 'exact', skill: BY_KEY.get(key) };
  const squeezed = key.replace(/\s+/g, '');
  for (const [k, s] of BY_KEY) if (k.replace(/\s+/g, '') === squeezed) return { kind: 'exact', skill: s };
  if (key.length < 5) return { kind: 'none' };
  const max = key.length <= 7 ? 1 : 2;
  let best = null;
  for (const [k, s] of BY_KEY) {
    if (k.length < 4) continue;
    const dd = distance(key, k);
    if (dd <= max && (!best || dd < best.d)) best = { d: dd, skill: s };
  }
  return best ? { kind: 'close', skill: best.skill } : { kind: 'none' };
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// tools and technical skills named in a text (word boundaries; "React" inside "React Native" counts as React Native)
const TOOL_KEYS = [...BY_KEY.entries()].filter(([k, s]) => s.group !== 'soft' && k.length >= 2 && !/^(office|events|api|apis|ui|ux|pr|bd|ml|ts|js|ps|ig|fb|xd|ga4|stats|crm|graphics|hiring|leading)$/.test(k))
  .sort((a, b) => b[0].length - a[0].length)
  .map(([k, s]) => ({ re: new RegExp(`(^|[^a-z0-9+#])${esc(k)}($|[^a-z0-9+#])`, 'i'), skill: s, key: k }));
function toolsIn(text) {
  let t = ` ${String(text || '').toLowerCase()} `;
  const out = new Map();
  for (const { re, skill, key } of TOOL_KEYS) {
    if (re.test(t)) { out.set(skill.name, skill); t = t.replace(new RegExp(esc(key), 'gi'), ' '); }
  }
  return [...out.values()];
}
const skillByName = (name) => BY_KEY.get(norm(name)) || null;

// common resume misspellings (lower case → correct). "toper" is the Pakistani "topper" (first in class).
const KNOWN_MISSPELLINGS = {
  toper: 'topper', buisness: 'business', bussiness: 'business', busines: 'business', recieve: 'receive', recieved: 'received',
  managment: 'management', mangement: 'management', comunication: 'communication', communcation: 'communication', commnication: 'communication',
  experiance: 'experience', expirience: 'experience', responsibilites: 'responsibilities', responsibilty: 'responsibility', acheived: 'achieved',
  acheivement: 'achievement', achievment: 'achievement', successfull: 'successful', sucessful: 'successful', developement: 'development',
  enviroment: 'environment', occured: 'occurred', seperate: 'separate', definately: 'definitely', proffesional: 'professional',
  profesional: 'professional', organisaton: 'organisation', analysys: 'analysis', reserch: 'research', reasearch: 'research', marketting: 'marketing',
  advertisment: 'advertisement', strategey: 'strategy', stratergy: 'strategy', knowlege: 'knowledge', excell: 'Excel', canvaa: 'Canva',
  teamwrok: 'teamwork', leadeship: 'leadership', presentaion: 'presentation', univeristy: 'university', universty: 'university', collage: 'college',
  instagaram: 'Instagram', facebok: 'Facebook', socail: 'social', sociel: 'social', delievered: 'delivered', deliverd: 'delivered', compitition: 'competition', competetion: 'competition',
};
function misspellingsIn(text) {
  const found = [];
  for (const w of String(text || '').match(/[A-Za-z']+/g) || []) {
    const fix = KNOWN_MISSPELLINGS[w.toLowerCase()];
    if (fix && !found.some((f) => f.word.toLowerCase() === w.toLowerCase())) found.push({ word: w, suggestion: fix });
  }
  return found;
}

module.exports = { SKILLS, matchSkill, toolsIn, skillByName, KNOWN_MISSPELLINGS, misspellingsIn, STORED, norm };
