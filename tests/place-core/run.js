// Push targeting phase 3, place-core: one city normalizer (services/place/city.js), the effective city, the audit.
//   no behaviour change: the surprise-box rule (services/surplus/city.js) and the push audience's two rules
//   (services/push/audience.js) give exactly what the code before this branch gave, for a matrix of typed cities
//   the alias list: "Isb", "ICT", "pindi", "rawal pindi", "lhr", "khi" → the city; unknown cities stay as typed
//   effectiveCity: own city, else the university's city, else none
//   effectiveCityFilter: students in the city (any alias), students with no city whose university is in it, and every
//   student with no effective city at all; nobody else
//   audit: counts by source, top cities, unmatched values (2+ students), singletons and personal-looking values
//   counted only; the output never carries a name, an e-mail, a phone or an id
//   node tests/place-core/run.js [serverDir]
const path = require("path");
const fs = require("fs");
const { spawnSync } = require("child_process");
const h = require(path.join(__dirname, "..", "hiring-fixes", "harness"))(process.argv[2]);
const { reqS, check, oid, user, fake, coll, finish } = h;
const SERVER = path.resolve(process.argv[2] || path.join(__dirname, "..", ".."));

const place = reqS("./services/place/city");
const surplus = reqS("./services/surplus/city");
const { audit, format } = reqS("./services/place/audit");

