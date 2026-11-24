#!/usr/bin/env node
// Dump settings/config table rows from the live PGlite database into
// sql/config/ as INSERT ... ON CONFLICT statements.
//
// These are tables whose rows represent configuration (not collected data)
// and should be version-controlled so gen_pgdata.mjs and migrations.js
// can seed them reproducibly.
//
// Usage:
//   ./pg_config_dump              # dump to sql/config/
//   ./pg_config_dump --stdout     # print to stdout instead

import { execFileSync } from 'child_process';
import { mkdirSync, writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const PSQL = join(__dirname, 'db.mjs');
// Config also split by ownership: extension-level (_meta) → sql/config/;
// scraper-level (collection_effort) → apps/<slug>/config/.
const EXT_CONFIG_DIR = join(ROOT, 'sql', 'config');
const YAD2_CONFIG_DIR = join(ROOT, 'apps', 'yad2', 'config');

// ---- Config tables and how to dump them ----
// Each entry: { table, pk, cols (to dump — omit runtime-only fields) }

// Instance-specific _meta keys that must NOT appear in the extension-level template.
// p2p_* are runtime peer state (peer IDs, analysis cache). The *_watermark keys are
// yad2 SCRAPER runtime cursors (snapshot/dates progress) — pure RUNTIME state, so they
// are NOT seeded into ANY config (engine or scraper). Seeding them made
// instantiateScraper reset the live watermarks back to dump-time on every boot; the
// snapshot/dates jobs initialise and advance them on their own.
//
// RULE OF THUMB (learned the hard way — 2026-07-20): sql/config/_meta.sql is a REPRODUCIBLE
// TEMPLATE, not a snapshot of a running instance. Anything a running worker WRITES on its own
// (peer IDs, download-attempt maps, rollup/materialize watermarks, build markers, per-instance
// P2P toggles) is RUNTIME STATE and must NEVER be dumped — it would bake this instance's transient
// state into git and reset it back on every boot. When unsure whether a key is config or runtime:
// if the worker (not a human authoring a default) is the one that sets it, it's runtime → exclude.
const META_EXCLUDE_KEYS = [
  'p2p_display_name',
  'p2p_active_seeds',
  'p2p_analyze_results',
  'p2p_completed_dl_keys',
  'p2p_last_attempt_tf',   // runtime: last P2P download-attempt timestamps per table:flavor
  'p2p_auto_download',     // runtime: per-instance auto-download config (bootstrap/user sets it live)
  'p2p_auto_pull_enabled', // runtime: per-instance auto-pull master toggle
  'bootstrap_applied',     // runtime: one-shot bootstrap guard (per fresh install)
  'mat_watermark',
  'realestate_dates_watermark',
  'running_build',         // runtime: which build the worker booted (build-freshness marker)
  'bot_wall_state',        // runtime: set when worker tabs are held at a captcha, deleted when clear
];
// Runtime/app keys with a dynamic suffix or app namespace — exclude by prefix. sql/config/_meta.sql
// is ENGINE config only; an APP's _meta settings (e.g. fb_autocollect) are the app's own state and
// must NOT pollute the engine config. App prefixes are added dynamically below from the scraper
// table (any installed app's tablePrefix), so a new app never leaks without a code change.
//   snaptbl_ver:<table>   — snapshot-table change counters (bumped every snapshot)
//   mat_wm:<table>        — generic materialized-refresh watermarks (per matview)
//   rollup_wm:<table>     — generic rollup-job watermarks (per rollup, e.g. fb_queue_stats_ts) [was MISSING → leaked]
//   sw_*                  — service-worker runtime markers
//   p2p_                  — ALL other p2p_* runtime peer state not caught by the exact-key list above
//   mat_lastrun:<target>  — last-run timestamps for materialized refreshes (worker-written)
const META_EXCLUDE_PREFIXES = ['snaptbl_ver:', 'mat_wm:', 'mat_lastrun:', 'rollup_wm:', 'sw_', 'p2p_'];

// ---- SECRETS: DENY BY DEFAULT, BY PATTERN (2026-08-12) ----------------------------------------
//
// The exclusion lists above reason entirely about RUNTIME vs CONFIG. Secrecy was never a category,
// so `log_master_secret` — the AES key for the encrypted log system — was dumped verbatim into
// sql/config/_meta.sql and STAGED for commit. It was caught by eye at the last moment; it is not
// in git history. That is luck, not a control.
//
// A named exclusion would not fix this: the NEXT secret gets a new name and leaks the same way.
// So this matches by PATTERN and denies by DEFAULT — a key that looks like a credential is dropped
// unless explicitly allow-listed below. A leaked secret is unrecoverable (git history is forever,
// and it must then be rotated everywhere), whereas a wrongly-dropped config key is a one-line fix.
// The asymmetry justifies being aggressive.
const SECRET_PATTERNS = [
  /secret/i, /password/i, /passwd/i, /_pw$/i,
  /token/i, /api[_-]?key/i, /auth/i, /credential/i,
  /private[_-]?key/i, /\bkey$/i, /bearer/i, /session/i, /cookie/i,
];
// Keys that MATCH a pattern but are provably not sensitive — e.g. a version counter that merely has
// "secret" in its name. Keep this list short and justify every entry.
const SECRET_ALLOWLIST = new Set([
  'log_master_secret_v',   // version NUMBER of the secret, not the secret itself
]);

/** True when a _meta key looks like a credential and is not explicitly allow-listed. */
function isSecretKey(key) {
  if (SECRET_ALLOWLIST.has(key)) return false;
  return SECRET_PATTERNS.some((re) => re.test(key));
}
// Every installed app's tablePrefix is an app namespace for its _meta keys (fb_, yad2_, …).
// Exclude those so app settings stay out of the engine config. (Engine keys have no app prefix.)
// NB: this MUST run after query() is defined and inside main() — a previous version called query()
// at module top-level (before its declaration), so the try ALWAYS threw and the app-prefix
// exclusion silently never ran — a second reason fb_/yad2_ keys leaked into engine config.
function addAppPrefixExclusions() {
  try {
    const apps = query(`SELECT DISTINCT table_prefix FROM scraper WHERE table_prefix IS NOT NULL AND table_prefix != '' AND id != 'engine'`);
    for (const a of apps) if (a.table_prefix && !META_EXCLUDE_PREFIXES.includes(a.table_prefix)) META_EXCLUDE_PREFIXES.push(a.table_prefix);
  } catch { /* scraper table absent — engine-only DB */ }
}

// `table` is the name written into sql/config/*.sql (the UNPREFIXED logical name,
// matching sql/schema/* — migrations.js applies pfx() to add yad2_ at build time).
// `readTable` (optional) is the actual LIVE table to SELECT from; defaults to `table`.
// yad2-owned config tables were renamed to yad2_* in schema v14, so their live name
// is prefixed while the dumped file stays unprefixed for the pfx() round-trip.
const CONFIG_TABLES = [
  {
    table: '_meta',
    outDir: EXT_CONFIG_DIR,            // extension-level config
    pk: ['key'],
    cols: ['key', 'value'],
    // whereFn (not a static string): evaluated in main() AFTER addAppPrefixExclusions() has run,
    // so the app-prefix exclusions (fb_, yad2_, …) are actually applied. A static string built at
    // module-init would freeze the exclude list before the DB is queried.
    whereFn: () => `key NOT IN (${META_EXCLUDE_KEYS.map(k => `'${k}'`).join(', ')})`
      + META_EXCLUDE_PREFIXES.map(p => ` AND key NOT LIKE '${p}%'`).join(''),
    onConflict: (pk) => `ON CONFLICT (${pk}) DO UPDATE SET value = EXCLUDED.value`,
  },
  {
    table: 'collection_effort',
    readTable: 'yad2_collection_effort',
    outDir: YAD2_CONFIG_DIR,           // yad2 scraper config
    pk: ['effort'],
    cols: [
      'effort', 'path_prefix', 'enter_items', 'enabled', 'pace_ms',
      'item_dedup_snapshot', 'item_dedup_recent', 'worker', 'feed_page_cap',
    ],
    onConflict: (pk) =>
      `ON CONFLICT (${pk}) DO UPDATE SET\n` +
      `  path_prefix = EXCLUDED.path_prefix,\n` +
      `  enter_items = EXCLUDED.enter_items,\n` +
      `  enabled = EXCLUDED.enabled,\n` +
      `  pace_ms = EXCLUDED.pace_ms,\n` +
      `  item_dedup_snapshot = EXCLUDED.item_dedup_snapshot,\n` +
      `  item_dedup_recent = EXCLUDED.item_dedup_recent,\n` +
      `  worker = EXCLUDED.worker,\n` +
      `  feed_page_cap = EXCLUDED.feed_page_cap`,
  },
];

// ---- Helpers ----

function query(sql) {
  const raw = execFileSync('node', [PSQL, '--json', sql], {
    encoding: 'utf8',
    cwd: ROOT,
  });
  return JSON.parse(raw);
}

function sqlLiteral(val) {
  if (val === null || val === undefined || val === '') return 'NULL';
  if (typeof val === 'boolean' || val === 'true' || val === 'false') return String(val);
  if (typeof val === 'number') return String(val);
  // Quote strings, escape single quotes
  return "'" + String(val).replace(/'/g, "''") + "'";
}

function buildInsert(spec, rows) {
  if (!rows.length) return `-- ${spec.table}: (empty)\n`;

  // SECRET GUARD — the LAST line of defence, at the single choke point every dumped row passes
  // through. Placed here rather than in the per-table WHERE clause on purpose:
  //   1. it protects EVERY table, not just _meta (a future config table with a token is covered);
  //   2. it cannot be bypassed by a table spec that forgets to include the exclusion;
  //   3. the WHERE clause is SQL — expressing these patterns there would be fragile.
  // A dropped key is REPORTED, never silent: a silent exclusion is its own class of bug (the
  // app-prefix exclusion once threw and silently never ran, which is why fb_/yad2_ keys leaked).
  const kept = [];
  for (const row of rows) {
    const keyCol = spec.pk?.[0];
    const k = keyCol ? String(row[keyCol] ?? '') : '';
    if (k && isSecretKey(k)) {
      console.warn(`  [config-dump] SECRET WITHHELD: ${spec.table}.${k} — not written to config. `
        + 'It stays in the live DB; the template must never carry a credential.');
      continue;
    }
    kept.push(row);
  }
  if (!kept.length) return `-- ${spec.table}: (empty after secret filtering)\n`;
  rows = kept;

  const colList = spec.cols.join(', ');
  const valueRows = rows.map(row =>
    '  (' + spec.cols.map(c => sqlLiteral(row[c])).join(', ') + ')'
  );

  const pk = spec.pk.join(', ');
  const conflict = spec.onConflict(pk);

  return (
    `INSERT INTO ${spec.table} (${colList})\nVALUES\n` +
    valueRows.join(',\n') + '\n' +
    conflict + ';\n'
  );
}

// ---- Main ----

function main() {
  const toStdout = process.argv.includes('--stdout');

  // Populate app-prefix exclusions from the live scraper table BEFORE building any WHERE clause,
  // so an app's _meta keys (fb_*, yad2_*) never leak into the engine's sql/config/_meta.sql.
  addAppPrefixExclusions();

  const outputs = [];

  for (const spec of CONFIG_TABLES) {
    const selectCols = spec.cols.join(', ');
    const orderBy = spec.pk.join(', ');
    const whereExpr = spec.whereFn ? spec.whereFn() : spec.where;
    const whereClause = whereExpr ? ` WHERE ${whereExpr}` : '';
    // Read from the live (possibly prefixed) table, write under the unprefixed name.
    const readTable = spec.readTable || spec.table;
    const rows = query(`SELECT ${selectCols} FROM ${readTable}${whereClause} ORDER BY ${orderBy}`);
    // Strip yad2_ from dumped VALUES so sql/config/* stays in unprefixed source form
    // (migrations.js pfx() re-applies the prefix to both the table name and the
    // table-name VALUES at build time). Only when reading from a yad2_ table.
    if (spec.readTable && spec.readTable.startsWith('yad2_')) {
      for (const row of rows) {
        for (const c of spec.cols) {
          if (typeof row[c] === 'string' && row[c].startsWith('yad2_')) row[c] = row[c].slice(5);
        }
      }
    }
    const sql = buildInsert(spec, rows);
    outputs.push({ table: spec.table, filename: `${spec.table}.sql`, sql, outDir: spec.outDir || EXT_CONFIG_DIR });
  }

  if (toStdout) {
    for (const o of outputs) {
      console.log(`-- config: ${o.table}`);
      console.log(o.sql);
    }
    console.error(`${outputs.length} config tables dumped`);
    return;
  }

  for (const o of outputs) {
    mkdirSync(o.outDir, { recursive: true });
    const path = join(o.outDir, o.filename);
    writeFileSync(path, `-- config: ${o.table}\n${o.sql}`);
  }

  console.log(`${outputs.length} config files written:`);
  for (const o of outputs) {
    console.log(`  ${o.outDir.replace(ROOT + '/', '')}/${o.filename}`);
  }

  // NOTE: under SQLite there is NO build-time pgdata.tar.gz. The worker creates an
  // empty DB on first run and runMigrations() reads sql/schema + sql/config directly
  // (config_effort seed is also inlined in migrations.js). Nothing to rebuild here.
  console.log('Done. (No tarball rebuild — SQLite builds the DB at first run from sql/.)');
}

main();
