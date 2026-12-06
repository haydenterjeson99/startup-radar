// Tests for stage history and work lists (src/pipeline.js) against an
// in-memory SQLite stand-in for D1. Synthetic rows only.
// Run: node --test worker/test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { diffIndex, needsFit, jobIndexView, exportAll } from '../src/pipeline.js';
import { storeJobIndex, jobIndexRow } from '../src/sourcing.js';

/* Just enough of the D1 API for these modules. */
function fakeD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)`);
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    first: async () => db.prepare(sql).get(...args) ?? null,
    run: async () => { const r = db.prepare(sql).run(...args); return { meta: { changes: Number(r.changes) } }; },
  });
  return { prepare: sql => stmt(sql), batch: async list => Promise.all(list.map(s => s.run())), _db: db };
}

const role = (id, extra = {}) => ({ pageId: id, name: `Revenue Operations Manager @ Example ${id}`, url: `https://example.com/jobs/${id}`,
  roleStatus: 'Open', myStatus: null, company: `Example ${id}`, monitorStatus: null, fit: null, myReason: null,
  resumeStatus: null, newRoleDate: '2026-12-01', lastEdited: '2026-12-01T00:00:00.000Z', ...extra });
const company = id => ({ pageId: id, name: `Example ${id}`, monitorStatus: 'Watching' });
const day = d => Date.parse(`${d}T08:30:00Z`);

test('first index records nothing', () => {
  const r = diffIndex(null, { at: day('2026-12-06'), rows: [role('a')] });
  assert.equal(r.events.length, 0);
});

test('status, fit and new rows become events', () => {
  const prev = { at: day('2026-12-06'), rows: [role('a'), role('b')] };
  const next = { at: day('2026-12-07'), rows: [role('a', { myStatus: 'Applied' }), role('b', { fit: 'Perfect' }), role('c')] };
  const { events } = diffIndex(prev, next);
  const got = events.map(e => `${e.pageId}:${e.field}:${e.from}>${e.to}`).sort();
  assert.deepEqual(got, ['a:myStatus:null>Applied', 'b:fit:null>Perfect', 'c:row:null>created']);
  assert.ok(events.every(e => e.day === '2026-12-07' && e.prevAt === prev.at));
});

test('fields missing from an old-format index are not reported as changes', () => {
  const old = r => { const { fit, myReason, resumeStatus, newRoleDate, lastEdited, ...rest } = r; return rest; };
  const prev = { at: day('2026-12-06'), rows: [old(role('a'))] };
  const next = { at: day('2026-12-07'), rows: [role('a', { fit: 'Strong' })] };
  assert.equal(diffIndex(prev, next).events.length, 0);
});

test('a short read records no removals', () => {
  const prev = { at: day('2026-12-06'), rows: Array.from({ length: 10 }, (_, i) => role('r' + i)) };
  const next = { at: day('2026-12-07'), rows: prev.rows.slice(0, 5) };
  const r = diffIndex(prev, next);
  assert.equal(r.events.filter(e => e.field === 'row').length, 0);
  assert.match(r.skipped, /removals not recorded/);
  const one = diffIndex(prev, { at: next.at, rows: prev.rows.slice(0, 9) });
  assert.deepEqual(one.events.map(e => `${e.pageId}:${e.to}`), ['r9:removed']);
});

test('needsFit returns open unscored role rows only', () => {
  const rows = [role('a'), role('b', { fit: 'Skip' }), role('c', { roleStatus: 'Closed' }), role('d', { newRoleDate: null }), company('x')];
  assert.deepEqual(needsFit(rows).map(r => r.pageId), ['a']);
});

test('storeJobIndex keeps history across nights and a rerun adds nothing', async () => {
  const env = { DB: fakeD1() };
  const real = Date.now;
  try {
    Date.now = () => day('2026-12-06');
    const n1 = await storeJobIndex(env, [role('a'), role('b'), company('x')]);
    assert.equal(n1.recorded, 0);

    Date.now = () => day('2026-12-07');
    const night2 = [role('a', { myStatus: 'Applied' }), role('b', { fit: 'Perfect' }), company('x')];
    const n2 = await storeJobIndex(env, night2);
    assert.equal(n2.recorded, 2);

    // Same data again the same day (a retried sync): no new events.
    Date.now = () => day('2026-12-07') + 600000;
    const n3 = await storeJobIndex(env, night2);
    assert.equal(n3.changes, 0);

    Date.now = () => day('2026-12-08');
    const n4 = await storeJobIndex(env, [role('a', { myStatus: 'Interviewing' }), role('b', { fit: 'Perfect' }), company('x')]);
    assert.equal(n4.recorded, 1);

    const idx = JSON.parse((await env.DB.prepare(`SELECT value FROM meta WHERE key='jobindex'`).first()).value);
    const view = await jobIndexView(env, idx, new URL('https://w/api/jobindex?changed_since=2026-12-08&fields=myStatus'));
    assert.deepEqual(view.rows, [{ pageId: 'a', myStatus: 'Interviewing' }]);
    assert.equal(view.events.length, 1);

    const fit = await jobIndexView(env, idx, new URL('https://w/api/jobindex?needs=fit'));
    assert.deepEqual(fit.rows.map(r => r.pageId), ['a']);   // a was never scored; b has Fit
    assert.equal((await jobIndexView(env, idx, new URL('https://w/api/jobindex?needs=x'))).error, 'needs must be fit');
    assert.match((await jobIndexView(env, idx, new URL('https://w/api/jobindex?changed_since=yesterday'))).error, /YYYY-MM-DD/);

    const ex = await exportAll(env, idx);
    assert.deepEqual(ex.events.map(e => `${e.pageId}:${e.field}:${e.to}`), ['a:myStatus:Applied', 'b:fit:Perfect', 'a:myStatus:Interviewing']);
  } finally { Date.now = real; }
});

test('jobIndexRow keeps the new fields', () => {
  const r = jobIndexRow({ pageId: 'p', name: 'X @ Y', fit: 'Strong', myReason: 'pay', resumeStatus: 'Ready', newRoleDate: '2026-12-01', lastEdited: 't' });
  assert.equal(r.fit, 'Strong'); assert.equal(r.myReason, 'pay'); assert.equal(r.resumeStatus, 'Ready'); assert.equal(r.lastEdited, 't');
});

test('liveFilter builds the Notion filter for each work list', async () => {
  const { liveFilter } = await import('../src/pipeline.js');
  const fit = liveFilter(new URL('https://w/api/jobindex?live=1&needs=fit'));
  assert.deepEqual(fit.and.map(f => f.property), ['Role Status', 'Fit', 'New Role Date']);
  assert.deepEqual(liveFilter(new URL('https://w/api/jobindex?live=1&decided=1')), { property: 'My Status', select: { is_not_empty: true } });
  assert.equal(liveFilter(new URL('https://w/api/jobindex?live=1')), null);
});
