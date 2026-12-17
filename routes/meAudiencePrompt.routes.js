// routes/meAudiencePrompt.routes.js — push targeting (flag pushTargeting; signed-in students; off: 404, as if absent).
// Mounted at /api/me. The profile's card asking for what pushes about your campus and city need.
//   GET  /api/me/audience-prompt                    → { data: { ask, missing: { city, university } } }
//   POST /api/me/audience-prompt { universityId }   → the university is saved (an approved one from the list, as
//                                                     PUT /api/universities/mine does); a missing city comes from it
//   POST /api/me/audience-prompt { city }           → the city is saved (the same rule as POST /api/me/city)
//   POST /api/me/audience-prompt { dismiss: true }  → "not now": asked once more 30 days later, then never
//   → 200 { data: { ask, missing, city?, university? } }
// When to ask (owner): only while the city or a matched university (a stored id of an approved directory row, or of one
// merged into one) is missing; never after a second "not now". Never overwrites what the student set: a city is
// filled from the university only when the account has none.
const express = require("express");
const mongoose = require("mongoose");
const auth = require("../middleware/auth.middleware");
const User = require("../models/User");
const University = require("../models/University");
const flags = require("../config/featureFlags");
const unis = require("../services/universities");

const router = express.Router();
const ASK_AGAIN_MS = 30 * 24 * 60 * 60 * 1000;
const CITY = /^[\p{L}][\p{L} .'-]{1,59}$/u;
const guest = (req) => !!req.isGuest || req.userId === "guest-user";
const meOf = (req) => String(req.user?._id || req.userId || "");
const isId = (v) => mongoose.isObjectIdOrHexString(v) && /^[a-f0-9]{24}$/i.test(String(v));
const notFound = (res) => res.status(404).json({ error: "Not found", message: "Not found" });
const bad = (res, message) => res.status(400).json({ error: message, message });

async function matchedUniversity(id) {
  let row = id && isId(id) ? await University.findById(id).select("_id name status mergedInto city").lean() : null;
  for (let hops = 0; row && row.mergedInto && hops < 3; hops++) row = await University.findById(row.mergedInto).select("_id name status mergedInto city").lean();
  return row && row.status === "approved" ? row : null;
}
/** the rule, without the database: may the card be shown now? */
function mayAsk(prompt, now = new Date()) {
  const n = Number(prompt?.dismissals || 0);
  if (n <= 0) return true;
  if (n >= 2) return false;
  return !!prompt.dismissedAt && +now - +new Date(prompt.dismissedAt) >= ASK_AGAIN_MS;
}
async function statusOf(id, now = new Date()) {
  const me = await User.findById(id).select("role city university +audiencePrompt").lean();
  if (!me || me.role !== "student") return { ask: false, missing: { city: false, university: false } };
  const missing = { city: !String(me.city || "").trim(), university: !(await matchedUniversity(me.university)) };
  return { ask: (missing.city || missing.university) && mayAsk(me.audiencePrompt, now), missing };
}
// flag on for this signed-in account, else 404
async function gate(req, res) {
  const id = meOf(req);
  if (guest(req) || !isId(id) || !flags.isEnabled("pushTargeting", { id, role: req.userRole || "student" })) { notFound(res); return null; }
  return id;
}

router.get("/audience-prompt", auth, async (req, res) => {
  try {
    const id = await gate(req, res); if (!id) return;
    res.set("Cache-Control", "no-store").json({ data: await statusOf(id) });
  } catch (err) {
    console.error(`[audience-prompt] status (${err?.name})`);
    res.status(500).json({ error: "Something went wrong", message: "Something went wrong" });
  }
});

router.post("/audience-prompt", auth, async (req, res) => {
  try {
    const id = await gate(req, res); if (!id) return;
    const body = req.body || {};
    const me = await User.findById(id).select("role city university +audiencePrompt").lean();
    if (!me || me.role !== "student") return res.status(403).json({ error: "Only students", message: "Only students" });
    const extra = {};
    if (body.dismiss === true) {
      const n = Number(me.audiencePrompt?.dismissals || 0);
      await User.updateOne({ _id: id }, { $set: { audiencePrompt: { dismissedAt: new Date(), dismissals: Math.min(n + 1, 2) } } });
    } else if (body.universityId !== undefined) {
      if (!isId(body.universityId)) return bad(res, "Pick your university from the list");
      const u = await University.findById(body.universityId).lean();
      if (!u || u.status !== "approved" || !unis.isLocal(u)) return bad(res, "Pick your university from the list");
      // feat/university-rules: a rule lists the old or new university: the change waits for an admin
      const held = await require("../services/universityChangeLock").held(id, u._id, "audience-prompt");
      if (held) return res.status(202).set("Cache-Control", "no-store").json({ data: { ...(await statusOf(id)), pending: true, message: "your new university needs an admin's OK first: we'll switch it once it's approved" } });
      const set = { university: u._id, universityName: u.name };
      const cityFromUni = String(u.city || "").trim();
      if (!String(me.city || "").trim() && cityFromUni) set.city = cityFromUni; // never over a city the student set
      await User.updateOne({ _id: id }, { $set: set });
      await unis.recount([me.university, u._id]);
      extra.university = unis.view(u);
      if (set.city) extra.city = set.city;
    } else if (body.city !== undefined) {
      const city = String(body.city || "").trim().replace(/\s+/g, " ");
      if (!CITY.test(city)) return bad(res, "Enter your city (letters only)");
      await User.updateOne({ _id: id }, { $set: { city, cityConfirmedAt: new Date() } });
      extra.city = city;
    } else {
      return bad(res, "Nothing to save");
    }
    res.set("Cache-Control", "no-store").json({ data: { ...(await statusOf(id)), ...extra } });
  } catch (err) {
    console.error(`[audience-prompt] save (${err?.name})`);
    res.status(500).json({ error: "Couldn't save", message: "Couldn't save" });
  }
});

module.exports = router;
module.exports._test = { mayAsk, ASK_AGAIN_MS };
