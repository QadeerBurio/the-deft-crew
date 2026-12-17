// suspension batch 2, on in-memory data (no database, no network, no .env): while accountStatusEnforce is on,
//   events: an event whose creator, or whose organizer workspace's owner, is locked out is left out of /feed, /latest,
//     /search, /category, /provider, and its page is 404; other events (no creator, an admin's) stay
//   mention search: locked connections can't be @mentioned; the search text is escaped (no regex errors)
//   job bookmarks: a locked employer's job is left out and total matches the list
//   jobs site filter counts (publicJobs.facets): the same jobs as the list
//   AI chat: a live stream of an account that gets suspended ends at once (no more tokens, nothing saved)
//   kill switch (flag off): everything as before
//   node tests/suspension-batch2/run.js [serverDir]
const h = require("../hiring-fixes/harness")(process.argv[2], {
  extraRoutes: [
    ["/api/events", "./routes/event.routes"],
    ["/api/social", "./routes/social.routes"],
    ["/api/admin/suspensions", "./routes/adminSuspensions.routes"],
  ],
  models: ["AccountAppeal", "OrganizerMembership", "OrganizerWorkspace"],
});
const { reqS, call, check, oid, user, token, fake, coll, rows } = h;
const DAY = 864e5;

const id = { admin: oid(), s1: oid(), ok: oid(), gone: oid(), brand: oid(), org: oid(), emp: oid(), emp2: oid() };
const seed = [
  user(id.admin, "admin", "Admin One"),
  user(id.s1, "student", "Sana Viewer", { accountStatus: "active", connections: [id.ok, id.gone] }),
  user(id.ok, "student", "Zara Present", { accountStatus: "active" }),
  user(id.gone, "student", "Zara Absent", { accountStatus: "active" }),
  user(id.brand, "brand", "Brand Host", { brandName: "Brand Host", brandApprovalStatus: "approved", accountStatus: "active" }),
  user(id.org, "student", "Org Owner", { accountStatus: "active" }),
  user(id.emp, "employee", "Employer Gone", { companyName: "Gone Co", accountStatus: "active" }),
  user(id.emp2, "employee", "Employer Here", { companyName: "Here Co", accountStatus: "active" }),
];
fake.seed(coll("User"), seed);
const T = Object.fromEntries(Object.keys(id).map((k) => [k, token(id[k], seed.find((s) => String(s._id) === String(id[k])).role)]));
const WS = oid();
fake.seed(coll("OrganizerMembership"), [{ _id: oid(), userId: id.org, workspaceId: WS, role: "owner" }]);
const { Event } = reqS("./models/Event");
const ev = { brand: oid(), org: oid(), plain: oid(), admin: oid() };
const E = (k, extra) => ({ _id: ev[k], title: `Meetup ${k}`, description: "a meetup", organizer: "Host", type: "Workshop", categories: ["Workshop"], source: "manual", status: "approved", isExpired: false, tags: [], createdAt: new Date(Date.now() - Object.keys(ev).indexOf(k) * 1000), ...extra });
fake.seed(Event.collection.collectionName, [
  E("brand", { creator: id.brand }),
  E("org", { creator: null, ownerMeta: { kind: "organizer", workspaceId: WS, draftId: oid() } }),
  E("plain", {}),
  E("admin", { creator: id.admin }),
]);
const job = { gone: oid(), here: oid() };
const J = (k, by) => ({ _id: job[k], title: `Intern ${k}`, companyName: k === "gone" ? "Gone Co" : "Here Co", postedBy: by, active: true, type: "Internship", category: "Technology", locationType: "Onsite", location: "Karachi, Pakistan", citySlug: "karachi", applicationDeadline: new Date(Date.now() + 30 * DAY), createdAt: new Date(), archivedAt: null });
fake.seed(coll("Job"), [J("gone", id.emp), J("here", id.emp2)]);
rows("User", (u) => String(u._id) === String(id.s1))[0].savedJobs = [{ jobId: job.gone, savedAt: new Date(), tag: "" }, { jobId: job.here, savedAt: new Date(), tag: "" }];

const has = (r, x) => r.text.includes(String(x));
const suspend = (target) => call("POST", `/api/admin/suspensions/users/${id[target]}/suspend`, { tok: T.admin, body: { duration: "7d", code: "spam", note: "batch 2 test" } });

