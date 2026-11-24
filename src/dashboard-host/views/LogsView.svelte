<script>
  import { getLogs, query } from '../../db/api.js';
  import LogPanel from '../lib/LogPanel.svelte';

  const REFRESH_MS = 2000;
  let entries = $state([]);
  let autoRefresh = $state(true);
  let timer = null;
  let tickTimer = null;
  let nextRefresh = $state(0);
  let countdown = $state('');

  async function refresh() {
    try {
      entries = await getLogs();
    } catch (e) {
      console.error('[logs] error:', e);
    }
    if (autoRefresh) nextRefresh = Date.now() + REFRESH_MS;
  }

  function startAutoRefresh() {
    stopTimers();
    nextRefresh = Date.now() + REFRESH_MS;
    timer = setInterval(refresh, REFRESH_MS);
    tickTimer = setInterval(() => {
      const left = Math.max(0, Math.round((nextRefresh - Date.now()) / 1000));
      countdown = `${left}s`;
    }, 500);
  }

  function stopTimers() {
    if (timer) { clearInterval(timer); timer = null; }
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
    countdown = '';
  }

  // ---------------------------------------------------------------------------------------------
  // STRUCTURED TAB (app_log). The live tail above reads the worker's in-memory ring, which shows
  // what just happened but cannot be filtered, grouped, or compared across installs. This tab reads
  // the PERSISTED app_log, whose whole point is that `event` is a stable key you can GROUP BY.
  let tab = $state('tail');            // 'tail' | 'events' | 'grouped'
  let rows = $state([]);
  let grouped = $state([]);
  let fLevel = $state('');             // '' = all
  let fScope = $state('');
  let fSearch = $state('');
  let dbErr = $state('');
  let scopes = $state([]);

  // ---- LOG SHARING (peer distribution of operational logs) ----
  // DEFAULT OFF, and it stays off until someone deliberately turns it on. Operational logs leaving a
  // user's machine is a privacy decision, not a default — and the toggle says plainly what it does.
  let shareEnabled = $state(false);
  let shareHasSecret = $state(false);
  let shareVersion = $state(0);
  let shareBusy = $state(false);

  async function loadShareState() {
    try {
      const r = await chrome.runtime.sendMessage({ type: 'log:share-state' });
      if (r?.ok) { shareEnabled = !!r.enabled; shareHasSecret = !!r.hasSecret; shareVersion = r.version || 0; }
    } catch { /* older worker without log sharing */ }
  }
  async function toggleShare(on) {
    shareBusy = true;
    try {
      const r = await chrome.runtime.sendMessage({ type: 'log:share-set', enabled: on });
      if (r?.error) throw new Error(r.error);
      await loadShareState();
    } catch (e) { dbErr = String(e.message || e); } finally { shareBusy = false; }
  }
  async function rotateSecret() {
    if (!confirm('Rotate the log master secret?\n\nNew log bundles will use the new key. Anyone holding a zip built with the OLD secret keeps access to logs already shared — rotation limits future exposure, it cannot un-share the past.')) return;
    shareBusy = true;
    try {
      const r = await chrome.runtime.sendMessage({ type: 'log:rotate-secret' });
      if (r?.error) throw new Error(r.error);
      await loadShareState();
    } catch (e) { dbErr = String(e.message || e); } finally { shareBusy = false; }
  }

  $effect(() => { loadShareState(); });

  // Bounded by design: app_log is indexed on (scope,id) and (event,id), and every query here is
  // LIMITed. This view must never become the thing that stalls the single connection.
  async function loadStructured() {
    dbErr = '';
    try {
      const where = [];
      const params = [];
      if (fLevel) { params.push(fLevel); where.push(`level = $${params.length}`); }
      if (fScope) { params.push(fScope); where.push(`scope = $${params.length}`); }
      if (fSearch) {
        params.push('%' + fSearch + '%'); const a = params.length;
        params.push('%' + fSearch + '%'); const b = params.length;
        where.push(`(event LIKE $${a} OR msg LIKE $${b})`);
      }
      const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
      const r = await query(
        `SELECT id, ts, scope, source, level, event, msg, fields, origin
           FROM app_log ${w} ORDER BY id DESC LIMIT 300`, params);
      if (r?.error) throw new Error(r.error);
      rows = r?.rows || [];

      const g = await query(
        `SELECT event, level, COUNT(*) n, MAX(ts) last, COUNT(DISTINCT scope) scopes
           FROM app_log ${w} GROUP BY event, level ORDER BY n DESC LIMIT 100`, params);
      if (g?.error) throw new Error(g.error);
      grouped = g?.rows || [];

      const sc = await query(`SELECT DISTINCT scope FROM app_log ORDER BY scope LIMIT 50`);
      scopes = (sc?.rows || []).map((x) => x.scope);
    } catch (e) {
      // SHOW the failure. A logs page that silently renders empty on error is the same trap as the
      // dashboard that showed 0 posts when its view was broken.
      dbErr = String(e.message || e);
    }
  }

  $effect(() => {
    if (tab !== 'tail') loadStructured();
  });

  $effect(() => {
    refresh();
    if (autoRefresh) startAutoRefresh();
    else stopTimers();
    return () => stopTimers();
  });
