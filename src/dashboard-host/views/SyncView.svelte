<script>
  // "Export to API" — configure incremental HTTPS push of any snapshot table to a PostgREST remote.
  // The extension pushes new snapshot rows (incremental by the observedAt watermark) with a JWT from
  // the remote's /rpc/login. This view is the SETUP WIZARD: define a remote, verify login works, get
  // a copyable CREATE TABLE for the remote DB (account_id server-filled from the JWT), and confirm an
  // insert lands — all before/while enabling the periodic push (a 5-min engine alarm does the pushing).
  import { onMount, onDestroy } from 'svelte';
  import * as sync from '../lib/sync-remote.js';
  import { getHashParam, setHashParam } from '../lib/hashstate.js';

  const DEFAULT_LOGIN_TPL = '{"email":EMAIL,"password":PASSWORD}';

  let remotes = $state([]);
  let snapshotTables = $state([]);
  // snapshot table -> owning app (from the app manifests, via snap:tables byApp) for the list's App column.
  let tableApp = $state({});
  let editing = $state(null);            // the remote spec being edited (null = list only)
  let busy = $state('');                 // which async op is running ('login'|'ddl'|'insert'|'save'|'push')
  let result = $state(null);             // { kind, ok, ...} banner for the last wizard action
  let note = $state(null);               // { ok, msg } banner for list-row actions (Push); was assigned but never declared → ReferenceError
  let ddl = $state('');                  // generated CREATE TABLE text
  let copied = $state(false);
  // Live "pushing for Ns" timer: pushStartMs is set when a push begins; `nowMs` ticks each second so
  // the disabled button shows elapsed time. Cleared when the push resolves.
  let pushStartMs = $state(0);
  let nowMs = $state(Date.now());
  // Elapsed label like "3s" / "1m04s" for the running push, or '' when none.
  function elapsedLabel() {
    if (!pushStartMs) return '';
    const s = Math.max(0, Math.round((nowMs - pushStartMs) / 1000));
    return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
  }

  const blank = () => ({ id: null, name: '', login_url: '', email: '', password: '',
    login_body_template: '', grant_role: 'admin', post_url: '', snapshot_table: snapshotTables[0] || '', remote_table: '', batch_size: 500, enabled: 1 });

  async function refresh() {
    try { remotes = await sync.listRemotes(); } catch (e) { result = { kind: 'load', ok: false, error: e.message }; }
  }
  // Persist the id of the record being edited in the URL hash (?sr=<id>, or ?sr=new) so a refresh /
  // Back keeps you on the same editor. 'new' ⇒ a fresh (unsaved) remote form.
  function persistEditing() {
    // 'new' = blank form, 'clone:<sourceId>' = unsaved form pre-filled from that remote, '<id>' = edit.
    // A clone MUST encode its source: without it a refresh restored a BLANK form and silently threw
    // away the prefill, which breaks the rule that UI state survives a reload.
    setHashParam('sr', editing == null ? ''
      : editing.id != null ? String(editing.id)
      : editing._cloneOf != null ? 'clone:' + editing._cloneOf
      : 'new');
  }
  onMount(async () => {
    try { snapshotTables = await sync.listSnapshotTables(); } catch {}
    try {
      const st = await chrome.runtime.sendMessage({ type: 'snap:tables' });
      const m = {};
      for (const g of (st?.byApp || [])) for (const t of (g.tables || [])) m[t] = g.app;
      tableApp = m;
    } catch {}
    await refresh();
    // Restore the edited-record from the URL (?sr=<id> | new).
    const sr = getHashParam('sr');
    if (sr === 'new') editing = blank();
    else if (sr && sr.startsWith('clone:')) {
      const src = remotes.find(x => String(x.id) === sr.slice(6));
      if (src) clone(src); else editing = blank();
    }
    else if (sr) {
      const r = remotes.find(x => String(x.id) === String(sr));
      if (r) editing = { ...r, remote_table: remoteTableOf(r.post_url) };
    }
    // Poll while on the list so a BACKGROUND-push error (or advancing pushed/watermark) shows up
    // without a manual reload. Skip while editing (don't clobber the open form).
    // Pause while hidden as well as while editing — a background export tab should cost nothing.
    poll = setInterval(() => { if (!editing && !document.hidden) refresh(); }, 15000);
    tick = setInterval(() => { if (pushStartMs) nowMs = Date.now(); }, 1000);  // live push timer
  });
  let poll = null, tick = null;
  onDestroy(() => { if (poll) clearInterval(poll); if (tick) clearInterval(tick); });

  function newRemote() { result = null; ddl = ''; editing = blank(); persistEditing(); }
  function edit(r) { result = null; ddl = ''; editing = { ...r, remote_table: remoteTableOf(r.post_url) }; persistEditing(); }
  // CLONE: open a NEW (unsaved) remote pre-filled from an existing one. Remotes for the same backend
  // differ only in snapshot_table + post_url — everything else (login_url, credentials, body template,
  // grant_role, batch_size) is identical, so re-typing it for every table is pure transcription error
  // waiting to happen. id:null is what makes save() INSERT instead of UPDATE.
  // Deliberately NOT copied:
  //   id        — must be null or we would overwrite the source remote
  //   enabled   — a clone starts PAUSED: it points at the source's post_url until you change the
  //               table, and an enabled clone would immediately push rows to the WRONG remote table.
  // The name gets a " copy" suffix so the list never shows two identically-named rows.
  function clone(r) {
    result = null; ddl = '';
    const { id, enabled, ...rest } = r;
    editing = { ...rest, id: null, enabled: 0, name: (r.name || 'remote') + ' copy',
                remote_table: remoteTableOf(r.post_url), _cloneOf: r.id };
    persistEditing();
  }
  function cancel() { editing = null; result = null; ddl = ''; persistEditing(); }

  // Derive the remote table name from the post_url's last path segment (…/documents → documents).
  function remoteTableOf(post_url) {
    try { return (new URL(post_url).pathname.split('/').filter(Boolean).pop()) || 'documents'; } catch { return 'documents'; }
  }

  async function doTestLogin() {
    busy = 'login'; result = null;
    try { const r = await sync.testLogin(editing); result = { kind: 'login', ...r }; }
    catch (e) { result = { kind: 'login', ok: false, error: e.message }; }
    busy = '';
  }
  async function doGenDDL() {
    busy = 'ddl'; result = null;
    const spec = { ...editing, remote_table: editing.remote_table || remoteTableOf(editing.post_url) };
    try { const r = await sync.generateDDL(spec); if (r.ok) { ddl = r.ddl; result = { kind: 'ddl', ok: true, unique_col: r.unique_col }; } else result = { kind: 'ddl', ...r }; }
    catch (e) { result = { kind: 'ddl', ok: false, error: e.message }; }
    busy = '';
  }
  async function doTestInsert() {
    busy = 'insert'; result = null;
    try { const r = await sync.testInsert(editing); result = { kind: 'insert', ...r }; }
    catch (e) { result = { kind: 'insert', ok: false, error: e.message }; }
    busy = '';
  }
  async function copyDDL() {
    try { await navigator.clipboard.writeText(ddl); copied = true; setTimeout(() => copied = false, 1500); } catch {}
  }
  async function save() {
    busy = 'save'; result = null;
    try {
      const id = await sync.saveRemote(editing);
      result = { kind: 'save', ok: true };
      editing = null;
      persistEditing();
      await refresh();
    } catch (e) { result = { kind: 'save', ok: false, error: e.message }; }
    busy = '';
  }
  async function toggle(r) { try { await sync.setEnabled(r.id, !r.enabled); await refresh(); } catch {} }
  async function remove(r) { try { await sync.deleteRemote(r.id); await refresh(); } catch {} }

  // ---- Per-row actions (from the list, no need to open the editor) ----
  let busyRow = $state(null);       // "reset:<id>" | "ddl:<id>" — which row action is running
  let copiedRowId = $state(null);   // row whose DDL was just copied (for the ✓ flash)
  // Reset ONE remote's watermark from the list → its export restarts from row 0. Confirms first
  // because it re-scans the whole snapshot (dedups remote-side, but it's a lot of pushing).
  async function resetRow(r) {
    if (!confirm(`Reset "${r.name}" watermark? The next push restarts from the oldest row (re-scans the whole snapshot; remote dedups, so no dupes).`)) return;
    busyRow = `reset:${r.id}`;
    try { await sync.resetWatermark(r.id); await refresh(); } catch (e) { alert('Reset failed: ' + e.message); }
    busyRow = null;
  }
  // Push ONE remote now (drains harder than the fair multi-remote tick), so a single backfill
  // progresses without waiting for the others.
  async function pushRow(r) {
    busyRow = `push:${r.id}`; pushStartMs = Date.now();
    try {
      const res = await sync.pushNow(r.id);
      if (res?.skipped) { note = { ok: true, msg: `A push is already running (${Math.round((res.running_ms || 0) / 1000)}s) — it'll continue in the background; try again when it finishes.` }; }
      else { const me = (res?.remotes || []).find(x => x.id === r.id); if (me?.error) note = { ok: false, msg: `Push "${r.name}" error: ${me.error}` }; }
      await refresh();
    } catch (e) { note = { ok: false, msg: 'Push failed: ' + e.message }; }
    busyRow = null; pushStartMs = 0;
  }
  // Generate this remote's CREATE TABLE DDL and copy it straight to the clipboard from the list.
  async function copyDdlRow(r) {
    busyRow = `ddl:${r.id}`;
    try {
      const spec = { ...r, remote_table: remoteTableOf(r.post_url) };
      const res = await sync.generateDDL(spec);
      if (!res?.ok) { alert('Generate DDL failed: ' + (res?.error || 'unknown')); busyRow = null; return; }
      await navigator.clipboard.writeText(res.ddl);
      copiedRowId = r.id; setTimeout(() => { if (copiedRowId === r.id) copiedRowId = null; }, 1600);
    } catch (e) { alert('Copy DDL failed: ' + e.message); }
    busyRow = null;
  }
  // Reset the watermark so the export restarts from row 0 (the oldest row). Only meaningful for a
  // SAVED remote; re-pushed rows dedupe remote-side, so no dupes result. Reflects the cleared state
  // in the open form + list immediately.
  async function resetWatermark() {
    if (!editing?.id) return;
    busy = 'reset'; result = null;
    try {
      await sync.resetWatermark(editing.id);
      result = { kind: 'reset', ok: true };
      await refresh();
    } catch (e) { result = { kind: 'reset', ok: false, error: e.message }; }
    busy = '';
  }
  async function pushNow() {
    busy = 'push'; result = null; pushStartMs = Date.now();
    try {
      const r = await sync.pushNow();
      if (r?.skipped) result = { kind: 'push', ok: true, skipped: true, running_ms: r.running_ms };
      else result = { kind: 'push', ok: r?.ok !== false, remotes: r?.remotes };
      await refresh();
    } catch (e) { result = { kind: 'push', ok: false, error: e.message }; }
    busy = ''; pushStartMs = 0;
  }

  const canWizard = $derived(editing && editing.login_url && editing.email && editing.password);
