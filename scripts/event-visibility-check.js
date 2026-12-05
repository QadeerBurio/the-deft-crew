// scripts/event-visibility-check.js
// READ ONLY (fix/event-visibility-archive). Why an event does or doesn't show in the app, from the database itself:
//   for each event whose title contains the text (any status): status, audience and university, city, category,
//   start / end / parsedDate, registration close, source, isImported, archived (isExpired, expiredAt), cancelled, whether
//   the Event Creator published it (its draft's status and publish time), and every public-list filter it fails:
//     not approved (status) · archived (isExpired) · University audience (only My Campus, for matched students)
//   for a University event: how many students are matched to that university by the server's rule (stored id of the
//   approved row or a row an admin merged into it, or an exact name / alias), and how many typed names would probably
//   be it but aren't matched (to merge on the admin portal's universities page). Counts only.
// Then every Event Creator event in the database, counted by the same reasons (are any stuck?).
// It never writes, never prints MONGO_URI (host and database only), and prints no student's name, e-mail or phone.
//   railway run node -r ./scripts/preload-dns.js scripts/event-visibility-check.js "muet mun"
const mongoose = require("mongoose");
const { matchUniversity, norm } = require("../services/events/audience");

/** the public-list filters this event fails (routes/event.routes.js: feed, latest, search, category, provider) */
function reasons(ev) {
  const out = [];
  if (!(ev.status == null || ev.status === "approved")) out.push(`status "${ev.status}" (lists show approved only)`);
  if (ev.isExpired) out.push(`archived${ev.expiredAt ? ` on ${new Date(ev.expiredAt).toISOString()}` : ""} (lists show isExpired false only)`);
  if (ev.audience === "university") out.push(`University audience: only in My Campus, for students matched to ${ev.audienceUniversityName || ev.audienceUniversity}`);
  return out;
}

const iso = (d) => (d ? new Date(d).toISOString() : "-");
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** the report, read only (models: { Event, EventDraft, User, University }) */
async function report(title, { Event, EventDraft, User, University }) {
  const events = await Event.find({ title: new RegExp(esc(String(title || "").trim()), "i") }).select("+ownerMeta").lean();
  const unis = await University.find({}).select("name shortName aliases status mergedInto").lean();
  const byIdMap = new Map(unis.map((u) => [String(u._id), u]));
  const byId = (id) => byIdMap.get(String(id)) || null;
  const approved = unis.filter((u) => u.status === "approved");
  let students = null;
  const matchedTo = async (uniId) => {
    if (!students) students = await User.find({ $or: [{ role: "student" }, { role: { $exists: false } }, { role: null }] }).select("university universityName").lean();
    let matched = 0;
    const near = new Map();
    const target = byId(uniId);
    const names = target ? [target.name, target.shortName, ...(target.aliases || [])].map(norm).filter(Boolean) : [];
    for (const s of students) {
      const m = matchUniversity(s, byId, approved);
      if (m.id === String(uniId)) { matched++; continue; }
      if (!m.id && m.typed && names.some((n) => norm(m.typed).includes(n) || n.includes(norm(m.typed)))) near.set(norm(m.typed), (near.get(norm(m.typed)) || 0) + 1);
    }
    return { matched, nearlyNames: [...near.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15) };
  };
  const found = [];
  for (const ev of events) {
    const draft = ev.ownerMeta?.kind === "organizer" ? await EventDraft.findOne({ publishedEventId: ev._id }).select("status publishedAt publishedVersion version cancel").lean() : null;
    const row = {
      id: String(ev._id), title: ev.title, status: ev.status ?? null, audience: ev.audience || "public",
      university: ev.audience === "university" ? (ev.audienceUniversityName || String(ev.audienceUniversity)) : null,
      city: ev.city || "", category: ev.type || "", startAt: iso(ev.startAt), endAt: iso(ev.endAt), parsedDate: iso(ev.parsedDate),
      registrationCloses: iso(ev.registrationCloses), source: ev.source || "", isImported: !!ev.isImported, isExpired: !!ev.isExpired,
      expiredAt: iso(ev.expiredAt), cancelledAt: iso(ev.cancelledAt), createdAt: iso(ev.createdAt), image: ev.image ? "set" : "none",
      eventCreator: ev.ownerMeta?.kind === "organizer", draft: draft ? { status: draft.status, publishedAt: iso(draft.publishedAt), version: draft.version, publishedVersion: draft.publishedVersion, cancelled: draft.cancel?.status === "cancelled" } : null,
      hiddenBecause: reasons(ev),
    };
    if (ev.audience === "university" && ev.audienceUniversity) row.reach = await matchedTo(ev.audienceUniversity);
    found.push(row);
  }
  const all = await Event.find({ "ownerMeta.kind": "organizer" }).select("+ownerMeta status isExpired audience").lean();
  const summary = { eventCreatorEvents: all.length, visibleToEveryone: 0, universityOnly: 0, archived: 0, notApproved: 0 };
  for (const ev of all) {
    const r = reasons(ev);
    if (!r.length) summary.visibleToEveryone++;
    if (ev.audience === "university") summary.universityOnly++;
    if (ev.isExpired) summary.archived++;
    if (!(ev.status == null || ev.status === "approved")) summary.notApproved++;
  }
  return { found, summary };
}

