// Schema initialization for SQLite-WASM — uses the project's sql/schema/ files.
//
// The sql/schema/*.sql files are SQLite-native DDL (regenerated from the live DB by
// tools/schema_dump.mjs). cleanSql() only strips comment lines + the public.
// qualifier; there is NO dialect translation — the build reads the files as-is and
// schema_dump round-trips them straight back. (The .VIEW.sql files carry the SQLite
// JSON extraction: json_each, ROW_NUMBER, $.path.)
//
// SQLite has no WAL-on-OPFS / sequence machinery, and the DB is rebuildable, so the
// old PGlite v0→v13 incremental migration ladder is GONE. There is a single fresh
// schema-creation path: every snapshot table's .sql already carries all the columns
// the v7/v9/v13 ALTERs used to add (imported_at, import_peer_id/name, import_source),
// and collection_effort.TABLE.sql already has worker/feed_page_cap/etc. Version is
// still stamped in _meta so a future schema change can trigger a clean rebuild.

export const SCHEMA_VERSION = 26;   // v26: r_retirement ledger — backup/retire jobs over r (export+verify; delete gated)
// compute-worker framework (fetched-on-first-run model/runtime cache + per-(app,job) incremental cursor;
// both new tables, applyEngineSchema creates them; no ALTER).
// v19: sync_remote + sync_remote_state — engine-level incremental
// HTTPS push-sync of any snapshot to a PostgREST backend (new tables; applyEngineSchema creates them).
// v18: scraper.user_disabled — remember a USER's explicit
// disable so P2P auto-enable can't stomp it (was re-enabling yad2 on every peer catalog cycle).
// v17: r.req_body — capture the request POST body (FB
// GraphQL carries fb_api_req_friendly_name + variables there; generic, any app can read it).
// v16: engine ships ZERO app schema — yad2 (and any
// app) is instantiated from its DB-stored scraper package (applyScraperPackage), NOT baked
// into migrations. The old build-time YAD2_SCHEMA/YAD2_CONFIG globs, the hardcoded 'yad2_'
// prefix + YAD2_OBJECTS allow-list, and the v14 yad2-rename migration are GONE. This
// migration builds only ENGINE-CORE objects (r, _meta, log, p2p_*, scraper*); app tables
// (yad2_*) are created at boot by instantiateScraper() from the DB scraper repo.

// ---- Schema/config as DATA: glob whole dirs, no explicit per-entity imports ----
// migrations.js applies ALL entities in their due order; it does NOT enumerate them.
// Adding/removing a schema file requires NO change here. Apply order is derived from
// the filename type suffix (SQLite only needs tables-before-indexes; it resolves view
// refs lazily, so view order is free):  *.TABLE → *.INDEX/*.CONSTRAINT → *.VIEW.
//   EXT (sql/schema/) — ENGINE-CORE objects only: r, _meta, log, p2p_*, scraper*
// App schema/config are NOT globbed here — they live in each app's DB scraper package and
// are applied by applyScraperPackage() at boot (instantiateScraper). The engine build
// therefore contains NO app SQL.
import { makePrefixer, splitStatements, historyObjectNames, ENGINE_OWNED_COLUMNS, ENGINE_OWNED_TYPES, IMPORT_COLUMNS, MIGRATIONS_DIR_DEFAULT, HISTORY_FILE } from '../shared/app-schema.js';
import { runAppMigrations, appMigrationStatus, appMigrateDown, consentKey } from './app-migrations.js';

const EXT_SCHEMA  = import.meta.glob('../../sql/schema/*.sql', { query: '?raw', import: 'default', eager: true });

// ---- ENGINE SCHEMA MIGRATIONS (2026-10-08) ----
// The engine's own schema now migrates exactly like an app's: sql/migrations/NNNN_name.{up,down}.sql +
// schema-history.json, verified at publish time by tools/check-app-migrations.mjs (the engine root is a
// package to it), and applied HERE on every boot — so a peer that autoupdates to a new engine rev gets
// its schema changes the moment the new build opens the DB. Same runner, ledger (app_migration, app =
// 'engine'), destructive/heavy consent and stored DOWN scripts as apps. See docs/APP-SCHEMA-MIGRATIONS.md.
// The hand-written v15–v24 PRAGMA-guarded steps in runMigrations() predate this and stay as they are
// (every live install is past them); NEW engine schema changes go through sql/migrations only.
const ENGINE_MIG_DIR = 'sql/migrations';
export const ENGINE_BIG_TABLES = ['r'];          // rewriting these at boot holds the DB for hours → @heavy
const ENGINE_MIG_FILES = Object.fromEntries(
  Object.entries(import.meta.glob('../../sql/migrations/*', { query: '?raw', import: 'default', eager: true }))
    .map(([p, t]) => [`${ENGINE_MIG_DIR}/${p.split('/').pop()}`, t]));
const ENGINE_MIG_MANIFEST = { migrations: { dir: ENGINE_MIG_DIR } };
const engineSha = () => (typeof __BUILD_SHA__ !== 'undefined' ? __BUILD_SHA__ : null);

