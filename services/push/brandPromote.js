// services/push/brandPromote.js — "promote my offer" (push targeting phase 3, flag brandPromoteV1, per brand).
// Owner decisions (15 Dec 2026): a fixed template (the admin may edit it, the brand never writes text); a live count
// with a floor of 50 ("under 50" below it); one request per brand per 14 days (claimed atomically; a declined or
// cancelled request still counts); approved brands with an active offer only; approve = a normal PushCampaign (source
// "brand_request": the same job, budget, quiet hours and caps); decline needs a reason; results to the brand are
// counts only (sent, opened, claims of that offer within 72 h of each student's push), with the same floor.
// Nothing a brand gets ever names or identifies a student.
//   options()                            cities (from the university list) and approved universities (id, name)
//   eligibility(brandId, now)            { approved, offers: [{ _id, title, discount, template: { title, body } }], nextAt }
//   count({ cities, universityIds })     { reachable: n | null, under: 50 | null }
//   create(brandId, input, now)          → the request (brand view)
//   listForBrand(brandId)                → [brand view, with results once sent]
//   listForAdmin()  edit(id, input, adminId)  approve(id, adminId, now)  decline(id, reason, adminId)
const mongoose = require("mongoose");

const FLOOR = 50;
const WINDOW_MS = 14 * 24 * 3600e3;
const CLAIMS_MS = 72 * 3600e3;
const DAYS_AHEAD = 30;
const model = (name) => mongoose.models[name] || require(`../../models/${name}`);
const bad = (m, status = 400) => Object.assign(new TypeError(m), { status });
const isId = (v) => !!v && mongoose.isObjectIdOrHexString(v) && /^[a-f0-9]{24}$/i.test(String(v));
const floor = (n) => (n >= FLOOR ? { reachable: n, under: null } : { reachable: null, under: FLOOR });

async function options() {
  const unis = await model("University").find({ status: "approved" }).select("_id name city").sort({ name: 1 }).lean();
  const { cities } = require("../place/places");
  const list = cities(unis.map((u) => u.city)).sort((a, b) => a.localeCompare(b));
  return { cities: list, universities: unis.map((u) => ({ _id: String(u._id), name: u.name })) };
}

async function activeOffers(brandId) {
  const rows = await model("Offer").find({ brand: brandId, status: { $ne: "archived" } }).select("_id title discountPercentage").sort({ createdAt: -1 }).lean();
  return rows.map((o) => ({ _id: String(o._id), title: o.title || "", discount: o.discountPercentage || 0 }));
}

async function eligibility(brandId, now = new Date()) {
  const brand = await model("User").findOne({ _id: brandId, role: "brand" }).select("brandApprovalStatus brandName name").lean();
  const claim = await model("BrandPromoteClaim").findOne({ brand: brandId }).lean();
  const nextAt = claim?.lastAt && +new Date(claim.lastAt) + WINDOW_MS > +now ? new Date(+new Date(claim.lastAt) + WINDOW_MS) : null;
  // each offer with the exact text the push would carry (the fixed template), for the brand's preview
  const offers = (await activeOffers(brandId)).map((o) => ({ ...o, template: template(brand?.brandName || brand?.name, { title: o.title, discountPercentage: o.discount }) }));
  return { approved: brand?.brandApprovalStatus === "approved", offers, nextAt };
}

function audienceOf(input = {}) {
  const audience = require("./audience");
  const { cities: canon } = require("../place/places");
  const cities = canon(Array.isArray(input.cities) ? input.cities.slice(0, 20) : []);
  const universityIds = [...new Set((Array.isArray(input.universityIds) ? input.universityIds : []).map(String))];
  if (universityIds.some((u) => !isId(u)) || universityIds.length > 20) throw bad("Pick up to 20 universities from the list.");
  if (!cities.length && !universityIds.length) throw bad("Pick at least one city or university.");
  return { cities, universityIds, filters: audience.clean({ ...(cities.length ? { cities } : {}), ...(universityIds.length ? { universityIds } : {}) }) };
}

async function count(input) {
  const { filters } = audienceOf(input);
  const n = await require("./audience").count(filters, { category: "dealsNearMe", campaign: true });
  return floor(n.reachable || 0);
}

