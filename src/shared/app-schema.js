// App schema migrations — the SHARED core used by BOTH the engine runtime (src/db/app-migrations.js,
// via applyScraperPackage) and the developer tooling (tools/check-app-migrations.mjs,
// tools/new-app-migration.mjs). One implementation of prefixing, statement splitting, schema
// introspection and comparison, so the push-time checker and the peer-side runner can never disagree
// about what a schema IS.
//
// WHY THIS EXISTS (2026-10-07): an app rev that added columns reached peers over P2P, but app schema
// was only ever applied with CREATE TABLE IF NOT EXISTS — a no-op on an existing table — so the new
// columns never appeared on upgraded installs (dev-b: fb_reaction_queue missing expected_reactions /
// dry_visits → capture wedged 2.5h until a hand-run ALTER). Peers ingesting seeds from a newer rev hit
// "no such column". The fix is a real migration system: every app schema change ships an UP and a
// DOWN script plus a declared destructive flag, verified before it can be pushed, and applied
// automatically when a peer instantiates the new rev. See docs/APP-SCHEMA-MIGRATIONS.md.
//
// Pure ES module: no Vite, no DOM, no node: imports — runs in the extension worker and in Node.

// Columns the ENGINE adds to app tables on its own (not declared by any app schema file). They are
// ignored when comparing a live schema against an app's declared schema, and stripped from exports.
//   produced_by_app_rev / produced_by_engine_rev — per-row producing-version stamps (snapshot.js), 20-bit ints.
//   produced_by_app_sha / produced_by_engine_sha — the same stamps as FULL 40-hex commit SHAs (2026-10-20, board #39/#491):
//     a row's producing rev placed in the commit graph says whether a peer's copy is newer, older or parallel.
//   rederived_at — when a re-derive job last rewrote this row's derived columns in place (NULL = never).
export const ENGINE_OWNED_COLUMNS = new Set(['produced_by_app_rev', 'produced_by_engine_rev',
  'produced_by_app_sha', 'produced_by_engine_sha', 'rederived_at']);
// SQL type of each engine-owned column (the reconcile adds them with ALTER TABLE ADD COLUMN).
export const ENGINE_OWNED_TYPES = { produced_by_app_rev: 'INTEGER', produced_by_engine_rev: 'INTEGER',
  produced_by_app_sha: 'TEXT', produced_by_engine_sha: 'TEXT', rederived_at: 'TEXT' };

// P2P IMPORT-PROVENANCE columns (2026-10-08). seedCreate / ingest / the import statistics read and write
// these on EVERY snapshot table, but only some apps declared them (facebook, yad2) — on the IG tables and
// fb_marketplace_listings_snapshot every seed failed "no such column: imported_at", so those tables were
// never seeded to peers. The engine now adds whichever are missing (applyScraperPackage). Apps MAY still
// declare them (fb/yad2 do, and their schema histories include them), so they are NOT engine-owned for
// the checker; the migration runner strips them from BOTH sides of its live-vs-declared comparisons
// (stripImportColumns) so an app that does not declare them is not reported as drifted.
export const IMPORT_COLUMNS = {
  imported_at: 'TEXT',
  import_peer_id: 'TEXT',
  import_peer_name: 'TEXT',
  import_source: "TEXT DEFAULT 'local'",
};
export function stripImportColumns(spec) {
  const out = { tables: {}, indexes: spec?.indexes || {} };
  for (const [t, v] of Object.entries(spec?.tables || {})) {
    const columns = {};
    for (const [c, d] of Object.entries(v.columns || {})) if (!(c in IMPORT_COLUMNS)) columns[c] = d;
    out.tables[t] = { ...v, columns };
  }
  return out;
}

export const MIGRATIONS_DIR_DEFAULT = 'migrations';
export const HISTORY_FILE = 'schema-history.json';
// migrations/0001_add_foo.up.sql + migrations/0001_add_foo.down.sql
export const MIGRATION_FILE_RE = /^(\d{4})_([a-z0-9][a-z0-9_]*)\.(up|down)\.sql$/;

