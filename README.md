# Startup Radar

A news, jobs and funding tracker for startups in three sectors I follow: Earth
observation and geospatial, drones and defense, and climate and risk sensing,
with a Bay Area focus. A Cloudflare Worker reads the sources every night and
writes a short brief of what changed since the day before.

Live site: <https://haydenterjeson99.github.io/startup-radar/>

![The morning brief](docs/brief.png)

## Why I built it

I work in revenue operations, and I'm looking for my next role at a hard-tech
startup. Checking about 30 job boards and a couple dozen trade publications by
hand was slow. The radar does that reading overnight, and the brief shows only
what is new since the last one.

A second, private part of the same worker watches the job boards of every
company in my Notion job database and adds matching roles to it. Claude Code
routines then score each new role against my experience and email me one
digest a day.

I built it with Claude Code. Stack: a Cloudflare Worker on staged crons, D1
(SQLite), the Notion API, public job board APIs (Greenhouse, Lever, Ashby,
Workable, Workday and a few others), and a single `index.html` on GitHub Pages
with no build step.

## Four views

| View | Question it answers | Source |
|---|---|---|
| **Brief** | What's new since the last brief? (never repeats) | built every weekday |
| **Bay Area** | Who is hiring for GTM, raising, in the news, and meeting up? Plus the editable watchlist | nightly |
| **Feed** | What happened on the wire? | nightly, from publisher RSS |
| **Landscape** | What is the structural shape of the current YC batch? | nightly |

## Architecture

```
index.html ── GitHub Pages, no build step
   │
   └── everything ────► startup-intel.haydenmterjeson.workers.dev
                          │
                          ├── cron "*/5 9 * * *", one stage per firing:
                          │     09:00 feeds A    publisher RSS + search
                          │     09:05 feeds B    publisher RSS + search + watchlist names
                          │     09:10 jobs       watchlist job boards (Greenhouse/Lever/Ashby/Workable)
                          │     09:15 events     Luma (SF) + sector calendars
                          │     09:20 yc         YC directory → landscape; brief on weekdays
                          ├── cron "*/5 7" + "*/5 8", role sourcing (src/sourcing.js):
                          │     07:00–08:20      17 read slices, 40 requests each (boards the routine posts)
                          │     08:25            close rows it made whose posting came down
                          ├── cron "*/5 8-10", private job monitor:
                          │     08:30 sync       read the Notion job database
                          │     08:35–09:35      eight board checks, up to 40 one-request boards each (320)
                          │     09:40–09:45      heavy boards: Workday, Gem, Rippling, Dover, Comeet (2 x 12)
                          │     09:50, 10:40     retries: missed stages, then boards that were rate limited (two slots each)
                          │     10:00–10:30      Notion write queue (carries over nightly), again 10:50–10:55
                          │     Title Filter = Experience fit on a company row: every title passes except
                          │     plain non-matches (WIDE_EXCLUDE in monitor.js); fit scoring judges the work
                          └── D1: startup-intel
```

Stages are split because the Workers free plan allows 50 outbound requests per
invocation. Each stage stays under that; `/api/sources` shows what each stage
did last night, including any source that failed.

## Sources

All in `worker/src/sources.js`.

- **Tier 1, publisher feeds** (the backbone): TechCrunch (startups, venture,
  space, climate, robotics), Crunchbase News, SF Standard, GeoConnexion,
  GIM International, Spatial Source, Via Satellite, Payload, SpaceNews,
  Canary Media, Latitude Media, CTVC, Trellis, Construction Dive, Utility Dive,
  DroneLife, sUAS News, DroneXL, The Robot Report, Breaking Defense,
  Defense One, DefenseScoop, Defense News, Insurance Journal, Artemis.
- **Tier 2, keyword search** (safety net): a few tight Google/Bing News
  queries, plus one sweep for every watchlist company name. Labelled
  "via search" on the site and ranked below tier 1 in the brief.
- **Jobs**: each watchlist company's public job board API. Kept: RevOps/GTM
  titles (sales, BD, partnerships, CS, solutions) in the Bay Area or remote-US.
  Interns, accounting, legal and recruiting are excluded.
- **Events**: Luma's public San Francisco listing, filtered to the three
  sectors by title, plus the Defense Tech Luma calendar and GeoMeetup.

## The brief

`worker/src/brief.js`. Built from what is **new**:

1. New GTM roles at watchlist companies (RevOps first)
2. Watchlist companies in the news (max two stories per company)
3. Funding / M&A in the three sectors (Bay Area first)
4. Top sector stories from tier-1 publishers
5. Newly listed Bay Area events
6. YC landscape, only when a share moved ≥1.5pp since it last appeared
7. New YC companies in the three sectors

Every item shown is written to the `sent` table and is never eligible again.
Brief builds only on weekdays (the email only goes Mon–Fri), so Monday's
covers the weekend. A quiet day gives a short brief, not padding. Selection is
fixed rules, nothing is model-written.

`/api/brief/preview` shows what the next brief would contain right now,
without marking anything as sent.

