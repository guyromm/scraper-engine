// IMPORT LISTS (2026-10-20) — the counterpart of sync-push: poll a remote JSON list (optionally behind a
// login, exactly like a push remote's) and REPLACE one app table's rows with it. Config rows live in the
// engine table import_remote (see sql/schema/import_remote.TABLE.sql for the contract).
//
// First user: the classifier's ranked follow-candidate list for the Instagram app's client-a follow
// job (board #33/#34) -> ig_follow_candidate. The app decides what to do with the rows; this module only
// keeps the table equal to the remote's latest good answer.
//
// Failure is LOUD, never silent: status per remote in _meta 'import_remote_status:<id>' (ok, rows, at,
// error, lastOkAt) and every failure in app_log (event import.fetch_failed). A failed poll keeps the last
// good rows: a brief outage of the source must not empty a list the app is working through.
//
// Runs in the OFFSCREEN document (fetch + DB access), driven by the SW's 'import-lists' alarm.

import { buildLoginBody, ensureToken, init as initPush } from './sync-push.js';

let queryWorker = null;
let execWorker = null;

export function init(_queryWorker, _execWorker) {
  queryWorker = _queryWorker; execWorker = _execWorker;
  initPush(_queryWorker, _execWorker);   // ensureToken (auth_remote_id) runs on sync-push's DB handles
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
async function batch(statements) {
  const r = await execWorker('db:exec-batch', { statements });
  if (r?.error) throw new Error(r.error);
  return r;
}
async function setMeta(key, value) {
  await exec(`INSERT INTO _meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [key, value]);
}
async function log(level, event, msg, fields) {
  try { await execWorker('log:write', { lines: [{ scope: 'engine', source: 'import-lists', level, event, msg, fields }] }); } catch {}
}

const FETCH_TIMEOUT_MS = 30000;

async function timedFetch(url, opts) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
  try { return await fetch(url, { ...opts, credentials: 'omit', signal: ctl.signal }); }
  catch (e) { throw new Error(e?.name === 'AbortError' ? `timeout after ${FETCH_TIMEOUT_MS / 1000}s` : String(e?.message || e)); }
  finally { clearTimeout(t); }
}

// Log in; the token comes back as {token|jwt|access_token}, a one-row array of that, or a bare string.
async function loginToken(remote) {
  const resp = await timedFetch(remote.login_url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: buildLoginBody(remote),
  });
  const text = await resp.text();
  if (!resp.ok) {
    let msg = `login HTTP ${resp.status}`;
    try { const j = JSON.parse(text); if (j.message) msg = `login: ${j.message}` + (j.code ? ` (${j.code})` : ''); } catch {}
    throw new Error(msg);
  }
  let j;
  try { j = JSON.parse(text); } catch { j = text.trim(); }
  if (Array.isArray(j)) j = j[0];
  const token = typeof j === 'string' ? j.replace(/^"|"$/g, '') : (j?.token || j?.jwt || j?.access_token || null);
  if (!token) throw new Error('login: no token in response');
  return token;
}

// A BORROWED TOKEN (2026-11-16, #2883): auth_remote_id names a push remote of the SAME service whose token (static,
// or from that remote's own login) authenticates this import, e.g. one consumer service's collector token for both its
// ingest and its matched-post list. The token is only ever sent to that remote's own origin.
export function sameOrigin(a, b) {
  try { return new URL(a).origin === new URL(b).origin; } catch { return false; }
}
async function borrowedToken(remote) {
  const push = (await q(`SELECT * FROM sync_remote WHERE id = ?`, [remote.auth_remote_id]))[0];
  if (!push) throw new Error(`auth_remote_id ${remote.auth_remote_id}: no such sync_remote`);
  if (!sameOrigin(remote.get_url, push.post_url)) {
    throw new Error(`auth_remote_id ${remote.auth_remote_id}: get_url is not on that remote's origin; its token is not sent elsewhere`);
  }
  const state = (await q(`SELECT jwt, jwt_email, jwt_exp FROM sync_remote_state WHERE remote_id = ?`, [push.id]))[0] || {};
  return (await ensureToken(push, state)).token;
}

// The target must be a table of an installed app (by its table_prefix) and never a snapshot: snapshots are
// capture-derived and P2P-synced, an import must not overwrite them.
async function targetColumns(table) {
  const prefixes = (await q(`SELECT table_prefix FROM scraper WHERE table_prefix IS NOT NULL AND table_prefix <> ''`)).map(r => r.table_prefix);
  if (!prefixes.some(p => table.startsWith(p))) throw new Error(`target_table ${table} is not an app table`);
  if (/_snapshot$/.test(table)) throw new Error(`target_table ${table} is a snapshot table`);
  const cols = (await q(`SELECT name FROM pragma_table_info(?)`, [table])).map(r => r.name);
  if (!cols.length) throw new Error(`target_table ${table} does not exist`);
  return cols;
}

export function parseRows(json, cols, maxRows) {
  if (!Array.isArray(json)) throw new Error('response is not a JSON array');
  if (json.length > maxRows) throw new Error(`response has ${json.length} rows (max ${maxRows})`);
  const writable = cols.filter(c => c !== 'fetched_at');
  const out = [];
  json.forEach((row, i) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error(`row ${i} is not an object`);
    const rec = {};
    for (const c of writable) {
      if (!(c in row)) continue;
      const v = row[c];
      if (typeof v === 'number' && Number.isInteger(v) && !Number.isSafeInteger(v)) throw new Error(`row ${i}: ${c} ${v} lost precision — send it as a string`);
      rec[c] = v != null && typeof v === 'object' ? JSON.stringify(v) : v;
    }
    if (cols.includes('rank') && rec.rank == null) rec.rank = i + 1;
    if (!Object.keys(rec).length) throw new Error(`row ${i} has no column of the target table`);
    out.push(rec);
  });
  return out;
}

