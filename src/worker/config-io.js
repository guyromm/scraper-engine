// Config export / import — the engine-and-app CONFIGURATION portability layer.
//
// A "config entity" is a table whose rows are user CONFIGURATION (not collected data), each identified
// by a portable NATURAL KEY (never an autoincrement id). Entities are declared:
//   • ENGINE: the fixed known set below (ENGINE_ENTITIES).
//   • APP:    each installed app's manifest.config.entities [{table, key:[cols], label}] — the table is
//             UNPREFIXED in the manifest; we apply the app's tablePrefix to get the real table name.
// Plus per-app _meta config keys (the app's `<prefix>*` keys), exported as a key/value entity.
//
// Export → { version, exportedAt, engine:{entityId:{key,rows}}, apps:{slug:{entityId:{key,rows}}} }.
// Import → analyze each entity's rows vs local (matched on the natural key): per row NEW / IDENTICAL /
//   CHANGED (with per-field local→file diff). Apply per the user's decisions. DEFAULT merge rule (the
//   user can override per field): fill NULL local fields from the file, LEAVE non-null local fields
//   alone — additive, never clobbers an existing value unless explicitly chosen.

import { resolveManifest } from './scraper-runtime.js';

// The ONLY engine _meta keys that are portable CONFIG (user preferences). Everything else under _meta
// (P2P active seeds, download watermarks, analyze caches, session state, …) is RUNTIME and NOT exported.
const ENGINE_META_CONFIG_KEYS = new Set([
  'p2p_display_name',       // this instance's P2P name
  'p2p_auto_download',      // auto-pull toggle
  'p2p_auto_pull_enabled',
  'p2p_shared_password',    // shared-seed encryption password (if set)
  'p2p_trust_secrets',      // trust groups [{label, secret}] — a restored/new instance rejoins its fleet
  'autocollect',            // global autocollect master (if present)
]);

// `query(sql, params)` MUST be the worker's execQuery wrapper (it translates $N placeholders → sqlite
// `?` via pgParams and returns clean {rows}). Calling the raw db.query with $N placeholders binds
// wrong / returns nothing. Set once by the handler before use.
let query = null;
export function initConfigIo(_query) { query = _query; }

// Engine-level config entities. `strip` = columns to omit on export (runtime/non-portable).
const ENGINE_ENTITIES = [
  { id: 'sync_remote', table: 'sync_remote', key: ['name'],
    label: 'API export remotes (endpoints, creds, mappings)',
    strip: ['id', 'created_at'] },
  // Engine-global config _meta keys — an EXPLICIT ALLOWLIST of true user PREFERENCES only. A broad
  // prefix match (e.g. p2p_*) wrongly swept in RUNTIME STATE (p2p_active_seeds, p2p_completed_dl_keys,
  // p2p_analyze_results, p2p_last_attempt_tf, download watermarks, …) which is NOT portable config.
  // Add a key here only if it's a setting a user would want to carry between installs.
  { id: 'engine_meta', table: '_meta', key: ['key'], label: 'Engine settings (_meta)',
    metaFilter: (k) => ENGINE_META_CONFIG_KEYS.has(k) },
];

// A quoted identifier and a $-param helper (the worker binds $N by TEXT POSITION — keep order).
const qi = (c) => `"${String(c).replace(/"/g, '""')}"`;

// Build the full registry: engine entities + every installed app's declared config entities (+ its
// _meta config keys). `db` runs SQL; `listAppSlugs` returns installed app slugs (excluding 'engine').
async function buildRegistry(db, appSlugs) {
  const registry = { engine: [], apps: {} };
  // Engine — only entities whose table actually exists.
  for (const e of ENGINE_ENTITIES) {
    const ok = await tableExists(db, e.table);
    if (ok) registry.engine.push(e);
  }
  // Apps.
  for (const slug of appSlugs) {
    if (slug === 'engine') continue;
    let manifest = null;
    try { manifest = await resolveManifest(db, slug); } catch {}
    if (!manifest) continue;
    const prefix = manifest.tablePrefix || (slug + '_');
    const entities = [];
    for (const ent of (manifest.config?.entities || [])) {
      const table = prefix + ent.table;          // manifest table is UNPREFIXED
      if (!(await tableExists(db, table))) continue;
      entities.push({ id: ent.table, table, key: ent.key || [], label: ent.label || ent.table });
    }
    // The app's _meta config keys. Prefer an EXPLICIT allowlist the app declares
    // (manifest.config.metaKeys: ["fb_autocollect", …]) so RUNTIME meta keys aren't swept in; fall
    // back to the app's table-prefix match when no allowlist is declared.
    const metaKeys = manifest.config?.metaKeys;
    if (await tableExists(db, '_meta')) {
      const filter = Array.isArray(metaKeys) && metaKeys.length
        ? (k) => metaKeys.includes(k)
        : (k) => k.startsWith(prefix);
      entities.push({ id: '_meta', table: '_meta', key: ['key'], label: `${manifest.name || slug} settings (_meta)`,
        metaFilter: filter });
    }
    if (entities.length) registry.apps[slug] = { prefix, name: manifest.name || slug, entities };
  }
  return registry;
}

