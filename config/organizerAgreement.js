// config/organizerAgreement.js — the Organizer Agreement an owner accepts before their workspace's paid events can be
// submitted (Event Creator, flag eventPaidV1). The text is the markdown file below, which the owner replaces with the
// lawyer's version. No file = not published: paid submission is blocked ("Organizer agreement not published yet").
// A new version: add docs/legal/organizer-agreement-v2.md and set VERSION to "v2" here; every workspace accepts again.
const path = require("path");

const VERSION = "v1";
// ORGANIZER_AGREEMENT_DIR: tests only (a temporary folder); production reads docs/legal in this repo
const dir = () => process.env.ORGANIZER_AGREEMENT_DIR || path.join(__dirname, "..", "docs", "legal");
const file = (version = VERSION) => path.join(dir(), `organizer-agreement-${version}.md`);

module.exports = { VERSION, file };
