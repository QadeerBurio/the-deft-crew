// Coach v3 round 2 (owner, 13 Dec): the daily caps on paid AI calls are kept in Mongo (models/AiDayUsage), per user
// per Karachi day, shared by every instance and kept across restarts (utils/userRateLimit.js dayBudget).
//   - coach model (RATE_LIMIT_RESUME_AI_COACH_DAY_MAX, default 40) and AI spelling (RATE_LIMIT_RESUME_SPELL_DAY_MAX,
//     default 60): take() until the max, then false; the next Karachi day starts again; users and kinds apart
//   - two calls at once can't pass the max (atomic: count only while under it)
//   - no user, or Mongo failing → false (the cheaper path), logged by error name only
//   - the indexes: unique user + kind + day, TTL on expiresAt (2 days after the day); spelling cache: unique key, TTL
//     30 days, the words only (never the text)
//   - spelling(): one AI call per new text, then the cache (this process and Mongo); over the spelling cap or with
//     the AI down: [] (the offline list), never cached
//   node tests/coach-model-budget/run.js [serverDir]
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || "test-only-not-a-key";
const h = require("../hiring-fixes/harness")(process.argv[2], { models: ["AiDayUsage", "ResumeSpellCache"] });
const { check, fake, coll, reqS } = h;

