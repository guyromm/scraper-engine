// Replicate src/db/migrations.js EXACTLY: cleanSql() + execStatements()' naive
// split-on-';' per statement, run each separately against one persistent SQLite DB.
//
// This is the harness that catches the ';'-inside-a-comment class of bug: feeding
// the whole script to sqlite3 at once (the other validators) hides it because
// sqlite3 treats '--' as a comment to end-of-line — but execStatements splits on
// every ';', including one inside a surviving (indented) comment, cutting a
// statement in half → "incomplete input" → migration ROLLBACK → only _meta exists.
//
// Usage: node tools/validate-execstatements.mjs
import { readFileSync, unlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pgToSqlite } from '../src/db/sqlite-dialect.js';

const DIR = new URL('../sql/schema/', import.meta.url).pathname;
const YAD2_DIR = new URL('../apps/yad2/schema/', import.meta.url).pathname;
const read = (f) => { try { return readFileSync(DIR + f, 'utf8'); } catch { return readFileSync(YAD2_DIR + f, 'utf8'); } };
// MUST match migrations.js cleanSql exactly (incl. stripping indented comments).
const cleanSql = (raw) =>
  pgToSqlite(raw.replace(/^[ \t]*--.*$/gm, '').replace(/public\./g, '')).trim();
const migSrc = readFileSync(new URL('../src/db/migrations.js', import.meta.url).pathname, 'utf8');
const cb = (n) => {
  const m = migSrc.match(new RegExp('const ' + n + ' = `([\\s\\S]*?)`;', 'm'));
  if (!m) throw new Error('missing const ' + n);
  return m[1];
};

const dbf = '/tmp/execstatements-test.db';
try { unlinkSync(dbf); } catch {}

// execStatements: split on ';', trim, drop empties, run each.
function execStatements(label, sql) {
  const stmts = sql.split(';').map(s => s.trim()).filter(s => s.length > 0);
  for (const st of stmts) {
    try {
      execFileSync('sqlite3', [dbf], { input: st + ';', encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    } catch (e) {
      console.error(`❌ FAIL [${label}] on statement:\n${st.slice(0, 300)}\n--- ERR: ${(e.stderr || e.message).toString().slice(0, 300)}`);
      process.exit(1);
    }
  }
}

// Mirror runMigrations() order exactly. Run the WHOLE build TWICE against the same
// DB: the second pass is the "boot 2" scenario where bare CREATE TABLE threw
// "table r already exists" and rolled the migration back. Both passes must succeed.
function buildOnce() {
execStatements('_meta', cb('META_TABLE'));
const tableFiles = [
  'r.TABLE.sql', 'r_ts_idx.INDEX.sql',
  'collection_effort.TABLE.sql', 'collection_effort.collection_effort_pkey.CONSTRAINT.sql',
  'vehicles_cars_results_all_snapshot.TABLE.sql',
  'results_all_snapshot_token_idx.INDEX.sql', 'results_all_snapshot_seen_at_idx.INDEX.sql',
  'results_all_snapshot_token_seen_at_uidx.INDEX.sql', 'results_all_snapshot_token_seen_desc_idx.INDEX.sql',
  'vehicles_cars_items_all_snapshot.TABLE.sql',
  'items_all_snapshot_token_idx.INDEX.sql', 'items_all_snapshot_seen_at_idx.INDEX.sql',
  'items_all_snapshot_token_seen_at_uidx.INDEX.sql',
  'realestate_results_all_snapshot.TABLE.sql',
  'realestate_results_all_snapshot_token_seen_uidx.INDEX.sql', 'realestate_results_all_snapshot_seen_at_idx.INDEX.sql',
  'realestate_recommendations_listings_all_snapshot.TABLE.sql', 'realestate_recs_token_seen_uidx.INDEX.sql',
  'market_riding_tool_results_all_snapshot.TABLE.sql',
];
for (const f of tableFiles) execStatements(f, cleanSql(read(f)));
execStatements('mkt_uidx', 'CREATE UNIQUE INDEX IF NOT EXISTS market_riding_tool_results_token_seen_uidx ON market_riding_tool_results_all_snapshot (token, seen_at DESC)');
for (const c of ['LOG_TABLE', 'VEHICLES_CARS_UNITED_MAT', 'VEHICLES_CARS_FILTER_AGG', 'REALESTATE_DATES_BY_TOKEN', 'P2P_SEEDS_TABLE', 'P2P_PEER_NAMES_TABLE', 'P2P_SEED_PEERS_TABLE']) execStatements(c, cb(c));
// migrations.js DROPs every view before re-creating (views aren't IF NOT EXISTS).
for (const v of ['vehicles_cars_results_all', 'vehicles_cars_items_all', 'realestate_results', 'realestate_recommendations_listings', 'market_riding_tool_results', 'vehicles_cars_results_fst', 'vehicles_cars_items_fst', 'realestate_results_fst', 'market_riding_tool_results_fst']) execStatements('drop ' + v, `DROP VIEW IF EXISTS ${v}`);
for (const f of ['vehicles_cars_results_all.VIEW.sql', 'vehicles_cars_items_all.VIEW.sql', 'realestate_results.VIEW.sql', 'realestate_recommendations_listings.VIEW.sql', 'market_riding_tool_results.VIEW.sql', 'vehicles_cars_results_fst.VIEW.sql', 'vehicles_cars_items_fst.VIEW.sql', 'realestate_results_fst.VIEW.sql', 'market_riding_tool_results_fst.VIEW.sql']) execStatements(f, cleanSql(read(f)));
execStatements('VEHICLES_CARS_UNITED_LIVE', cb('VEHICLES_CARS_UNITED_LIVE'));
execStatements('PIPELINE_COVERAGE', cb('PIPELINE_COVERAGE'));
execStatements('COLLECTION_EFFORT_SEED', cb('COLLECTION_EFFORT_SEED'));
}

buildOnce();   // boot 1 (fresh DB)
buildOnce();   // boot 2 (re-run — must NOT throw "table r already exists")

// Verify final state.
const out = execFileSync('sqlite3', [dbf], {
  input: "SELECT count(*) FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%'; SELECT COUNT(*) FROM collection_effort;",
  encoding: 'utf8',
});
const [objs, efforts] = out.trim().split('\n').map(Number);
try { unlinkSync(dbf); } catch {}

if (objs >= 25 && efforts === 16) {
  console.log(`✅ EXECSTATEMENTS OK — ${objs} tables+views created, ${efforts} efforts seeded, statement-by-statement (mirrors the real worker).`);
} else {
  console.error(`❌ unexpected final state: ${objs} objects, ${efforts} efforts`);
  process.exit(1);
}
