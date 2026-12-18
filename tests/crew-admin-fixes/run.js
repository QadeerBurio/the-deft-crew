// feat/crew-admin-redesign: the admin crew forms check what they're given (they used to answer 500, or save it)
//   POST /api/admin/crew/partners      the e-mail in any case / with spaces finds the account; only ambassador | influencer
//   POST /api/admin/crew/campaigns     brand and partner ids checked (a real brand, a real partner); perk 1-100;
//                                      cap a whole number; ends after it starts
//   POST /api/admin/crew/credentials   a known type, a real student (a wrong id was a 500, a missing one saved)
//   DELETE /api/admin/crew/credentials/:id   a wrong / unknown id: 404 (was 500 / 204)
//   GET /api/admin/crew/students?q=    find a student by name, e-mail, roll no or id (credentials.issue); 12 at most
//   node tests/crew-admin-fixes/run.js [serverDir]
const h = require("../hiring-fixes/harness")(process.argv[2], {
  extraRoutes: [["/api/admin/crew", "./routes/adminCrew.routes"]],
  models: ["EngagementProfile", "PartnerApplication", "PartnerPost", "AmbassadorWebApplication", "Credential", "Campaign", "University"],
});
const { call, check, oid, user, token, fake, coll, rows, same } = h;

const ADMIN = oid(); const S = oid(); const S2 = oid(); const B = oid(); const P = oid(); const N = oid();
fake.seed(coll("User"), [
  user(ADMIN, "admin", "Ada Admin"),
  { ...user(S, "student", "Sana Malik"), email: "sana.malik@uni.pk", rollNo: "NED-123", universityName: "NED University" },
  { ...user(S2, "student", "Sara Khan"), email: "sara@uni.pk" },
  { ...user(B, "brand", "Chai Spot"), brandName: "Chai Spot" },
  user(P, "student", "Ali Ambassador"),
  user(N, "student", "Nida Notpartner"),
]);
fake.seed(coll("EngagementProfile"), [{ _id: oid(), user: P, partner: { type: "ambassador", since: new Date(), university: "NED" } }, { _id: oid(), user: N }]);
const T = { admin: token(ADMIN, "admin"), S: token(S, "student") };

