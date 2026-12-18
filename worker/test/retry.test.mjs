// Tests for the monitor's retry stage and board detection. Synthetic boards only.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { retryPlan, rotate, isPassing, stageRetry, checkBoards } from '../src/monitor.js';
import { detectAts } from '../src/watchlist.js';

const since = new Date().setUTCHours(8, 25, 0, 0);
const NAMES = ['monitorSync', ...'ABCDEFGHIJ'.split('').map(x => `monitorCheck${x}`)];
const full = () => Object.fromEntries(NAMES.map(n => [n, { ok: true, at: since + 1, failed: [] }]));

function fakeD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE monitor_companies (page_id TEXT PRIMARY KEY, name TEXT, ats TEXT, slug TEXT, status TEXT, note TEXT, fails INTEGER DEFAULT 0, last_error TEXT, last_checked INTEGER, title_mode TEXT);
    CREATE TABLE monitor_roles (key TEXT PRIMARY KEY, page_id TEXT, company_id TEXT, board TEXT, title TEXT, url TEXT, level TEXT, work_loc TEXT, status TEXT, clipped INTEGER DEFAULT 0, fit TEXT, first_seen TEXT, last_seen INTEGER, missed INTEGER DEFAULT 0, gone INTEGER DEFAULT 0);
    CREATE TABLE monitor_queue (id INTEGER PRIMARY KEY, kind TEXT, ref TEXT, payload TEXT, tries INTEGER DEFAULT 0, last_error TEXT, created_at INTEGER);`);
  const stmt = (sql, args = []) => ({ bind: (...a) => stmt(sql, a),
    all: async () => ({ results: db.prepare(sql).all(...args) }), first: async () => db.prepare(sql).get(...args) ?? null,
    run: async () => db.prepare(sql).run(...args) });
  return { prepare: s => stmt(s), batch: async l => { for (const s of l) await s.run(); }, _db: db };
}
const company = (db, id, ats, slug) => db._db.prepare(`INSERT INTO monitor_companies (page_id,name,ats,slug,status,fails) VALUES (?,?,?,?,'Watching',2)`).run(id, id, ats, slug);

test('a stage with no run tonight is picked first, and only once', () => {
  const r = full(); r.monitorCheckH.at = since - 9e7;
  assert.equal(retryPlan(r, since).stage, 'monitorCheckH');
  r.monitorCheckH.retriedAt = since + 5;
  assert.equal(retryPlan(r, since).stage, null);
});

test('only passing failures are read again, within the request cap', () => {
  const r = full();
  r.monitorCheckI.failed = ['a', 'b', 'c'].map(x => ({ name: x, pageId: x, board: `workday:${x}.wd1|S`, passing: true }));
  r.monitorCheckB.failed = [{ name: 'gone', pageId: 'g', board: 'greenhouse:gone', passing: false }, { name: 'w', pageId: 'w', board: 'workable:w', passing: true }];
  assert.deepEqual(retryPlan(r, since).boards.map(b => b.name), ['w', 'a', 'b']);
});

test('missing boards and passing failures are told apart', () => {
  assert.equal(isPassing('greenhouse v1 404'), false);
  assert.equal(isPassing('workday jci 429'), true);
  assert.equal(isPassing('fetch failed'), true);
});

test('rotation reaches every board and leaves short lists alone', () => {
  const list = Array.from({ length: 35 }, (_, i) => i);
  const read = new Set([0, 1].flatMap(d => rotate(list, 24, d).slice(0, 24)));
  assert.equal(read.size, 35);
  assert.equal(rotate([1, 2], 24, 5).length, 2);
});

test('a bare Greenhouse API address is not a board', () => {
  assert.equal(detectAts('https://boards-api.greenhouse.io/v1/boards/'), null);
  assert.deepEqual(detectAts('https://boards-api.greenhouse.io/v1/boards/formic/jobs'), { ats: 'greenhouse', slug: 'formic' });
});

test('a retried board leaves the failed list; one still limited stays and keeps its fail count', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const DB = fakeD1(); company(DB, 'good', 'ashby', 'good'); company(DB, 'bad', 'ashby', 'bad');
  const r = full(); r.monitorCheckA.failed = ['good', 'bad'].map(x => ({ name: x, pageId: x, board: `ashby:${x}`, error: `ashby ${x} 429`, passing: true }));
  for (const [k, v] of Object.entries(r)) DB._db.prepare('INSERT INTO meta VALUES (?,?)').run(`monitor:${k}`, JSON.stringify(v));
  t.mock.method(globalThis, 'fetch', async u => u.includes('/bad') ? new Response('', { status: 429 }) : Response.json({ jobs: [] }));
  await stageRetry({ DB });
  const rec = JSON.parse(DB._db.prepare(`SELECT value FROM meta WHERE key='monitor:monitorCheckA'`).get().value);
  assert.deepEqual(rec.failed.map(f => [f.name, f.retries]), [['bad', 1]]);
  const row = id => DB._db.prepare('SELECT * FROM monitor_companies WHERE page_id=?').get(id);
  assert.equal(row('good').fails, 0);
  assert.equal(row('bad').fails, 2); assert.equal(row('bad').status, 'Watching');
});

test('two company rows on one board do not insert a role twice', async t => {
  const DB = fakeD1(); company(DB, 'one', 'ashby', 'same'); company(DB, 'two', 'ashby', 'same');
  t.mock.method(globalThis, 'fetch', async () => Response.json({ jobs: [{ id: '1', title: 'Revenue Operations Manager', location: 'San Francisco, CA', jobUrl: 'https://jobs.ashbyhq.com/same/1' }] }));
  const boards = DB._db.prepare('SELECT * FROM monitor_companies').all();
  const out = await checkBoards({ DB }, boards);
  assert.equal(out.newRoles, 1);
  assert.equal(DB._db.prepare('SELECT COUNT(*) n FROM monitor_roles').get().n, 1);
});
