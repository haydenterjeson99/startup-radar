/* ============================================================
   sourcing.js — role sourcing beyond the Job Database companies
   ------------------------------------------------------------
   The "Role sourcing" cloud routine (job-search/routines/
   role-sourcing.md) finds boards of companies that have no row in
   the Job Database and posts the list here. Each night the worker
   reads those boards, applies the monitor's title and location
   filter, drops old, low-pay and already-known roles, and keeps the
   rest as candidates. The routine then judges the candidates and
   approves a few; approved roles are written to the Job Database.

   Private, like monitor.js: tables are prefixed sourcing_ and are
   read only through the keyed /api/sourcing/* and /api/jobindex
   routes (X-Radar-Key or the SOURCING_KEY bearer token).

   Nightly stages (see index.js), one per cron firing:
     07:00–08:20  seventeen read slices, 40 requests each: one per
                  Greenhouse/Lever/Ashby board, one per (Getro board,
                  search term)
     08:25        close rows this flow made whose posting came down,
                  and adopt older routine-made rows (page body check)
   ============================================================ */

import { notion, put, textToBlocks, pageText } from './notion.js';
import { fetchJobs, htmlToText, annual } from './watchlist.js';
import { judge, roleKey } from './monitor.js';
import { diffIndex, recordEvents } from './pipeline.js';

const DAY = 24 * 3600 * 1000;
export const PER_SLICE = 40;
export const SLICES = 17;
const BUDGET = 45;
const MAX_AGE_DAYS = 90;
const PAY_FLOOR = 100000;
export const GETRO_TERMS = ['revenue', 'revops', 'sales operations', 'GTM', 'business operations', 'bizops', 'operations',
  'CRM', 'HubSpot', 'Salesforce', 'commercial', 'chief of staff', 'strategy'];
const ATS = new Set(['greenhouse', 'lever', 'ashby', 'getro']);
/* Company rows in these statuses: the monitor reads the board, or Hayden passed. */
const SKIP_STATUS = new Set(['Watching', 'Match found', 'Not interested']);
const BROWSER_UA = { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36' };

const all = async (env, sql, ...b) => (await env.DB.prepare(sql).bind(...b).all()).results || [];
async function batch(env, stmts) { for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50)); }
const pacificToday = () => new Date(Date.now() - 8 * 3600 * 1000).toISOString().slice(0, 10);
const runDate = () => new Date().toISOString().slice(0, 10);   // UTC; every slice of a night runs 07:00–08:25 UTC

/* ---------- normalising ---------- */

