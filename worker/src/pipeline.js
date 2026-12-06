/* ============================================================
   pipeline.js — stage history and work lists over the job index
   ------------------------------------------------------------
   Each night the monitor's sync reads every Job Database row and
   stores a compact index (meta 'jobindex', sourcing.js). Before the
   new index replaces the old one, diffIndex() compares the two and
   records every change to a tracked field in stage_events. Notion
   keeps no property history the API can read, so this is the only
   record of when a role moved to Applied, Interviewing and so on.

   Private, like monitor.js: read only through the keyed
   /api/jobindex and /api/export routes.

   Design: job-search/pipeline/design-2026-12-06.md
   ============================================================ */

const all = async (env, sql, ...b) => (await env.DB.prepare(sql).bind(...b).all()).results || [];

/* Fields whose changes are recorded. 'row' records a row appearing
   (created) or disappearing (removed) from the database. */
export const TRACKED = ['myStatus', 'myReason', 'fit', 'roleStatus', 'resumeStatus'];

/* If tonight's read has far fewer rows than last night's, the read
   was probably incomplete: record changes but no removals. */
const MIN_SHARE_FOR_REMOVALS = 0.8;

let schemaReady = false;
export async function ensurePipelineSchema(env) {
  if (schemaReady) return;
  await env.DB.batch([
    `CREATE TABLE IF NOT EXISTS stage_events (
       id          INTEGER PRIMARY KEY AUTOINCREMENT,
       page_id     TEXT NOT NULL,
       name        TEXT,
       field       TEXT NOT NULL,
       from_value  TEXT,
       to_value    TEXT,
       observed_at INTEGER NOT NULL,
       prev_at     INTEGER,
       observed_on TEXT NOT NULL,
       UNIQUE (page_id, field, to_value, observed_on))`,
    `CREATE INDEX IF NOT EXISTS idx_stage_events_on ON stage_events(observed_on)`,
    `CREATE INDEX IF NOT EXISTS idx_stage_events_page ON stage_events(page_id)`,
  ].map(s => env.DB.prepare(s)));
  schemaReady = true;
}

const norm = v => (v === undefined || v === '' ? null : v);

/** Changes between two index snapshots ({at, rows}). Pure: no I/O. */
export function diffIndex(prev, next) {
  if (!prev || prev.partial || !Array.isArray(prev.rows)) return { events: [], skipped: 'no previous full index' };
  const at = next.at, prevAt = prev.at || null;
  const day = new Date(at).toISOString().slice(0, 10);
  const before = new Map(prev.rows.map(r => [r.pageId, r]));
  const after = new Map(next.rows.map(r => [r.pageId, r]));
  const ev = (r, field, from, to) => ({ pageId: r.pageId, name: r.name || null, field, from: norm(from), to: norm(to), at, prevAt, day });
  const events = [];
  for (const [id, r] of after) {
    const o = before.get(id);
    if (!o) { events.push(ev(r, 'row', null, 'created')); continue; }
    for (const f of TRACKED) {
      // Rows stored before a field was added to the index have no key
      // for it: that is "not known yet", not a change to empty.
      if (!(f in o)) continue;
      if (norm(o[f]) !== norm(r[f])) events.push(ev(r, f, o[f], r[f]));
    }
  }
  const removals = next.rows.length >= prev.rows.length * MIN_SHARE_FOR_REMOVALS;
  if (removals) for (const [id, o] of before) if (!after.has(id)) events.push(ev(o, 'row', 'present', 'removed'));
  return { events, skipped: removals ? null : `read had ${next.rows.length} rows against ${prev.rows.length}; removals not recorded` };
}

/** Writes the diff's events; a rerun on the same day adds nothing. */
export async function recordEvents(env, events) {
  if (!events.length) return 0;
  await ensurePipelineSchema(env);
  const stmts = events.map(e => env.DB.prepare(
    `INSERT OR IGNORE INTO stage_events (page_id,name,field,from_value,to_value,observed_at,prev_at,observed_on) VALUES (?,?,?,?,?,?,?,?)`
  ).bind(e.pageId, e.name, e.field, e.from, e.to, e.at, e.prevAt, e.day));
  let n = 0;
  for (let i = 0; i < stmts.length; i += 50) for (const r of await env.DB.batch(stmts.slice(i, i + 50))) n += r.meta?.changes || 0;
  return n;
}

export const isRoleRow = r => (r.name || '').includes(' @ ');

/** Open role rows with no Fit yet: fit scoring's whole work list. */
export const needsFit = rows => rows.filter(r => isRoleRow(r) && r.roleStatus === 'Open' && !r.fit && r.newRoleDate);

/** Events since a date (YYYY-MM-DD, inclusive), oldest first. */
export async function eventsSince(env, since) {
  await ensurePipelineSchema(env);
  return all(env, `SELECT page_id pageId, name, field, from_value "from", to_value "to", observed_on day, observed_at at, prev_at prevAt
                   FROM stage_events WHERE observed_on >= ? ORDER BY observed_at, id`, since);
}

/** /api/jobindex query options: ?needs=fit, ?changed_since=YYYY-MM-DD[&fields=a,b]. */
export async function jobIndexView(env, idx, url) {
  const needs = url.searchParams.get('needs');
  const since = url.searchParams.get('changed_since');
  let rows = idx.rows, events;
  if (needs === 'fit') rows = needsFit(rows);
  else if (needs) return { error: 'needs must be fit' };
  if (since) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) return { error: 'changed_since must be YYYY-MM-DD' };
    events = await eventsSince(env, since);
    const changed = new Set(events.map(e => e.pageId));
    rows = rows.filter(r => changed.has(r.pageId));
  }
  const fields = (url.searchParams.get('fields') || '').split(',').map(s => s.trim()).filter(Boolean);
  if (fields.length) rows = rows.map(r => Object.fromEntries(['pageId', ...fields].filter(f => f in r).map(f => [f, r[f]])));
  return { at: idx.at, partial: !!idx.partial, count: rows.length, rows, ...(events ? { events } : {}) };
}

/** Everything the nightly Git snapshot needs, in one call. */
export async function exportAll(env, idx) {
  await ensurePipelineSchema(env);
  const events = await all(env, `SELECT page_id pageId, name, field, from_value "from", to_value "to", observed_on day, observed_at at, prev_at prevAt
                                 FROM stage_events ORDER BY observed_at, id`);
  return { at: idx.at, partial: !!idx.partial, counts: { rows: idx.rows.length, events: events.length }, rows: idx.rows, events };
}

/* Notion filters for live reads (/api/jobindex?live=1). A live read
   asks Notion now, so it sees rows written after the nightly sync
   (role sourcing at 10:35, the careers check at 10:45). */
export function liveFilter(url) {
  if (url.searchParams.get('needs') === 'fit') return { and: [
    { property: 'Role Status', select: { equals: 'Open' } },
    { property: 'Fit', select: { is_empty: true } },
    { property: 'New Role Date', date: { is_not_empty: true } },
  ] };
  if (url.searchParams.get('decided') === '1') return { property: 'My Status', select: { is_not_empty: true } };
  return null;
}