// ---- naming / prefixing ----

// The object name a CREATE statement defines.
export function objectName(sql) {
  const m = String(sql).match(/CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|VIEW)(?:\s+IF\s+NOT\s+EXISTS)?\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/i);
  return m ? m[1] : null;
}

// Schema file phase from its filename suffix (CONSTRAINT groups with INDEX). null = not an entity file.
export function schemaPhase(path) {
  const m = String(path).match(/\.(TABLE|INDEX|CONSTRAINT|VIEW)\.sql$/);
  if (!m) return null;
  return m[1] === 'CONSTRAINT' ? 'INDEX' : m[1];
}

// The app table prefixer, identical to what applyScraperPackage has always done: every known base
// name gets the manifest prefix, longest-first (so *_all_snapshot is rewritten before *_all), and a
// name that already carries the prefix is left alone (whatsapp's INDEX files name wa_* directly).
// `names` must include every table/index/view a migration may reference — INCLUDING objects that only
// exist in older schema versions (a DROP TABLE of a table no longer in schema/ must still be prefixed).
export function makePrefixer(prefix, names) {
  if (!prefix) return (sql) => sql;
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // A name that ALREADY carries the prefix (e.g. an INDEX file declaring `wa_x_idx`) is already final —
  // giving it its own rule rewrote it to `wa_wa_x_idx`. The old inline prefixer documented "skip names
  // already carrying the prefix" but only implemented the lookbehind, so every app rev that declared a
  // pre-prefixed object installed a DOUBLE-prefixed copy (12 duplicate fb_fb_/ig_ig_/yad2_yad2_ indexes
  // were found on the live DB, each doubling index maintenance on the hottest snapshot tables).
  const rules = [...new Set(names)].filter(Boolean).filter((n) => !n.startsWith(prefix))
    .sort((a, b) => b.length - a.length)
    .map((n) => [new RegExp(`(?<![A-Za-z0-9_])(?<!${esc(prefix)})${esc(n)}(?![A-Za-z0-9_])`, 'g'), prefix + n]);
  const apply = (s) => { let out = s; for (const [re, rep] of rules) out = out.replace(re, rep); return out; };
  // JSON PATH LITERALS ARE DATA, NOT OBJECT NAMES (2026-10-18). A view's `'$.data.node…comments.edges'`
  // had its `comments` rewritten to `fb_comments` (a base-name match inside the string), so the path
  // matched nothing: the FB comments view's top-level branch ingested ZERO comments since 2026-07-28 and
  // profile_timeline_posts.total_comment_count was NULL on every post. Single-quoted literals that start
  // with `$` (SQLite JSON paths) are left exactly as written; every other token is prefixed as before.
  return (sql) => String(sql).split(/('\$(?:[^']|'')*')/).map((seg, i) => (i % 2 ? seg : apply(seg))).join('');
}

// Split a SQL script into statements on top-level ';' — comment- and string-literal-aware, so a ';'
// inside a `-- comment`, `/* block */` or 'string' never cuts a statement in half. (Same algorithm
// as migrations.js execStatements, which delegates here.)
export function splitStatements(sql) {
  const stmts = [];
  let cur = '', i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i], c2 = sql[i + 1];
    if (c === '-' && c2 === '-') { const nl = sql.indexOf('\n', i); const end = nl === -1 ? n : nl; cur += sql.slice(i, end); i = end; continue; }
    if (c === '/' && c2 === '*') { const close = sql.indexOf('*/', i + 2); const end = close === -1 ? n : close + 2; cur += sql.slice(i, end); i = end; continue; }
    if (c === "'") {
      let j = i + 1;
      while (j < n) { if (sql[j] === "'") { if (sql[j + 1] === "'") { j += 2; continue; } break; } j++; }
      const end = Math.min(j + 1, n); cur += sql.slice(i, end); i = end; continue;
    }
    if (c === ';') { stmts.push(cur); cur = ''; i++; continue; }
    cur += c; i++;
  }
  if (cur.trim()) stmts.push(cur);
  // Drop statements that are only comments/whitespace.
  return stmts.map((s) => s.trim()).filter((s) => stripComments(s).trim().length > 0);
}