async function main() {
  require("dotenv").config();
  const title = process.argv.slice(2).join(" ").trim();
  if (!title) { console.error('usage: node scripts/event-visibility-check.js "<part of the title>"'); process.exit(1); }
  if (!process.env.MONGO_URI) { console.error("Refusing to run: MONGO_URI is not set."); process.exit(1); }
  const where = (() => { try { const u = new URL(process.env.MONGO_URI); return `${u.hostname}${u.pathname}`; } catch { return "(unreadable MONGO_URI)"; } })();
  console.log(`database: ${where} (read only, nothing is changed)`);
  await mongoose.connect(process.env.MONGO_URI);
  try {
    const { Event } = require("../models/Event");
    const r = await report(title, { Event, EventDraft: require("../models/EventDraft"), User: require("../models/User"), University: require("../models/University") });
    if (!r.found.length) console.log(`no event with "${title}" in its title (in any status): it was never published, or an admin deleted it`);
    for (const e of r.found) {
      console.log(`\n${e.title}  (${e.id})`);
      for (const [k, v] of Object.entries(e)) if (!["title", "id", "hiddenBecause", "reach", "draft"].includes(k)) console.log(`  ${k}: ${v}`);
      if (e.draft) console.log(`  Event Creator draft: ${e.draft.status}, published ${e.draft.publishedAt} (version ${e.draft.publishedVersion} of ${e.draft.version})${e.draft.cancelled ? ", cancelled" : ""}`);
      console.log(e.hiddenBecause.length ? `  NOT in the public lists: ${e.hiddenBecause.join("; ")}` : "  in the public lists (feed, city, category, latest, search): yes");
      if (e.reach) {
        console.log(`  students matched to that university (they see it in My Campus): ${e.reach.matched}`);
        if (e.reach.nearlyNames.length) console.log(`  typed names that probably mean it but aren't matched (merge them on the admin portal's universities page):`);
        for (const [n, c] of e.reach.nearlyNames) console.log(`    ${String(c).padStart(5)}  ${n}`);
      }
    }
    console.log(`\nEvent Creator events: ${r.summary.eventCreatorEvents}; in the public lists ${r.summary.visibleToEveryone}, University-only ${r.summary.universityOnly}, archived ${r.summary.archived}, not approved ${r.summary.notApproved}`);
    console.log("nothing was changed.");
  } finally {
    await mongoose.disconnect();
  }
  process.exit(0);
}

if (require.main === module) main().catch((e) => { console.error(`failed: ${e.name}: ${e.message}`); process.exit(1); });

module.exports = { report, reasons };