</script>

<div class="sync">
  <div class="head">
    <h2>Export to API</h2>
    <div class="actions">
      <button onclick={pushNow} disabled={busy==='push'}>{busy==='push' ? `Pushing… ${elapsedLabel()}` : 'Push now'}</button>
      <button class="primary" onclick={newRemote}>+ New remote</button>
    </div>
  </div>
  <p class="hint">Incrementally push a snapshot table's new rows to a PostgREST endpoint. A background
    job pushes every 5 min by the snapshot's watermark; duplicates are ignored server-side.</p>

  {#if !editing}
    {#if note}<div class="rownote" class:bad={!note.ok}>{note.msg} <button class="x" onclick={() => note = null}>×</button></div>{/if}
    <table class="list">
      <thead><tr><th>Name</th><th>App</th><th>Table</th><th>Endpoint</th><th>Pushed</th><th>Watermark</th><th>Status</th><th></th></tr></thead>
      <tbody>
        {#each remotes as r (r.id)}
          <tr class:has-err={r.last_error}>
            <td><b>{r.name}</b></td>
            <td>{tableApp[r.snapshot_table] || '—'}</td>
            <td><code>{r.snapshot_table}</code></td>
            <td class="url"><code>{r.post_url}</code></td>
            <td>{r.pushed_count ?? 0}</td>
            <td class="ts">{r.last_pushed_ts || '—'}</td>
            <td>
              {#if r.last_error}<span class="err">✗ error</span>
              {:else if r.enabled}<span class="ok">enabled</span>
              {:else}<span class="off">paused</span>{/if}
            </td>
            <td class="row-actions">
              <button onclick={() => toggle(r)}>{r.enabled ? 'Pause' : 'Enable'}</button>
              <button onclick={() => pushRow(r)} disabled={busyRow===`push:${r.id}`}
                title="Push just this remote now (drains harder than the shared 5-min tick)">
                {busyRow===`push:${r.id}` ? `⏳ ${elapsedLabel()}` : '▶ Push'}</button>
              <button onclick={() => copyDdlRow(r)} disabled={busyRow===`ddl:${r.id}`}
                title="Generate this remote's CREATE TABLE DDL and copy it to the clipboard">
                {copiedRowId===r.id ? 'Copied ✓' : (busyRow===`ddl:${r.id}` ? '…' : '⧉ DDL')}</button>
              <button onclick={() => resetRow(r)} disabled={busyRow===`reset:${r.id}`}
                title="Reset watermark + pushed count → re-import this export from row 0">
                {busyRow===`reset:${r.id}` ? '…' : '↺ Reset'}</button>
              <button onclick={() => edit(r)}>Edit</button>
              <button onclick={() => clone(r)} title="New remote pre-filled from this one (starts paused)">Clone</button>
              <button class="danger" onclick={() => remove(r)}>Delete</button>
            </td>
          </tr>
          {#if r.last_error}
            <!-- Surface the LAST BACKGROUND-PUSH error INLINE (not just a hover tooltip) — a 5-min push
                 that fails must be visible without hovering. Cleared automatically on the next OK push. -->
            <tr class="errrow"><td colspan="8"><span class="errlabel">last push error:</span> <code>{r.last_error}</code></td></tr>
          {/if}
        {/each}
        {#if remotes.length === 0}<tr><td colspan="8" class="hint">no remotes — click “+ New remote”.</td></tr>{/if}
      </tbody>
    </table>
    {#if result?.kind === 'push'}
      <div class="banner {result.ok ? 'good' : 'bad'}">
        {#if result.skipped}A push is already running ({Math.round((result.running_ms || 0) / 1000)}s) — it continues in the background; try again when it finishes.
        {:else if result.ok}Push cycle ran{#if result.remotes} — {result.remotes.map(x => `${x.name}: ${x.error ? 'error' : (x.pushed + ' pushed')}`).join('; ')}{/if}
        {:else}Push failed: {result.error}{/if}
      </div>
    {/if}
  {:else}
    <!-- Remote editor + setup wizard -->
    <div class="form">
      <label>Name <input bind:value={editing.name} placeholder="doc export" /></label>
      <label>Login URL <input bind:value={editing.login_url} placeholder="https://api.doc.example.com/rpc/login" /></label>
      <div class="two">
        <label>Email <input bind:value={editing.email} autocomplete="off" /></label>
        <label>Password <input type="password" bind:value={editing.password} autocomplete="off" /></label>
      </div>
      <label>Login body template
        <input bind:value={editing.login_body_template}
          placeholder={DEFAULT_LOGIN_TPL} spellcheck="false" autocapitalize="off" autocomplete="off" />
        <span class="fieldhint">JSON sent to the login URL. The tokens <code>EMAIL</code> and <code>PASSWORD</code>
          are substituted with the fields above. Blank ⇒ <code>{DEFAULT_LOGIN_TPL}</code>. For an endpoint
          whose fields are <code>em</code>/<code>ps</code>, use <code>{'{"em":EMAIL,"ps":PASSWORD}'}</code>.</span>
      </label>
      <label>Insert endpoint (post_url) <input bind:value={editing.post_url} placeholder="https://api.doc.example.com/documents"
        oninput={() => editing.remote_table = remoteTableOf(editing.post_url)} /></label>
      <div class="two">
        <label>Snapshot table
          <select bind:value={editing.snapshot_table}>
            {#each snapshotTables as t}<option value={t}>{t}</option>{/each}
          </select>
        </label>
        <label>Batch size <input type="number" bind:value={editing.batch_size} min="1" max="2000" /></label>
      </div>
      <label>Grant role
        <input bind:value={editing.grant_role} placeholder="admin" spellcheck="false" autocapitalize="off" autocomplete="off" />
        <span class="fieldhint">Remote DB role the generated <code>CREATE TABLE</code> grants SELECT/INSERT to
          (your PostgREST authenticator role). Default <code>admin</code>.</span>
      </label>

      <div class="wizard">
        <div class="wsteps">
          <button onclick={doTestLogin} disabled={!canWizard || busy==='login'}>
            {busy==='login' ? '…' : '① Test login'}</button>
          <button onclick={doGenDDL} disabled={!editing.snapshot_table || busy==='ddl'}>
            {busy==='ddl' ? '…' : '② Generate CREATE TABLE'}</button>
          <button onclick={doTestInsert} disabled={!canWizard || !editing.post_url || busy==='insert'}>
            {busy==='insert' ? '…' : '③ Test insert'}</button>
        </div>

        {#if result && result.kind !== 'save' && result.kind !== 'push'}
          <div class="banner {result.ok ? 'good' : 'bad'}">
            {#if result.kind === 'login'}
              {#if result.ok}✓ Login OK — authenticated as <b>{result.email}</b>{#if result.jwt_role} · JWT role <b>{result.jwt_role}</b>{/if} (token {result.token_preview})
                {#if result.role_mismatch}<div class="warnline">⚠ The login's role (<b>{result.jwt_role}</b>) differs from the <b>Grant role</b> field (<b>{editing.grant_role}</b>). The generated DDL grants/policies target the Grant role — set it to <b>{result.jwt_role}</b> or inserts will 403.</div>{/if}
              {:else}✗ Login failed: {result.error}{/if}
            {:else if result.kind === 'ddl'}
              {#if result.ok}✓ DDL generated below — idempotency key: <code>{result.unique_col}</code>. Copy &amp; run it on the remote DB.
              {:else}✗ {result.error}{/if}
            {:else if result.kind === 'insert'}
              {#if result.ok && result.duplicate}✓ Row already on remote (HTTP 409 duplicate — treated as sent){#if result.advanced}; watermark advanced{/if}.
              {:else if result.ok}✓ Insert OK (HTTP {result.status}, 1 row){#if result.advanced}; watermark advanced{/if} — the endpoint accepts our payload.
              {:else}✗ Insert failed{#if result.status} (HTTP {result.status}){/if}: {result.error}{/if}
            {/if}
          </div>
        {/if}

      </div>

      <div class="formfoot">
        <button class="primary" onclick={save} disabled={busy==='save' || !editing.name || !editing.post_url}>
          {busy==='save' ? 'Saving…' : (editing.id ? 'Save changes' : 'Save remote')}</button>
        <button onclick={cancel}>Cancel</button>
        <label class="en"><input type="checkbox" checked={!!editing.enabled} onchange={(e) => editing.enabled = e.target.checked ? 1 : 0} /> enabled</label>
        {#if editing.id}
          <button class="reset" onclick={resetWatermark} disabled={busy==='reset'}
            title="Clear this export's watermark (last_pushed_ts + pushed_count) so the push restarts from row 0. Safe — re-pushed rows dedupe remote-side.">
            {busy==='reset' ? 'Resetting…' : '↺ Reset watermark (re-import from 0)'}</button>
        {/if}
      </div>
      {#if result?.kind === 'reset'}
        <div class="banner {result.ok ? 'good' : 'bad'}">
          {#if result.ok}✓ Watermark reset — the next push (or “Push now”) restarts from the oldest row.
          {:else}✗ Reset failed: {result.error}{/if}
        </div>
      {/if}

      <!-- DDL sits BELOW the form buttons so the (potentially long) SQL never pushes Save/Cancel and
           the wizard buttons off-screen — you can act on the form without scrolling past the DDL. -->
      {#if ddl}
        <div class="ddl">
          <div class="ddlhead">
            <span>Remote DDL — run once on the PostgREST database. <code>account_id</code> is filled server-side from the JWT email claim.</span>
            <button onclick={copyDDL}>{copied ? 'Copied ✓' : 'Copy'}</button>
          </div>
          <pre>{ddl}</pre>
        </div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .sync { padding: 16px; font: 13px system-ui, sans-serif; max-width: 1000px; }
  .head { display: flex; align-items: center; justify-content: space-between; }
  h2 { font-size: 16px; margin: 0; }
  .hint { color: #888; font-size: 12px; margin: 4px 0 12px; }
  .actions { display: flex; gap: 8px; }
  button { font: 12px system-ui; padding: 5px 10px; border: 1px solid #ccc; border-radius: 5px; background: #fff; cursor: pointer; }
  button:disabled { opacity: .5; cursor: default; }
  button.primary { background: #2563eb; color: #fff; border-color: #2563eb; }
  button.danger { color: #b91c1c; border-color: #f0c0c0; }
  button.reset { margin-left: auto; color: #92400e; border-color: #f0d9a0; background: #fffbeb; }
  table.list { border-collapse: collapse; width: 100%; margin-top: 6px; }
  th, td { text-align: left; padding: 6px 10px 6px 0; border-bottom: 1px solid #eee; vertical-align: top; }
  td.url code, td.ts { font-size: 11px; color: #666; }
  td.url { max-width: 280px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .row-actions { display: flex; gap: 6px; white-space: nowrap; }
  .ok { color: #15803d; } .off { color: #999; } .err { color: #b91c1c; font-weight: 600; }
  tr.has-err td { border-bottom: none; }
  tr.errrow td { padding: 0 10px 8px 0; border-bottom: 1px solid #eee; }
  tr.errrow .errlabel { color: #b91c1c; font-weight: 600; font-size: 11px; }
  tr.errrow code { font-size: 11px; color: #7f1d1d; background: #fef2f2; padding: 2px 6px; border-radius: 4px; word-break: break-all; }
  .form { display: flex; flex-direction: column; gap: 10px; margin-top: 8px; }
  .form label { display: flex; flex-direction: column; gap: 3px; font-size: 12px; color: #555; }
  .form input, .form select { font: 13px system-ui; padding: 6px 8px; border: 1px solid #ccc; border-radius: 5px; }
  .fieldhint { font-size: 11px; color: #888; line-height: 1.4; }
  .fieldhint code { font-size: 11px; }
  .two { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  .wizard { border: 1px solid #e5e7eb; border-radius: 8px; padding: 12px; background: #fafafa; }
  .wsteps { display: flex; gap: 8px; flex-wrap: wrap; }
  .banner { margin-top: 10px; padding: 8px 10px; border-radius: 6px; font-size: 12px; }
  .banner.good { background: #ecfdf5; color: #065f46; border: 1px solid #a7f3d0; }
  .banner.bad { background: #fef2f2; color: #991b1b; border: 1px solid #fecaca; }
  .warnline { margin-top: 6px; padding: 6px 8px; background: #fffbeb; border: 1px solid #f0d9a0; border-radius: 5px; color: #92400e; font-size: 12px; }
  .ddl { margin-top: 10px; }
  .ddlhead { display: flex; align-items: center; justify-content: space-between; gap: 12px; font-size: 12px; color: #555; margin-bottom: 6px; }
  .ddl pre { margin: 0; padding: 10px; background: #0d1117; color: #e6edf3; border-radius: 6px; font: 11px/1.5 ui-monospace, Menlo, monospace; overflow-x: auto; white-space: pre; }
  .formfoot { display: flex; align-items: center; gap: 10px; margin-top: 4px; }
  .en { flex-direction: row !important; align-items: center; gap: 5px; }
  code { font-size: 11px; background: #f1f1f1; padding: 1px 4px; border-radius: 3px; }
  .rownote { margin: 6px 0; padding: 6px 10px; border-radius: 6px; background: #1f6f3f22; border: 1px solid #2f8f5f55; }
  .rownote.bad { background: #8f2f2f22; border-color: #af3f3f66; }
  .rownote .x { margin-left: 8px; background: none; border: none; cursor: pointer; color: inherit; }
</style>