export function stripComments(sql) {
  return String(sql).replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
}

// ---- migration files ----

// Parse the required header of an UP script.
//   -- @destructive: no                    (required; yes|no)
//   -- @destructive: yes — <why data cannot be restored by the down script>   (reason required for yes)
//   -- @description: <free text>           (optional)
// "Destructive" = the UP discards or irreversibly transforms data that existed BEFORE it ran, so the
// DOWN cannot restore the pre-upgrade data. Adding a column/table/index is NOT destructive (the down
// restores the previous schema with all previous data intact; only data written into the NEW
// structures since the upgrade is dropped). Dropping a column/table, narrowing a type, or a lossy
// UPDATE IS destructive.
//   -- @heavy: yes — <why/plan>            (optional, default no) the UP rewrites or scans a table too
//                                          big to touch at boot (engine: `r`). Like a destructive one it
//                                          is never auto-applied — it waits for consent, so a peer's
//                                          extension is not held dead for hours by an unattended update.
export function parseUpHeader(text) {
  const out = { destructive: null, reason: '', heavy: false, heavyReason: '', description: '', errors: [] };
  const lines = String(text).split('\n');
  for (const raw of lines) {
    const l = raw.trim();
    let m;
    if ((m = l.match(/^--\s*@destructive\s*:\s*(yes|no)\b\s*(?:[—–:-]+\s*)?(.*)$/i))) {
      out.destructive = m[1].toLowerCase() === 'yes';
      out.reason = (m[2] || '').trim();
    } else if ((m = l.match(/^--\s*@heavy\s*:\s*(yes|no)\b\s*(?:[—–:-]+\s*)?(.*)$/i))) {
      out.heavy = m[1].toLowerCase() === 'yes';
      out.heavyReason = (m[2] || '').trim();
      if (out.heavy && !out.heavyReason) out.errors.push('"-- @heavy: yes" must say what it rewrites and why that is acceptable');
    } else if ((m = l.match(/^--\s*@description\s*:\s*(.*)$/i))) {
      out.description = m[1].trim();
    }
  }
  if (out.destructive === null) out.errors.push('missing header line "-- @destructive: yes|no"');
  else if (out.destructive && !out.reason) out.errors.push('"-- @destructive: yes" must state WHY the down cannot restore the data (e.g. "-- @destructive: yes — drops column x")');
  return out;
}

