// services/brandRevenue.js
// A brand's revenue figures from its offers and used promo codes, built on services/brandSales.js (one sale per
// store order, each promo code's own discount). Used by account deletion to keep a deleted brand's totals
// (RedemptionArchive "brand-totals"); the live pages use brandSales directly (with deleted / test accounts left out).
//   offers: the brand's offers (lean), redemptions with student as an id (not populated)
//   promos: the brand's used promo codes (lean)
const { rowsFrom, figures } = require("./brandSales");

function brandFigures(offers = [], promos = []) {
  return { ...figures(rowsFrom(offers, promos)), offersCount: offers.length };
}

// the numbers a RedemptionArchive "brand-totals" row keeps (no offer title)
const TOTAL_KEYS = ["totalRevenue", "totalBill", "totalSaved", "totalRedemptions", "uniqueStudents", "qrRevenue", "qrBill", "qrSaved", "qrCount", "promoRevenue", "promoBill", "promoCount", "offersCount"];
const totalsOnly = (f) => Object.fromEntries(TOTAL_KEYS.map((k) => [k, f[k] || 0]));

// ===================== a brand's revenue across every source (feat/brand-revenue) =====================
// One shared answer for the brand portal (Revenue page, home tile) and the admin portal (Brands revenue), so the two
// always match. Reads only: nothing is written. A row is one sale:
//   offer         Offer.redemptions + older used promo codes (services/brandSales.js: a store order once, reversed
//                 orders out; a loyalty or points reward applied to the bill is already inside its discount)
//   loyalty       a loyalty reward the brand used on its own (LoyaltyReward used, not tied to a redemption)
//   surprise_box  a Surprise Box order paid at pickup (bill = list price x qty, paid = the order total)
//   reward        a reward or voucher used at the brand (RewardRedemption used; a wallet's parent row is skipped,
//                 each wallet use is its own row); cashback is Crew Points, not money off the bill
// revenue = what students paid (bill - discount); sales = bills before discount; a row without a bill entered counts
// as a transaction with no money ("without a bill"). Test accounts are left out; deleted brands are kept (admin).
// Combined: the same student at the same brand with bills within PKR 1 inside 30 minutes, from different sources
// (an offer and a reward on one bill) is one bill: the bill once, the discounts added, the row marked combined.
const { salesRows, keepReal } = require("./brandSales");
const { dayKey, addDays } = require("../utils/karachiTime");
const { firstName, universityOf } = require("../utils/brandStudent");
const revenueCache = require("./revenueCache");

