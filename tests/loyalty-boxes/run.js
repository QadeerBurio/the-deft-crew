// fix/loyalty-boxes, on in-memory data (no database, no network, no .env). Surprise Box and Loyalty fixes:
//   S1  a decided support case puts the order back where it was; an upheld no-show is excused
//   D2  handed over, never marked paid → paid automatically ("auto") 2 h after the window; the brand can switch it to
//       "not paid" within 7 days (reason); revenue follows
//   D1  2 no-shows in 30 days → a friendly warning; the 3rd → Surprise Box orders paused 7 days (Karachi end date);
//       an admin lifts it; old no-shows alone never make a pause
//   D7  a brand cancelling one order puts the boxes back on sale; "cancel and remove the box" doesn't
//   S3  publishing a box whose orders already closed is refused
//   S6  wrong pickup codes counted in the database (10 per brand per 10 minutes)
//   S7  a suspended student's open orders are cancelled (boxes back on sale), never no-shows
//   D4  the brand sees first name + university (Surprise Box orders and loyalty members)
//   D5  box pushes: the shared place rule, students with no city too, more than 1,000 students (batches)
//   D3  new rewards: use by (default 60 days, brand setting, 0 = no end); old rewards keep none; expired → refused,
//       the card starts again; "ends in 3 days" once
//   L1  an ended period's reward is never "ready" in the app     L2  reversing the visit voids the reward it earned
//   L4  /quotes only for the brand's own customers                L5  a % reward needs the bill
//   L6  visit expiry on Karachi months                            D6  box pickups as loyalty visits (brand setting)
//   and: rows that existed before (orders, rewards, programs, ledger) are not changed by any of it
//   node tests/loyalty-boxes/run.js [serverDir]
process.env.SURPLUS_CODE_SECRET = "test-only-surplus-code-secret-0123456789abcdef";
const h = require("../hiring-fixes/harness")(process.argv[2], {
  extraRoutes: [["/api/surplus", "./routes/surplus.routes"], ["/api/loyalty", "./routes/loyalty.routes"], ["/api/admin/suspensions", "./routes/adminSuspensions.routes"]],
  models: ["Branch", "SurplusListing", "SurplusInventoryHold", "SurplusOrder", "SurplusSupportCase", "SurplusNotificationOutbox", "SurplusBrandBlock", "SurplusAnnouncement",
    "SurplusStudentPause", "RedemptionGuard", "LoyaltyProgram", "LoyaltyLedger", "LoyaltyReward", "LoyaltySnapshot", "LoyaltyNotice", "LoyaltyProgramRestart", "Offer", "University", "AccountAppeal"],
});
const { reqS, call, check, oid, user, token, fake, coll, rows } = h;
const MIN = 60e3, HOUR = 3600e3, DAY = 864e5;
const same = (a, b) => String(a) === String(b);

const U = { ned: oid(), iba: oid() };
const id = { admin: oid(), B: oid(), B2: oid(), s1: oid(), s2: oid(), s3: oid(), s4: oid(), s5: oid(), old: oid() };
const branch = { B: oid(), B2: oid() };
fake.seed(coll("University"), [{ _id: U.ned, name: "NED University", city: "Karachi", status: "approved" }, { _id: U.iba, name: "IBA", city: "Karachi", status: "approved" }]);
const seedUsers = [
  user(id.admin, "admin", "Admin One"),
  user(id.B, "brand", "Bake House", { brandName: "Bake House", brandApprovalStatus: "approved", accountStatus: "active" }),
  user(id.B2, "brand", "Other Cafe", { brandName: "Other Cafe", brandApprovalStatus: "approved", accountStatus: "active" }),
  user(id.s1, "student", "Sana Siddiqui", { university: U.ned, accountStatus: "active", location: "Karachi" }),
  user(id.s2, "student", "Taha Khan", { university: U.iba, accountStatus: "active", location: "Karachi" }),
  user(id.s3, "student", "Umar Ali", { accountStatus: "active", location: "Karachi" }),
  user(id.s4, "student", "Zoya Noor", { accountStatus: "active", location: "Karachi" }),
  user(id.s5, "student", "Hiba Raza", { accountStatus: "active", location: "Karachi" }),
  user(id.old, "student", "Old Timer", { accountStatus: "active", location: "Karachi" }),
];
fake.seed(coll("User"), seedUsers);
fake.seed(coll("Branch"), [
  { _id: branch.B, brand: id.B, name: "Clifton", city: "Karachi", location: "Clifton Block 5", isActive: true },
  { _id: branch.B2, brand: id.B2, name: "Gulshan", city: "Karachi", location: "Gulshan", isActive: true },
]);
const T = Object.fromEntries(Object.keys(id).map((k) => [k, token(id[k], seedUsers.find((u) => same(u._id, id[k])).role)]));
const doc = (model, _id) => rows(model, (r) => same(r._id, _id))[0];

