// Validate the ported SQLite schema + views against a real sqlite3 (better-sqlite3
// if available, else the sqlite3 CLI). Loads tables (dialect-translated) and all
// 11 views (hand-ported, loaded verbatim), inserts sample r rows with realistic
// JSON, and SELECTs from every view to confirm they parse and execute.
//
// Usage: node tools/validate-views.mjs
import { readFileSync, readdirSync, writeFileSync, unlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pgToSqlite } from './sqlite-dialect.mjs';

const SCHEMA_DIR = new URL('../sql/schema/', import.meta.url).pathname;
const YAD2_SCHEMA_DIR = new URL('../apps/yad2/schema/', import.meta.url).pathname;

function read(f) {
  try { return readFileSync(SCHEMA_DIR + f, 'utf8'); }
  catch { return readFileSync(YAD2_SCHEMA_DIR + f, 'utf8'); }
}

// strip comment lines + public. (same as migrations.js cleanSql)
function cleanSql(raw) {
  return raw.replace(/^[ \t]*--.*$/gm, '').replace(/public\./g, '').trim();
}

// Tables/indexes/constraints: dialect-translate. Views: already hand-ported.
const TABLE_FILES = [
  'r.TABLE.sql',
  'collection_effort.TABLE.sql',
  'vehicles_cars_results_all_snapshot.TABLE.sql',
  'vehicles_cars_items_all_snapshot.TABLE.sql',
  'realestate_results_all_snapshot.TABLE.sql',
  'realestate_recommendations_listings_all_snapshot.TABLE.sql',
  'market_riding_tool_results_all_snapshot.TABLE.sql',
];
const VIEW_FILES = readdirSync(SCHEMA_DIR).filter(f => f.endsWith('.VIEW.sql'));

// Extra tables the views reference that live as inline DDL in migrations.js.
const EXTRA_TABLES = `
CREATE TABLE IF NOT EXISTS vehicles_cars_united_mat (
  r_id INTEGER, token TEXT PRIMARY KEY, seen_at TEXT, manufacturer TEXT, model TEXT,
  sub_model TEXT, year INTEGER, km INTEGER, price INTEGER, hand INTEGER, gear_box TEXT,
  engine_type TEXT, engine_volume INTEGER, horse_power INTEGER, city TEXT, area TEXT,
  top_area TEXT, area_id INTEGER, top_area_id INTEGER, color TEXT, body_type TEXT,
  seats INTEGER, doors INTEGER, test_date TEXT, created_at TEXT, updated_at TEXT,
  contact_name TEXT, contact_phone TEXT, cover_image TEXT, description TEXT,
  category_id INTEGER, subcategory_id INTEGER, customer_id TEXT, priority INTEGER,
  filter_tags TEXT, car_tags TEXT, installment_monthly INTEGER, above_price INTEGER,
  fuel_consumption REAL, dwell_hours REAL, age_hours REAL, discovered_at TEXT
);
CREATE TABLE IF NOT EXISTS realestate_dates_by_token (
  token TEXT PRIMARY KEY, kind TEXT, created_at TEXT, updated_at TEXT,
  rebounced_at TEXT, ends_at TEXT, entrance_date TEXT, entrance_flexible INTEGER
);
`;

// Build the full schema script.
let script = 'PRAGMA foreign_keys=OFF;\n';
for (const f of TABLE_FILES) {
  script += pgToSqlite(cleanSql(read(f))) + ';\n';
}
script += EXTRA_TABLES + '\n';
// fst views depend on the *_all views and snapshot tables; load all, order-agnostic
// by loading non-fst then fst. SQLite views are lazily bound so order is flexible,
// but CREATE VIEW validates referenced tables exist, not other views.
const nonFst = VIEW_FILES.filter(f => !f.includes('_fst'));
const fst = VIEW_FILES.filter(f => f.includes('_fst'));
for (const f of [...nonFst, ...fst]) {
  // strip leading "-- view:" comment line; keep body verbatim (already ported)
  script += cleanSql(read(f)) + ';\n';
}

// Realistic sample rows.
const carsJson = JSON.stringify({
  pageProps: {
    dehydratedState: {
      queries: [{
        state: {
          data: {
            private: [{
              token: 'abc', adNumber: 1, orderId: 10, adType: 'private', price: 50000, km: 80000,
              hand: { id: 2 }, vehicleDates: { yearOfProduction: 2018 }, manufacturer: { text: 'Toyota', id: 19 },
              model: { text: 'Corolla', id: 5 }, dates: { createdAt: '2024-01-01', updatedAt: '2024-02-01' },
            }],
            commercial: [{ token: 'def', adNumber: 2, price: 60000 }],
          },
        },
      }],
    },
  },
});
const realestateFeed = JSON.stringify({
  data: {
    markers: [{
      token: 'r1', adType: 'private', price: 4500,
      address: { city: { text: 'TLV' } },
      additionalDetails: { roomsCount: 3 },
    }],
  },
});
const ridingJson = JSON.stringify({
  pageProps: {
    initialFeed: {
      items: [{ adId: 'k1', id: 100, title: 'Saddle', price: 200, condition: { textHeb: 'חדש' } }],
    },
  },
});

const seedRows = `
INSERT INTO r (id, ts, s, v, url, page_url) VALUES
 (1, '2024-03-01T10:00:00Z', 200, json('${carsJson.replace(/'/g, "''")}'), 'https://www.yad2.co.il/_next/data/X/vehicles/cars.json?page=3', 'https://www.yad2.co.il/vehicles/cars?page=3'),
 (2, '2024-03-01T11:00:00Z', 200, json('${realestateFeed.replace(/'/g, "''")}'), 'https://gw.yad2.co.il/realestate-feed/rent/map?page=2', 'https://www.yad2.co.il/realestate/rent?page=2'),
 (3, '2024-03-01T12:00:00Z', 200, json('${ridingJson.replace(/'/g, "''")}'), 'https://www.yad2.co.il/_next/data/X/market/collections/sports-and-leisure_riding-tool.json', 'https://www.yad2.co.il/market/x');
`;

const tmp = '/tmp/validate-views.sql';
const dbf = '/tmp/validate-views.db';
try { unlinkSync(dbf); } catch {}

const probes = VIEW_FILES.map(f => {
  const name = f.replace('.VIEW.sql', '');
  return `SELECT '${name}' AS view, COUNT(*) AS n FROM ${name};`;
}).join('\n');

writeFileSync(tmp, script + seedRows + '\n.headers on\n.mode column\n' + probes + '\n');

try {
  const out = execFileSync('sqlite3', [dbf], { input: readFileSync(tmp, 'utf8'), encoding: 'utf8' });
  console.log(out);
  console.log('\n✅ ALL VIEWS LOADED AND QUERIED — no parse/bind errors.');
} catch (e) {
  console.error('❌ sqlite3 reported an error:\n');
  console.error(e.stdout || '');
  console.error(e.stderr || e.message);
  process.exit(1);
}
