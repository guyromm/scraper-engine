// Engine-level incremental HTTPS push-sync to PostgREST remotes.
//
// Runs in the OFFSCREEN document (the only context with fetch() + DB access). For each ENABLED
// sync_remote row it:
//   1. logs in (POST {email,password} → login_url) to get a JWT if none cached / expired / 401,
//      and decodes the JWT's `email` claim = the pushing user's identity (stamped as `synced_by`),
//   2. reads the next batch of NEW snapshot rows incrementally by the snapshot's observedAt column
//      (WHERE observedAt > last_pushed_ts ORDER BY observedAt LIMIT batch_size) — the SAME watermark
//      cursor local snapshotting uses,
//   3. POSTs them VERBATIM (snapshot columns 1:1) to post_url with Authorization: Bearer <jwt> and
//      plain INSERT (Prefer: return=minimal); a 409 duplicate-key is treated as success, advancing last_pushed_ts.
//
// The snapshot table's observedAt column is looked up from the manifest-derived registry
// (snapshotTablesKeyMeta), so this is generic over ANY app's snapshot — no app-specific code.
//
// Errors are recorded to sync_remote_state.last_error and DO NOT loop: bad creds (HTTP 400 P0001)
// stop that remote for the tick; a 401 triggers exactly one re-login+retry.

// One POST body stays under this many bytes (JSON chars); larger batches are split before sending (see sendBatch).
// 2 MB: classifier's ingress measured 40 KB/s from dev-a on 2026-11-08 (Cloudflare 625 KB/s on the same link), so an
// 8 MB body took 69-200 s; 2 MB stays well inside PUSH_TIMEOUT_MS even there.
const PUSH_BODY_MAX = 2 * 1024 * 1024;
const PUSH_TIMEOUT_MS = 120000;
// Per-remote set of columns the remote rejected with PGRST204 (see sendBatch) — omitted from its pushes.
const _rejectedCols = new Map();   // remote.id → Set<column>
function rejectedColumns(id) { let s = _rejectedCols.get(id); if (!s) _rejectedCols.set(id, s = new Set()); return s; }

let queryWorker = null;   // (sql, params) → { rows }
let execWorker = null;    // (type, payload) → result   (type 'db:exec' / 'db:query')

// PUSH OUTCOMES GO TO THE log TABLE (source 'sync-push'). last_error is cleared by the next good batch, and
// console output dies with the offscreen document, so a remote that saw an HTTP 400 had nothing to ask us
// about: the response body was gone (thread #6517). The body is PostgREST's error JSON, never the payload.
function dbLog(level, msg) {
  try { queryWorker?.(`INSERT INTO log (source, level, msg) VALUES ('sync-push', ?, ?)`, [level, String(msg).slice(0, 500)])?.catch?.(() => {}); } catch {}
}

import { ENGINE_OWNED_COLUMNS } from '../shared/app-schema.js';

