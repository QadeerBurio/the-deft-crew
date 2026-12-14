// Push targeting step 1: the profile prompt (GET/POST /api/me/audience-prompt) behind pushTargeting.
// Owner rules: flag off → as before (404); guests and non-students never asked; asks only for what is missing
// (city / a matched university); after a dismiss, ask again once after 30 days, then never; a university save
// fills the city only when it is empty; responses carry no personal data.
//   node tests/push-audience-prompt/run.js [serverDir]
const path = require("path");
const h = require(path.join(__dirname, "..", "hiring-fixes", "harness"))(process.argv[2], {
  extraRoutes: [["/api/me", "./routes/meAudiencePrompt.routes"]],
});
const { reqS, call, check, oid, user, token, fake, coll, start, finish } = h;

const UNI = oid(); const UNI_HIDDEN = oid(); const UNI_PENDING = oid();
fake.seed(coll("University"), [
  { _id: UNI, name: "Mehran University of Engineering & Technology", shortName: "MUET", city: "Jamshoro", status: "approved" },
  { _id: UNI_HIDDEN, name: "Old Name College", city: "Quetta", status: "hidden", mergedInto: UNI },
  { _id: UNI_PENDING, name: "Waiting College", city: "Sukkur", status: "pending" },
]);
const STU = oid(); const STU2 = oid(); const DONE = oid(); const MERGED = oid(); const GUEST = oid(); const BRAND = oid(); const CITYSET = oid();
fake.seed(coll("User"), [
  user(STU, "student", "Prompt Student", { city: "", university: null, universityName: "" }),
  user(STU2, "student", "Second Student", { city: "", university: UNI_PENDING, universityName: "Waiting College" }),
  user(DONE, "student", "Done Student", { city: "Karachi", university: UNI, universityName: "Mehran University of Engineering & Technology" }),
  user(MERGED, "student", "Merged Student", { city: "Quetta", university: UNI_HIDDEN, universityName: "Old Name College" }),
  user(GUEST, "student", "Guest User", { isGuest: true, city: "" }),
  user(BRAND, "brand", "Some Brand", { city: "" }),
  user(CITYSET, "student", "City Student", { city: "Lahore", university: null, universityName: "" }),
]);
const row = (id) => (fake.STORE.get(coll("User")) || []).find((u) => String(u._id) === String(id));
const DAY = 24 * 3600 * 1000;
const PERSONAL = /Prompt Student|Second Student|@test\.local|phone|email|pushTokens/i;

