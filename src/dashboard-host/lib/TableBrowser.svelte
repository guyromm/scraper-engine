<script>
  // TABLE BROWSER (#431 step 3a, doc:ext-ui-review): the Data tab's first panel. Pick a table of this scope and page
  // through it by ROWID, newest first, 50 rows a page. Built for the one shared DB connection (constraint 1-2):
  //   - one rowid range seek per page (`rowid < ? ORDER BY rowid DESC LIMIT 50`), never a COUNT, never an OFFSET;
  //   - every cell is cut to CELL_MAX characters IN SQL (substr), so r's multi-MB responses never cross the wire;
  //   - tables WITHOUT ROWID are listed but not paged (no cheap order to page by): use the DB tool's SQL tab.
  // The table and the page position are in the URL (`dt`, `dr` = exclusive upper rowid bound, `dd=asc` when paging
  // toward newer rows), so a refresh lands on the same page.
  import { query as dbQuery } from '../../db/api.js';
  import { getHashParams, updateHashParams } from './hashstate.js';

  let { scope = 'engine' } = $props();   // 'engine' = every table; else a table prefix (an app's tables)

  const PAGE = 50, CELL_MAX = 300;
  let tables = $state([]);        // [{ name, rowid: bool }]
  let table = $state(getHashParams().get('dt') || '');
  let upper = $state(Number(getHashParams().get('dr')) || 0);       // 0 = newest page
  let toNewer = $state(getHashParams().get('dd') === 'asc');
  let cols = $state([]);
  let rows = $state([]);
  let err = $state(null);
  let loading = $state(false);

  const q = (sql, params = []) => dbQuery(sql, params).then((r) => (Array.isArray(r) ? r : r?.rows || []));

  // CREDENTIALS ARE NEVER SHOWN (2026-11-30). r.req_h / r.resp_h hold request/response headers (Cookie, Authorization,
  // x-csrftoken, Set-Cookie ...), and other tables may have token/secret columns. A column whose NAME looks like a
  // credential is not shown at all; inside any cell, the value of a credential-like "key":"value" pair is replaced.
  // A bare 'token' is NOT a credential here (yad2's token is the ad id), only qualified ones (access_token, x-csrftoken ...).
  const CRED_COL = /pass|secret|cookie|session|jwt|bearer|private|api_?key|auth(?!or)|authoriz|(?:access|refresh|auth|id|csrf)_?token/i;
  const CRED_KEY = /("[^"]*(?:cookie|authorization|csrf|session|secret|password|bearer|api[-_]?key|(?:access|refresh|auth|id|x-[a-z-]*)[-_]?token)[^"]*"\s*:\s*)"(?:[^"\\]|\\.)*("?)/gi;
  const redact = (v) => (v == null ? '' : String(v).replace(CRED_KEY, '$1"‹hidden›"'));
  const ident = (s) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(s);

  // ...AND THEY NEVER LEAVE THE DB (fix forward of deb0c69, review by dev-a, thread #5926). Hiding in the page still
  // sent the value to the page (and, through the remote dashboard relay, to another browser), so every rule below
  // works in the SELECT itself:
  //   - columns never selected: the credential-name pattern above, plus r's raw headers/bodies and login emails;
  //   - login/remote tables (*_remote, sync_remote_state): only an allow-list of plain columns;
  //   - key/value tables (_meta and alike): the value is replaced IN SQL when the KEY looks like a credential
  //     (log_master_secret*, log_reader_key, p2p_trust_secrets, *_key, *token*, *secret* ...).
  const HIDE_COLS = new Set(['req_h', 'resp_h', 'req_body', 'req_headers', 'resp_headers', 'headers', 'email', 'jwt_email']);
  const REMOTE_TABLE = /(_remote|^sync_remote_state)$/;
  const REMOTE_OK_COL = /^(id|label|name|kind|app|slug|method|enabled|status|interval_s|created_at|updated_at|last_[a-z_]*_at|last_status|last_error|[a-z_]*url)$/;
  const SECRET_KEY_SQL = ["%secret%", "%password%", "%token%", "%cookie%", "%session%", "%jwt%", "%bearer%", "%private%", "%credential%", "%\\_key", "%apikey%", "%auth%"]
    .map((p) => `lower(key) LIKE '${p}'${p.includes("\\") ? " ESCAPE '\\'" : ""}`).join(" OR ");
  function shownCols(tbl, all) {
    let c = all.filter(ident).filter((x) => !CRED_COL.test(x) && !HIDE_COLS.has(x));
    if (REMOTE_TABLE.test(tbl)) c = c.filter((x) => REMOTE_OK_COL.test(x));
    return c;
  }
  function selExpr(c, all) {
    const cut = `substr(CAST("${c}" AS TEXT), 1, ${CELL_MAX})`;
    if (c === 'value' && all.includes('key')) return `CASE WHEN ${SECRET_KEY_SQL} THEN '‹hidden›' ELSE ${cut} END AS "value"`;
    return `${cut} AS "${c}"`;
  }

  async function loadTables() {
    try {
      const all = await q(`SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`);
      tables = all.filter((t) => scope === 'engine' || String(t.name).startsWith(scope))
        .filter((t) => ident(t.name))
        .map((t) => ({ name: t.name, rowid: !/WITHOUT\s+ROWID/i.test(String(t.sql || '')) }));
      if (table && !tables.some((t) => t.name === table)) table = '';
    } catch (e) { err = String(e?.message || e); }
  }

  async function loadPage() {
    rows = []; cols = []; err = null;
    const t = tables.find((x) => x.name === table);
    if (!t || !t.rowid) return;
    loading = true;
    try {
      const all = (await q(`SELECT name FROM pragma_table_info(?) ORDER BY cid`, [table])).map((c) => c.name);
      cols = shownCols(table, all);
      if (!cols.length) { err = 'no column of this table can be shown (all are credential-like)'; loading = false; return; }
      const sel = cols.map((c) => selExpr(c, all)).join(', ');
      let out;
      if (toNewer && upper) {
        out = await q(`SELECT rowid AS __rid, ${sel} FROM "${table}" WHERE rowid >= ? ORDER BY rowid ASC LIMIT ${PAGE}`, [upper]);
        out.reverse();
      } else if (upper) {
        out = await q(`SELECT rowid AS __rid, ${sel} FROM "${table}" WHERE rowid < ? ORDER BY rowid DESC LIMIT ${PAGE}`, [upper]);
      } else {
        out = await q(`SELECT rowid AS __rid, ${sel} FROM "${table}" ORDER BY rowid DESC LIMIT ${PAGE}`);
      }
      rows = out;
    } catch (e) { err = String(e?.message || e); }
    loading = false;
  }

  function go(nextTable, nextUpper, newer = false) {
    table = nextTable; upper = nextUpper || 0; toNewer = !!(newer && nextUpper);
    updateHashParams({ dt: table || null, dr: upper ? String(upper) : null, dd: toNewer ? 'asc' : null });
    loadPage();
  }
  const older = () => rows.length && go(table, rows[rows.length - 1].__rid);
  const newer = () => rows.length && go(table, rows[0].__rid + 1, true);

  $effect(() => { scope; loadTables().then(loadPage); });
</script>

<div class="tb">
  <div class="tb-bar">
    <label>Table
      <select value={table} onchange={(e) => go(e.target.value, 0)}>
        <option value="">— pick a table —</option>
        {#each tables as t (t.name)}<option value={t.name}>{t.name}{t.rowid ? '' : ' (no rowid)'}</option>{/each}
      </select>
    </label>
    {#if table && tables.find((x) => x.name === table)?.rowid}
      <button onclick={() => go(table, 0)} disabled={!upper || loading}>Newest</button>
      <button onclick={newer} disabled={!upper || loading}>‹ Newer</button>
      <button onclick={older} disabled={rows.length < PAGE || loading}>Older ›</button>
      <span class="hint">{rows.length ? `rowid ${rows[0].__rid.toLocaleString()} … ${rows[rows.length - 1].__rid.toLocaleString()}` : ''}{loading ? ' · loading…' : ''}</span>
    {/if}
  </div>
  {#if err}<div class="err">{err}</div>{/if}
  {#if table && !tables.find((x) => x.name === table)?.rowid}
    <p class="hint">{table} has no rowid, so it can't be paged cheaply here. Use the DB tool's SQL tab with a bounded query.</p>
  {:else if table}
    <div class="tb-scroll">
      <table>
        <thead><tr><th>rowid</th>{#each cols as c}<th>{c}</th>{/each}</tr></thead>
        <tbody>
          {#each rows as r (r.__rid)}
            <tr><td class="num">{r.__rid}</td>{#each cols as c}<td title={r[c] != null && String(r[c]).length >= CELL_MAX ? `cut to ${CELL_MAX} characters` : ''}>{redact(r[c])}</td>{/each}</tr>
          {/each}
        </tbody>
      </table>
      {#if !rows.length && !loading}<p class="hint">No rows.</p>{/if}
    </div>
  {:else}
    <p class="hint">{tables.length} table(s){scope === 'engine' ? '' : ' of this app'}. Pages are 50 rows by rowid, newest first; long values are cut to {CELL_MAX} characters.</p>
  {/if}
</div>

<style>
  .tb { padding: 10px 16px; }
  .tb-bar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-bottom: 8px; font-size: 13px; }
  .tb-bar select { max-width: 420px; }
  .tb-bar button { font-size: 12px; padding: 2px 10px; }
  .hint { color: #777; font-size: 12px; }
  .err { color: #b00020; font-size: 12px; margin: 4px 0; }
  .tb-scroll { overflow: auto; max-height: 70vh; border: 1px solid #eee; }
  table { border-collapse: collapse; font-size: 11px; }
  th, td { padding: 2px 6px; border-bottom: 1px solid #f0f0f0; text-align: left; vertical-align: top; max-width: 360px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  th { position: sticky; top: 0; background: #fafafa; }
  td.num { text-align: right; font-variant-numeric: tabular-nums; color: #555; }
</style>