// the rules exactly as they were written before this branch (copied from origin/main 7704ee1e)
const OLD = {
  cityName: (s) => String(s || "").split(",")[0].normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim().slice(0, 60),
  escapeRe: (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
  esc: (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
};
OLD.cityFilter = (name) => ({ $regex: `^\\s*${OLD.escapeRe(name).replace(/ /g, "\\s+")}\\s*(,.*)?$`, $options: "i" });
OLD.audienceExact = (c) => new RegExp(`^\\s*${OLD.esc(c)}\\s*$`, "i");
OLD.groupStrict = (c) => new RegExp(`^${OLD.esc(c)}$`, "i");
OLD.CITY_RE = /^[A-Za-z][A-Za-z .'-]{1,59}$/;

const TYPED = ["Karachi", " karachi ", "Karachi, Pakistan", "Karāchi", "KARACHI", "Isb", "islamabad", "Rawalpindi ", "rawal  pindi",
  "D.I. Khan", "Dera Ismail Khan", "Bahawalpur", "lhr", "", null, undefined, "a+b", "St. John's", "Lahore (Cantt)", "x".repeat(80), "Multān"];

(async () => {
  const server = h.start();
  console.log("── no behaviour change");
  check("surprise boxes: services/surplus/city.js is the shared rule (same functions)", surplus.cityName === place.cityName && surplus.cityFilter === place.cityFilter);
  const nameSame = TYPED.every((t) => place.cityName(t) === OLD.cityName(t));
  check("cityName: the same result as before for every typed city", nameSame, TYPED.filter((t) => place.cityName(t) !== OLD.cityName(t)).join("|"));
  const filterSame = TYPED.filter((t) => typeof t === "string" && t).every((t) => JSON.stringify(place.cityFilter(OLD.cityName(t))) === JSON.stringify(OLD.cityFilter(OLD.cityName(t))));
  check("cityFilter: the same MongoDB filter as before", filterSame);
  const exactSame = TYPED.filter((t) => typeof t === "string").every((t) => String(place.exactCityRegex(t)) === String(OLD.audienceExact(t)) && String(place.strictCityRegex(t)) === String(OLD.groupStrict(t)));
  check("push audience: the same two city patterns as before (filters, saved groups)", exactSame);
  check("push audience: the same city input check", String(place.CITY_RE) === String(OLD.CITY_RE));
  const src = fs.readFileSync(path.join(SERVER, "services", "push", "audience.js"), "utf8");
  check("push audience: uses the shared rules (no city pattern of its own left)", /require\("\.\.\/place\/city"\)/.test(src) && !/new RegExp\(`\^/.test(src));

  // the audience engine and the surprise-box query still find the same people (fake Mongo)
  const U = coll("User");
  const S = {};
  const seedStudent = (k, city, university = null) => { S[k] = oid(); fake.seed(U, [user(S[k], "student", `${k} Test`, { city, university, accountStatus: "active" })]); };
  const UNI_LHR = oid(); const UNI_ISB = oid(); const UNI_NONE = oid(); const UNI_GONE = oid();
  fake.seed(coll("University"), [{ _id: UNI_LHR, name: "Sample Lahore University", city: "Lahore" }, { _id: UNI_ISB, name: "Sample Capital University", city: "ICT" },
    { _id: UNI_NONE, name: "Sample Cityless University", city: "" }]);
  seedStudent("lahore", "Lahore", UNI_LHR);
  seedStudent("lahoreSpaced", " lahore ", null);
  seedStudent("lahoreComma", "Lahore, Punjab", null);
  seedStudent("lhr", "lhr", null);
  seedStudent("uniLahore", "", UNI_LHR);
  seedStudent("uniIsb", "", UNI_ISB);
  seedStudent("isb", "Isb", null);
  seedStudent("islamabad", "Islamabad", UNI_LHR); // own city wins over the university's
  seedStudent("none", "", UNI_NONE);
  seedStudent("noneNoUni", "", null);
  seedStudent("goneUni", "", UNI_GONE); // a university row that no longer exists
  seedStudent("karachi", "Karachi", UNI_LHR);
  const audience = reqS("./services/push/audience");
  const found = async (q) => (await reqS("./models/User").find(q).select("_id").lean()).map((u) => Object.keys(S).find((k) => String(S[k]) === String(u._id))).filter(Boolean).sort();
  const aq = await audience.userQuery(audience.clean({ cities: ["lahore"] }));
  check("push audience 'lahore': the effective city (own city any case / spaces / ', Punjab' / alias, else the university's city); own city elsewhere and no place at all: out",
    JSON.stringify(await found(aq)) === JSON.stringify(["lahore", "lahoreComma", "lahoreSpaced", "lhr", "uniLahore"]), JSON.stringify(await found(aq)));
  const isbQ = await audience.userQuery(audience.clean({ cities: ["Islamabad"] }));
  check("push audience 'Islamabad': aliases both ways (Isb, a university in 'ICT'), own city over the university's; no place: out",
    JSON.stringify(await found(isbQ)) === JSON.stringify(["isb", "islamabad", "uniIsb"]), JSON.stringify(await found(isbQ)));
  const gq = audience.groupFilter({ kind: "rule", audience: { cities: ["Lahore"] } });
  check("saved group 'Lahore': exactly as before (the same letters only)", JSON.stringify(await found({ role: "student", ...gq })) === JSON.stringify(["lahore"]), JSON.stringify(await found(gq)));
  const sq = { role: "student", city: surplus.cityFilter(surplus.cityName("Lahore")) };
  check("surprise boxes 'Lahore': exactly as before (any case, spaces, ', Punjab')", JSON.stringify(await found(sq)) === JSON.stringify(["lahore", "lahoreComma", "lahoreSpaced"]), JSON.stringify(await found(sq)));

  console.log("── aliases");
  const al = { Isb: "Islamabad", ICT: "Islamabad", "islamabad capital territory": "Islamabad", pindi: "Rawalpindi", "rawal pindi": "Rawalpindi", RWP: "Rawalpindi",
    lhr: "Lahore", " LHR ": "Lahore", khi: "Karachi", "Karachi, Pakistan": "Karachi", fsd: "Faisalabad", Lyallpur: "Faisalabad", hyd: "Hyderabad", Sukkur: "Sukkur", "": "" };
  check("canonicalCity: aliases → the city; others as typed", Object.entries(al).every(([k, v]) => place.canonicalCity(k) === v), Object.entries(al).filter(([k, v]) => place.canonicalCity(k) !== v).map(([k]) => k).join("|"));
  check("sameCity: 'Isb' and 'islamabad' yes; 'Lahore' and 'Karachi' no; empty never", place.sameCity("Isb", "islamabad") && !place.sameCity("Lahore", "Karachi") && !place.sameCity("", ""));
  check("spellings: Islamabad → Islamabad, isb, ict, …; an unknown city → itself", JSON.stringify(place.spellings("isb")) === JSON.stringify(["Islamabad", "isb", "ict", "islamabad capital territory"]) && JSON.stringify(place.spellings("Sukkur")) === JSON.stringify(["Sukkur"]));

  console.log("── effective city");
  check("own city first", JSON.stringify(place.effectiveCity({ city: "pindi" }, "Lahore")) === JSON.stringify({ city: "Rawalpindi", source: "own" }));
  check("else the university's city", JSON.stringify(place.effectiveCity({ city: "  " }, "ICT")) === JSON.stringify({ city: "Islamabad", source: "university" }));
  check("else none", JSON.stringify(place.effectiveCity({ city: null }, "")) === JSON.stringify({ city: "", source: "none" }) && place.effectiveCity(null).source === "none");
  const lq = await place.effectiveCityFilter(["Lahore"]);
  check("Lahore: own (any spelling, alias, ', Punjab'), university city when no own city, and everyone with no city at all",
    JSON.stringify(await found({ role: "student", ...lq })) === JSON.stringify(["goneUni", "lahore", "lahoreComma", "lahoreSpaced", "lhr", "none", "noneNoUni", "uniLahore"]), JSON.stringify(await found(lq)));
  const iq = await place.effectiveCityFilter(["isb"]);
  check("Isb: 'Isb', 'Islamabad' (own, over a Lahore university), the ICT university's student, and the no-city students",
    JSON.stringify(await found({ role: "student", ...iq })) === JSON.stringify(["goneUni", "isb", "islamabad", "none", "noneNoUni", "uniIsb"]), JSON.stringify(await found(iq)));
  const two = await place.effectiveCityFilter(["Lahore", "Karachi"]);
  check("two cities: both, plus the no-city students", (await found({ role: "student", ...two })).includes("karachi") && (await found({ role: "student", ...two })).includes("uniLahore") && !(await found({ role: "student", ...two })).includes("isb"));
  check("no city given: null (the caller sends to everyone, as before)", (await place.effectiveCityFilter([])) === null && (await place.effectiveCityFilter(["", null])) === null);

  console.log("── audit");
  // values for the unmatched list: two typed by 2+ students, one singleton, contact-looking ones
  for (const [k, city] of [["t1", "Chak 5"], ["t2", "Sargodha"], ["t3", "sargodha"], ["t4", "Mirpur Khas"], ["t5", "someone@test.local"], ["t6", "0300 1234567"], ["t7", "Mirpur Khas"], ["t8", "Okara"]]) seedStudent(k, city, null);
  fake.seed(U, [user(oid(), "brand", "Brand Person", { city: "Gujranwala" })]); // not a student: not counted
  const r = await audit({ batch: 3 }); // small pages: the paging is exercised
  check("students counted (brands not)", r.students === Object.keys(S).length, `${r.students} vs ${Object.keys(S).length}`);
  check("by source: own / university / none", r.bySource.own === 15 && r.bySource.university === 2 && r.bySource.none === 3, JSON.stringify(r.bySource));
  check("own city differs from the university's (Islamabad at a Lahore university, Karachi at a Lahore university)", r.ownDiffersFromUniversity === 2, String(r.ownDiffersFromUniversity));
  check("alias used ('lhr', 'Isb')", r.aliasUsed === 2, String(r.aliasUsed));
  check("top cities: Lahore first (own + university + alias), only 2+ students, no digits",
    r.topCities[0].city === "Lahore" && r.topCities[0].count === 5 && r.topCities.every((c) => c.count >= 2 && !/\d|@/.test(c.city)), JSON.stringify(r.topCities));
  check("unmatched: 'mirpur khas' (2) and 'sargodha' (2), values only", JSON.stringify(r.unmatched) === JSON.stringify([{ value: "mirpur khas", count: 2 }, { value: "sargodha", count: 2 }]), JSON.stringify(r.unmatched));
  check("one-student values counted, not shown ('okara')", r.unmatchedSingletons === 1 && !JSON.stringify(r).includes("okara"));
  check("an @ or a digit: counted, never shown", r.unmatchedPersonalLooking === 3 && !/@|0300|Chak/.test(JSON.stringify(r)), String(r.unmatchedPersonalLooking));
  const text = format(r, new Date("2026-12-15T08:00:00Z"));
  const ids = Object.values(S).map(String);
  check("the printed audit: no name, e-mail, phone or id", !/Test|\w@\w|0300|Brand Person/.test(text) && !ids.some((i) => text.includes(i)) && /students: 20/.test(text) && /mirpur khas/.test(text), [/Test/, /\w@\w/, /0300/, /Brand Person/].filter((re) => re.test(text)).map(String).join(" ") + (ids.some((i) => text.includes(i)) ? " id" : "") + (/students: 20/.test(text) ? "" : " count") + (/mirpur khas/.test(text) ? "" : " value"));
  const script = spawnSync(process.execPath, [path.join(SERVER, "scripts", "place-city-audit.js")], { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot || "" }, encoding: "utf8", cwd: path.join(__dirname) });
  check("the script refuses to run without MONGO_URI (and writes nothing)", script.status === 1 && /Refusing to run: MONGO_URI is not set/.test(script.stderr), `${script.status} ${script.stderr.slice(0, 200)}`);

  finish(server);
})().catch((e) => { console.log(`CRASH ${e.stack}`); process.exit(1); });
