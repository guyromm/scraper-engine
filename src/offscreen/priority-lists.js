// EXTERNAL PRIORITY LISTS (2026-10-16) — an external system decides which posts' likers/reactors to collect
// first; we fetch its list and the app's claim orders by it.
//
// Config: _meta 'priority_list_url:<app>' = an unauthenticated URL returning a JSON array of
//   { post_pk | key, priority?, weight?, rule? }
// (post_pk/key as a STRING — IG media ids exceed JS integer precision). Each run fetches every configured
// URL and REPLACES that app's rows in priority_list in ONE transaction, so a list is never half-applied.
//
// Failure is LOUD, never silent: status per app goes to _meta 'priority_list_status:<app>' (ok, rows, at,
// error) and every failure to app_log (event priority_list.fetch_failed). A failed fetch keeps the last
// good list for up to STALE_H hours (a brief outage of the source must not reshuffle collection); after that
// the rows are cleared and collection falls back to the normal yield order — also logged.
//
// Runs in the OFFSCREEN document (fetch + DB access), driven by the SW's 'priority-lists' alarm.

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
async function setMeta(key, value) {
  await exec(`INSERT INTO _meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [key, value]);
}
async function log(level, event, msg, fields) {
  try { await execWorker('log:write', { lines: [{ scope: 'engine', source: 'priority-lists', level, event, msg, fields }] }); } catch {}
}

const FETCH_TIMEOUT_MS = 20000;
const MAX_ROWS = 5000;      // a priority list is a short list; a huge response is a misconfigured URL
const STALE_H = 6;          // keep the last good list this long through fetch failures

// Validate + normalise one response. Throws with a precise reason — the status line must say WHAT is wrong.
export function parseList(json) {
  if (!Array.isArray(json)) throw new Error('response is not a JSON array');
  if (json.length > MAX_ROWS) throw new Error(`response has ${json.length} rows (max ${MAX_ROWS})`);
  const out = new Map();
  json.forEach((row, i) => {
    if (!row || typeof row !== 'object') throw new Error(`row ${i} is not an object`);
    const key = row.post_pk ?? row.key;
    if (key == null || String(key).trim() === '') throw new Error(`row ${i} has no post_pk/key`);
    if (typeof key === 'number' && !Number.isSafeInteger(key)) throw new Error(`row ${i}: post_pk ${key} lost precision — send it as a string`);
    const priority = row.priority == null ? 0 : Number(row.priority);
    const weight = row.weight == null ? 1 : Number(row.weight);
    if (!Number.isFinite(priority)) throw new Error(`row ${i}: priority is not a number`);
    if (!Number.isFinite(weight) || weight < 0) throw new Error(`row ${i}: weight must be a number >= 0`);
    const k = String(key).trim();
    const prev = out.get(k);
    // A post listed by several rules keeps its strongest entry.
    if (!prev || priority > prev.priority || (priority === prev.priority && weight > prev.weight)) {
      out.set(k, { key: k, priority: Math.trunc(priority), weight, rule: row.rule == null ? null : String(row.rule).slice(0, 200) });
    }
  });
  return [...out.values()];
}

async function runOne(app, url) {
  const statusKey = 'priority_list_status:' + app;
  const at = new Date().toISOString();
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
    let resp;
    try { resp = await fetch(url, { headers: { Accept: 'application/json' }, credentials: 'omit', signal: ctl.signal }); }
    finally { clearTimeout(t); }
    if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${(await resp.text()).slice(0, 160)}`);
    let json;
    try { json = await resp.json(); } catch { throw new Error('response is not JSON'); }
    const rows = parseList(json);
    const stmts = [{ sql: `DELETE FROM priority_list WHERE app = ?`, params: [app] }];
    for (const r of rows) {
      stmts.push({ sql: `INSERT INTO priority_list (app, key, priority, weight, rule, fetched_at) VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
                   params: [app, r.key, r.priority, r.weight, r.rule] });
    }
    await batch(stmts);
    await setMeta(statusKey, JSON.stringify({ ok: true, at, rows: rows.length, url }));
    await log('info', 'priority_list.fetched', `${app}: ${rows.length} prioritized post(s)`, { app, rows: rows.length });
    return { app, ok: true, rows: rows.length };
  } catch (e) {
    const error = String(e?.name === 'AbortError' ? `timeout after ${FETCH_TIMEOUT_MS / 1000}s` : (e?.message || e));
    // When did this list last load successfully? (the previous status: its own time if it was ok, else
    // the lastOkAt it carried forward)
    let lastOk = null;
    try {
      const prev = JSON.parse((await q(`SELECT value FROM _meta WHERE key = ?`, [statusKey]))[0]?.value || 'null');
      lastOk = prev?.ok ? prev.at : (prev?.lastOkAt || null);
    } catch {}
    let cleared = false;
    if (!lastOk || Date.now() - Date.parse(lastOk) > STALE_H * 3600 * 1000) {
      try { await exec(`DELETE FROM priority_list WHERE app = ?`, [app]); cleared = true; } catch {}
    }
    await setMeta(statusKey, JSON.stringify({ ok: false, at, error, url, lastOkAt: lastOk, cleared }));
    await log('error', 'priority_list.fetch_failed',
      `${app}: priority list fetch FAILED (${error})` + (cleared ? ' — list cleared, normal yield order' : ` — keeping last good list from ${lastOk}`),
      { app, error, cleared });
    return { app, ok: false, error, cleared };
  }
}

export async function runPriorityLists() {
  const cfg = await q(`SELECT key, value FROM _meta WHERE key LIKE 'priority_list_url:%'`);
  const results = [];
  for (const { key, value } of cfg) {
    const app = key.slice('priority_list_url:'.length);
    const url = String(value || '').trim();
    if (!url) { try { await exec(`DELETE FROM priority_list WHERE app = ?`, [app]); } catch {} continue; }   // unset = no list
    results.push(await runOne(app, url));
  }
  return { ok: true, results };
}