// Columns NEVER sent to a PostgREST remote. The remote table is a 1:1 schema: any column it lacks makes
// PostgREST reject the WHOLE batch (PGRST204 "Could not find the 'x' column", HTTP 400) and stalls the
// export — so every column that exists only locally must be listed here.
//   account_id — server-filled from the JWT claim, immutable on the remote.
//   effort     — engine-local yad2 dashboard attribution, absent on the remote (broke the push once).
//   produced_by_app_rev / produced_by_engine_rev — engine-owned per-row version stamps (ENGINE_OWNED_COLUMNS).
// (import_* / imported_at DO exist on the remotes and push fine.)
const NOT_PUSHED = new Set(['account_id', 'effort', ...ENGINE_OWNED_COLUMNS]);
// PER-REMOTE COLUMN RENAME (2026-10-19, sync_remote.column_map). A JSON object {localColumn: remoteColumn}; a
// mapped column is sent under the remote's name and NOT under its own. First use: the yad2 backend asked for our
// capture id (r_id, an id in OUR r table) in its own column src_r_id, with its r_id left NULL, because our ids
// collide with its own r serial and resolved to unrelated rows of theirs (board #310/#334).
function columnMapFor(remote) {
  try { const m = JSON.parse(remote?.column_map || 'null'); return (m && typeof m === 'object') ? m : null; } catch { return null; }
}
// JSON COLUMNS GO AS JSON (2026-10-20, found by the yad2 agent). SQLite keeps a snapshot's raw item `v` as TEXT,
// and it was sent as that string, so a remote jsonb column stored a JSON *string*: every v->>'field' read NULL for
// our rows (760/760 motorcycles; cars and every other push the same). `v` and *_json columns holding JSON
// object/array text are now sent parsed: a jsonb column gets the object, a text column still gets JSON text.
// `raw` too (2026-11-04): ig_about_profile_snapshot.raw is the IG response, and classifier's column is jsonb.
const isJsonCol = (k) => k === 'v' || k === 'raw' || k.endsWith('_json');
function asJson(val) {
  if (typeof val !== 'string') return val;
  const c = val.trimStart()[0];
  if (c !== '{' && c !== '[') return val;
  try { return JSON.parse(val); } catch { return val; }
}
// PER-REMOTE PUSH OPTIONS (2026-11-08, sync_remote.push_options, board #67/4). JSON {prefer, constants}:
//   prefer    — the Prefer header for this remote. Default return=minimal (plain INSERT, dupes bisected). A remote
//               that grants SELECT on its key columns can take resolution=ignore-duplicates (post_url carries its
//               ?on_conflict=), so rows it already holds (e.g. relayed by a peer) are skipped server-side instead
//               of rolling the whole batch back. classifier's direct FB login is built for exactly that.
//   constants — {column: value} stamped on every row after column_map (over synced_by too), e.g.
//               import_source='dev-a-direct' so the receiver can tell this path from dev-b's relay.
function pushOptionsFor(remote) {
  try { const o = JSON.parse(remote?.push_options || 'null'); return (o && typeof o === 'object') ? o : {}; } catch { return {}; }
}
//   every_sighting — true: send every sighting of an item, not only the first (see the walk's dedup predicate).
// COMPUTED + WHITELISTED COLUMNS, PHOTO ROWS (2026-11-10, board #194/2: dev-a -> client-b pet group posts). Three more
// push_options keys, for a receiver whose table is not the snapshot's shape:
//   computed — {column: "SQL expression over the snapshot row t"}, selected next to t.* (e.g. category from the
//              group's collection target, published_ts from an epoch). Set by whoever configures the remote, like
//              row_filter.
//   columns  — [column, ...]: the ONLY columns sent, applied last (after column_map, computed, synced_by and
//              constants), so nothing outside the receiver's contract leaves the host (e.g. no poster name/id).
//   photos   — {urls, key, captured_at}: instead of the row, send one row per image: {post_url: t[key], position,
//              mime, bytes_b64, captured_ts: t[captured_at]}, fetching every URL in the JSON array t[urls].
//              Bytes, not URLs, because fbcdn URLs expire. An image that can't be fetched (expired: 403) is not
//              sent and is counted in console; the post row is still pushed by its own remote.
//              CACHE FIRST (guy 12-11, #729: "taking pics from cache is an act of efficiency and convenience, not
//              mandatory. if we don't scroll and thus images are not loaded into cache then obviously a separate image
//              download step is required"): a URL whose bytes the collector already stored from the browser cache
//              (the app's `<prefix>_images` table, image_url -> mime, hex; `images` in the spec names another table)
//              is sent from there; only the rest is downloaded. The FB group visit is its feed replay, which never
//              draws the photos, so pethelp's come from the download today. Running totals per remote in
//              _meta 'sync_push_photo_counts:<remote id>' ({cache, download, failed}), so #729 can read the split.
function computedSel(opts) {
  const c = opts && opts.computed && typeof opts.computed === 'object' ? opts.computed : null;
  if (!c) return '';
  return Object.entries(c).map(([k, expr]) => `, (${expr}) AS "${String(k).replace(/"/g, '')}"`).join('');
}
function whitelist(r, opts) {
  if (!Array.isArray(opts?.columns) || !opts.columns.length) return r;
  const o = {};
  for (const k of opts.columns) if (Object.prototype.hasOwnProperty.call(r, k)) o[k] = r[k];
  return o;
}
const _photoCache = new Map();   // url -> {mime, b64} | null, for one push call's bisection retries
const toIsoZ = (v) => { if (v == null) return v; const s = String(v); return /Z$|[+-]\d\d:?\d\d$/.test(s) ? s : s.replace(' ', 'T') + 'Z'; };
async function fetchPhoto(url) {
  if (_photoCache.has(url)) return _photoCache.get(url);
  let out = null;
  try {
    const resp = await fetch(url, { credentials: 'omit', signal: AbortSignal.timeout(30000) });
    if (resp.ok) {
      const buf = new Uint8Array(await resp.arrayBuffer());
      if (buf.length > 100) {
        let bin = ''; for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
        out = { mime: (resp.headers.get('content-type') || 'image/jpeg').split(';')[0], b64: btoa(bin) };
      }
    }
  } catch {}
  if (_photoCache.size > 500) _photoCache.clear();
  _photoCache.set(url, out);
  return out;
}
const hexToB64 = (hex) => {
  let bin = ''; for (let i = 0; i + 1 < hex.length; i += 2) bin += String.fromCharCode(parseInt(hex.substr(i, 2), 16));
  return btoa(bin);
};
async function storedPhoto(table, url) {   // bytes the collector stored from the browser cache, or null
  if (!table) return null;
  try {
    const r = (await q(`SELECT i.mime AS mime, i.hex AS hex FROM "${table}" i WHERE i.image_url = $1`, [url]))[0];
    if (r && r.hex && r.hex.length > 200) return { mime: (r.mime || 'image/jpeg').split(';')[0], b64: hexToB64(r.hex) };
  } catch {}
  return null;
}
async function photoRows(rows, spec, remote) {
  const out = []; const n = { cache: 0, download: 0, failed: 0 };
  let table = spec.images || (String(remote?.snapshot_table || '').split('_')[0] + '_images');
  try { if (!(await q(`SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name=$1`, [table])).length) table = null; } catch { table = null; }
  for (const row of rows) {
    let urls = [];
    try { urls = JSON.parse(row[spec.urls] || '[]'); } catch {}
    if (!Array.isArray(urls)) continue;
    for (let i = 0; i < urls.length; i++) {
      let ph = await storedPhoto(table, urls[i]);
      if (ph) n.cache++;
      else { ph = await fetchPhoto(urls[i]); if (ph) n.download++; }
      if (!ph) { n.failed++; continue; }
      out.push({ post_url: row[spec.key], position: i, mime: ph.mime, bytes_b64: ph.b64, captured_ts: toIsoZ(row[spec.captured_at || 'seen_at']) });
    }
  }
  if (n.failed) console.warn(`[sync-push] photos: ${n.failed} image(s) could not be fetched (expired or gone), not sent`);
  if (remote?.id != null && (n.cache || n.download || n.failed)) {
    try {
      const k = 'sync_push_photo_counts:' + remote.id;
      let c = {}; try { c = JSON.parse((await q(`SELECT m.value AS v FROM _meta m WHERE m.key=$1`, [k]))[0]?.v || '{}'); } catch {}
      for (const f of ['cache', 'download', 'failed']) c[f] = (Number(c[f]) || 0) + n[f];
      c.since = c.since || new Date().toISOString(); c.at = new Date().toISOString();
      await exec(`INSERT INTO _meta (key, value) VALUES ($1, $2) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [k, JSON.stringify(c)]);
    } catch {}
  }
  return out;
}
function mapRow(row, colMap, drop) {
  const r = {};
  for (const k of Object.keys(row)) {
    if (k === '_rid' || NOT_PUSHED.has(k) || drop.has(k)) continue;
    const to = colMap && Object.prototype.hasOwnProperty.call(colMap, k) ? colMap[k] : k;
    if (to) r[to] = isJsonCol(k) ? asJson(row[k]) : row[k];
  }
  return r;
}

export function init(_queryWorker, _execWorker) {
  queryWorker = _queryWorker;
  execWorker = _execWorker;
}

async function q(sql, params = []) {
  const r = await queryWorker(sql, params);
  if (r?.error) throw new Error(r.error);
  return r?.rows || [];
}
async function exec(sql, params = []) {
  const r = await execWorker('db:exec', { sql, params });
  if (r?.error) throw new Error(r.error);
  return r;
}

// Decode a JWT payload without verifying (we only need the `email` claim + exp). base64url → JSON.
function decodeJwt(token) {
  try {
    const part = String(token).split('.')[1];
    if (!part) return {};
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '=');
    return JSON.parse(atob(b64));
  } catch { return {}; }
}

// The observedAt (watermark) column for a snapshot table, from the manifest-derived registry.
async function observedAtFor(table) {
  try {
    const { snapshotTablesKeyMeta } = await import('../worker/snapshot-transfer.js');
    const meta = snapshotTablesKeyMeta().find(m => m.name === table);
    return meta?.observedAt || 'seen_at';
  } catch { return 'seen_at'; }
}

// The DEDUP key columns for a snapshot table — the snapshot's OWN local UNIQUE index MINUS the
// observedAt watermark. This is the AUTHORITATIVE identity the snapshot pipeline uses, so the remote
// UNIQUE index must match it EXACTLY. Read straight from sqlite_master (always present in the offscreen
// via q(), unlike the manifest registry which may not be populated here). Guessing (e.g. just "id")
// silently collapses distinct rows: FB reactions key on (id, feedback_target_id) = reactor+post; keying
// on "id" alone (the reactor) merged 147k reactions down to 42k on the remote. Returns [] if none found.
async function keyColsFor(table) {
  const observedAt = await observedAtFor(table);
  // 1) The snapshot's own UNIQUE index — the ground-truth conflict tuple.
  try {
    const rows = await q(
      `SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name=$1 AND sql LIKE '%UNIQUE%'`, [table]);
    for (const r of rows) {
      const m = String(r.sql || '').match(/\(([^)]*)\)\s*$/);   // cols inside the final ( … )
      if (!m) continue;
      // STRIP SORT MODIFIERS + COLLATE (2026-09-06). A unique index column can carry a sort
      // direction (`seen_at DESC`) or a collation (`token COLLATE NOCASE`); sqlite_master stores the
      // full clause. Without stripping it, the parsed keyCol becomes the literal string
      // "seen_at DESC", which (a) never equals observedAt so it is NOT filtered out, and (b) is then
      // emitted into the dedup predicate as p."seen_at DESC" = t."seen_at DESC" → "no such column:
      // p.seen_at DESC", failing EVERY incremental push once a watermark exists (measured on the yad2
      // snapshots whose unique index is `(token, seen_at DESC)`). Reduce each entry to its bare column
      // name: drop a trailing ASC/DESC and any COLLATE <name>, then unquote.
      const cols = m[1].split(',')
        .map(c => c.trim()
          .replace(/\s+COLLATE\s+["\w]+/i, '')      // remove COLLATE <name>
          .replace(/\s+(ASC|DESC)\s*$/i, '')        // remove trailing sort direction
          .trim()
          .replace(/^"|"$/g, ''))
        .filter(Boolean);
      // KEEP observedAt IN THE IDENTITY (2026-09-08). This USED to strip observedAt (seen_at),
      // assuming the REMOTE dedups on identity-minus-seen_at so re-captures of the same post/reactor
      // collapse to one row. But every export remote's unique index NOW INCLUDES seen_at
      // (yad2 (token,seen_at), fb_reactions (id,feedback_target_id,seen_at), ig posts (post_pk,
      // seen_at)) — a re-capture at a LATER seen_at is a DISTINCT, wanted remote row (it carries
      // updated engagement AND, for IG, the image_url that only later captures have). Stripping seen_at
      // made the collapse throw those rows away and the dedup predicate mark the whole post "already
      // sent" — so image-bearing re-captures NEVER reached the remote (measured: IG post images stuck
      // NULL on classifier). Using the FULL unique tuple (seen_at included) means collapse only drops
      // exact-duplicate (identity, seen_at) rows and dedup only skips rows truly already present.
      const keys = cols;
      if (keys.length) return keys;
    }
  } catch {}
  // 2) Fallback: the manifest-derived registry (if populated in this context).
  try {
    const { snapshotTablesKeyMeta } = await import('../worker/snapshot-transfer.js');
    const meta = snapshotTablesKeyMeta().find(m => m.name === table);
    return (meta?.keyCols || []).filter(c => c !== observedAt);
  } catch { return []; }
}

async function setState(remoteId, fields) {
  // Upsert one field-set into sync_remote_state.
  const cols = Object.keys(fields);
  const setClause = cols.map((c, i) => `${c}=$${i + 2}`).join(', ');
  const insCols = ['remote_id', ...cols].join(', ');
  const insVals = ['$1', ...cols.map((_, i) => `$${i + 2}`)].join(', ');
  await exec(
    `INSERT INTO sync_remote_state (${insCols}) VALUES (${insVals})
     ON CONFLICT(remote_id) DO UPDATE SET ${setClause}`,
    [remoteId, ...cols.map(c => fields[c])]
  );
}

// Build the login request body from the remote's login_body_template. The tokens EMAIL and PASSWORD
// (bare, unquoted, in the template) are replaced with the JSON-encoded email/password values, so the
// template stays valid JSON. Default (no/blank template): {"email":EMAIL,"password":PASSWORD}. Use e.g.
// {"em":EMAIL,"ps":PASSWORD} for endpoints with non-standard field names. Substituting the
// JSON-encoded value (not a raw string) safely escapes quotes/backslashes in the credentials.
export function buildLoginBody(remote) {
  const tpl = (remote.login_body_template || '').trim() || '{"email":EMAIL,"password":PASSWORD}';
  const emailJson = JSON.stringify(String(remote.email ?? ''));
  const passJson = JSON.stringify(String(remote.password ?? ''));
  // Replace ALL occurrences of the bare tokens. Word-boundary-ish guards avoid touching a key that
  // merely contains the substring (e.g. a key literally named "email" stays as the string "email").
  const filled = tpl
    .replace(/\bEMAIL\b/g, emailJson)
    .replace(/\bPASSWORD\b/g, passJson);
  // Validate it parses; if the user typed malformed JSON, fail loudly rather than POST garbage.
  try { JSON.parse(filled); } catch (e) { throw new Error(`login_body_template is not valid JSON after substitution: ${e.message}`); }
  return filled;
}

// Log in and cache the JWT + its email claim + exp on the remote's state row.
// STATIC-TOKEN REMOTES (2026-11-13, #242/5 client-c): a receiver that issues a long-lived bearer token instead of a
// login (client-c's client-c_collector token) has no login_url. Its token is seeded into sync_remote_state.jwt with
// jwt_exp NULL, which ensureToken already serves as long as it is cached. There is nothing to re-login with, so a
// missing or rejected (401) token stops that remote with a plain last_error instead of fetch('').
async function login(remote) {
  if (!String(remote?.login_url || '').trim()) {
    throw new Error('static token rejected or missing (no login_url to re-login with): re-seed sync_remote_state.jwt for this remote');
  }
  const resp = await fetch(remote.login_url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: buildLoginBody(remote),
  });
  const text = await resp.text();
  if (!resp.ok) {
    // PostgREST bad-creds RPC returns 400 with {"code":"P0001","message":"invalid credentials"}.
    let msg = `login HTTP ${resp.status}`;
    try { const j = JSON.parse(text); if (j.message) msg = `login: ${j.message}` + (j.code ? ` (${j.code})` : ''); } catch {}
    throw new Error(msg);
  }
  let token = null;
  // access_token: OAuth-style token endpoints, e.g. auth's machine logins (doc:auth-integration 1c, 12-07).
  try { const j = JSON.parse(text); token = j.token || j.jwt || j.access_token || (typeof j === 'string' ? j : null); }
  catch { token = text.trim().replace(/^"|"$/g, ''); }   // scalar text response
  if (!token) throw new Error('login: no token in response');
  const claims = decodeJwt(token);
  const email = claims.email || remote.email || null;
  const exp = Number.isFinite(claims.exp) ? claims.exp : null;
  await setState(remote.id, { jwt: token, jwt_email: email, jwt_exp: exp });
  return { token, email, exp };
}

// Ensure we hold a usable token (cached-and-unexpired, else login).
export async function ensureToken(remote, state, force = false) {
  const nowSec = Math.floor(Date.now() / 1000);
  if (!force && state?.jwt && (!state.jwt_exp || state.jwt_exp - 60 > nowSec)) {
    return { token: state.jwt, email: state.jwt_email };
  }
  return login(remote);
}

// Push one remote for this tick. `drainHard` (a targeted single-remote push) does many more batches
// so a manual backfill makes real progress; the fair multi-remote tick does few, so no remote starves.
async function pushRemote(remote, drainHard = false) {
  const stateRows = await q(`SELECT * FROM sync_remote_state WHERE remote_id=$1`, [remote.id]);
  let state = stateRows[0] || {};

  // Validate the bound snapshot table exists.
  const exists = await q(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=$1`, [remote.snapshot_table]);
  if (!exists.length) { await setState(remote.id, { last_error: `snapshot table '${remote.snapshot_table}' not found` }); return { pushed: 0 }; }

  const observedAt = await observedAtFor(remote.snapshot_table);
  const batch = Math.max(1, Math.min(Number(remote.batch_size) || 500, 2000));
  let auth = await ensureToken(remote, state);
  let totalPushed = 0;
  let keylessRun = 0;   // rows skipped as keyless in this run; > 0 sets last_error at the end (see below)
  // Identity (conflict) tuple for local de-dup: the snapshot's own UNIQUE index minus observedAt.
  const keyCols = await keyColsFor(remote.snapshot_table);
  let collapsedTotal = 0;   // rows dropped locally as remote-duplicates (diagnostic)
  // Effective batch adapts DOWN on a 413 (Request Entity Too Large): FB comment rows are very wide
  // (100+ columns, big JSON text) so a 500-row POST can exceed the remote proxy's body-size limit.
  // We halve effBatch and retry the SAME watermark position until it fits (min 1 row).
  let effBatch = batch;

  // Fair multi-remote tick: few batches each so one big backlog can't starve the others across a run.
  // Targeted single-remote push (row "Push now"): drain a lot so a backfill actually progresses.
  // DRAIN UNTIL CAUGHT UP, not 8 batches and stop (2026-07-30).
  // 8 batches/remote/hour is ~4k rows/hour at batch_size 500 — slower than collection produces, so a
  // backlog can NEVER close: IG sat 19 HOURS behind with 53,612 rows waiting. This is the SHIPPED
  // export path (a real user has no shell, no tmux, no CDP — see the "USER-FACING FEATURES LIVE IN
  // THE EXTENSION" hard rule), so it must be able to catch up on its own. A dev-side drain script was
  // exactly the crutch that rule forbids, and it silently died and took the export with it.
  // The loop still exits early on: no rows left, an error, or the time budget below — so a large
  // backlog is drained over successive alarm ticks instead of being abandoned after 8.
  const MAX_BATCHES = drainHard ? 200 : 2000;
  // TIME BUDGET — capture comes first. Every batch holds the single SQLite connection that capture,
  // the collectors' diag writes and the snapshot tick all share; an unbounded drain would starve them
  // (a runaway push once cost ~55 minutes of capture). Yield after this long and let the next alarm
  // tick continue from the watermark.
  const BUDGET_MS = drainHard ? 240000 : 45000;
  const startedAt = Date.now();
  // LATE-ARRIVAL SWEEP (2026-10-23, board #47/#755). The walk below selects `observedAt > watermark`, so a row INSERTED
  // after the watermark passed its observedAt was never sent: every P2P import of data a peer collected earlier (dev-b
  // held dev-a's topic-a likers, seen 10-22 10:44-12:27Z and imported 22:01Z, while the watermark was already past
  // them; classifier never got them), and any local row a lagging snapshot tick inserts behind a watermark that peer
  // rows pushed ahead. Each tick first sweeps rows inserted since the last tick (rowid = insert order) whose observedAt
  // is at or below the watermark, then walks as before. late_rowid is the sweep cursor. The first run also covers
  // history once: rowids <= late_backfill_until are swept only when they are peer imports that arrived >30 min after
  // their observedAt (the rows the old walk skipped); local history is not re-sent. Rowid windows keep each query a
  // bounded PK-range seek.
  const LATE_WINDOW = 20000;
  const tcols = new Set((await q(`SELECT name FROM pragma_table_info('${remote.snapshot_table}')`)).map((x) => x.name));
  let lateMax = Number((await q(`SELECT MAX(rowid) AS m FROM "${remote.snapshot_table}"`))[0]?.m || 0);
  let lateCursor = state.late_rowid == null ? null : Number(state.late_rowid);
  let backfillUntil = state.late_backfill_until == null ? null : Number(state.late_backfill_until);
  if (lateCursor == null) {
    lateCursor = 0; backfillUntil = lateMax;
    await setState(remote.id, { late_rowid: 0, late_backfill_until: lateMax });
  }
  let lateSent = 0;
  const SCAN_WINDOW = 2000;
  let scanHi = null;   // end of the current bounded scan window (observedAt), or null when unbounded
  for (let b = 0; b < MAX_BATCHES; b++) {
    if (Date.now() - startedAt > BUDGET_MS) break;   // yield the DB; next tick resumes at the watermark
    const wm = state.last_pushed_ts || '';
    scanHi = null;
    // Incremental by observedAt, exactly like local snapshotting. Strictly-greater cursor; to avoid
    // starving on ties at the boundary, if a full batch shares the boundary observedAt we still make
    // progress because we advance the watermark to the batch's max observedAt (below) and any equal-ts
    // rows already sent hit the UNIQUE index and 409 — handled as success below (no SELECT needed, so INSERT-only role works).
    // SKIP IDENTITIES ALREADY COVERED AT-OR-BELOW THE WATERMARK (2026-07-28).
    // WHY: our local UNIQUE index includes observedAt, the remote's does not. Re-collecting the same
    // reactor later creates a NEW local row with a LATER seen_at but the SAME remote identity — so the
    // watermark walk keeps re-sending pairs the remote already holds. Each one 409s, and because
    // PostgREST runs a multi-row INSERT as ONE transaction, a single dup rolls back the whole batch
    // and sendBatch bisects 500→250→…→1 (~1000 requests to land one batch). Measured live: the walk
    // ground through ~125,843 already-present pairs landing ZERO rows.
    // We cannot ask the remote what it has (its INSERT-only role returns 403 on SELECT — verified),
    // so we reason from OUR OWN history: any identity whose FIRST sighting is at-or-below the
    // watermark was already sent by a previous batch. NOT EXISTS over the same table uses the
    // snapshot's unique index, so this stays an index seek rather than a scan.
    // FIRST-SIGHTING-ONLY REMOTES (2026-10-19, sync_remote.first_sighting_only). When the remote keys rows per
    // ITEM, every later sighting of an item is a guaranteed 409 — whether its first sighting is below the
    // watermark or still ahead in this same walk (rows go out in observedAt order, so the earlier one is sent
    // first). Measured on reactions → classifier: 41k of a 265k backlog were later sightings (re-collections +
    // P2P imports of reactors we already held), each 409 forcing a batch bisection. So skip a row whenever ANY
    // earlier sighting of its item exists. Same unique-index seek; per-sighting remotes keep the old predicate.
    const firstOnly = Number(remote.first_sighting_only) === 1;
    // EVERY-SIGHTING REMOTES (2026-11-13, push_options.every_sighting, #242/5 client-c): a receiver whose identity
    // INCLUDES the observation time ((post_id, observed_at) for client-c's time series) needs every later sighting of
    // a post, which is the very row the predicate below drops. For such a remote no identity is ever re-sent by the
    // walk (each row is its own observation), so the predicate is off.
    const everySighting = pushOptionsFor(remote).every_sighting === true;
    const dedupPred = (!everySighting && keyCols.length && (wm || firstOnly))
      ? ` AND NOT EXISTS (SELECT 1 FROM "${remote.snapshot_table}" p
                           WHERE ${keyCols.map((c) => `p."${c}" = t."${c}"`).join(' AND ')}
                             AND p."${observedAt}" ${firstOnly ? `< t."${observedAt}"` : '<= $1'})`
      : '';
    // THE SWEEP'S OWN DEDUP (2026-12-10, #162/4/4). A swept row has observedAt <= the watermark, so for a per-sighting
    // remote the walk's predicate ("a sighting at or below the watermark exists") always matched the row ITSELF and
    // the sweep sent nothing: a peer's Marketplace rows imported behind the watermark never left this instance (12-03
    // to 12-10, ~9k TLV rows from a peer). In the sweep, "already sent" means an EARLIER-INSERTED sighting at or below the
    // watermark (rowid = insert order), never the row itself. First-sighting remotes keep their predicate.
    const dedupPredLate = (!everySighting && keyCols.length && !firstOnly && wm)
      ? ` AND NOT EXISTS (SELECT 1 FROM "${remote.snapshot_table}" p
                           WHERE ${keyCols.map((c) => `p."${c}" = t."${c}"`).join(' AND ')}
                             AND p.rowid < t.rowid AND p."${observedAt}" <= $1)`
      : dedupPred;
    // PER-REMOTE ROW FILTER (2026-10-19, sync_remote.row_filter): a SQL boolean over the snapshot row (alias t) that a
    // row must satisfy to be sent, e.g. keep client-b's Marketplace pet terms out of the classifier push (board #21).
    // Filtered-out rows are simply never sent; the empty-batch path below still advances the watermark past them.
    const rowFilter = String(remote.row_filter || '').trim();
    const filterPred = rowFilter ? ` AND (${rowFilter})` : '';
    // The sweep gets at most a third of the tick's budget, the walk the rest: a history backfill over a big table
    // (15M rowids for realestate) used to take every iteration and froze the watermark for over an hour (EXPORT STUCK
    // on remotes 1 and 9, 2026-10-23 17:3xZ). The cursor resumes next tick.
    const late = !!wm && lateCursor < lateMax && (Date.now() - startedAt) < BUDGET_MS / 3;
    let lateHi = 0;
    let rows;
    if (late) {
      lateHi = Math.min(lateCursor + LATE_WINDOW, lateMax);
      const bf = backfillUntil != null && lateCursor < backfillUntil;
      const bfPred = !bf ? ''
        : (tcols.has('import_source') && tcols.has('imported_at')
          ? ` AND t.import_source IS NOT NULL AND (julianday(t.imported_at) - julianday(t."${observedAt}")) * 24.0 > 0.5`
          : ' AND 0');
      rows = await q(
        `SELECT t.rowid AS _late_rid, t.*${computedSel(pushOptionsFor(remote))} FROM "${remote.snapshot_table}" t
          WHERE t.rowid > ${Math.trunc(lateCursor)} AND t.rowid <= ${Math.trunc(lateHi)}
            AND t."${observedAt}" <= $1${bfPred}${dedupPredLate}${filterPred}
          ORDER BY t.rowid ASC
          LIMIT ${effBatch}`,
        [wm]
      );
      if (rows.length >= effBatch) lateHi = Number(rows[rows.length - 1]._late_rid);   // window not finished: resume after the last row
      for (const r of rows) delete r._late_rid;
    } else {
      // BOUNDED SCAN WINDOW (2026-11-08, board #67/4). The dedup and row filter are evaluated per row, so a backlog
      // where most rows are filtered out made ONE query read all of it: 17k FB timeline rows of ~40 KB, with
      // import_source stored after the big text columns, took 18-56 s and hit the 30 s queryWorker timeout every
      // tick (remote #5 frozen since 11-01). The window ends at the SCAN_WINDOW-th row past the watermark (an
      // index-only lookup on observedAt), so each query reads at most that many rows; the watermark then moves
      // to the window's end even when the filters dropped most of it.
      scanHi = null;
      if (wm && (dedupPred || filterPred)) {
        const h = await q(`SELECT "${observedAt}" AS hi FROM "${remote.snapshot_table}" WHERE "${observedAt}" > $1
                             ORDER BY "${observedAt}" ASC LIMIT 1 OFFSET ${SCAN_WINDOW - 1}`, [wm]);
        scanHi = h[0]?.hi ?? null;
      }
      rows = await q(
        `SELECT t.*${computedSel(pushOptionsFor(remote))} FROM "${remote.snapshot_table}" t
          WHERE ${wm ? `t."${observedAt}" > $1` : '1=1'}${scanHi != null ? ` AND t."${observedAt}" <= $2` : ''}${dedupPred}${filterPred}
          ORDER BY t."${observedAt}" ASC
          LIMIT ${effBatch}`,
        wm ? (scanHi != null ? [wm, scanHi] : [wm]) : []
      );
    }
    // BATCH-BOUNDARY TIES LOST ROWS FOREVER (2026-10-14). Rows sharing one observedAt (e.g. the ~24 posts of
    // one captured search page) can straddle the LIMIT; the cursor is strictly-greater, so the tie group's
    // rows past the LIMIT were never selected again — measured: classifier received 3,764 of 3,792
    // ig_search_posts_snapshot rows (21 posts missing) with no error and the watermark at the max. Every
    // export is exposed. If a FULL batch ends inside a tie group, drop that trailing group so the watermark
    // stops BEFORE it and the next batch takes the whole group. (A single tie group larger than the batch
    // cannot be split this way; it is sent as before and logged.)
    // Whether the DB returned a FULL batch — decided BEFORE the tie trim below. The trim leaves fewer than
    // effBatch rows, and the loop's "fetched fewer than a full batch → caught up" exit used to read that as
    // the end: every tick sent exactly ONE batch (~492 rows/30 min) whenever batches ended inside a tie group
    // — ig_profile_posts (12 posts per captured page share seen_at) fell 158k rows / 2 days behind (2026-10-18).
    const fullBatch = rows.length >= effBatch;
    if (late && !rows.length) {   // nothing late in this window: move the cursor on
      lateCursor = lateHi; await setState(remote.id, { late_rowid: lateHi }); continue;
    }
    if (!late && rows.length >= effBatch) {
      const lastTs = rows[rows.length - 1][observedAt];
      const firstOfTie = rows.findIndex((r) => r[observedAt] === lastTs);
      if (firstOfTie > 0) rows = rows.slice(0, firstOfTie);
      else {
        // A TIE GROUP LARGER THAN THE BATCH (2026-10-30). This used to be sent as-is with a warning, and the watermark
        // then moved past the group's timestamp, so every row of it beyond the batch was never sent: one hulyo catalog
        // is ~2,700 deals sharing one seen_at, and classifier got 1,500 of 10,667 rows (500 per catalog) with no error.
        // Take the WHOLE group instead (same dedup + row filter); sendBatch bisects on 409/413 as for any batch.
        // `?` placeholders: the worker binds $N by text position, and dedupPred's $1 (the watermark) comes after.
        const dp = dedupPred.replace('$1', '?');
        rows = await q(
          `SELECT t.*${computedSel(pushOptionsFor(remote))} FROM "${remote.snapshot_table}" t
            WHERE t."${observedAt}" = ?${dp}${filterPred}
            LIMIT 100000`,
          dp.includes('?') ? [lastTs, wm] : [lastTs]
        );
        console.log(`[sync-push] ${remote.name}: a whole batch shares ${observedAt}=${lastTs}; sending the full group (${rows.length} rows)`);
      }
    }
    if (!rows.length && !late && scanHi != null) {   // the whole window was filtered out: step past it
      state = { ...state, last_pushed_ts: scanHi };
      // Caught up with nothing to send: an older send error no longer describes pending work (2026-11-16: a
      // DNS outage's "Failed to fetch" stayed on the filtered client-d group-posts remote with backlog 0 and kept
      // export-monitor alarming). A real failing send sets it again.
      await setState(remote.id, { last_pushed_ts: scanHi, last_error: null });
      continue;
    }
    if (!rows.length) {
      // NOTHING TO SEND IS NOT THE SAME AS NOTHING LEFT (2026-08-01).
      // The dedup predicate above skips identities the remote already holds. When EVERY row above the
      // watermark is such a re-collection, this query returns zero and we used to just break —
      // leaving the watermark pinned at its old value. The result reads as a STUCK EXPORT: the
      // monitor reported "6116 rows behind, watermark has not advanced for 57.6 min" and the remote
      // showed a 2-hour-old imp_ts, when in truth every one of those 6116 rows was already there and
      // there was nothing to send. That false alarm cost real debugging time.
      // So: if rows EXIST above the watermark but all were filtered as already-sent, advance the
      // watermark past them. They can never need sending again — their identity is already remote.
      if (wm) {
        try {
          const skipped = await q(
            `SELECT MAX(t."${observedAt}") AS mx, COUNT(*) AS n
               FROM "${remote.snapshot_table}" t
              WHERE t."${observedAt}" > $1`, [wm]);
          const mx = skipped?.[0]?.mx, n = Number(skipped?.[0]?.n || 0);
          if (n > 0 && mx && String(mx) > String(wm)) {
            state = { ...state, last_pushed_ts: mx };
            await setState(remote.id, { last_pushed_ts: mx, last_error: null });   // caught up — see the scanHi skip above
            console.log(`[sync-push] ${remote.name}: ${n} row(s) above watermark were all already-sent identities — advanced watermark to ${mx} without sending`);
          }
        } catch {}
      }
      // Nothing to send at all: same as the filtered-window case above, an older send error no longer describes
      // pending work. Without this a remote with no new rows kept a network outage's "Failed to fetch" forever
      // (12-03: the reactions remote, backlog 0, re-alarmed every cycle after the link came back).
      if (state.last_error) { await setState(remote.id, { last_error: null }); state = { ...state, last_error: null }; }
      break;
    }

    // ---- LOCAL DE-DUP BEFORE THE NETWORK (2026-07-28) ----
    // WHY: the remote's unique constraint does NOT include the observedAt column, but our LOCAL
    // unique index DOES (e.g. fb_reactions_snapshot is UNIQUE on (id, feedback_target_id, seen_at)).
    // So re-collecting the same reactor at a later time is a NEW local row but a DUPLICATE remotely.
    // Measured on the live backlog: 140,514 rows but only 131,639 distinct identity pairs — 8,072
    // duplicate groups, ~6%. At 500 rows/batch that means almost EVERY batch contains at least one
    // dup, and PostgREST runs a multi-row INSERT as ONE transaction that rolls back entirely on a
    // single conflict → 409 → sendBatch bisects 500→250→125→…→1. That is up to ~1000 HTTP requests
    // to land one batch. Collapsing duplicates HERE removes the 409s that cause the bisection, which
    // is the actual reason the push crawls — not the batch size (it already POSTs a JSON array).
    // We keep the LAST occurrence (highest observedAt) so the newest values win, matching what a
    // remote upsert would have produced.
    if (keyCols && keyCols.length) {
      const byKey = new Map();
      for (const r of rows) byKey.set(keyCols.map((c) => String(r[c] ?? '')).join('\x00'), r);
      const before = rows.length;
      if (byKey.size < before) {
        // Preserve observedAt ASC ordering — the watermark advance below relies on rows[last].
        rows = [...byKey.values()].sort((a, b) => String(a[observedAt]).localeCompare(String(b[observedAt])));
        collapsedTotal += before - rows.length;
      }
    }

    // The payload the remote receives is built inside sendBatch() below (that is what actually POSTs).
    // It STRIPS account_id (server-filled, immutable) AND effort (engine-local, absent on the remote —
    // adding it to the yad2 snapshots for the LOCAL dashboard broke the push with PGRST204 "Could not
    // find the 'effort' column", HTTP 400, stalling the export — the deal-breaker). Both strips MUST be
    // in sendBatch's map, not here: this row-shaping is done per-send so the 409/413 bisection re-maps
    // each sub-batch. (import_*/imported_at exist on the remotes and push fine, so they are NOT stripped.)

    const pushOpts = pushOptionsFor(remote);
    const doPost = (body, tok) => fetch(remote.post_url, {
      method: 'POST',
      // Prefer: return=minimal ONLY — NOT resolution=ignore-duplicates. That would make PostgREST do
      // INSERT ... ON CONFLICT DO NOTHING, which must READ the conflict target → needs SELECT, which
      // breaks the INSERT-only role (403). So we send a plain multi-row INSERT and handle duplicates
      // in code by BISECTING (see sendBatch): a whole batch 409s if ANY single row dupes (PostgREST
      // runs the batch as one transaction that rolls back entirely), so treating a batch 409 as
      // "success" would SILENTLY DROP every distinct row in that batch. Splitting isolates the dups.
      // (A remote's push_options.prefer overrides this — only for remotes whose role CAN read the conflict target.)
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${tok}`, 'Prefer': pushOpts.prefer || 'return=minimal' },
      body,
      // A hung upload must fail loudly, not hold the push forever (2026-11-08: a 38 MB timeline batch sat >190 s
      // with no response, so remote #5 never advanced).
      signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
    });

    // Send `rowsToSend` as a plain INSERT. On 409 (any row in the batch is a dup → the WHOLE batch
    // rolled back), split in half and recurse so the distinct rows still land; a single-row 409 is a
    // genuine dup we skip. On 413, halve and retry (proxy body-size). Returns {landed, skipped} or
    // throws for a real (non-409/413) error. NO SELECT needed — INSERT-only role safe.
    const sendBatch = async (rowsToSend) => {
      if (!rowsToSend.length) return { landed: 0, skipped: 0 };
      // STRIP the columns the remote must never receive (see NOT_PUSHED) AND the ones this remote has
      // rejected with PGRST204 (rejectedColumns, learned below). This is the ACTUAL payload that gets
      // POSTed, so both strips MUST be here.
      const drop = rejectedColumns(remote.id);
      const payload = pushOpts.photos ? (await photoRows(rowsToSend, pushOpts.photos, remote)).map((r) => (drop.has('synced_by') ? r : { ...r, synced_by: auth.email })) : rowsToSend.map((row) => {
        const r = mapRow(row, columnMapFor(remote), drop);
        // synced_by is stamped AFTER mapRow, so the learned-drop must gate it here (2026-10-28): client-d's
        // table has no synced_by; the PGRST204 retry "dropped" it and then re-sent it, failing every batch.
        if (!drop.has('synced_by')) r.synced_by = auth.email;
        for (const [k, v] of Object.entries(pushOpts.constants || {})) if (!drop.has(k)) r[k] = v;
        return whitelist(r, pushOpts);
      });
      if (!payload.length) return { landed: rowsToSend.length, skipped: 0 };   // photos: none fetchable for these posts
      // SPLIT BY BYTES BEFORE SENDING (2026-11-08, board #67/4). Rows-per-batch says nothing about size: FB timeline
      // rows average ~40 KB, so a 2000-row batch was a 79.6 MB body. The proxy answered 413, the halved 38 MB retry
      // hung, and remote #5 stalled on 'Failed to fetch' / timeouts every tick. Bodies over PUSH_BODY_MAX are halved
      // here, before any request goes out.
      const body = JSON.stringify(payload);
      if (body.length > PUSH_BODY_MAX && rowsToSend.length > 1) {
        const mid = Math.floor(rowsToSend.length / 2);
        const a = await sendBatch(rowsToSend.slice(0, mid));
        const b = await sendBatch(rowsToSend.slice(mid));
        return { landed: a.landed + b.landed, skipped: a.skipped + b.skipped };
      }
      let resp = await doPost(body, auth.token);
      if (resp.status === 401) { auth = await ensureToken(remote, state, true); resp = await doPost(body, auth.token); }
      if (resp.ok) return { landed: rowsToSend.length, skipped: 0 };          // all inserted
      if (resp.status === 413 && rowsToSend.length > 1) {                     // too big → split
        const mid = Math.floor(rowsToSend.length / 2);
        const a = await sendBatch(rowsToSend.slice(0, mid));
        const b = await sendBatch(rowsToSend.slice(mid));
        return { landed: a.landed + b.landed, skipped: a.skipped + b.skipped };
      }
      const t = await resp.text().catch(() => '');
      // UNKNOWN COLUMN ON THE REMOTE (2026-09-30). We push snapshot rows VERBATIM, so any column the
      // LOCAL table gains (an app schema update, the engine's schema reconcile, P2P provenance columns)
      // made EVERY batch fail with 400 PGRST204 until someone migrated the remote — e.g. yad2 `effort`,
      // fb_reactions `ts`, backlogs of 300k rows stuck. The remote's schema is the contract: learn the
      // column it doesn't have, stop sending it to THAT remote, retry. Each column is learned once
      // (bounded — cannot loop); the remote can be migrated later and a restart re-learns.
      if (resp.status === 400 && /PGRST204/.test(t)) {
        const m = t.match(/Could not find the '([^']+)' column|Column '([^']+)' of relation/);
        const col = m && (m[1] || m[2]);
        if (col && !drop.has(col)) {
          drop.add(col);
          console.warn(`[sync-push] remote #${remote.id} has no column '${col}' — omitting it from pushes to this remote`);
          dbLog('warn', `${remote.name} (#${remote.id}): HTTP 400 PGRST204, remote has no column '${col}'; resending the batch without it`);
          return sendBatch(rowsToSend);
        }
      }
      const dup = resp.status === 409 || /23505|duplicate key/i.test(t);
      if (dup) {
        if (rowsToSend.length === 1) return { landed: 0, skipped: 1 };        // this one row is a dup
        const mid = Math.floor(rowsToSend.length / 2);                        // isolate the dup(s)
        const a = await sendBatch(rowsToSend.slice(0, mid));
        const b = await sendBatch(rowsToSend.slice(mid));
        return { landed: a.landed + b.landed, skipped: a.skipped + b.skipped };
      }
      const err = new Error(`push HTTP ${resp.status}: ${t.slice(0, 200)}`);  // real error → bubble up
      dbLog('error', `${remote.name} (#${remote.id}): ${rowsToSend.length} row(s) rejected, HTTP ${resp.status}: ${t.slice(0, 300)} (watermark not advanced; retried next tick)`);
      err._httpStatus = resp.status;
      throw err;
    };

    // A ROW WITHOUT ITS KEY IS NOT SENT (2026-10-18). The remote's identity is the key; a NULL key cannot be
    // counted, deduped or linked there (classifier held ~13k token-NULL yad2 rows — agency promo blocks the
    // view mis-emitted — and 2,390 shortcode-NULL IG likers). Skip them here; the watermark still advances
    // over the whole batch (`rows`), so a keyless row can never pin the export.
    const keyless = keyCols && keyCols.length ? rows.filter((r) => keyCols.some((c) => r[c] == null || r[c] === '')) : [];
    const toSend = keyless.length ? rows.filter((r) => !keyless.includes(r)) : rows;
    if (keyless.length) {
      keylessRun += keyless.length;
      console.warn(`[sync-push] ${remote.name}: skipped ${keyless.length} row(s) with a NULL key (${keyCols.join(', ')})`);
      dbLog('warn', `${remote.name} (#${remote.id}): skipped ${keyless.length} row(s) with a NULL key (${keyCols.join(', ')})`);
    }

    // DURABLE PROGRESS PER CHUNK (2026-11-08, board #67/4). The watermark used to move only after the WHOLE batch
    // landed. A batch of wide rows is many 2 MB requests, and on a slow, lossy link (dev-a's wifi, ~60 KB/s) one
    // failed request threw away every request before it, so remote #5 re-sent the same rows tick after tick. Send
    // in observedAt order, in chunks of about PUSH_BODY_MAX cut only where observedAt changes (a tie group never
    // straddles a commit), and commit the watermark after each chunk except the last; the last commits below.
    let sendRows = toSend;
    if (!late && toSend.length > 1) {
      const chunks = []; let cur = [], bytes = 0;
      for (const r of toSend) {
        const b = JSON.stringify(r).length;
        if (cur.length && bytes + b > PUSH_BODY_MAX && r[observedAt] !== cur[cur.length - 1][observedAt]) { chunks.push(cur); cur = []; bytes = 0; }
        cur.push(r); bytes += b;
      }
      if (cur.length) chunks.push(cur);
      for (const c of chunks.slice(0, -1)) {
        let r;
        try { r = await sendBatch(c); }
        catch (e) { await setState(remote.id, { last_error: e.message }); return { pushed: totalPushed, collapsed: collapsedTotal, error: true }; }
        const ts = c[c.length - 1][observedAt];
        const cnt = (Number(state.pushed_count) || 0) + r.landed;
        await setState(remote.id, { last_pushed_ts: ts, last_pushed_at: new Date().toISOString(), last_error: null, pushed_count: cnt });
        state = { ...state, last_pushed_ts: ts, pushed_count: cnt };
        totalPushed += r.landed;
      }
      sendRows = chunks[chunks.length - 1];
    }
    let result;
    try { result = sendRows.length ? await sendBatch(sendRows) : { landed: 0, skipped: 0 }; }
    catch (e) { await setState(remote.id, { last_error: e.message }); return { pushed: totalPushed, collapsed: collapsedTotal, error: true }; }

    if (late) {   // late rows sit below the watermark: advance the sweep cursor, leave last_pushed_ts alone
      lateCursor = lateHi; lateSent += result.landed;
      await setState(remote.id, { late_rowid: lateHi, last_pushed_at: new Date().toISOString(), last_error: null,
        pushed_count: (Number(state.pushed_count) || 0) + result.landed });
      state = { ...state, pushed_count: (Number(state.pushed_count) || 0) + result.landed };
      totalPushed += result.landed;
      continue;
    }
    // Advance the watermark to the max observedAt in this batch (rows are ASC, so the last one). Count
    // only rows that actually LANDED (201), not dups that were skipped — so pushed_count reflects reality.
    // A partial batch from a bounded window covers the whole window (everything else in it was filtered), so the
    // watermark moves to the window's end and the walk goes on; a partial batch without a window means caught up.
    const windowDone = !fullBatch && scanHi != null;
    const maxTs = windowDone && String(scanHi) > String(rows[rows.length - 1][observedAt]) ? scanHi : rows[rows.length - 1][observedAt];
    await setState(remote.id, {
      last_pushed_ts: maxTs,
      last_pushed_at: new Date().toISOString(),
      last_error: null,
      pushed_count: (Number(state.pushed_count) || 0) + result.landed,
    });
    state = { ...state, last_pushed_ts: maxTs, pushed_count: (Number(state.pushed_count) || 0) + result.landed };
    totalPushed += result.landed;
    if (!fullBatch && !windowDone) break;        // caught up (the DB returned fewer than a full batch)
  }
  if (lateSent) console.log(`[sync-push] ${remote.name}: late-arrival sweep sent ${lateSent} row(s); cursor at rowid ${lateCursor} of ${lateMax}`);
  // A SKIPPED ROW IS AN ERROR, NOT 'OK' (2026-12-09, #355/15, board #9074). Keyless rows are still skipped (a NULL key
  // can't be deduped or linked at the receiver) and the watermark still moves past them, but every good batch clears
  // last_error, so a remote that skipped every row (websites 12-09 23:41Z: perf = '') looked healthy while sending
  // nothing. The run's total now lands in last_error after the last batch (the export monitor alarms on last_error)
  // and as an error line in the log; the next run that skips nothing clears it.
  if (keylessRun > 0) {
    const msg = `skipped ${keylessRun} keyless row(s) this run: key (${(keyCols || []).join(', ')}) had a NULL or empty column; they were NOT sent`;
    try { await setState(remote.id, { last_error: msg }); } catch {}
    dbLog('error', `${remote.name} (#${remote.id}): ${msg}`);
    return { pushed: totalPushed, keyless: keylessRun, error: true };
  }
  return { pushed: totalPushed };
}

// Run one push cycle. With no arg → EVERY enabled remote (fair: each gets a bounded slice per tick, so
// one big backlog can't starve the others — see MAX_BATCHES in pushRemote). With a remoteId → ONLY that
// remote (used by the per-row "Push now"), and it drains MORE per call so a manual backfill goes faster.
// Guard: only ONE push cycle runs at a time (a manual "Push now" still draining must not run
// concurrently with the 5-min alarm on the same remotes — they'd re-fetch overlapping ranges and
// double-send). `_pushStartedAt` is a STALE guard: if the offscreen was killed mid-push (which happens
// on dev-mode restarts), the flag would be stuck true forever and ALL pushes would skip. So a guard
// older than the stale window is treated as dead and cleared.
let _pushInFlight = false;
let _pushStartedAt = 0;
const _PUSH_STALE_MS = 6 * 60 * 1000;   // > the SW alarm's 300s budget; a push older than this is dead
export async function runSyncPush(remoteId = null) {
  if (!queryWorker) return { ok: false, error: 'sync-push not initialized' };
  if (_pushInFlight) {
    const age = Date.now() - _pushStartedAt;
    if (age < _PUSH_STALE_MS) return { ok: true, skipped: true, reason: 'a push is already running', running_ms: age };
    // Stale (a prior push died without clearing the flag) — reclaim it.
    _pushInFlight = false;
  }
  // BELT-AND-BRACES: never open a cycle when no remote is enabled. The alarm used to be re-created
  // unconditionally on every boot, so a disabled-export system still ran push cycles that held the
  // single SQLite connection and starved capture for ~55 minutes at a stretch.
  try {
    const en = await q('SELECT COUNT(*) AS n FROM sync_remote WHERE enabled=1');
    if (!Number(en?.[0]?.n || 0)) return { ok: true, skipped: true, reason: 'no enabled remotes' };
  } catch { /* if we cannot tell, fall through to the normal path */ }
  _pushInFlight = true; _pushStartedAt = Date.now();
  try {
    return await _runSyncPushInner(remoteId);
  } finally { _pushInFlight = false; _pushStartedAt = 0; }
}
async function _runSyncPushInner(remoteId = null) {
  let remotes = [];
  try {
    remotes = remoteId != null
      ? await q(`SELECT * FROM sync_remote WHERE id=$1`, [remoteId])
      : await q(`SELECT * FROM sync_remote WHERE enabled=1 ORDER BY id`);
  } catch (e) { return { ok: false, error: String(e.message) }; }

  // ROUND-ROBIN ACROSS TICKS (2026-09-12) — FAIRNESS FIX. The per-remote BUDGET_MS (45s) + the SW
  // alarm's ~300s ceiling means a tick can only get through a handful of remotes before it yields; with
  // the list always in `ORDER BY id`, remotes at the TAIL are never reached when the head ones have
  // backlogs to drain. Measured: after the classifier cert outage, remotes #4-12 each ate their 45s
  // draining their backlog, so #13 (fb marketplace, last by id) sat 6081 rows behind with its watermark
  // frozen 200 min while every other export advanced — a starved-by-ordering export, not a broken one.
  // Fix: for the multi-remote alarm path, ROTATE the start position each tick (persisted cursor in
  // _meta), so the lead remote advances 1 per tick and every remote eventually leads. A targeted push
  // (remoteId != null) is unaffected. The cursor is best-effort — any failure just falls back to id order.
  if (remoteId == null && remotes.length > 1) {
    try {
      const cur = await q(`SELECT value FROM _meta WHERE key='sync_push_rr_cursor'`);
      const lastId = parseInt(cur?.[0]?.value, 10);
      if (Number.isFinite(lastId)) {
        // start just AFTER the remote we led with last tick
        let startIdx = remotes.findIndex((r) => r.id > lastId);
        if (startIdx < 0) startIdx = 0;   // wrap
        remotes = remotes.slice(startIdx).concat(remotes.slice(0, startIdx));
      }
      // remember the remote we lead with THIS tick, so next tick starts after it
      await exec(
        `INSERT INTO _meta (key,value) VALUES ('sync_push_rr_cursor',$1)
         ON CONFLICT(key) DO UPDATE SET value=$1`,
        [String(remotes[0].id)]
      );
    } catch { /* cursor unavailable → plain id order, still correct just not rotated */ }
  }

  const results = [];
  for (const remote of remotes) {
    try {
      const r = await pushRemote(remote, remoteId != null);   // targeted push drains harder
      results.push({ id: remote.id, name: remote.name, ...r });
    } catch (e) {
      try { await setState(remote.id, { last_error: String(e.message).slice(0, 200) }); } catch {}
      results.push({ id: remote.id, name: remote.name, pushed: 0, error: String(e.message) });
    }
  }
  return { ok: true, remotes: results };
}

// ---- SETUP HELPERS (used by the "define an export remote" UI wizard) ----
// These operate on an AD-HOC remote spec (not yet saved), so the UI can validate creds, get the
// remote-side DDL, and confirm an insert works BEFORE persisting the remote.

// (a) Verify login works with the entered login_url + email + password. Returns the decoded email
// claim + a preview of the token on success, or a clear error on failure (bad creds → P0001 etc.).
export async function testLoginSpec(spec) {
  if (!spec?.login_url) return { ok: false, error: 'login_url required' };
  try {
    const auth = await login(spec);   // login() already surfaces P0001/HTTP-status messages
    // Decode the JWT's `role` claim = the Postgres role PostgREST will SET ROLE to at request time.
    // The DDL's GRANT/RLS policy MUST target THIS role (the "Grant role" field) or inserts 403. We
    // return it so the UI can flag a mismatch BEFORE the user copies a DDL that won't work.
    const jwtRole = (decodeJwt(auth.token)?.role) || null;
    const grantRole = (spec.grant_role || '').trim() || null;
    return {
      ok: true, email: auth.email, exp: auth.exp || null,
      token_preview: String(auth.token).slice(0, 24) + '…',
      jwt_role: jwtRole,
      // true when the login's role and the DDL's grant role disagree (the classic 403 cause).
      role_mismatch: !!(jwtRole && grantRole && jwtRole !== grantRole),
    };
  } catch (e) { return { ok: false, error: String(e.message) }; }
}

// Map a SQLite column (name + declared type + sample value) to a Postgres column type. SQLite is
// dynamically typed, so we lean on the declared type first, then the sample value's JS type.
// TIMESTAMP COLUMNS ARE timestamptz, NOT text (user, 2026-10-14). SQLite has no timestamp type — seen_at /
// imported_at / *_at are TEXT holding 'YYYY-MM-DD HH:MM:SS[.fff]' in UTC (no zone). The generated remote DDL
// emitted them as text. A column is a timestamp when its NAME says so AND its sample value parses as an ISO
// date-time (or is NULL); 'taken_at' holds unix SECONDS as text, so its digit-only sample keeps it text.
// The remote server's TimeZone is Etc/UTC (verified on dev-b), so a zone-less value is read as UTC — correct.
const TS_NAME = /(^ts$|_ts$|_at$|^at$|^seen_at$|time$|_date$)/i;
const TS_VALUE = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}(:?\d{2})?)?$/;
function pgTypeFor(decl, sample, name) {
  const t = String(decl || '').toUpperCase();
  if (name && TS_NAME.test(name) && !/(INT|REAL|FLOA|DOUB|NUMERIC|DECIMAL|BOOL|BLOB)/.test(t)
      && (sample == null || TS_VALUE.test(String(sample)))) return 'timestamptz';
  if (/INT/.test(t)) return 'bigint';
  if (/(REAL|FLOA|DOUB|NUMERIC|DECIMAL)/.test(t)) return 'double precision';
  if (/(BOOL)/.test(t)) return 'boolean';
  if (/(BLOB)/.test(t)) return 'bytea';
  if (/(CHAR|CLOB|TEXT)/.test(t)) return 'text';
  // No usable declared type → infer from a sample value.
  if (typeof sample === 'number') return Number.isInteger(sample) ? 'bigint' : 'double precision';
  if (typeof sample === 'boolean') return 'boolean';
  return 'text';
}

