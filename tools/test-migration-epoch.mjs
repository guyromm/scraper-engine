#!/usr/bin/env node
// test-migration-epoch.mjs — the migration-history EPOCH / re-baseline path (#185, the maintainer's "re-baseline").
//
// Builds a tiny app package on disk with the real tools (new-app-migration.mjs --init / <name> / --rebaseline),
// runs the real runner (src/db/app-migrations.js) on node:sqlite, and the real checker with --base:
//   1. an install at the OLD history's head re-baselines in place (old ledger archived, epoch recorded)
//   2. a migration added to the NEW history then runs on that install (the bug epochs exist for)
//   3. an install NOT at the old head is BLOCKED, ledger untouched (never a silent pass)
//   4. old code (lower epoch) on a re-baselined DB changes nothing
//   5. a fresh DB installs at the new epoch
//   6. the checker accepts the re-baseline against the old commit, and refuses a baseline that differs
// Usage: node tools/test-migration-epoch.mjs
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, cpSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runAppMigrations, epochKey } from '../src/db/app-migrations.js';
import { checkApp } from './check-app-migrations.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
const ok = (c, msg) => { if (c) pass++; else { fail++; console.log('FAIL:', msg); } };
const sh = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
const gen = (dir, ...a) => sh(process.execPath, [join(ROOT, 'tools/new-app-migration.mjs'), dir, ...a], ROOT);

