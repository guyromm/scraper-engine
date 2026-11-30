#!/usr/bin/env node
// Seed histogram vs the DB mutex (2026-11-29): a chart that outlives its message (`pending` after 20 s, #592) must not
// leave the worker's DB mutex held when its background compute ends. Runs the old handler wiring (the compute borrows
// the message's yieldLock) and the new one (own lock per statement, plain sleep between chunks) against a slow DB, then
// checks whether the mutex is free once the chart is cached. Takes ~80 s (each run has to pass the 20 s wait).
// Run: node tools/test-histogram-lock.mjs
import { DatabaseSync } from 'node:sqlite';
import { registerHooks } from 'node:module';
registerHooks({ load(url, ctx, next) {
  const r = next(url, ctx);
  if (url.includes('/src/') && r.source) {
    const src = String(r.source);
    if (src.includes('import.meta.glob(')) return { ...r, source: src.replaceAll('import.meta.glob(', '((..._a) => ({}))(') };
  }
  return r;
} });
const { seedHistogram } = await import('../src/worker/snapshot-transfer.js');
let pass = 0, fail = 0; const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };

// The worker's mutex, as in src/worker/sqlite-worker.js.
let _dbLock = Promise.resolve();
function acquireDbLock() { let release; const prev = _dbLock; _dbLock = new Promise((r) => { release = r; }); return prev.then(() => release); }
const lockFree = () => Promise.race([acquireDbLock().then((rel) => { rel(); return true; }), new Promise((r) => setTimeout(() => r(false), 2000))]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeDb(seedId) {
  const d = new DatabaseSync(':memory:');
  d.exec(`CREATE TABLE sight_snapshot (post_id TEXT, seen_at TEXT);
          CREATE TABLE p2p_seeds (id INTEGER PRIMARY KEY, table_name TEXT, imported_at_cutoff TEXT, time_from TEXT, time_to TEXT, range_lo INTEGER, max_rowid INTEGER);
          CREATE TABLE seed_histogram_cache (seed_id INTEGER, num_buckets INTEGER, table_version INTEGER, result_json TEXT, computed_at TEXT, PRIMARY KEY (seed_id, num_buckets));
          CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT);`);
  const ins = d.prepare(`INSERT INTO sight_snapshot VALUES (?, ?)`);
  for (let i = 0; i < 5000; i++) ins.run('p' + i, `2026-11-${String(1 + (i % 28)).padStart(2, '0')} 10:00:00`);
  d.prepare(`INSERT INTO p2p_seeds (id, table_name, max_rowid) VALUES (?, 'sight_snapshot', 5000)`).run(seedId);
  // Every statement on the data table takes 2.5 s, so the chunked compute runs well past the 20 s wait.
  return { d, query: async (sql, params = []) => {
    if (sql.includes('"sight_snapshot"')) await sleep(2500);
    const st = d.prepare(sql.replace(/\$(\d+)/g, '?$1'));
    if (/^\s*(SELECT|WITH|PRAGMA)/i.test(sql)) return { rows: st.all(...params) };
    st.run(...params); return { rows: [] };
  } };
}

async function run(label, seedId, handler) {
  const raw = makeDb(seedId);
  const t0 = Date.now();
  const res = await handler(raw);
  ok(res.pending === true, `${label}: the caller gets pending (${JSON.stringify(res).slice(0, 80)})`);
  ok(Date.now() - t0 < 30000, `${label}: the caller is answered within the wait`);
  while (!raw.d.prepare(`SELECT 1 FROM seed_histogram_cache WHERE seed_id = ?`).get(seedId)) await sleep(500);
  await sleep(200);
  return lockFree();
}

// OLD wiring: the handler holds the message lock and hands the compute its yieldLock.
const oldFree = await run('old', 1, async (db) => {
  let release = await acquireDbLock();
  const yieldLock = async (pauseMs = 0) => { release(); await sleep(pauseMs); release = await acquireDbLock(); };
  try { return await seedHistogram(db, 1, 30, yieldLock); } finally { release(); }
});
ok(oldFree === false, 'old wiring leaves the mutex held after the background compute (the bug this test pins)');
_dbLock = Promise.resolve();   // the old run wedged the mutex for good; start the new run on a fresh one

// NEW wiring (sqlite-worker.js, snap:seed-histogram): the message gives up its lock, each statement takes its own.
const newFree = await run('new', 2, async (db) => {
  let release = await acquireDbLock();
  try {
    release(); release = () => {};
    const lockedDb = { query: async (sql, params) => { const rel = await acquireDbLock(); try { return await db.query(sql, params); } finally { rel(); } } };
    return await seedHistogram(lockedDb, 2, 30, (ms) => sleep(ms));
  } finally { release(); }
});
ok(newFree === true, 'new wiring: the mutex is free once the chart is cached');

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