// From a map of {repoRelativePath: text}, collect the migrations under `dir`.
// Returns { migrations:[{id,name,up,down,destructive,reason,description,upPath,downPath}], history, errors }.
export function parseMigrationFiles(fileTexts, dir = MIGRATIONS_DIR_DEFAULT) {
  const pre = dir.replace(/\/$/, '') + '/';
  const byId = new Map();
  const errors = [];
  let history = null;
  for (const [path, text] of Object.entries(fileTexts)) {
    if (!path.startsWith(pre)) continue;
    const base = path.slice(pre.length);
    if (base === HISTORY_FILE) {
      try { history = JSON.parse(text); } catch (e) { errors.push(`${path}: invalid JSON (${e.message})`); }
      continue;
    }
    if (base.includes('/')) continue;
    if (!base.endsWith('.sql')) continue;
    const m = base.match(MIGRATION_FILE_RE);
    if (!m) { errors.push(`${path}: bad migration filename (expected NNNN_name.up.sql / NNNN_name.down.sql, lowercase name)`); continue; }
    const id = Number(m[1]);
    const e = byId.get(id) || { id, name: m[2] };
    if (e.name !== m[2]) errors.push(`migration ${m[1]}: up/down names differ ('${e.name}' vs '${m[2]}')`);
    e[m[3]] = text;
    e[m[3] + 'Path'] = path;
    byId.set(id, e);
  }
  const migrations = [...byId.values()].sort((a, b) => a.id - b.id);
  for (const mg of migrations) {
    const tag = String(mg.id).padStart(4, '0') + '_' + mg.name;
    if (mg.up == null) errors.push(`migration ${tag}: missing .up.sql`);
    if (mg.down == null) errors.push(`migration ${tag}: missing .down.sql (every schema change needs a DOWN script)`);
    if (mg.up != null) {
      const h = parseUpHeader(mg.up);
      mg.destructive = h.destructive; mg.reason = h.reason; mg.description = h.description;
      mg.heavy = h.heavy; mg.heavyReason = h.heavyReason;
      for (const er of h.errors) errors.push(`migration ${tag}: ${er}`);
      if (!splitStatements(mg.up).length) errors.push(`migration ${tag}: .up.sql has no SQL statement`);
      if (/^\s*--\s*TODO\b/im.test(mg.up)) errors.push(`migration ${tag}: .up.sql still contains a TODO — write the migration`);
    }
    if (mg.down != null) {
      if (!splitStatements(mg.down).length && !/^\s*--\s*@noop\b/im.test(mg.down)) errors.push(`migration ${tag}: .down.sql has no SQL statement (use "-- @noop: <reason>" only if the down is genuinely empty)`);
      if (/^\s*--\s*TODO\b/im.test(mg.down)) errors.push(`migration ${tag}: .down.sql still contains a TODO — write the migration`);
    }
  }
  // ids must be 1..N contiguous (0 is the history baseline and has no files)
  migrations.forEach((mg, i) => { if (mg.id !== i + 1) errors.push(`migration ids must be contiguous from 0001: found ${String(mg.id).padStart(4, '0')} at position ${i + 1}`); });
  return { migrations, history, errors };
}

// Statements in `sql` that rewrite or full-scan one of `bigTables` (engine: ['r'], ~100+ GB). On the
// single SQLite connection each one holds the DB for the whole table — run at boot it would keep capture
// dead for hours (the r.op backfill: ~2h at 99% CPU + a 17 GB journal). Returns short descriptions.
// ADD COLUMN, RENAME COLUMN/TABLE, DROP INDEX and CREATE TABLE are metadata-only and NOT listed.
export function bigTableRewrites(sql, bigTables = []) {
  if (!bigTables.length) return [];
  const hits = [];
  for (const raw of splitStatements(sql)) {
    const s = stripComments(raw).replace(/\s+/g, ' ').trim();
    for (const t of bigTables) {
      const T = `"?${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"?(?![A-Za-z0-9_])`;
      const checks = [
        [new RegExp(`^UPDATE\\s+${T}`, 'i'), `UPDATE ${t}`],
        [new RegExp(`^DELETE\\s+FROM\\s+${T}`, 'i'), `DELETE FROM ${t}`],
        [new RegExp(`^DROP\\s+TABLE\\s+(IF\\s+EXISTS\\s+)?${T}`, 'i'), `DROP TABLE ${t}`],
        [new RegExp(`^ALTER\\s+TABLE\\s+${T}\\s+DROP\\s+(COLUMN\\s+)?`, 'i'), `DROP COLUMN on ${t} (rewrites every row)`],
        [new RegExp(`^CREATE\\s+(UNIQUE\\s+)?INDEX\\b.*\\sON\\s+${T}\\s*\\(`, 'i'), `CREATE INDEX on ${t} (full scan + sort)`],
        [new RegExp(`^INSERT\\b.*\\bSELECT\\b.*\\bFROM\\s+${T}`, 'i'), `INSERT … SELECT FROM ${t} (copies the table)`],
        [new RegExp(`^(VACUUM|REINDEX\\s+${T})`, 'i'), `VACUUM/REINDEX`],
      ];
      for (const [re, what] of checks) if (re.test(s)) { hits.push(`${what}: ${s.slice(0, 90)}`); break; }
    }
  }
  return hits;
}