// ---- rows that existed before this change (must not be changed by anything below) ----
const now0 = Date.now();
const oldListing = oid();
const oldOrders = { done: oid(), ns1: oid(), ns2: oid(), ns3: oid() };
const oldOrder = (k, state, ago, extra = {}) => ({
  _id: oldOrders[k], listing: oldListing, brand: id.B, branch: branch.B, student: id.old, hold: oid(), idempotencyKey: `old-${k}-key`, ref: `SB-OLD${k.toUpperCase()}`,
  qty: 1, priceSnapshot: { unitPrice: 300, listPrice: 900, total: 300, currency: "PKR" }, paymentMode: "pay_at_pickup", paymentState: state === "COMPLETED" ? "paid_at_pickup" : "unpaid",
  paidMarkedAt: state === "COMPLETED" ? new Date(now0 - ago) : null, state, pickupStart: new Date(now0 - ago - HOUR), pickupEnd: new Date(now0 - ago), pickupCodeHash: "x", pickupCodeNonce: "y",
  disclosures: { title: "old box" }, history: [], version: 3, createdAt: new Date(now0 - ago - 2 * HOUR), ...extra,
});
fake.seed(coll("SurplusListing"), [{ _id: oldListing, brand: id.B, branch: branch.B, title: "old box", quantityTotal: 5, quantityAvailable: 0, listPrice: 900, price: 300, pickupStart: new Date(now0 - 20 * DAY), pickupEnd: new Date(now0 - 20 * DAY + HOUR), orderCutoff: new Date(now0 - 20 * DAY), status: "closed", location: { city: "Karachi", branchName: "Clifton" }, version: 2 }]);
fake.seed(coll("SurplusOrder"), [
  oldOrder("done", "COMPLETED", 20 * DAY),
  oldOrder("ns1", "NO_SHOW", 10 * DAY), oldOrder("ns2", "NO_SHOW", 8 * DAY), oldOrder("ns3", "NO_SHOW", 5 * DAY),
]);
const oldProgram = oid(); const oldReward = oid(); const oldCredit = oid();
fake.seed(coll("LoyaltyProgram"), [{ _id: oldProgram, brand: id.B2, status: "active", mode: "reward", reward: { visitsNeeded: 2, kind: "percent", value: 20, combine: "stack" }, tiers: [], maxDiscountPct: 100, maxVisitsPerDay: 1, resetMonths: 12, version: 1, history: [], createdAt: new Date(now0 - 90 * DAY), updatedAt: new Date(now0 - 90 * DAY) }]);
fake.seed(coll("LoyaltyReward"), [{ _id: oldReward, program: oldProgram, programVersion: 1, brand: id.B2, student: id.old, cycleKey: "0:start", status: "available", kind: "percent", value: 20, label: "20% off", visitsNeeded: 2, earnedAt: new Date(now0 - 200 * DAY), createdAt: new Date(now0 - 200 * DAY) }]);
fake.seed(coll("LoyaltyLedger"), [{ _id: oldCredit, program: oldProgram, programVersion: 1, brand: id.B2, student: id.old, type: "CREDIT", visitsDelta: 1, redemptionId: oid(), source: "redeem-payment", visitNumber: 1, idempotencyKey: `credit:${oid()}`, effectiveAt: new Date(now0 - 200 * DAY), createdAt: new Date(now0 - 200 * DAY) }]);
const snapshot = () => JSON.stringify([
  ...Object.values(oldOrders).map((o) => doc("SurplusOrder", o)), doc("LoyaltyProgram", oldProgram), doc("LoyaltyReward", oldReward), doc("LoyaltyLedger", oldCredit),
]);
const before = snapshot();

