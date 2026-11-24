// Phase 7 stress test: the 236k-row ingest that fails on PGlite (WAL-flush overrun
// → "xlog flush request not satisfied" → lost chunks). Reproduce the ingest's
// chunked INSERT...ON CONFLICT pattern against a real on-disk SQLite file and
// confirm ALL rows land with NO failures. This is the core proof the migration
// removes the pain point.
//
// Usage: node tools/validate-bulk-ingest.mjs
import { readFileSync, unlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pgToSqlite } from '../src/db/sqlite-dialect.js';

const DIR = new URL('../sql/schema/', import.meta.url).pathname;
const YAD2_DIR = new URL('../apps/yad2/schema/', import.meta.url).pathname;
const read = (f) => { try { return readFileSync(DIR + f, 'utf8'); } catch { return readFileSync(YAD2_DIR + f, 'utf8'); } };
const cleanSql = (raw) => pgToSqlite(raw.replace(/^--.*$/gm, '').replace(/public\./g, '')).trim();

const dbf = '/tmp/bulk-ingest-test.db';
try { unlinkSync(dbf); } catch {}

const N = 236_000;
const CHUNK = 500;   // matches INGEST_BATCH

// Schema: just the realestate snapshot table + its unique index (the one that
// failed to ingest on PGlite). Build with the real dialect-translated DDL.
const schema =
  cleanSql(read('realestate_results_all_snapshot.TABLE.sql')) + ';\n' +
  cleanSql(read('realestate_results_all_snapshot_token_seen_uidx.INDEX.sql')) + ';\n' +
  cleanSql(read('realestate_results_all_snapshot_seen_at_idx.INDEX.sql')) + ';\n';

execFileSync('sqlite3', [dbf], { input: schema, encoding: 'utf8' });

// Generate N rows as chunked INSERT...ON CONFLICT statements (mirrors snapshotIngest:
// 500-row multi-VALUES INSERT, ON CONFLICT(token,seen_at) DO NOTHING). Each row has
// a unique (token, seen_at). A realistic JSON blob in v to exercise TEXT storage.
function buildChunks() {
  let sql = 'PRAGMA journal_mode=TRUNCATE; PRAGMA synchronous=NORMAL;\n';
  sql += 'BEGIN;\n';
  for (let base = 0; base < N; base += CHUNK) {
    const vals = [];
    for (let i = base; i < Math.min(base + CHUNK, N); i++) {
      const seen = new Date(1700000000000 + i * 1000).toISOString();
      const v = `{"token":"tok${i}","price":${100000 + i}}`;
      vals.push(`('${seen}', ${i}, 'rent', 'tok${i}', ${i}, ${4000 + (i % 5000)}, json('${v}'), 'local')`);
    }
    sql += `INSERT INTO realestate_results_all_snapshot
      (seen_at, r_id, kind, token, order_id, monthly_rent, v, import_source)
      VALUES ${vals.join(',')}
      ON CONFLICT (token, seen_at) DO NOTHING;\n`;
    // periodic commit boundary every 50 chunks (25k rows) like batched transactions
    if ((base / CHUNK) % 50 === 49) sql += 'COMMIT;\nBEGIN;\n';
  }
  sql += 'COMMIT;\n';
  sql += "SELECT COUNT(*) AS total FROM realestate_results_all_snapshot;\n";
  // Re-ingest the same rows (idempotency check — should insert 0 more).
  return sql;
}

const t0 = Date.now();
const lastLine = (s) => s.trim().split('\n').filter(Boolean).pop();
const out = execFileSync('sqlite3', [dbf], { input: buildChunks(), encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 });
const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
const total = parseInt(lastLine(out), 10);

console.log(`Inserted/loaded ${total} rows in ${elapsed}s (${CHUNK}-row chunks, ${Math.ceil(N / CHUNK)} INSERTs).`);

// Idempotency: re-run the same ingest, confirm count unchanged (ON CONFLICT works).
const out2 = execFileSync('sqlite3', [dbf], {
  input: buildChunks(), encoding: 'utf8', maxBuffer: 512 * 1024 * 1024,
});
const total2 = parseInt(lastLine(out2), 10);

// Spot-check a fst-style dedup query runs over the bulk table.
const dedupOut = execFileSync('sqlite3', [dbf], {
  input: "SELECT COUNT(*) FROM (SELECT token, ROW_NUMBER() OVER (PARTITION BY token ORDER BY seen_at DESC) rn FROM realestate_results_all_snapshot) WHERE rn=1;",
  encoding: 'utf8',
});

if (total === N && total2 === N) {
  console.log(`Re-ingest idempotent: still ${total2} rows (ON CONFLICT DO NOTHING worked).`);
  console.log(`Distinct-token dedup over ${N} rows: ${dedupOut.trim()} tokens.`);
  console.log(`\n✅ BULK INGEST OK — ${N} rows ingested + re-ingested with ZERO failures.`);
  console.log(`   (This is the exact workload that failed on PGlite with "xlog flush request not satisfied".)`);
} else {
  console.error(`❌ row count mismatch: got ${total} (expected ${N}), re-ingest ${total2}`);
  process.exit(1);
}
try { unlinkSync(dbf); } catch {}