// schema-history.json shape:
//   { "format": 1, "epoch": 0, "entries": [ { "id": 0, "name": "baseline", "destructive": false, "spec": {...} },
//                               { "id": 1, "name": "add_foo", "destructive": false, "spec": {...} }, ... ] }
// entries[i].spec is the app's FULL declared schema after migration i (entry 0 = the schema at the
// moment the app adopted migrations). The last entry's spec must equal the schema/ files.
// "epoch" (optional, default 0) counts re-baselines: a history restarted from a new id-0 baseline gets
// epoch+1, and installs adopt it in place (src/db/app-migrations.js, HISTORY EPOCHS).
export function validateHistory(history, migrations) {
  const errors = [];
  if (!history) return ['migrations/schema-history.json is missing'];
  if (history.format !== 1) errors.push(`schema-history.json: unsupported format ${history.format}`);
  if (history.epoch != null && !(Number.isInteger(history.epoch) && history.epoch >= 0)) errors.push(`schema-history.json: epoch must be a non-negative integer (got ${JSON.stringify(history.epoch)})`);
  const ents = Array.isArray(history.entries) ? history.entries : [];
  if (!ents.length) { errors.push('schema-history.json has no entries (needs at least the id-0 baseline)'); return errors; }
  ents.forEach((e, i) => {
    if (e.id !== i) errors.push(`schema-history.json entry #${i} has id ${e.id} (ids must be 0,1,2,… in order)`);
    if (!e.spec || !e.spec.tables) errors.push(`schema-history.json entry ${e.id}: missing spec`);
  });
  if (ents.length - 1 !== migrations.length) {
    errors.push(`schema-history.json has ${ents.length - 1} migration entries but ${migrations.length} migration file pair(s) exist`);
  }
  for (let i = 1; i < ents.length; i++) {
    const m = migrations[i - 1];
    if (!m) continue;
    if (ents[i].name !== m.name) errors.push(`history entry ${i} is '${ents[i].name}' but migration ${String(m.id).padStart(4, '0')} is '${m.name}'`);
    if (m.destructive != null && !!ents[i].destructive !== !!m.destructive) errors.push(`history entry ${i} destructive=${!!ents[i].destructive} disagrees with the .up.sql header (${m.destructive ? 'yes' : 'no'})`);
  }
  return errors;
}

// ---- schema introspection (async q(sql) → array of row objects) ----