async function tableExists(db, name) {
  try {
    const r = await query(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=$1`, [name]);
    return !!r.rows?.length;
  } catch { return false; }
}

// The exportable columns of an entity (all columns minus `strip`). For a _meta entity we always use
// key,value.
async function entityColumns(db, ent) {
  if (ent.table === '_meta') return ['key', 'value'];
  const r = await query(`PRAGMA table_info(${qi(ent.table)})`);
  const strip = new Set(ent.strip || []);
  return (r.rows || []).map(c => c.name).filter(c => !strip.has(c));
}

// Read an entity's config rows (for export). metaFilter narrows _meta to the entity's keys.
async function readEntityRows(db, ent) {
  const cols = await entityColumns(db, ent);
  const sel = cols.map(qi).join(', ');
  const rows = (await query(`SELECT ${sel} FROM ${qi(ent.table)}`)).rows || [];
  if (ent.metaFilter) return { cols, rows: rows.filter(r => ent.metaFilter(r.key)) };
  return { cols, rows };
}

// ---- EXPORT ----
// selection: { engine: [entityId...], apps: { slug: [entityId...] } } — omitted ⇒ everything.
export async function exportConfig(db, appSlugs, selection = null) {
  const registry = await buildRegistry(db, appSlugs);
  const out = { version: 1, exportedAt: null, engine: {}, apps: {} };   // exportedAt stamped by caller
  // SELECTION SEMANTICS (fixed 2026-10-07): a `selection` object means "export EXACTLY these".
  //   - No selection object at all (null)  => export EVERYTHING (the "omit for all" contract).
  //   - A selection object present          => an entity/app ABSENT from it exports NOTHING.
  // The old form used `selection?.apps?.[slug] || (ALL entities of that app)` PER SLUG, so any app the
  // user did NOT select still dumped ALL its entities — ticking only facebook produced a 150KB file
  // with instagram+yad2 fully included. The fallback-to-all must apply ONLY when selection is null,
  // never per-missing-key.
  const hasSel = selection != null;
  const wantEngine = hasSel ? (selection.engine || []) : registry.engine.map(e => e.id);
  for (const ent of registry.engine) {
    if (!wantEngine.includes(ent.id)) continue;
    const { cols, rows } = await readEntityRows(db, ent);
    out.engine[ent.id] = { key: ent.key, label: ent.label, cols, rows };
  }
  for (const [slug, app] of Object.entries(registry.apps)) {
    // hasSel: only the ids the user picked for THIS slug (absent slug => [] => nothing).
    // no selection: all of this app's entities.
    const want = hasSel ? (selection.apps?.[slug] || []) : app.entities.map(e => e.id);
    const bag = {};
    for (const ent of app.entities) {
      if (!want.includes(ent.id)) continue;
      const { cols, rows } = await readEntityRows(db, ent);
      bag[ent.id] = { key: ent.key, label: ent.label, cols, rows };
    }
    if (Object.keys(bag).length) out.apps[slug] = { name: app.name, entities: bag };
  }
  return out;
}

// List the registry (entity ids + row counts) for the export screen's selection UI.
export async function listConfigEntities(db, appSlugs) {
  const registry = await buildRegistry(db, appSlugs);
  const engine = [];
  for (const ent of registry.engine) {
    const { rows } = await readEntityRows(db, ent);
    engine.push({ id: ent.id, label: ent.label, key: ent.key, count: rows.length });
  }
  const apps = {};
  for (const [slug, app] of Object.entries(registry.apps)) {
    const list = [];
    for (const ent of app.entities) { const { rows } = await readEntityRows(db, ent); list.push({ id: ent.id, label: ent.label, key: ent.key, count: rows.length }); }
    apps[slug] = { name: app.name, entities: list };
  }
  return { engine, apps };
}

// Locate the registry entity for a scope+slug+entityId (needed by analyze/apply to find the real
// table + key + columns).
async function findEntity(db, appSlugs, scope, slug, entityId) {
  const registry = await buildRegistry(db, appSlugs);
  if (scope === 'engine') return registry.engine.find(e => e.id === entityId) || null;
  return registry.apps[slug]?.entities.find(e => e.id === entityId) || null;
}

// Compose a row's key string from the key columns (stable join).
const keyOf = (row, keyCols) => keyCols.map(k => String(row[k] ?? '')).join('');

// ---- ANALYZE ----
// Compare an uploaded config against local. Returns, per entity: matched/new/changed with per-field
// diffs, so the UI can prompt exactly what to import. Does NOT touch the DB.
export async function analyzeImport(db, appSlugs, imported) {
  const result = { engine: {}, apps: {} };
  const doScope = async (scopeBag, entMap) => {
    const out = {};
    for (const [entityId, payload] of Object.entries(entMap || {})) {
      const ent = await findEntity(db, appSlugs, scopeBag.scope, scopeBag.slug, entityId);
      if (!ent) { out[entityId] = { missing: true, label: payload.label || entityId }; continue; }
      const keyCols = ent.key?.length ? ent.key : (payload.key || []);
      const cols = await entityColumns(db, ent);
      // Local rows by key.
      const localRows = (await readEntityRows(db, ent)).rows;
      const localByKey = new Map(localRows.map(r => [keyOf(r, keyCols), r]));
      const rowsOut = [];
      for (const fileRow of (payload.rows || [])) {
        const k = keyOf(fileRow, keyCols);
        const local = localByKey.get(k);
        if (!local) { rowsOut.push({ key: k, status: 'new', file: fileRow }); continue; }
        // CHANGED? per-field diff over the exportable columns (excluding the key cols).
        const fields = [];
        for (const c of cols) {
          if (keyCols.includes(c)) continue;
          const lv = local[c] ?? null, fv = fileRow[c] ?? null;
          if (String(lv) !== String(fv)) fields.push({ col: c, local: lv, file: fv, localNull: lv === null });
        }
        rowsOut.push({ key: k, status: fields.length ? 'changed' : 'identical', file: fileRow, local, fields });
      }
      // dataCols = the exportable, NON-key columns, in a stable order — the spreadsheet's columns.
      const dataCols = cols.filter(c => !keyCols.includes(c));
      out[entityId] = { label: ent.label, key: keyCols, table: ent.table, cols: dataCols,
        rows: rowsOut,
        counts: { new: rowsOut.filter(r => r.status === 'new').length,
                  changed: rowsOut.filter(r => r.status === 'changed').length,
                  identical: rowsOut.filter(r => r.status === 'identical').length } };
    }
    return out;
  };
  result.engine = await doScope({ scope: 'engine' }, imported.engine);
  for (const [slug, appBag] of Object.entries(imported.apps || {})) {
    result.apps[slug] = { name: appBag.name || slug, entities: await doScope({ scope: 'app', slug }, appBag.entities) };
  }
  return result;
}

// ---- APPLY ----
// decisions: array of { scope, slug, entityId, key, action, row, fields } where:
//   action 'insert'  → new row: INSERT the file row.
//   action 'update'  → existing row: UPDATE only the listed `fields` (col names) to the file's values.
// Everything is keyed on the entity's natural key. Runs as individual upserts (no destructive deletes
// unless a future 'overwrite' path is added). Returns per-decision outcome.
export async function applyImport(db, appSlugs, decisions) {
  const results = [];
  for (const d of decisions) {
    try {
      const ent = await findEntity(db, appSlugs, d.scope, d.slug, d.entityId);
      if (!ent) { results.push({ ...ref(d), ok: false, error: 'entity not found locally' }); continue; }
      const keyCols = ent.key?.length ? ent.key : (d.key || []);
      const allCols = await entityColumns(db, ent);
      if (d.action === 'insert') {
        // INSERT the whole file row (only exportable columns present in the row).
        const cols = allCols.filter(c => c in d.row);
        const params = cols.map(c => d.row[c]);
        const ph = cols.map((_, i) => `$${i + 1}`).join(', ');
        await query(`INSERT INTO ${qi(ent.table)} (${cols.map(qi).join(', ')}) VALUES (${ph})
                        ON CONFLICT (${keyCols.map(qi).join(', ')}) DO NOTHING`, params);
        results.push({ ...ref(d), ok: true, did: 'insert' });
      } else if (d.action === 'update') {
        const fields = (d.fields || []).filter(c => allCols.includes(c) && !keyCols.includes(c));
        if (!fields.length) { results.push({ ...ref(d), ok: true, did: 'noop' }); continue; }
        const setSql = fields.map((c, i) => `${qi(c)} = $${i + 1}`).join(', ');
        const params = fields.map(c => d.row[c]);
        const whereSql = keyCols.map((c, i) => `${qi(c)} = $${fields.length + i + 1}`).join(' AND ');
        params.push(...keyCols.map(c => d.row[c]));
        await query(`UPDATE ${qi(ent.table)} SET ${setSql} WHERE ${whereSql}`, params);
        results.push({ ...ref(d), ok: true, did: 'update', fields });
      } else {
        results.push({ ...ref(d), ok: false, error: `unknown action '${d.action}'` });
      }
    } catch (e) { results.push({ ...ref(d), ok: false, error: String(e.message) }); }
  }
  return { ok: true, results };
}
const ref = (d) => ({ scope: d.scope, slug: d.slug, entityId: d.entityId, key: d.key });