const SOURCES = ["offer", "loyalty", "surprise_box", "reward"];
const COMBINE_MS = 30 * 60 * 1000;
const money = (n) => Math.round((Number(n) || 0) * 100) / 100;
const startOf = (day) => new Date(`${day}T00:00:00+05:00`);
const endOf = (day) => new Date(`${day}T23:59:59.999+05:00`);
const isDay = (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && dayKey(startOf(v)) === v;

/** today / 7d / 30d (default) / month / custom (from, to: YYYY-MM-DD) / all, as Karachi days → { from, to } Dates */
function periodOf(q = {}, now = new Date()) {
  const today = dayKey(now);
  const p = String(q.period || "30d");
  if (p === "all") return { period: "all", from: null, to: null, fromDay: null, toDay: today };
  let fromDay = addDays(today, -29);
  let toDay = today;
  if (p === "today") fromDay = today;
  else if (p === "7d") fromDay = addDays(today, -6);
  else if (p === "month") fromDay = `${today.slice(0, 8)}01`;
  else if (p === "custom") {
    if (!isDay(q.from) || !isDay(q.to) || q.from > q.to) throw new TypeError("Choose a start and an end day (YYYY-MM-DD), the start first.");
    if ((startOf(q.to) - startOf(q.from)) / 864e5 > 366) throw new TypeError("Choose a range of a year or less.");
    fromDay = q.from; toDay = q.to;
  }
  return { period: ["today", "7d", "month", "custom"].includes(p) ? p : "30d", from: startOf(fromDay), to: endOf(toDay), fromDay, toDay };
}

/** the sales of some brands (null = all) in a range, one row each, from all four sources (test accounts left out) */
async function sourceRows({ brandIds = null, from = null, to = null, rule } = {}) {
  const LoyaltyReward = require("../models/LoyaltyReward");
  const SurplusOrder = require("../models/SurplusOrder");
  const RewardRedemption = require("../models/RewardRedemption");
  const range = (field) => (from || to ? { [field]: { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) } } : {});
  const of = (field) => (brandIds ? { [field]: { $in: brandIds } } : {});
  const [offers, loyalty, boxes, rewards] = await Promise.all([
    salesRows({ brandIds, from, to, includeArchived: !brandIds, ...(rule ? { rule } : {}) }),
    LoyaltyReward.find({ ...of("brand"), status: "used", redemptionId: null, ...range("usedAt") }).select("brand student usedAt billAmount savedAmount label").lean(),
    SurplusOrder.find({ ...of("brand"), paymentState: "paid_at_pickup", ...range("paidMarkedAt") }).select("brand branch student paidMarkedAt qty priceSnapshot state ref").lean(),
    RewardRedemption.find({ ...of("usedBy"), status: "used", wallet: { $exists: false }, ...range("usedAt") }).select("usedBy usedBranch user voucherOwner usedAt bill snapshot.title").lean(),
  ]);
  const rows = [];
  for (const r of offers) {
    const bill = r.bill > 0 ? money(r.bill) : null;
    rows.push({ source: "offer", id: `offer:${r.id}`, brand: r.brand, branch: null, studentId: r.studentId || null, at: new Date(r.at),
      bill, discount: bill == null ? 0 : money(r.saved), paid: bill == null ? 0 : money(r.paid), detail: r.offerTitle || "Offer", channel: r.redemptionType });
  }
  for (const l of loyalty) {
    const bill = l.billAmount > 0 ? money(l.billAmount) : null;
    const discount = bill == null ? 0 : money(l.savedAmount);
    rows.push({ source: "loyalty", id: `loyalty:${l._id}`, brand: String(l.brand), branch: null, studentId: String(l.student), at: new Date(l.usedAt),
      bill, discount, paid: bill == null ? 0 : money(Math.max(0, bill - discount)), detail: l.label || "Loyalty reward" });
  }
  for (const o of boxes) {
    const paid = money(o.priceSnapshot?.total);
    const bill = money(Math.max(paid, (o.priceSnapshot?.listPrice || 0) * (o.qty || 1)));
    rows.push({ source: "surprise_box", id: `box:${o._id}`, brand: String(o.brand), branch: o.branch ? String(o.branch) : null, studentId: String(o.student), at: new Date(o.paidMarkedAt),
      bill, discount: money(bill - paid), paid, detail: `Surprise Box ${o.ref || ""}`.trim(), disputed: o.state === "DISPUTED" });
  }
  for (const r of rewards) {
    const bill = r.bill?.billAmount > 0 ? money(r.bill.billAmount) : null;
    const discount = bill == null ? 0 : money(r.bill.discountAmount);
    rows.push({ source: "reward", id: `reward:${r._id}`, brand: String(r.usedBy), branch: r.usedBranch ? String(r.usedBranch) : null, studentId: String(r.voucherOwner || r.user), at: new Date(r.usedAt),
      bill, discount, paid: bill == null ? 0 : money(r.bill.amountDue ?? Math.max(0, bill - discount)), detail: r.snapshot?.title || "Reward" });
  }
  return keepReal(rows, ...(rule ? [rule] : []));
}

/** one bill paid two ways (different sources, same student and brand, bills within PKR 1, within 30 min) → one row */
function combine(rows) {
  const out = [];
  const open = new Map();
  for (const r of [...rows].sort((x, y) => x.at - y.at)) {
    if (r.bill == null || !r.studentId || r.brand === "deleted") { out.push({ ...r, combined: false, sources: [r.source], parts: [r.id] }); continue; }
    const key = `${r.brand}|${r.studentId}`;
    const recent = (open.get(key) || []).filter((p) => r.at - p.at <= COMBINE_MS);
    const match = recent.find((p) => Math.abs(p.bill - r.bill) <= 1 && !p.sources.includes(r.source));
    if (match) {
      match.discount = money(match.discount + r.discount);
      match.paid = money(Math.max(0, match.bill - match.discount));
      match.combined = true;
      match.sources.push(r.source);
      match.parts.push(r.id);
      continue;
    }
    const primary = { ...r, combined: false, sources: [r.source], parts: [r.id] };
    open.set(key, [...recent, primary]);
    out.push(primary);
  }
  return out;
}

function totalsOf(rows) {
  const withBill = rows.filter((r) => r.bill != null);
  const sum = (list, k) => money(list.reduce((t, r) => t + (r[k] || 0), 0));
  return {
    revenue: sum(withBill, "paid"), sales: sum(withBill, "bill"), discount: sum(withBill, "discount"),
    transactions: rows.length, uniqueStudents: new Set(rows.map((r) => r.studentId).filter(Boolean)).size,
    withoutBill: rows.length - withBill.length, combined: rows.filter((r) => r.combined).length,
  };
}