## The watchlist

Seeded from `worker/src/watchlist.js` (31 companies, each job board verified),
then edited from the site's **Bay Area → Watchlist** tab: add a company, star
the ones you're interested in, remove ones you're not. Adding a company with a
careers link auto-detects its job board and reads current roles immediately.

Edits need the passphrase stored on the worker as the `RADAR_KEY` secret; the
site asks for it once and keeps it in that browser.

Names that are ordinary words (Planet, Felt, Kettle, Zipline, Pano, One
Concern) only match when the story also uses sector vocabulary.

## Private job monitor

`worker/src/monitor.js` (with `notion.js`). A separate, private feature that
watches the job boards of every company in a Notion job database and adds
matching roles to it. It shares the worker and the board readers
(`fetchJobs`, `sniffAts`, `classifyLocation`) but nothing else:

- **Not public.** Its data lives only in D1 tables prefixed `monitor_` and is
  read only through `/api/monitor`, which needs `X-Radar-Key`. The site, the
  brief, news matching, `/api/sources` and `/api/refresh` never see it. The
  company list and Notion IDs are never in this repo.
- **Companies** come from the Notion database. A new company row with a
  careers URL has its board (Greenhouse, Lever, Ashby, Workable, Gem,
  Rippling, Workday) detected on the next run. Dover and Comeet boards are
  registered by hand in `monitor_companies` (slug `<name>|<page id>` and
  `<company uid>|<token>`). Other pages (iCIMS, custom) are marked Manual
  check and read daily by the "Careers page check" cloud routine (prompt in
  `job-search/routines/careers-page-check.md`), which adds their roles.
- **Filters.** Title: `ROLE_CORE` plus a few strategy/systems titles, minus
  `ROLE_EXCLUDE` and engineering/product roles (GTM engineer titles kept).
  Location: Bay Area or remote US, plus one other metro at manager level.
- **Rows.** New roles are created with the posting text in the page body and
  structured pay when the board gives it. Dedupe is on the posting id / URL
  without its query string. Roles that leave the board are marked Closed;
  rows are never deleted. Rows added by hand only ever get Closed.
- **Limits.** Each stage stays under the free plan's 50 requests; Notion
  writes are paced, retried on 429, and queued across nights. A board that
  is missing (400 to 404, 410) 3 nights running is switched to a manual check.
  Rate limits, 5xx and timeouts never count; those boards are read again the same night.
- A separate scheduled Claude task scores fit in Notion; the worker never
  writes those fields.
- **Sector.** I set Sector (Geospatial or Hard tech) on company rows.
  The nightly sync copies it to that company's role rows (by company_id, else
  the name after " @ "), and new roles get it when created. A blank company
  Sector never clears a role's. The Notion view "Geospatial & Hard Tech"
  shows open, non-Skip roles with a Sector.
- **Manual run.** To run the whole nightly pipeline now, set a D1 flag:
  `npx wrangler d1 execute startup-intel --remote --command "INSERT INTO meta (key,value) VALUES ('monitor:manual','{\"step\":0}') ON CONFLICT(key) DO UPDATE SET value=excluded.value"`.
  The two-minute cron then runs sync, checkA-E and the Notion writes, one
  stage per firing (about 15 minutes in all; Prepare to Apply waits for
  those firings). Progress is in meta `monitor:manual`. Run "Job fit
  scoring" afterwards to score the new rows.
- **One company list.** Every Radar watchlist company is also a company row
  in the Job Database: adding one on the site creates the row, and the
  nightly sync adds any that are missing (as many as its request budget
  allows, the rest the next night).
- **Company sourcing.** The "Company sourcing" cloud routine (prompt in the
  private `job-search` repo, `routines/company-sourcing.md`) reads
  `/api/watch` suggestions, `/api/bayarea` funding and the web, and adds
  candidates to the Job Database with Monitor Status = Suggested. I set
  Watching (yes) or Not interested (no). The monitor never reads a
  board for, or rewrites the status of, a Suggested or Not interested row.
  On the next sync an approved row has its board detected and joins the
  Radar watchlist (starred, origin `sourcing`); Not interested also
  dismisses the Radar's own suggestion for that company. Following a
  company on the site approves its Suggested row too.

Secrets: `NOTION_TOKEN` (Notion connection) and `JOB_DS_ID` (data source).
`MONITOR_ENABLED` in `wrangler.toml` is `all` or `off`.

## Role sourcing

`worker/src/sourcing.js`. The "Role sourcing" cloud routine (prompt in
`job-search/routines/role-sourcing.md`) finds job boards of companies with no
row in the Job Database and posts the full list here. The worker does the
deterministic part each night, and the routine only judges what survives:

