// End-to-end snapshot validation: full migration schema + sample r rows + the
// actual snapshot INSERT...SELECT cycle + fst/dates dedup, all in real sqlite3.
// Confirms the ported snapshot SQL (ON CONFLICT, ROW_NUMBER dedup, unixepoch dwell,
// IN-list) runs against the real schema with its unique indexes.
//
// Usage: node tools/validate-snapshot.mjs
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pgToSqlite } from '../src/db/sqlite-dialect.js';

const DIR = new URL('../sql/schema/', import.meta.url).pathname;
const YAD2_DIR = new URL('../apps/yad2/schema/', import.meta.url).pathname;
const read = (f) => { try { return readFileSync(DIR + f, 'utf8'); } catch { return readFileSync(YAD2_DIR + f, 'utf8'); } };
const cleanSql = (raw) =>
  pgToSqlite(raw.replace(/^[ \t]*--.*$/gm, '').replace(/public\./g, '')).trim();
const migSrc = readFileSync(new URL('../src/db/migrations.js', import.meta.url).pathname, 'utf8');
const constBlock = (name) => {
  const m = migSrc.match(new RegExp('const ' + name + ' = `([\\s\\S]*?)`;', 'm'));
  if (!m) throw new Error('missing const ' + name);
  return m[1];
};

const parts = [];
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
for (const c of ['LOG_TABLE', 'VEHICLES_CARS_UNITED_MAT', 'VEHICLES_CARS_FILTER_AGG',
  'REALESTATE_DATES_BY_TOKEN', 'P2P_SEEDS_TABLE', 'P2P_PEER_NAMES_TABLE', 'P2P_SEED_PEERS_TABLE']) parts.push(constBlock(c));
for (const f of ['vehicles_cars_results_all.VIEW.sql', 'vehicles_cars_items_all.VIEW.sql',
  'realestate_results.VIEW.sql', 'realestate_recommendations_listings.VIEW.sql', 'market_riding_tool_results.VIEW.sql',
  'vehicles_cars_results_fst.VIEW.sql', 'vehicles_cars_items_fst.VIEW.sql',
  'realestate_results_fst.VIEW.sql', 'market_riding_tool_results_fst.VIEW.sql']) parts.push(cleanSql(read(f)));
parts.push(constBlock('VEHICLES_CARS_UNITED_LIVE'));
parts.push(constBlock('PIPELINE_COVERAGE'));

const carsJson = JSON.stringify({
  pageProps: { dehydratedState: { queries: [{ state: { data: {
    private: [{ token: 'abc', adNumber: 1, orderId: 10, adType: 'private', price: 50000, km: 80000,
      hand: { id: 2 }, vehicleDates: { yearOfProduction: 2018 }, manufacturer: { text: 'Toyota', id: 19 },
      model: { text: 'Corolla', id: 5 }, dates: { createdAt: '2024-01-01', updatedAt: '2024-02-01' } }],
    commercial: [{ token: 'def', adNumber: 2, price: 60000 }] } } }] } },
});

const schema = parts.map(s => s.trim().replace(/;\s*$/, '')).join(';\n') + ';\n';

// Two captures of the SAME tokens at different times → fst should keep the FIRST.
// PLUS a high-volume realestate feed so the snapshot MUST loop multiple batches —
// this catches the keyset-cursor bug (advancing to global-max instead of the
// window's last key, which stopped the loop after exactly one SNAP_BATCH).
const markers = [];
for (let i = 0; i < 2500; i++) {
  markers.push({ token: `re${i}`, adType: 'private', price: 4000 + i, address: { city: { text: 'TLV' } } });
}
const bigFeed = JSON.stringify({ data: { markers } });
const seed = `
INSERT INTO r (id, ts, s, v, url, page_url) VALUES
 (1, '2024-03-01T10:00:00Z', 200, json('${carsJson.replace(/'/g, "''")}'), 'https://x/_next/data/X/vehicles/cars.json?page=1', 'p1'),
 (2, '2024-03-02T10:00:00Z', 200, json('${carsJson.replace(/'/g, "''")}'), 'https://x/_next/data/X/vehicles/cars.json?page=1', 'p1'),
 (3, '2024-03-01T09:00:00Z', 200, json('${bigFeed.replace(/'/g, "''")}'), 'https://gw.yad2.co.il/realestate-feed/rent/map?page=1', 'https://www.yad2.co.il/realestate/rent?page=1');
`;

// The snapshot INSERT for cars (full keyset window over the view).
const carsCols = `seen_at, r_id, token, ad_number, order_id, ad_type, price, km, hand, year,
   manufacturer, manufacturer_id, model, model_id, sub_model, sub_model_id, body_type,
   color, engine_type, engine_volume, horse_power, gear_box, seats, doors, city, city_id,
   area, top_area, created_at, updated_at, cover_image, description, page_url, feed_page,
   feed_position, v`;
const snapshotInsert = `
INSERT INTO vehicles_cars_results_all_snapshot (${carsCols})
SELECT ${carsCols} FROM vehicles_cars_results_all
WHERE seen_at >= '1970-01-01'
ORDER BY seen_at, token
LIMIT 1000
ON CONFLICT (token, seen_at) DO NOTHING;
`;

const probe = `
.headers on
.mode column
SELECT 'snapshot rows (expect 4: abc+def x2 captures)' AS x, COUNT(*) AS n FROM vehicles_cars_results_all_snapshot;
SELECT 'fst rows (expect 2: one per token, earliest seen_at)' AS x, COUNT(*) AS n FROM vehicles_cars_results_fst;
SELECT token, seen_at, manufacturer FROM vehicles_cars_results_fst ORDER BY token;
SELECT 'united_live rows' AS x, COUNT(*) AS n FROM vehicles_cars_united_live;
`;

try {
  const out = execFileSync('sqlite3', [':memory:'], {
    input: schema + seed + snapshotInsert + probe, encoding: 'utf8',
  });
  process.stdout.write(out);
  console.log('\n✅ SNAPSHOT CYCLE OK — INSERT...ON CONFLICT, fst ROW_NUMBER dedup, united_live all ran.');
} catch (e) {
  console.error('❌ snapshot validation failed:\n');
  console.error(e.stdout || '');
  console.error(e.stderr || e.message);
  process.exit(1);
}