/** the fixed template: "<brand>: 20% off" / "<offer title>. Open tdc to claim it." (no placeholders, within limits) */
function template(brandName, offer) {
  const clean = (s) => String(s || "").replace(/[{}]/g, "").replace(/\s+/g, " ").trim();
  const name = clean(brandName) || "A brand near you";
  const title = (offer.discountPercentage ? `${name}: ${offer.discountPercentage}% off` : `${name} has a deal for you`).slice(0, 65);
  const what = clean(offer.title).slice(0, 120);
  const body = `${what ? `${what}. ` : ""}Open tdc to claim it.`.slice(0, 178);
  return { title, body };
}

function dayOk(date, now) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ""))) throw bad("Pick a date (YYYY-MM-DD).");
  const camp = require("./campaigns");
  const at = camp.fromKarachi(`${date}T12:00`);
  const today = camp.karachi(now).slice(0, 10);
  if (date <= today) throw bad("Pick a date from tomorrow on.");
  if (+at > +now + DAYS_AHEAD * 864e5) throw bad(`Pick a date within the next ${DAYS_AHEAD} days.`);
  return at;
}

async function create(brandId, input = {}, now = new Date()) {
  const User = model("User");
  const brand = await User.findOne({ _id: brandId, role: "brand" }).select("brandName name brandApprovalStatus").lean();
  if (!brand || brand.brandApprovalStatus !== "approved") throw bad("Only an approved brand can ask for a promotion.", 403);
  if (!isId(input.offerId)) throw bad("Pick one of your active offers.");
  const offer = await model("Offer").findOne({ _id: input.offerId, brand: brandId, status: { $ne: "archived" } }).lean();
  if (!offer) throw bad("Pick one of your active offers.");
  const aud = audienceOf(input);
  dayOk(input.date, now);
  const n = await require("./audience").count(aud.filters, { category: "dealsNearMe", campaign: true });

  // one request per brand per 14 days: claimed before the request is written (two at once: one wins)
  const Claim = model("BrandPromoteClaim");
  const prev = await Claim.findOne({ brand: brandId }).lean();
  if (prev?.lastAt && +new Date(prev.lastAt) + WINDOW_MS > +now) throw bad(`One request every 14 days. You can ask again from ${new Date(+new Date(prev.lastAt) + WINDOW_MS).toISOString().slice(0, 10)}.`, 429);
  if (prev) {
    const r = await Claim.updateOne({ _id: prev._id, lastAt: prev.lastAt ?? null }, { $set: { lastAt: now } });
    if (!r.modifiedCount) throw bad("One request every 14 days.", 429);
  } else {
    try { await Claim.create({ brand: brandId, lastAt: now }); } catch (e) {
      if (e?.code === 11000) throw bad("One request every 14 days.", 429);
      throw e;
    }
  }
  try {
    const t = template(brand.brandName || brand.name, offer);
    const row = await model("BrandPromoteRequest").create({
      brand: brandId, offer: offer._id, cities: aud.cities, universityIds: aud.universityIds, date: input.date,
      title: t.title, body: t.body, reachableAtRequest: n.reachable || 0,
    });
    return brandView(row.toObject(), { offerTitle: offer.title });
  } catch (e) {
    await Claim.updateOne({ brand: brandId, lastAt: now }, { $set: { lastAt: prev?.lastAt ?? null } }).catch(() => {});
    throw e;
  }
}

// what the brand sees: its own request and counts only
function brandView(r, { offerTitle = "", universities = new Map(), results = null } = {}) {
  return {
    _id: String(r._id), status: r.status, date: r.date, offerId: String(r.offer), offerTitle,
    cities: r.cities || [], universities: (r.universityIds || []).map((u) => universities.get(String(u)) || "a university"),
    title: r.title, body: r.body, reachable: floor(r.reachableAtRequest || 0),
    declineReason: r.status === "declined" ? r.declineReason : "", createdAt: r.createdAt, decidedAt: r.decidedAt || null,
    results,
  };
}