- **Read.** Every Greenhouse, Lever and Ashby board in `sourcing_boards`,
  plus each Getro network board searched for 13 standard terms (revenue, revops,
  sales operations, GTM, business operations, bizops, operations, CRM,
  HubSpot, Salesforce, commercial, chief of staff, strategy). Spare slots rotate through ten focused searches for sales, partner, capture, proposal and GTM roles. Boards whose
  company is Watching, Match found or Not interested in the Job Database are
  skipped, and so is any board the monitor already reads. A 404 adds one to
  the board's `misses`; at 3 the board is no longer read.
- **Filter.** The monitor's `judge` (title filter only, no experience-fit
  wide mode), then: postings older than 90 days, stated pay that tops out
  below $100K (board pay, Getro pay, or a "$X-$Y" range in the text), and
  roles already in the Job Database by URL (no query, `#` or trailing slash)
  or by Name `<Title> @ <Company>`.
- **Candidates** go to `sourcing_candidates` with a 600-character excerpt.
  The routine approves or rejects them; approved roles are written to the
  Job Database (Name, URL, New Role Date, Level, Work Location, Role Status
  Open, Comp when stated) with the body line
  `Found <date> by role sourcing on <board URL>.` It never writes Fit, Fit
  Reason or My Status and never creates company rows.
- **Closing.** At 08:25 rows this flow made are set to Closed when their
  board was read in full and no longer lists them (Getro: the posting URL
  must also return 404 or 410). Older rows the routine made by hand are
  adopted by reading their page body once, up to 15 a night. Rows are never
  deleted.
- **Status.** `monitorSourcing` and `monitorSourcingClose` in `/api/status`.

All `/api/sourcing/*` routes and `/api/jobindex` take
`Authorization: Bearer <SOURCING_KEY>` (the routine's token) or `X-Radar-Key`.

| Route | Request | Response |
|---|---|---|
| `POST /api/sourcing/boards` | `{"boards":[{company, ats, slug, added, from, misses?}]}`, the full list; boards left out are removed | `{ok, boards, removed, rejected}` |
| `GET /api/sourcing/boards` | | `{boards:[{company, ats, slug, added, from, misses, lastOk, lastCount}]}` |
| `GET /api/sourcing/candidates[?days=N]` | | `{night, since, count, candidates:[{title, company, listedAs?, board, location, remote, workLoc, level, compMin, compMax, compBasis, compFrom?, posted, firstSeen, url, excerpt}]}`: pending ones first seen on the latest night (or the last N nights) |
| `POST /api/sourcing/approve` | `{"approve":[url or {url, company}], "reject":[url], "dryRun"?}` | `{created:[{url, name, page}], rejected, notFound, skipped, deferred, failed}`; at most 12 creates a call, the rest come back in `deferred` |
| `GET /api/jobindex` | | `{at, partial, count, rows:[{name, url, roleStatus, myStatus, company, monitorStatus, pageId}]}`, copied from Notion at the 08:30 sync |
| `GET /api/sourcing/run?slice=N\|stage=close[&dry=1]` | | run one stage now (testing) |

## Endpoints

| Route | Returns |
|---|---|
| `GET /api/brief` · `/api/brief.txt` | the latest brief |
| `GET /api/brief/preview` | what the next brief would contain (dry run) |
| `GET /api/bayarea` | watchlist, open roles, funding, mentions, events |
| `GET /api/articles?days=30` | the feed |
| `GET /api/landscape` | YC analysis |
| `GET /api/sources` | last run of every stage, per source |
| `GET/POST/DELETE /api/watchlist` | watchlist (writes need `X-Radar-Key`) |
| `GET /api/refresh?stage=feedsA\|feedsB\|jobs\|events\|yc\|brief` | run a stage now (needs `X-Radar-Key`) |
| `GET /api/monitor?action=status\|companies\|roles\|queue\|dryrun\|stage` | private job monitor (needs `X-Radar-Key`) |
| `GET/POST /api/status` | run status of the job-search cloud routines (POST one line per run, counts only) plus every stage, read by the morning digest |
| `GET /?url=…` | reader fallback; only fetches links already in `articles` |
| `GET /health` | liveness |

## Deploying

```sh
cd worker
npx wrangler d1 execute startup-intel --remote --file=schema.sql   # additive, safe to re-run
npx wrangler secret put RADAR_KEY                                   # once
npx wrangler secret put NOTION_TOKEN                                # once, job monitor
npx wrangler secret put JOB_DS_ID                                   # once, job monitor
npx wrangler secret put SOURCING_KEY                                # once, role sourcing routine token
npx wrangler deploy
```

Local testing: put `RADAR_KEY=anything` in `worker/.dev.vars` (git-ignored),
then `npx wrangler d1 execute startup-intel --local --file=schema.sql` and
`npx wrangler dev --local`.

## Morning email

The "Morning digest" cloud routine (prompt in the private `job-search` repo)
renders `/api/brief` into the daily email and adds nothing of its own, so the
email can't drift from the site.

## Landscape (YC)

Unchanged from v1: `worker/src/yc.js` scrapes YC's rotating Algolia key at
runtime; `taxonomy.js` holds the THEMES / TOOLS / GAPS keyword sets;
`analyze.js` turns batch rosters into the landscape.
