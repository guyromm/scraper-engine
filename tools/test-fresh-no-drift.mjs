#!/usr/bin/env node
// test-fresh-no-drift.mjs — a FRESH install's not-yet-built indexes are not reported as drift (#185 fresh-install test),
// while a real drift (an existing install missing a declared index) still is. Uses the real runner on node:sqlite.
// Usage: node tools/test-fresh-no-drift.mjs
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runAppMigrations } from '../src/db/app-migrations.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL:', m); } };
const tmp = mkdtempSync(join(tmpdir(), 'fresh-drift-'));
mkdirSync(join(tmp, 'schema'));
writeFileSync(join(tmp, 'manifest.json'), JSON.stringify({ scraperId: 'fd', engineApi: 1, name: 'fd', tablePrefix: 'fd_', schema: { dir: 'schema' } }));
writeFileSync(join(tmp, 'schema/thing.TABLE.sql'), 'CREATE TABLE IF NOT EXISTS thing (\n  id INTEGER PRIMARY KEY,\n  a TEXT\n);\n');
writeFileSync(join(tmp, 'schema/thing_a_idx.INDEX.sql'), 'CREATE INDEX IF NOT EXISTS thing_a_idx ON thing (a);\n');
execFileSync(process.execPath, [join(ROOT, 'tools/new-app-migration.mjs'), tmp, '--init'], { stdio: 'ignore' });
const files = {};
for (const sub of ['schema', 'migrations']) for (const f of readdirSync(join(tmp, sub))) files[`${sub}/${f}`] = readFileSync(join(tmp, sub, f), 'utf8');
const xf = (s) => s.replace(/\bthing_a_idx\b/g, 'fd_thing_a_idx').replace(/\bthing\b/g, 'fd_thing');
function mkdb() {
  const d = new DatabaseSync(':memory:');
  d.exec(`CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT)`);
  return { d, query: async (sql, p = []) => { const st = d.prepare(sql); if (/^\s*(SELECT|WITH|PRAGMA)/i.test(sql)) return { rows: st.all(...p) }; st.run(...p); return { rows: [] }; }, exec: async (sql) => d.exec(sql) };
}
const run = (db) => runAppMigrations(db, { slug: 'fd', sha: 'x', prefix: 'fd_', fileTexts: files, manifest: {}, xf, log: () => {},
  createTables: async () => db.d.exec(xf(files['schema/thing.TABLE.sql'])) });   // TABLE phase only, like the real callers
const hasIdx = (db) => !!db.d.prepare(`SELECT 1 FROM sqlite_master WHERE type='index' AND name='fd_thing_a_idx'`).get();

const db = mkdb();
let r = await run(db);
ok(r.mode === 'fresh', `fresh (${r.mode})`);
ok(r.healed.length === 0, `a fresh install reports no drift (${r.healed.join(', ')})`);
ok(hasIdx(db), 'the index exists after the fresh run');
db.d.exec('DROP INDEX fd_thing_a_idx');
r = await run(db);
ok(r.mode === 'upgrade' && r.healed.includes('index thing_a_idx'), `an existing install missing the index IS reported (${r.mode}: ${r.healed.join(', ')})`);
ok(hasIdx(db), 'and the index is rebuilt');

rmSync(tmp, { recursive: true, force: true });
console.log(`${fail ? 'FAIL' : 'ok'}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