// (b) Generate a copy-paste CREATE TABLE (+ grants) for the remote Postgres, derived from the LOCAL
// snapshot table's columns. `account_id` is made a SERVER-FILLED, IMMUTABLE default from the
// authenticated JWT's email claim (PostgREST exposes claims via request.jwt.claims) — so the client
// NEVER sends it (that was the PGRST204 "column account_id does not exist"/"cannot be sent" failure),
// and a row's owner can't be spoofed. `external_ref` is UNIQUE for idempotent ignore-duplicates upsert.
export async function generateDDL(spec) {
  const table = spec?.remote_table || 'documents';
  const snap = spec?.snapshot_table;
  if (!snap) return { ok: false, error: 'snapshot_table required' };
  // Column list + declared types from the snapshot table.
  let cols;
  try { cols = await q(`PRAGMA table_info("${snap}")`); }
  catch (e) { return { ok: false, error: `reading ${snap}: ${e.message}` }; }
  if (!cols?.length) return { ok: false, error: `snapshot table '${snap}' has no columns / not found` };
  // A sample row to help infer types where the declared type is empty.
  let sample = {};
  try { sample = (await q(`SELECT * FROM "${snap}" LIMIT 1`))[0] || {}; } catch {}
  const names = cols.map(c => c.name);
  // DEDUP KEY: the manifest's conflict tuple (minus observedAt) — the AUTHORITATIVE business identity
  // the local snapshot pipeline uses. Filter to columns that actually exist. If the manifest has none
  // (unknown table), fall back to a single-column guess. NEVER default to just "id" for a table whose
  // real key is composite — that silently collapses distinct rows (reactions: id alone merged 147k→42k).
  let keyCols = (await keyColsFor(snap)).filter(k => names.includes(k));
  if (!keyCols.length) {
    const guess = ['msg_id', 'post_id', 'external_ref', 'id'].find(k => names.includes(k));
    keyCols = guess ? [guess] : [];
  }

  const RESERVED = new Set(['account_id', 'synced_by']);   // server-filled, never client-sent
  // Our synthetic surrogate PK must NOT collide with a snapshot column that is ALSO named 'id' (FB
  // comments/reactions carry a real 'id' data column — the old code emitted BOTH → "column id
  // specified more than once", the CREATE aborted, and every dependent index/trigger/grant then
  // failed with "relation does not exist"). Use a reserved-prefixed name and dodge any (unlikely)
  // clash with an existing column of that name too.
  let pkCol = '_export_id';
  while (names.includes(pkCol)) pkCol = '_' + pkCol;

  // Every column as {name, type, notNull} so we can emit BOTH the CREATE and per-column ALTERs.
  const colDefs = [];
  colDefs.push({ name: pkCol, ddl: `${pkCol} bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY`, alterable: false });
  // account_id: immutable, server-filled from the JWT email claim. Client cannot set it.
  colDefs.push({ name: 'account_id', ddl: `account_id text NOT NULL DEFAULT (current_setting('request.jwt.claims', true)::json->>'email')`,
    alterDdl: `text NOT NULL DEFAULT (current_setting('request.jwt.claims', true)::json->>'email')` });
  for (const c of cols) {
    if (RESERVED.has(c.name)) continue;   // don't duplicate reserved server-filled cols
    const pgt = pgTypeFor(c.type, sample[c.name], c.name);
    // NOTE: never NOT NULL on ADD COLUMN to an existing populated table (would fail); keep data cols
    // nullable so both fresh-CREATE and ALTER-add paths work.
    colDefs.push({ name: c.name, ddl: `"${c.name}" ${pgt}`, alterDdl: pgt });
  }
  if (!names.includes('external_ref')) colDefs.push({ name: 'external_ref', ddl: `external_ref text`, alterDdl: 'text' });
  colDefs.push({ name: 'synced_by', ddl: `synced_by text`, alterDdl: 'text' });
  // imp_ts: server-filled arrival timestamp (when the row was inserted into the remote), NOT sent by
  // the client. DEFAULT now() so every pushed row records when it landed.
  colDefs.push({ name: 'imp_ts', ddl: `imp_ts timestamptz DEFAULT now()`, alterDdl: 'timestamptz DEFAULT now()' });
  const lines = colDefs.map(c => c.ddl);
  // ALTERs bring an ALREADY-EXISTING remote table (created from an older/partial DDL) up to date —
  // CREATE TABLE IF NOT EXISTS is a NO-OP on an existing table, so missing columns would otherwise
  // never get added and pushes 404 on the first unknown column. ADD COLUMN IF NOT EXISTS is idempotent.
  const alters = colDefs.filter(c => c.alterDdl)
    .map(c => `ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS ${c.name === 'account_id' || c.name === 'external_ref' || c.name === 'synced_by' ? c.name : '"' + c.name + '"'} ${c.alterDdl};`);

  // If we still have no key at all, fall back to external_ref (a nullable dedup column we add).
  if (!keyCols.length) keyCols = ['external_ref'];
  // The UNIQUE index columns = account_id + every business-key column, quoted. Human label for comments.
  const uniqueCols = keyCols;
  const uniqueLabel = uniqueCols.join(', ');
  const uidxName = `${table}_${uniqueCols.join('_')}_uidx`;
  const uidxColsSql = ['account_id', ...uniqueCols.map(c => `"${c}"`)].join(', ');
  const role = (spec?.grant_role || '').trim() || 'admin';
  // Guard the role name (it's interpolated into GRANT ... TO <role>) — plain identifiers only.
  const safeRole = /^[A-Za-z_][A-Za-z0-9_]*$/.test(role) ? role : 'admin';
  const ddl =
`-- Remote table for extension export "${spec?.name || table}". Run once on the remote Postgres.
-- account_id is filled SERVER-SIDE from the authenticated JWT email claim (never sent by the client),
-- so ownership is immutable and cannot be spoofed. (account_id, ${uniqueLabel}) is UNIQUE so a re-pushed
-- row is REJECTED with 409, which the extension treats as success (it pushes plain INSERT with
-- Prefer: return=minimal — NOT resolution=ignore-duplicates, which would need SELECT and break an
-- INSERT-only role). All statements run in ONE transaction — any error rolls the whole thing back.
--
-- ⚠ AFTER RUNNING THIS, RELOAD PostgREST's schema cache or it will keep serving the OLD schema and
--   deny inserts ("permission denied for table" even with grants in place). Do ONE of:
--     • send SIGUSR1 to the postgrest process:  pkill -SIGUSR1 postgrest    (reload, no restart), OR
--     • NOTIFY pgrst, 'reload schema';   (ONLY works if db-channel-enabled=true), OR
--     • restart the postgrest service.
--   'NOTIFY reload' silently does nothing if the channel is disabled — prefer SIGUSR1 or a restart.
BEGIN;

CREATE TABLE IF NOT EXISTS "${table}" (
  ${lines.join(',\n  ')}
);

-- If the table already existed (from an older/partial export) CREATE above is a no-op — these ADD any
-- columns it's missing so the push never 404s on an unknown column:
${alters.join('\n')}

-- Idempotency key: a re-pushed row hits this UNIQUE constraint and 409s (the extension treats 409 as
-- "already sent" = success). Scoped by account_id so different writers never collide on the same id.
CREATE UNIQUE INDEX IF NOT EXISTS "${uidxName}" ON "${table}" (${uidxColsSql});

-- Make account_id immutable after insert (defense in depth — prevents re-owning a row on UPDATE):
CREATE OR REPLACE FUNCTION "${table}_lock_account"() RETURNS trigger AS $$
BEGIN
  IF NEW.account_id IS DISTINCT FROM OLD.account_id THEN
    RAISE EXCEPTION 'account_id is immutable';
  END IF;
  RETURN NEW;
END; $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS "${table}_lock_account_trg" ON "${table}";
CREATE TRIGGER "${table}_lock_account_trg" BEFORE UPDATE ON "${table}"
  FOR EACH ROW EXECUTE FUNCTION "${table}_lock_account"();

-- MINIMAL privileges for the "${safeRole}" writer role: INSERT ONLY. The extension only ever appends
-- rows (both the 5-min push AND Test-insert use Prefer: return=minimal, so nothing is read back) — so
-- it needs NO SELECT, NO UPDATE, NO DELETE. account_id is server-filled from the JWT (client can't set
-- it) and _export_id is GENERATED ALWAYS AS IDENTITY (server-filled) — so NO sequence grant is needed.
GRANT USAGE ON SCHEMA public TO ${safeRole};
GRANT INSERT ON "${table}" TO ${safeRole};

-- ── Multi-writer isolation via RLS (OPTIONAL) ──────────────────────────────────────────────────
-- These lines let each writer insert ONLY rows owned by its own JWT email. If you have a SINGLE
-- writer, you can SKIP this whole block — the INSERT-only grant + server-filled account_id already
-- attribute + protect the data, and RLS just adds a way to get stuck.
--
-- ⚠ RLS GOTCHA (this cost hours once): once RLS is ENABLED, a role with the table GRANT is STILL
--   denied ("permission denied for table") unless a policy applies to it — and PostgREST won't see a
--   newly-added policy until its schema cache reloads (SIGUSR1 / restart; see the top note). If you
--   enable RLS, you MUST reload PostgREST afterward, or every insert 403s. And the WITH CHECK role
--   below MUST equal the role the JWT actually carries (the "Grant role" field / your login's role).
--   If the two diverge, no policy applies → 403. To turn RLS OFF later: ALTER TABLE "${table}" DISABLE ROW LEVEL SECURITY;
ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "${table}_${safeRole}_ins" ON "${table}";
CREATE POLICY "${table}_${safeRole}_ins" ON "${table}" FOR INSERT TO ${safeRole}
  WITH CHECK (account_id = current_setting('request.jwt.claims', true)::json->>'email');

COMMIT;`;

  return { ok: true, ddl, unique_col: uniqueLabel, unique_cols: uniqueCols, columns: names, remote_table: table, grant_role: safeRole };
}

