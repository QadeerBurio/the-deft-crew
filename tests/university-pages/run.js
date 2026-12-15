// Admin university list with pages (feat/universities-pages): GET /api/admin/universities and /unmatched take
// page (from 1) + limit (default 50, at most 100) and answer { rows, total, page, limit, pages } (+ groups for the
// unmatched names). Without page: the whole list as before (an older portal keeps working). sort=students: most
// students first; merged=0: merged-away entries left out. Filters (search, city, status, type) apply before the page;
// a bad page / limit is a 400. Counts only: no student in any reply.
//   node tests/university-pages/run.js [serverDir]
const path = require("path");
const SERVER = path.resolve(process.argv[2] || path.join(__dirname, "..", ".."));
const h = require("../hiring-fixes/harness")(SERVER, {
  extraRoutes: [["/api/admin/universities", "./routes/adminUniversities.routes"]],
  models: ["University", "Offer", "Confession", "AdminActionLog"],
});
const { reqS, call, check, rows, oid, user, token, fake, coll } = h;

const ids = { admin: oid() };
fake.seed(coll("User"), [user(ids.admin, "admin", "Admin One")]);
const tok = token(ids.admin, "admin");

// 120 approved (Karachi / Lahore, types), 6 hidden of which 2 merged away, 3 unmatched typed names; students on some
const CITIES = ["Karachi", "Lahore"];
const TYPES = ["university", "college", "school", ""];
const unis = [];
for (let i = 0; i < 120; i++) unis.push({ _id: oid(), name: `Sample Institute ${String(i).padStart(3, "0")}`, city: CITIES[i % 2], status: "approved", type: TYPES[i % 4], aliases: i === 7 ? ["Alias Seven"] : [] });
const hidden = [0, 1, 2, 3].map((i) => ({ _id: oid(), name: `Hidden Place ${i}`, city: "Quetta", status: "hidden", aliases: [] }));
const merged = [0, 1].map((i) => ({ _id: oid(), name: `Merged Away ${i}`, city: "Karachi", status: "hidden", mergedInto: unis[0]._id, aliases: [] }));
const typed = [["sample institute 005 khi", 4], ["Totally Unknown Name", 2], ["Sample Institute 010", 1]].map(([name, n]) => ({ _id: oid(), name, n }));
fake.seed(coll("University"), [...unis, ...hidden, ...merged, ...typed.map(({ _id, name }) => ({ _id, name }))]);
// students: institute i has (i % 7) students; typed names their n
const students = [];
const addStudents = (uni, n, label) => { for (let k = 0; k < n; k++) { const id = oid(); students.push(`Hidden Student ${label}-${k}`); fake.seed(coll("User"), [user(id, "student", `Hidden Student ${label}-${k}`, { university: uni })]); } };
unis.forEach((u, i) => addStudents(u._id, i % 7, `u${i}`));
typed.forEach((t, i) => addStudents(t._id, t.n, `t${i}`));

