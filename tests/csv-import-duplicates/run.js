// fix/meta-health: the admin's event CSV import never fails on an event that is already there.
// Production (4 Dec 2026): POST /api/events/admin/import-csv threw "E11000 duplicate key ... source_1_sourceId_1" when
// a file had an event already imported with other text (the duplicate check only looked at title + date + location,
// the unique index is source + sourceId), or the same row twice. Now: skipped and counted, the rest still imported.
//   node tests/csv-import-duplicates/run.js [serverDir]
const h = require("../hiring-fixes/harness")(process.argv[2], {});
const { check, fake, reqS, finish, start } = h;

const { Event } = reqS("./models/Event");
const XLSX = reqS("xlsx");
const csv = reqS("./services/events/csvImporter");
const coll = Event.collection.collectionName;
const rows = () => fake.STORE.get(coll) || [];

/** a CSV file (Buffer) from rows of { name, date, venue, city, link, category } */
function file(list) {
  const ws = XLSX.utils.json_to_sheet(list);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "events");
  return Buffer.from(XLSX.write(wb, { type: "buffer", bookType: "csv" }));
}
const A = { name: "Karachi Tech Summit", date: "2026-12-20", venue: "Expo Centre", city: "Karachi", link: "https://example.test/ev/tech-summit", category: "Tech" };
const B = { name: "Lahore Career Fair", date: "2026-12-22", venue: "Alhamra Hall", city: "Lahore", link: "", category: "Career" };
const C = { name: "Hyderabad Startup Night", date: "2026-12-28", venue: "Sindh Museum", city: "Hyderabad", link: "https://example.test/ev/startup-night", category: "Business" };

(async () => {
  // the fake database enforces the real unique index, as production does
  let dupErr = null;
  try {
    await new Event({ title: "x", date: "2026-12-01", location: "y", source: "csv", sourceId: "same" }).save();
    await new Event({ title: "z", date: "2026-12-02", location: "w", source: "csv", sourceId: "same" }).save();
  } catch (e) { dupErr = e; }
  check("the test database enforces source + sourceId as unique (E11000), as production does", dupErr && dupErr.code === 11000, dupErr && dupErr.message);
  fake.STORE.set(coll, []);

  let r = await csv.importEventsToDatabase(file([A, B, C]), "events.csv");
  check("first import: 3 added, 0 skipped", r.added === 3 && r.skipped === 0 && rows().length === 3, JSON.stringify({ added: r.added, skipped: r.skipped }));

  r = await csv.importEventsToDatabase(file([A, B, C]), "events.csv");
  check("the same file again: 0 added, 3 skipped, nothing doubled", r.added === 0 && r.skipped === 3 && rows().length === 3, JSON.stringify({ added: r.added, skipped: r.skipped }));

  // the production case: the same event (same link → same sourceId) with other text
  const A2 = { ...A, name: "Karachi Tech Summit 2026 (updated)", venue: "Expo Centre, Hall 3" };
  let threw = null;
  try { r = await csv.importEventsToDatabase(file([A2]), "events.csv"); } catch (e) { threw = e; }
  check("the same event with another title / venue (same link): skipped, no E11000", !threw && r.added === 0 && r.skipped === 1 && rows().length === 3, threw ? threw.message : JSON.stringify({ added: r.added, skipped: r.skipped }));

  // the same row twice in one new file
  const D = { name: "Sukkur Book Fair", date: "2027-01-05", venue: "IBA Sukkur", city: "Sukkur", link: "https://example.test/ev/book-fair", category: "Culture" };
  threw = null;
  try { r = await csv.importEventsToDatabase(file([D, D]), "events.csv"); } catch (e) { threw = e; }
  check("the same new row twice in one file: 1 added, 1 skipped", !threw && r.added === 1 && r.skipped === 1 && rows().length === 4, threw ? threw.message : JSON.stringify({ added: r.added, skipped: r.skipped }));

  // another import saving the same event at the same moment (the check found nothing, the save hits the index)
  const E = { name: "Quetta Science Expo", date: "2027-01-10", venue: "UoB", city: "Quetta", link: "https://example.test/ev/sci-expo", category: "Science" };
  await new Event({ title: "Quetta Science Expo (other import)", date: "2027-01-10", location: "elsewhere", source: "csv", sourceId: "https://example.test/ev/sci-expo" }).save();
  const realFindOne = Event.findOne;
  Event.findOne = function () { const q = realFindOne.apply(this, arguments); q.lean = async () => null; return q; }; // the race: nothing found
  threw = null;
  try { r = await csv.importEventsToDatabase(file([E]), "events.csv"); } catch (e) { threw = e; }
  Event.findOne = realFindOne;
  check("a save that hits the unique index (a race): skipped and counted, not an error", !threw && r.added === 0 && r.skipped === 1, threw ? threw.message : JSON.stringify({ added: r.added, skipped: r.skipped }));

  // other errors still stop the import (nothing is hidden)
  const realSave = Event.prototype.save;
  Event.prototype.save = async function () { const e = new Error("disk full"); e.code = 1; throw e; };
  threw = null;
  try { await csv.importEventsToDatabase(file([{ ...D, name: "Another", link: "https://example.test/ev/another" }]), "events.csv"); } catch (e) { threw = e; }
  Event.prototype.save = realSave;
  check("any other save error still fails the import (only duplicates are skipped)", threw && threw.message === "disk full", threw && threw.message);

  const r2 = rows().filter((x) => x.source === "csv");
  check("imported events keep source csv, isImported and lastSynced", r2.filter((x) => x.isImported).every((x) => x.lastSynced) && r2.some((x) => x.isImported), JSON.stringify(r2.map((x) => x.title)));
  finish(start());
})().catch((e) => { console.log("FAIL  crashed:", e.stack); process.exit(1); });
