// _meta SETTINGS EDITOR, worker side (#431 step 6; contract agreed with dev-a in board thread 6139, msg 6140).
//
// _meta holds three different things under one table: operator SETTINGS (what a person may change), runtime STATE
// (cursors, watermarks, pace marks: editing one by hand silently skips or repeats ingestion) and CREDENTIALS. The
// editor only edits what is DECLARED editable: the engine's keys below, an app's keys in manifest.config.keys (same
// shape). Everything else is listed read-only.
//
// SECRETS NEVER LEAVE THE WORKER. The page is reachable over the scraper-web relay, so hiding a value in the page is
// not enough (the table-browser lesson, !766): the worker decides here and sends '‹hidden›' instead of the value.
// A value is hidden when its key is declared secret, when its NAME looks secret, or when its VALUE does (dev-a: a
// JWT, a long hex/base64 run, or JSON with a password/secret/token/key/jwt field at any depth). Secret keys are
// write-only: the page sees "set / not set" and may replace them.
//
// Declaration: { key | pattern, type: bool|int|number|string|json|enum, values?: [...] (enum), description,
//                secret?: true, kind?: 'state' (read-only runtime), clearable?: true (a "clear" button that deletes it) }
// `pattern` is a glob with '*' (e.g. 'agg_wm:*').

export const ENGINE_META_KEYS = [
  // ---- credentials (write-only) ----
  { key: 'p2p_trust_secrets', type: 'json', secret: true, description: 'Trust-group secrets: peers holding one are trusted peer-wide. Also set from .dev-instance.json and the Apps page.' },
  { key: 'log_reader_key', type: 'string', secret: true, description: 'Key that lets a log reader fetch this install\'s operational logs.' },
  { key: 'remote_ui_token', type: 'string', secret: true, description: 'Token for the remote dashboard relay.' },
  // ---- settings ----
  { key: 'p2p_enabled', type: 'bool', description: 'P2P sync on/off. Core function: never leave it off (CLAUDE.md).' },
  { key: 'p2p_public_code', type: 'bool', description: 'Join the public code room (app code exchange with any peer).' },
  { key: 'p2p_ingest_rule2_tables', type: 'json', description: 'Tables whose P2P ingest also takes the peer\'s older and in-between sightings (rule 2). Edit with tools/rule2-tables.mjs where possible.' },
  { key: 'p2p_range_chunk_min_bytes', type: 'int', description: 'Smallest range a seed is cut into, in bytes.' },
  { key: 'p2p_rule2_min_headroom_bytes', type: 'int', description: 'Rule-2 ingests pause below this much free space (Chrome-reported headroom).' },
  { key: 'p2p_range_warm_cap', type: 'int', description: 'How many cold ranges stay warm (seeded) at once.' },
  { key: 'p2p_seed_file_cap_bytes', type: 'int', description: 'Cap on kept seed .zst files together (default 10 GB, least recently used dropped first).' },
  { key: 'remote_ui_url', type: 'string', description: 'URL of the remote dashboard relay.' },
  { key: 'log_readers', type: 'json', description: 'Who may read this install\'s logs.' },
  { pattern: 'priority_list_url:*', type: 'string', description: 'Unauthenticated URL of an external priority list for this app (refreshed every ~30 min).' },
  { pattern: '*_autocollect', type: 'bool', description: 'The app collects on its own (opens and drives its worker tabs).' },
  { pattern: '*_worker_tabs', type: 'int', description: 'How many worker tabs the app runs.' },
  // ---- runtime state (read-only) ----
  ...['agg_wm:*', 'mat_full:*', 'mat_lastrun:*', 'mat_rowid:*', 'mat_wm:*', 'rollup_wm:*', 'scan_floor:*', 'scan_window:*',
      'snap_ingest_cursor:*', 'snap_ingest_window:*', 'snap_local_wm:*', 'snap_scan:*', 'snaptbl_count:*', 'snaptbl_ver:*',
      'rederive_cursor:*', 'p2p_range_rows:*', 'app_migration_epoch:*', 'priority_list_status:*', '*_next_round_at:*',
      'bot_wall_streak:*']
    .map((pattern) => ({ pattern, type: 'string', kind: 'state', description: 'Runtime cursor / watermark / pace mark. Editing it by hand skips or repeats work.' })),
  ...['running_build', 'running_build_sha', 'sw_running_build', 'schema_version', 'storage_persisted', 'probe_write_test',
      'r_backup_last_id', 'rederived_tables', 'sync_push_rr_cursor', 'p2p_display_name', 'p2p_active_seeds', 'p2p_analyze_results',
      'p2p_auto_download', 'p2p_completed_dl_keys', 'p2p_dl_resumable', 'p2p_last_attempt_tf', 'engine_migration_blocked']
    .map((key) => ({ key, type: 'string', kind: 'state', description: 'Runtime state kept by the engine.' })),
  // ---- clearable flags ----
  { pattern: '*_wall', type: 'json', kind: 'state', clearable: true, description: 'A collector stopped at a wall and needs a human: look, then clear it (collection-alarm).' },
];