(async () => {
  const server = h.start();
  reqS("./services/universities").bust();
  const get = (q) => call("GET", `/api/admin/universities${q}`, { tok });
  const all = unis.length + hidden.length + merged.length + typed.length;

  console.log("── without page: the whole list, as before");
  let r = await get("");
  check("no page: an array of every entry (old portal)", r.status === 200 && Array.isArray(r.json.data) && r.json.data.length === all, `${r.status} ${r.json?.data?.length}`);
  r = await get("/unmatched");
  check("unmatched, no page: an array (old portal)", r.status === 200 && Array.isArray(r.json.data) && r.json.data.length === 3);

  console.log("── pages");
  r = await get("?page=1&merged=0");
  const d = r.json?.data || {};
  check("page 1: 50 rows, total, page, limit 50, pages", r.status === 200 && d.rows.length === 50 && d.total === all - merged.length && d.page === 1 && d.limit === 50 && d.pages === Math.ceil((all - merged.length) / 50), JSON.stringify({ n: d.rows?.length, total: d.total, pages: d.pages }));
  r = await get("?page=3&merged=0");
  check("page 3 (the last): the rest", r.json.data.rows.length === (all - merged.length) - 100 && r.json.data.page === 3);
  r = await get("?page=9&merged=0");
  check("past the last page: no rows, the right total and pages", r.status === 200 && r.json.data.rows.length === 0 && r.json.data.total === all - merged.length && r.json.data.pages === 3);
  r = await get("?page=1&limit=500");
  check("limit over 100: capped at 100", r.json.data.limit === 100 && r.json.data.rows.length === 100);
  r = await get("?page=2&limit=20");
  check("limit 20, page 2: rows 21-40", r.json.data.rows.length === 20 && r.json.data.pages === Math.ceil(all / 20));
  const p1 = (await get("?page=1&limit=60&sort=students")).json.data.rows.map((x) => x.id);
  const p2 = (await get("?page=2&limit=60&sort=students")).json.data.rows.map((x) => x.id);
  check("pages don't overlap and don't skip (page 1 + page 2 = the first 120)", new Set([...p1, ...p2]).size === 120);

  console.log("── sort and merged");
  r = await get("?page=1&limit=100&sort=students");
  const counts = r.json.data.rows.map((x) => x.students);
  check("sort=students: most students first, across statuses", counts.every((n, i) => i === 0 || counts[i - 1] >= n) && counts[0] === 6, counts.slice(0, 8).join(","));
  const tie = r.json.data.rows.filter((x) => x.students === 6).map((x) => x.name);
  check("…ties by name", tie.join("|") === [...tie].sort((a, b) => a.localeCompare(b)).join("|"));
  r = await get("?page=1&limit=100");
  check("default sort unchanged: unmatched first", r.json.data.rows[0].status === "unmatched");
  r = await get("?page=1&limit=100&status=hidden");
  check("merged entries included by default (hidden: 4 + 2 merged)", r.json.data.total === 6);
  r = await get("?page=1&limit=100&status=hidden&merged=0");
  check("merged=0: merged-away entries left out (4)", r.json.data.total === 4 && r.json.data.rows.every((x) => !x.mergedInto));

  console.log("── filters apply before the page");
  r = await get("?page=1&city=Lahore&merged=0");
  check("city=Lahore: total 60, page of 50", r.json.data.total === 60 && r.json.data.rows.length === 50 && r.json.data.rows.every((x) => x.city === "Lahore"));
  r = await get("?page=2&city=Lahore&merged=0");
  check("city=Lahore page 2: 10", r.json.data.rows.length === 10 && r.json.data.pages === 2);
  r = await get("?page=1&type=college");
  check("type=college: 30", r.json.data.total === 30 && r.json.data.rows.every((x) => x.type === "college"));
  r = await get("?page=1&search=alias%20seven");
  check("search by alias: 1", r.json.data.total === 1 && r.json.data.rows[0].name === "Sample Institute 007");
  r = await get("?page=1&search=zzz");
  check("nothing matches: total 0, pages 1, no rows", r.json.data.total === 0 && r.json.data.pages === 1 && r.json.data.rows.length === 0);

  console.log("── bad values: 400");
  for (const q of ["?page=0", "?page=abc", "?page=1.5", "?page=1&limit=0", "?page=1&limit=x", "?page=-2"]) {
    r = await get(q);
    check(`${q}: 400`, r.status === 400 && /PAGE_INVALID|LIMIT_INVALID/.test(r.json?.error?.code || ""), `${r.status} ${JSON.stringify(r.json)}`);
  }

  console.log("── unmatched names, in pages");
  r = await get("/unmatched?page=1&limit=2");
  const u = r.json?.data || {};
  check("unmatched page 1 of 2: 2 rows, total 3, pages 2", r.status === 200 && u.rows.length === 2 && u.total === 3 && u.pages === 2, JSON.stringify({ n: u.rows?.length, total: u.total }));
  check("group sizes over every page (high + review + none = 3)", u.groups && u.groups.high + u.groups.review + u.groups.none === 3 && u.groups.none >= 1, JSON.stringify(u.groups));
  check("high-confidence names come first", u.rows[0].confidence === "high");
  r = await get("/unmatched?page=2&limit=2");
  check("unmatched page 2: the last one", r.json.data.rows.length === 1);
  r = await get("/unmatched?page=x");
  check("unmatched bad page: 400", r.status === 400);

  console.log("── counts only");
  const body = JSON.stringify((await get("?page=1&limit=100")).json) + JSON.stringify((await get("/unmatched?page=1")).json);
  check("no student in any reply", !students.some((n) => body.includes(n)) && !rows("User").some((x) => x.role === "student" && body.includes(String(x._id))));

  h.finish(server);
})().catch((e) => { console.error(e); process.exit(1); });
