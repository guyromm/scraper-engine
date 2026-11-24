// Validate the snapshotIngest SQL path end-to-end against real SQLite: the
// pre-filter queries (localMax IN-list, exact-match tuple IN) and the dynamic
// multi-column INSERT...ON CONFLICT. Mirrors snapshot-transfer.js exactly.
//
// This isolates "ingest ran through but nothing imported" — if the INSERT or a
// prefilter throws, snapshotIngest's per-chunk try/catch swallows it (counts the
// chunk as failed, logs only to the p2p ring), so the DB log shows nothing.
//
// Usage: node tools/validate-ingest-path.mjs
import { execFileSync } from 'node:child_process';
import { readFileSync, unlinkSync } from 'node:fs';
import { pgToSqlite } from '../src/db/sqlite-dialect.js';
import { inPlaceholders, tupleValues } from '../src/db/sqlite-sql.js';

const DIR = new URL('../sql/schema/', import.meta.url).pathname;
const YAD2_DIR = new URL('../apps/yad2/schema/', import.meta.url).pathname;
const read = (f) => { try { return readFileSync(DIR + f, 'utf8'); } catch { return readFileSync(YAD2_DIR + f, 'utf8'); } };
const clean = (r) => pgToSqlite(r.replace(/^[ \t]*--.*$/gm, '').replace(/public\./g, '')).trim();

const dbf = '/tmp/ingest-path-test.db';
try { unlinkSync(dbf); } catch {}
execFileSync('sqlite3', [dbf], {
  input: [
    clean(read('realestate_results_all_snapshot.TABLE.sql')),
    clean(read('realestate_results_all_snapshot_token_seen_uidx.INDEX.sql')),
  ].join(';\n') + ';\n',
});

function q(sql, params = []) {
  const bound = sql.replace(/\$(\d+)/g, (_, n) => {
    const v = params[Number(n) - 1];
    return v == null ? 'NULL' : "'" + String(v).replace(/'/g, "''") + "'";
  });
  if (/^\s*SELECT/i.test(bound)) {
    const o = execFileSync('sqlite3', ['-json', dbf], { input: bound + ';', encoding: 'utf8' });
    return { rows: o.trim() ? JSON.parse(o) : [] };
  }
  const o = execFileSync('sqlite3', [dbf], { input: bound + '; SELECT changes();', encoding: 'utf8' });
  return { affectedRows: parseInt(o.trim().split('\n').filter(Boolean).pop(), 10) || 0 };
}

const fail = (m) => { console.error('❌ ' + m); process.exit(1); };

// A realistic peer 'record' (post strip of _table/_type, provenance stamped).
const row = {
  seen_at: '2026-01-01T10:00:00.000Z', r_id: 5, kind: 'rent', token: 'PEERTOK1',
  order_id: 99, monthly_rent: 4200, v: JSON.stringify({ token: 'PEERTOK1' }),
  import_peer_id: 'peerA', import_peer_name: 'peer-a', import_source: 'peer',
};
const columns = Object.keys(row);

// prefilter 1: localMax per token (PG `= ANY` → IN-list)
const uniq = ['PEERTOK1', 'PEERTOK2'];
const lm = q(`SELECT token, MAX(seen_at) AS max_seen FROM realestate_results_all_snapshot WHERE token IN (${inPlaceholders(uniq, 1)}) GROUP BY token`, uniq);
if (lm.rows.length !== 0) fail(`localMax on empty table should be 0 rows, got ${lm.rows.length}`);

// prefilter 2: exact-match tuple IN (PG `JOIN (VALUES...)` → `(a,b) IN (VALUES...)`)
const pp = ['PEERTOK1', '2026-01-01T10:00:00.000Z'];
const ex = q(`SELECT DISTINCT token, seen_at FROM realestate_results_all_snapshot WHERE (token, seen_at) IN (${tupleValues(1, 1)})`, pp);
if (ex.rows.length !== 0) fail(`exact-match on empty table should be 0, got ${ex.rows.length}`);

// the dynamic INSERT
const params = []; const ph = [];
for (const c of columns) { params.push(row[c] ?? null); ph.push('$' + params.length); }
const ins = q(`INSERT INTO realestate_results_all_snapshot (${columns.map(c => `"${c}"`).join(',')}) VALUES (${ph.join(',')}) ON CONFLICT (token, seen_at) DO NOTHING`, params);
if (ins.affectedRows !== 1) fail(`INSERT should affect 1 row, got ${ins.affectedRows}`);

// re-insert same → ON CONFLICT → 0
const ins2 = q(`INSERT INTO realestate_results_all_snapshot (${columns.map(c => `"${c}"`).join(',')}) VALUES (${ph.join(',')}) ON CONFLICT (token, seen_at) DO NOTHING`, params);
if (ins2.affectedRows !== 0) fail(`re-INSERT should affect 0 (conflict), got ${ins2.affectedRows}`);

const total = q('SELECT COUNT(*) AS c FROM realestate_results_all_snapshot');
unlinkSync(dbf);
if (total.rows[0].c === 1) {
  console.log('✅ INGEST PATH OK — prefilter IN-list + tuple-IN + dynamic INSERT...ON CONFLICT all work; idempotent re-insert.');
} else {
  fail(`final count ${total.rows[0].c}, expected 1`);
}
