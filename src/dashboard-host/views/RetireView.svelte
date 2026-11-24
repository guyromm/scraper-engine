<script>
  // RETIRE — `r` volume histogram and (later) segment retirement.
  //
  // PHASE 1-3 ONLY: this screen READS. It shows where the 118 GB in `r` actually went, broken down
  // by app and origin, and drives the attribution backfill that makes that breakdown possible.
  // The retire/export/delete job is NOT built yet — deleting from the source of truth is gated on
  // explicit approval (see docs/R-ARCHIVAL-PLAN.md §7), and a half-built delete button is worse
  // than none.
  import { query } from '../../db/api.js';

  let err = $state('');
  let loading = $state(false);
  let rows = $state([]);            // [{bucket, app, origin, n, bytes}]
  let metric = $state('bytes');     // 'bytes' | 'count'
  let groupApp = $state(true);
  let groupOrigin = $state(false);
  let busy = $state(false);
  let jobLog = $state([]);
  let jobs = $state([]);          // r_retirement rows — the ledger IS the progress channel

  async function loadJobs() {
    try {
      jobs = await q(`SELECT id, mode, status, phase_detail, rows_written, rows_verified, rows_deleted,
                             ts_from, ts_to, id_from, id_to, apps, origins, est_rows, est_bytes,
                             export_bytes, export_path, error, created_at, finished_at
                        FROM r_retirement ORDER BY id DESC LIMIT 8`);
    } catch { /* table may predate this build */ }
  }

  // ---- SELECTION: what to back up / retire ----
  // The whole point of selecting is that a job stays a SANE SIZE. A blanket "export everything" run
  // measured 91 GB/hour against 133 GB free and had to be killed before it filled the disk that the
  // 128 GB live DB sits on — selection is the safety mechanism, not a convenience.
  let selFrom = $state('');            // 'YYYY-MM-DD' inclusive
  let selTo = $state('');              // 'YYYY-MM-DD' inclusive
  let selApps = $state(new Set());     // empty = all
  let selOrigins = $state(new Set());  // empty = all
  let selDelete = $state(false);       // false = BACKUP (keep rows); true = RETIRE (delete after verify)

  // Every app/origin present, from the rollup — no extra query.
  const allApps = $derived([...new Set(rows.map(r => r.app))].sort());
  const allOrigins = $derived([...new Set(rows.map(r => r.origin))].sort());
  const allDays = $derived([...new Set(rows.map(r => r.bucket))].filter(Boolean).sort());

  function toggleIn(set, v) {
    const n = new Set(set);
    n.has(v) ? n.delete(v) : n.add(v);
    return n;
  }

  // LIVE ESTIMATE from the rollup — instant, and it is what tells you whether a job will fit on disk
  // BEFORE you start it.
  const estimate = $derived.by(() => {
    let n = 0, bytes = 0, days = new Set();
    for (const r of rows) {
      if (selFrom && r.bucket < selFrom) continue;
      if (selTo && r.bucket > selTo) continue;
      if (selApps.size && !selApps.has(r.app)) continue;
      if (selOrigins.size && !selOrigins.has(r.origin)) continue;
      n += Number(r.n) || 0;
      bytes += Number(r.bytes) || 0;
      days.add(r.bucket);
    }
    return { n, bytes, days: days.size };
  });

  // ---- STREAMED DOWNLOAD ----
  // Chunks arrive from the worker (via offscreen, base64) and are collected here, then saved with
  // the same <a download> mechanism the DB dump uses. OPFS is NOT a destination: its origin quota is
  // 15.8 GB on this install (persist() denied) against 102 GB of `r`, and Chrome SILENTLY STALLS an
  // oversized write rather than erroring — which is exactly why earlier jobs sat in 'pending'.
  //
  // HONEST LIMIT: this still assembles the file in page memory before saving. That is fine for a
  // slice of a few GB and NOT fine for all 46 GB of facebook — the fix for that is the File System
  // Access API (showSaveFilePicker → a real WritableStream), which needs a user gesture. Slices are
  // the supported path today, and the estimate above tells you whether one fits.
  let dlChunks = [];
  let dlBytes = $state(0);
  let dlJob = $state(null);

  function onWorkerMsg(m) {
    if (!m || m.type !== 'rbackup:chunk') return;
    if (m.done) {
      const total = dlBytes;
      if (m.error) { err = `export failed: ${m.error}`; dlChunks = []; dlBytes = 0; dlJob = null; return; }
      const blob = new Blob(dlChunks, { type: 'application/zstd' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `r-backup-${m.jobId}.jsonl.zst`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 15000);
      jobLog = [`${new Date().toLocaleTimeString()} — saved r-backup-${m.jobId}.jsonl.zst (${(total/1e6).toFixed(1)} MB, ${(m.rows||0).toLocaleString()} rows)`, ...jobLog].slice(0, 12);
      dlChunks = []; dlBytes = 0; dlJob = null;
      loadJobs();
      return;
    }
    if (m.b64) {
      const bin = atob(m.b64);
      const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      dlChunks.push(u8);
      dlBytes += u8.length;
      dlJob = m.jobId;
    }
  }

  $effect(() => {
    const h = (m) => onWorkerMsg(m);
    chrome.runtime.onMessage.addListener(h);
    return () => chrome.runtime.onMessage.removeListener(h);
  });

  async function startJob() {
    const est = estimate;
    if (!est.n) { err = 'Selection matches no rows.'; return; }
    const what = `${est.n.toLocaleString()} rows (~${(est.bytes / 1e9).toFixed(1)} GB raw) across ${est.days} day(s)`
      + `\napps: ${selApps.size ? [...selApps].join(', ') : 'ALL'}`
      + `\npeers: ${selOrigins.size ? [...selOrigins].join(', ') : 'ALL'}`
      + `\nrange: ${selFrom || 'start'} → ${selTo || 'now'}`;
    const msg = selDelete
      ? `RETIRE — EXPORT THEN **DELETE**\n\n${what}\n\nRows are exported and the export is verified first; if verification fails nothing is deleted. Deletion from r is IRREVERSIBLE and r is the source of truth.\n\nProceed?`
      : `BACK UP — export only, NOTHING deleted\n\n${what}\n\nProceed?`;
    if (!confirm(msg)) return;
    busy = true;
    try {
      const res = await chrome.runtime.sendMessage({
        type: 'rbackup:start',
        mode: selDelete ? 'retire' : 'backup',
        stream: !selDelete,   // backups stream to a download; retire keeps the OPFS file it verifies
        tsFrom: selFrom || null,
        tsTo: selTo || null,
        apps: selApps.size ? [...selApps] : null,
        origins: selOrigins.size ? [...selOrigins] : null,
      });
      if (res?.error) throw new Error(res.error);
      jobLog = [`${new Date().toLocaleTimeString()} — job #${res.jobId} (${selDelete ? 'RETIRE' : 'backup'}) started`, ...jobLog].slice(0, 12);
      await loadJobs();
    } catch (e) { err = String(e.message || e); } finally { busy = false; }
  }

  // ---- RESTORE ----
  // A backup you cannot restore is not a backup. This lists the export files that actually exist in
  // OPFS and re-imports one. Import is idempotent (ON CONFLICT DO NOTHING), so re-running is safe.
  //
  // `asPeer` is the identity question: OUR OWN backup keeps its original r.id, because 34 views join
  // on it as req_id and a re-numbered row would silently break them. A PEER's rows must NOT reuse
  // those ids (every install's r starts at 1), so they get fresh local ids and keep their true
  // identity in (origin, src_id).
  let backups = $state([]);
  let restoreAsPeer = $state('');

  async function loadBackups() {
    try {
      const r = await chrome.runtime.sendMessage({ type: 'rbackup:list' });
      if (r?.error) throw new Error(r.error);
      backups = r?.files || [];
    } catch (e) { /* older worker — leave the list empty */ }
  }

  async function restoreFile(name) {
    const peer = restoreAsPeer.trim();
    const msg = peer
      ? `Import ${name} as PEER "${peer}"?\n\nRows get fresh local ids; their original ids are kept in src_id. Existing rows are never overwritten.`
      : `Restore ${name} into r?\n\nRows keep their ORIGINAL ids (so existing views still resolve). Rows already present are skipped — nothing is overwritten.`;
    if (!confirm(msg)) return;
    busy = true;
    try {
      const res = await chrome.runtime.sendMessage({
        type: 'rbackup:import', file: name, asOrigin: peer || null,
      });
      if (res?.error) throw new Error(res.error);
      jobLog = [`${new Date().toLocaleTimeString()} — restore of ${name} started${peer ? ` as peer ${peer}` : ''}`, ...jobLog].slice(0, 12);
    } catch (e) { err = String(e.message || e); } finally { busy = false; }
  }

  // Fold the raw rows into stacked series per bucket, honouring the group toggles.
  const chart = $derived.by(() => {
    const keyOf = (r) => {
      const parts = [];
      if (groupApp) parts.push(r.app);
      if (groupOrigin) parts.push(r.origin);
      return parts.length ? parts.join(' · ') : 'all';
    };
    const buckets = new Map();
    const series = new Set();
    for (const r of rows) {
      const k = keyOf(r);
      series.add(k);
      if (!buckets.has(r.bucket)) buckets.set(r.bucket, new Map());
      const b = buckets.get(r.bucket);
      b.set(k, (b.get(k) || 0) + Number(metric === 'bytes' ? r.bytes : r.n) || 0);
    }
    const keys = [...series].sort();
    // Descending: the query already returns newest-first, and this must not undo it.
    const list = [...buckets.entries()].sort((a, b) => a[0] < b[0] ? 1 : -1)
      .map(([bucket, m]) => ({ bucket, parts: keys.map(k => m.get(k) || 0), total: [...m.values()].reduce((a, b) => a + b, 0) }));
    const max = Math.max(1, ...list.map(x => x.total));
    return { keys, list, max };
  });

  // ALL-TIME TOTALS, expressed in the SAME series order as the chart so the stacked segments and
  // legend colours line up exactly. Computed from the ~90 rollup rows already in memory — no query.
  const totals = $derived.by(() => {
    const keyOf = (r) => {
      const parts = [];
      if (groupApp) parts.push(r.app);
      if (groupOrigin) parts.push(r.origin);
      return parts.length ? parts.join(' · ') : 'all';
    };
    const m = new Map();
    for (const r of rows) {
      const k = keyOf(r);
      m.set(k, (m.get(k) || 0) + (Number(metric === 'bytes' ? r.bytes : r.n) || 0));
    }
    const parts = chart.keys.map(k => m.get(k) || 0);
    return { parts, grand: parts.reduce((a, b) => a + b, 0) };
  });

  const fmt = (v) => metric === 'bytes'
    ? (v > 1e9 ? (v / 1e9).toFixed(1) + ' GB' : v > 1e6 ? (v / 1e6).toFixed(0) + ' MB' : (v / 1e3).toFixed(0) + ' KB')
    : v.toLocaleString();

  $effect(() => { checkCols(); loadHistogram(); loadJobs(); loadBackups(); });
  // Poll the ledger while a job is live so the screen shows real progress, not a spinner.
  $effect(() => {
    const live = jobs.some(j => ['pending','writing','verifying','deleting'].includes(j.status));
    if (!live) return;
    const t = setInterval(loadJobs, 4000);
    return () => clearInterval(t);
  });
</script>

<div class="retire">
  {#if err}<div class="err">{err}</div>{/if}

  {#if hasCols === false}
    <div class="warn">This database does not have the <code>app</code> / <code>origin</code> /
      <code>src_id</code> columns yet (schema v23). Reload the extension to apply the migration.</div>
  {/if}

  <!-- ATTRIBUTION STATUS. The histogram is only as complete as the backfill, so say so plainly
       rather than rendering a chart that silently under-counts. -->
  {#if backfill}
    <section class="bf">
      <h3>Attribution</h3>
      {#if backfill.remaining === 0}
        <p class="ok">All {backfill.total.toLocaleString()} rows attributed.</p>
      {:else}
        <p class="muted">
          <b>{backfill.remaining.toLocaleString()}</b> of {backfill.total.toLocaleString()} rows are
          not yet attributed to an app — the breakdown below covers only the attributed ones.
        </p>
        <p class="note">
          Run in bounded chunks, under observation. The equivalent <code>r.op</code> backfill was left
          on an alarm and starved capture for hours; that is why this has no alarm and no
          "run to completion" button.
        </p>
        <button disabled={busy} onclick={runBackfillChunk}>
          {busy ? 'Running…' : 'Run one chunk (~15s)'}
        </button>
      {/if}
      {#each jobLog as l}<div class="logline">{l}</div>{/each}
    </section>
  {/if}

  <section>
    <h3>Volume in <code>r</code>
      <span class="sub">full history{#if span} · {span}{/if}</span>
    </h3>

    <div class="controls">
      <label><input type="radio" bind:group={metric} value="bytes" /> size</label>
      <label><input type="radio" bind:group={metric} value="count" /> count</label>
      <span class="sep">|</span>
      <label><input type="checkbox" bind:checked={groupApp} /> by app</label>
      <label><input type="checkbox" bind:checked={groupOrigin} /> by origin</label>
      <button onclick={loadHistogram} disabled={loading}>{loading ? 'Loading…' : 'Refresh'}</button>
    </div>

    {#if !chart.list.length}
      <p class="muted">No data.</p>
    {:else}
      {#if unsized > 0 && metric === 'bytes'}
        <p class="note">{unsized.toLocaleString()} rows in this sample have no recorded size yet
          (captured before v24) and contribute 0 to the byte totals. Run the attribution backfill
          above to fill them in.</p>
      {/if}
      <div class="legend">
        {#each chart.keys as k, i}<span class="sw" style="background:{['#0b57d0','#e8710a','#1e7b34','#a12622','#6b3fa0','#00838f'][i % 6]}"></span>{k}{/each}
      </div>
      <div class="bars">
        <!-- TOTALS AS THE FIRST BAR — same stacked format as every other row, not a separate list.
             Scaled to itself (it is by definition the largest), so the daily bars keep their own
             scale below and stay comparable with each other. -->
        <div class="row total">
          <span class="lbl">ALL TIME</span>
          <span class="bar">
            {#each totals.parts as p, i}
              {#if p > 0}
                <span class="seg" title="{chart.keys[i]}: {fmt(p)} ({totals.grand ? (p / totals.grand * 100).toFixed(1) : 0}%)"
                  style="width:{(p / (totals.grand || 1)) * 100}%;background:{['#0b57d0','#e8710a','#1e7b34','#a12622','#6b3fa0','#00838f'][i % 6]}"></span>
              {/if}
            {/each}
          </span>
          <span class="val">{fmt(totals.grand)}</span>
        </div>
        {#each chart.list as b (b.bucket)}
          <div class="row">
            <span class="lbl">{b.bucket}</span>
            <span class="bar">
              {#each b.parts as p, i}
                {#if p > 0}
                  <span class="seg" title="{chart.keys[i]}: {fmt(p)}"
                    style="width:{(p / chart.max) * 100}%;background:{['#0b57d0','#e8710a','#1e7b34','#a12622','#6b3fa0','#00838f'][i % 6]}"></span>
                {/if}
              {/each}
            </span>
            <span class="val">{fmt(b.total)}</span>
          </div>
        {/each}
      </div>

    {/if}
  </section>

  <!-- ROLLUP PROGRESS — the live counter that was missing. A bare "Loading…" could not distinguish
       "slow" from "wedged"; this shows exactly how far behind the aggregate is. -->
  {#if rollup}
    <section class="bf">
      <h3>Volume rollup</h3>
      {#if rollup.behind === 0}
        <p class="ok">Up to date (watermark {rollup.wm.toLocaleString()}).</p>
      {:else}
        <p class="muted"><b>{rollup.behind.toLocaleString()}</b> rows not yet folded in
          (watermark {rollup.wm.toLocaleString()} of {rollup.maxId.toLocaleString()}) — the chart
          below excludes them.</p>
        <button disabled={busy} onclick={runRollup}>{busy ? 'Folding…' : 'Fold one pass (~10s)'}</button>
      {/if}
      {#each jobLog as l}<div class="logline">{l}</div>{/each}
    </section>
  {/if}

  <section class="soon">
    <h3>HTTP log backup / retire</h3>
    <div class="sel">
      <div class="selrow">
        <label>From <input type="date" bind:value={selFrom} min={allDays[0]} max={allDays[allDays.length-1]} /></label>
        <label>To <input type="date" bind:value={selTo} min={allDays[0]} max={allDays[allDays.length-1]} /></label>
        <button class="lnk" onclick={() => { selFrom = ''; selTo = ''; }}>all dates</button>
      </div>

      <div class="selrow">
        <span class="sl">Apps</span>
        {#each allApps as a}
          <label class="chip" class:on={selApps.has(a)}>
            <input type="checkbox" checked={selApps.has(a)} onchange={() => selApps = toggleIn(selApps, a)} />{a}
          </label>
        {/each}
        {#if selApps.size}<button class="lnk" onclick={() => selApps = new Set()}>all</button>{/if}
      </div>

      <div class="selrow">
        <span class="sl">Peers</span>
        {#each allOrigins as o}
          <label class="chip" class:on={selOrigins.has(o)}>
            <input type="checkbox" checked={selOrigins.has(o)} onchange={() => selOrigins = toggleIn(selOrigins, o)} />{o}
          </label>
        {/each}
        {#if selOrigins.size}<button class="lnk" onclick={() => selOrigins = new Set()}>all</button>{/if}
      </div>

      <div class="selrow est">
        <b>{estimate.n.toLocaleString()}</b> rows ·
        <b>{(estimate.bytes / 1e9).toFixed(2)} GB</b> raw ·
        {estimate.days} day(s)
      </div>

      <div class="selrow">
        <!-- THE DELETE CHOICE. Off = backup (rows kept). On = retire (export, verify, THEN delete). -->
        <label class="danger" class:armed={selDelete}>
          <input type="checkbox" bind:checked={selDelete} />
          <b>Delete rows after a verified export</b> (retire — irreversible)
        </label>
      </div>

      <button class="go" class:danger={selDelete} disabled={busy || !estimate.n} onclick={startJob}>
        {busy ? 'Starting…' : selDelete ? 'Export, verify, then DELETE' : 'Back up (no delete)'}
      </button>
    </div>

    <!-- RESTORE. Lists the export files that actually exist in OPFS, so restoring never means
         guessing a filename. -->
    <div class="sel">
      <div class="selrow"><span class="sl">Restore</span>
        <span class="muted">import a backup back into <code>r</code> — never overwrites existing rows</span>
        <button class="lnk" onclick={loadBackups}>refresh</button>
      </div>
      {#if !backups.length}
        <p class="muted">No backup files found in OPFS.</p>
      {:else}
        <div class="selrow">
          <label>as peer <input class="peer" placeholder="(blank = our own backup)" bind:value={restoreAsPeer} /></label>
          <span class="muted">blank keeps original ids; a peer name assigns fresh local ids and keeps theirs in <code>src_id</code></span>
        </div>
        {#each backups as b (b.name)}
          <div class="selrow">
            <span class="mono">{b.name}</span>
            <span class="dim">{b.size > 1e9 ? (b.size/1e9).toFixed(1)+' GB' : (b.size/1e6).toFixed(0)+' MB'}</span>
            <button disabled={busy} onclick={() => restoreFile(b.name)}>Restore</button>
          </div>
        {/each}
      {/if}
    </div>

    {#if dlJob}
      <p class="note">Streaming job #{dlJob} to a download — {(dlBytes / 1e6).toFixed(1)} MB received so far.
        Keep this tab open until it saves.</p>
    {/if}

    {#if jobs.length}
      <table class="jobs">
        <thead><tr><th>#</th><th>Mode</th><th>Selection</th><th>Status</th><th>Progress</th><th class="c">Rows</th><th class="c">Size</th></tr></thead>
        <tbody>
          {#each jobs as j (j.id)}
            <tr>
              <td>{j.id}</td>
              <td><span class="lvl {j.mode === 'retire' ? 'error' : ''}">{j.mode}</span></td>
              <!-- THE FULL SELECTION. A ledger that hides WHAT a job selected is useless for auditing
                   a delete after the fact — which is the only reason this table exists. -->
              <td class="sel-cell">
                <div>{j.ts_from || 'start'} → {j.ts_to || 'now'}</div>
                <div class="dim">apps: {j.apps ? JSON.parse(j.apps).join(', ') : 'all'}</div>
                <div class="dim">peers: {j.origins ? JSON.parse(j.origins).join(', ') : 'all'}</div>
                <div class="dim">ids {j.id_from}–{j.id_to}</div>
              </td>
              <td><span class="lvl {j.status === 'error' ? 'error' : j.status === 'done' ? '' : 'warn'}">{j.status}</span></td>
              <td class="msg">{j.error || j.phase_detail || ''}</td>
              <td class="c">est {(j.est_rows || 0).toLocaleString()}<br/>
                  wrote {(j.rows_written || 0).toLocaleString()}<br/>
                  <span class="dim">✓{(j.rows_verified || 0).toLocaleString()}</span>
                  {#if j.rows_deleted}<br/><span class="del">−{(j.rows_deleted || 0).toLocaleString()}</span>{/if}</td>
              <td class="c">{j.export_bytes ? (j.export_bytes/1e9 > 1 ? (j.export_bytes/1e9).toFixed(1)+' GB' : (j.export_bytes/1e6).toFixed(0)+' MB') : '–'}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    {/if}
    <p class="note">Two separate operations, deliberately:
      <b>Back up</b> — dump the selected range/app/peer to a verified file and <i>keep every row</i>.
      Safe, repeatable, no data leaves <code>r</code>.
      <b>Retire</b> — the same dump, verified, <i>then</i> delete the rows. Irreversible, and
      <code>r</code> is the source of truth, so it stays gated on explicit approval.
      Backup must ship first and work on its own; retire is backup plus a delete step that cannot run
      unless the export verified.</p>
  </section>
</div>

<style>
  .peer { font-size: 12px; padding: 2px 6px; border: 1px solid #ccc; border-radius: 4px; min-width: 190px; }

  .sel { border: 1px solid #e2e8ee; border-radius: 5px; padding: 10px; margin: 8px 0; }
  .selrow { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 7px; font-size: 12px; }
  .sl { width: 44px; color: #6b7a88; }
  .chip { border: 1px solid #d7e0e8; border-radius: 12px; padding: 2px 9px; cursor: pointer; display: inline-flex; align-items: center; gap: 5px; }
  .chip.on { background: #e8f0fe; border-color: #0b57d0; color: #0b57d0; }
  .est { font-size: 13px; padding-top: 4px; border-top: 1px dashed #e2e8ee; }
  .lnk { background: none; border: 0; color: #0b57d0; cursor: pointer; font-size: 11px; padding: 0 4px; }
  .danger { color: #a12622; }
  .danger.armed { font-weight: 600; }
  button.go { padding: 6px 14px; font-size: 13px; }
  button.go.danger { background: #a12622; color: #fff; border-color: #a12622; }
  .sel-cell { font-size: 10px; line-height: 1.35; }
  .del { color: #a12622; font-weight: 600; }

  table.jobs { width: 100%; border-collapse: collapse; font-size: 11px; margin-top: 8px; }
  table.jobs th, table.jobs td { text-align: left; padding: 3px 6px; border-bottom: 1px solid #eef2f6; }
  table.jobs th.c, table.jobs td.c { text-align: center; }

  .row.total { font-weight: 600; padding-bottom: 5px; margin-bottom: 4px; border-bottom: 1px solid #e2e8ee; }
  .row.total .bar { height: 18px; }
  @media (prefers-color-scheme: dark) {
    .row.total { border-bottom-color: #2b3844; }
  }

  .retire { display: flex; flex-direction: column; gap: 16px; }
  h3 { font-size: 13px; margin: 0 0 6px; }
  .sub { font-weight: 400; color: #6b7a88; font-size: 11px; margin-left: 6px; }
  .muted { color: #6b7a88; font-size: 12px; margin: 4px 0; }
  .note { color: #8a5a00; background: #fff4e0; padding: 5px 8px; border-radius: 4px; font-size: 11px; }
  .ok { color: #1e7b34; font-size: 12px; }
  .err { background: #fdecec; color: #a12622; padding: 6px 10px; border-radius: 4px; font-size: 12px; }
  .warn { background: #fff4e0; color: #8a5a00; padding: 6px 10px; border-radius: 4px; font-size: 12px; }
  .controls { display: flex; align-items: center; gap: 10px; font-size: 12px; margin-bottom: 8px; flex-wrap: wrap; }
  .sep { color: #ccc; }
  .bars { display: flex; flex-direction: column; gap: 3px; }
  .row { display: flex; align-items: center; gap: 8px; font-size: 11px; }
  .lbl { width: 84px; color: #6b7a88; font-variant-numeric: tabular-nums; }
  .bar { flex: 1; display: flex; height: 14px; background: #f2f5f8; border-radius: 2px; overflow: hidden; }
  .seg { height: 100%; }
  .val { width: 72px; text-align: right; font-variant-numeric: tabular-nums; }
  .legend { display: flex; gap: 12px; align-items: center; font-size: 11px; color: #5b6b7a; margin-bottom: 8px; flex-wrap: wrap; }
  .sw { display: inline-block; width: 9px; height: 9px; border-radius: 2px; margin-right: 4px; }
  .logline { font-family: ui-monospace, monospace; font-size: 11px; color: #5b6b7a; }
  button { padding: 4px 10px; font-size: 12px; border: 1px solid #ccc; border-radius: 4px; background: #fff; cursor: pointer; }
  .soon { opacity: 0.75; }
  @media (prefers-color-scheme: dark) {
    .muted, .legend, .lbl, .logline { color: #93a4b4; }
    .bar { background: #1b2733; }
    button { background: #1b2733; border-color: #2b3844; color: #e6eef6; }
  }
</style>