</script>

<div class="logs">
  <nav class="tabs">
    <button class:on={tab === 'tail'} onclick={() => tab = 'tail'}>Live tail</button>
    <button class:on={tab === 'events'} onclick={() => tab = 'events'}>Events</button>
    <button class:on={tab === 'grouped'} onclick={() => tab = 'grouped'}>By event</button>
  </nav>

  {#if tab === 'tail'}
    <div class="header">
      <h2>Process Logs</h2>
      <label>
        <input type="checkbox" bind:checked={autoRefresh}>
        Auto-refresh (2s)
      </label>
      {#if autoRefresh && countdown}<span class="refresh-countdown">{countdown}</span>{/if}
      <button onclick={refresh}>Refresh</button>
      <span class="count">{entries.length} entries</span>
    </div>

    <LogPanel
      entries={entries}
      reverse={true}
      empty="No log entries yet. The worker will log snapshot runs, captures, and errors here."
    />
  {:else}
    <div class="header">
      <select bind:value={fScope} onchange={loadStructured}>
        <option value="">all scopes</option>
        {#each scopes as sc}<option value={sc}>{sc}</option>{/each}
      </select>
      <select bind:value={fLevel} onchange={loadStructured}>
        <option value="">all levels</option>
        <option value="error">error</option>
        <option value="warn">warn</option>
        <option value="info">info</option>
        <option value="debug">debug</option>
      </select>
      <input class="search" placeholder="event or message…" bind:value={fSearch}
        onkeydown={(e) => { if (e.key === 'Enter') loadStructured(); }} />
      <button onclick={loadStructured}>Apply</button>
    </div>

    {#if dbErr}<div class="err">{dbErr}</div>{/if}

    <!-- SHARING. Deliberately on this page, next to the data it governs, rather than buried in
         settings: the person looking at their logs is the person who should decide to share them. -->
    <div class="share">
      <label>
        <input type="checkbox" checked={shareEnabled} disabled={shareBusy}
          onchange={(e) => toggleShare(e.currentTarget.checked)} />
        <b>Share operational logs with peers</b>
      </label>
      <span class="note">
        {#if shareEnabled}
          Logs are encrypted (AES-256-GCM, per-scope keys derived from one master secret) before they
          leave this machine{#if shareVersion} · key v{shareVersion}{/if}. A distribution zip built
          from here carries that secret — treat such a zip as a credential.
        {:else}
          Off. Your logs stay on this machine and no log key exists here. Turning this on generates a
          master secret and lets peers holding it read the logs you share.
        {/if}
      </span>
      {#if shareEnabled && shareHasSecret}
        <button class="rot" disabled={shareBusy} onclick={rotateSecret}>Rotate key</button>
      {/if}
    </div>

    {#if tab === 'grouped'}
      <!-- THE POINT OF THE WHOLE SYSTEM: rank failures by how often they happen. -->
      {#if !grouped.length}
        <p class="muted">No structured log entries yet.</p>
      {:else}
        <table>
          <thead><tr><th>Event</th><th class="c">Level</th><th class="c">Count</th><th class="c">Scopes</th><th class="c">Last seen</th></tr></thead>
          <tbody>
            {#each grouped as g (g.event + g.level)}
              <tr>
                <td class="mono">{g.event}</td>
                <td class="c"><span class="lvl {g.level}">{g.level}</span></td>
                <td class="c"><b>{g.n}</b></td>
                <td class="c dim">{g.scopes}</td>
                <td class="c ts">{g.last}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      {/if}
    {:else}
      {#if !rows.length}
        <p class="muted">No structured log entries yet. The engine and apps write here via logEvent();
          lines flush on a 5s batch window.</p>
      {:else}
        <table>
          <thead><tr><th class="c">When</th><th class="c">Scope</th><th>Event</th><th class="c">Level</th><th>Message</th></tr></thead>
          <tbody>
            {#each rows as r (r.id)}
              <tr>
                <td class="c ts">{r.ts}</td>
                <td class="c dim">{r.scope}{#if r.origin && r.origin !== 'local'}<span class="peer" title="from peer {r.origin}">peer</span>{/if}</td>
                <td class="mono">{r.event}</td>
                <td class="c"><span class="lvl {r.level}">{r.level}</span></td>
                <td class="msg">{r.msg || ''}{#if r.fields}<span class="flds">{r.fields}</span>{/if}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      {/if}
    {/if}
  {/if}
</div>

<style>
  .share { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 8px 10px; border: 1px solid #e2e8ee; border-radius: 5px; background: #fafcfe; }
  .share label { display: flex; align-items: center; gap: 6px; font-size: 12px; white-space: nowrap; }
  .share .note { font-size: 11px; color: #6b7a88; flex: 1; min-width: 240px; }
  .rot { font-size: 11px; padding: 3px 8px; }
  @media (prefers-color-scheme: dark) {
    .share { background: #17202a; border-color: #2b3844; }
    .share .note { color: #93a4b4; }
  }

  .tabs { display: flex; gap: 2px; border-bottom: 1px solid #e2e8ee; }
  .tabs button { background: none; border: 0; border-bottom: 2px solid transparent; padding: 6px 12px; font-size: 12px; cursor: pointer; color: #5b6b7a; border-radius: 0; }
  .tabs button.on { color: #0b57d0; border-bottom-color: #0b57d0; font-weight: 600; }
  table { border-collapse: collapse; width: 100%; font-size: 12px; }
  th, td { text-align: left; padding: 4px 8px; border-bottom: 1px solid #eef2f6; vertical-align: top; }
  th.c, td.c { text-align: center; }
  .mono { font-family: ui-monospace, monospace; font-size: 11px; }
  .ts { white-space: nowrap; font-variant-numeric: tabular-nums; color: #6b7a88; }
  .dim { color: #6b7a88; }
  .muted { color: #6b7a88; font-size: 12px; }
  .err { background: #fdecec; color: #a12622; padding: 6px 10px; border-radius: 4px; font-size: 12px; }
  .search { padding: 3px 8px; font-size: 12px; border: 1px solid #ccc; border-radius: 4px; min-width: 200px; }
  .lvl { font-size: 10px; padding: 1px 6px; border-radius: 3px; background: #eef2f6; color: #5b6b7a; }
  .lvl.error { background: #fdecec; color: #a12622; }
  .lvl.warn { background: #fff4e0; color: #8a5a00; }
  .msg { max-width: 640px; overflow-wrap: anywhere; }
  .flds { display: block; color: #6b7a88; font-family: ui-monospace, monospace; font-size: 10px; margin-top: 2px; }
  .peer { font-size: 9px; margin-left: 4px; padding: 0 4px; border-radius: 3px; background: #e6f0ff; color: #0b57d0; }

  .logs { display: flex; flex-direction: column; gap: 8px; }
  .header { display: flex; align-items: center; gap: 12px; }
  h2 { font-size: 14px; margin: 0; }
  .count { color: #888; font-size: 12px; }
  button {
    padding: 4px 10px;
    border: 1px solid #ccc;
    border-radius: 4px;
    background: #fff;
    cursor: pointer;
    font-size: 12px;
  }
  .refresh-countdown { font-size: 11px; color: #9ca3af; font-variant-numeric: tabular-nums; min-width: 2.5ch; }
</style>