/** day by day (Karachi) from fromDay to toDay: revenue and transactions */
function trendOf(rows, fromDay, toDay) {
  const days = [];
  for (let d = fromDay; d <= toDay && days.length < 367; d = addDays(d, 1)) days.push(d);
  const by = new Map(days.map((d) => [d, { day: d, revenue: 0, transactions: 0 }]));
  for (const r of rows) {
    const slot = by.get(dayKey(r.at));
    if (!slot) continue;
    slot.transactions += 1;
    if (r.bill != null) slot.revenue = money(slot.revenue + r.paid);
  }
  return [...by.values()];
}

function summary(rows, p) {
  const byBranch = new Map();
  for (const r of rows) {
    const k = r.branch || "none";
    byBranch.set(k, [...(byBranch.get(k) || []), r]);
  }
  const fromDay = p.fromDay || (rows.length ? dayKey(rows.reduce((m, r) => (r.at < m ? r.at : m), rows[0].at)) : p.toDay);
  return {
    totals: totalsOf(rows),
    bySource: Object.fromEntries(SOURCES.map((s) => [s, totalsOf(rows.filter((r) => r.source === s))])),
    // highest revenue first, "not recorded" last: the same order every time
    byBranch: [...byBranch.entries()].map(([branch, list]) => ({ branch, ...totalsOf(list) }))
      .sort((x, y) => (x.branch === "none") - (y.branch === "none") || y.revenue - x.revenue || String(x.branch).localeCompare(String(y.branch))),
    trend: trendOf(rows, p.fromDay ? fromDay : addDays(p.toDay, -29), p.toDay),
  };
}

/** a brand's rows for a period (cached 60 s, cleared on writes): combined, or separate (admin "show separately") */
async function rowsFor(brandId, p, { separate = false, rule } = {}) {
  return revenueCache.cached(`brand:${brandId}:${p.fromDay}:${p.toDay}:${separate ? 1 : 0}`, async () => {
    const rows = await sourceRows({ brandIds: [String(brandId)], from: p.from, to: p.to, rule });
    return separate ? rows.map((r) => ({ ...r, combined: false, sources: [r.source], parts: [r.id] })) : combine(rows);
  });
}

/** rows as a brand (or an admin looking at a brand) sees them: student first name + university, branch names */
async function present(rows) {
  const User = require("../models/User");
  const Branch = require("../models/Branch");
  const ids = [...new Set(rows.map((r) => r.studentId).filter((id) => /^[a-f0-9]{24}$/i.test(String(id))))];
  const branchIds = [...new Set(rows.map((r) => r.branch).filter(Boolean))];
  const [users, branches] = await Promise.all([
    ids.length ? User.find({ _id: { $in: ids } }).select("name university universityName").populate("university", "name").lean() : [],
    branchIds.length ? Branch.find({ _id: { $in: branchIds } }).select("name").lean() : [],
  ]);
  const people = new Map(users.map((u) => [String(u._id), { name: firstName(u.name), university: universityOf(u) }]));
  const names = new Map(branches.map((b) => [String(b._id), b.name]));
  return rows.map((r) => ({
    id: r.id, at: r.at, day: dayKey(r.at), source: r.source, sources: r.sources, combined: !!r.combined, parts: r.parts,
    branch: r.branch ? { id: r.branch, name: names.get(r.branch) || "Branch" } : null,
    bill: r.bill, discount: r.discount, paid: r.paid, detail: r.detail, disputed: !!r.disputed,
    student: people.get(String(r.studentId)) || { name: "Student", university: null },
  }));
}

/**
 * GET a brand's revenue: q.period / from / to (Karachi days), q.branch (an id or "none"), q.source (table only),
 * q.page / q.pageSize (table). The same answer for the brand and for an admin opening that brand.
 */
