// fix/brand-voucher-visibility, on in-memory data (no database, no network, no .env): a brand voucher made in the
// admin rewards form reaches students the way a reward campaign does:
//   - created active → the "new reward" inbox note (+ push) for each student it's for (the app's popup), and it's in
//     the app's rewards list
//   - the same with a university split (verified students of those universities), a gender split, a claim window that
//     opens later (announced when it opens), a draft activated later, and "campaign pools only" (never on its own)
//   node tests/brand-voucher-visibility/run.js [serverDir]
const h = require("../hiring-fixes/harness")(process.argv[2], {
  extraRoutes: [["/api/admin/engagement", "./routes/adminEngagement.routes"], ["/api/engagement", "./routes/engagement.routes"]],
  models: ["Reward", "RewardRedemption", "Notification", "EngagementProfile", "University", "Branch", "Offer", "VoucherCampaign", "VoucherGroup"],
});
const { reqS, call, check, oid, user, token, fake, coll, rows } = h;
const same = (a, b) => String(a) === String(b);

const U = { ned: oid(), iba: oid() };
const id = { admin: oid(), brand: oid(), s1: oid(), s2: oid(), s3: oid(), s4: oid() };
fake.seed(coll("University"), [{ _id: U.ned, name: "NED University", city: "Karachi", status: "approved" }, { _id: U.iba, name: "IBA", city: "Karachi", status: "approved" }]);
const seed = [
  user(id.admin, "admin", "Admin One"),
  user(id.brand, "brand", "Bake House", { brandName: "Bake House", brandApprovalStatus: "approved" }),
  user(id.s1, "student", "Sana One", { university: U.ned, status: "Verified", gender: "Female", city: "Karachi" }),
  user(id.s2, "student", "Taha Two", { university: U.iba, status: "Verified", gender: "Male", city: "Karachi" }),
  user(id.s3, "student", "Umar Three", { university: U.ned, status: "Pending", gender: "Male", city: "Karachi" }),
  user(id.s4, "student", "Zoya Four", { gender: "Female", city: "Lahore" }),
];
fake.seed(coll("User"), seed);
const T = Object.fromEntries(Object.keys(id).map((k) => [k, token(id[k], seed.find((u) => same(u._id, id[k])).role)]));
const A = "/api/admin/engagement";

// what the portal's rewards form sends for a brand voucher (RewardsAdmin.js save, voucherType on)
const voucherBody = (over = {}, voucher = {}) => ({
  title: "Bake House 20% voucher", description: "20% off any order", image: "", costPoints: 0, claimMode: "free",
  benefit: { kind: "percent", value: 20 }, audience: {}, stock: null, perUserLimit: 1, redemptionMode: "shared", brandTerms: [],
  voucher: { version: 2, validHours: undefined, regularDiscountPercent: undefined, weeklyCap: undefined, genderStock: [], branchStock: [], orderModes: [], eligibleItems: [], excludedItems: [],
    poolOnly: false, totalStock: 50, universityStock: [], branchIds: [], weekdays: [], blackoutDates: [], dailyCap: undefined, ...voucher },
  validDays: 7, redeemMethods: ["qr"], active: true, brands: [String(id.brand)], ...over,
});

