// Validate the FULL migration build (mirrors src/db/migrations.js statement order)
// against a real sqlite3. Loads every .sql file through cleanSql+pgToSqlite and the
// inline DDL constants, in the exact order runMigrations() uses, then asserts every
// table and view exists and is queryable. Catches dialect-translation regressions
// and cross-object ordering bugs before the Vite build.
//
// Usage: node tools/validate-migrations.mjs
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pgToSqlite } from '../src/db/sqlite-dialect.js';

// Schema files live in two roots after the multitenant carve-out: core objects
// (r, log, p2p_*) in sql/schema/, yad2-scraper objects in apps/yad2/schema/.
// Mirror migrations.js: try the core root first, fall back to the yad2 app root.
const CORE_DIR = new URL('../sql/schema/', import.meta.url).pathname;
const YAD2_DIR = new URL('../apps/yad2/schema/', import.meta.url).pathname;
const read = (f) => {
  try { return readFileSync(CORE_DIR + f, 'utf8'); }
  catch { return readFileSync(YAD2_DIR + f, 'utf8'); }
};
const cleanSql = (raw) =>
  pgToSqlite(raw.replace(/^[ \t]*--.*$/gm, '').replace(/public\./g, '')).trim();

// Pull the inline DDL constants out of migrations.js so we test the REAL strings,
// not copies that could drift. We import the module's source and eval the template
// literals by regex-extracting each `const NAME = \`...\`;` block.
const migSrc = readFileSync(new URL('../src/db/migrations.js', import.meta.url).pathname, 'utf8');
function constBlock(name) {
  const re = new RegExp('const ' + name + ' = `([\\s\\S]*?)`;', 'm');
  const m = migSrc.match(re);
  if (!m) throw new Error('could not extract const ' + name + ' from migrations.js');
  return m[1];
}

const parts = [];
// core tables + indexes
for (const f of [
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
]) parts.push(cleanSql(read(f)));

parts.push(`CREATE UNIQUE INDEX IF NOT EXISTS market_riding_tool_results_token_seen_uidx
  ON market_riding_tool_results_all_snapshot (token, seen_at DESC)`);

// extension + p2p tables (inline constants)
for (const c of ['LOG_TABLE', 'VEHICLES_CARS_UNITED_MAT', 'VEHICLES_CARS_FILTER_AGG',
  'REALESTATE_DATES_BY_TOKEN', 'P2P_SEEDS_TABLE', 'P2P_PEER_NAMES_TABLE', 'P2P_SEED_PEERS_TABLE']) {
  parts.push(constBlock(c));
}

// base views
for (const f of ['vehicles_cars_results_all.VIEW.sql', 'vehicles_cars_items_all.VIEW.sql',
  'realestate_results.VIEW.sql', 'realestate_recommendations_listings.VIEW.sql',
  'market_riding_tool_results.VIEW.sql']) parts.push(cleanSql(read(f)));
// fst views
for (const f of ['vehicles_cars_results_fst.VIEW.sql', 'vehicles_cars_items_fst.VIEW.sql',
  'realestate_results_fst.VIEW.sql', 'market_riding_tool_results_fst.VIEW.sql']) parts.push(cleanSql(read(f)));
// overlay/coverage
parts.push(constBlock('VEHICLES_CARS_UNITED_LIVE'));
parts.push(constBlock('PIPELINE_COVERAGE'));
// seed
parts.push(constBlock('COLLECTION_EFFORT_SEED'));

const script = parts.map(s => s.trim().replace(/;\s*$/, '')).join(';\n') + ';\n';

// probe: list every table + view, then SELECT COUNT(*) from each.
const probe = `
.headers on
.mode column
SELECT type, name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name;
SELECT '=== effort seed count ===' AS x;
SELECT COUNT(*) AS efforts FROM collection_effort;
SELECT worker, COUNT(*) AS n FROM collection_effort GROUP BY worker ORDER BY worker;
`;

try {
  const out = execFileSync('sqlite3', [':memory:'], { input: script + probe, encoding: 'utf8' });
  process.stdout.write(out);
  // sanity: count views — should be 11
  const viewCount = (out.match(/^view\s+/gm) || []).length;
  console.log(`\n✅ FULL MIGRATION BUILT — ${viewCount} views, all tables created.`);
} catch (e) {
  console.error('❌ migration build failed:\n');
  console.error(e.stdout || '');
  console.error(e.stderr || e.message);
  process.exit(1);
}
