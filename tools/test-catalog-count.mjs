#!/usr/bin/env node
// snapshotCatalog row counts (2026-11-29): a changed table is counted incrementally from the {rows, maxRowid} kept in
// _meta ('snaptbl_count:<table>'), so a big table is not fully re-counted on every change or restart.
// Run: node tools/test-catalog-count.mjs
import { DatabaseSync } from 'node:sqlite';
import { registerHooks } from 'node:module';
registerHooks({ load(url, ctx, next) {
  if (url.endsWith('/src/worker/scraper-runtime.js')) {
    return { format: 'module', shortCircuit: true, source: `export async function enabledScraperRuntimes() { return [{ slug: 't', installedSha: null,
      manifest: { tablePrefix: '', snapshotMap: [{ table: 'sight_snapshot', conflict: '(post_id, seen_at)' }] } }]; }` };
  }
  const r = next(url, ctx);
  if (url.includes('/src/') && r.source) {
    const src = String(r.source);
    if (src.includes('import.meta.glob(')) return { ...r, source: src.replaceAll('import.meta.glob(', '((..._a) => ({}))(') };
  }
  return r;
} });
const { snapshotCatalog, refreshSnapshotTables } = await import('../src/worker/snapshot-transfer.js');
let pass = 0, fail = 0; const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };

const d = new DatabaseSync(':memory:');
d.exec(`CREATE TABLE sight_snapshot (post_id TEXT, seen_at TEXT, imported_at TEXT, import_peer_id TEXT, import_peer_name TEXT, import_source TEXT, UNIQUE (post_id, seen_at));
        CREATE TABLE scraper (id TEXT, installed_sha TEXT); CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT);`);
const fulls = [];
const db = { query: async (sql, params = []) => {
  if (/^SELECT COUNT\(\*\) AS c FROM "sight_snapshot"\s*$/.test(sql)) fulls.push(sql);
  const st = d.prepare(sql.replace(/\$(\d+)/g, '?$1'));
  if (/^\s*(SELECT|WITH|PRAGMA)/i.test(sql)) return { rows: st.all(...params) };
  st.run(...params); return { rows: [] };
} };
const add = (n, from) => { for (let i = 0; i < n; i++) d.prepare(`INSERT INTO sight_snapshot (post_id, seen_at) VALUES (?, '2026-11-29')`).run(`p${from + i}`); };
const bump = (v) => d.prepare(`INSERT INTO _meta (key, value) VALUES ('snaptbl_ver:sight_snapshot', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).run(String(v));
const rowsOf = async () => (await snapshotCatalog(db)).tables.find((t) => t.name === 'sight_snapshot')?.rows;
const stored = () => JSON.parse(d.prepare(`SELECT value FROM _meta WHERE key = 'snaptbl_count:sight_snapshot'`).get()?.value || 'null');

await refreshSnapshotTables(db);
add(100, 0); bump(1);
ok(await rowsOf() === 100 && fulls.length === 1, 'first count is a full COUNT(*)');
ok(stored()?.rows === 100 && stored()?.maxRowid === 100, 'count + max rowid kept in _meta');
add(25, 100); bump(2);
ok(await rowsOf() === 125 && fulls.length === 1, 'growth counted incrementally, no second full count');
ok(await rowsOf() === 125 && fulls.length === 1, 'unchanged version: cached, no query');
// a restart loses the in-memory cache; the stored value must be used. Simulated with a stored value the table can't
// produce by itself: if it is used, the result shows it.
d.prepare(`UPDATE _meta SET value = ? WHERE key = 'snaptbl_count:sight_snapshot'`).run(JSON.stringify({ rows: 1000, maxRowid: 125 }));
bump(3);
ok(await rowsOf() === 1000 && fulls.length === 1, 'stored count is the base (no full count)');
d.exec(`DELETE FROM sight_snapshot WHERE rowid > 50`); bump(4);
ok(await rowsOf() === 50 && fulls.length === 2, 'table shrank below the counted rowid: full recount');
add(10, 500); bump(5);
ok(await rowsOf() === 60 && fulls.length === 2, 'incremental again after the recount');
console.log(`${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