(async () => {
  const server = h.start();
  const ann = reqS("./services/engagement/rewardAnnouncements");
  // every queued batch, and wait for the server's own background send (kick() on create / activate) to finish
  const inFlight = () => [...rows("Reward"), ...rows("VoucherCampaign")].some((x) => x.announcement?.leaseUntil && new Date(x.announcement.leaseUntil) > new Date());
  const drain = async () => {
    for (let round = 0; round < 50; round++) {
      while (await ann.processBatch()) { /* one batch at a time */ }
      await new Promise((ok) => setTimeout(ok, 30));
      if (!inFlight()) break;
    }
  };
  const inbox = (rewardId) => rows("Notification", (n) => n.metadata?.event === "reward_available" && same(n.metadata.params?.rewardId, rewardId)).map((n) => String(n.recipient)).sort();
  const listed = async (k, rewardId) => ((await call("GET", "/api/engagement/rewards", { tok: T[k] })).json || []).some((r) => same(r._id, rewardId));
  const all = [id.s1, id.s2, id.s3, id.s4].map(String).sort();
  let r;

  console.log("-- a reward campaign (the reference)");
  r = await call("POST", `${A}/rewards`, { tok: T.admin, body: { title: "Free coffee", description: "", claimMode: "free", costPoints: 0, benefit: { kind: "item", item: "coffee" }, audience: {}, perUserLimit: 1, validDays: 7, redeemMethods: ["code"], active: true, brands: [String(id.brand)] } });
  const rw = r.json?._id;
  await drain();
  check("reward: created", r.status === 201, r.text.slice(0, 200));
  check("reward: every student gets the inbox note (the popup)", JSON.stringify(inbox(rw)) === JSON.stringify(all), JSON.stringify(inbox(rw)));
  check("reward: in the app's rewards list", await listed("s4", rw));

  console.log("-- a brand voucher, no limits");
  r = await call("POST", `${A}/rewards`, { tok: T.admin, body: voucherBody() });
  const v1 = r.json?._id;
  await drain();
  check("voucher: created", r.status === 201, r.text.slice(0, 300));
  check("voucher: every student gets the inbox note (the popup)", JSON.stringify(inbox(v1)) === JSON.stringify(all), JSON.stringify(inbox(v1)));
  check("voucher: in the app's rewards list", (await listed("s4", v1)) && (await listed("s1", v1)));

  console.log("-- a brand voucher split between two universities");
  r = await call("POST", `${A}/rewards`, { tok: T.admin, body: voucherBody({ title: "Campus voucher" }, { totalStock: 20, universityStock: [{ university: String(U.ned), stock: 10 }, { university: String(U.iba), stock: 10 }] }) });
  const v2 = r.json?._id;
  await drain();
  check("campus voucher: created", r.status === 201, r.text.slice(0, 300));
  check("campus voucher: the verified students of those universities get the note", JSON.stringify(inbox(v2)) === JSON.stringify([id.s1, id.s2].map(String).sort()), JSON.stringify(inbox(v2)));
  check("campus voucher: listed for them", (await listed("s1", v2)) && (await listed("s2", v2)));

  console.log("-- a brand voucher with a gender split");
  r = await call("POST", `${A}/rewards`, { tok: T.admin, body: voucherBody({ title: "Women's voucher" }, { totalStock: 10, genderStock: [{ gender: "Female", stock: 10 }] }) });
  const v3 = r.json?._id;
  await drain();
  check("gender voucher: created", r.status === 201, r.text.slice(0, 300));
  check("gender voucher: the note only to the students it's for", JSON.stringify(inbox(v3)) === JSON.stringify([id.s1, id.s4].map(String).sort()), JSON.stringify(inbox(v3)));
  check("gender voucher: listed for them, not the others", (await listed("s1", v3)) && (await listed("s4", v3)) && !(await listed("s2", v3)));

  console.log("-- a brand voucher whose claim window opens later");
  r = await call("POST", `${A}/rewards`, { tok: T.admin, body: voucherBody({ title: "Later voucher" }, { claimStartsAt: new Date(Date.now() + 3600e3).toISOString() }) });
  const v4 = r.json?._id;
  await drain();
  check("later voucher: no note and not listed before it opens", inbox(v4).length === 0 && !(await listed("s1", v4)));
  await reqS("./models/Reward").updateOne({ _id: v4 }, { $set: { "voucher.claimStartsAt": new Date(Date.now() - 1000) } });
  await drain();
  check("…once open: the note to every student, and listed", JSON.stringify(inbox(v4)) === JSON.stringify(all) && (await listed("s1", v4)), JSON.stringify(inbox(v4)));

  console.log("-- a brand voucher saved as a draft, activated later");
  r = await call("POST", `${A}/rewards`, { tok: T.admin, body: voucherBody({ title: "Draft voucher", active: false }) });
  const v5 = r.json?._id;
  await drain();
  check("draft voucher: nothing yet", r.status === 201 && inbox(v5).length === 0 && !(await listed("s1", v5)));
  r = await call("PUT", `${A}/rewards/${v5}`, { tok: T.admin, body: { active: true } });
  await drain();
  check("…activated (the portal's switch): the note to every student, and listed", r.status === 200 && JSON.stringify(inbox(v5)) === JSON.stringify(all) && (await listed("s1", v5)), r.text.slice(0, 200) + " " + JSON.stringify(inbox(v5)));

  console.log("-- a brand voucher for campaign pools only");
  r = await call("POST", `${A}/rewards`, { tok: T.admin, body: voucherBody({ title: "Pool voucher" }, { poolOnly: true }) });
  const v6 = r.json?._id;
  await drain();
  check("pool-only voucher: never announced or listed on its own (it's handed out by a campaign)", r.status === 201 && inbox(v6).length === 0 && !(await listed("s1", v6)));

  console.log("-- a voucher campaign handing out that voucher");
  const campaignBody = (over = {}) => ({ title: "Bake House week", description: "one voucher each", scope: "single", distribution: "open", strategy: "fixed", active: true,
    pool: [{ reward: String(v6), weight: 1 }], approval: { internalRequired: false, brandRequired: false }, funding: { payer: "brand", brandPercent: 100, costPerRedemption: 0 },
    eligibility: { match: "all", rules: [], excludedStudents: [] }, groups: [], excludedGroups: [], audience: { universities: [], genders: [] }, completionPoints: 0, priority: 0, ...over });
  r = await call("POST", `${A}/voucher-campaigns`, { tok: T.admin, body: campaignBody() });
  const c1 = r.json?._id;
  await drain();
  check("campaign: created live", r.status === 201 && r.json.active === true, r.text.slice(0, 300));
  check("campaign: in the app's rewards list", await listed("s1", c1));
  check("campaign: every student it's for gets the new-voucher note (the popup)", JSON.stringify(inbox(c1)) === JSON.stringify(all), JSON.stringify(inbox(c1)));
  await drain();
  check("…once (a second pass sends nothing more)", inbox(c1).length === 4);
  r = await call("POST", `${A}/voucher-campaigns`, { tok: T.admin, body: campaignBody({ title: "Paused week", active: false }) });
  const c2 = r.json?._id;
  await drain();
  check("campaign saved paused: no note yet", r.status === 201 && inbox(c2).length === 0);
  r = await call("PATCH", `${A}/voucher-campaigns/${c2}`, { tok: T.admin, body: { active: true } });
  await drain();
  check("…activated: the note to every student it's for", r.status === 200 && JSON.stringify(inbox(c2)) === JSON.stringify(all), JSON.stringify(inbox(c2)));
  r = await call("POST", `${A}/voucher-campaigns`, { tok: T.admin, body: campaignBody({ title: "Promo week", distribution: "promo", unlockCode: "BAKE-2026" }) });
  const c3 = r.json?._id;
  await drain();
  check("a promo-code campaign: no note (students get the code from the brand)", r.status === 201 && inbox(c3).length === 0);
  r = await call("POST", `${A}/voucher-campaigns`, { tok: T.admin, body: campaignBody({ title: "NED week", audience: { universities: [String(U.ned)], genders: [] } }) });
  const c4 = r.json?._id;
  await drain();
  // a campaign for a university is for its VERIFIED students (as in the rewards list): s3 (NED, not verified) neither
  check("a campaign for one university: the note only to its verified students", r.status === 201 && JSON.stringify(inbox(c4)) === JSON.stringify([String(id.s1)]), JSON.stringify(inbox(c4)));
  check("…the same students see it in the list (s1 yes, unverified s3 and other campuses no)", (await listed("s1", c4)) && !(await listed("s3", c4)) && !(await listed("s2", c4)));

  h.finish(server);
})().catch((e) => { console.error(e); process.exit(1); });
