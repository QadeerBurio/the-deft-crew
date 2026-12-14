// scripts/place-city-audit.js — push targeting phase 3 (place-core). READ-ONLY; never writes.
// How students resolve to a city for place pushes: own city / university city / none, top cities, and the own-city
// values that aren't a known city (values and counts only; a value typed by one student, or with an @ or a digit, is
// counted and never shown). Never a name, e-mail, phone, token, user id, nor the database address.
//   railway run node -r ./scripts/preload-dns.js scripts/place-city-audit.js
// Needs MONGO_URI (it refuses to run without it).
const mongoose = require("mongoose");

async function main() {
  require("dotenv").config();
  if (!process.env.MONGO_URI) { console.error("Refusing to run: MONGO_URI is not set."); process.exit(1); }
  await mongoose.connect(process.env.MONGO_URI);
  try {
    const { audit, format } = require("../services/place/audit");
    console.log(format(await audit()));
  } finally {
    await mongoose.disconnect();
  }
  process.exit(0);
}

if (require.main === module) main().catch((e) => { console.error(`failed: ${e?.name || "Error"}`); process.exit(1); });