const globRe = (g) => new RegExp('^' + g.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
const compiled = new WeakMap();
function matches(decl, key) {
  if (decl.key) return decl.key === key;
  let re = compiled.get(decl);
  if (!re) { re = globRe(String(decl.pattern || '')); compiled.set(decl, re); }
  return re.test(key);
}
/** The declaration for a key: exact keys first, then patterns, app declarations before the engine's. */
export function findDecl(key, appDecls = []) {
  const all = [...appDecls, ...ENGINE_META_KEYS];
  return all.find((d) => d.key && matches(d, key)) || all.find((d) => d.pattern && matches(d, key)) || null;
}

// Name-based: the same families as the table browser's SECRET_KEY_SQL (lib/TableBrowser.svelte).
const SECRET_NAME = /secret|password|passwd|token|jwt|bearer|cookie|session|api[-_]?key|private|credential|(?:^|_)key$|_key:/i;
const SECRET_FIELD = /pass|secret|token|jwt|bearer|cookie|session|api[-_]?key|private|credential|^key$|_key$/i;
function jsonHasSecretField(v, depth = 0) {
  if (depth > 12 || v == null || typeof v !== 'object') return false;
  for (const [k, x] of Object.entries(v)) {
    if (SECRET_FIELD.test(k) && x != null && x !== '' && x !== false) return true;
    if (jsonHasSecretField(x, depth + 1)) return true;
  }
  return false;
}
/** Does a VALUE look like a credential (dev-a's rule 1)? */
export function valueLooksSecret(value) {
  const s = String(value ?? '');
  if (/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/.test(s)) return true;          // a JWT
  if (/[0-9a-f]{32,}/i.test(s) && !/^[0-9a-f]{40}$/i.test(s.trim())) return true; // long hex (a bare 40-hex git sha is not one)
  if (/[A-Za-z0-9+/=_-]{32,}/.test(s) && /[A-Z]/.test(s) && /[a-z]/.test(s) && /\d/.test(s) && !/\s/.test(s.slice(0, 200))) {
    // a long mixed-case base64-ish run with digits; URLs and paths are common in _meta, so not when it is one
    if (!/^https?:\/\//i.test(s.trim()) && !/^[\w./:-]+\.[a-z]{2,4}$/i.test(s.trim())) return true;
  }
  if (/^[[{]/.test(s.trim())) { try { if (jsonHasSecretField(JSON.parse(s))) return true; } catch { /* not JSON */ } }
  return false;
}

const PREVIEW = 400;
/** One _meta row as the page may see it. `appDecls` = the owning app's manifest.config.keys. */
export function describeMeta(key, value, appDecls = []) {
  const decl = findDecl(key, appDecls);
  const isSet = value != null && value !== '';
  const length = value == null ? 0 : String(value).length;
  let hidden = null;
  if (decl?.secret) hidden = 'secret';
  else if (SECRET_NAME.test(key) && !(decl && decl.kind === 'state')) hidden = 'looks secret';
  else if (valueLooksSecret(value)) hidden = 'looks secret';
  const editable = !!decl && decl.kind !== 'state';
  return {
    key, isSet, length,
    value: hidden ? null : (length > PREVIEW ? String(value).slice(0, PREVIEW) : value),
    truncated: !hidden && length > PREVIEW,
    hidden,
    declared: decl ? { type: decl.type || 'string', values: decl.values || null, description: decl.description || '',
                       kind: decl.kind || 'setting', secret: !!decl.secret, clearable: !!decl.clearable } : null,
    editable, clearable: !!decl?.clearable,
  };
}

/** Validate and normalise a value for a declared key. Returns { ok, value } or { ok: false, error }. */
export function checkValue(decl, raw) {
  const s = raw == null ? '' : String(raw);
  switch (decl.type) {
    case 'bool': if (!['0', '1', 'true', 'false'].includes(s)) return { ok: false, error: 'bool: 1 or 0' }; return { ok: true, value: (s === '1' || s === 'true') ? '1' : '0' };
    case 'int': if (!/^-?\d+$/.test(s.trim())) return { ok: false, error: 'int expected' }; return { ok: true, value: String(parseInt(s, 10)) };
    case 'number': if (!Number.isFinite(Number(s))) return { ok: false, error: 'number expected' }; return { ok: true, value: String(Number(s)) };
    case 'json': try { return { ok: true, value: JSON.stringify(JSON.parse(s)) }; } catch (e) { return { ok: false, error: 'JSON: ' + e.message }; }
    case 'enum': if (!(decl.values || []).map(String).includes(s)) return { ok: false, error: `one of ${(decl.values || []).join(', ')}` }; return { ok: true, value: s };
    default: return { ok: true, value: s };
  }
}
