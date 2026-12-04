# docs/legal

The published legal texts the server serves (not drafts; drafts live in `docs/legal-draft/`).

- `organizer-agreement-v1.md`: the Organizer Agreement an owner accepts in the events portal before their workspace's
  first paid event can be submitted. **Not present yet**: until it exists, paid submission is blocked with
  "Organizer agreement not published yet". Put the lawyer-approved text here (markdown), commit, deploy.
- A new version: add `organizer-agreement-v2.md` and set `VERSION = "v2"` in `config/organizerAgreement.js`. Every
  workspace must accept v2 before its next paid submission (earlier acceptances are kept).
