// PULL QUEUES (2026-11-28, #195/1): take work items a remote service hands this install, keep them in queue_item for
// an app's sender, and report each outcome back. Config rows live in queue_remote (see
// sql/schema/queue_remote.TABLE.sql for the contract). First user: a DM send queue (dm_queue_pull /
// dm_outcome_report) for the Instagram and Facebook DM senders.
//
// NEVER TWICE: the remote hands an item out once. Items are written to queue_item (INSERT OR IGNORE by item id) in
// the same transaction that advances the cursor, so a pulled item is either stored with the new cursor or neither
// happened (and the remote, which already marked it taken, simply never re-serves it: at worst an item is lost, never
// doubled). Senders claim only 'queued' rows and set 'working' before acting; this module turns a row left 'working'
// for over an hour into done/uncertain 'interrupted' and never retries it.
//
// Failure is LOUD: status per remote in _meta 'queue_remote_status:<id>' and app_log events queue.pull_failed /
// queue.report_failed. Runs in the OFFSCREEN document (fetch + DB), driven by the SW's 'queue-remotes' alarm.

import { buildLoginBody } from './sync-push.js';

let queryWorker = null;
let execWorker = null;
export function init(_queryWorker, _execWorker) { queryWorker = _queryWorker; execWorker = _execWorker; }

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
async function getMeta(key) { return (await q(`SELECT value FROM _meta WHERE key = ?`, [key]))[0]?.value ?? null; }
async function setMeta(key, value) {
  await exec(`INSERT INTO _meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [key, value]);
}
async function log(level, event, msg, fields) {
  try { await execWorker('log:write', { lines: [{ scope: 'engine', source: 'queue-remote', level, event, msg, fields }] }); } catch {}
}

const FETCH_TIMEOUT_MS = 30000;
const WORKING_STALE_MIN = 60;      // a 'working' row older than this was interrupted (tab closed, crash, reload)
const REPORT_BATCH = 50;
const PERSON_FIELDS = ['name', 'full_name', 'display_name'];   // never stored: we keep no person names

async function timedFetch(url, opts) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
  try { return await fetch(url, { ...opts, credentials: 'omit', signal: ctl.signal }); }
  catch (e) { throw new Error(e?.name === 'AbortError' ? `timeout after ${FETCH_TIMEOUT_MS / 1000}s` : String(e?.message || e)); }
  finally { clearTimeout(t); }
}

// Token per remote, kept in memory only (offscreen lifetime); a 401/403 drops it and logs in once more.
const _tokens = new Map();
async function token(remote, fresh = false) {
  if (!remote.login_url) return null;
  if (!fresh && _tokens.has(remote.id)) return _tokens.get(remote.id);
  const resp = await timedFetch(remote.login_url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: buildLoginBody(remote),
  });
  const text = await resp.text();
  if (!resp.ok) {
    let msg = `login HTTP ${resp.status}`;
    try { const j = JSON.parse(text); if (j.message) msg = `login: ${j.message}`; } catch {}
    throw new Error(msg);
  }
  let j; try { j = JSON.parse(text); } catch { j = text.trim(); }
  if (Array.isArray(j)) j = j[0];
  const tok = typeof j === 'string' ? j.replace(/^"|"$/g, '') : (j?.token || j?.jwt || j?.access_token || null);
  if (!tok) throw new Error('login: no token in response');
  _tokens.set(remote.id, tok);
  return tok;
}

async function postJson(remote, url, body) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
    const tok = await token(remote, attempt > 0);
    if (tok) headers.Authorization = 'Bearer ' + tok;
    const resp = await timedFetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
    if ((resp.status === 401 || resp.status === 403) && remote.login_url && attempt === 0) continue;
    const text = await resp.text();
    if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${text.slice(0, 160)}`);
    try { return JSON.parse(text); } catch { throw new Error('response is not JSON'); }
  }
  throw new Error('unauthorized after a fresh login');
}

// Pure: validate a pull response and turn it into queue_item rows. Exported for tests.
export function parsePull(json, remoteId) {
  if (!json || typeof json !== 'object' || !Array.isArray(json.items)) throw new Error('pull response has no items array');
  const rows = json.items.map((it, i) => {
    if (!it || typeof it !== 'object' || it.id == null) throw new Error(`item ${i} has no id`);
    const payload = { ...it };
    for (const k of PERSON_FIELDS) delete payload[k];
    return {
      remote_id: remoteId, item_id: String(it.id), seq: Number.isFinite(+it.seq) ? +it.seq : null,
      channel: it.channel != null ? String(it.channel) : null, recipient: it.recipient != null ? String(it.recipient) : null,
      body: it.text != null ? String(it.text) : (it.body != null ? String(it.body) : null), payload: JSON.stringify(payload),
    };
  });
  const seqs = rows.map((r) => r.seq).filter((s) => s != null);
  const cursor = Number.isFinite(+json.cursor) ? +json.cursor : (seqs.length ? Math.max(...seqs) : null);
  return { rows, cursor };
}