(async () => {
  const L = reqS("./utils/userRateLimit");
  const Usage = reqS("./models/AiDayUsage");
  const Spell = reqS("./models/ResumeSpellCache");
  const rows = () => fake.STORE.get(coll("AiDayUsage")) || [];
  const DAY1 = Date.parse("2026-12-13T10:00:00+05:00");

  console.log("-- coach model: up to the max, then false");
  delete process.env.RATE_LIMIT_RESUME_AI_COACH_DAY_MAX;
  check("default max 40 (coach) and 60 (spelling)", L.coachModelBudget.max() === 40 && L.spellBudget.max() === 60);
  process.env.RATE_LIMIT_RESUME_AI_COACH_DAY_MAX = "3";
  check("the max is read on every call (env)", L.coachModelBudget.max() === 3);
  const got = [];
  for (let i = 0; i < 5; i += 1) got.push(await L.coachModelBudget.take("u1", DAY1));
  check("3 allowed, then false", got.join() === "true,true,true,false,false", got.join());
  check("used() says 3", (await L.coachModelBudget.used("u1", DAY1)) === 3);
  const row = rows().find((x) => x.user === "u1" && x.kind === "coach");
  check("one row per user + kind + Karachi day, n = 3", rows().filter((x) => x.user === "u1" && x.kind === "coach").length === 1 && row.n === 3 && row.day === "2026-12-13", row);
  check("the row ends 2 days after its day (expiresAt = 16 Dec 00:00 Karachi)", row.expiresAt instanceof Date && row.expiresAt.toISOString() === "2026-12-15T19:00:00.000Z", row.expiresAt);
  check("Karachi day: 13 Dec 23:30 Karachi is still the 13th, 00:30 is the 14th", L.karachiDay(Date.parse("2026-12-13T23:30:00+05:00")) === "2026-12-13" && L.karachiDay(Date.parse("2026-12-14T00:30:00+05:00")) === "2026-12-14");
  check("the next Karachi day starts again", (await L.coachModelBudget.take("u1", Date.parse("2026-12-14T00:30:00+05:00"))) === true);
  check("another user has their own count", (await L.coachModelBudget.take("u2", DAY1)) === true);
  check("spelling is counted apart from the coach model", (await L.spellBudget.take("u1", DAY1)) === true && (await L.spellBudget.used("u1", DAY1)) === 1);
  check("no user → false (never counted against nobody)", (await L.coachModelBudget.take(null, DAY1)) === false && (await L.coachModelBudget.take("", DAY1)) === false);

  console.log("-- two calls at once");
  process.env.RATE_LIMIT_RESUME_AI_COACH_DAY_MAX = "3";
  const many = await Promise.all(Array.from({ length: 8 }, () => L.coachModelBudget.take("u3", DAY1)));
  check("8 at once with max 3: exactly 3 allowed", many.filter(Boolean).length === 3, many.join());
  check("…and the count is 3, never more", rows().find((x) => x.user === "u3").n === 3);

  console.log("-- Mongo failing");
  const orig = Usage.updateOne;
  const warns = [];
  const w = console.warn; console.warn = (...a) => warns.push(a.join(" "));
  Usage.updateOne = async () => { const e = new Error("connect ECONNREFUSED mongodb://user:secret@host/db"); e.name = "MongoNetworkError"; throw e; };
  const ok = await L.coachModelBudget.take("u4", DAY1);
  Usage.updateOne = orig; console.warn = w;
  check("the count can't be read → false (the small model / fixed questions)", ok === false);
  check("…logged by error name only (no connection string)", warns.length === 1 && /MongoNetworkError/.test(warns[0]) && !/secret|mongodb:/.test(warns[0]), warns);

  console.log("-- the indexes");
  const ix = Usage.schema.indexes();
  check("AiDayUsage: unique user + kind + day", ix.some(([f, o]) => JSON.stringify(f) === '{"user":1,"kind":1,"day":1}' && o && o.unique));
  check("AiDayUsage: TTL on expiresAt", ix.some(([f, o]) => JSON.stringify(f) === '{"expiresAt":1}' && o && o.expireAfterSeconds === 0));
  check("AiDayUsage kinds: coach, spell", JSON.stringify(Usage.schema.path("kind").enumValues) === '["coach","spell"]');
  const sx = Spell.schema.indexes();
  check("ResumeSpellCache: unique key, TTL 30 days", sx.some(([f, o]) => JSON.stringify(f) === '{"key":1}' && o && o.unique) && sx.some(([f, o]) => JSON.stringify(f) === '{"at":1}' && o && o.expireAfterSeconds === 30 * 24 * 3600));
  check("ResumeSpellCache keeps the words, never the text", !Spell.schema.path("text") && !!Spell.schema.path("words"));

  console.log("-- spelling(): cache and cap");
  const coach = reqS("./services/resumeCoach");
  let calls = 0; let down = false;
  coach._setClient({ chat: { completions: { create: async () => { calls += 1; if (down) throw Object.assign(new Error("upstream"), { name: "APIError" }); return { choices: [{ message: { content: JSON.stringify({ mistakes: [{ word: "managment", suggestion: "management" }] }) } }] }; } } } });
  process.env.RATE_LIMIT_RESUME_SPELL_DAY_MAX = "2";
  const text = "Handled event managment for the society";
  const a = await coach.spelling(text, { userId: "s1" });
  check("a new text: one AI call, the misspelling found", calls === 1 && a.length === 1 && a[0].word === "managment", a);
  const cached = (fake.STORE.get(coll("ResumeSpellCache")) || []);
  check("stored in Mongo by hash, words only", cached.length === 1 && /^[0-9a-f]{64}$/.test(cached[0].key) && !JSON.stringify(cached[0]).includes("Handled event"), cached[0]);
  await coach.spelling(text, { userId: "s1" });
  check("the same text again: no AI call (this process)", calls === 1);
  coach._spellCache.clear();
  const b = await coach.spelling(text, { userId: "s1" });
  check("after a restart (empty process cache): from Mongo, no AI call", calls === 1 && b.length === 1);
  check("…and the cache hit didn't use the daily cap", (await L.spellBudget.used("s1")) === 1);
  await coach.spelling("Another line with no mistakes at all", { userId: "s1" });
  const c = await coach.spelling("A third new line, recieved over the cap", { userId: "s1" });
  check("over the spelling cap: no AI call, [] (the offline list only)", calls === 2 && c.length === 0, calls);
  check("…and nothing cached for it (it will be checked tomorrow)", (fake.STORE.get(coll("ResumeSpellCache")) || []).length === 2);
  process.env.RATE_LIMIT_RESUME_SPELL_DAY_MAX = "50";
  down = true;
  const ww = []; const w2 = console.warn; console.warn = (...x) => ww.push(x.join(" "));
  const d = await coach.spelling("A fourth line while the AI is down", { userId: "s1" });
  console.warn = w2;
  check("AI down: [] and not cached", d.length === 0 && (fake.STORE.get(coll("ResumeSpellCache")) || []).length === 2);
  check("…logged by error name only", ww.length === 1 && /APIError/.test(ww[0]) && !/upstream/.test(ww[0]), ww);
  down = false;
  check("without a user: no AI call (the cap is per user)", (await coach.spelling("Text from nobody in particular", {})).length === 0 && calls === 3);

  delete process.env.RATE_LIMIT_RESUME_AI_COACH_DAY_MAX;
  delete process.env.RATE_LIMIT_RESUME_SPELL_DAY_MAX;
  h.finish({ close: () => {} }); // no HTTP server here: finish() only counts and prints
})().catch((e) => { console.error("CRASH", e && e.stack); process.exit(1); });