/** counts only: sent, opened, claims of the offer within 72 h of each student's push; under the floor: hidden */
async function results(r) {
  if (!r.campaign) return null;
  const c = await model("PushCampaign").findById(r.campaign).select("status startedAt finishedAt").lean();
  if (!c) return null;
  const logs = await model("PushLog").find({ campaign: r.campaign, status: "sent" }).select("user sentAt openedAt").lean();
  const first = new Map();
  for (const l of logs) { const k = String(l.user); const t = +new Date(l.sentAt || c.startedAt || 0); if (!first.has(k) || t < first.get(k)) first.set(k, t); }
  const sent = first.size;
  const status = c.status === "sent" ? "sent" : ["sending", "paused"].includes(c.status) ? "sending" : c.status;
  if (sent < FLOOR) return { status, sent: null, opened: null, claims: null, under: FLOOR };
  const opened = new Set(logs.filter((l) => l.openedAt).map((l) => String(l.user))).size;
  const ids = [...first.keys()].map((u) => new mongoose.Types.ObjectId(u));
  const from = new Date(Math.min(...first.values()));
  const to = new Date(Math.max(...first.values()) + CLAIMS_MS);
  const codes = await model("PromoCode").find({ offer: r.offer, student: { $in: ids }, createdAt: { $gte: from, $lte: to } }).select("student createdAt").lean();
  const claimed = new Set();
  for (const p of codes) { const s = first.get(String(p.student)); const t = +new Date(p.createdAt); if (s != null && t >= s && t <= s + CLAIMS_MS) claimed.add(String(p.student)); }
  return { status, sent, opened, claims: claimed.size, under: null };
}

async function uniNames(rows) {
  const ids = [...new Set(rows.flatMap((r) => (r.universityIds || []).map(String)))];
  if (!ids.length) return new Map();
  const unis = await model("University").find({ _id: { $in: ids } }).select("name").lean();
  return new Map(unis.map((u) => [String(u._id), u.name]));
}

async function listForBrand(brandId) {
  const rows = await model("BrandPromoteRequest").find({ brand: brandId }).sort({ createdAt: -1 }).limit(50).lean();
  const universities = await uniNames(rows);
  const offers = await model("Offer").find({ _id: { $in: rows.map((r) => r.offer) } }).select("title").lean();
  const titles = new Map(offers.map((o) => [String(o._id), o.title || ""]));
  const out = [];
  for (const r of rows) out.push(brandView(r, { offerTitle: titles.get(String(r.offer)) || "", universities, results: await results(r) }));
  return out;
}

async function cancel(brandId, id) {
  if (!isId(id)) throw bad("Not found.", 404);
  const r = await model("BrandPromoteRequest").updateOne({ _id: id, brand: brandId, status: "pending" }, { $set: { status: "cancelled" } });
  if (!r.modifiedCount) throw bad("Only a request that is still waiting can be cancelled.", 409);
  return { ok: true };
}

// ── admin ──
async function adminView(r, universities, now = new Date()) {
  const brand = await model("User").findById(r.brand).select("brandName name").lean();
  const offer = await model("Offer").findById(r.offer).select("title status discountPercentage").lean();
  let reachableNow = null;
  try { reachableNow = (await count({ cities: r.cities, universityIds: (r.universityIds || []).map(String) })); } catch (e) { reachableNow = null; }
  return {
    _id: String(r._id), kind: "brand_request", status: r.status, date: r.date,
    brand: { _id: String(r.brand), name: brand?.brandName || brand?.name || "" },
    offer: { _id: String(r.offer), title: offer?.title || "", active: !!offer && offer.status !== "archived" },
    cities: r.cities || [], universities: (r.universityIds || []).map((u) => ({ _id: String(u), name: universities.get(String(u)) || "" })),
    title: r.title, body: r.body, reachableAtRequest: r.reachableAtRequest, reachableNow,
    declineReason: r.declineReason || "", decidedAt: r.decidedAt || null, campaign: r.campaign ? String(r.campaign) : null,
    createdAt: r.createdAt,
  };
}

async function listForAdmin() {
  const rows = await model("BrandPromoteRequest").find({}).sort({ createdAt: -1 }).limit(100).lean();
  const universities = await uniNames(rows);
  const out = [];
  for (const r of rows) out.push(await adminView(r, universities));
  return out;
}

async function loadPending(id) {
  if (!isId(id)) throw bad("Not found.", 404);
  const r = await model("BrandPromoteRequest").findById(id).lean();
  if (!r) throw bad("Not found.", 404);
  if (r.status !== "pending") throw bad("This request was already decided.", 409);
  return r;
}