async function pull(remote) {
  const json = await postJson(remote, remote.pull_url, { _after: Number(remote.cursor) || 0, _limit: Number(remote.pull_limit) || 20 });
  const { rows, cursor } = parsePull(json, remote.id);
  const stmts = rows.map((r) => ({
    sql: `INSERT OR IGNORE INTO queue_item (remote_id, item_id, seq, channel, recipient, body, payload) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    params: [r.remote_id, r.item_id, r.seq, r.channel, r.recipient, r.body, r.payload],
  }));
  if (cursor != null && cursor > (Number(remote.cursor) || 0)) {
    stmts.push({ sql: `UPDATE queue_remote SET cursor = ? WHERE id = ?`, params: [cursor, remote.id] });
  }
  if (stmts.length) await batch(stmts);
  return { taken: rows.length, cursor: cursor ?? remote.cursor };
}

async function sweepInterrupted(remote) {
  // UNCERTAIN, NOT FAILED (2026-11-29, the DM remote, #5370): a row left 'working' may have been sent before the interruption, and
  // a remote may re-queue a 'failed' item, which would risk a second message.
  await exec(`UPDATE queue_item SET status = 'done', outcome = 'uncertain', reason = 'unverified: interrupted (left working, not retried)',
                done_at = CURRENT_TIMESTAMP
              WHERE remote_id = ? AND status = 'working' AND attempted_at < datetime('now', ?)`, [remote.id, `-${WORKING_STALE_MIN} minutes`]);
}

async function report(remote) {
  if (!remote.report_url) return { reported: 0 };
  const rows = await q(`SELECT item_id, outcome, reason, done_at, message_id, thread_id, sender_id FROM queue_item
                         WHERE remote_id = ? AND status = 'done' AND reported_at IS NULL ORDER BY seq LIMIT ${REPORT_BATCH}`, [remote.id]);
  if (!rows.length) return { reported: 0 };
  const items = rows.map((r) => ({ id: r.item_id, outcome: r.outcome || 'failed', reason: r.reason || undefined,
    at: r.done_at ? new Date(r.done_at.replace(' ', 'T') + 'Z').toISOString() : undefined,
    // the platform's ids (the remote's contract: message_id required for 'sent', thread_id optional); omitted when unknown
    message_id: r.message_id ? String(r.message_id) : undefined, thread_id: r.thread_id ? String(r.thread_id) : undefined,
    // the sending account's platform user id, so the remote can check WHO acted (#751); omitted when unknown
    sender_id: r.sender_id ? String(r.sender_id) : undefined }));
  const res = await postJson(remote, remote.report_url, { _items: items });
  const rejected = new Map((Array.isArray(res?.rejected) ? res.rejected : []).map((x) => [String(x.id), String(x.why || '')]));
  const ok = rows.filter((r) => !rejected.has(r.item_id));
  if (ok.length) {
    await batch(ok.map((r) => ({ sql: `UPDATE queue_item SET reported_at = CURRENT_TIMESTAMP WHERE remote_id = ? AND item_id = ?`, params: [remote.id, r.item_id] })));
  }
  if (rejected.size) await log('warn', 'queue.report_rejected', `${remote.name}: ${rejected.size} outcome(s) rejected`, { id: remote.id, rejected: [...rejected].slice(0, 10) });
  return { reported: ok.length, rejected: rejected.size };
}

async function runOne(remote, { pullDue }) {
  const statusKey = 'queue_remote_status:' + remote.id;
  const at = new Date().toISOString();
  let prev = null;
  try { prev = JSON.parse((await getMeta(statusKey)) || 'null'); } catch {}
  const out = { id: remote.id, ok: true };
  try { await sweepInterrupted(remote); } catch {}
  // Outcomes go back on every tick (~5 min), not only on pull runs: a sender's result should not wait 30 min.
  try { Object.assign(out, await report(remote)); }
  catch (e) { out.ok = false; out.reportError = String(e?.message || e); await log('error', 'queue.report_failed', `${remote.name}: outcome report FAILED (${out.reportError}); retried next run`, { id: remote.id, error: out.reportError }); }
  if (pullDue) {
    out.pulledAt = at;   // the attempt, failed or not, starts the interval again
    try { Object.assign(out, await pull(remote)); }
    catch (e) { out.ok = false; out.pullError = String(e?.message || e); await log('error', 'queue.pull_failed', `${remote.name}: pull FAILED (${out.pullError})`, { id: remote.id, error: out.pullError }); }
  } else if (!out.reported && !out.reportError) {
    return { id: remote.id, ok: true, skipped: 'not due' };   // nothing happened: leave the status as it was
  }
  const lastOk = prev?.ok ? prev.at : (prev?.lastOkAt || null);
  await setMeta(statusKey, JSON.stringify({ ...out, pulledAt: out.pulledAt || prev?.pulledAt || null, at, name: remote.name, lastOkAt: out.ok ? at : lastOk }));
  if (out.ok && (out.taken || out.reported)) await log('info', 'queue.run', `${remote.name}: took ${out.taken || 0}, reported ${out.reported || 0}`, { id: remote.id, taken: out.taken, reported: out.reported });
  return out;
}

// Every enabled remote: report finished outcomes; pull when its interval has elapsed since the last pull (force or
// id = pull now). A failed pull is retried on the next tick's interval check like a successful one.
export async function runQueueRemotes({ force = false, id = null } = {}) {
  const remotes = await q(`SELECT * FROM queue_remote WHERE enabled = 1` + (id != null ? ` AND id = ?` : ''), id != null ? [id] : []);
  const results = [];
  for (const remote of remotes) {
    let pullDue = true;
    if (!force && id == null) {
      try {
        const st = JSON.parse((await getMeta('queue_remote_status:' + remote.id)) || 'null');
        const every = Math.max(5, Number(remote.every_minutes) || 30) * 60000;
        if (st?.pulledAt && Date.now() - Date.parse(st.pulledAt) < every - 120000) pullDue = false;   // 2 min slack, as import-lists
      } catch {}
    }
    results.push(await runOne(remote, { pullDue }));
  }
  return { ok: true, results };
}
