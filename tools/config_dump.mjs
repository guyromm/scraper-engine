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
//   ./pg_config_dump --host-dump <ops repo>   # this host's live config RECORD -> <ops>/<host>/config/ (see hostDump)

import { execFileSync } from 'child_process';
import { mkdirSync, writeFileSync } from 'fs';
import { join, dirname, resolve } from 'path';
import os from 'os';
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
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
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

// ---- PER-HOST DUMP (2026-11-30, board #5593 / #5608: the maintainer's directive "config changes tracked in git") ----
// `--host-dump DIR` writes THIS host's live configuration to DIR/<hostname>/config/<table>.sql: the engine's
// remotes and _meta (app keys included) and every app's config tables. DIR is the PRIVATE ops repo
// (scraper-engine-ops), never this repo: the engine repo is public (#185/2), and apps/<slug>/config/*.sql is the
// install SEED that applyScraperPackage runs on every new install, so one host's targets must not go there.
// The files are a RECORD (plain INSERTs in a stable order, for git diffs), not something any code applies.
// Credentials are never SELECTED: each table's column list is pragma_table_info minus CRED_COL. Runtime columns
// (visit stamps, cursors, claims) are left out so the diff shows config changes, not collector progress.
const CRED_COL = /email|pass|jwt|secret|token|cookie|session|private|_key$|^key_|template|bearer|auth_?header/i;
const RUNTIME_COL = /^last_|^next_|cursor|^claimed_|^updated_at$|^fetched_at$/i;
const HOST_TABLES = [
  // engine remotes (credentials are columns, never selected)
  { table: 'import_remote', order: 'id' }, { table: 'sync_remote', order: 'id' }, { table: 'queue_remote', order: 'id' },
  // app config tables: targets, searches, efforts (the live counterparts of the apps' seed files)
  { table: 'fb_collection_target', order: 'url' }, { table: 'fb_marketplace_queries', order: 'id' },
  { table: 'ig_collection_target', order: 'url' }, { table: 'ig_search_topics', order: 'id' },
  { table: 'yad2_collection_effort', order: 'effort' },
];
// Runtime _meta keys on top of META_EXCLUDE_*: per-item stamps, holds, timers, caches, statuses.
const HOST_META_RUNTIME = [/_next_at_ms$/, /_until_ms$/, /_pending$/, /_status(:|$)/, /watermark/, /_wm(:|$)/, /_visited:/,
  /_attempt/, /_halt$/, /cursor/, /_wm_/, /streak/, /session_block/, /_last_/, /^running_build/, /_cache/, /_seen:/, /_block_until/, /^fb_react_attempt:/];
const looksSecretValue = (v) => typeof v === 'string' && (/^eyJ[A-Za-z0-9_-]{10,}\./.test(v) || /-----BEGIN /.test(v));

function hostDump(dir) {
  const host = os.hostname().split('.')[0];
  const outDir = join(dir, host, 'config');
  mkdirSync(outDir, { recursive: true });
  const written = [], withheld = [];
  const tables = new Set(query(`SELECT name FROM sqlite_master WHERE type = 'table'`).map((r) => r.name));
  const lit = (v) => (v === null || v === undefined ? 'NULL' : typeof v === 'number' ? String(v) : "'" + String(v).replace(/'/g, "''") + "'");
  const header = (t, extra = '') => `-- ${t} on ${host}: live configuration RECORD (tools/config_dump.mjs --host-dump). Not applied by anything.\n`
    + `-- Credential and runtime columns are never selected.${extra}\n`;

  for (const spec of HOST_TABLES) {
    if (!tables.has(spec.table)) continue;
    const all = query(`SELECT name FROM pragma_table_info('${spec.table}')`).map((r) => r.name);
    const cols = all.filter((c) => !CRED_COL.test(c) && !RUNTIME_COL.test(c));
    const left = all.filter((c) => !cols.includes(c));
    const rows = query(`SELECT ${cols.map((c) => `"${c}"`).join(', ')} FROM "${spec.table}" ORDER BY ${spec.order}`);
    let body = header(spec.table, left.length ? ` Left out: ${left.join(', ')}.` : '');
    for (const r of rows) {
      const bad = cols.find((c) => looksSecretValue(r[c]));
      if (bad) { withheld.push(`${spec.table}.${bad}`); continue; }
      body += `INSERT INTO ${spec.table} (${cols.join(', ')}) VALUES (${cols.map((c) => lit(r[c])).join(', ')});\n`;
    }
    writeFileSync(join(outDir, spec.table + '.sql'), body);
    written.push(`${spec.table} (${rows.length})`);
  }

  // Config values are small; a value over 64 KB is a runtime blob (caches, analysis maps). Its NAME is listed, its
  // value is never read (reading them all overflowed the db.mjs pipe).
  const big = query(`SELECT key FROM _meta WHERE length(value) > 65536 ORDER BY key`).map((r) => r.key);
  const metaRows = query(`SELECT key, value FROM _meta WHERE value IS NULL OR length(value) <= 65536 ORDER BY key`);
  let meta = header('_meta', ' Runtime keys (stamps, holds, timers, caches, peer state) and credential-like keys are left out.'
    + (big.length ? `\n-- Values over 64 KB not dumped (runtime blobs): ${big.join(', ')}.` : ''));
  let n = 0;
  for (const { key, value } of metaRows) {
    if (META_EXCLUDE_KEYS.includes(key) || ['snaptbl_ver:', 'mat_wm:', 'mat_lastrun:', 'rollup_wm:', 'sw_', 'p2p_'].some((p) => key.startsWith(p))) continue;
    if (HOST_META_RUNTIME.some((re) => re.test(key))) continue;
    if (isSecretKey(key) || looksSecretValue(value)) { withheld.push('_meta.' + key); continue; }
    meta += `INSERT INTO _meta (key, value) VALUES (${lit(key)}, ${lit(value)});\n`; n++;
  }
  writeFileSync(join(outDir, '_meta.sql'), meta);
  written.push(`_meta (${n})`);

  console.log(`host dump -> ${outDir}: ${written.join(', ')}`);
  if (withheld.length) console.warn(`  withheld as credential-like (names only): ${withheld.join(', ')}`);
}

const hostIdx = process.argv.indexOf('--host-dump');
if (hostIdx >= 0) {
  const dir = process.argv[hostIdx + 1];
  if (!dir || dir.startsWith('--')) { console.error('usage: config_dump.mjs --host-dump <ops repo dir>'); process.exit(2); }
  // ONLY into a clone of the private ops repo: a path check alone missed a worktree copy writing into the live repo.
  let origin = '';
  try { origin = execFileSync('git', ['-C', dir, 'remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch {}
  if (!/[:/]scraper-engine-ops(\.git)?$/.test(origin)) {
    console.error('config_dump: --host-dump writes only into a clone of the private scraper-engine-ops repo (origin of ' + dir + ': ' + (origin || 'none') + ')');
    process.exit(2);
  }
  hostDump(dir);
} else {
  main();
}