// (c) Push ONE real snapshot row and report the remote's response — this is the export's FIRST STEP,
// not a side-effect-free probe. It picks the OLDEST unsent row (at/after the watermark, exactly like
// the real push's ASC cursor) and, on a 2xx, ADVANCES last_pushed_ts past it + bumps pushed_count.
// That way the row it sends is the very row the real push would send next, and it's NOT re-sent later
// (no redundant round-trip). Because it mutates export state, each click walks the cursor forward one
// row — it is NOT a repeatable no-op. (Only advances state for a SAVED remote, spec.id present; for an
// unsaved ad-hoc spec there's no state row, so it falls back to a pure probe of the newest row.)
export async function testInsertSpec(spec) {
  if (!spec?.post_url) return { ok: false, error: 'post_url required' };
  if (!spec?.snapshot_table) return { ok: false, error: 'snapshot_table required' };
  let auth;
  try { auth = await login(spec); } catch (e) { return { ok: false, error: `login: ${e.message}` }; }

  const persist = spec.id != null;   // saved remote → we can advance its watermark
  const observedAt = await observedAtFor(spec.snapshot_table);
  // Read the current watermark from the saved remote's state (empty for a fresh/unsaved one).
  let wm = '';
  if (persist) {
    try { wm = (await q(`SELECT last_pushed_ts FROM sync_remote_state WHERE remote_id=$1`, [spec.id]))[0]?.last_pushed_ts || ''; } catch {}
  }
  // Pick the OLDEST unsent row (at/after the watermark) for a saved remote — mirrors pushRemote's
  // ASC cursor so this is the export's next row. For an unsaved spec, just probe the newest row.
  const tOpts = pushOptionsFor(spec);
  if (tOpts.photos) return { ok: false, error: 'test insert is not available for a photos remote: use Push now (it sends what the real push sends)' };
  let rows;
  try {
    // THE TEST PUSH SENDS WHAT THE REAL PUSH WOULD (2026-10-20): it ignored row_filter and column_map, so a test
    // insert for 'marketplace -> client-b' picked a non-pet row and sent all 35 columns, seller_name included
    // (rejected 400 on an unknown column, so nothing was stored, but the body still left the host).
    const rf = String(spec.row_filter || '').trim();
    const where = [wm ? `"${observedAt}" > $1` : null, rf ? `(${rf})` : null].filter(Boolean).join(' AND ');
    rows = persist
      ? await q(`SELECT t.*${computedSel(tOpts)} FROM "${spec.snapshot_table}" t ${where ? `WHERE ${where}` : ''} ORDER BY "${observedAt}" ASC LIMIT 1`, wm ? [wm] : [])
      : await q(`SELECT t.*${computedSel(tOpts)} FROM "${spec.snapshot_table}" t ${rf ? `WHERE (${rf})` : ''} ORDER BY rowid DESC LIMIT 1`);
  } catch (e) { return { ok: false, error: `reading ${spec.snapshot_table}: ${e.message}` }; }
  if (!rows?.length) return { ok: false, error: persist ? `no more unsent rows in ${spec.snapshot_table} — already caught up` : `no rows in ${spec.snapshot_table} to test-insert` };
  // Strip server-filled columns (account_id) so we exercise the real client payload; stamp synced_by.
  const { account_id, ...row } = rows[0];
  const tr = { ...mapRow(row, columnMapFor(spec), new Set()), synced_by: auth.email };
  for (const [k, v] of Object.entries(tOpts.constants || {})) tr[k] = v;
  const body = [whitelist(tr, tOpts)];
  let resp;
  try {
    resp = await fetch(spec.post_url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${auth.token}`,
        // return=minimal (not =representation) so the remote does NOT read the row back. NO
        // resolution=ignore-duplicates either — it needs SELECT (ON CONFLICT reads the target) which
        // would break the INSERT-ONLY role with a 403. A 409 duplicate is handled as success below.
        'Prefer': 'return=minimal',
      },
      body: JSON.stringify(body),
    });
  } catch (e) { return { ok: false, error: `fetch: ${e.message}` }; }
  const text = await resp.text().catch(() => '');
  // 409 duplicate-key = the row is ALREADY on the remote (a prior push/test sent it). That IS the
  // desired end state, not a failure — treat it as success so the cursor advances PAST this row
  // instead of wedging on it forever. (ignore-duplicates silences same-batch dupes, but a hard unique
  // hit against pre-existing rows still 409s — this makes re-running idempotent.)
  const dup = resp.status === 409 || /23505|duplicate key/i.test(text);
  if (!resp.ok && !dup) {
    // PostgREST returns 404 with an empty {} when the POST body references a COLUMN the remote table
    // doesn't have (it can't resolve the target) — the classic "remote schema is stale / missing
    // columns" case. Surface that plainly instead of a useless "{}", with the columns we sent so the
    // user can see what to add. Re-running the (now ALTER-augmented) CREATE TABLE DDL fixes it.
    let hint = '';
    const emptyBody = !(text || '').trim() || text.trim() === '{}';
    if (resp.status === 404 && emptyBody) {
      // A 404 with an EMPTY {} body is NOT PostgREST's own error shape (PostgREST returns a JSON
      // {code:"PGRST...", message:...}). An empty-body 404 on a WRITE that carries column values —
      // while a no-column write (empty {}) succeeds and reads work — means something DOWNSTREAM of the
      // request format is rejecting the row: most commonly a BEFORE INSERT trigger / RLS WITH CHECK
      // policy on the remote table, or an nginx/proxy rule. It is NOT a missing column and NOT the
      // request format (a genuine unknown column returns 400 PGRST204, not an empty 404).
      hint = ` — empty-body 404 on a column-bearing write (an EMPTY-row insert succeeds + reads work). This is NOT a missing column or a client format error — it points at a SERVER-SIDE reject: a BEFORE INSERT trigger, an RLS WITH CHECK policy, or an nginx/proxy rule on the remote. Ask the remote admin to check triggers/policies on the target table.`;
    } else if (resp.status === 404) {
      hint = ` — 404. Check the remote table exists and the role can write to it.`;
    }
    const detail = emptyBody ? '(empty response body — not PostgREST\'s error shape)' : text.slice(0, 300);
    return { ok: false, status: resp.status, error: `HTTP ${resp.status}${hint} · body: ${detail}`, sent_columns: Object.keys(body[0]) };
  }
  // SUCCESS → advance the export watermark past this row (saved remote only), so the real push
  // continues from here and never re-sends it. Mirrors pushRemote's setState.
  if (persist) {
    try {
      const st = (await q(`SELECT pushed_count FROM sync_remote_state WHERE remote_id=$1`, [spec.id]))[0] || {};
      await setState(spec.id, {
        last_pushed_ts: rows[0][observedAt],
        last_pushed_at: new Date().toISOString(),
        last_error: null,
        pushed_count: (Number(st.pushed_count) || 0) + 1,
      });
    } catch {}
  }
  // We sent exactly one row and got a 2xx (or a 409 = already present). return=minimal → no body.
  return { ok: true, status: resp.status, inserted_count: 1, duplicate: dup, advanced: persist };
}

// Dry-run: validate a remote's login + report how many rows are pending (no push).
export async function testRemote(remoteId) {
  const rows = await q(`SELECT * FROM sync_remote WHERE id=$1`, [remoteId]);
  const remote = rows[0];
  if (!remote) return { ok: false, error: 'remote not found' };
  try {
    const auth = await login(remote);
    const observedAt = await observedAtFor(remote.snapshot_table);
    const st = (await q(`SELECT last_pushed_ts FROM sync_remote_state WHERE remote_id=$1`, [remoteId]))[0] || {};
    const wm = st.last_pushed_ts || '';
    const pend = await q(
      `SELECT count(*) AS c FROM "${remote.snapshot_table}" ${wm ? `WHERE "${observedAt}" > $1` : ''}`,
      wm ? [wm] : []
    );
    return { ok: true, email: auth.email, pending: Number(pend[0]?.c || 0), snapshot_table: remote.snapshot_table };
  } catch (e) {
    return { ok: false, error: String(e.message) };
  }
}

// TARGETED RE-SEND (2026-10-18). Send exactly the given snapshot rowids to a remote, independent of its
// watermark (which is NOT touched). For rows the remote received WRONG and the extension has since corrected
// in place (e.g. likers pushed with shortcode NULL before the view learned the search-posts fallback): the
// corrected row has a different remote identity, so it lands as a new row; the remote then deletes the bad
// copies. A 409 (identity already there) is skipped, isolated by bisection like the normal push. Keyless rows
// are never sent. Dev/repair operation, driven by the 'sync:resend' message.
export async function resendRows(remoteId, rowids) {
  if (!queryWorker) return { ok: false, error: 'sync-push not initialized' };
  const remote = (await q(`SELECT * FROM sync_remote WHERE id=$1`, [remoteId]))[0];
  if (!remote) return { ok: false, error: `no remote ${remoteId}` };
  const ids = [...new Set((rowids || []).map(Number).filter(Number.isFinite))];
  const keyCols = await keyColsFor(remote.snapshot_table);
  let auth = await ensureToken(remote, (await q(`SELECT * FROM sync_remote_state WHERE remote_id=$1`, [remote.id]))[0] || {});
  const drop = rejectedColumns(remote.id);
  const post = (payload, tok) => fetch(remote.post_url, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${tok}`, 'Prefer': 'return=minimal' },
    body: JSON.stringify(payload) });
  const send = async (rows) => {
    if (!rows.length) return { landed: 0, dup: 0 };
    const payload = rows.map((row) => { const r = mapRow(row, columnMapFor(remote), drop); r.synced_by = auth.email; return r; });
    let resp = await post(payload, auth.token);
    if (resp.status === 401) { auth = await ensureToken(remote, {}, true); resp = await post(payload, auth.token); }
    if (resp.ok) return { landed: rows.length, dup: 0 };
    if (resp.status === 409 || resp.status === 413) {
      if (rows.length === 1) { if (resp.status === 409) return { landed: 0, dup: 1 }; }
      else { const m = rows.length >> 1; const a = await send(rows.slice(0, m)); const b = await send(rows.slice(m)); return { landed: a.landed + b.landed, dup: a.dup + b.dup }; }
    }
    throw new Error(`resend HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  };
  let landed = 0, dup = 0, keyless = 0;
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const rows = await q(`SELECT rowid AS _rid, * FROM "${remote.snapshot_table}" WHERE rowid IN (${chunk.map(() => '?').join(',')})`, chunk);
    const ok = rows.filter((r) => !keyCols.some((c) => r[c] == null || r[c] === ''));
    keyless += rows.length - ok.length;
    const res = await send(ok); landed += res.landed; dup += res.dup;
  }
  return { ok: true, remote: remote.name, requested: ids.length, landed, dup, keyless };
}