async function runOne(remote) {
  const statusKey = 'import_remote_status:' + remote.id;
  const at = new Date().toISOString();
  try {
    const cols = await targetColumns(remote.target_table);
    const headers = { Accept: 'application/json' };
    if (remote.auth_remote_id != null) headers.Authorization = 'Bearer ' + await borrowedToken(remote);
    else if (remote.login_url) headers.Authorization = 'Bearer ' + await loginToken(remote);
    const post = String(remote.method || 'GET').toUpperCase() === 'POST';
    if (post) headers['Content-Type'] = 'application/json';
    const resp = await timedFetch(remote.get_url, post ? { method: 'POST', headers, body: '{}' } : { headers });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${(await resp.text()).slice(0, 160)}`);
    let json;
    try { json = await resp.json(); } catch { throw new Error('response is not JSON'); }
    const rows = parseRows(json, cols, Number(remote.max_rows) || 20000);
    const stmts = [{ sql: `DELETE FROM "${remote.target_table}"`, params: [] }];
    const stamp = cols.includes('fetched_at');
    for (const r of rows) {
      const ks = Object.keys(r);
      const names = ks.map(k => `"${k}"`).concat(stamp ? ['fetched_at'] : []);
      const vals = ks.map(() => '?').concat(stamp ? ['CURRENT_TIMESTAMP'] : []);
      stmts.push({ sql: `INSERT OR REPLACE INTO "${remote.target_table}" (${names.join(', ')}) VALUES (${vals.join(', ')})`, params: ks.map(k => r[k]) });
    }
    await batch(stmts);
    await setMeta(statusKey, JSON.stringify({ ok: true, at, rows: rows.length, name: remote.name }));
    await log('info', 'import.fetched', `${remote.name}: ${rows.length} row(s) -> ${remote.target_table}`, { id: remote.id, rows: rows.length });
    return { id: remote.id, ok: true, rows: rows.length };
  } catch (e) {
    const error = String(e?.message || e);
    let lastOk = null;
    try {
      const prev = JSON.parse((await q(`SELECT value FROM _meta WHERE key = ?`, [statusKey]))[0]?.value || 'null');
      lastOk = prev?.ok ? prev.at : (prev?.lastOkAt || null);
    } catch {}
    await setMeta(statusKey, JSON.stringify({ ok: false, at, error, name: remote.name, lastOkAt: lastOk }));
    await log('error', 'import.fetch_failed', `${remote.name}: import FAILED (${error}) — keeping last good rows from ${lastOk || 'never'}`, { id: remote.id, error });
    return { id: remote.id, ok: false, error };
  }
}

// Poll every enabled remote whose interval has elapsed since its last attempt (force = all enabled).
export async function runImportLists({ force = false, id = null } = {}) {
  const remotes = await q(`SELECT * FROM import_remote WHERE enabled = 1` + (id != null ? ` AND id = ?` : ''), id != null ? [id] : []);
  const results = [];
  for (const remote of remotes) {
    if (!force && id == null) {
      try {
        const st = JSON.parse((await q(`SELECT value FROM _meta WHERE key = ?`, ['import_remote_status:' + remote.id]))[0]?.value || 'null');
        // A failed poll is retried after 30 min, not after the full interval.
        const every = (st && !st.ok ? 30 : Math.max(5, Number(remote.every_minutes) || 360)) * 60000;
        // 2 min slack: st.at is stamped when the fetch ENDS, a few hundred ms after the 30-min alarm fired, so the
        // next alarm finds 29:59 elapsed and skipped. A 30-min remote ran hourly and a failed one retried after 60 min
        // (11-17: 14:33:28 failure, 15:03:27 alarm skipped).
        if (st?.at && Date.now() - Date.parse(st.at) < every - 120000) continue;
      } catch {}
    }
    results.push(await runOne(remote));
  }
  return { ok: true, results };
}