(async () => {
  const server = h.start();
  process.env.FLAG_SURPLUS_BOXES = "on";
  process.env.FLAG_LOYALTY_V2 = "on";
  process.env.FLAG_ACCOUNT_STATUS_ENFORCE = "on";
  const inventory = reqS("./services/surplus/inventory");
  const orders = reqS("./services/surplus/orders");
  const sweep = reqS("./services/surplus/sweep");
  const cases = reqS("./services/surplus/cases");
  const noShows = reqS("./services/surplus/noShows");
  const pickupCode = reqS("./services/surplus/pickupCode");
  const notifications = reqS("./services/surplus/notifications");
  notifications.providers.push = async () => ({ status: "sent" });
  const loyalty = reqS("./services/loyalty");
  const revenue = reqS("./services/brandRevenue");
  const suspension = reqS("./services/suspension");
  const accountStatus = reqS("./services/accountStatus");
  let r; let n = 0;
  const key = () => `k-${Date.now()}-${++n}-abcdef`;

  // a published box with a pickup window; returns its id
  const box = async ({ start = Date.now() + HOUR, end = start + 2 * HOUR, qty = 10, brand = "B" } = {}) => {
    const res = await call("POST", "/api/surplus/merchant/listings", { tok: T[brand], body: { branchId: String(branch[brand]), title: "evening box", allergenNotes: "none known", listPrice: 900, price: 300, quantityTotal: qty, pickupStart: new Date(start).toISOString(), pickupEnd: new Date(end).toISOString(), status: "published" } });
    if (res.status !== 201) throw new Error(`box: ${res.text}`);
    return res.json.data.id;
  };
  const order = async (student, listingId, qty = 1) => {
    const { hold } = await inventory.createHold({ studentId: id[student], listingId, qty, idempotencyKey: key() });
    return (await orders.placeOrder({ studentId: id[student], holdId: hold._id, idempotencyKey: key(), acceptedTerms: true })).order;
  };
  const left = (l) => doc("SurplusListing", l).quantityAvailable;

  console.log("-- D4: the brand sees first name + university only");
  const L1 = await box();
  const o1 = await order("s1", L1);
  r = await call("GET", "/api/surplus/merchant/orders?scope=live", { tok: T.B });
  const v1 = (r.json?.data || []).find((x) => x.id === String(o1._id));
  check("merchant order: first name + university", r.status === 200 && v1?.student?.firstName === "Sana" && v1.student.university === "NED University", JSON.stringify(v1?.student));
  check("…never the full name, e-mail or phone", !/Siddiqui|@test|03\d{9}/.test(r.text));

  console.log("-- D7: a brand cancels one order");
  const before7 = left(L1);
  r = await call("POST", `/api/surplus/merchant/orders/${o1._id}/transition`, { tok: T.B, body: { to: "MERCHANT_CANCELLED", version: o1.version, reason: "ran out of bread" } });
  check("cancelled → the box goes back on sale (+1)", r.status === 200 && left(L1) === before7 + 1, `${before7} → ${left(L1)} ${r.text.slice(0, 120)}`);
  const o1b = await order("s1", L1);
  const before7b = left(L1);
  r = await call("POST", `/api/surplus/merchant/orders/${o1b._id}/transition`, { tok: T.B, body: { to: "MERCHANT_CANCELLED", version: o1b.version, reason: "box removed", removeBox: true } });
  check("\"cancel and remove the box\": not back on sale", r.status === 200 && left(L1) === before7b, `${before7b} → ${left(L1)}`);

  console.log("-- S3: publishing after orders closed");
  r = await call("POST", "/api/surplus/merchant/listings", { tok: T.B, body: { branchId: String(branch.B), title: "late box", allergenNotes: "none known", listPrice: 900, price: 300, quantityTotal: 3, pickupStart: new Date(Date.now() - HOUR).toISOString(), pickupEnd: new Date(Date.now() + 10 * MIN).toISOString(), status: "published" } });
  check("orders already closed (cutoff 30 min before the end) → 409 ORDERS_CLOSED", r.status === 409 && r.json?.error?.code === "ORDERS_CLOSED", r.text.slice(0, 160));
  r = await call("POST", "/api/surplus/merchant/listings", { tok: T.B, body: { branchId: String(branch.B), title: "late box", allergenNotes: "none known", listPrice: 900, price: 300, quantityTotal: 3, pickupStart: new Date(Date.now() - HOUR).toISOString(), pickupEnd: new Date(Date.now() + 10 * MIN).toISOString() } });
  check("…as a draft it saves", r.status === 201, r.text.slice(0, 120));

  console.log("-- D2: handed over, never marked paid");
  const L2 = await box({ start: Date.now() - 10 * MIN, end: Date.now() + 50 * MIN });
  const o2 = await order("s2", L2);
  const code = pickupCode.codeFor(o2._id, doc("SurplusOrder", o2._id).pickupCodeNonce);
  const v2 = await orders.verifyPickup(id.B, { code, branchId: branch.B, markPaid: false });
  check("verified, not marked paid", v2.state === "PICKUP_VERIFIED" && v2.paymentState === "unpaid");
  const later = new Date(Date.now() + 50 * MIN + 2 * HOUR + MIN);
  await sweep.completeVerified(later);
  const auto = doc("SurplusOrder", o2._id);
  check("2 h after the window: completed, paid, flagged auto", auto.state === "COMPLETED" && auto.paymentState === "paid_at_pickup" && auto.paidAuto === true, JSON.stringify({ s: auto.state, p: auto.paymentState, a: auto.paidAuto }));
  const boxRev = async () => (await revenue.sourceRows({ brandIds: [String(id.B)] })).filter((x) => x.source === "surprise_box").map((x) => x.id || "").join(",");
  check("…counted in revenue", (await boxRev()).includes(String(o2._id)));
  r = await call("POST", `/api/surplus/merchant/orders/${o2._id}/payment`, { tok: T.B, body: { paid: false } });
  check("not paid without a reason → 400", r.status === 400 && r.json?.error?.code === "REASON_REQUIRED", r.text.slice(0, 120));
  r = await call("POST", `/api/surplus/merchant/orders/${o2._id}/payment`, { tok: T.B, body: { paid: false, reason: "student left without paying" } });
  check("brand switches it to not paid → unpaid, reason kept", r.status === 200 && r.json.data.paymentState === "unpaid" && r.json.data.notPaid?.reason === "student left without paying", r.text.slice(0, 200));
  check("…out of revenue", !(await boxRev()).includes(String(o2._id)));
  r = await call("POST", `/api/surplus/merchant/orders/${o2._id}/payment`, { tok: T.B2, body: { paid: true } });
  check("another brand → 404", r.status === 404);
  r = await call("POST", `/api/surplus/merchant/orders/${oldOrders.done}/payment`, { tok: T.B, body: { paid: false, reason: "x y z" } });
  check("an order the brand marked paid itself (not auto) can't be changed here", r.status === 409 && r.json?.error?.code === "NOT_AUTO_PAID", r.text.slice(0, 120));

  console.log("-- S1: a decided case puts the order back");
  const o3 = await order("s3", L2);
  const c3 = pickupCode.codeFor(o3._id, doc("SurplusOrder", o3._id).pickupCodeNonce);
  await orders.verifyPickup(id.B, { code: c3, branchId: branch.B, markPaid: true });
  const kase = await cases.openCase(id.s3, { orderId: o3._id, reason: "not_as_described", description: "half empty" });
  check("case opened → order disputed", doc("SurplusOrder", o3._id).state === "DISPUTED");
  await cases.decideCase(id.admin, kase._id, { decision: "not_upheld", note: "photo shows a full box" });
  const o3d = doc("SurplusOrder", o3._id);
  check("decided → back to completed, the decision in its history", o3d.state === "COMPLETED" && /case decided: not upheld/.test(o3d.history.slice(-1)[0].note), o3d.state);

  console.log("-- D1: no-shows");
  // one active order per brand: each is placed, then the window ends and the sweep records it, before the next
  const noShowOrder = async (student) => {
    const l = await box({ start: Date.now() + 40 * MIN, end: Date.now() + 100 * MIN });
    const o = await order(student, l);
    await sweep.markNoShows(new Date(Date.now() + 101 * MIN));
    return o;
  };
  const ns = [await noShowOrder("s4"), await noShowOrder("s4")];
  check("2 no-shows recorded", ns.every((o) => doc("SurplusOrder", o._id).state === "NO_SHOW"));
  let st = await noShows.standing(id.s4, new Date(Date.now() + 102 * MIN));
  check("2 in 30 days → a friendly warning, no pause", st.count === 2 && /One more/.test(st.warning || "") && st.paused === null, JSON.stringify(st));
  r = await call("GET", "/api/surplus/listings", { tok: T.s4 });
  check("…the listings reply carries it", r.status === 200 && r.json.data.noShow && "warning" in r.json.data.noShow, r.text.slice(0, 120));
  // the third: a case on one of them first, upheld → excused (it no longer counts)
  const ns3 = await noShowOrder("s4");
  const pause = rows("SurplusStudentPause", (p) => same(p.student, id.s4))[0];
  check("the 3rd → a 7-day pause", !!pause && Math.abs(new Date(pause.until) - new Date(pause.startsAt) - 7 * DAY) < 1000 && pause.refs.length === 3, JSON.stringify(pause));
  const L4 = await box();
  r = await call("POST", "/api/surplus/holds", { tok: T.s4, body: { listingId: L4, qty: 1, idempotencyKey: key() } });
  check("paused: a new hold → 403 ORDERS_PAUSED with the end date in Karachi time", r.status === 403 && r.json?.error?.code === "ORDERS_PAUSED" && /Karachi time/.test(r.json.error.message) && !!r.json.error.until, r.text.slice(0, 220));
  r = await call("GET", "/api/surplus/admin/pauses", { tok: T.admin });
  check("admin: the pause listed", r.status === 200 && r.json.data.some((p) => p.student.id === String(id.s4) && p.active), r.text.slice(0, 160));
  r = await call("POST", `/api/surplus/admin/pauses/${pause._id}/lift`, { tok: T.admin, body: {} });
  check("lift without a reason → 400", r.status === 400);
  r = await call("POST", `/api/surplus/admin/pauses/${pause._id}/lift`, { tok: T.admin, body: { reason: "bus strike that week" } });
  check("admin lifts it", r.status === 200 && r.json.data.active === false, r.text.slice(0, 120));
  r = await call("POST", "/api/surplus/holds", { tok: T.s4, body: { listingId: L4, qty: 1, idempotencyKey: key() } });
  check("…orders work again", r.status === 201, r.text.slice(0, 160));
  r = await call("GET", "/api/surplus/admin/pauses", { tok: T.s1 });
  check("a student can't see pauses", r.status === 403);
  check("old no-shows alone (3 in 30 days, from before) made no pause", !rows("SurplusStudentPause", (p) => same(p.student, id.old)).length);
  // an upheld case about a no-show excuses it
  const kase3 = await cases.openCase(id.s4, { orderId: ns3._id, reason: "not_handed_over", description: "shop was closed", now: new Date(Date.now() + 102 * MIN) });
  await cases.decideCase(id.admin, kase3._id, { decision: "upheld", note: "shop closed early" });
  const ns3d = doc("SurplusOrder", ns3._id);
  check("upheld no-show case → back to no-show, excused", ns3d.state === "NO_SHOW" && ns3d.noShowExcused === true);
  st = await noShows.standing(id.s4, new Date(Date.now() + 102 * MIN));
  check("…and it no longer counts (2)", st.count === 2, JSON.stringify(st));

  console.log("-- S6: wrong codes counted in the database");
  for (let i = 0; i < 10; i++) await orders.verifyPickup(id.B2, { code: "ZZZZZZ", branchId: branch.B2 }).catch(() => {});
  const guard = rows("RedemptionGuard", (g) => String(g.key).startsWith(`surplus-wrong-code:${id.B2}:`));
  check("10 wrong codes: one shared counter", guard.length === 1 && guard[0].count === 10, JSON.stringify(guard));
  const e11 = await orders.verifyPickup(id.B2, { code: "ZZZZZZ", branchId: branch.B2 }).catch((e) => e);
  check("…the 11th → 429 TOO_MANY_ATTEMPTS", e11.status === 429 && e11.code === "TOO_MANY_ATTEMPTS", e11.code);

  console.log("-- S7: a suspended student's open orders");
  const L7 = await box();
  const o7 = await order("s5", L7, 2);
  const left7 = left(L7);
  r = await call("POST", `/api/admin/suspensions/users/${id.s5}/suspend`, { tok: T.admin, body: { duration: "7d", code: "spam", note: "spam links" } });
  check("suspended", r.status === 200, r.text.slice(0, 120));
  const o7d = doc("SurplusOrder", o7._id);
  check("…the open order cancelled by the system (\"account paused\"), not a no-show", o7d.state === "CUSTOMER_CANCELLED" && o7d.history.slice(-1)[0].byRole === "system" && o7d.history.slice(-1)[0].note === "account paused", o7d.state);
  check("…its 2 boxes back on sale", left(L7) === left7 + 2, `${left7} → ${left(L7)}`);
  process.env.FLAG_ACCOUNT_STATUS_ENFORCE = "off"; suspension.bustHidden(); accountStatus.bust();

  console.log("-- D5: box pushes, the shared place rule, batches");
  const SA = () => rows("SurplusAnnouncement");
  const many = Array.from({ length: 1050 }, (_, i) => user(oid(), "student", `Bulk ${i}`, { accountStatus: "active", city: i % 2 ? "Karachi" : "", location: i % 2 ? "" : "khi", pushTokens: [{ token: `ExponentPushToken[b${i}]` }] }));
  const noCity = user(oid(), "student", "No City", { accountStatus: "active", pushTokens: [{ token: "ExponentPushToken[nc]" }] });
  const lahore = user(oid(), "student", "Lahore One", { accountStatus: "active", city: "Lahore", pushTokens: [{ token: "ExponentPushToken[lh]" }] });
  const viaUni = user(oid(), "student", "Uni Karachi", { accountStatus: "active", university: U.ned, pushTokens: [{ token: "ExponentPushToken[un]" }] });
  fake.seed(coll("User"), [...many, noCity, lahore, viaUni]);
  const ann = reqS("./services/surplus/announcements");
  const listingDoc = doc("SurplusListing", await box({ brand: "B2" }));
  // publishing through the route already queued it (one per student per day): the rows for this box
  const q = await ann.onPublished(listingDoc, { drainNow: false });
  const got = new Set(SA().filter((a) => same(a.listing, listingDoc._id)).map((a) => String(a.student)));
  check("more than 1,000 students: all queued (no cap)", many.filter((m) => got.has(String(m._id))).length === 1050, JSON.stringify(q));
  check("a student with no city gets it; one whose university is in Karachi too", got.has(String(noCity._id)) && got.has(String(viaUni._id)));
  check("a Lahore student doesn't", !got.has(String(lahore._id)));

  console.log("-- D3 / L1 / L2 / L5: loyalty rewards");
  const P = oid();
  const offerB = oid();
  fake.seed(coll("LoyaltyProgram"), [{ _id: P, brand: id.B, status: "active", mode: "reward", reward: { visitsNeeded: 1, kind: "percent", value: 20, combine: "stack" }, tiers: loyalty.DEFAULT_TIERS, maxDiscountPct: 100, maxVisitsPerDay: 5, resetMonths: 12, version: 1, history: [], boxVisits: false }]);
  fake.seed(coll("Offer"), [{ _id: offerB, brand: id.B, title: "10% off", discountPercentage: 10, status: "active", claimedBy: [id.s1], redemptions: [] }]);
  const redeem = async (student) => {
    const rid = oid();
    doc("Offer", offerB).redemptions.push({ _id: rid, student: id[student], billAmount: 1000, savedAmount: 100, redeemedAt: new Date() });
    return { rid, out: await loyalty.onVerifiedRedemption(rid, { silent: true }) };
  };
  const v = await redeem("s1");
  const rw = rows("LoyaltyReward", (x) => same(x.program, P) && same(x.student, id.s1))[0];
  check("a new reward: use by = earned + 60 days (the default)", !!rw && Math.abs(new Date(rw.expiresAt) - new Date(rw.earnedAt) - 60 * DAY) < 5000, JSON.stringify(rw && rw.expiresAt));
  r = await call("POST", `/api/loyalty/rewards/${rw._id}/use`, { tok: T.B, body: {} });
  check("L5: a % reward without the bill → 400 BILL_REQUIRED", r.status === 400 && r.json?.error?.code === "BILL_REQUIRED", r.text.slice(0, 120));
  // expiry: move the use-by into the past
  rw.expiresAt = new Date(Date.now() - MIN);
  r = await call("POST", `/api/loyalty/rewards/${rw._id}/use`, { tok: T.B, body: { billAmount: 1000 } });
  check("expired → 409 REWARD_EXPIRED", r.status === 409 && r.json?.error?.code === "REWARD_EXPIRED", r.text.slice(0, 120));
  check("…the row isn't rewritten (still available, past its date)", doc("LoyaltyReward", rw._id).status === "available");
  let cards = await loyalty.myCards(id.s1);
  let card = cards.find((c) => c.brandId === String(id.B));
  check("app card: not ready, 1 expired, \"reward-expired\" in history", card && card.rewardReady === false && card.rewardsExpired === 1 && card.history.some((x) => x.kind === "reward-expired"), JSON.stringify(card && { r: card.rewardReady, e: card.rewardsExpired }));
  await redeem("s1");
  const rw2 = rows("LoyaltyReward", (x) => same(x.program, P) && same(x.student, id.s1) && !same(x._id, rw._id))[0];
  check("…the card started again: the next visit earns a new reward", !!rw2 && rw2.status === "available");
  cards = await loyalty.myCards(id.s1);
  card = cards.find((c) => c.brandId === String(id.B));
  check("app card: ready, with its use-by", card.rewardReady === true && card.readyReward?.id === String(rw2._id) && !!card.readyReward.expiresAt);
  // "ends in 3 days" once
  rw2.expiresAt = new Date(Date.now() + 2 * DAY);
  const e1 = await loyalty.expiryReminders(new Date());
  const e2 = await loyalty.expiryReminders(new Date());
  check("\"ends in 3 days\": once", e1.due === 1 && e2.due === 0 && !!doc("LoyaltyReward", rw2._id).expiryNoticeAt, JSON.stringify([e1, e2]));
  check("…an in-app note", rows("Notification", (x) => same(x.recipient, id.s1) && /ends soon/.test(x.title)).length === 1);
  // brand setting 0 = no end; a bad value refused
  r = await call("PATCH", `/api/loyalty/programs/${P}`, { tok: T.B, body: { reward: { visitsNeeded: 1, kind: "percent", value: 20, expiryDays: 3 } } });
  check("use within 3 days → 400 (7 to 365, or 0)", r.status === 400, r.text.slice(0, 120));
  r = await call("PATCH", `/api/loyalty/programs/${P}`, { tok: T.B, body: { reward: { visitsNeeded: 1, kind: "percent", value: 20, expiryDays: 0 } } });
  check("0 = no end: saved", r.status === 200, r.text.slice(0, 160));
  // L2: reverse the visit that earned rw2 → void
  const lastCredit = rows("LoyaltyLedger", (x) => same(x.student, id.s1) && x.type === "CREDIT").pop();
  await loyalty.reverseRedemption({ redemptionId: lastCredit.redemptionId, reason: "refunded, fraud check", actor: id.admin });
  check("L2: reversing the visit voids the reward it earned", doc("LoyaltyReward", rw2._id).status === "void" && /visit reversed/.test(doc("LoyaltyReward", rw2._id).voidReason));
  await redeem("s1");
  const rw3 = rows("LoyaltyReward", (x) => same(x.program, P) && same(x.student, id.s1) && x.status === "available").pop();
  check("…no end on the new one (the brand chose 0)", !!rw3 && rw3.expiresAt == null);
  // L1: after a restart, the old period's reward is never ready in the app
  const prog = doc("LoyaltyProgram", P);
  prog.status = "ended";
  r = await call("POST", `/api/loyalty/programs/${P}/restart`, { tok: T.B, body: { version: prog.version } });
  doc("LoyaltyProgram", P).status = "active";
  cards = await loyalty.myCards(id.s1);
  card = cards.find((c) => c.brandId === String(id.B));
  check("L1: after a restart the old reward isn't \"ready\"", r.status === 200 && card && card.rewardReady === false && card.rewardsEarned === 0, `${r.status} ${JSON.stringify(card && { r: card.rewardReady, n: card.rewardsEarned })}`);

  console.log("-- L4: /quotes for own customers only");
  r = await call("POST", "/api/loyalty/quotes", { tok: T.B, body: { studentId: String(id.s3), offerId: String(offerB) } });
  check("a student who never claimed the brand's offers → 404", r.status === 404 && r.json?.error?.code === "NOT_YOUR_CUSTOMER", r.text.slice(0, 120));
  r = await call("POST", "/api/loyalty/quotes", { tok: T.B, body: { studentId: String(id.s1), offerId: String(offerB) } });
  check("…a customer → 200", r.status === 200, r.text.slice(0, 120));

  console.log("-- D4: loyalty members, first name + university");
  r = await call("GET", "/api/loyalty/brands/me/members", { tok: T.B });
  const m1 = (r.json?.data?.members || []).find((m) => m.studentId === String(id.s1));
  check("member: first name + university", r.status === 200 && m1?.firstName === "Sana" && m1.university === "NED University" && !/Siddiqui|@test/.test(r.text), JSON.stringify(m1 && { f: m1.firstName, u: m1.university }));

  console.log("-- D6: box pickups as loyalty visits (brand setting, off by default)");
  const P2 = doc("LoyaltyProgram", P); P2.mode = "tiers"; P2.tiers = [{ name: "Member", minVisit: 1, maxVisit: null, discountPct: 10 }];
  const boxPaid = async (student) => {
    const l = await box({ start: Date.now() - 10 * MIN, end: Date.now() + 50 * MIN });
    const o = await order(student, l);
    const c = pickupCode.codeFor(o._id, doc("SurplusOrder", o._id).pickupCodeNonce);
    return orders.verifyPickup(id.B, { code: c, branchId: branch.B, markPaid: true });
  };
  const b1 = await boxPaid("s2");
  check("off: a paid box is no visit", !rows("LoyaltyLedger", (x) => same(x.redemptionId, b1._id)).length);
  r = await call("PATCH", `/api/loyalty/programs/${P}`, { tok: T.B, body: { boxVisits: true } });
  check("brand turns it on", r.status === 200 && doc("LoyaltyProgram", P).boxVisits === true, r.text.slice(0, 120));
  const b2 = await boxPaid("s2");
  const bc = rows("LoyaltyLedger", (x) => same(x.redemptionId, b2._id));
  check("on: a paid box counts as a visit (source surprise-box)", bc.length === 1 && bc[0].visitsDelta === 1 && bc[0].source === "surprise-box", JSON.stringify(bc));
  await orders.boxVisit(doc("SurplusOrder", b2._id));
  check("…once (a repeat makes no second row)", rows("LoyaltyLedger", (x) => same(x.redemptionId, b2._id)).length === 1);
  // auto-paid, then "not paid" → the visit is reversed
  const L6 = await box({ start: Date.now() - 10 * MIN, end: Date.now() + 50 * MIN });
  const o6 = await order("s3", L6);
  await orders.verifyPickup(id.B, { code: pickupCode.codeFor(o6._id, doc("SurplusOrder", o6._id).pickupCodeNonce), branchId: branch.B });
  await sweep.completeVerified(new Date(Date.now() + 50 * MIN + 2 * HOUR + MIN));
  check("auto-paid box → a visit", rows("LoyaltyLedger", (x) => same(x.redemptionId, o6._id) && x.type === "CREDIT" && x.visitsDelta === 1).length === 1);
  await orders.setPayment(id.B, o6._id, { paid: false, reason: "never paid" });
  check("…marked not paid → the visit reversed", rows("LoyaltyLedger", (x) => same(x.redemptionId, o6._id) && x.type === "REVERSAL").length === 1);

  console.log("-- L6: visit expiry on Karachi months");
  // 1 April 01:00 in Karachi (31 March 20:00 UTC), visits expire after 1 month → from 1 March 01:00 Karachi
  const ws = loyalty._windowStart({ resetMonths: 1 }, new Date("2026-03-31T20:00:00Z"));
  check("1 month back from 1 April (Karachi) is 1 March (Karachi), not 3 March", ws.toISOString() === "2026-02-28T20:00:00.000Z", ws.toISOString());
  check("0 months: never", loyalty._windowStart({ resetMonths: 0 }) === null);

  console.log("-- rows from before: unchanged");
  await sweep.tick(new Date());
  await loyalty.expiryReminders(new Date());
  await loyalty.myCards(id.old);
  await call("GET", "/api/surplus/listings", { tok: T.old });
  check("old orders, program, reward and ledger row: byte for byte as seeded", snapshot() === before);
  check("the old reward (no use-by) is still usable", !loyalty.isExpired(doc("LoyaltyReward", oldReward)));

  h.finish(server);
})().catch((e) => { console.error(e); process.exit(1); });
