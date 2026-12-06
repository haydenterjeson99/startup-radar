# startup-radar

Startup and job-search intelligence (Bay Area; EO/geospatial, drones/defense, climate sensing). Live site: https://haydenterjeson99.github.io/startup-radar/

- Frontend: single `index.html`, GitHub Pages, no build step.
- Backend: Cloudflare Worker `startup-intel` in `worker/` with D1 database `startup-intel`. Staged crons in `worker/wrangler.toml`; stage map is in `worker/src/index.js` and README "Architecture".
- Key modules: `collect.js`/`sources.js` (feeds), `yc.js`/`analyze.js` (landscape), `brief.js` (daily brief), `monitor.js`/`notion.js` (private job monitor over the Notion Job Database), `prepare.js` (Prepare to Apply → fires a Claude Code routine), `intel.js` (persistent intel store), `watchlist.js`, `sourcing.js` (role sourcing: boards posted by the "Role sourcing" routine, read 07:00-08:25 UTC, candidates, approve; `/api/sourcing/*` and `/api/jobindex` take `Authorization: Bearer <SOURCING_KEY>`).
- Deploy worker: `cd worker && npx wrangler deploy` (wrangler is logged in). Remote D1: `npx wrangler d1 execute startup-intel --remote --command "…"`.
- Secrets: `wrangler secret put` (NOTION_TOKEN, ROUTINE_ID, ROUTINE_TOKEN, …) and `worker/.dev.vars` — never in git. `monitor-private/` is gitignored.
- Stage history: `pipeline.js` diffs each night's Job Database index against the last and writes changes to `stage_events`; `/api/jobindex?needs=fit|changed_since=YYYY-MM-DD` and `/api/export` (SOURCING_KEY). Tests: `node --test worker/test/pipeline.test.mjs`. Staging: `npx wrangler deploy --env staging` (worker `startup-intel-staging`, own D1, copy "Job Database (staging)", no crons; its keys in gitignored `worker/.dev.vars.staging`). Design: job-search `pipeline/design-2026-12-06.md`.
- Routine status: every job-search cloud routine POSTs one line per run to `/api/status` (counts only, known names in `ROUTINES` in `index.js`); the "Morning digest" routine reads it.
- Company sourcing: cloud routine "Company sourcing" (prompt `job-search/routines/company-sourcing.md`) adds Suggested rows to the Job Database; `monitor.js` HOLD statuses, approvals and the watchlist → Job Database link.
- Related: skill `~/.claude/skills/add-job-company`, cloud routine "Morning digest" (`job-search/routines/morning-digest.md`) emails the brief.
- Branches: `wip/prepare-to-apply` (snapshot of in-progress work), `archive/desktop-draft-2026-08` (old draft copy, reference only).