const tmp = mkdtempSync(join(tmpdir(), 'mig-epoch-'));
const OLD = join(tmp, 'old'), NEW = join(tmp, 'new');
mkdirSync(join(OLD, 'schema'), { recursive: true });
writeFileSync(join(OLD, 'manifest.json'), JSON.stringify({ scraperId: 'epochapp', engineApi: 1, name: 'epoch test', tablePrefix: 'ep_', schema: { dir: 'schema' } }, null, 1));
const table = (cols) => `CREATE TABLE IF NOT EXISTS thing (\n  id INTEGER PRIMARY KEY,\n${cols.map((c) => `  ${c} TEXT`).join(',\n')}\n);\n`;
writeFileSync(join(OLD, 'schema/thing.TABLE.sql'), table(['a']));
gen(OLD, '--init');
const V0 = { ...files(OLD) };                       // old history, at its baseline only
writeFileSync(join(OLD, 'schema/thing.TABLE.sql'), table(['a', 'b']));
gen(OLD, 'add_b');
sh('git', ['init', '-q'], OLD); sh('git', ['add', '-A'], OLD);
sh('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'old head'], OLD);
const V1 = { ...files(OLD) };                       // old history head: entries 0,1, migration 0001_add_b

cpSync(OLD, NEW, { recursive: true });
gen(NEW, '--rebaseline');
const R0 = { ...files(NEW) };                       // epoch 1, baseline only
ok(!readdirSync(join(NEW, 'migrations')).some((f) => f.endsWith('.sql')), 'rebaseline removed the old migration files');
ok(JSON.parse(R0['migrations/schema-history.json']).epoch === 1, 'rebaseline wrote epoch 1');

// 6. checker against the old commit (the "published" base)
cpSync(NEW, join(tmp, 'chk'), { recursive: true });
rmSync(join(tmp, 'chk', '.git'), { recursive: true, force: true });
cpSync(join(OLD, '.git'), join(tmp, 'chk', '.git'), { recursive: true });
let r = await checkApp(join(tmp, 'chk'), { base: 'HEAD' });
ok(!r.errors.length, `checker accepts the re-baseline vs base: ${r.errors.join(' | ')}`);
const hp = join(tmp, 'chk', 'migrations/schema-history.json');
const h = JSON.parse(readFileSync(hp, 'utf8'));
h.entries[0].spec.tables.thing.columns.zz = { ...h.entries[0].spec.tables.thing.columns.a };
writeFileSync(hp, JSON.stringify(h, null, 1));
writeFileSync(join(tmp, 'chk', 'schema/thing.TABLE.sql'), table(['a', 'b', 'zz']));
r = await checkApp(join(tmp, 'chk'), { base: 'HEAD' });
ok(r.errors.some((e) => /new baseline \(entry 0\) must equal/.test(e)), 'checker refuses a baseline that differs from the base head');
h.epoch = 3; writeFileSync(hp, JSON.stringify(h, null, 1));
r = await checkApp(join(tmp, 'chk'), { base: 'HEAD' });
ok(r.errors.some((e) => /jumped/.test(e)), 'checker refuses an epoch jump of more than 1');

// The new history gains a real migration after the re-baseline: add column c.
writeFileSync(join(NEW, 'schema/thing.TABLE.sql'), table(['a', 'b', 'c']));
gen(NEW, 'add_c');
const R1 = { ...files(NEW) };                       // epoch 1, entries 0 (baseline = a,b) and 1 (add_c)

// ---- runner ----
function files(dir) {
  const out = {};
  for (const sub of ['schema', 'migrations']) for (const f of readdirSync(join(dir, sub))) out[`${sub}/${f}`] = readFileSync(join(dir, sub, f), 'utf8');
  return out;
}
function mkdb() {
  const d = new DatabaseSync(':memory:');
  d.exec(`CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT)`);
  return {
    d,
    query: async (sql, params = []) => { const st = d.prepare(sql); if (/^\s*(SELECT|WITH|PRAGMA)/i.test(sql)) return { rows: st.all(...params) }; st.run(...params); return { rows: [] }; },
    exec: async (sql) => { d.exec(sql); },
  };
}
const logs = [];
async function run(db, ft) {
  const schemaSql = Object.entries(ft).filter(([p]) => p.startsWith('schema/') && p.endsWith('.TABLE.sql')).map(([, t]) => t.replace(/CREATE TABLE IF NOT EXISTS thing/, 'CREATE TABLE IF NOT EXISTS ep_thing'));
  return runAppMigrations(db, {
    slug: 'epochapp', sha: 'x', prefix: 'ep_', fileTexts: ft, manifest: {},
    xf: (s) => s.replace(/\bthing\b/g, 'ep_thing'), log: (_k, m, l) => logs.push(`${l}: ${m}`),
    createTables: async () => { for (const s of schemaSql) db.d.exec(s); },
  });
}
const cols = (db) => db.d.prepare(`SELECT name FROM pragma_table_info('ep_thing')`).all().map((x) => x.name).join(',');
const ledger = (db) => db.d.prepare(`SELECT app, id, how FROM app_migration ORDER BY app, id`).all().map((x) => `${x.app}:${x.id}:${x.how}`).join(' ');
const epochOf = (db) => db.d.prepare(`SELECT value FROM _meta WHERE key = ?`).get(epochKey('epochapp'))?.value ?? null;

// 1 + 2: install at the old head, then the new history (baseline + add_c)
{
  const db = mkdb();
  let x = await run(db, V0); ok(x.mode === 'fresh', `v0 fresh (${x.mode})`);
  x = await run(db, V1); ok(x.mode === 'upgrade' && x.applied.join() === '1', `old head upgrade applies 1 (${x.mode} ${x.applied})`);
  db.d.exec(`INSERT INTO ep_thing (id, a, b) VALUES (1, 'kept-a', 'kept-b')`);
  x = await run(db, R1);
  ok(x.mode === 'rebaseline', `re-baseline mode (${x.mode}; ${x.errors.join(' | ')})`);
  ok(x.applied.join() === '1', `the new history's migration 1 RUNS after the re-baseline (applied=${x.applied})`);
  ok(cols(db) === 'id,a,b,c', `column c added (${cols(db)})`);
  ok(epochOf(db) === '1', `epoch recorded (${epochOf(db)})`);
  ok(ledger(db) === 'epochapp:0:rebaselined epochapp:1:up epochapp@epoch0:0:fresh epochapp@epoch0:1:up', `ledger archived + new (${ledger(db)})`);
  ok(db.d.prepare(`SELECT down_sql FROM app_migration WHERE app = 'epochapp@epoch0' AND id = 1`).get()?.down_sql?.length > 0, 'archived row keeps its DOWN script');
  ok(db.d.prepare(`SELECT a, b FROM ep_thing WHERE id = 1`).get()?.b === 'kept-b', 'data untouched');
  x = await run(db, R1); ok(x.mode === 'upgrade' && !x.applied.length && !x.blocked, `next boot is a plain no-op upgrade (${x.mode} ${x.applied})`);
  // 4: old code (epoch 0) on the re-baselined DB
  const before = ledger(db);
  x = await run(db, V1); ok(x.mode === 'older-epoch' && !x.applied.length, `older package left alone (${x.mode})`);
  ok(ledger(db) === before && epochOf(db) === '1', 'older package changed nothing');
}
// 3: install NOT at the old head (still at v0: no column b) meets the new history -> blocked, untouched
{
  const db = mkdb();
  await run(db, V0);
  const before = ledger(db);
  const x = await run(db, R1);
  ok(x.mode === 'rebaseline-unmatched' && x.blocked, `unmatched install is BLOCKED (${x.mode})`);
  ok(!x.applied.length && ledger(db) === before && epochOf(db) === null, `nothing recorded or applied (${ledger(db)}; epoch ${epochOf(db)})`);
  ok(cols(db) === 'id,a', `no column added by drift heal (${cols(db)})`);
}
// 3b: install at the old head with a STRAY column no history entry ever declared (gma6's all-NULL "ts", #6333)
//     -> re-baselines anyway, the column stays, a warning names it; the new migration still runs
{
  const db = mkdb();
  await run(db, V0); await run(db, V1);
  db.d.exec(`ALTER TABLE ep_thing ADD COLUMN "ts" TEXT`);
  const x = await run(db, R1);
  ok(x.mode === 'rebaseline' && x.applied.join() === '1', `stray column does not block the re-baseline (${x.mode} ${x.applied}; ${x.errors.join(' | ')})`);
  ok(x.warnings.some((w) => /stray live column.*thing\.ts/.test(w)), `stray column reported (${x.warnings.join(' | ')})`);
  ok(cols(db) === 'id,a,b,ts,c', `stray column left in place (${cols(db)})`);
}
// 3c: a column MISSING on the live side still blocks (only extra, never-declared columns are ignored)
{
  const db = mkdb();
  await run(db, V0); await run(db, V1);
  db.d.exec(`ALTER TABLE ep_thing ADD COLUMN "ts" TEXT`); db.d.exec(`ALTER TABLE ep_thing DROP COLUMN b`);
  const x = await run(db, R1);
  ok(x.mode === 'rebaseline-unmatched' && x.blocked, `missing column still blocks (${x.mode})`);
}
// 5: fresh DB on the new history
{
  const db = mkdb();
  const x = await run(db, R1);
  ok(x.mode === 'fresh' && epochOf(db) === '1' && cols(db) === 'id,a,b,c', `fresh install at epoch 1 (${x.mode}, epoch ${epochOf(db)}, ${cols(db)})`);
  ok(ledger(db) === 'epochapp:0:fresh epochapp:1:fresh', `fresh ledger (${ledger(db)})`);
}

// 7: a HEAVY index-only migration (facebook 0006, thread #6429): if its index already exists (an older engine built it
//    from schema/*.INDEX.sql while the migration waited) it is recorded without consent; if missing, it still waits.
{
  writeFileSync(join(NEW, 'schema/thing_idx.INDEX.sql'), 'CREATE INDEX IF NOT EXISTS thing_idx ON thing (a, b);\n');
  gen(NEW, 'add_idx');
  const up = readdirSync(join(NEW, 'migrations')).find((f) => /_add_idx\.up\.sql$/.test(f));
  const upP = join(NEW, 'migrations', up);
  writeFileSync(upP, readFileSync(upP, 'utf8').replace('-- @destructive: no', '-- @destructive: no\n-- @heavy: yes — test: index build'));
  const R2 = { ...files(NEW) };
  let db = mkdb(); await run(db, R1);
  // #722/1: heavy is measured per instance; threshold 0 makes even this tiny table count as big, so it waits.
  db.d.exec(`INSERT OR REPLACE INTO _meta (key, value) VALUES ('app_migration_heavy_rows', '0')`);
  let x = await run(db, R2);
  ok(x.blocked && !x.applied.length, `missing index on a big table: heavy migration waits for consent (${JSON.stringify(x.blocked)})`);
  // #722/1: the same heavy migration on a SMALL table (default threshold 200,000 rows) applies without consent
  db = mkdb(); await run(db, R1);
  x = await run(db, R2);
  ok(!x.blocked && x.applied.length === 1, `missing index on a small table: heavy migration applies without consent (${JSON.stringify(x.blocked)} ${x.applied} ${x.errors.join(' | ')})`);
  db = mkdb(); await run(db, R1);
  db.d.exec('CREATE INDEX thing_idx ON ep_thing (a, b)');
  x = await run(db, R2);
  ok(!x.blocked && x.applied.length === 1, `prebuilt index: recorded without consent (${JSON.stringify(x.blocked)} ${x.applied} ${x.errors.join(' | ')})`);
  ok(/:up$/.test(ledger(db).split(' ').filter((e) => e.startsWith('epochapp:')).pop()), `ledger has the up (${ledger(db)})`);
  // a NON-heavy index migration whose index an earlier phase already built also records (no 'already exists' block)
  writeFileSync(upP, readFileSync(upP, 'utf8').replace(/\n-- @heavy:[^\n]*/, ''));
  const R3 = { ...files(NEW) };
  db = mkdb(); await run(db, R1);
  db.d.exec('CREATE INDEX thing_idx ON ep_thing (a, b)');
  x = await run(db, R3);
  ok(!x.blocked && x.applied.length === 1, `prebuilt index, plain migration: applied (${JSON.stringify(x.blocked)} ${x.errors.join(' | ')})`);
}

rmSync(tmp, { recursive: true, force: true });
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
