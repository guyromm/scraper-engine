<script>
  import { getStatus, dumpDb, restoreDb } from '../../db/api.js';
  import SqlConsole from './SqlConsole.svelte';
  import RetireView from './RetireView.svelte';
  import { readViewKey, writeViewKey } from '../lib/view-state.js';

  // DB IS A CONTAINER (2026-08-09). SQL moved under here from the top-level nav, and Retire (the
  // `r` archival screen) joins it — all three are "the database", and the header was getting long.
  // `initialTab` lets the legacy `#/?eview=sql` deep link land straight on the SQL tab.
  let { initialTab = 'info' } = $props();
  const DB_TABS = [
    { id: 'info',   label: 'Info' },
    { id: 'sql',    label: 'SQL' },
    { id: 'httplog', label: 'HTTP log backup/retire' },
  ];
  // URL-PERSISTED (2026-08-10). This was a plain $state, so a refresh on DB → Retire dumped the user
  // back on Info. Per the hard rule in CLAUDE.md, every screen-changing click goes in the URL.
  // `initialTab` (from the legacy #/?eview=sql deep link) only applies when the hash has no dbtab.
  const DB_TAB_IDS = DB_TABS.map(t => t.id);
  // Old links used dbtab=retire before the tab was renamed; keep them working rather than dumping
  // the user on Info.
  const LEGACY_TAB = { retire: 'httplog' };
  let tab = $state(readViewKey('dbtab', [...DB_TAB_IDS, ...Object.keys(LEGACY_TAB)], DB_TABS.some(t => t.id === initialTab) ? initialTab : 'info'));
  if (LEGACY_TAB[tab]) tab = LEGACY_TAB[tab];
  function pickTab(id) { tab = id; writeViewKey('dbtab', id); }

  let status = $state(null);
  let storageEstimate = $state(null);
  let error = $state('');
  let dumping = $state(false);
  let dumpProgress = $state('');
  let restoring = $state(false);
  let restoreLog = $state([]);

  // Listen for real-time progress messages from the worker (via offscreen → SW → here).
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === 'restore-progress') {
      restoring = true;
      let line;
      if (msg.step) {
        line = msg.step;
      } else if (msg.files != null) {
        line = `Extracting — ${msg.files} files, ${fmtBytes(msg.bytes)} — ${msg.elapsed}s`;
      }
      if (line) {
        // Replace last line if it's an extraction progress update (avoid flooding)
        if (msg.files != null && restoreLog.length > 0 && restoreLog[restoreLog.length - 1].startsWith('Extracting')) {
          restoreLog = [...restoreLog.slice(0, -1), line];
        } else {
          restoreLog = [...restoreLog, line];
        }
      }
    }
  });

  // Check for in-progress restore via OPFS marker file.
  // The worker writes dumps/.restoring at start and deletes it at end.
  async function checkRestoreMarker() {
    try {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle('dumps', { create: false });
      await dir.getFileHandle('.restoring', { create: false });
      return true;
    } catch {
      return false;
    }
  }

  async function refresh() {
    error = '';

    // Check for in-progress restore first (doesn't need worker)
    if (await checkRestoreMarker()) {
      restoring = true;
      if (restoreLog.length === 0) restoreLog = ['Restore in progress (waiting for progress updates)...'];
      // Don't call getStatus — worker is busy with restore
    } else {
      try {
        status = await getStatus();
      } catch (e) {
        error = e.message;
      }
    }

    try {
      if (navigator.storage?.estimate) {
        storageEstimate = await navigator.storage.estimate();
      }
    } catch {}
  }

  refresh();

  function fmtBytes(b) {
    if (b < 1024) return b + ' B';
    if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
    if (b < 1024 * 1024 * 1024) return (b / (1024 * 1024)).toFixed(1) + ' MB';
    return (b / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
  }

  async function exportDb() {
    dumping = true;
    dumpProgress = 'Exporting SQLite database...';
    error = '';
    let progressTimer = null;
    try {
      const t0 = performance.now();

      // The dump is built in-memory in the worker (a single SQLite file, zstd-
      // compressed) — no OPFS staging file to poll, so just tick elapsed time.
      progressTimer = setInterval(() => {
        dumpProgress = `Exporting SQLite database... ${fmtElapsed(performance.now() - t0)}`;
      }, 2000);

      const result = await dumpDb();

      clearInterval(progressTimer);
      progressTimer = null;
      const elapsed = ((performance.now() - t0) / 1000).toFixed(1);
      const ext = result.ext || 'sqlite.zst';
      dumpProgress = `Downloading... (${fmtBytes(result.size)})`;
      const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const name = `yad2-${ts}.${ext}`;
      const url = URL.createObjectURL(result.blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      a.click();
      URL.revokeObjectURL(url);
      dumpProgress = `Saved ${name} (${fmtBytes(result.size)}) in ${elapsed}s`;
    } catch (e) {
      error = e.message;
      dumpProgress = '';
    } finally {
      if (progressTimer) clearInterval(progressTimer);
      dumping = false;
    }
  }

  function fmtElapsed(ms) {
    const s = Math.floor(ms / 1000);
    const m = Math.floor(s / 60);
    return m > 0 ? `${m}m ${s % 60}s` : `${s}s`;
  }

  async function handleRestore(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    if (!confirm(`Restore from "${file.name}"?\n\nThis will REPLACE all current data. Make sure you have a dump first.`)) {
      event.target.value = '';
      return;
    }
    restoring = true;
    restoreLog = [`Reading ${file.name}...`];
    error = '';
    try {
      const t0 = performance.now();
      restoreLog = [`Staging file (${fmtBytes(file.size)})...`];

      // Pass the File itself — restoreDb streams it to OPFS in chunks. Do NOT call
      // file.arrayBuffer() here: a multi-GB read fails (NotReadableError) / OOMs the page.
      const result = await restoreDb(file, (p) => {
        if (p.phase === 'writing') {
          const pct = ((p.written / p.total) * 100).toFixed(0);
          const line = `Writing to OPFS — ${fmtBytes(p.written)} / ${fmtBytes(p.total)} (${pct}%)`;
          // Replace last write-progress line
          if (restoreLog.length > 0 && restoreLog[restoreLog.length - 1].startsWith('Writing to OPFS')) {
            restoreLog = [...restoreLog.slice(0, -1), line];
          } else {
            restoreLog = [...restoreLog, line];
          }
        } else {
          restoreLog = [...restoreLog, 'Sent to worker, waiting for extraction...'];
        }
      });

      const elapsed = ((performance.now() - t0) / 1000).toFixed(1);

      if (result?.reloading) {
        restoreLog = [...restoreLog, `Extraction done in ${elapsed}s. Extension reloading...`];
        return;
      }

      restoreLog = [...restoreLog, `Restore complete in ${elapsed}s. Refreshing...`];
      await refresh();
      restoreLog = [...restoreLog.slice(0, -1), `Restore complete in ${elapsed}s.`];
    } catch (e) {
      error = `Restore failed: ${e.message}`;
      restoreLog = [...restoreLog, `FAILED: ${e.message}`];
    } finally {
      restoring = false;
      event.target.value = '';
    }
  }
</script>

<nav class="dbtabs">
  {#each DB_TABS as t (t.id)}
    <button class:on={tab === t.id} onclick={() => pickTab(t.id)}>{t.label}</button>
  {/each}
</nav>

{#if tab === 'sql'}
  <SqlConsole />
{:else if tab === 'httplog'}
  <RetireView />
{:else}
<div class="info">
  <div class="header">
    <h2>Database Info</h2>
    <button onclick={refresh}>Refresh</button>
    <button onclick={exportDb} disabled={dumping || restoring}>
      {dumping ? 'Dumping...' : 'Dump DB'}
    </button>
    <label class="restore-btn" class:disabled={dumping || restoring}>
      {restoring ? 'Restoring...' : 'Restore'}
      <input type="file" accept=".gz,.zst,.sqlite,.sqlite.gz,.sqlite.zst,.tar.gz,.tar.zst" onchange={handleRestore}
             disabled={dumping || restoring} hidden />
    </label>
  </div>

  {#if dumpProgress}
    <div class="status-msg">{dumpProgress}</div>
  {/if}
  {#if restoreLog.length > 0}
    <pre class="restore-log">{restoreLog.join('\n')}</pre>
  {/if}

  {#if error}
    <pre class="error">{error}</pre>
  {/if}

  {#if status}
    <div class="section">
      <h3>Schema</h3>
      <div class="row">
        <span class="label">DB State</span>
        <span class="value" class:offline={status.dbState !== 'online'}>
          {status.dbState === 'offline' ? 'OFFLINE (restore/dump in progress)' : status.dbState === 'error' ? `ERROR: ${status.dbError}` : 'online'}
        </span>
      </div>
      <div class="row">
        <span class="label">Version</span>
        <span class="value">{status.schemaVersion}</span>
      </div>
      <div class="row">
        <span class="label">Storage</span>
        <span class="value">{status.storageBackend || 'unknown'}</span>
      </div>
      <div class="row">
        <span class="label">OPFS usage</span>
        <span class="value">{status.opfsUsage != null ? fmtBytes(status.opfsUsage) : 'N/A'}</span>
      </div>
    </div>

    <div class="section">
      <h3>Tables</h3>
      <table>
        <thead><tr><th>Table</th><th>Rows</th></tr></thead>
        <tbody>
          {#each Object.entries(status.tableCounts || {}) as [name, count]}
            <tr>
              <td>{name}</td>
              <td class="num" class:err={count != null && count < 0}
                  title={count == null ? 'Table without a rowid: no cheap size bound, so it is not counted (a full count would hold the DB).'
                    : status.tableApprox?.[name] ? 'Max rowid, not an exact count (includes deleted rows). Big tables are not counted in full: it would hold the DB.' : ''}>
                {count == null ? 'not counted' : count < 0 ? `ERR: ${status.tableErrors?.[name] || 'unknown'}` : (status.tableApprox?.[name] ? '≈ ' : '') + count.toLocaleString()}
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/if}

  {#if storageEstimate}
    <div class="section">
      <h3>Browser Storage</h3>
      <div class="row">
        <span class="label">Used</span>
        <span class="value">{fmtBytes(storageEstimate.usage || 0)}</span>
      </div>
      <div class="row">
        <span class="label">Quota</span>
        <span class="value">{fmtBytes(storageEstimate.quota || 0)}</span>
      </div>
      <div class="row">
        <span class="label">Available</span>
        <span class="value">{fmtBytes((storageEstimate.quota || 0) - (storageEstimate.usage || 0))}</span>
      </div>
    </div>
  {/if}
</div>
{/if}

<style>
  .dbtabs { display: flex; gap: 2px; border-bottom: 1px solid #e2e8ee; margin-bottom: 12px; }
  .dbtabs button { background: none; border: 0; border-bottom: 2px solid transparent; padding: 6px 14px; font-size: 13px; cursor: pointer; color: #5b6b7a; border-radius: 0; }
  .dbtabs button.on { color: #0b57d0; border-bottom-color: #0b57d0; font-weight: 600; }
  @media (prefers-color-scheme: dark) {
    .dbtabs { border-bottom-color: #2b3844; }
    .dbtabs button { color: #93a4b4; }
    .dbtabs button.on { color: #7cb0ff; border-bottom-color: #7cb0ff; }
  }

  .info { display: flex; flex-direction: column; gap: 12px; }
  .header { display: flex; align-items: center; gap: 12px; }
  h2 { font-size: 14px; margin: 0; }
  h3 { font-size: 13px; margin: 0 0 6px; color: #444; }
  button, .restore-btn {
    padding: 4px 10px;
    border: 1px solid #ccc;
    border-radius: 4px;
    background: #fff;
    cursor: pointer;
    font-size: 12px;
  }
  .restore-btn { display: inline-block; }
  .restore-btn.disabled { opacity: 0.5; pointer-events: none; }
  button:disabled { opacity: 0.5; cursor: not-allowed; }
  .restore-log {
    font-size: 12px;
    color: #555;
    padding: 6px 10px;
    background: #f0f8ff;
    border-radius: 4px;
    margin: 0;
    white-space: pre-wrap;
    line-height: 1.6;
    max-height: 200px;
    overflow-y: auto;
  }
  .section {
    background: white;
    padding: 10px 12px;
    border: 1px solid #e0e0e0;
    border-radius: 6px;
  }
  .row {
    display: flex;
    justify-content: space-between;
    padding: 3px 0;
    font-size: 13px;
  }
  .label { color: #666; }
  .value { font-weight: 600; font-variant-numeric: tabular-nums; }
  .value.offline { color: #c00; }
  .error {
    background: #fdd;
    color: #900;
    padding: 8px;
    border-radius: 4px;
    font-size: 12px;
  }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { padding: 4px 8px; text-align: left; border-bottom: 1px solid #eee; }
  th { font-weight: 600; color: #444; }
  .num { text-align: right; font-variant-numeric: tabular-nums; }
  .err { color: #c00; font-size: 11px; text-align: right; }
</style>