// INDEX PHASE vs a BLOCKED migration (2026-12-02, thread #6429). The schema's *.INDEX.sql files are applied with
// CREATE INDEX IF NOT EXISTS after the migration runner. When the runner stopped at a migration awaiting consent
// (heavy / destructive), an index that migration (or a later one) creates is still missing, and this phase used to
// build it anyway, so a migration declared @heavy for its index build ran at pull time without consent: facebook
// 0006 (rgq_snapshot_hist_idx) held a dev host's DB 147 s. While a migration is blocked, only indexes that already
// exist are (re)asserted; a missing one waits for its migration. Fresh installs and unblocked runs are unchanged.
async function applyIndexPhase(db, entries, xf, prefix, migRes, log, who) {
  let have = null;
  if (migRes?.blocked) {
    try { have = new Set(((await db.query(`SELECT name FROM sqlite_master WHERE type = 'index'`)).rows || []).map((r) => r.name)); } catch { have = new Set(); }
  }
  for (const { sql, name } of entries) {
    if (have && name && !have.has(prefix + name) && !have.has(name)) {
      if (log) log('migrate', `${who}: index ${prefix + name} not built: migration ${migRes.blocked.id} is blocked (${migRes.blocked.reason}); it is built when the migrations run`, 'warn');
      continue;
    }
    await execStatements(db, xf(sql));
  }
}