(async () => {
  const server = h.start();
  const suspension = reqS("./services/suspension");
  const accountStatus = reqS("./services/accountStatus");
  const publicJobs = reqS("./services/jobsWeb/publicJobs");
  const reset = () => { suspension.bustHidden(); accountStatus.bust(); publicJobs._resetCache(); };
  let r;

  console.log("-- before: flag on, nobody locked → everything as before");
  process.env.FLAG_ACCOUNT_STATUS_ENFORCE = "on"; reset();
  r = await call("GET", "/api/events/feed", { tok: T.s1 });
  check("feed: all four events", r.status === 200 && r.json?.events?.length === 4 && r.json.pagination.total === 4, r.text.slice(0, 200));
  const facets0 = await publicJobs.facets();
  check("facets: 2 jobs", facets0.total === 2 && facets0.internships === 2, JSON.stringify(facets0).slice(0, 200));

  console.log("-- lock the brand (event creator), the organizer, one connection, one employer");
  for (const k of ["brand", "org", "gone", "emp"]) {
    r = await suspend(k);
    check(`${k} suspended`, r.status === 200, r.text.slice(0, 160));
  }
  reset();

  console.log("-- events");
  r = await call("GET", "/api/events/feed", { tok: T.s1 });
  check("feed: the brand's and the organizer's events gone; the plain and the admin's stay; total 2",
    r.status === 200 && !has(r, ev.brand) && !has(r, ev.org) && has(r, ev.plain) && has(r, ev.admin) && r.json.pagination.total === 2, r.text.slice(0, 300));
  r = await call("GET", "/api/events/feed?search=meetup", { tok: T.s1 });
  check("feed with search: same", r.status === 200 && !has(r, ev.brand) && !has(r, ev.org) && has(r, ev.plain), r.text.slice(0, 200));
  r = await call("GET", "/api/events/latest", {});
  check("latest: hidden ones gone", r.status === 200 && !has(r, ev.brand) && !has(r, ev.org) && has(r, ev.plain), r.text.slice(0, 200));
  r = await call("GET", "/api/events/search?q=meetup", { tok: T.s1 });
  check("search: hidden ones gone", r.status === 200 && !has(r, ev.brand) && !has(r, ev.org) && has(r, ev.plain), r.text.slice(0, 200));
  r = await call("GET", "/api/events/category/Workshop", {});
  check("category: hidden ones gone", r.status === 200 && !has(r, ev.brand) && !has(r, ev.org) && has(r, ev.plain), r.text.slice(0, 200));
  r = await call("GET", "/api/events/provider/manual", {});
  check("provider: hidden ones gone", r.status === 200 && !has(r, ev.brand) && !has(r, ev.org) && has(r, ev.plain), r.text.slice(0, 200));
  r = await call("GET", `/api/events/${ev.brand}`, { tok: T.s1 });
  check("the brand's event page → 404", r.status === 404, r.text.slice(0, 120));
  r = await call("GET", `/api/events/${ev.org}`, { tok: T.s1 });
  check("the organizer's event page → 404", r.status === 404, r.text.slice(0, 120));
  r = await call("GET", `/api/events/${ev.plain}`, { tok: T.s1 });
  check("another event's page → 200", r.status === 200, r.text.slice(0, 120));
  check("ownerMeta never in a reply", !r.text.includes("ownerMeta") && !r.text.includes(String(WS)));

  console.log("-- mention search");
  r = await call("GET", "/api/social/users/mention-search?q=Zara", { tok: T.s1 });
  check("the locked connection can't be mentioned; the other can", r.status === 200 && r.json.users.length === 1 && String(r.json.users[0]._id) === String(id.ok), r.text.slice(0, 200));
  r = await call("GET", `/api/social/users/mention-search?q=${encodeURIComponent("(Zara[")}`, { tok: T.s1 });
  check("regex characters in the text: 200, no match (was a 500)", r.status === 200 && r.json.users.length === 0, r.text.slice(0, 160));

  console.log("-- job bookmarks");
  r = await call("GET", "/api/jobs/bookmarks", { tok: T.s1 });
  check("the locked employer's job gone, total 1", r.status === 200 && r.json.bookmarks.length === 1 && r.json.total === 1 && !has(r, job.gone) && has(r, job.here), r.text.slice(0, 300));

  console.log("-- jobs site filter counts");
  const facets1 = await publicJobs.facets();
  check("facets: 1 job (the list's)", facets1.total === 1 && facets1.internships === 1 && facets1.categories.find((c) => c.value === "Technology")?.count === 1, JSON.stringify(facets1).slice(0, 200));
  const list = await publicJobs.list({ limit: 50 });
  check("…and the list agrees", (list.total ?? list.jobs?.length) === facets1.total, JSON.stringify(list).slice(0, 200));

  console.log("-- AI chat: a live stream ends when its account is suspended");
  // the chat-service config wants these names at load; placeholders, nothing connects (only the streaming service runs)
  process.env.MONGO_URI = process.env.MONGO_URI || "mongodb://127.0.0.1:9/none";
  process.env.BACKEND_MONGO_URI = process.env.BACKEND_MONGO_URI || "mongodb://127.0.0.1:9/none";
  const { streamingService } = reqS("./chat-service/dist/services/streaming.service");
  const { openaiService } = reqS("./chat-service/dist/services/openai.service");
  const fakeRes = () => { const out = []; return { out, writableEnded: false, write(s) { if (this.writableEnded) throw new Error("write after end"); out.push(s); }, end() { this.writableEnded = true; }, on() {} }; };
  let release; const gate = new Promise((ok) => { release = ok; });
  let aborted = false;
  const saved = openaiService.openaiClient;
  openaiService.openaiClient = { chat: { completions: { create: async () => ({
    controller: { abort: () => { aborted = true; } },
    async *[Symbol.asyncIterator]() {
      yield { choices: [{ delta: { content: "Hello " } }] };
      await gate;
      yield { choices: [{ delta: { content: "secret rest" } }] };
    },
  }) } } };
  const res = fakeRes();
  const untrack = suspension.trackStream(id.ok, () => { res.write(`data: ${JSON.stringify({ code: "ACCOUNT_LOCKED" })}\n\n`); res.end(); });
  let completed = false;
  const run = streamingService.streamChatCompletion("sys", "hi", [], res, async () => { completed = true; });
  await new Promise((ok) => setTimeout(ok, 30));
  check("the stream is live (first token sent)", res.out.some((s) => s.includes("Hello")), res.out.join("|"));
  r = await suspend("ok");
  check("the account suspended", r.status === 200, r.text.slice(0, 120));
  release(); await run;
  check("the reply ended with ACCOUNT_LOCKED, no more tokens, nothing saved",
    res.writableEnded && res.out.some((s) => s.includes("ACCOUNT_LOCKED")) && !res.out.join("").includes("secret rest") && !completed, res.out.join("|"));
  check("the model call was aborted", aborted);
  check("dropStreams after: nothing left to drop", suspension.dropStreams(id.ok) === 0);
  const res2 = fakeRes(); res2.end();
  openaiService.openaiClient = { chat: { completions: { create: async () => { throw new Error("must not be called"); } } } };
  await streamingService.streamChatCompletion("sys", "hi", [], res2, async () => {});
  check("a reply already ended: the model is never asked", res2.out.length === 0);
  const res3 = fakeRes(); const un3 = suspension.trackStream(id.s1, () => res3.end());
  check("another user's stream untouched", suspension.dropStreams(id.ok) === 0 && !res3.writableEnded);
  un3(); untrack();
  check("guests / no id: never tracked", typeof suspension.trackStream("", () => {}) === "function" && suspension.dropStreams("") === 0);
  openaiService.openaiClient = saved;

  console.log("-- kill switch: flag off → everything back");
  process.env.FLAG_ACCOUNT_STATUS_ENFORCE = "off"; reset();
  r = await call("GET", "/api/events/feed", { tok: T.s1 });
  check("feed: all four again", r.status === 200 && r.json.pagination.total === 4, r.text.slice(0, 200));
  r = await call("GET", `/api/events/${ev.org}`, { tok: T.s1 });
  check("the organizer's page again", r.status === 200, r.text.slice(0, 120));
  r = await call("GET", "/api/social/users/mention-search?q=Zara", { tok: T.s1 });
  check("both connections mentionable", r.status === 200 && r.json.users.length === 2, r.text.slice(0, 200));
  r = await call("GET", "/api/jobs/bookmarks", { tok: T.s1 });
  check("both bookmarks, total 2", r.status === 200 && r.json.total === 2 && r.json.bookmarks.length === 2, r.text.slice(0, 200));
  check("facets: 2 again", (await publicJobs.facets()).total === 2);
  delete process.env.FLAG_ACCOUNT_STATUS_ENFORCE;

  h.finish(server);
})().catch((e) => { console.error(e); process.exit(1); });
