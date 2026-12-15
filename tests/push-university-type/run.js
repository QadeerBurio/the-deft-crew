// Push targeting by university type (feat/push-university-type): filters.universityTypes (university / college /
// school) counts the students whose university has that type, with the rows merged into it; a university with no
// type is in no type. With the filter, the count also says how many students the other filters would reach whose
// university's type isn't set yet (untyped: { students, universities }), for the portal's warning. Bad values are
// refused (400, never widened); without the filter there is no "untyped". A campaign's send uses the same query.
// Counts only: no person in any response.
//   node tests/push-university-type/run.js [serverDir]
const path = require("path");
const h = require(path.join(__dirname, "..", "hiring-fixes", "harness"))(process.argv[2], {
  extraRoutes: [["/api/admin/push", "./routes/adminPush.routes"]],
});
const { reqS, call, check, oid, user, token, fake, coll, start, finish } = h;

const D14 = "d14cdf3a-2494-4d4f-bee0-90f862bf3389";
const tok = (k) => ({ token: `ExponentPushToken[${k}]`, platform: "android", projectId: D14 });
const POOL = [oid(), oid(), oid(), oid()];
const U = { uni: oid(), uniOld: oid(), college: oid(), school: oid(), blank1: oid(), blank2: oid(), blankOld: oid(), typedName: oid() };
fake.seed(coll("University"), [
  { _id: U.uni, name: "Sample University", city: "Lahore", status: "approved", type: "university" },
  { _id: U.uniOld, name: "Sample Uni (old)", city: "Lahore", status: "hidden", mergedInto: U.uni },
  { _id: U.college, name: "Sample College", city: "Karachi", status: "approved", type: "college" },
  { _id: U.school, name: "Sample School", city: "Karachi", status: "approved", type: "school" },
  { _id: U.blank1, name: "Untyped Institute", city: "Karachi", status: "approved", type: "" },
  { _id: U.blank2, name: "Old Entry Academy", city: "Quetta", status: "pending" }, // no type field at all
  { _id: U.blankOld, name: "Untyped (old)", city: "Karachi", status: "hidden", mergedInto: U.blank1 },
  { _id: U.typedName, name: "typed sample name" }, // unmatched: not on the list
]);
const S = {};
const s = (k, uni, extra = {}) => { const id = oid(); S[k] = id; return user(id, "student", `Hidden Student ${k}`, { city: "Karachi", university: uni, gender: "Female", createdAt: new Date(Date.now() - 100 * 864e5), pushTokens: [tok(k)], ...extra }); };
fake.seed(coll("User"), [
  ...POOL.map((id, i) => user(id, "admin", `Pool Admin ${i}`)),
  s("u1", U.uni), s("u2", U.uni, { gender: "Male" }), s("uOld", U.uniOld),
  s("c1", U.college), s("sc1", U.school),
  s("b1", U.blank1), s("b2", U.blank1, { gender: "Male" }), s("bOld", U.blankOld), s("b3", U.blank2),
  s("typed", U.typedName), s("none", null),
]);
let turn = 0;
const count = (filters, extra = {}) => call("POST", "/api/admin/push/audience/count", { body: { filters, ...extra }, tok: token(POOL[(turn++) % POOL.length], "admin") });
const secrets = () => [...Object.values(S).map(String), ...Object.keys(S).map((k) => `Hidden Student ${k}`), ...POOL.map(String)];

(async () => {
  const server = start();
  process.env.FLAG_PUSH_TARGETING = "on";
  const audience = reqS("./services/push/audience");

  console.log("── the filter");
  let r = await count({ universityTypes: ["university"] });
  check("university: the university's students and the rows merged into it (3)", r.status === 200 && r.json.total === 3, JSON.stringify(r.json));
  r = await count({ universityTypes: ["college"] });
  check("college: 1", r.json.total === 1);
  r = await count({ universityTypes: ["school", "college"] });
  check("school + college: 2", r.json.total === 2);
  r = await count({ universityTypes: ["university"], genders: ["Male"] });
  check("with another filter (Male): 1", r.json.total === 1);
  r = await count({ universityTypes: ["university"], universityIds: [String(U.college)] });
  check("with universityIds too: both must hold (nobody)", r.json.total === 0);

  console.log("── 'untyped': who the type filter leaves out because their university has no type yet");
  r = await count({ universityTypes: ["university"] });
  check("untyped: 4 students on 2 universities with no type (one merged row counts with its university; unmatched and none out)",
    JSON.stringify(r.json.untyped) === JSON.stringify({ students: 4, universities: 2 }), JSON.stringify(r.json.untyped));
  r = await count({ universityTypes: ["college"], genders: ["Male"] });
  check("untyped follows the other filters (Male: 1 student, 1 university)", JSON.stringify(r.json.untyped) === JSON.stringify({ students: 1, universities: 1 }), JSON.stringify(r.json.untyped));
  r = await count({ genders: ["Male"] });
  check("no type filter: no 'untyped' in the reply", r.status === 200 && !("untyped" in r.json));
  r = await count({ universityTypes: ["university"] }, { category: "dealsNearMe", campaign: true });
  check("a campaign count (category): same total and untyped", r.status === 200 && r.json.total === 3 && r.json.untyped.students === 4, JSON.stringify(r.json));

  console.log("── refused, never widened");
  for (const [label, f] of [["an unknown type", { universityTypes: ["academy"] }], ["not a list", { universityTypes: "college" }], ["too many", { universityTypes: ["university", "college", "school", "university"] }], ["a misspelt key", { universityType: ["college"] }]]) {
    r = await count(f);
    check(`${label}: 400`, r.status === 400, `${r.status} ${JSON.stringify(r.json)}`);
  }
  r = await count({ universityTypes: [] });
  check("an empty list: no filter (everyone), no 'untyped'", r.status === 200 && r.json.total === Object.keys(S).length && !("untyped" in r.json), JSON.stringify(r.json));

  console.log("── nothing of that type yet");
  const store = fake.STORE.get(coll("University"));
  const school = store.find((u) => String(u._id) === String(U.school));
  school.type = "";
  r = await count({ universityTypes: ["school"] });
  check("no school on the list: nobody (never everyone)", r.status === 200 && r.json.total === 0 && r.json.untyped.students === 5, JSON.stringify(r.json));
  school.type = "school";

  console.log("── the send uses the same query (campaignJob → userQuery)");
  const q = await audience.userQuery(audience.clean({ universityTypes: ["university"] }));
  const ids = (await reqS("./models/User").find(q).select("_id").lean()).map((u) => String(u._id)).sort();
  check("userQuery: exactly the university's students (incl. the merged row's)", JSON.stringify(ids) === JSON.stringify([S.u1, S.u2, S.uOld].map(String).sort()));
  check("clean keeps universityTypes, drops an empty one", JSON.stringify(audience.clean({ universityTypes: ["college"] })) === JSON.stringify({ universityTypes: ["college"] }) && JSON.stringify(audience.clean({ universityTypes: [] })) === "{}");
  check("UNIVERSITY_TYPES exported", JSON.stringify(audience.UNIVERSITY_TYPES) === JSON.stringify(["university", "college", "school"]));

  console.log("── counts only");
  r = await count({ universityTypes: ["college"] });
  const body = JSON.stringify(r.json);
  check("no person in the reply", !secrets().some((x) => body.includes(x)) && !/\b[a-f0-9]{24}\b/.test(body), body);

  finish(server);
})().catch((e) => { console.error(e); process.exit(1); });