// Create the engine-core schema with the engine migrations run around its TABLE phase (same shape as
// applyScraperPackage for an app). Returns the runner's result. A blocked/failed migration is recorded in
// _meta 'engine_migration_blocked' (JSON) so monitors can surface it; cleared once nothing is blocked.
async function applyEngineSchema(db, log) {
  const ph = phasedEntities(EXT_SCHEMA);
  const createTables = async () => { for (const { sql } of ph.TABLE) await execStatements(db, cleanSql(sql)); };
  let res = null;
  try {
    res = await runAppMigrations(db, {
      slug: 'engine', sha: engineSha(), prefix: '', fileTexts: ENGINE_MIG_FILES, manifest: ENGINE_MIG_MANIFEST,
      xf: cleanSql, log, createTables, viewNames: ph.VIEW.map((v) => v.name).filter(Boolean),
      bootstrapTables: ['_meta'], bigTables: ENGINE_BIG_TABLES,
    });
  } catch (e) {
    log('migrate', `engine: migration runner crashed (${e?.message || e}) — creating tables without migrations`, 'error');
    await createTables();
  }
  await applyIndexPhase(db, ph.INDEX, cleanSql, '', res, log, 'engine');
  for (const { sql, name } of ph.VIEW) {
    if (name) await db.query(`DROP VIEW IF EXISTS "${name}"`);
    await execStatements(db, cleanSql(sql));
  }
  try {
    if (res?.blocked || res?.mode === 'invalid') {
      await db.query(`INSERT INTO _meta (key, value) VALUES ('engine_migration_blocked', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
        [JSON.stringify({ at: new Date().toISOString(), sha: engineSha(), mode: res.mode, blocked: res.blocked, errors: res.errors.slice(0, 5) })]);
    } else {
      await db.query(`DELETE FROM _meta WHERE key = 'engine_migration_blocked'`);
    }
  } catch { /* bookkeeping only */ }
  return res;
}

/** Ledger + pending engine migrations (for scraper:migrations {slug:'engine'}). */
export async function engineMigrationStatus(db) {
  return { slug: 'engine', sha: engineSha(), ...(await appMigrationStatus(db, 'engine', ENGINE_MIG_FILES, ENGINE_MIG_MANIFEST, { bigTables: ENGINE_BIG_TABLES })) };
}

/** Consent to a DESTRUCTIVE/HEAVY engine migration, then run the pending engine migrations now. */
export async function engineMigrationConsent(db, id, log) {
  await db.query(`INSERT INTO _meta (key, value) VALUES (?, '1') ON CONFLICT (key) DO UPDATE SET value = '1'`, [consentKey('engine', Number(id))]);
  log('migrate', `engine: consent recorded for migration ${id} — applying pending engine migrations`, 'warn');
  const res = await applyEngineSchema(db, log);
  return { ok: !res?.blocked, sha: engineSha(), migrations: res };
}

/**
 * Roll the engine schema back to version `to` via the stored DOWN scripts. The RUNNING engine build
 * re-applies its ups on the next boot, so this only sticks once an engine build at that schema version
 * is installed (downgrade the code too).
 */
export async function engineMigrateDown(db, to, { force = false } = {}, log = null) {
  const ph = phasedEntities(EXT_SCHEMA);
  const r = await appMigrateDown(db, 'engine', to, { force, viewNames: ph.VIEW.map((v) => v.name).filter(Boolean), prefix: '' }, log);
  if (!r.ok) return r;
  for (const { sql, name } of ph.VIEW) {           // views were dropped for the downs — restore what still applies
    try { if (name) await db.query(`DROP VIEW IF EXISTS "${name}"`); await execStatements(db, cleanSql(sql)); } catch {}
  }
  return { ...r, warning: 'engine schema rolled back, but this engine build re-applies its migrations on the next boot — install the engine rev that matches the target schema version.' };
}

// Phase a glob map ({path: sql}) by filename type suffix → [ [name, sql], ... ] per
// phase, alphabetical within a phase (deterministic). CONSTRAINT groups with INDEX.
function phasedEntities(globMap) {
  const phases = { TABLE: [], INDEX: [], VIEW: [] };
  for (const [path, sql] of Object.entries(globMap)) {
    const m = path.match(/\.(TABLE|INDEX|CONSTRAINT|VIEW)\.sql$/);
    if (!m) continue;                         // non-entity file (e.g. order.txt) — ignore
    const phase = m[1] === 'CONSTRAINT' ? 'INDEX' : m[1];
    const name = objectName(sql);             // parsed from CREATE ... <name>
    phases[phase].push({ path, sql, name });
  }
  for (const p of Object.values(phases)) p.sort((a, b) => a.path.localeCompare(b.path));
  return phases;
}

// Parse the object name a CREATE statement defines (for DROP-before-CREATE of views).
function objectName(sql) {
  const m = sql.match(/CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|VIEW)(?:\s+IF\s+NOT\s+EXISTS)?\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/i);
  return m ? m[1] : null;
}

// ---- Generic scraper-package application (the #28 keystone) ----
// Apply a scraper's schema + config from a DB-checked-out package (the `files` Map
// returned by checkoutScraper), instead of from the build-time filesystem glob. This
// is what makes a scraper instantiable purely from its DB-stored git repo: a peer can
// receive the package over P2P, check it out, and stand the whole thing up with no
// hardcoded knowledge of the scraper.
//
// The prefix-object allow-list is DERIVED from the package's own schema files — every
// CREATE TABLE/INDEX/VIEW name becomes a prefixable base name, and the prefix itself comes
// from the manifest's tablePrefix. So this works for ANY scraper with no hardcoding.
// (applyEngineSchema, by contrast, applies the UNprefixed engine-core schema only.)
//
// files: Map<path, Uint8Array>  (repo-relative, e.g. 'schema/x.TABLE.sql','config/y.sql')
// manifest: parsed manifest.json (uses .tablePrefix, .schema.dir, .config.dir)
export async function applyScraperPackage(db, files, manifest, log, { slug = null, sha = null } = {}) {
  const dec = new TextDecoder();
  const prefix = manifest?.tablePrefix || '';
  const schemaDir = (manifest?.schema?.dir || 'schema').replace(/\/$/, '');
  const configDir = (manifest?.config?.dir || 'config').replace(/\/$/, '');
  const migDir = String(manifest?.migrations?.dir || MIGRATIONS_DIR_DEFAULT).replace(/\/$/, '');

  // Slice the files Map into {path: sql} maps for the schema and config dirs.
  const pickDir = (dir, suffix) => {
    const out = {};
    for (const [path, bytes] of files) {
      if (path.startsWith(dir + '/') && path.endsWith(suffix)) out[path] = dec.decode(bytes);
    }
    return out;
  };
  const schemaMap = pickDir(schemaDir, '.sql');
  const configMap = pickDir(configDir, '.sql');
  const migTexts = pickDir(migDir, '');          // NNNN_*.up.sql / .down.sql + schema-history.json

  // Derive the prefixable base-name allow-list from THIS package's schema objects PLUS every object
  // its schema history ever declared (a migration may DROP/RENAME a table that no longer exists in
  // schema/ — it must still be prefixed). Prefixing semantics are shared with the push-time checker
  // (src/shared/app-schema.js makePrefixer), so verified migrations run exactly as verified.
  const baseNames = new Set();
  for (const sql of Object.values(schemaMap)) {
    const name = objectName(cleanSql(sql));
    if (name) baseNames.add(name);
  }
  let history = null;
  try { const h = migTexts[`${migDir}/${HISTORY_FILE}`]; if (h) history = JSON.parse(h); } catch { /* reported by the runner */ }
  for (const n of historyObjectNames(history)) baseNames.add(n);
  const pkgPfx = makePrefixer(prefix, baseNames);

  const ph = phasedEntities(schemaMap);
  const xf = (sql) => pkgPfx(cleanSql(sql));
  // A CREATE TABLE without IF NOT EXISTS must NOT abort the whole package (2026-07-29).
  // VIEWs above are already made idempotent with DROP VIEW IF EXISTS; TABLEs had no equivalent, so a
  // single "table X already exists" threw and killed instantiation for EVERY remaining object in the
  // package. That is exactly what happened with fb_reaction_score — a MATERIALIZED target the snapshot
  // tick recreates on its own, so it always exists at the next boot: the facebook package failed to
  // instantiate, _scraperRuntimes never got the FB entry, scraper:runtimes returned empty, and the
  // engine held CAPTURE DEAD BY DESIGN ("capture stays dead until this succeeds") for NINE HOURS.
  // Dropping the table is not an option (it may hold data); the correct behaviour is to treat
  // "already exists" as a no-op — the table is there, which is all the CREATE wanted — and keep going.
  const createTables = async () => {
    for (const { sql } of ph.TABLE) {
      try {
        await execStatements(db, xf(sql));
      } catch (e) {
        if (!/already exists/i.test(String(e && e.message || e))) throw e;
        if (log) log('scraper', `table already exists (ok, continuing): ${String(e.message || e).slice(0, 90)}`);
      }
    }
  };
  // BIG APP TABLES (2026-11-01): the runner's heavy backstop (an undeclared CREATE INDEX / rewrite on a big table waits
  // for consent) only ever got the ENGINE's list (r), so for apps it was empty. yad2 0006 then built an index on dev-b's
  // ~75 GB recommendations snapshot unattended and held the single connection 711 s (no capture 21:01-21:13Z).
  // Big = a *_snapshot table holding more than 200k rows HERE (MAX(rowid): one index lookup), named unprefixed as the
  // migration source writes it.
  async function appBigTables(db, prefix, names) {
    const out = [];
    for (const n of names) {
      if (!n || !/_snapshot$/.test(n)) continue;
      try { if (Number((await db.query(`SELECT MAX(rowid) AS m FROM "${prefix + n}"`))?.rows?.[0]?.m || 0) > 200000) out.push(n); } catch {}
    }
    return out;
  }
  // APP SCHEMA MIGRATIONS (2026-10-07) — runs the app's pending up-migrations around the TABLE phase
  // (see src/db/app-migrations.js + docs/APP-SCHEMA-MIGRATIONS.md). Without this, CREATE TABLE IF NOT
  // EXISTS was the only schema mechanism, so any column an app rev added never reached an existing
  // install — peers that pulled the new rev wedged on "no such column". A migration failure is logged
  // and isolated; it never aborts the package (that holds capture dead).
  let migrations = null;
  try {
    migrations = await runAppMigrations(db, {
      slug: slug || manifest?.scraperId || prefix, sha, prefix, fileTexts: migTexts, manifest, xf, log,
      viewNames: ph.VIEW.map((v) => v.name).filter(Boolean), createTables,
      bigTables: await appBigTables(db, prefix, ph.TABLE.map((t) => t.name)),
    });
  } catch (e) {
    if (log) log('migrate', `${slug}: migration runner crashed (${e?.message || e}) — creating tables without migrations`, 'error');
    await createTables();
  }
  // ENGINE-OWNED COLUMNS on snapshot tables (2026-10-06): the per-row producing-version stamps
  // (produced_by_app_rev / produced_by_engine_rev — 20-bit ints = first 5 hex of the app's and the
  // engine's installed_sha, written at snap-tick time; see snapshot.js). These are the ENGINE's columns,
  // not the app's, so they are not in any app schema file or migration — the engine adds them itself,
  // on fresh and existing installs alike (this runs after the TABLE phase). Idempotent, PRAGMA-guarded;
  // a failure is logged and never aborts the package (a missing stamp is lost debuggability, not lost
  // collection). The snapshot-table set is the manifest's snapshotMap (prefixed).
  const SNAP_VERSION_COLS = [...ENGINE_OWNED_COLUMNS];
  for (const s of (manifest?.snapshotMap || [])) {
    if (!s?.table) continue;
    const tname = prefix + s.table;
    try {
      const info = await db.query(`PRAGMA table_info("${tname}")`);
      if (!info.rows?.length) continue;   // table not present
      const have = new Set(info.rows.map(r => r.name));
      // + the P2P IMPORT-PROVENANCE columns (IMPORT_COLUMNS, 2026-10-08): seedCreate/ingest use them on
      // every snapshot table, but IG and fb_marketplace never declared them, so every seed of those tables
      // failed "no such column: imported_at" and they were never shared. Constant defaults only (ALTER).
      const wanted = [...SNAP_VERSION_COLS.map((c) => [c, ENGINE_OWNED_TYPES[c] || 'INTEGER']), ...Object.entries(IMPORT_COLUMNS)];
      for (const [col, type] of wanted) {
        if (have.has(col)) continue;
        try {
          await db.query(`ALTER TABLE "${tname}" ADD COLUMN ${col} ${type}`);
          if (log) log('scraper', `reconcile: added ${tname}.${col}`);
        } catch (e) {
          if (!/duplicate column|already exists/i.test(String(e && e.message || e)) && log)
            log('scraper', `reconcile: could not add ${tname}.${col}: ${String(e.message || e).slice(0, 80)}`);
        }
      }
    } catch { /* PRAGMA failed (table missing / transient) — skip, fresh CREATE covers new installs */ }
  }
  // RECONCILE COLUMNS of tables that ALREADY EXISTED (2026-09-30). CREATE TABLE IF NOT EXISTS is a no-op
  // on an existing table, so a column an app adds in a later version NEVER reached any instance whose
  // table predates it — e.g. facebook's schema declares fb_reactions_snapshot.post_feedback_id but this
  // instance's table lacked it, so every P2P import from a peer with the newer table failed ("no column
  // named post_feedback_id") and no FB data synced. Additive only: build the DECLARED table as a TEMP
  // copy, diff its columns against the live table, ALTER TABLE ADD COLUMN each missing one. Never drops,
  // renames or retypes anything. Failure is logged and skipped — it must never block instantiation.
  // ONLY FOR APPS THE MIGRATION RUNNER DID NOT MANAGE (2026-10-07). For a migration-managed app the
  // migrations are the schema authority and the runner's drift step already adds missing declared
  // columns — but only up to the version actually APPLIED. Running this unconditionally would add the
  // columns of migrations still PENDING (e.g. queued behind a destructive one awaiting consent), and
  // those migrations' own ADD COLUMN would then fail "duplicate column" when they finally run.
  const migrationManaged = migrations && !['unmanaged', 'invalid'].includes(migrations.mode);
  if (!migrationManaged) for (const { sql, name } of ph.TABLE) {
    if (!name) continue;
    try { await reconcileTableColumns(db, prefix + name, xf(sql), log); }
    catch (e) { if (log) log('scraper', `column reconcile skipped for ${prefix + name}: ${String(e?.message || e).slice(0, 120)}`); }
  }
  await applyIndexPhase(db, ph.INDEX, xf, prefix, migrations, log, slug || prefix);
  for (const { sql, name } of ph.VIEW) {
    if (name) await db.query(`DROP VIEW IF EXISTS "${prefix + name}"`);
    await execStatements(db, xf(sql));
  }
  // Config (fixture/seed data) applied after schema. Sorted by path for determinism.
  // NOT on a browse-only consumer (_meta consumer_collect='0', set from a scoped zip's bootstrap): an app's config
  // seeds what it COLLECTS (capture targets, search queries, effort rows), and a consumer collects nothing.
  let skipConfig = false;
  try { skipConfig = (await db.query(`SELECT value FROM _meta WHERE key = 'consumer_collect'`)).rows?.[0]?.value === '0'; } catch {}
  if (skipConfig && Object.keys(configMap).length && log) log('scraper', `browse-only consumer: skipped ${Object.keys(configMap).length} seed config file(s) (prefix '${prefix}')`);
  for (const [, sql] of skipConfig ? [] : Object.entries(configMap).sort((a, b) => a[0].localeCompare(b[0]))) {
    await execStatements(db, xf(sql));
  }

  if (log) log('scraper', `applied package: ${ph.TABLE.length} tables, ${ph.INDEX.length} indexes, ${ph.VIEW.length} views, ${Object.keys(configMap).length} config (prefix '${prefix}')`);
  return { tables: ph.TABLE.length, indexes: ph.INDEX.length, views: ph.VIEW.length, config: Object.keys(configMap).length, migrations };
}

// Add any column the package DECLARES for `table` that the live table lacks (see the reconcile note in
// applyScraperPackage). SQLite's ADD COLUMN cannot carry PRIMARY KEY/UNIQUE or a non-constant DEFAULT,
// and NOT NULL needs a non-null default — such columns get the plain (nullable) form.
async function reconcileTableColumns(db, table, createSql, log) {
  const q = (n) => '"' + String(n).replace(/"/g, '""') + '"';
  const live = (await db.query(`SELECT name FROM pragma_table_info('${table.replace(/'/g, "''")}')`))?.rows || [];
  if (!live.length) return;                                   // table not there (yet) — nothing to reconcile
  const liveCols = new Set(live.map(r => r.name));
  const tmp = `__decl_${Math.random().toString(36).slice(2, 10)}`;
  const decl = createSql.replace(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?"?[A-Za-z_][A-Za-z0-9_]*"?/i, `CREATE TEMP TABLE ${q(tmp)}`);
  if (decl === createSql) return;
  try {
    await db.query(decl.replace(/;\s*$/, ''));
    const declared = (await db.query(`SELECT name, type, "notnull" AS nn, dflt_value AS dv, pk FROM pragma_table_info('${tmp}','temp')`))?.rows || [];
    for (const c of declared) {
      if (liveCols.has(c.name) || c.pk) continue;
      const constDefault = c.dv != null && !/^\(|CURRENT_|[A-Za-z_]+\s*\(/i.test(String(c.dv));
      let ddl = `ALTER TABLE ${q(table)} ADD COLUMN ${q(c.name)}${c.type ? ' ' + c.type : ''}`;
      if (constDefault) ddl += ` DEFAULT ${c.dv}${c.nn ? ' NOT NULL' : ''}`;
      await db.query(ddl);
      if (log) log('scraper', `schema reconcile: added column ${table}.${c.name}${c.type ? ' ' + c.type : ''}`);
    }
  } finally {
    try { await db.query(`DROP TABLE IF EXISTS temp.${q(tmp)}`); } catch {}
  }
}

// Strip whole-line SQL comments (incl. indented — execStatements() splits on ';',
// and a ';' inside a comment would cut a multi-line statement in half) + the
// public. qualifier. NO dialect translation: the .sql files are SQLite-native.
function cleanSql(raw) {
  // KEEP comments. Schema docs live INSIDE the CREATE statement (a `-- ...` after each column,
  // a `/* ... */` on the object) — SQLite stores them verbatim in sqlite_master.sql, so they
  // round-trip through schema_dump and stay attached to their column/object through DROP/RENAME.
  // We must NOT strip them here or the live DB (and every dump of it) loses all documentation.
  // The `;`-inside-a-comment hazard that used to justify stripping is handled by the
  // comment-aware splitter in execStatements() instead.
  return raw.replace(/public\./g, '').trim();
}

// Split a multi-statement SQL string on top-level semicolons — ignoring `;` inside `-- line`
// comments, `/* block */` comments, and '…' string literals — so inline schema docs (which may
// contain a `;`) don't cut a statement mid-way. Comments are PRESERVED in each executed statement
// (SQLite keeps them in sqlite_master.sql; schema_dump round-trips them).
async function execStatements(db, sql) {
  // Comment- and string-literal-aware split (shared with the migration runner + push-time checker).
  // exec(), not query(): schema DDL (a CREATE INDEX on a big table) must not hit the 45 s runaway-query ceiling.
  for (const stmt of splitStatements(sql)) await (typeof db.exec === 'function' ? db.exec(stmt) : db.query(stmt));
}

// Find a single file's SQL in a glob map by basename (for the _meta bootstrap, which
// must exist before we can read schema_version). Returns the raw SQL or throws.
function globFile(globMap, basename) {
  for (const [path, sql] of Object.entries(globMap)) {
    if (path.endsWith('/' + basename)) return sql;
  }
  throw new Error(`migrations: required schema file not found in glob: ${basename}`);
}

export async function runMigrations(db, log) {
  // Bootstrap: _meta must exist before we can read schema_version. (It's a normal
  // ext schema file — same source as everything else, just applied first.)
  await execStatements(db, cleanSql(globFile(EXT_SCHEMA, '_meta.TABLE.sql')));

  let currentVersion = 0;
  try {
    const res = await db.query("SELECT value FROM _meta WHERE key = 'schema_version'");
    if (res.rows.length > 0) currentVersion = parseInt(res.rows[0].value, 10) || 0;
  } catch {
    // _meta empty — fresh DB
  }

  const needsUpgrade = currentVersion < SCHEMA_VERSION;
  if (needsUpgrade) {
    log('migrations', `schema at v${currentVersion}, building to v${SCHEMA_VERSION}...`);
  } else {
    log('migrations', `schema at v${SCHEMA_VERSION}, verifying...`);
  }

  // SQLite supports transactional DDL — wrap the whole build so a failure leaves no
  // half-built schema. All statements below are idempotent (IF NOT EXISTS / DROP+
  // CREATE / ON CONFLICT) so re-running on an existing DB is a safe no-op verify.
  await db.query('BEGIN');
  try {
    // NOTE: the old v14 yad2_-prefix rename migration is GONE — it operated on app tables
    // the engine no longer owns, and all live instances are already ≥v14. App tables are
    // now created/owned by applyScraperPackage at boot, not by this migration.

    // ---- v15: p2p_auto_pull.peer_label (stable-identity whitelist) ----
    // The auto-pull whitelist was keyed solely on peer_id, which ROTATES every time a
    // peer's profile restarts — so the whitelist went stale on each restart and auto-pull
    // silently stopped (had to be re-pointed by hand repeatedly). Add a peer_label column
    // holding the peer's STABLE displayName; shouldAutoPull() then matches on id OR label,
    // surviving id rotation. CREATE TABLE IF NOT EXISTS can't add a column to an existing
    // table, so add it here, guarded by PRAGMA table_info (SQLite has no ADD COLUMN IF NOT
    // EXISTS). On a fresh DB the column comes from the .TABLE.sql below and this is a no-op.
    {
      const ap = await db.query(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='p2p_auto_pull'`);
      if (ap.rows.length) {
        const cols = await db.query(`PRAGMA table_info(p2p_auto_pull)`);
        const hasLabel = (cols.rows || []).some(c => c.name === 'peer_label');
        if (!hasLabel) {
          await db.query(`ALTER TABLE p2p_auto_pull ADD COLUMN peer_label TEXT`);
          log('migrations', 'v15: added p2p_auto_pull.peer_label (stable-identity whitelist)');
        }
      }
    }

    // ---- v18: scraper.user_disabled (explicit-disable memory) ----
    // P2P auto-enable re-enabled any installed-but-disabled app on the next trusted-peer
    // catalog cycle — stomping a user's deliberate disable. This column records that the USER
    // turned it off on purpose; auto-enable skips such apps. PRAGMA-guarded ADD COLUMN.
    {
      const st = await db.query(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='scraper'`);
      if (st.rows.length) {
        const cols = await db.query(`PRAGMA table_info(scraper)`);
        if (!(cols.rows || []).some(c => c.name === 'user_disabled')) {
          await db.query(`ALTER TABLE scraper ADD COLUMN user_disabled INTEGER NOT NULL DEFAULT 0`);
          log('migrations', 'v18: added scraper.user_disabled (explicit-disable memory)');
        }
      }
    }

    // ---- v17: r.req_body (request POST body capture) ----
    // FB GraphQL requests carry fb_api_req_friendly_name + variables in the POST body — the
    // only way to identify/parse them. Capture is generic (any app can read r.req_body). Same
    // PRAGMA-guarded ADD COLUMN idiom as v15 (fresh DBs get it from r.TABLE.sql; existing ones
    // get the column added here).
    {
      const rt = await db.query(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='r'`);
      if (rt.rows.length) {
        const cols = await db.query(`PRAGMA table_info(r)`);
        const hasReqBody = (cols.rows || []).some(c => c.name === 'req_body');
        if (!hasReqBody) {
          await db.query(`ALTER TABLE r ADD COLUMN req_body TEXT`);
          log('migrations', 'v17: added r.req_body (request POST body capture)');
        }
      }
    }

    // v21: r.op — the GraphQL operation name, so NOTHING EVER SCANS `r`.
    // Views used to identify traffic with `req_body LIKE '%api_req_friendly_name=<X>%'`; a leading
    // wildcard can never use an index, so each such predicate read every candidate row's multi-KB
    // body off disk (34s for ONE scan over 317k rows / 31GB, ~41% of worker time in native read()).
    //
    // THIS MIGRATION ONLY ADDS THE COLUMN + INDEX — IT DOES NOT BACKFILL.
    // New captures fill `op` at insert time (capture-chrome.js). Existing rows are filled by a
    // RESUMABLE BACKGROUND JOB (backfillOpChunk, scheduler.js) that takes the DB lock per chunk, so
    // capture keeps running while it works.
    //
    // WHY NOT HERE: runMigrations() runs at DB OPEN, before the worker serves any message, so a
    // backfill here blocks EVERYTHING — capture included — until it completes. A first attempt did
    // exactly that: ~2 HOURS at 99% CPU with the DB unreachable and collection dead, plus a 17GB
    // rollback journal. A one-time cost is fine; a one-time cost that takes the whole extension down
    // is not. The work is identical either way — only the scheduling differs.
    {
      const rt = await db.query(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='r'`);
      if (rt.rows.length) {
        const cols = await db.query(`PRAGMA table_info(r)`);
        if (!(cols.rows || []).some(c => c.name === 'op')) {
          await db.query(`ALTER TABLE r ADD COLUMN op TEXT`);
          log('migrations', 'v21: added r.op (indexed GraphQL operation name)');
        }
        // Index BEFORE any backfill runs: the chunk picker is `WHERE op IS NULL … LIMIT n`, which
        // this index serves as a seek (`SEARCH r USING INDEX r_op_id_idx (op=?)`) instead of a full
        // scan per chunk. applyEngineSchema() below also creates it; IF NOT EXISTS makes that a no-op.
        await db.query(`CREATE INDEX IF NOT EXISTS r_op_id_idx ON r (op, id)`);
      }
    }

    // ---- v23: r.app + r.origin + r.src_id (archival / cross-peer identity) ----
    // ADD COLUMN ONLY — NEVER A TABLE REBUILD. A composite PRIMARY KEY (id, origin) was considered
    // and REJECTED: SQLite cannot alter a PK in place, so it would mean copying a 118 GB / 1.23M-row
    // table — hours holding the single connection, a full-size disk copy, and precisely the shape of
    // operation that already cost this project 17 permanently-lost rows. A UNIQUE INDEX on
    // (origin, src_id) gives the same cross-peer identity guarantee and is addable in place.
    //
    // NO BACKFILL HERE. `app` is derived from page_url and `src_id` must be set for 1.23M existing
    // rows; both are done by a RESUMABLE BACKGROUND JOB (backfillRAttrChunk, scheduler.js), for the
    // same reason r.op's backfill was: migrations run at DB OPEN, before the worker serves any
    // message, so a full-table UPDATE here takes the whole extension down until it finishes. The
    // r.op attempt did exactly that — ~2 HOURS at 99% CPU with the DB unreachable and a 17 GB
    // rollback journal.
    {
      const rt = await db.query(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='r'`);
      if (rt.rows.length) {
        const cols = await db.query(`PRAGMA table_info(r)`);
        const have = new Set((cols.rows || []).map(c => c.name));
        if (!have.has('app')) {
          await db.query(`ALTER TABLE r ADD COLUMN app TEXT`);
          log('migrations', 'v23: added r.app (scraper slug, stamped at capture)');
        }
        if (!have.has('origin')) {
          await db.query(`ALTER TABLE r ADD COLUMN origin TEXT NOT NULL DEFAULT 'local'`);
          log('migrations', "v23: added r.origin (default 'local')");
        }
        if (!have.has('src_id')) {
          await db.query(`ALTER TABLE r ADD COLUMN src_id INTEGER`);
          log('migrations', 'v23: added r.src_id (id on the originating peer)');
        }
        // v24: r.nbytes. Sizing a segment by SUM(LENGTH(v)) reads the RESPONSE BODIES — v averages
        // ~100 KB, so a mere 20k-row sample materialises ~3 GB in the WASM heap and dies with
        // SQLITE_NOMEM (hit live on the Retire histogram, 2026-08-09; measured 2,000 rows = 314 MB).
        // Storing the size at capture turns that into an 8-bytes-per-row integer sum.
        if (!have.has('nbytes')) {
          await db.query(`ALTER TABLE r ADD COLUMN nbytes INTEGER`);
          log('migrations', 'v24: added r.nbytes (payload size, computed at capture)');
        }
        // Index BEFORE the backfill runs: the chunk picker is `WHERE app IS NULL … LIMIT n`, which
        // this serves as a seek instead of a scan per chunk.
        await db.query(`CREATE INDEX IF NOT EXISTS r_app_id_idx ON r (app, id)`);
        await db.query(`CREATE INDEX IF NOT EXISTS r_origin_id_idx ON r (origin, id)`);
        // The UNIQUE index is created by applyEngineSchema() below, AFTER src_id is backfilled — a
        // unique index over a column that is NULL for 1.23M rows is fine in SQLite (NULLs are
        // distinct), so ordering is not a correctness issue, but keep it with the rest of the schema.
      }
    }

    // v22: app_log — the unified engine+app operational log.
    // NO MIGRATION STEP IS NEEDED HERE. This is a NEW TABLE, not a change to an existing one, so
    // applyEngineSchema() below creates it from app_log.TABLE.sql (CREATE TABLE IF NOT EXISTS) on both
    // fresh and existing DBs, and there is nothing to backfill — a log has no history to reconstruct.
    // Deliberately NOT copying the old `log` table's rows across: they have no scope/event/fields, so
    // they would arrive as untyped lines that pollute exactly the grouping this table exists for.
    // The legacy `log` table is left in place and read alongside app_log by the dashboard.

    // ---- Apply ENGINE-CORE entities only (sql/schema), with the engine's versioned migrations
    // (sql/migrations) run around the TABLE phase. App schema/config are NOT here — they come from
    // each app's DB scraper package via applyScraperPackage at boot. ----
    await applyEngineSchema(db, log);

    // ---- ENGINE REGISTRY ROW SELF-HEAL (2026-10-08). The P2P catalog advertises only repos that have a
    // `scraper` row, and the engine row is created by no install path — `git push p2p://local/engine`
    // only UPDATEs it. After the 2026-10-04 wipe neither dev-a nor dev-b had one, so neither advertised
    // its engine and no engine rev could reach a peer (or its engine-autoupdate) over P2P at all. If the
    // DB store holds the engine repo, make sure the row exists (never enabled — it is not an app).
    await db.query(
      `INSERT INTO scraper (id, scraper_id, table_prefix, enabled, installed_sha, source_kind)
       SELECT 'engine', 'engine', '', 0,
              COALESCE((SELECT g.sha FROM scraper_git_ref h JOIN scraper_git_ref g
                          ON g.scraper_id = h.scraper_id AND g.ref = trim(substr(h.sha, 5))
                         WHERE h.scraper_id = 'engine' AND h.ref = 'HEAD' AND h.sha LIKE 'ref:%'),
                       (SELECT sha FROM scraper_git_ref WHERE scraper_id = 'engine' AND ref LIKE 'refs/heads/%' ORDER BY ref LIMIT 1)),
              'local'
        WHERE EXISTS (SELECT 1 FROM scraper_git_ref WHERE scraper_id = 'engine' AND ref LIKE 'refs/heads/%')
       ON CONFLICT (id) DO NOTHING`);

    // ---- Record version ----
    await db.query(
      "INSERT INTO _meta (key, value) VALUES ('schema_version', $1) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      [String(SCHEMA_VERSION)]
    );

    // ---- Record the RUNNING build stamp (readable via ./psql — the reliable "which revision is
    // live" signal, no CDP). __BUILD_STAMP__ is baked in by vite (same value as build-stamp.txt);
    // this runs in the WORKER on every boot, where DB access is guaranteed (unlike the SW, whose
    // boot-time write raced DB-readiness). Read: SELECT value FROM _meta WHERE key='running_build'.
    try {
      const bs = (typeof __BUILD_STAMP__ !== 'undefined') ? __BUILD_STAMP__ : 'dev';
      await db.query(
        "INSERT INTO _meta (key, value) VALUES ('running_build', $1) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        [String(bs)]
      );
    } catch { /* define missing in a non-vite context — skip */ }

    // ---- Record the GIT SHA this build came from, next to the stamp above. running_build is a
    // TIMESTAMP: it says when the running code was built, never what it was built FROM, so it cannot
    // be compared with the engine repo's HEAD. Persisting the sha is what lets the Apps view tell a
    // user "the extension you have installed is behind the engine" — which they otherwise cannot
    // know, since a browser extension cannot update itself (MV3) and must be re-installed by hand.
    // Read: SELECT value FROM _meta WHERE key='running_build_sha'.
    try {
      const bsha = (typeof __BUILD_SHA__ !== 'undefined') ? __BUILD_SHA__ : 'unknown';
      await db.query(
        "INSERT INTO _meta (key, value) VALUES ('running_build_sha', $1) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        [String(bsha)]
      );
    } catch { /* define missing in a non-vite context — skip */ }

    await db.query('COMMIT');
    log('migrations', needsUpgrade ? `schema built to v${SCHEMA_VERSION}` : `schema v${SCHEMA_VERSION} verified`);
  } catch (e) {
    try { await db.query('ROLLBACK'); } catch {}
    log('migrations', `schema build FAILED: ${e.message}`, 'error');
    throw e;
  }
}