(async () => {
  const server = h.start();

  console.log("-- add partner");
  let r = await call("POST", "/api/admin/crew/partners", { tok: T.admin, body: { email: "  Sana.Malik@UNI.pk ", type: "ambassador", university: "NED University" } });
  check("the e-mail in another case, with spaces: found and added", r.status === 200 && same(r.json?.user?._id, S), `${r.status} ${r.text.slice(0, 120)}`);
  check("…the profile is an ambassador", rows("EngagementProfile", (p) => same(p.user, S))[0]?.partner?.type === "ambassador");
  r = await call("POST", "/api/admin/crew/partners", { tok: T.admin, body: { email: "sara@uni.pk", type: "admin" } });
  check("an unknown type: 400, nothing changed", r.status === 400 && !rows("EngagementProfile", (p) => same(p.user, S2)).length);
  r = await call("POST", "/api/admin/crew/partners", { tok: T.admin, body: { email: "nobody@uni.pk", type: "influencer" } });
  check("no such account: 404 with a clear message", r.status === 404 && /no account/.test(r.json?.message));
  r = await call("POST", "/api/admin/crew/partners", { tok: T.admin, body: { email: "sana.malik@uni.p.", type: "influencer" } });
  check("the e-mail is matched whole (a regex character doesn't widen it)", r.status === 404);

  console.log("-- campaigns");
  const C = { name: "  winter fair  ", brandId: String(B), partnerId: String(P), followerPercent: 15, startsAt: "2026-12-20", endsAt: "2027-01-20", cap: "" };
  for (const [what, body, code] of [
    ["a wrong brand id", { ...C, brandId: "nope" }, 400],
    ["a wrong partner id", { ...C, partnerId: "x" }, 400],
    ["perk 0", { ...C, followerPercent: 0 }, 400],
    ["perk 150", { ...C, followerPercent: 150 }, 400],
    ["cap 2.5", { ...C, cap: 2.5 }, 400],
    ["cap -1", { ...C, cap: -1 }, 400],
    ["ends before it starts", { ...C, startsAt: "2027-01-20", endsAt: "2026-12-20" }, 400],
    ["a date that isn't one", { ...C, startsAt: "soon" }, 400],
    ["a user who isn't a brand", { ...C, brandId: String(S2) }, 404],
    ["a partner id that isn't a partner", { ...C, partnerId: String(N) }, 404],
    ["no such brand", { ...C, brandId: String(oid()) }, 404],
  ]) {
    r = await call("POST", "/api/admin/crew/campaigns", { tok: T.admin, body });
    check(`${what}: ${code}, nothing saved`, r.status === code && rows("Campaign").length === 0, `${r.status} ${r.text.slice(0, 100)}`);
  }
  r = await call("POST", "/api/admin/crew/campaigns", { tok: T.admin, body: C });
  const camp = rows("Campaign")[0];
  check("a good campaign: 201, live, name trimmed, no cap", r.status === 201 && camp && camp.status === "live" && camp.name === "winter fair" && camp.cap === null && camp.followerPercent === 15, `${r.status} ${r.text.slice(0, 120)}`);
  r = await call("POST", "/api/admin/crew/campaigns", { tok: T.admin, body: { ...C, name: "with cap", cap: "50", startsAt: "", endsAt: "" } });
  const c2 = rows("Campaign", (c) => c.name === "with cap")[0];
  check("a cap and no dates: 201, 30 days from now", r.status === 201 && c2.cap === 50 && Math.abs(new Date(c2.endsAt) - new Date(c2.startsAt) - 30 * 86400000) < 5000);

  console.log("-- credentials");
  r = await call("POST", "/api/admin/crew/credentials", { tok: T.admin, body: { userId: "not-an-id", type: "certificate" } });
  check("a wrong student id: 400 (was 500), nothing saved", r.status === 400 && rows("Credential").length === 0, `${r.status}`);
  r = await call("POST", "/api/admin/crew/credentials", { tok: T.admin, body: { userId: String(oid()), type: "certificate" } });
  check("no such student: 404, nothing saved", r.status === 404 && rows("Credential").length === 0);
  r = await call("POST", "/api/admin/crew/credentials", { tok: T.admin, body: { userId: String(S), type: "diploma" } });
  check("an unknown type: 400", r.status === 400 && rows("Credential").length === 0);
  r = await call("POST", "/api/admin/crew/credentials", { tok: T.admin, body: { userId: String(S), type: "certificate", note: "fall term" } });
  const cred = rows("Credential")[0];
  check("a real student: 201, issued", r.status === 201 && cred?.status === "issued" && same(cred.user, S));
  r = await call("DELETE", "/api/admin/crew/credentials/nope", { tok: T.admin });
  check("revoke a wrong id: 404 (was 500)", r.status === 404);
  r = await call("DELETE", `/api/admin/crew/credentials/${oid()}`, { tok: T.admin });
  check("revoke an unknown id: 404 (was 204)", r.status === 404);
  r = await call("DELETE", `/api/admin/crew/credentials/${cred._id}`, { tok: T.admin });
  check("revoke a real one: 204, revoked", r.status === 204 && rows("Credential")[0].status === "revoked");

  console.log("-- student search");
  r = await call("GET", "/api/admin/crew/students?q=uni.pk", { tok: T.admin });
  check("by e-mail: students only (no brand, no admin)", r.status === 200 && r.json.length === 2 && r.json.every((u) => [String(S), String(S2)].includes(String(u._id))), JSON.stringify(r.json));
  const sana = r.json.find((u) => same(u._id, S));
  check("…name, e-mail and university for the picker, nothing else", sana && sana.name === "Sana Malik" && sana.email === "sana.malik@uni.pk" && sana.university === "NED University" && Object.keys(sana).sort().join() === "_id,email,name,university");
  r = await call("GET", "/api/admin/crew/students?q=NED-1", { tok: T.admin });
  check("by roll no", r.json.length === 1 && same(r.json[0]._id, S));
  r = await call("GET", `/api/admin/crew/students?q=${S}`, { tok: T.admin });
  check("by id", r.json.length === 1 && same(r.json[0]._id, S));
  r = await call("GET", "/api/admin/crew/students?q=a", { tok: T.admin });
  check("one letter: nothing (2 at least)", r.status === 200 && r.json.length === 0);
  r = await call("GET", "/api/admin/crew/students?q=.*", { tok: T.admin });
  check("regex characters are text", r.status === 200 && r.json.length === 0);
  r = await call("GET", "/api/admin/crew/students?q=sa", { tok: T.S });
  check("a student can't search", r.status === 403);
  const src = require("fs").readFileSync(require("path").join(h.SERVER, "routes", "adminCrew.routes.js"), "utf8");
  check("the search needs credentials.issue", src.includes('"GET /students": "credentials.issue"'));

  h.finish(server);
})().catch((e) => { console.error(e); process.exit(1); });