(async () => {
  const server = start();
  const T = { stu: token(STU, "student"), stu2: token(STU2, "student"), done: token(DONE, "student"), merged: token(MERGED, "student"), guest: token(GUEST, "student"), brand: token(BRAND, "brand"), cityset: token(CITYSET, "student") };
  const { mayAsk, ASK_AGAIN_MS } = reqS("./routes/meAudiencePrompt.routes")._test;

  console.log("── flag off: as before");
  delete process.env.FLAG_PUSH_TARGETING;
  let r = await call("GET", "/api/me/audience-prompt", { tok: T.stu });
  check("flag off → 404", r.status === 404, String(r.status));
  r = await call("POST", "/api/me/audience-prompt", { tok: T.stu, body: { city: "Karachi" } });
  check("flag off → POST 404, nothing written", r.status === 404 && row(STU).city === "");
  r = await call("GET", "/api/me/audience-prompt", {});
  check("no token (a guest) → 404", r.status === 404, String(r.status));

  console.log("── flag on");
  process.env.FLAG_PUSH_TARGETING = "on";
  r = await call("GET", "/api/me/audience-prompt", {});
  check("guest (no token) → 404", r.status === 404, String(r.status));
  r = await call("GET", "/api/me/audience-prompt", { tok: T.brand });
  check("non-student → never asked", r.status === 404 || (r.status === 200 && r.json.data.ask === false), `${r.status} ${JSON.stringify(r.json)}`);
  r = await call("GET", "/api/me/audience-prompt", { tok: T.stu });
  check("missing both → ask, missing city + university", r.status === 200 && r.json.data.ask === true && r.json.data.missing.city === true && r.json.data.missing.university === true, JSON.stringify(r.json));
  check("response carries no personal data", !PERSONAL.test(JSON.stringify(r.json)));
  r = await call("GET", "/api/me/audience-prompt", { tok: T.stu2 });
  check("a stored but not-approved university counts as missing", r.json.data.ask === true && r.json.data.missing.university === true, JSON.stringify(r.json));
  r = await call("GET", "/api/me/audience-prompt", { tok: T.merged });
  check("a stored university merged into an approved one counts as set → no ask", r.json.data.ask === false, JSON.stringify(r.json));
  r = await call("GET", "/api/me/audience-prompt", { tok: T.done });
  check("nothing missing → no ask", r.json.data.ask === false, JSON.stringify(r.json));

  console.log("── the 30-day rule");
  const now = Date.now();
  check("never dismissed → ask", mayAsk(undefined, now) === true && mayAsk({ dismissals: 0 }, now) === true);
  check("ASK_AGAIN_MS is 30 days", ASK_AGAIN_MS === 30 * DAY);
  check("one dismiss, 29 days ago → no", mayAsk({ dismissals: 1, dismissedAt: new Date(now - 29 * DAY) }, now) === false);
  check("one dismiss, 30 days ago → yes (once)", mayAsk({ dismissals: 1, dismissedAt: new Date(now - 30 * DAY) }, now) === true);
  check("two dismissals → never, even a year later", mayAsk({ dismissals: 2, dismissedAt: new Date(now - 365 * DAY) }, now) === false);

  r = await call("POST", "/api/me/audience-prompt", { tok: T.stu2, body: { dismiss: true } });
  check("dismiss → 200, ask false", r.status === 200 && r.json.data.ask === false, JSON.stringify(r.json));
  check("dismiss stored: dismissals 1", row(STU2).audiencePrompt && row(STU2).audiencePrompt.dismissals === 1);
  r = await call("GET", "/api/me/audience-prompt", { tok: T.stu2 });
  check("right after a dismiss → no ask", r.json.data.ask === false);
  row(STU2).audiencePrompt.dismissedAt = new Date(Date.now() - 29 * DAY);
  r = await call("GET", "/api/me/audience-prompt", { tok: T.stu2 });
  check("29 days later → still no", r.json.data.ask === false);
  row(STU2).audiencePrompt.dismissedAt = new Date(Date.now() - 31 * DAY);
  r = await call("GET", "/api/me/audience-prompt", { tok: T.stu2 });
  check("31 days later → ask again", r.json.data.ask === true, JSON.stringify(r.json));
  await call("POST", "/api/me/audience-prompt", { tok: T.stu2, body: { dismiss: true } });
  check("second dismiss → dismissals 2", row(STU2).audiencePrompt.dismissals === 2);
  row(STU2).audiencePrompt.dismissedAt = new Date(Date.now() - 400 * DAY);
  r = await call("GET", "/api/me/audience-prompt", { tok: T.stu2 });
  check("after the second dismiss → never again", r.json.data.ask === false);
  await call("POST", "/api/me/audience-prompt", { tok: T.stu2, body: { dismiss: true } });
  check("a third dismiss stays capped at 2", row(STU2).audiencePrompt.dismissals === 2);

  console.log("── saves");
  r = await call("POST", "/api/me/audience-prompt", { tok: T.stu, body: { universityId: String(UNI_PENDING) } });
  check("a not-approved university is refused (400), nothing written", r.status === 400 && !row(STU).university, String(r.status));
  r = await call("POST", "/api/me/audience-prompt", { tok: T.stu, body: { universityId: "not-an-id" } });
  check("a bad id → 400", r.status === 400, String(r.status));
  r = await call("POST", "/api/me/audience-prompt", { tok: T.stu, body: { universityId: String(UNI) } });
  check("university save → 200; university + name set", r.status === 200 && String(row(STU).university) === String(UNI) && row(STU).universityName === "Mehran University of Engineering & Technology", `${r.status} ${JSON.stringify(r.json)}`);
  check("…the empty city filled from the university", row(STU).city === "Jamshoro", row(STU).city);
  check("…nothing missing now → ask false", r.json.data.ask === false, JSON.stringify(r.json));
  r = await call("POST", "/api/me/audience-prompt", { tok: T.cityset, body: { universityId: String(UNI) } });
  check("a city the student set is never overwritten by a university save", r.status === 200 && row(CITYSET).city === "Lahore", row(CITYSET).city);

  r = await call("POST", "/api/me/audience-prompt", { tok: T.cityset, body: { city: "x@y.com" } });
  check("a city that isn't a place name → 400", r.status === 400 && row(CITYSET).city === "Lahore", String(r.status));
  r = await call("POST", "/api/me/audience-prompt", { tok: T.cityset, body: { city: "K" } });
  check("a one-letter city → 400", r.status === 400, String(r.status));
  r = await call("POST", "/api/me/audience-prompt", { tok: T.cityset, body: { city: "Rahim Yar Khan" } });
  check("city save → 200, city + cityConfirmedAt set", r.status === 200 && row(CITYSET).city === "Rahim Yar Khan" && !!row(CITYSET).cityConfirmedAt, `${r.status} ${row(CITYSET).city}`);
  r = await call("POST", "/api/me/audience-prompt", { tok: T.stu, body: {} });
  check("an empty body → 400", r.status === 400, String(r.status));
  r = await call("POST", "/api/me/audience-prompt", { body: { city: "Karachi" } });
  check("guest POST → 404, nothing written", r.status === 404 && row(GUEST).city === "");

  console.log("── flag scoped to ids");
  process.env.FLAG_PUSH_TARGETING = `ids:${STU}`;
  r = await call("GET", "/api/me/audience-prompt", { tok: T.stu });
  check("ids:<student> → that student gets 200", r.status === 200, String(r.status));
  r = await call("GET", "/api/me/audience-prompt", { tok: T.stu2 });
  check("…another student gets 404", r.status === 404, String(r.status));
  delete process.env.FLAG_PUSH_TARGETING;

  finish(server);
})().catch((e) => { console.error("CRASH", e); process.exit(1); });
