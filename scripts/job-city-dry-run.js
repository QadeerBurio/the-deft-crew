// Usage: node scripts/job-city-dry-run.js (MONGO_URI must point to the target database).
require("dotenv").config();
const mongoose = require("mongoose");
const Job = require("../models/Job");
const { citySlugOf } = require("../services/jobs/jobCities");

async function main() {
  if (!process.env.MONGO_URI) throw new Error("MONGO_URI is required");
  await mongoose.connect(process.env.MONGO_URI, { autoIndex: false, autoCreate: false });
  const counts = { inspected: 0, unmapped: 0, byCity: {} };
  const jobs = Job.find({ citySlug: { $exists: false } }).select("location").lean().cursor();
  for await (const job of jobs) {
    counts.inspected++;
    const city = citySlugOf(job.location);
    if (!city) counts.unmapped++;
    else counts.byCity[city] = (counts.byCity[city] || 0) + 1;
  }
  console.log(JSON.stringify(counts, null, 2));
}

main().catch((error) => {
  console.error("Job city dry-run failed:", error.name);
  process.exitCode = 1;
}).finally(() => mongoose.disconnect());
