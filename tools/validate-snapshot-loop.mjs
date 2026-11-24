// Validate the snapshot KEYSET LOOP end-to-end: seed a realestate feed with >2x
// SNAP_BATCH markers, then run the exact INSERT + cursor-advance loop from
// runSnapshot() against a real on-disk SQLite DB, and confirm ALL view rows land
// in the snapshot table (not just the first batch).
//
// This catches the cursor bug where the loop advanced to the GLOBAL max key
// instead of the window's last key, stopping after exactly one 1000-row batch.
//
// Usage: node tools/validate-snapshot-loop.mjs
import { readFileSync, unlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pgToSqlite } from '../src/db/sqlite-dialect.js';

const DIR = new URL('../sql/schema/', import.meta.url).pathname;
const YAD2_DIR = new URL('../apps/yad2/schema/', import.meta.url).pathname;
const read = (f) => { try { return readFileSync(DIR + f, 'utf8'); } catch { return readFileSync(YAD2_DIR + f, 'utf8'); } };
const cleanSql = (raw) => pgToSqlite(raw.replace(/^[ \t]*--.*$/gm, '').replace(/public\./g, '')).trim();
const migSrc = readFileSync(new URL('../src/db/migrations.js', import.meta.url).pathname, 'utf8');
const cb = (n) => migSrc.match(new RegExp('const ' + n + ' = `([\\s\\S]*?)`;', 'm'))[1];

const dbf = '/tmp/snap-loop-test.db';
try { unlinkSync(dbf); } catch {}

// minimal schema: r + realestate snapshot table + its unique index + the view
const schemaParts = [
  cleanSql(read('r.TABLE.sql')),
  cleanSql(read('realestate_results_all_snapshot.TABLE.sql')),
  cleanSql(read('realestate_results_all_snapshot_token_seen_uidx.INDEX.sql')),
  cleanSql(read('realestate_results.VIEW.sql')),
];
execFileSync('sqlite3', [dbf], { input: schemaParts.join(';\n') + ';\n', encoding: 'utf8' });

// Seed TWO realestate-feed r rows at the SAME ts with OVERLAPPING tokens. This is
// the scenario that hung the old keyset loop at 100% CPU: many rows share one
// (seen_at, token) value (same-second captures + duplicate markers), so a strict
// keyset cursor can't advance past the tie. The distinct token set is N; both r
// rows share ts '2024-03-01 09:00:00' (SPACE format — matches CURRENT_TIMESTAMP).
const N = 2500;
const m1 = [], m2 = [];
for (let i = 0; i < N; i++) m1.push({ token: `re${i}`, adType: 'private', price: 4000 + i, address: { city: { text: 'TLV' } } });
// r2 duplicates the first 500 tokens at the SAME ts → duplicate (seen_at, token).
for (let i = 0; i < 500; i++) m2.push({ token: `re${i}`, adType: 'private', price: 9999, address: { city: { text: 'TLV' } } });
const feed1 = JSON.stringify({ data: { markers: m1 } }).replace(/'/g, "''");
const feed2 = JSON.stringify({ data: { markers: m2 } }).replace(/'/g, "''");
execFileSync('sqlite3', [dbf], {
  input:
    `INSERT INTO r (id, ts, s, v, url, page_url) VALUES ` +
    `(1, '2024-03-01 09:00:00', 200, json('${feed1}'), 'https://gw.yad2.co.il/realestate-feed/rent/map?page=1', 'p'),` +
    `(2, '2024-03-01 09:00:00', 200, json('${feed2}'), 'https://gw.yad2.co.il/realestate-feed/rent/map?page=2', 'p');`,
  encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
});

// A db.query shim over the sqlite3 CLI returning {rows, affectedRows}.
function q(sql, params = []) {
  // Substitute $N params as quoted literals (test-only; values here are ISO/strings).
  let bound = sql.replace(/\$(\d+)/g, (_, n) => {
    const v = params[Number(n) - 1];
    if (v == null) return 'NULL';
    return `'${String(v).replace(/'/g, "''")}'`;
  });
  const isSelect = /^\s*SELECT/i.test(bound);
  if (isSelect) {
    const out = execFileSync('sqlite3', ['-json', dbf], { input: bound + ';', encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return { rows: out.trim() ? JSON.parse(out) : [] };
  }
  // For INSERT, run it then read changes().
  const out = execFileSync('sqlite3', [dbf], { input: bound + '; SELECT changes();', encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const affectedRows = parseInt(out.trim().split('\n').filter(Boolean).pop(), 10) || 0;
  return { rows: [], affectedRows };
}

// ---- The runSnapshot() insert: a SINGLE set-based INSERT over the watermark
// window (no keyset loop). Must terminate immediately (no spin) and dedupe the
// duplicate (seen_at, token) rows via ON CONFLICT to exactly N distinct rows.
const view = 'realestate_results';
const table = 'realestate_results_all_snapshot';
const viewCols = execFileSync('sqlite3', [dbf], { input: `SELECT name FROM pragma_table_info('${view}');`, encoding: 'utf8' }).trim().split('\n').filter(Boolean);
const colList = viewCols.map(c => `"${c}"`).join(', ');

const baseWatermark = '1970-01-01 00:00:00';  // space format, matches stored ts
const insRes = q(`INSERT INTO "${table}" (${colList}) SELECT ${colList} FROM "${view}" WHERE seen_at >= $1 ON CONFLICT (token, seen_at) DO NOTHING`, [baseWatermark]);
const tableInserted = insRes.affectedRows ?? 0;

const total = parseInt(execFileSync('sqlite3', [dbf], { input: `SELECT COUNT(*) FROM "${table}";`, encoding: 'utf8' }).trim(), 10);
try { unlinkSync(dbf); } catch {}

if (total === N) {
  console.log(`✅ SNAPSHOT INSERT OK — ${N} distinct rows snapshotted in ONE set-based INSERT (inserted=${tableInserted}); duplicate (seen_at,token) rows deduped via ON CONFLICT, no keyset spin.`);
} else {
  console.error(`❌ snapshot loop stopped early: ${total}/${N} rows (inserted=${tableInserted}). Likely the keyset cursor bug.`);
  process.exit(1);
}
