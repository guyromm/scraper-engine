// Dashboard-host helper for the "export to API" feature: CRUD over the engine's sync_remote table
// plus the setup-wizard operations (test login, generate remote DDL, test insert) that need fetch()
// and therefore run in the offscreen doc via sync:* messages. All messaging is chrome.runtime
// (the host is a real extension page, not the sandboxed app iframe).

async function send(msg) {
  const r = await chrome.runtime.sendMessage(msg);
  if (r?.error) throw new Error(r.error);
  return r;
}
async function query(sql, params = []) {
  const r = await send({ type: 'db:query', sql, params });
  return r?.rows || [];
}
async function exec(sql, params = []) {
  return send({ type: 'db:exec', sql, params });
}

// ---- CRUD (plain DB, no fetch) ----
export async function listRemotes() {
  // Join runtime state so the UI can show status/watermark/errors in one shot.
  return query(`SELECT r.*, s.last_pushed_ts, s.last_pushed_at, s.pushed_count, s.last_error, s.jwt_email
    FROM sync_remote r LEFT JOIN sync_remote_state s ON s.remote_id = r.id ORDER BY r.id`);
}

// The snapshot tables available to export = every *_snapshot table in the DB.
export async function listSnapshotTables() {
  const rows = await query(`SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '%\\_snapshot' ESCAPE '\\' ORDER BY name`);
  return rows.map(r => r.name);
}

export async function saveRemote(remote) {
  const cols = ['name', 'login_url', 'post_url', 'snapshot_table', 'email', 'password', 'login_body_template', 'grant_role', 'batch_size', 'enabled'];
  const vals = cols.map(c => remote[c] ?? null);
  if (remote.id) {
    const setClause = cols.map((c, i) => `${c}=$${i + 1}`).join(', ');
    await exec(`UPDATE sync_remote SET ${setClause} WHERE id=$${cols.length + 1}`, [...vals, remote.id]);
    return remote.id;
  }
  const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
  await exec(`INSERT INTO sync_remote (${cols.join(', ')}) VALUES (${placeholders})`, vals);
  const row = (await query(`SELECT id FROM sync_remote WHERE name=$1 ORDER BY id DESC LIMIT 1`, [remote.name]))[0];
  return row?.id;
}

export async function deleteRemote(id) {
  await exec(`DELETE FROM sync_remote_state WHERE remote_id=$1`, [id]);
  await exec(`DELETE FROM sync_remote WHERE id=$1`, [id]);
}

export async function setEnabled(id, enabled) {
  await exec(`UPDATE sync_remote SET enabled=$1 WHERE id=$2`, [enabled ? 1 : 0, id]);
}

// Reset the export watermark so the push restarts from the OLDEST row (row 0). Clears last_pushed_ts,
// last_pushed_at, pushed_count, last_error. Does NOT touch the remote table — re-pushed rows dedupe
// remote-side (UNIQUE + ignore-duplicates / 409-as-success), so this is safe to re-run.
export async function resetWatermark(id) {
  await exec(
    `UPDATE sync_remote_state
       SET last_pushed_ts=NULL, last_pushed_at=NULL, pushed_count=0, last_error=NULL
     WHERE remote_id=$1`,
    [id]
  );
}

// ---- Setup wizard (offscreen, needs fetch) ----
export function testLogin(spec)  { return send({ type: 'sync:test-login', spec }); }
export function generateDDL(spec) { return send({ type: 'sync:gen-ddl', spec }); }
export function testInsert(spec)  { return send({ type: 'sync:test-insert', spec }); }

// Run one push cycle now. No arg → all enabled remotes. With remoteId → just that one (drains harder).
export function pushNow(remoteId = null) { return send({ type: 'sync:push-run', remoteId }); }
// Dry-run an existing (saved) remote: login + pending count.
export function testRemote(remoteId) { return send({ type: 'sync:test', remoteId }); }