// Introspect the schema of the given base table names (unprefixed) from a live/temp DB whose objects
// carry `prefix`. Returns a SPEC: { tables: { name: { columns:{col:{type,notnull,dflt,pk}}, uniques:[[cols]] } },
// indexes: { name: { table, sql } } } — names UNPREFIXED. Tables that don't exist are omitted.
// opts.ignoreColumns: Set of column names to leave out (engine-owned columns).
export async function introspectSpec(q, { prefix = '', tables = null, ignoreColumns = ENGINE_OWNED_COLUMNS } = {}) {
  const unpfx = (n) => (prefix && n.startsWith(prefix) ? n.slice(prefix.length) : n);
  const master = await q(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('table','index') AND name NOT LIKE 'sqlite_%'`);
  const want = tables ? new Set(tables) : null;
  const spec = { tables: {}, indexes: {} };
  for (const r of master) {
    if (r.type !== 'table') continue;
    if (prefix && !r.name.startsWith(prefix)) continue;
    const base = unpfx(r.name);
    if (want && !want.has(base)) continue;
    const cols = await q(`PRAGMA table_info("${r.name}")`);
    const columns = {};
    for (const c of cols) {
      if (ignoreColumns && ignoreColumns.has(c.name)) continue;
      columns[c.name] = { type: normType(c.type), notnull: Number(c.notnull) ? 1 : 0, dflt: c.dflt_value == null ? null : String(c.dflt_value), pk: Number(c.pk) || 0 };
    }
    const uniques = [];
    const il = await q(`PRAGMA index_list("${r.name}")`);
    for (const ix of il) {
      if (ix.origin !== 'u') continue;                        // UNIQUE table constraint (autoindex)
      const ii = await q(`PRAGMA index_info("${ix.name}")`);
      uniques.push(ii.sort((a, b) => a.seqno - b.seqno).map((x) => x.name));
    }
    uniques.sort((a, b) => a.join(',').localeCompare(b.join(',')));
    spec.tables[base] = { columns, uniques };
  }
  // Un-prefix ONLY the exact names of this app's objects (never a generic prefix strip — a column
  // that merely starts with the prefix must survive).
  const objMap = [];
  for (const r of master) {
    const base = unpfx(r.type === 'table' ? r.name : r.name);
    if (r.type === 'table' && spec.tables[base]) objMap.push([r.name, base]);
    if (r.type === 'index' && r.sql && spec.tables[unpfx(r.tbl_name)]) objMap.push([r.name, base]);
  }
  for (const r of master) {
    if (r.type !== 'index' || !r.sql) continue;               // explicit CREATE INDEX only (autoindexes are in uniques)
    const tbase = unpfx(r.tbl_name);
    if (!spec.tables[tbase]) continue;
    const ddl = unprefixNames(cleanIndexDdl(r.sql), objMap);
    spec.indexes[unpfx(r.name)] = { table: tbase, ddl, sql: ddl.replace(/"/g, '').toLowerCase() };
  }
  return spec;
}

function normType(t) { return String(t || '').trim().toUpperCase().replace(/\s+/g, ' '); }

// Canonical index DDL: comments + IF NOT EXISTS removed, whitespace collapsed, case PRESERVED
// (a partial index's WHERE may hold case-sensitive literals). `sql` (lowercased, unquoted) is the
// comparison form; `ddl` is what gets re-executed when a schema is rebuilt from a spec.
function cleanIndexDdl(sql) {
  return stripComments(sql).replace(/IF\s+NOT\s+EXISTS/i, ' ').replace(/\s+/g, ' ').trim();
}
function unprefixNames(s, objMap) {
  let out = s;
  for (const [full, base] of [...objMap].sort((a, b) => b[0].length - a[0].length)) {
    if (full === base) continue;
    const esc = full.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`(?<![A-Za-z0-9_])"?${esc}"?(?![A-Za-z0-9_])`, 'g'), `"${base}"`);
  }
  return out;
}

// A non-constant DEFAULT (CURRENT_TIMESTAMP, an expression) — SQLite's ALTER TABLE ADD COLUMN cannot
// add a column with one, so an upgraded install legitimately lacks it.
// PRAGMA table_info reports an expression default WITHOUT its outer parentheses — `DEFAULT
// (datetime('now'))` comes back as `datetime('now')` — so anything that is not a plain literal is an
// expression (engine: _compute_asset.fetched_at; found 2026-10-08 when the engine schema joined the
// checker and its spec could not be rebuilt).
const LITERAL_DEFAULT = /^\s*(NULL|TRUE|FALSE|[-+]?\d+(\.\d+)?([eE][-+]?\d+)?|'(?:[^']|'')*'|[xX]'[0-9A-Fa-f]*')\s*$/i;
export function isNonConstantDefault(d) {
  if (d == null) return false;
  return /CURRENT_(TIMESTAMP|DATE|TIME)/i.test(d) || !LITERAL_DEFAULT.test(d);
}
// The DEFAULT clause text for a (PRAGMA-reported) default: literals and CURRENT_* as-is, any other
// expression re-wrapped in the parentheses SQLite requires.
function defaultSql(d) {
  const s = String(d).trim();
  if (LITERAL_DEFAULT.test(s) || /^CURRENT_(TIMESTAMP|DATE|TIME)$/i.test(s) || /^\(.*\)$/s.test(s)) return s;
  return `(${s})`;
}

// Compare two specs. `expected` is what the schema should be, `actual` what we got.
// Returns { errors:[...], warnings:[...] }. Column order is ignored (inserts always name columns).
export function compareSpecs(expected, actual, { label = '' } = {}) {
  const errors = [], warnings = [];
  const L = label ? `${label}: ` : '';
  const et = expected.tables || {}, at = actual.tables || {};
  for (const t of Object.keys(et)) {
    if (!at[t]) { errors.push(`${L}table ${t} missing`); continue; }
    const ec = et[t].columns, ac = at[t].columns;
    for (const c of Object.keys(ec)) {
      if (!ac[c]) { errors.push(`${L}column ${t}.${c} missing`); continue; }
      const e = ec[c], a = ac[c];
      if (e.type !== a.type) errors.push(`${L}column ${t}.${c} type ${a.type || '(none)'} ≠ expected ${e.type || '(none)'}`);
      if (e.pk !== a.pk) errors.push(`${L}column ${t}.${c} primary-key position ${a.pk} ≠ expected ${e.pk}`);
      if (e.notnull !== a.notnull) {
        if (e.notnull && !a.notnull && (e.dflt == null || isNonConstantDefault(e.dflt))) warnings.push(`${L}column ${t}.${c} is NOT NULL on fresh installs but nullable after ALTER ADD COLUMN (SQLite cannot add NOT NULL without a constant default)`);
        else errors.push(`${L}column ${t}.${c} NOT NULL ${a.notnull} ≠ expected ${e.notnull}`);
      }
      if ((e.dflt ?? null) !== (a.dflt ?? null)) {
        if (isNonConstantDefault(e.dflt) && a.dflt == null) warnings.push(`${L}column ${t}.${c} has DEFAULT ${e.dflt} on fresh installs only (ALTER ADD COLUMN cannot add a non-constant default)`);
        else errors.push(`${L}column ${t}.${c} DEFAULT ${a.dflt ?? 'NULL'} ≠ expected ${e.dflt ?? 'NULL'}`);
      }
    }
    for (const c of Object.keys(ac)) if (!ec[c]) errors.push(`${L}column ${t}.${c} is not in the expected schema`);
    const eu = JSON.stringify(et[t].uniques || []), au = JSON.stringify(at[t].uniques || []);
    if (eu !== au) errors.push(`${L}table ${t} UNIQUE constraints ${au} ≠ expected ${eu}`);
  }
  for (const t of Object.keys(at)) if (!et[t]) errors.push(`${L}table ${t} is not in the expected schema`);
  const ei = expected.indexes || {}, ai = actual.indexes || {};
  for (const i of Object.keys(ei)) {
    if (!ai[i]) errors.push(`${L}index ${i} missing`);
    else if (ei[i].sql !== ai[i].sql) errors.push(`${L}index ${i} definition differs:\n      got      ${ai[i].sql}\n      expected ${ei[i].sql}`);
  }
  for (const i of Object.keys(ai)) if (!ei[i]) errors.push(`${L}index ${i} is not in the expected schema`);
  return { errors, warnings };
}

// Same-shape check used to recognise which history entry a live (pre-migration-system) install is at:
// table set + column NAMES only (types/defaults may have drifted through old hand ALTERs).
export function specColumnSignature(spec) {
  const out = {};
  for (const [t, v] of Object.entries(spec.tables || {})) out[t] = Object.keys(v.columns).sort().join(',');
  return out;
}

// Definition signature of a CREATE INDEX, independent of its NAME: UNIQUE flag + everything from ON
// onward (table, columns, WHERE), comments stripped, whitespace/quotes/case normalized. Two indexes
// with equal signatures are exact duplicates.
export function indexSignature(sql) {
  const s = stripComments(sql).replace(/\s+/g, ' ').trim();
  const unique = /^CREATE\s+UNIQUE\s+INDEX/i.test(s);
  const on = s.search(/\sON\s/i);
  if (on < 0) return null;
  return (unique ? 'U|' : 'I|') + s.slice(on).replace(/"/g, '').replace(/\s*([(),])\s*/g, '$1').trim().toLowerCase();
}

// ---- synthesis (rebuild a schema from a spec, for verification and down-scaffolding) ----

const q_ = (n) => `"${String(n).replace(/"/g, '""')}"`;

export function columnDef(name, c, { forAlter = false } = {}) {
  let d = `${q_(name)}${c.type ? ' ' + c.type : ''}`;
  if (!forAlter) {
    if (c.notnull) d += ' NOT NULL';
    if (c.dflt != null) d += ` DEFAULT ${defaultSql(c.dflt)}`;
    return d;
  }
  // ALTER TABLE ADD COLUMN restrictions: no PRIMARY KEY/UNIQUE, no non-constant default, and NOT NULL
  // only together with a constant non-NULL default.
  const constDflt = c.dflt != null && !isNonConstantDefault(c.dflt);
  if (c.notnull && constDflt) d += ' NOT NULL';
  if (constDflt) d += ` DEFAULT ${defaultSql(c.dflt)}`;
  return d;
}

export function synthCreateTable(fullName, t) {
  const cols = Object.entries(t.columns);
  const pk = cols.filter(([, c]) => c.pk).sort((a, b) => a[1].pk - b[1].pk).map(([n]) => n);
  const defs = cols.map(([n, c]) => columnDef(n, c));
  if (pk.length) defs.push(`PRIMARY KEY (${pk.map(q_).join(', ')})`);
  for (const u of t.uniques || []) defs.push(`UNIQUE (${u.map(q_).join(', ')})`);
  return `CREATE TABLE ${q_(fullName)} (\n  ${defs.join(',\n  ')}\n)`;
}

// Build an empty schema from a spec into a DB (prefixed names). exec(sql) runs one statement.
export async function buildFromSpec(exec, spec, prefix = '') {
  for (const [t, v] of Object.entries(spec.tables || {})) await exec(synthCreateTable(prefix + t, v));
  const pfx = makePrefixer(prefix, [...Object.keys(spec.tables || {}), ...Object.keys(spec.indexes || {})]);
  for (const [, ix] of Object.entries(spec.indexes || {})) await exec(pfx(ix.ddl));
}

// ---- diff (for scaffolding) ----
export function diffSpecs(from, to) {
  const ch = { addTables: [], dropTables: [], addColumns: [], dropColumns: [], changedColumns: [], uniquesChanged: [], addIndexes: [], dropIndexes: [], changedIndexes: [] };
  const ft = from.tables || {}, tt = to.tables || {};
  for (const t of Object.keys(tt)) if (!ft[t]) ch.addTables.push(t);
  for (const t of Object.keys(ft)) if (!tt[t]) ch.dropTables.push(t);
  for (const t of Object.keys(tt)) {
    if (!ft[t]) continue;
    const fc = ft[t].columns, tc = tt[t].columns;
    for (const c of Object.keys(tc)) if (!fc[c]) ch.addColumns.push([t, c]);
    for (const c of Object.keys(fc)) if (!tc[c]) ch.dropColumns.push([t, c]);
    for (const c of Object.keys(tc)) if (fc[c] && JSON.stringify(fc[c]) !== JSON.stringify(tc[c])) ch.changedColumns.push([t, c]);
    if (JSON.stringify(ft[t].uniques || []) !== JSON.stringify(tt[t].uniques || [])) ch.uniquesChanged.push(t);
  }
  const fi = from.indexes || {}, ti = to.indexes || {};
  for (const i of Object.keys(ti)) { if (!fi[i]) ch.addIndexes.push(i); else if (fi[i].sql !== ti[i].sql) ch.changedIndexes.push(i); }
  for (const i of Object.keys(fi)) if (!ti[i]) ch.dropIndexes.push(i);
  return ch;
}

export function isEmptyDiff(ch) { return Object.values(ch).every((a) => a.length === 0); }

// SHA-256 hex of a string (WebCrypto — available in the extension worker and in Node ≥ 19).
export async function sha256Hex(text) {
  const buf = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text)));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Every base object name a history spec mentions (for the prefixer: migrations may reference tables
// and indexes that no longer exist in schema/).
export function historyObjectNames(history) {
  const names = new Set();
  for (const e of (history?.entries || [])) {
    for (const t of Object.keys(e.spec?.tables || {})) names.add(t);
    for (const i of Object.keys(e.spec?.indexes || {})) names.add(i);
  }
  return names;
}