async function edit(id, input = {}, adminId) {
  const r = await loadPending(id);
  const set = { editedBy: adminId };
  if (input.title !== undefined || input.body !== undefined) {
    const t = require("./campaigns").checkText(input.title ?? r.title, input.body ?? r.body);
    set.title = t.title; set.body = t.body;
  }
  if (input.cities !== undefined || input.universityIds !== undefined) {
    const aud = audienceOf({ cities: input.cities ?? r.cities, universityIds: input.universityIds ?? (r.universityIds || []).map(String) });
    set.cities = aud.cities; set.universityIds = aud.universityIds;
  }
  if (input.date !== undefined) { dayOk(input.date, new Date()); set.date = input.date; }
  const u = await model("BrandPromoteRequest").updateOne({ _id: r._id, status: "pending" }, { $set: set });
  if (!u.modifiedCount) throw bad("This request changed meanwhile. Reload it.", 409);
  const after = await model("BrandPromoteRequest").findById(r._id).lean();
  return adminView(after, await uniNames([after]));
}

async function decline(id, reason, adminId) {
  const why = String(reason || "").trim();
  if (why.length < 5) throw bad("Give the brand a reason (at least 5 characters).");
  const r = await loadPending(id);
  const u = await model("BrandPromoteRequest").updateOne({ _id: r._id, status: "pending" }, { $set: { status: "declined", declineReason: why.slice(0, 300), decidedBy: adminId, decidedAt: new Date() } });
  if (!u.modifiedCount) throw bad("This request changed meanwhile. Reload it.", 409);
  const after = await model("BrandPromoteRequest").findById(r._id).lean();
  return adminView(after, await uniNames([after]));
}

async function approve(id, adminId, now = new Date()) {
  const r = await loadPending(id);
  const brand = await model("User").findOne({ _id: r.brand, role: "brand" }).select("brandName name brandApprovalStatus").lean();
  if (!brand || brand.brandApprovalStatus !== "approved") throw bad("The brand isn't approved any more.", 409);
  const offer = await model("Offer").findOne({ _id: r.offer, brand: r.brand, status: { $ne: "archived" } }).lean();
  if (!offer) throw bad("The offer isn't active any more.", 409);
  const camp = require("./campaigns");
  camp.checkText(r.title, r.body);
  const aud = audienceOf({ cities: r.cities, universityIds: (r.universityIds || []).map(String) });
  const n = await require("./audience").count(aud.filters, { category: "dealsNearMe", campaign: true });
  if (!n.reachable) throw bad("Nobody in this audience can get this push right now.", 409);
  const Req = model("BrandPromoteRequest");
  // the request is taken first (two admins at once: one approves)
  const took = await Req.updateOne({ _id: r._id, status: "pending" }, { $set: { status: "approved", decidedBy: adminId, decidedAt: now } });
  if (!took.modifiedCount) throw bad("This request changed meanwhile. Reload it.", 409);
  try {
    const at = camp.fromKarachi(`${r.date}T12:00`);
    const later = +at > +now;
    const c = await model("PushCampaign").create({
      name: `Brand request: ${brand.brandName || brand.name || "brand"}`.slice(0, 80),
      audience: { savedAudienceId: null, filters: aud.filters },
      audienceSnapshot: { filters: aud.filters, savedAudienceId: null, at: now },
      category: "dealsNearMe", title: r.title, body: r.body,
      deepLink: { route: "OfferScreen", params: { brandId: String(r.brand) } },
      alsoInbox: false,
      status: later ? "scheduled" : "sending", scheduleAt: later ? at : null, startedAt: later ? null : now,
      reachableAtSubmit: n.reachable,
      approval: { required: true, requestedBy: null, requestedAt: r.createdAt, approvedBy: adminId, approvedAt: now },
      createdBy: adminId, source: "brand_request", brandRequest: r._id,
    });
    await Req.updateOne({ _id: r._id }, { $set: { campaign: c._id } });
    const after = await Req.findById(r._id).lean();
    return { request: await adminView(after, await uniNames([after])), campaignId: String(c._id), scheduled: later };
  } catch (e) {
    await Req.updateOne({ _id: r._id, status: "approved", campaign: null }, { $set: { status: "pending", decidedBy: null, decidedAt: null } }).catch(() => {});
    throw e;
  }
}

module.exports = { FLOOR, WINDOW_MS, CLAIMS_MS, options, eligibility, count, create, listForBrand, cancel, listForAdmin, edit, approve, decline, results, template, floor };