async function brandRevenue(brandId, q = {}, { now = new Date(), rule } = {}) {
  const p = periodOf(q, now);
  let rows = await rowsFor(brandId, p, { separate: q.separate === true || q.separate === "1", rule });
  if (q.branch) rows = rows.filter((r) => (q.branch === "none" ? !r.branch : r.branch === String(q.branch)));
  const sum = summary(rows, p);
  // a copy: rows are the cached list, never sorted in place
  const listed = (q.source && SOURCES.includes(q.source) ? rows.filter((r) => r.sources.includes(q.source)) : [...rows]).sort((x, y) => y.at - x.at);
  const pageSize = Math.min(Math.max(parseInt(q.pageSize, 10) || 50, 1), 200);
  const pages = Math.max(1, Math.ceil(listed.length / pageSize));
  const page = Math.min(Math.max(parseInt(q.page, 10) || 1, 1), pages);
  // the branch filter's choices: the brand's branches seen in this period (before the filter), plus "not recorded"
  const branchIds = [...new Set((await rowsFor(brandId, p, { rule })).map((r) => r.branch).filter(Boolean))];
  const Branch = require("../models/Branch");
  const branchNames = branchIds.length ? await Branch.find({ _id: { $in: branchIds } }).select("name").lean() : [];
  return {
    period: { period: p.period, from: p.fromDay, to: p.toDay },
    ...sum,
    branches: branchIds.map((id) => ({ id, name: branchNames.find((b) => String(b._id) === id)?.name || "Branch" })),
    transactions: { total: listed.length, page, pages, pageSize, rows: await present(listed.slice((page - 1) * pageSize, page * pageSize)) },
  };
}

/** every matching row (no paging) for a CSV */
async function brandRevenueRows(brandId, q = {}, { now = new Date(), rule } = {}) {
  const p = periodOf(q, now);
  let rows = await rowsFor(brandId, p, { separate: q.separate === true || q.separate === "1", rule });
  if (q.branch) rows = rows.filter((r) => (q.branch === "none" ? !r.branch : r.branch === String(q.branch)));
  if (q.source && SOURCES.includes(q.source)) rows = rows.filter((r) => r.sources.includes(q.source));
  return present([...rows].sort((x, y) => y.at - x.at));
}

/** admin: every brand for a period, with each source, and the last 30 days' trend (Karachi) */
async function allBrandsRevenue(q = {}, { now = new Date(), rule } = {}) {
  const p = periodOf(q, now);
  const User = require("../models/User");
  const last30 = periodOf({ period: "30d" }, now);
  const [rows, recent, brands] = await Promise.all([
    revenueCache.cached(`all:${p.fromDay}:${p.toDay}`, async () => combine(await sourceRows({ from: p.from, to: p.to, rule }))),
    revenueCache.cached(`all:${last30.fromDay}:${last30.toDay}`, async () => combine(await sourceRows({ from: last30.from, to: last30.to, rule }))),
    User.find({ role: "brand" }).select("name brandName platform brandApprovalStatus").lean(),
  ]);
  const byBrand = new Map();
  for (const r of rows) byBrand.set(r.brand, [...(byBrand.get(r.brand) || []), r]);
  const recentBy = new Map();
  for (const r of recent) recentBy.set(r.brand, [...(recentBy.get(r.brand) || []), r]);
  const kept = await keepReal(brands.map((b) => ({ brand: String(b._id), studentId: null, b })), ...(rule ? [rule] : []));
  const list = kept.map(({ b }) => {
    const id = String(b._id);
    const mine = byBrand.get(id) || [];
    return { brandId: id, name: b.brandName || b.name || "Brand", platform: b.platform || "none", status: b.brandApprovalStatus || "pending",
      ...totalsOf(mine), bySource: Object.fromEntries(SOURCES.map((s) => [s, totalsOf(mine.filter((r) => r.source === s))])),
      trend30: trendOf(recentBy.get(id) || [], last30.fromDay, last30.toDay).map((d) => d.revenue) };
  });
  const deleted = byBrand.get("deleted") || [];
  return {
    period: { period: p.period, from: p.fromDay, to: p.toDay },
    totals: totalsOf(rows), bySource: Object.fromEntries(SOURCES.map((s) => [s, totalsOf(rows.filter((r) => r.source === s))])),
    brands: list, deletedBrands: deleted.length ? totalsOf(deleted) : null,
  };
}

const CSV_HEAD = ["date (Karachi)", "source", "combined with", "branch", "student (first name)", "university", "bill before discount", "discount", "paid", "detail"];
const cell = (v) => { const t = v == null ? "" : String(v); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
/** CSV text of presented rows (dates as Karachi days, money as numbers) */
function toCsv(rows) {
  return [CSV_HEAD, ...rows.map((r) => [r.day, r.source, r.sources.filter((x) => x !== r.source).join(" "), r.branch?.name || "not recorded", r.student?.name, r.student?.university || "",
    r.bill ?? "", r.bill == null ? "" : r.discount, r.bill == null ? "" : r.paid, r.detail])].map((line) => line.map(cell).join(",")).join("\n");
}

module.exports = { brandFigures, totalsOnly, TOTAL_KEYS, SOURCES, periodOf, sourceRows, combine, totalsOf, trendOf, brandRevenue, brandRevenueRows, allBrandsRevenue, toCsv };
