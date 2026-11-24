// Validate the v14 yad2_ prefix migration against the proto DB (which already has
// the 9 tables renamed to yad2_*). Recreates the prefixed indexes + views the way
// runMigrations() does, then queries every prefixed view to confirm it works.
//
// Usage: node tools/validate-v14-prefix.mjs [dbfile]
import { readFileSync, unlinkSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const DB = process.argv[2] || '/tmp/migproto.db';
// When no real prefixed DB is passed, build a fresh proto ourselves (the default
// /tmp/migproto.db is otherwise a stale empty file — nothing else generates it).
const BOOTSTRAP = !process.argv[2];
const SCHEMA = new URL('../sql/schema/', import.meta.url).pathname;

// ---- mirror migrations.js: P, the object allow-list, pfx() ----
const P = 'yad2_';
const YAD2_OBJECTS = [
  'collection_effort',
  'vehicles_cars_results_all_snapshot', 'vehicles_cars_items_all_snapshot',
  'realestate_results_all_snapshot', 'realestate_recommendations_listings_all_snapshot',
  'market_riding_tool_results_all_snapshot',
  'realestate_dates_by_token', 'vehicles_cars_united_mat', 'vehicles_cars_filter_agg',
  'vehicles_cars_results_all', 'vehicles_cars_items_all', 'realestate_results',
  'realestate_recommendations_listings', 'market_riding_tool_results',
  'vehicles_cars_results_fst', 'vehicles_cars_items_fst', 'realestate_results_fst',
  'market_riding_tool_results_fst', 'vehicles_cars_united_live', 'pipeline_coverage',
  'collection_effort_pkey',
  'vehicles_cars_results_all_snapshot_token_idx', 'vehicles_cars_results_all_snapshot_seen_at_idx',
  'vehicles_cars_results_all_snapshot_token_seen_at_uidx', 'vehicles_cars_results_all_snapshot_token_seen_desc_idx',
  'vehicles_cars_items_all_snapshot_token_idx', 'vehicles_cars_items_all_snapshot_seen_at_idx',
  'vehicles_cars_items_all_snapshot_token_seen_at_uidx',
  'realestate_results_all_snapshot_token_seen_uidx', 'realestate_results_all_snapshot_seen_at_idx',
  'realestate_recs_token_seen_uidx', 'market_riding_tool_results_token_seen_uidx',
  'vcum_mfr_idx', 'vcum_model_idx', 'vcum_year_idx', 'vcum_price_idx',
];
const RULES = [...YAD2_OBJECTS].sort((a, b) => b.length - a.length)
  .map((n) => [new RegExp(`(?<![A-Za-z0-9_])(?<!yad2_)${n}(?![A-Za-z0-9_])`, 'g'), P + n]);
const pfx = (sql) => RULES.reduce((s, [re, rep]) => s.replace(re, rep), sql);
const clean = (r) => r.replace(/^[ \t]*--.*$/gm, '').replace(/public\./g, '').trim();
const YAD2_SCHEMA = new URL('../apps/yad2/schema/', import.meta.url).pathname;
const read = (f) => { try { return readFileSync(SCHEMA + f, 'utf8'); } catch { return readFileSync(YAD2_SCHEMA + f, 'utf8'); } };

function run(sql) {
  for (const st of sql.split(';').map(s => s.trim()).filter(Boolean)) {
    try { execFileSync('sqlite3', [DB], { input: st + ';', encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }); }
    catch (e) { console.error('FAIL on:', st.slice(0, 90), '\n ', (e.stderr || e.message).toString().slice(0, 160)); process.exit(1); }
  }
}

// Build the PREFIXED base tables (what runMigrations leaves behind after v14) so
// the prefixed indexes/views below have real tables to attach to. r stays shared
// (unprefixed). Skipped when a real prefixed DB is passed as argv[2].
if (BOOTSTRAP) {
  try { if (existsSync(DB)) unlinkSync(DB); } catch {}
  run(clean(read('r.TABLE.sql')));
  for (const t of [
    'collection_effort.TABLE.sql',
    'vehicles_cars_results_all_snapshot.TABLE.sql', 'vehicles_cars_items_all_snapshot.TABLE.sql',
    'realestate_results_all_snapshot.TABLE.sql', 'realestate_recommendations_listings_all_snapshot.TABLE.sql',
    'market_riding_tool_results_all_snapshot.TABLE.sql',
  ]) run(pfx(clean(read(t))));
  // matview-style tables come from inline consts in migrations.js (no .sql file);
  // the fst views join them, so create their (prefixed) shells too.
  const migSrc = readFileSync(new URL('../src/db/migrations.js', import.meta.url).pathname, 'utf8');
  const cb = (n) => migSrc.match(new RegExp('const ' + n + ' = `([\\s\\S]*?)`;', 'm'))[1];
  for (const c of ['VEHICLES_CARS_UNITED_MAT', 'VEHICLES_CARS_FILTER_AGG', 'REALESTATE_DATES_BY_TOKEN']) {
    run(pfx(clean(cb(c))));
  }
}

// Recreate prefixed indexes (the yad2 ones) + the market unique index.
const idxFiles = [
  'results_all_snapshot_token_idx.INDEX.sql', 'results_all_snapshot_seen_at_idx.INDEX.sql',
  'results_all_snapshot_token_seen_at_uidx.INDEX.sql', 'results_all_snapshot_token_seen_desc_idx.INDEX.sql',
  'items_all_snapshot_token_idx.INDEX.sql', 'items_all_snapshot_seen_at_idx.INDEX.sql',
  'items_all_snapshot_token_seen_at_uidx.INDEX.sql',
  'realestate_results_all_snapshot_token_seen_uidx.INDEX.sql', 'realestate_results_all_snapshot_seen_at_idx.INDEX.sql',
  'realestate_recs_token_seen_uidx.INDEX.sql',
  'collection_effort.collection_effort_pkey.CONSTRAINT.sql',
];
for (const f of idxFiles) run(pfx(clean(read(f))));
run(`CREATE UNIQUE INDEX IF NOT EXISTS ${P}market_riding_tool_results_token_seen_uidx ON ${P}market_riding_tool_results_all_snapshot (token, seen_at DESC)`);

// Recreate prefixed views.
const viewFiles = ['vehicles_cars_results_all', 'vehicles_cars_items_all', 'realestate_results',
  'realestate_recommendations_listings', 'market_riding_tool_results',
  'vehicles_cars_results_fst', 'vehicles_cars_items_fst', 'realestate_results_fst', 'market_riding_tool_results_fst'];
for (const v of viewFiles) run(pfx(clean(read(v + '.VIEW.sql'))));

// Query every prefixed view to confirm it resolves against the renamed tables.
const out = execFileSync('sqlite3', [DB], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, input: `
.mode list
SELECT 'yad2_realestate_results_fst', COUNT(*) FROM yad2_realestate_results_fst;
SELECT 'yad2_vehicles_cars_results_fst', COUNT(*) FROM yad2_vehicles_cars_results_fst;
SELECT 'yad2_market_riding_tool_results_fst', COUNT(*) FROM yad2_market_riding_tool_results_fst;
SELECT 'yad2_realestate_results(base view over r)', COUNT(*) FROM yad2_realestate_results LIMIT 1;
SELECT 'shared r untouched', COUNT(*) FROM r;
SELECT 'prefixed objects total', COUNT(*) FROM sqlite_master WHERE name LIKE 'yad2!_%' ESCAPE '!';
SELECT 'leftover OLD-named yad2 objects (should be 0)', COUNT(*) FROM sqlite_master
  WHERE type IN ('table','view','index') AND name NOT LIKE 'yad2!_%' ESCAPE '!'
    AND name NOT LIKE 'sqlite_%'
    AND name NOT IN ('r','_meta','log','p2p_seeds','p2p_peer_names','p2p_seed_peers','r_ts_idx','log_ts_idx','log_source_idx')
    AND name NOT LIKE 'scraper%';
` });
console.log(out);
console.log('✅ v14 prefix migration: prefixed views/indexes created + queryable against renamed tables.');