/** URL without query, hash or trailing slash; host lowercased, no www. */
export function normUrl(u) {
  const s = String(u || '').trim().split(/[?#]/)[0].replace(/\/+$/, '');
  try { const x = new URL(s); return `${x.protocol}//${x.host.toLowerCase().replace(/^www\./, '')}${x.pathname.replace(/\/+$/, '')}`; }
  catch { return s; }
}
const cmpUrl = u => normUrl(u).toLowerCase();
export const normName = s => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();

export function boardUrl(ats, slug) {
  if (ats === 'greenhouse') return `https://job-boards.greenhouse.io/${slug}`;
  if (ats === 'lever') return `https://jobs.lever.co/${slug}`;
  if (ats === 'ashby') return `https://jobs.ashbyhq.com/${slug}`;
  return `https://${slug}`;
}

/** Posting URL to store: Greenhouse on its canonical host, otherwise without query. */
function postingUrl(ats, slug, p) {
  if (ats === 'greenhouse' && p.postingId) return `https://job-boards.greenhouse.io/${slug}/jobs/${p.postingId}`;
  return normUrl(p.url);
}

/** A stated pay range in the posting text: "$120,000 - $150,000" or "$120K–$150K".
    Only five- and six-figure amounts, so "$1M-$3M deals" never reads as pay. */
export function payFromText(text) {
  const amt = String.raw`\$\s?(\d{2,3}(?:,\d{3})(?:\.\d{2})?|\d{2,3}(?:\.\d+)?\s?[kK])`;
  const re = new RegExp(`${amt}\\s*(?:-|–|—|to)\\s*(?:USD\\s*)?${amt}`);
  const m = String(text || '').match(re);
  if (!m) return null;
  const val = s => /k$/i.test(s.trim()) ? parseFloat(s) * 1000 : +s.replace(/,/g, '');
  const around = text.slice(Math.max(0, m.index - 200), m.index + m[0].length + 200);
  return annual(val(m[1]), val(m[2]), 'USD', /\bOTE\b|on[- ]target/i.test(around) ? 'OTE' : 'Base');
}

/* ---------- schema ---------- */

let schemaReady = false;
export async function ensureSourcingSchema(env) {
  if (schemaReady) return;
  await env.DB.batch([
    `CREATE TABLE IF NOT EXISTS sourcing_boards (
       ats TEXT NOT NULL, slug TEXT NOT NULL, company TEXT NOT NULL, added TEXT, origin TEXT,
       misses INTEGER DEFAULT 0, last_ok TEXT, last_fail TEXT, last_count INTEGER, updated_at INTEGER,
       PRIMARY KEY (ats, slug))`,
    `CREATE TABLE IF NOT EXISTS sourcing_candidates (
       key TEXT PRIMARY KEY, url TEXT NOT NULL, title TEXT NOT NULL, company TEXT NOT NULL, listed_as TEXT,
       ats TEXT NOT NULL, slug TEXT NOT NULL, location TEXT, remote INTEGER DEFAULT 0, work_loc TEXT, level TEXT,
       comp_min INTEGER, comp_max INTEGER, comp_basis TEXT, comp_from TEXT, posted TEXT, excerpt TEXT, text TEXT,
       first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'new',
       page_id TEXT, decided_at INTEGER)`,
    `CREATE INDEX IF NOT EXISTS idx_sourcing_cand_seen ON sourcing_candidates(status, first_seen)`,
    `CREATE TABLE IF NOT EXISTS sourcing_roles (
       page_id TEXT PRIMARY KEY, key TEXT, url TEXT, board TEXT, name TEXT, ours INTEGER NOT NULL DEFAULT 1,
       status TEXT, created TEXT, last_seen TEXT, missed INTEGER DEFAULT 0, closed_at TEXT)`,
    `CREATE INDEX IF NOT EXISTS idx_sourcing_roles_key ON sourcing_roles(key)`,
  ].map(s => env.DB.prepare(s)));
  schemaReady = true;
}

/* ============================================================
   Job index: every Job Database row, copied nightly by the
   monitor's sync (stageSync stores it in meta 'jobindex').
   ============================================================ */

export const jobIndexRow = r => ({
  name: r.name, url: r.url || null, roleStatus: r.roleStatus || null, myStatus: r.myStatus || null,
  company: r.company || null, monitorStatus: r.monitorStatus || null, pageId: r.pageId,
  // Added 2026-12-06 for stage history and routine work lists (pipeline.js).
  fit: r.fit || null, myReason: r.myReason || null, resumeStatus: r.resumeStatus || null,
  newRoleDate: r.newRoleDate || null, lastEdited: r.lastEdited || null,
  titleFilter: r.titleFilter || null,
});

/** Replaces the stored index. Changes since the last one go to
    stage_events first (pipeline.js); returns what was recorded. */
export async function storeJobIndex(env, rows) {
  const next = { at: Date.now(), rows: rows.map(jobIndexRow) };
  const v = await env.DB.prepare(`SELECT value FROM meta WHERE key='jobindex'`).first();
  let prev = null; try { prev = v ? JSON.parse(v.value) : null; } catch { /* no usable previous index */ }
  const { events, skipped } = diffIndex(prev, next);
  const recorded = await recordEvents(env, events);
  await env.DB.prepare(`INSERT INTO meta (key,value) VALUES ('jobindex',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
    .bind(JSON.stringify(next)).run();
  return { changes: events.length, recorded, skipped };
}

/** The stored index plus rows role sourcing created since it was taken. */
export async function jobIndex(env) {
  await ensureSourcingSchema(env);
  const v = await env.DB.prepare(`SELECT value FROM meta WHERE key='jobindex'`).first();
  let idx = null; try { idx = v ? JSON.parse(v.value) : null; } catch { /* rebuilt below */ }
  if (!idx) {
    // Before the first sync that stores it: what the monitor tables know.
    const cos = await all(env, 'SELECT page_id, name, status, careers FROM monitor_companies');
    const roles = await all(env, `SELECT r.page_id, r.title, r.url, r.status, c.name company FROM monitor_roles r
                                  LEFT JOIN monitor_companies c ON c.page_id = r.company_id WHERE r.page_id IS NOT NULL AND r.gone = 0`);
    idx = { at: null, partial: true, rows: [
      ...cos.map(c => ({ name: c.name, url: c.careers, roleStatus: null, myStatus: null, company: null, monitorStatus: c.status, pageId: c.page_id })),
      ...roles.map(r => ({ name: r.company ? `${r.title} @ ${r.company}` : r.title, url: r.url, roleStatus: r.status, myStatus: null, company: r.company, monitorStatus: null, pageId: r.page_id })),
    ] };
  }
  const have = new Set(idx.rows.map(r => r.pageId));
  for (const s of await all(env, 'SELECT page_id, url, name, status FROM sourcing_roles WHERE ours = 1')) {
    if (!have.has(s.page_id)) idx.rows.push({ name: s.name, url: s.url, roleStatus: s.status, myStatus: null, company: (s.name || '').split(' @ ').pop(), monitorStatus: null, pageId: s.page_id });
  }
  return idx;
}

/** Sets the nightly read and the approve step dedupe against. */
async function knownSets(env) {
  const idx = await jobIndex(env);
  const urls = new Set(), keys = new Set(), names = new Set(), skipCompanies = new Set();
  const addUrl = u => { if (!u) return; urls.add(cmpUrl(u)); keys.add(roleKey(normUrl(u))); };
  for (const r of idx.rows) {
    const isRole = / @ /.test(r.name || '');
    if (isRole) { addUrl(r.url); names.add(normName(r.name)); }
    else if (SKIP_STATUS.has(r.monitorStatus)) skipCompanies.add(normName(r.name));
  }
  for (const m of await all(env, 'SELECT key, url FROM monitor_roles')) { keys.add(m.key); addUrl(m.url); }
  const boardsWatched = new Set((await all(env, `SELECT ats, slug FROM monitor_companies WHERE status IN ('Watching','Match found') AND ats IS NOT NULL`))
    .map(c => `${c.ats}:${String(c.slug).toLowerCase()}`));
  return { urls, keys, names, skipCompanies, boardsWatched, indexAt: idx.at };
}
const isKnown = (k, url, name) => k.urls.has(cmpUrl(url)) || k.keys.has(roleKey(normUrl(url))) || k.names.has(normName(name));

/* ============================================================
   Boards: the routine posts the full list
   ============================================================ */

export async function putBoards(env, body) {
  await ensureSourcingSchema(env);
  const list = Array.isArray(body?.boards) ? body.boards : null;
  if (!list) return { error: 'body must be {"boards":[{company, ats, slug, added, from, misses?}]}' };
  const bad = [], seen = new Map();
  for (const b of list) {
    const ats = String(b?.ats || '').toLowerCase().trim();
    let slug = String(b?.slug || '').trim();
    if (ats === 'getro') slug = slug.replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase();
    if (!ATS.has(ats) || !slug || !b.company) { bad.push(b?.company || b?.slug || '(blank)'); continue; }
    seen.set(`${ats}:${slug}`, { ats, slug, company: String(b.company).slice(0, 120), added: b.added || null, origin: String(b.from || '').slice(0, 200), misses: +b.misses || 0 });
  }
  const now = Date.now();
  const existing = await all(env, 'SELECT ats, slug FROM sourcing_boards');
  const stmts = [...seen.values()].map(b => env.DB.prepare(
    `INSERT INTO sourcing_boards (ats,slug,company,added,origin,misses,updated_at) VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(ats,slug) DO UPDATE SET company=excluded.company, added=excluded.added, origin=excluded.origin,
       misses=MAX(sourcing_boards.misses, excluded.misses), updated_at=excluded.updated_at`
  ).bind(b.ats, b.slug, b.company, b.added, b.origin, b.misses, now));
  // The posted list is the whole list: boards it no longer has are removed.
  const gone = existing.filter(e => !seen.has(`${e.ats}:${e.slug}`));
  for (const g of gone) stmts.push(env.DB.prepare('DELETE FROM sourcing_boards WHERE ats=? AND slug=?').bind(g.ats, g.slug));
  await batch(env, stmts);
  return { ok: true, boards: seen.size, removed: gone.length, rejected: bad };
}

export async function listBoards(env) {
  await ensureSourcingSchema(env);
  return { boards: await all(env, `SELECT company, ats, slug, added, origin AS "from", misses, last_ok AS lastOk, last_count AS lastCount
                                   FROM sourcing_boards ORDER BY ats, company`) };
}

/* ============================================================
   Nightly read
   ============================================================ */

/** Work units in a stable order: one per light board, one per (Getro board, term). */
async function units(env, known) {
  const boards = await all(env, `SELECT * FROM sourcing_boards WHERE misses < 3 ORDER BY ats = 'getro', ats, slug`);
  const out = [], skipped = [];
  for (const b of boards) {
    if (b.ats !== 'getro' && (known.skipCompanies.has(normName(b.company)) || known.boardsWatched.has(`${b.ats}:${b.slug.toLowerCase()}`))) { skipped.push(b.company); continue; }
    if (b.ats === 'getro') GETRO_TERMS.forEach((term, i) => out.push({ b, term, first: i === 0 }));
    else out.push({ b, first: true });
  }
  // Rotate focused queries through spare request slots after all standard reads.
  const networks = boards.filter(b => b.ats === 'getro');
  const terms = ['channel operations', 'partner operations', 'capture operations', 'pursuit',
    'proposal enablement', 'GTM program', 'sales productivity', 'business development operations',
    'sales planning', 'sales operations business partner'];
  const total = terms.length * networks.length;
  const count = Math.min(total, Math.max(0, SLICES * PER_SLICE - out.length));
  const day = Math.floor(Date.now() / DAY);
  for (let i = 0; i < count; i++) {
    const slot = (day * count + i) % total;
    out.push({ b: networks[slot % networks.length], term: terms[Math.floor(slot / networks.length)], first: false });
  }
  out.skipped = skipped;
  out.boardCount = boards.length - skipped.length;
  return out;
}

/** One Getro network search: roles from the page's __NEXT_DATA__. */
export async function getroSearch(host, term) {
  const r = await fetch(`https://${host}/jobs?q=${encodeURIComponent(term)}`, { headers: BROWSER_UA });
  if (!r.ok) throw new Error(`getro ${host} ${r.status}`);
  const h = await r.text();
  const i = h.indexOf('<script id="__NEXT_DATA__"');
  if (i < 0) throw new Error(`getro ${host} no __NEXT_DATA__`);
  const s = h.indexOf('>', i) + 1, e = h.indexOf('</script>', s);
  const d = JSON.parse(h.slice(s, e));
  const found = d?.props?.pageProps?.initialState?.jobs?.found || [];
  return found.map(j => ({
    id: `gt:${j.id}`, title: j.title || '', company: j.organization?.name || '', location: (j.locations || []).join('; '),
    remote: j.workMode === 'remote', postedAt: (+j.createdAt || 0) * 1000, url: j.url || '',
    comp: j.compensationPeriod === 'year' && j.compensationCurrency === 'USD'
      ? annual((+j.compensationAmountMinCents || 0) / 100, (+j.compensationAmountMaxCents || 0) / 100, 'USD', 'Base') : null,
  }));
}

/** Read one slice. dryRun: no D1 writes; returns the survivors. */
export async function sourcingSlice(env, slice, { dryRun = false } = {}) {
  await ensureSourcingSchema(env);
  const run = runDate(), now = Date.now();
  const known = await knownSets(env);
  const work = await units(env, known);
  const mine = work.slice(slice * PER_SLICE, (slice + 1) * PER_SLICE);
  const results = await Promise.allSettled(mine.map(u => u.b.ats === 'getro'
    ? getroSearch(u.b.slug, u.term)
    : fetchJobs(u.b.ats, u.b.slug, { details: true })));

  const openOurs = new Map((await all(env, `SELECT page_id, key FROM sourcing_roles WHERE ours = 1 AND status = 'Open'`)).map(r => [r.key, r.page_id]));
  const prior = new Map((await all(env, 'SELECT key, status FROM sourcing_candidates')).map(r => [r.key, r.status]));
  const out = { slice, units: mine.length, totalUnits: work.length, boards: 0, postings: 0, passed: 0, old: 0, lowPay: 0, known: 0, skippedCompany: 0, fresh: 0, seenAgain: 0, failed: [], candidates: [] };
  const stmts = [], done = new Set();
  const cutoff = Math.floor(now / DAY) * DAY - MAX_AGE_DAYS * DAY;

  for (let i = 0; i < mine.length; i++) {
    const u = mine[i], b = u.b, r = results[i];
    if (r.status !== 'fulfilled') {
      const msg = String(r.reason?.message || r.reason).slice(0, 160);
      out.failed.push(`${b.ats}:${b.slug}${u.term ? ` (${u.term})` : ''}: ${msg}`);
      const is404 = / 404$/.test(msg);
      if (!dryRun) stmts.push(env.DB.prepare(`UPDATE sourcing_boards SET last_fail=?, misses=misses+? WHERE ats=? AND slug=?`).bind(run, is404 && u.first ? 1 : 0, b.ats, b.slug));
      continue;
    }
    const posts = r.value;
    if (u.first) out.boards++;
    out.postings += posts.length;
    if (!dryRun) stmts.push(b.ats === 'getro'
      ? env.DB.prepare(`UPDATE sourcing_boards SET last_ok=?, misses=0, last_count=CASE WHEN last_ok=? THEN COALESCE(last_count,0)+? ELSE ? END WHERE ats=? AND slug=?`).bind(run, run, posts.length, posts.length, b.ats, b.slug)
      : env.DB.prepare(`UPDATE sourcing_boards SET last_ok=?, misses=0, last_count=? WHERE ats=? AND slug=?`).bind(run, posts.length, b.ats, b.slug));

    for (const p of posts) {
      const url = b.ats === 'getro' ? normUrl(p.url) : postingUrl(b.ats, b.slug, p);
      if (!url) continue;
      const key = roleKey(url);
      if (openOurs.has(key) && !dryRun) stmts.push(env.DB.prepare('UPDATE sourcing_roles SET last_seen=?, missed=0 WHERE page_id=?').bind(run, openOurs.get(key)));
      if (done.has(key)) continue;
      const j = judge(p);
      if (!j.keep) continue;
      done.add(key);
      out.passed++;
      const company = b.ats === 'getro' ? (p.company || b.company) : b.company;
      if (b.ats === 'getro' && known.skipCompanies.has(normName(company))) { out.skippedCompany++; continue; }
      if (p.postedAt && p.postedAt < cutoff) { out.old++; continue; }
      const comp = p.comp || null;
      const textPay = comp ? null : payFromText(p.text);
      const pay = comp || textPay;
      if (pay && pay.max < PAY_FLOOR) { out.lowPay++; continue; }
      const title = p.title.trim();
      if (isKnown(known, url, `${title} @ ${company}`)) { out.known++; continue; }
      if (prior.has(key)) {
        out.seenAgain++;
        if (!dryRun) stmts.push(env.DB.prepare('UPDATE sourcing_candidates SET last_seen=? WHERE key=?').bind(run, key));
        continue;
      }
      out.fresh++;
      const text = (p.text || '').trim();
      const c = {
        key, url, title, company, listedAs: b.ats === 'getro' ? p.company || null : null, ats: b.ats, slug: b.slug,
        location: p.location || '', remote: !!p.remote, workLoc: j.workLoc, level: j.level,
        comp: pay, compFrom: comp ? 'board' : textPay ? 'text' : null,
        posted: p.postedAt ? new Date(p.postedAt).toISOString().slice(0, 10) : null,
        excerpt: text.replace(/\s+/g, ' ').slice(0, 600),
      };
      out.candidates.push(c);
      prior.set(key, 'new');
      if (!dryRun) stmts.push(env.DB.prepare(
        `INSERT INTO sourcing_candidates (key,url,title,company,listed_as,ats,slug,location,remote,work_loc,level,comp_min,comp_max,comp_basis,comp_from,posted,excerpt,text,first_seen,last_seen,status)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'new') ON CONFLICT(key) DO UPDATE SET last_seen=excluded.last_seen`
      ).bind(key, url, title, company, c.listedAs, b.ats, b.slug, c.location, c.remote ? 1 : 0, c.workLoc, c.level,
        pay?.min ?? null, pay?.max ?? null, pay?.basis ?? null, c.compFrom, c.posted, c.excerpt, text.slice(0, 60000), run, run));
    }
  }
  if (!dryRun) await batch(env, stmts);
  out.skippedBoards = work.skipped.length;
  out.boardCount = work.boardCount;
  return out;
}

/* ============================================================
   Close rows that came down; adopt older routine-made rows
   ============================================================ */

const FOUND_RE = /^Found (\d{4}-\d{2}-\d{2}) by role sourcing on (\S+?)\.?(?:\s|$)/;

/** Which sourcing board a row belongs to, from its posting URL or the "on <board URL>" in its body. */
function boardOf(url, onUrl) {
  const pick = s => {
    let m;
    if ((m = String(s || '').match(/(?:boards|job-boards)(?:-api)?\.greenhouse\.io\/(?:v1\/boards\/)?([A-Za-z0-9_-]+)/))) return `greenhouse:${m[1]}`;
    if ((m = String(s || '').match(/jobs\.lever\.co\/([A-Za-z0-9_.-]+)/)) || (m = String(s || '').match(/api\.lever\.co\/v0\/postings\/([A-Za-z0-9_.-]+)/))) return `lever:${m[1]}`;
    if ((m = String(s || '').match(/jobs\.ashbyhq\.com\/([A-Za-z0-9_.%-]+)/)) || (m = String(s || '').match(/job-board\/([A-Za-z0-9_.%-]+)/))) return `ashby:${decodeURIComponent(m[1])}`;
    return null;
  };
  const viaBody = pick(onUrl);
  if (viaBody) return viaBody;
  if (onUrl) { try { return `getro:${new URL(onUrl).host.toLowerCase()}`; } catch { /* fall through */ } }
  return pick(url);
}

export async function sourcingClose(env, { dryRun = false, adoptMax = 15 } = {}) {
  await ensureSourcingSchema(env);
  const run = runDate();
  const budget = { left: BUDGET };
  const out = { adopted: 0, notOurs: 0, closed: 0, kept: 0, checkedUrls: 0, failed: [] };
  const stmts = [];

  // 1. Rows the old routine made before this flow existed: read each
  //    unknown Open role row's body once and remember the answer.
  const idx = await jobIndex(env);
  const tracked = new Set((await all(env, 'SELECT page_id FROM sourcing_roles')).map(r => r.page_id));
  const monitorMade = new Set((await all(env, 'SELECT page_id FROM monitor_roles WHERE clipped = 0 AND page_id IS NOT NULL')).map(r => r.page_id));
  const unknown = idx.rows.filter(r => / @ /.test(r.name || '') && r.roleStatus === 'Open' && r.url && !tracked.has(r.pageId) && !monitorMade.has(r.pageId));
  out.unknownLeft = unknown.length;
  if (env.NOTION_TOKEN && !idx.partial) for (const r of unknown.slice(0, adoptMax)) {
    if (budget.left < 20) break;
    let body = '';
    try { body = await pageText(env, r.pageId, budget); } catch (e) { out.failed.push(`read ${e.message}`); continue; }
    const m = body.split('\n')[0].match(FOUND_RE);
    const ours = !!m;
    ours ? out.adopted++ : out.notOurs++;
    out.unknownLeft--;
    if (!dryRun) stmts.push(env.DB.prepare(
      `INSERT OR IGNORE INTO sourcing_roles (page_id,key,url,board,name,ours,status,created,last_seen) VALUES (?,?,?,?,?,?,?,?,?)`
    ).bind(r.pageId, roleKey(normUrl(r.url)), normUrl(r.url), ours ? boardOf(r.url, m[2]) : null, r.name, ours ? 1 : 0, 'Open', m?.[1] || null, run));
  }
  if (!dryRun) { await batch(env, stmts); stmts.length = 0; }

  // 2. Close Open rows whose board was read in full tonight and no longer lists them.
  const boards = Object.fromEntries((await all(env, 'SELECT * FROM sourcing_boards')).map(b => [`${b.ats}:${b.slug.toLowerCase()}`, b]));
  const open = await all(env, `SELECT * FROM sourcing_roles WHERE ours = 1 AND status = 'Open'`);
  const statusNow = Object.fromEntries(idx.rows.map(r => [r.pageId, r.roleStatus]));
  for (const o of open) {
    // Closed already (by the monitor, or by hand): only D1 needs to know.
    if (!idx.partial && statusNow[o.page_id] && statusNow[o.page_id] !== 'Open') {
      if (!dryRun) stmts.push(env.DB.prepare(`UPDATE sourcing_roles SET status=? WHERE page_id=?`).bind(statusNow[o.page_id], o.page_id));
      continue;
    }
    const b = boards[(o.board || '').replace(/^(\w+):(.*)$/, (_, a, s) => `${a}:${s.toLowerCase()}`)];
    if (!b || b.last_ok !== run || b.last_fail === run) continue;      // not read in full tonight
    if (o.last_seen === run) continue;                                    // still listed
    let gone = true;
    if (b.ats === 'getro') {
      // Getro searches only show 20 roles a term: the posting must also fail to load.
      if (budget.left < 3) break;
      budget.left--; out.checkedUrls++;
      try { const res = await fetch(o.url, { headers: BROWSER_UA, redirect: 'follow' }); gone = res.status === 404 || res.status === 410; }
      catch { gone = false; }
    } else if (!b.last_count) {
      // An empty board must be empty two nights running.
      const missed = (o.missed || 0) + 1;
      if (!dryRun) stmts.push(env.DB.prepare('UPDATE sourcing_roles SET missed=? WHERE page_id=?').bind(missed, o.page_id));
      gone = missed >= 2;
    }
    if (!gone) { out.kept++; continue; }
    if (dryRun) { out.closed++; continue; }
    if (budget.left < 2) break;
    try {
      await notion(env, 'PATCH', `/pages/${o.page_id}`, { properties: { 'Role Status': put.select('Closed') } }, budget);
      stmts.push(env.DB.prepare(`UPDATE sourcing_roles SET status='Closed', closed_at=? WHERE page_id=?`).bind(run, o.page_id));
      out.closed++;
    } catch (e) { out.failed.push(`close ${e.message}`); }
  }
  if (!dryRun) await batch(env, stmts);
  out.open = open.length - out.closed;
  return out;
}

/* ============================================================
   Candidates and approval (routine-facing)
   ============================================================ */

/** Pending candidates first seen on the latest night (or within ?days=N). */
export async function listCandidates(env, { days = 0 } = {}) {
  await ensureSourcingSchema(env);
  const latest = (await env.DB.prepare('SELECT MAX(first_seen) d FROM sourcing_candidates').first())?.d;
  if (!latest) return { night: null, candidates: [] };
  const since = days > 0 ? new Date(Date.parse(latest) - (days - 1) * DAY).toISOString().slice(0, 10) : latest;
  const rows = await all(env, `SELECT * FROM sourcing_candidates WHERE status='new' AND first_seen >= ? ORDER BY company, title`, since);
  return {
    night: latest, since, count: rows.length,
    candidates: rows.map(c => ({
      title: c.title, company: c.company, ...(c.listed_as ? { listedAs: c.listed_as } : {}),
      board: boardUrl(c.ats, c.slug), location: c.location, remote: !!c.remote, workLoc: c.work_loc, level: c.level,
      compMin: c.comp_min, compMax: c.comp_max, compBasis: c.comp_basis, ...(c.comp_from === 'text' ? { compFrom: 'text' } : {}),
      posted: c.posted, firstSeen: c.first_seen, url: c.url, excerpt: c.excerpt,
    })),
  };
}

async function greenhousePay(slug, id) {
  const r = await fetch(`https://boards-api.greenhouse.io/v1/boards/${slug}/jobs/${id}?pay_transparency=true`);
  if (!r.ok) return null;
  const j = await r.json();
  const rng = (j.pay_input_ranges || []).find(x => x.currency_type === 'USD') || null;
  if (!rng) return null;
  return annual(rng.min_cents / 100, rng.max_cents / 100, 'USD', /\bOTE\b|on[- ]target/i.test(`${rng.title} ${rng.blurb || ''}`) ? 'OTE' : 'Base');
}

const MAX_APPROVE = 12;   // Notion creates per call; the rest come back as deferred

/** {approve: [url | {url, company}], reject: [url], dryRun?} */
export async function approve(env, body) {
  await ensureSourcingSchema(env);
  const asItem = x => typeof x === 'string' ? { url: x } : { url: x?.url, company: x?.company };
  const ap = (Array.isArray(body?.approve) ? body.approve : []).map(asItem).filter(x => x.url);
  const rj = (Array.isArray(body?.reject) ? body.reject : []).map(x => asItem(x).url).filter(Boolean);
  const dryRun = !!body?.dryRun;
  if (!ap.length && !rj.length) return { error: 'body must be {"approve":[url | {url, company}], "reject":[url]}' };
  if (ap.length && !dryRun && (!env.NOTION_TOKEN || !env.JOB_DS_ID)) return { error: 'NOTION_TOKEN or JOB_DS_ID is not set on the worker' };

  const cands = await all(env, 'SELECT * FROM sourcing_candidates');
  const byUrl = new Map(cands.map(c => [cmpUrl(c.url), c]));
  const byKey = new Map(cands.map(c => [c.key, c]));
  const find = u => byUrl.get(cmpUrl(u)) || byKey.get(roleKey(normUrl(u)));
  const now = Date.now(), day = pacificToday();
  const out = { created: [], rejected: 0, notFound: [], skipped: [], deferred: [], failed: [] };
  const stmts = [];

  for (const u of rj) {
    const c = find(u);
    if (!c) { out.notFound.push(u); continue; }
    if (c.status === 'new') { stmts.push(env.DB.prepare(`UPDATE sourcing_candidates SET status='rejected', decided_at=? WHERE key=?`).bind(now, c.key)); out.rejected++; }
  }

  const known = ap.length ? await knownSets(env) : null;
  const budget = { left: BUDGET };
  for (const a of ap) {
    const c = find(a.url);
    if (!c) { out.notFound.push(a.url); continue; }
    if (c.status === 'approved') { out.skipped.push({ url: c.url, why: 'already approved', page: c.page_id ? pageLink(c.page_id) : null }); continue; }
    const company = String(a.company || c.company).replace(/ @ /g, ' ').trim();
    const name = `${c.title} @ ${company}`;
    if (isKnown(known, c.url, name)) {
      out.skipped.push({ url: c.url, why: 'already in the Job Database' });
      stmts.push(env.DB.prepare(`UPDATE sourcing_candidates SET status='rejected', decided_at=? WHERE key=?`).bind(now, c.key));
      continue;
    }
    if (out.created.length >= MAX_APPROVE || budget.left < 6) { out.deferred.push(c.url); continue; }

    let comp = c.comp_min ? { min: c.comp_min, max: c.comp_max, basis: c.comp_basis } : null;
    let text = c.text || '';
    const gh = c.url.match(/greenhouse\.io\/([^/]+)\/jobs\/(\d+)/);
    if (gh && c.comp_from !== 'board' && !dryRun) { budget.left--; comp = (await greenhousePay(gh[1], gh[2]).catch(() => null)) || comp; }
    if (!text && !dryRun) {
      budget.left--;
      text = await fetch(c.url, { headers: BROWSER_UA, redirect: 'follow' }).then(r => r.ok ? r.text() : '').then(h => pageBodyText(h)).catch(() => '');
    }
    const host = c.ats === 'getro' ? c.slug : null;
    const lines = [`Found ${day} by role sourcing on ${boardUrl(c.ats, c.slug)}.`];
    if (host && c.listed_as && normName(c.listed_as) !== normName(company)) lines.push(`Listed as ${c.listed_as} on ${host}.`);
    lines.push(text || 'Posting text was not available from the job board.');
    const url = normUrl(c.url);
    const props = {
      Name: put.title(name), URL: put.url(url), 'New Role Date': put.date(day),
      Level: put.select(c.level), 'Work Location': put.select(c.work_loc), 'Role Status': put.select('Open'),
    };
    if (comp) { props['Comp Min'] = put.number(comp.min); props['Comp Max'] = put.number(comp.max); props['Comp Basis'] = put.select(comp.basis); }
    const blocks = textToBlocks(lines.join('\n\n'));
    if (dryRun) { out.created.push({ url, name, page: null, dryRun: true, properties: Object.keys(props), comp, firstLine: lines[0], blocks: blocks.length }); continue; }
    try {
      const page = await notion(env, 'POST', '/pages', {
        parent: { type: 'data_source_id', data_source_id: env.JOB_DS_ID }, properties: props, children: blocks.slice(0, 100),
      }, budget);
      // Record the page at once so a later failure can never duplicate it.
      await env.DB.batch([
        env.DB.prepare(`UPDATE sourcing_candidates SET status='approved', page_id=?, decided_at=? WHERE key=?`).bind(page.id, now, c.key),
        env.DB.prepare(`INSERT OR REPLACE INTO sourcing_roles (page_id,key,url,board,name,ours,status,created,last_seen) VALUES (?,?,?,?,?,1,'Open',?,?)`)
          .bind(page.id, roleKey(url), url, `${c.ats}:${c.slug}`, name, day, runDate()),
      ]);
      known.urls.add(cmpUrl(url)); known.names.add(normName(name));
      for (let i = 100; i < blocks.length && budget.left > 2; i += 100) await notion(env, 'PATCH', `/blocks/${page.id}/children`, { children: blocks.slice(i, i + 100) }, budget).catch(() => {});
      out.created.push({ url, name, page: pageLink(page.id) });
    } catch (e) { out.failed.push({ url, error: e.message.slice(0, 160) }); }
  }
  if (stmts.length) await batch(env, stmts);
  return out;
}

const pageLink = id => `https://www.notion.so/${String(id).replace(/-/g, '')}`;

/** Readable text of a posting page: JSON-LD description when present, else the body. */
function pageBodyText(html) {
  const ld = [...String(html || '').matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)];
  for (const m of ld) {
    try {
      const j = JSON.parse(m[1]);
      const p = [j, ...(Array.isArray(j) ? j : []), ...(j['@graph'] || [])].find(x => x && x['@type'] === 'JobPosting');
      if (p?.description) return htmlToText(p.description).slice(0, 60000);
    } catch { /* next */ }
  }
  const body = String(html || '').replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<nav[\s\S]*?<\/nav>|<header[\s\S]*?<\/header>|<footer[\s\S]*?<\/footer>/gi, '');
  const t = htmlToText(body);
  return t.length > 300 ? t.slice(0, 60000) : '';
}

/* ============================================================
   Stage runner (cron) with one status record per night
   ============================================================ */

export async function runSourcingStage(env, name) {
  const started = Date.now();
  const key = name === 'sourcingClose' ? 'monitor:monitorSourcingClose' : 'monitor:monitorSourcing';
  let rec;
  try {
    if (name === 'sourcingClose') {
      const r = await sourcingClose(env);
      rec = { ok: true, at: started, ms: Date.now() - started, closed: r.closed, adopted: r.adopted, kept: r.kept, open: r.open, unknownLeft: r.unknownLeft, failed: r.failed };
    } else {
      const slice = +name.replace('sourcingRead', '');
      const r = await sourcingSlice(env, slice);
      const prev = slice === 0 ? null : JSON.parse((await env.DB.prepare('SELECT value FROM meta WHERE key=?').bind(key).first())?.value || 'null');
      const p = prev && prev.run === runDate() ? prev : { boards: 0, postings: 0, passed: 0, newRoles: 0, failed: [], slices: 0 };
      rec = {
        ok: true, at: started, run: runDate(), slices: p.slices + 1, totalUnits: r.totalUnits, unread: Math.max(0, r.totalUnits - SLICES * PER_SLICE),
        boards: p.boards + r.boards, boardTotal: r.boardCount, skippedBoards: r.skippedBoards,
        postings: p.postings + r.postings, passed: p.passed + r.passed, newRoles: p.newRoles + r.fresh,
        failed: [...p.failed, ...r.failed].slice(0, 40),
      };
    }
  } catch (e) {
    const prev = JSON.parse((await env.DB.prepare('SELECT value FROM meta WHERE key=?').bind(key).first().catch(() => null))?.value || 'null');
    rec = { ...(prev && prev.run === runDate() ? prev : {}), ok: false, at: started, run: runDate(), error: `${name}: ${e.message}` };
  }
  await env.DB.prepare('INSERT INTO meta (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').bind(key, JSON.stringify(rec)).run();
  return rec;
}
