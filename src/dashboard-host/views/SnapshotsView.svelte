<script>
  import { onMount } from 'svelte';
  import { query as dbQuery, exec as dbExec } from '../../db/api.js';
  import { snapDump, snapDumpPreview, snapAnalyze, snapIngest, snapIngestStream, snapDumpHistogram, writeSnapTransferInput, readSnapTransferOutputs, seedCreate, seedDelete, seedList, snapTablesByApp, snapRun, snapHistory } from '../../db/api.js';
  import { getHashParams, updateHashParams } from '../lib/hashstate.js';
  import * as p2p from '../lib/p2p.js';
  import SeedHistogram from '../lib/SeedHistogram.svelte';
  import LogPanel from '../lib/LogPanel.svelte';

  // scope: 'engine' → ALL enabled apps' snapshot tables; a tablePrefix string → only that
  // app's tables. Table list is manifest-driven (snap:tables), NOT hardcoded.
  // only: the sub-tabs this mount shows (#431 step 1: the shell's Data tab shows snapshot/dump/analyze/ingest, its P2P
  // tab shows network). null = all five, as before.
  let { scope = 'engine', only = null } = $props();

  // Humanize a table name into a label (strip prefix + _all_snapshot, title-case).
  function labelFor(name) {
    return name.replace(/_all_snapshot$/, '').replace(/^[a-z0-9]+_/, '')
      .split('_').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  }

  let TABLES = $state([]);          // [{key, label, app}] — from snap:tables at mount
  let TABLE_LABELS = $state({});
  let tableApp = $state({});        // table name → owning app slug (for grouping peer seeds)
  // In ENGINE scope we group tables by owning app (a label appears before each app's
  // first table). In an app scope (a prefix) only that app's tables show, ungrouped.
  const groupedByApp = $derived(scope === 'engine');
  async function loadTables() {
    let byApp = [];
    try { byApp = await snapTablesByApp(); } catch {}
    if (scope && scope !== 'engine') byApp = byApp.filter(g => g.prefix === scope);
    // Flatten to [{key, label, app}], apps sorted, tables sorted within app → contiguous groups.
    const flat = [];
    for (const g of byApp.sort((a, b) => (a.app || '').localeCompare(b.app || ''))) {
      for (const name of (g.tables || []).slice().sort()) flat.push({ key: name, label: labelFor(name), app: g.app });
    }
    TABLES = flat;
    TABLE_LABELS = Object.fromEntries(TABLES.map(t => [t.key, t.label]));
    tableApp = Object.fromEntries(flat.map(t => [t.key, t.app]));
    for (const t of TABLES) {
      // Default OFF — the user must explicitly select which tables to dump. Never dump-all by
      // default (a stray "Dump" could otherwise pull every table, e.g. multi-GB yad2 snapshots).
      if (!(t.key in dumpModes)) dumpModes[t.key] = 'off';
      if (!(t.key in dumpSince)) dumpSince[t.key] = '';
      if (!(t.key in seedSettings)) seedSettings[t.key] = { flavor: 'ids', from: '', to: '' };
    }
  }
  // Is this table the FIRST of its app in TABLES? (render an app header before it.)
  function firstOfApp(t, i) { return groupedByApp && (i === 0 || TABLES[i - 1].app !== t.app); }
  onMount(() => { loadTables().then(loadExportWatermarks); loadSnapHistory(); });

  // INCREMENTAL EXPORT watermarks (2026-10-16): _meta 'snap_export_wm:<table>' = the toRowid of the last
  // incremental (or full) export made from THIS UI. Prefills the 'since rowid' box; saved after a successful
  // export. The nightly backup keeps its OWN chain on disk (a DB wipe must not lose it) — both use the same
  // snap:dump sinceRowid path, so the backup exercises this export every night.
  async function loadExportWatermarks() {
    try {
      const rows = await dbQuery(`SELECT key, value FROM _meta WHERE key LIKE 'snap_export_wm:%'`);
      for (const r of rows || []) {
        const t = String(r.key).slice('snap_export_wm:'.length);
        if (t in dumpSince && dumpSince[t] === '') dumpSince[t] = String(r.value);
      }
    } catch {}
  }

  // Sub-tab: snapshot | dump | analyze | ingest | network
  const SUB_TABS = ['snapshot', 'dump', 'analyze', 'ingest', 'network'];
  const shown = (only && only.length) ? SUB_TABS.filter((t) => only.includes(t)) : SUB_TABS;
  const stabFromHash = getHashParams().get('stab') || 'network';
  let subTab = $state(shown.includes(stabFromHash) ? stabFromHash : shown[0]);
  $effect(() => {
    updateHashParams({ stab: subTab === 'network' || shown.length === 1 ? null : subTab });
  });

  // ---- Snapshot run state (the "Snapshot" tab) ----
  let snapRunning = $state(false);
  let snapLive = $state([]);           // live per-table progress rows during a run
  let snapLiveMat = $state([]);        // live matview progress
  let snapRunSummary = $state(null);   // { totalInserted, durationMs } after a run
  let snapRunError = $state(null);
  let snapRuns = $state([]);           // history rows (snapshot_run_history)
  let snapExpanded = $state({});       // runId → show per-table detail

  async function loadSnapHistory() {
    try { snapRuns = await snapHistory(50); } catch (e) { /* history unavailable */ }
  }

  async function handleRunSnapshot() {
    if (snapRunning) return;
    snapRunning = true; snapLive = []; snapLiveMat = []; snapRunSummary = null; snapRunError = null;
    try {
      const res = await snapRun('manual');
      if (res?.skipped) { snapRunError = `skipped: ${res.skipped}`; }
      else { snapRunSummary = { totalInserted: res.totalInserted || 0, durationMs: res.durationMs || 0, tables: res.tables || [], materialized: res.materialized || [] }; }
      await loadSnapHistory();
    } catch (e) { snapRunError = e.message; }
    finally { snapRunning = false; }
  }

  // Live per-table progress from snap:run-progress broadcasts.
  function onSnapRunProgress(msg) {
    if (msg?.type !== 'snap:run-progress') return;
    if (msg.phase === 'snapshot') {
      snapLive = [...snapLive.filter(r => r.table !== msg.table), { table: msg.table, inserted: msg.inserted }];
    } else if (msg.phase === 'materialized') {
      snapLiveMat = [...snapLiveMat.filter(r => r.target !== msg.target), { target: msg.target, refreshed: msg.refreshed }];
    }
  }

  function fmtDur(ms) { return ms == null ? '—' : (ms < 1000 ? ms + 'ms' : (ms / 1000).toFixed(1) + 's'); }

  // ---- Dump state ----
  // Per-table mode: 'off' | 'all' | 'first' | 'last'
  let dumpModes = $state({});   // {tableKey: 'off'|'all'|'incr'|'first'|'last'} — filled by loadTables()
  let dumpSince = $state({});   // {tableKey: rowid string} — the 'incr' mode's starting rowid (exclusive)
  let dumpFrom = $state('');
  let dumpTo = $state('');
  let dumping = $state(false);
  let dumpLog = $state([]);
  let dumpHistograms = $state({}); // { tableName: { histRange, hist, totalFirst, totalUpdate } }
  let dumpPreview = $state({}); // { tableName: { count, minTs, maxTs, idsFile, dataFile } }
  let dumpPreviewLoading = $state(false);
  let _previewTimer = null;

  // Reactively fetch dump preview when modes/time range change
  $effect(() => {
    // Track dependencies
    const modes = { ...dumpModes };
    const from = dumpFrom;
    const to = dumpTo;

    // Debounce: wait 300ms after last change
    if (_previewTimer) clearTimeout(_previewTimer);
    _previewTimer = setTimeout(() => {
      const tables = TABLES
        .filter(t => modes[t.key] !== 'off')
        .map(t => dumpSpec(t.key, modes[t.key]));
      if (tables.length === 0) { dumpPreview = {}; return; }

      const timeRange = {};
      if (from) timeRange.from = new Date(from).toISOString();
      if (to) timeRange.to = new Date(to).toISOString();
      const tr = Object.keys(timeRange).length ? timeRange : null;

      dumpPreviewLoading = true;
      snapDumpPreview(tables, tr)
        .then(result => { dumpPreview = result; })
        .catch(() => { dumpPreview = {}; })
        .finally(() => { dumpPreviewLoading = false; });
    }, 300);
  });

  // ---- Analyze state ----
  let analyzeFiles = $state([]);
  let analyzing = $state(false);
  let analyzeLog = $state([]);
  let analyzeTableResults = $state({}); // { tableName: stats } — populated incrementally
  let analyzeSummary = $state(null); // { totalFileRows, breakdown }
  let analyzeError = $state('');

  // ---- Ingest state ----
  let ingestFiles = $state([]);
  let ingesting = $state(false);
  let ingestOpts = $state({ includeOlder: false, includeSame: false });
  let ingestLog = $state([]);
  let ingestResult = $state(null);

  // ---- Progress listener ----
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === 'snap:run-progress') { onSnapRunProgress(msg); return; }
    if (msg.type !== 'snap:progress') return;

    if (msg.op === 'dump') {
      let line;
      if (msg.phase === 'query') {
        line = `[${shortName(msg.table)}] ${msg.rows}/${msg.totalRows} rows queried`;
      } else if (msg.phase === 'compress-ids') {
        line = `[${shortName(msg.table)}] compressing ids...`;
      } else if (msg.phase === 'compress-data') {
        line = `[${shortName(msg.table)}] compressing data...`;
      } else if (msg.phase === 'done') {
        line = `[${shortName(msg.table)}] done (${msg.rows} rows)`;
      }
      if (line) {
        if (msg.phase === 'query' && dumpLog.length > 0 && dumpLog[dumpLog.length - 1].startsWith(`[${shortName(msg.table)}]`) && dumpLog[dumpLog.length - 1].includes('queried')) {
          dumpLog = [...dumpLog.slice(0, -1), line];
        } else {
          dumpLog = [...dumpLog, line];
        }
      }
    } else if (msg.op === 'analyze') {
      let line;
      if (msg.phase === 'read') {
        line = `Reading ${stripPrefix(msg.file)}...`;
      } else if (msg.phase === 'decompress') {
        line = `Decompressing ${stripPrefix(msg.file)}...`;
      } else if (msg.phase === 'parsed') {
        line = `Parsed ${stripPrefix(msg.file)} — ${msg.totalFileRows.toLocaleString()} rows so far`;
      } else if (msg.phase === 'compare') {
        line = `[${shortName(msg.table)}] comparing ${msg.compared.toLocaleString()}/${msg.tableTotal.toLocaleString()}`;
        // Replace last line if same table comparison progress
        if (analyzeLog.length > 0 && analyzeLog[analyzeLog.length - 1].startsWith(`[${shortName(msg.table)}] comparing`)) {
          analyzeLog = [...analyzeLog.slice(0, -1), line];
          return;
        }
      } else if (msg.phase === 'table-done') {
        line = `[${shortName(msg.table)}] comparison done`;
        analyzeTableResults = { ...analyzeTableResults, [msg.table]: msg.result };
      } else if (msg.phase === 'done') {
        line = 'Analysis complete.';
      }
      if (line) {
        analyzeLog = [...analyzeLog, line];
      }
    } else if (msg.op === 'ingest') {
      const label = shortName(msg.table);
      const line = `[${label}] ${msg.processed}/${msg.total} — ${msg.inserted} inserted, ${msg.skipped} skipped`;
      const prefix = `[${label}] `;
      if (ingestLog.length > 0 && ingestLog[ingestLog.length - 1].startsWith(prefix)) {
        ingestLog = [...ingestLog.slice(0, -1), line];
      } else {
        ingestLog = [...ingestLog, line];
      }
    }
  });

  function shortName(table) {
    return TABLE_LABELS[table] || table.replace(/_all_snapshot$/, '').replace(/_/g, ' ');
  }

  /** Strip the "analyze-N-" or "ingest-N-" OPFS prefix from a filename */
  function stripPrefix(name) {
    return name.replace(/^(analyze|ingest)-\d+-/, '');
  }

  function fmtBytes(b) {
    if (b < 1024) return b + ' B';
    if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
    if (b < 1024 * 1024 * 1024) return (b / (1024 * 1024)).toFixed(1) + ' MB';
    return (b / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
  }

  function fmtDate(ts) {
    if (!ts) return '—';
    return new Date(ts).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
  }

  function fmtDateShort(ts) {
    return new Date(ts).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' });
  }

  function fmtAgo(ts) {
    if (!ts) return '—';
    const sec = Math.round((Date.now() - new Date(ts).getTime()) / 1000);
    if (sec < 10) return 'just now';
    if (sec < 60) return sec + 's ago';
    if (sec < 3600) return Math.floor(sec / 60) + 'm ago';
    if (sec < 86400) return Math.floor(sec / 3600) + 'h ago';
    return Math.floor(sec / 86400) + 'd ago';
  }

  // ---- Dump histogram drawing ----
  const DUMP_COLORS = { first: '#1a73e8', update: '#a8c7fa' };

  function drawDumpHist(canvas, data) {
    if (!canvas || !data?.histRange) return;
    const hist = data.hist;
    if (!hist || hist.length === 0) return;

    const dpr = window.devicePixelRatio || 1;
    const cssW = canvas.clientWidth;
    const cssH = canvas.clientHeight;
    canvas.width = cssW * dpr;
    canvas.height = cssH * dpr;
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);

    const numBins = hist.length;
    const barW = cssW / numBins;
    let maxVal = 0;
    for (const b of hist) {
      const t = b.first + b.update;
      if (t > maxVal) maxVal = t;
    }
    if (maxVal === 0) return;

    for (let i = 0; i < numBins; i++) {
      const b = hist[i];
      const total = b.first + b.update;
      if (total === 0) continue;
      const x = i * barW;
      // Updates (lighter) on bottom, first appearances (solid) on top
      const totalH = (total / maxVal) * (cssH - 2);
      const firstH = (b.first / maxVal) * (cssH - 2);
      // Draw update portion
      if (b.update > 0) {
        ctx.fillStyle = DUMP_COLORS.update;
        ctx.fillRect(x, cssH - 1 - totalH, Math.max(barW, 0.5), totalH - firstH);
      }
      // Draw first-appearance portion on top
      if (b.first > 0) {
        ctx.fillStyle = DUMP_COLORS.first;
        ctx.fillRect(x, cssH - 1 - firstH, Math.max(barW, 0.5), firstH);
      }
    }

    // Store for tooltip
    canvas.__dh = { histRange: data.histRange, numBins, barW, hist };
  }

  function dumpHistTooltip(e, canvas) {
    const dh = canvas?.__dh;
    if (!dh) return null;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const idx = Math.floor(x / dh.barW);
    if (idx < 0 || idx >= dh.numBins) return null;

    const binWidthMs = (dh.histRange[1] - dh.histRange[0]) / dh.numBins;
    const binStart = dh.histRange[0] + idx * binWidthMs;
    const b = dh.hist[idx];

    const label = binWidthMs >= 86400000
      ? fmtDateShort(binStart)
      : fmtDateShort(binStart) + ' ' + new Date(binStart).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

    const parts = [label];
    if (b.first) parts.push(`${b.first} first`);
    if (b.update) parts.push(`${b.update} updates`);
    return { text: parts.join(' | '), x: e.clientX, y: e.clientY };
  }

  function onDumpCanvasMove(e) {
    tooltip = dumpHistTooltip(e, e.currentTarget);
  }

  function initDumpHist(canvas, data) {
    drawDumpHist(canvas, data);
    const ro = new ResizeObserver(() => drawDumpHist(canvas, canvas.__dh ? { histRange: canvas.__dh.histRange, hist: canvas.__dh.hist } : data));
    ro.observe(canvas);
    return {
      update(newData) { drawDumpHist(canvas, newData); },
      destroy() { ro.disconnect(); },
    };
  }

  // ---- Timeline chart colors (match CSS) ----
  const TYPE_COLORS = {
    new:    '#1a73e8',
    newer:  '#0d904f',
    older:  '#c26400',
    same:   '#999',
    middle: '#8b5cf6',
  };
  const LOCAL_COLOR = '#d0d7de';

  /**
   * Draw a stacked intensity timeline on a canvas.
   * fileHist and localHist are pre-bucketed arrays from the worker (500 bins).
   */
  function drawTimeline(canvas, stats) {
    if (!canvas || !stats?.histRange) return;
    const hasFile = !!stats.fileHist;
    const hasLocal = !!stats.localHist;
    if (!hasFile && !hasLocal) return;

    const dpr = window.devicePixelRatio || 1;
    const cssW = canvas.clientWidth;
    const cssH = canvas.clientHeight;
    canvas.width = cssW * dpr;
    canvas.height = cssH * dpr;
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);

    const [rangeMin, rangeMax] = stats.histRange;
    const numBins = stats.numBuckets || (hasFile ? stats.fileHist.length : stats.localHist.length);
    const binWidthMs = (rangeMax - rangeMin) / numBins;
    const fileBins = stats.fileHist;
    const localBins = stats.localHist;
    const barW = cssW / numBins;

    // Layout: local-only uses full height, comparison splits 50/50
    const fileH = hasFile ? Math.floor(cssH * 0.5) : 0;
    const localH = cssH - fileH;

    if (hasFile) {
      // Find max for scaling
      let fileMax = 0;
      for (const b of fileBins) {
        const total = b.new + b.newer + b.older + b.same + b.middle;
        if (total > fileMax) fileMax = total;
      }

      // Draw file histogram (stacked, grows upward from divider)
      const types = ['new', 'newer', 'older', 'same', 'middle'];
      for (let i = 0; i < numBins; i++) {
        const b = fileBins[i];
        const total = b.new + b.newer + b.older + b.same + b.middle;
        if (total === 0) continue;
        const x = i * barW;
        let yOff = 0;
        for (const t of types) {
          if (!b[t]) continue;
          const h = fileMax > 0 ? (b[t] / fileMax) * (fileH - 2) : 0;
          ctx.fillStyle = TYPE_COLORS[t];
          ctx.fillRect(x, fileH - 1 - yOff - h, Math.max(barW, 0.5), h);
          yOff += h;
        }
      }

      // Divider line
      ctx.strokeStyle = '#bbb';
      ctx.lineWidth = 0.5;
      ctx.beginPath();
      ctx.moveTo(0, fileH - 0.5);
      ctx.lineTo(cssW, fileH - 0.5);
      ctx.stroke();
    }

    // Draw local histogram
    if (hasLocal) {
      let localMax = 0;
      for (const c of localBins) {
        if (c > localMax) localMax = c;
      }
      for (let i = 0; i < numBins; i++) {
        const c = localBins[i];
        if (!c) continue;
        const x = i * barW;
        const h = localMax > 0 ? (c / localMax) * (localH - 2) : 0;
        ctx.fillStyle = LOCAL_COLOR;
        // Local-only: grow upward from bottom. Comparison: grow downward from divider.
        if (hasFile) {
          ctx.fillRect(x, fileH + 1, Math.max(barW, 0.5), h);
        } else {
          ctx.fillRect(x, cssH - 1 - h, Math.max(barW, 0.5), h);
        }
      }
    }

    // Store metadata on canvas for tooltip + resize redraw
    canvas.__tl = { rangeMin, binWidthMs, numBins, barW, fileH, fileBins, localBins, stats, localOnly: !hasFile };
  }

  function timelineTooltip(e, canvas) {
    const tl = canvas?.__tl;
    if (!tl) return null;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const idx = Math.floor(x / tl.barW);
    if (idx < 0 || idx >= tl.numBins) return null;

    const binStart = tl.rangeMin + idx * tl.binWidthMs;
    const binEnd = binStart + tl.binWidthMs;
    const fb = tl.fileBins ? tl.fileBins[idx] : null;
    const lc = tl.localBins ? tl.localBins[idx] || 0 : 0;

    // Show date or date+time depending on bin width
    const label = tl.binWidthMs >= 86400000
      ? fmtDateShort(binStart)
      : fmtDateShort(binStart) + ' ' + new Date(binStart).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
        + '–' + new Date(binEnd).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

    const parts = [label];
    if (fb) {
      const total = fb.new + fb.newer + fb.older + fb.same + fb.middle;
      if (total > 0) {
        const labels = [];
        if (fb.new) labels.push(`${fb.new} new`);
        if (fb.newer) labels.push(`${fb.newer} newer`);
        if (fb.older) labels.push(`${fb.older} older`);
        if (fb.same) labels.push(`${fb.same} same`);
        if (fb.middle) labels.push(`${fb.middle} mid`);
        parts.push('file: ' + labels.join(', '));
      }
    }
    if (lc) parts.push(`${tl.localOnly ? '' : 'local: '}${lc}`);
    return { text: parts.join(' | '), x: e.clientX, y: e.clientY };
  }

  // Tooltip state
  let tooltip = $state(null);

  function onCanvasMove(e) {
    const canvas = e.currentTarget;
    tooltip = timelineTooltip(e, canvas);
  }
  function onCanvasLeave() { tooltip = null; }

  // Svelte action: draw timeline when canvas mounts / stats update
  function initTimeline(canvas, stats) {
    drawTimeline(canvas, stats);
    // Handle resize
    const ro = new ResizeObserver(() => drawTimeline(canvas, canvas.__tl?.stats || stats));
    ro.observe(canvas);
    return {
      update(newStats) { drawTimeline(canvas, newStats); },
      destroy() { ro.disconnect(); },
    };
  }

  // UI mode -> snap:dump table spec. 'incr' is mode 'all' + sinceRowid (rows added after that rowid).
  function dumpSpec(table, mode) {
    if (mode !== 'incr') return { table, mode };
    const n = parseInt(String(dumpSince[table] || '0'), 10);
    return { table, mode: 'all', sinceRowid: Number.isFinite(n) && n > 0 ? n : 0 };
  }

  // ---- Dump handler ----
  async function handleDump() {
    const tables = TABLES
      .filter(t => dumpModes[t.key] !== 'off')
      .map(t => dumpSpec(t.key, dumpModes[t.key]));
    if (tables.length === 0) return;

    dumping = true;
    dumpLog = ['Starting dump...'];
    dumpHistograms = {};
    const timeRange = {};
    if (dumpFrom) timeRange.from = new Date(dumpFrom).toISOString();
    if (dumpTo) timeRange.to = new Date(dumpTo).toISOString();
    const tr = Object.keys(timeRange).length ? timeRange : null;

    try {
      const result = await snapDump(tables, tr);
      dumpLog = [...dumpLog, `Dump complete. ${result.files.length} files ready.`];

      // Download ONLY the files THIS dump produced (result.files) — NOT every file in the OPFS
      // snap-transfer dir. That dir also holds stale analyze-*/ingest-* leftovers from previous
      // operations (e.g. multi-GB yad2 files), and blindly reading it downloaded all of them even
      // when the user selected a single small table. Match this dump's output by exact filename.
      const wantNames = new Set((result.files || []).map(f => f.name));
      const outputs = (await readSnapTransferOutputs()).filter(f => wantNames.has(f.name));
      for (const f of outputs) {
        const url = URL.createObjectURL(f.blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = f.name;
        a.click();
        URL.revokeObjectURL(url);
        dumpLog = [...dumpLog, `Downloaded ${f.name} (${fmtBytes(f.size)})`];
      }

      // Record where each 'all'/'incr' export ended, so the next incremental continues from there.
      for (const r of result.ranges || []) {
        try {
          await dbExec(`INSERT INTO _meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
                       ['snap_export_wm:' + r.table, String(r.toRowid)]);
          dumpSince[r.table] = String(r.toRowid);
          dumpLog = [...dumpLog, `[${shortName(r.table)}] rows ${r.fromRowid + 1}..${r.toRowid} (${r.rows.toLocaleString()} rows) — next incremental starts after ${r.toRowid}`];
        } catch (e) { dumpLog = [...dumpLog, `[${shortName(r.table)}] could not save export watermark: ${e.message}`]; }
      }

      // Fetch histograms per dumped table
      dumpLog = [...dumpLog, 'Computing histograms...'];
      for (const t of tables) {
        try {
          if (t.sinceRowid != null) continue;   // histogram is time-based; not meaningful for a rowid range
          const h = await snapDumpHistogram(t.table, tr, t.mode);
          dumpHistograms = { ...dumpHistograms, [t.table]: h };
        } catch (e) {
          dumpLog = [...dumpLog, `[${shortName(t.table)}] histogram error: ${e.message}`];
        }
      }
    } catch (e) {
      dumpLog = [...dumpLog, `ERROR: ${e.message}`];
    } finally {
      dumping = false;
    }
  }

  // ---- Analyze handler ----
  function onAnalyzeFileChange(event) {
    const files = event.target.files;
    if (!files || files.length === 0) return;
    analyzeFiles = [...files];
    analyzeLog = [];
    analyzeTableResults = {};
    analyzeSummary = null;
    analyzeError = '';
  }

  async function handleAnalyze() {
    if (analyzeFiles.length === 0) return;
    analyzing = true;
    analyzeLog = ['Uploading files to OPFS...'];
    analyzeTableResults = {};
    analyzeSummary = null;
    analyzeError = '';
    try {
      const filenames = [];
      for (let i = 0; i < analyzeFiles.length; i++) {
        const f = analyzeFiles[i];
        const opfsName = `analyze-${i}-${f.name}`;
        await writeSnapTransferInput(opfsName, f, (p) => {
          const pct = ((p.written / p.total) * 100).toFixed(0);
          const line = `Uploading ${f.name} — ${fmtBytes(p.written)}/${fmtBytes(p.total)} (${pct}%)`;
          if (analyzeLog.length > 0 && analyzeLog[analyzeLog.length - 1].startsWith('Uploading ')) {
            analyzeLog = [...analyzeLog.slice(0, -1), line];
          } else {
            analyzeLog = [...analyzeLog, line];
          }
        });
        filenames.push(opfsName);
      }
      analyzeLog = [...analyzeLog, `${filenames.length} file(s) uploaded. Analyzing...`];
      const result = await snapAnalyze(filenames);
      analyzeSummary = { totalFileRows: result.totalFileRows, breakdown: result.breakdown };
      // Table results already populated incrementally via progress listener,
      // but ensure we have them all from the final result too
      analyzeTableResults = { ...analyzeTableResults, ...result.tables };
    } catch (e) {
      analyzeError = e.message;
      analyzeLog = [...analyzeLog, `ERROR: ${e.message}`];
    } finally {
      analyzing = false;
    }
  }

  async function handleAnalyzeLocal() {
    analyzing = true;
    analyzeLog = ['Analyzing local DB...'];
    analyzeTableResults = {};
    analyzeSummary = null;
    analyzeError = '';
    try {
      const result = await snapAnalyze([]);
      analyzeSummary = { totalFileRows: 0, breakdown: {}, localOnly: true };
      analyzeTableResults = { ...analyzeTableResults, ...result.tables };
    } catch (e) {
      analyzeError = e.message;
      analyzeLog = [...analyzeLog, `ERROR: ${e.message}`];
    } finally {
      analyzing = false;
    }
  }

  // ---- Ingest handler ----
  function onIngestFileChange(event) {
    const files = event.target.files;
    if (!files || files.length === 0) return;
    ingestFiles = [...files];
    ingestLog = [];
  }

  async function handleIngest() {
    if (ingestFiles.length === 0) return;
    ingesting = true;
    ingestLog = [`Streaming ingest of ${ingestFiles.length} file(s) — no temp files…`];
    ingestResult = null;
    const failed = [];
    let anyOk = false;
    let grandRecords = 0, grandInserted = 0, grandOlder = 0, grandSame = 0, grandFailed = 0;
    // Stream each file directly from disk → decode → insert. NO OPFS staging, NO whole-file
    // RAM. Per-file isolation: one bad file doesn't abort the batch (ingest is idempotent).
    for (let i = 0; i < ingestFiles.length; i++) {
      const f = ingestFiles[i];
      ingestLog = [...ingestLog, `Ingesting ${f.name} (${fmtBytes(f.size)})…`];
      try {
        let lastPct = -1;
        const result = await snapIngestStream(f, ingestOpts, (p) => {
          const pct = p.total ? Math.floor((p.bytes / p.total) * 100) : 0;
          if (pct === lastPct) return;
          lastPct = pct;
          const line = `Ingesting ${f.name} — ${pct}% (${p.records.toLocaleString()} records, ${p.inserted.toLocaleString()} inserted)`;
          if (ingestLog.length > 0 && ingestLog[ingestLog.length - 1].startsWith(`Ingesting ${f.name}`)) {
            ingestLog = [...ingestLog.slice(0, -1), line];
          } else {
            ingestLog = [...ingestLog, line];
          }
        });
        anyOk = true;
        ingestResult = result;
        const recs = result.records ?? result.total ?? 0;
        grandRecords += recs; grandInserted += result.inserted || 0;
        grandOlder += result.skippedOlder || 0; grandSame += result.skippedSame || 0;
        grandFailed += result.failed || 0;
        const parts = [`✓ ${f.name}: ${recs.toLocaleString()} records`];
        if (result.inserted != null) parts.push(`${result.inserted.toLocaleString()} inserted`);
        const reasons = [];
        if (result.alreadyExist > 0) reasons.push(`${result.alreadyExist.toLocaleString()} already exist`);
        if (result.skippedOlder > 0) reasons.push(`${result.skippedOlder.toLocaleString()} older`);
        if (result.skippedSame > 0) reasons.push(`${result.skippedSame.toLocaleString()} same-ts`);
        if (result.failed > 0) reasons.push(`${result.failed.toLocaleString()} FAILED`);
        if (reasons.length) parts.push(reasons.join(', '));
        // Replace the lingering "Ingesting <file> — NN%" progress line with the ✓ result.
        if (ingestLog.length > 0 && ingestLog[ingestLog.length - 1].startsWith(`Ingesting ${f.name}`)) {
          ingestLog = [...ingestLog.slice(0, -1), parts.join(' — ')];
        } else {
          ingestLog = [...ingestLog, parts.join(' — ')];
        }
      } catch (e) {
        failed.push(f.name);
        if (ingestLog.length > 0 && ingestLog[ingestLog.length - 1].startsWith(`Ingesting ${f.name}`)) {
          ingestLog = [...ingestLog.slice(0, -1), `ERROR ${f.name}: ${e.message}`];
        } else {
          ingestLog = [...ingestLog, `ERROR ${f.name}: ${e.message}`];
        }
      }
    }
    if (failed.length) ingestLog = [...ingestLog, `${failed.length} file(s) failed — fix & re-select: ${failed.join(', ')}`];
    if (anyOk) {
      const done = [`✅ DONE — ${ingestFiles.length - failed.length}/${ingestFiles.length} file(s): ${grandRecords.toLocaleString()} records, ${grandInserted.toLocaleString()} inserted`];
      const r = [];
      if (grandOlder) r.push(`${grandOlder.toLocaleString()} older`);
      if (grandSame) r.push(`${grandSame.toLocaleString()} same-ts`);
      if (grandFailed) r.push(`${grandFailed.toLocaleString()} FAILED`);
      if (r.length) done.push(r.join(', '));
      ingestLog = [...ingestLog, done.join(' — ')];
    } else {
      ingestLog = [...ingestLog, 'No files ingested.'];
    }
    ingesting = false;
  }

  // ---- Network (P2P) state ----
  // P2P runs in the offscreen document; we subscribe to state updates via RPC.
  let p2pState = $state({ active: false, selfId: '', displayName: '', localCatalog: null, peers: {}, peerLabels: {}, seeding: [], downloads: [], log: [] });
  let editingName = $state(false);
  let nameInput = $state('');
  let p2pBusy = $state(false); // true while a command is in flight
  let editingPeerLabel = $state(null); // peerId being edited
  let peerLabelInput = $state('');
  let expandedPeerSeed = $state(null); // gkey of expanded analysis row
  // FULL ANALYSIS ON DEMAND (#351): the P2P state no longer carries each result's file histograms (17.6 MB of 19.1).
  // An expanded row asks for its one result (p2p:get-analysis, ~20 KB) and draws from that.
  let fullAnalysis = $state({});            // dlKey -> full result
  const _analysisAsked = new Set();
  function withHistograms(a) {
    if (!a?.dlKey) return a;
    if (fullAnalysis[a.dlKey]?.analyzedAt === a.analyzedAt) return fullAnalysis[a.dlKey];
    const omitted = Object.values(a.stats?.tables || {}).some((t) => t?.fileHistOmitted);
    const ask = a.dlKey + '|' + a.analyzedAt;
    if (omitted && !_analysisAsked.has(ask)) {
      _analysisAsked.add(ask);
      p2p.fetchAnalysis(a.dlKey).then((full) => { if (full) fullAnalysis = { ...fullAnalysis, [a.dlKey]: full }; }).catch(() => {});
    }
    return a;
  }

  // Seed management state
  let seeds = $state([]);     // from seedList()
  let seedsLoading = $state(false);
  let seedsError = $state('');
  let seedBusy = $state({});  // { tableKey: true } while creating/deleting

  // Per-table seed settings (editable): flavor + time range
  let seedSettings = $state({});   // {tableKey: {flavor, from, to}} — filled by loadTables()

  // Map table_name → existing seed (latest per table)
  let seedByTable = $derived.by(() => {
    const m = {};
    for (const s of seeds) {
      // Keep the latest seed per table (highest id)
      if (!m[s.table_name] || s.id > m[s.table_name].id) {
        m[s.table_name] = s;
      }
    }
    return m;
  });

  // Subscribe to P2P state from offscreen node
  $effect(() => {
    p2p.onStateChange((state) => {
      p2pState = state;
    });
    return () => p2p.offStateChange();
  });

  // WAITING RANGES (#431 step 2b): the downloader's range-wait report (#617) on screen. In memory in the offscreen,
  // so polling it costs no DB query; refreshed with the seeds (every 30 s) while the P2P tab is open.
  const WAIT_REASON = {
    'table-off': 'auto-download is off for this table',
    'ids-pair-unanalysed': 'waits for its ids range to be downloaded and analysed first',
    'cold-warm-asked': 'cold on the peer: asked the peer to build and serve it, no magnet yet',
    'cold-waiting': 'cold on the peer: waiting before asking again',
    'retry-clock': 'a recent attempt failed; waiting for the retry clock',
    'table-busy': 'another download of this table is in flight',
    'queued': 'passed every check; waits for a free download lane',
    'no-data-backoff': 'its last pull brought no new rows; backing off',
  };
  let rangeWaits = $state({ now: Date.now(), minMs: 30 * 60_000, waits: [] });
  // App scope (#431 step 2c): the download slots and queue show only the app's tables; the heading still gives the
  // all-apps totals, since the lanes are shared.
  // Also filters the snapshot run's live table and history detail at app scope (#431 step 3 follow-up).
  const inScope = (table) => !scope || scope === 'engine' || String(table || '').startsWith(scope);
  const shownDownloads = $derived((p2pState.downloads || []).filter((d) => inScope(d.table)));
  const shownQueue = $derived((p2pState.dlQueue || []).filter((q) => inScope(q.table)));
  const shownWaits = $derived((rangeWaits.waits || []).filter((w) => !scope || scope === 'engine' || String(w.table || '').startsWith(scope)));
  async function loadRangeWaits() { try { rangeWaits = await p2p.fetchRangeWaits(); } catch { /* P2P off: keep the last */ } }

  // Load seeds when Network tab is shown, auto-refresh every 30s
  const SEEDS_REFRESH_MS = 30_000;
  let seedsNextRefresh = $state(0); // epoch ms of next refresh
  let seedsCountdown = $state('');  // "25s" display string

  $effect(() => {
    if (subTab !== 'network') return;
    loadSeeds();
    loadRangeWaits();
    seedsNextRefresh = Date.now() + SEEDS_REFRESH_MS;
    const refreshTimer = setInterval(() => {
      loadSeeds();
      loadRangeWaits();
      seedsNextRefresh = Date.now() + SEEDS_REFRESH_MS;
    }, SEEDS_REFRESH_MS);
    const tickTimer = setInterval(() => {
      const left = Math.max(0, Math.round((seedsNextRefresh - Date.now()) / 1000));
      seedsCountdown = `${left}s`;
    }, 1000);
    return () => { clearInterval(refreshTimer); clearInterval(tickTimer); };
  });

  async function loadSeeds() {
    seedsLoading = true;
    seedsError = '';
    try {
      const result = await seedList();
      seeds = Array.isArray(result?.seeds) ? result.seeds
        : Array.isArray(result) ? result : [];
    } catch (err) {
      seeds = [];
      seedsError = err.message || 'failed to load seeds';
    } finally { seedsLoading = false; }
  }

  // Derived helpers
  let peerEntries = $derived(Object.entries(p2pState.peers || {}));
  let seedingSet = $derived(new Set(p2pState.seeding || []));
  // Map seedId → seed info from P2P state (includes magnet, numPeers, uploaded, uploadSpeed, wires)
  // Prefer getState().seeds (live torrent metrics) over localCatalog.seeds (catalog snapshot)
  let activeSeedInfo = $derived.by(() => {
    const m = new Map();
    if (p2pState.seeds) {
      for (const s of p2pState.seeds) m.set(s.id, s);
    } else {
      const cat = p2pState.localCatalog;
      if (cat?.seeds) {
        for (const s of cat.seeds) m.set(s.id, s);
      }
    }
    return m;
  });

  // Map dlKey → download progress from P2P state
  let downloadsByKey = $derived.by(() => {
    const m = new Map();
    for (const dl of (p2pState.downloads || [])) {
      m.set(dl.dlKey, dl);
    }
    return m;
  });

  // Aggregate throughput: upload (seeding) + download (active downloads)
  let throughput = $derived.by(() => {
    let totalUp = 0, totalDown = 0;
    for (const s of (p2pState.seeds || [])) totalUp += s.uploadSpeed || 0;
    for (const dl of (p2pState.downloads || [])) totalDown += dl.downloadSpeed || 0;
    return { totalUp, totalDown };
  });

  // Map dlKey → queue entry { position, boosted } for pending downloads
  let dlQueueByKey = $derived.by(() => {
    const m = new Map();
    for (const q of (p2pState.dlQueue || [])) {
      m.set(q.dlKey, q);
    }
    return m;
  });

  // ---- Peer seeds: flat table + sorting ----
  // SEED HISTOGRAMS ON DEMAND (#431 step 2, 2026-11-30). Every seed row used to mount a SeedHistogram that queried
  // the seed's table on open and again every 60 s: one Snapshots/P2P visit queued hundreds of snap:seed-histogram
  // jobs (dev-b's seven DB wedges on 11-30 started there, #616). Now a row draws its chart only when opened, and the
  // open rows are in the URL (`hist=<seedId,...>`), so a refresh restores them.
  let histOpen = $state(new Set(String(getHashParams().get('hist') || '').split(',').map(Number).filter((n) => n > 0)));
  function toggleHist(id) {
    const next = new Set(histOpen);
    if (next.has(id)) next.delete(id); else next.add(id);
    histOpen = next;
    updateHashParams({ hist: next.size ? [...next].join(',') : null });
  }

  let peerSeedSort = $state(getHashParams().get('psort') || 'rows');
  let peerSeedDir = $state(getHashParams().get('psdir') || 'desc');
  $effect(() => {
    updateHashParams({
      psort: peerSeedSort === 'rows' ? null : peerSeedSort,
      psdir: peerSeedDir === 'desc' ? null : peerSeedDir,
    });
  });

  // Analysis results come from the offscreen P2P node (auto-download+analyze).
  // Derived from p2pState so they survive dashboard navigations.
  // Two indexes: by dlKey (peerId:seedId) and by table+flavor (peerId:table:flavor).
  // Table+flavor fallback handles seed recreation (new ID, same content).
  let peerSeedAnalysis = $derived(p2pState.peerSeedResults || {});
  let peerSeedAnalysisTF = $derived(p2pState.peerSeedResultsByTF || {});

  // Group all peers' seeds by (peerId, table) — ids+data share one row
  let flatPeerSeeds = $derived.by(() => {
    const grouped = new Map(); // key "peerId:table" → { peerId, peerDisplayName, table, ids, data, peerFirstSeen, peerLastSeen }
    for (const [peerId, catalog] of peerEntries) {
      if (!catalog.seeds?.length) continue;
      for (const ps of catalog.seeds) {
        // In an app scope, only that app's tables. (Match by prefix.)
        if (scope && scope !== 'engine' && !String(ps.table || '').startsWith(scope)) continue;
        const gkey = `${peerId}:${ps.table}`;
        if (!grouped.has(gkey)) {
          grouped.set(gkey, {
            gkey,
            peerId,
            peerDisplayName: catalog.displayName || null,
            table: ps.table,
            app: tableApp[ps.table] || (String(ps.table || '').split('_')[0] || '?'),
            ids: null, data: null,
            peerFirstSeen: catalog.firstSeenAt || null,
            peerLastSeen: catalog.lastSeenAt || null,
          });
        }
        const g = grouped.get(gkey);
        g[ps.flavor] = ps; // set .ids or .data
      }
    }
    const rows = [...grouped.values()];
    // Sort
    const col = peerSeedSort;
    const dir = peerSeedDir === 'asc' ? 1 : -1;
    rows.sort((a, b) => {
      // In engine scope, group by app first (so a per-app header row is contiguous).
      if (groupedByApp && (a.app || '') !== (b.app || '')) return (a.app || '').localeCompare(b.app || '');
      let av, bv;
      switch (col) {
        case 'peer':      av = p2pState.peerLabels?.[a.peerId] || a.peerDisplayName || a.peerId; bv = p2pState.peerLabels?.[b.peerId] || b.peerDisplayName || b.peerId; break;
        case 'table':     av = shortName(a.table); bv = shortName(b.table); break;
        case 'rows':      av = (a.data?.rows || a.ids?.rows || 0); bv = (b.data?.rows || b.ids?.rows || 0); break;
        case 'range':     av = a.ids?.timeFrom || a.data?.timeFrom || ''; bv = b.ids?.timeFrom || b.data?.timeFrom || ''; break;
        case 'created':   av = a.ids?.createdAt || a.data?.createdAt || ''; bv = b.ids?.createdAt || b.data?.createdAt || ''; break;
        case 'firstSeen': av = a.peerFirstSeen || ''; bv = b.peerFirstSeen || ''; break;
        case 'lastSeen':  av = a.peerLastSeen || ''; bv = b.peerLastSeen || ''; break;
        case 'analysis': {
          const aid = a.ids ? peerSeedAnalysis[`${a.peerId}:${a.ids.id}`]?.analyzedAt : '';
          const bid = b.ids ? peerSeedAnalysis[`${b.peerId}:${b.ids.id}`]?.analyzedAt : '';
          av = aid || ''; bv = bid || '';
          break;
        }
        default: av = 0; bv = 0;
      }
      if (typeof av === 'string') return av.localeCompare(bv) * dir;
      return ((av > bv ? 1 : av < bv ? -1 : 0)) * dir;
    });
    return rows;
  });

  function togglePeerSort(col) {
    if (peerSeedSort === col) {
      peerSeedDir = peerSeedDir === 'asc' ? 'desc' : 'asc';
    } else {
      peerSeedSort = col;
      peerSeedDir = (col === 'rows' || col === 'firstSeen' || col === 'lastSeen') ? 'desc' : 'asc';
    }
  }

  function sortIndicator(col) {
    if (peerSeedSort !== col) return '';
    return peerSeedDir === 'asc' ? ' \u25B2' : ' \u25BC';
  }

  // Manual download trigger (fire-and-forget — offscreen handles the rest)
  async function handleDlAndAnalyze(peerId, peerSeed) {
    try {
      await p2p.downloadFromSeed(peerId, peerSeed);
    } catch (err) {
      console.error(`DL start failed for ${peerId}:${peerSeed.id}:`, err);
    }
  }

  async function handleP2PToggle() {
    p2pBusy = true;
    try {
      if (p2pState.active) {
        await p2p.disconnect();
      } else {
        await p2p.connect();
      }
    } catch {}
    finally { p2pBusy = false; }
  }

  async function handleActivateSeed(seedId) {
    p2pBusy = true;
    try { await p2p.activateSeed(seedId); } catch {}
    finally { p2pBusy = false; }
  }

  async function handleDeactivateSeed(seedId) {
    p2pBusy = true;
    try { await p2p.deactivateSeed(seedId); } catch {}
    finally { p2pBusy = false; }
  }

  async function handleDeleteSeed(seedId) {
    // Deactivate first if active
    if (seedingSet.has(seedId)) {
      try { await p2p.deactivateSeed(seedId); } catch {}
    }
    await seedDelete(seedId);
    await loadSeeds();
  }

  async function handleToggleSeed(tableKey) {
    const existing = seedByTable[tableKey];
    seedBusy = { ...seedBusy, [tableKey]: true };
    try {
      if (existing) {
        // Disable: deactivate + delete
        await handleDeleteSeed(existing.id);
      } else {
        // Enable: create seed with current settings
        const s = seedSettings[tableKey];
        const opts = { table: tableKey, flavor: s.flavor };
        if (s.from) opts.timeFrom = new Date(s.from).toISOString();
        if (s.to) opts.timeTo = new Date(s.to).toISOString();
        await seedCreate(opts);
        await loadSeeds();
      }
    } catch {}
    finally { seedBusy = { ...seedBusy, [tableKey]: false }; }
  }

  async function handleRecreateSeed(tableKey) {
    const existing = seedByTable[tableKey];
    seedBusy = { ...seedBusy, [tableKey]: true };
    try {
      // Delete old seed if exists
      if (existing) {
        await handleDeleteSeed(existing.id);
      }
      // Create with new settings
      const s = seedSettings[tableKey];
      const opts = { table: tableKey, flavor: s.flavor };
      if (s.from) opts.timeFrom = new Date(s.from).toISOString();
      if (s.to) opts.timeTo = new Date(s.to).toISOString();
      await seedCreate(opts);
      await loadSeeds();
    } catch {}
    finally { seedBusy = { ...seedBusy, [tableKey]: false }; }
  }

  function fmtSpeed(bytesPerSec) {
    if (!bytesPerSec || bytesPerSec <= 0) return '';
    if (bytesPerSec < 1024) return bytesPerSec.toFixed(0) + ' B/s';
    if (bytesPerSec < 1024 * 1024) return (bytesPerSec / 1024).toFixed(1) + ' KB/s';
    return (bytesPerSec / (1024 * 1024)).toFixed(1) + ' MB/s';
  }
</script>

<div class="wrap">
  <div class="page-head">
    <h2>{only ? (shown.length === 1 ? ({ network: 'P2P', snapshot: 'Snapshot run' }[shown[0]] || 'Data') : shown.includes('snapshot') ? 'Data' : 'Transfer') : 'Snapshot Transfer'}</h2>
    {#if shown.length > 1}
    <div class="sub-tabs">
      {#if shown.includes('snapshot')}<button class:on={subTab === 'snapshot'} onclick={() => subTab = 'snapshot'}>Snapshot</button>{/if}
      {#if shown.includes('dump')}<button class:on={subTab === 'dump'} onclick={() => subTab = 'dump'}>Dump</button>{/if}
      {#if shown.includes('analyze')}<button class:on={subTab === 'analyze'} onclick={() => subTab = 'analyze'}>Analyze</button>{/if}
      {#if shown.includes('ingest')}<button class:on={subTab === 'ingest'} onclick={() => subTab = 'ingest'}>Ingest</button>{/if}
      {#if shown.includes('network')}<button class:on={subTab === 'network'} onclick={() => subTab = 'network'}>Network</button>{/if}
    </div>
    {/if}
  </div>

  {#if subTab === 'snapshot'}
    <div class="section">
      <div class="snap-run-head">
        <div>
          <h3>Incremental Snapshot</h3>
          <p class="hint">Materialize new capture rows into the snapshot tables now, instead of waiting for the scheduled run.</p>
        </div>
        <button class="action-btn" onclick={handleRunSnapshot} disabled={snapRunning}>
          {snapRunning ? 'Running…' : 'Run snapshot now'}
        </button>
      </div>

      {#if snapRunError}<div class="err">Error: {snapRunError}</div>{/if}

      {#if snapRunning || snapLive.length || snapLiveMat.length}
        <div class="snap-live">
          <h4>Live {snapRunning ? '(running…)' : '(last run)'}</h4>
          <table class="hist-tbl">
            <thead><tr><th>Table</th><th class="num">Rows inserted</th></tr></thead>
            <tbody>
              {#each snapLive.filter((r) => inScope(r.table)) as r (r.table)}
                <tr><td>{shortName(r.table)}</td><td class="num" class:newer={r.inserted > 0}>{r.inserted.toLocaleString()}</td></tr>
              {/each}
              {#each snapLiveMat.filter((r) => inScope(r.target)) as r (r.target)}
                <tr><td><span class="mat-tag">mat</span> {shortName(r.target)}</td><td class="num" class:newer={r.refreshed > 0}>{r.refreshed.toLocaleString()}</td></tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}

      {#if snapRunSummary}
        <div class="snap-summary">
          Done — <strong>{snapRunSummary.totalInserted.toLocaleString()}</strong> rows inserted in {fmtDur(snapRunSummary.durationMs)}.
        </div>
      {/if}
    </div>

    <div class="section">
      <div class="snap-run-head">
        <h3>History</h3>
        <button class="action-btn small" onclick={loadSnapHistory} disabled={snapRunning}>Refresh</button>
      </div>
      {#if snapRuns.length === 0}
        <p class="hint">No snapshot runs recorded yet.</p>
      {:else}
        <table class="hist-tbl">
          <thead>
            <tr><th>Started</th><th>Trigger</th><th>Status</th><th class="num">Rows</th><th class="num">Duration</th><th></th></tr>
          </thead>
          <tbody>
            {#each snapRuns as run (run.id)}
              <tr class:err-row={run.status === 'error'}>
                <td class="ts">{fmtDate(run.started_at)}</td>
                <td>{run.trigger || '—'}</td>
                <td><span class="status status-{run.status}">{run.status}</span></td>
                <td class="num" class:newer={run.total_inserted > 0}>{(run.total_inserted || 0).toLocaleString()}</td>
                <td class="num">{fmtDur(run.duration_ms)}</td>
                <td>
                  {#if (run.tables?.some(t => t.inserted > 0) || run.materialized?.some(m => m.refreshed > 0) || run.error)}
                    <button class="link" onclick={() => snapExpanded = { ...snapExpanded, [run.id]: !snapExpanded[run.id] }}>
                      {snapExpanded[run.id] ? 'hide' : 'detail'}
                    </button>
                  {/if}
                </td>
              </tr>
              {#if snapExpanded[run.id]}
                <tr class="detail-row"><td colspan="6">
                  {#if run.error}<div class="err">{run.error}</div>{/if}
                  <div class="detail-grid">
                    {#each (run.tables || []).filter(t => t.inserted > 0 && inScope(t.table)) as t}
                      <span class="chip">{shortName(t.table)}: <strong>{t.inserted.toLocaleString()}</strong></span>
                    {/each}
                    {#each (run.materialized || []).filter(m => m.refreshed > 0 && inScope(m.target)) as m}
                      <span class="chip mat"><span class="mat-tag">mat</span> {shortName(m.target)}: <strong>{m.refreshed.toLocaleString()}</strong></span>
                    {/each}
                    {#if !(run.tables?.some(t => t.inserted > 0 && inScope(t.table))) && !(run.materialized?.some(m => m.refreshed > 0 && inScope(m.target))) && !run.error}
                      <span class="hint">no new rows this run</span>
                    {/if}
                  </div>
                </td></tr>
              {/if}
            {/each}
          </tbody>
        </table>
      {/if}
    </div>

  {:else if subTab === 'dump'}
    <div class="section">
      <h3>Tables</h3>
      <table class="mode-grid">
        <thead>
          <tr><th></th><th>Off</th><th>All</th><th title="Only rows added after the given rowid (the previous export's end)">Incremental</th><th>First</th><th>Last</th><th class="num">Rows</th><th>Range</th><th>Filename</th></tr>
        </thead>
        <tbody>
          {#each TABLES as t, i (t.key)}
            {#if firstOfApp(t, i)}<tr class="app-group"><td colspan="9">{t.app}</td></tr>{/if}
            {@const preview = dumpPreview[t.key]}
            <tr>
              <td class="tbl-name">{t.label}</td>
              {#each ['off', 'all', 'incr', 'first', 'last'] as mode}
                <td class="radio-cell">
                  <input type="radio" name={'dump-' + t.key} value={mode}
                    checked={dumpModes[t.key] === mode}
                    onchange={() => dumpModes[t.key] = mode}
                    disabled={dumping} />
                  {#if mode === 'incr' && dumpModes[t.key] === 'incr'}
                    <input class="since-rowid" type="number" min="0" placeholder="since rowid"
                      title="Export rows with rowid greater than this (prefilled from the last export)"
                      bind:value={dumpSince[t.key]} disabled={dumping} />
                  {/if}
                </td>
              {/each}
              <td class="num preview-count">{dumpModes[t.key] === 'off' ? '—' : (preview ? preview.count.toLocaleString() : (dumpPreviewLoading ? '...' : '—'))}</td>
              <td class="preview-range">{dumpModes[t.key] === 'off' || !preview?.minTs ? '' : `${fmtDate(preview.minTs)} — ${fmtDate(preview.maxTs)}`}</td>
              <td class="preview-file">{dumpModes[t.key] === 'off' || !preview ? '' : preview.dataFile}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>

    <div class="section">
      <h3>Time Range (optional — not applied to Incremental, which is defined by rowid)</h3>
      <div class="time-range">
        <label>From <input type="datetime-local" bind:value={dumpFrom} disabled={dumping} /></label>
        <label>To <input type="datetime-local" bind:value={dumpTo} disabled={dumping} /></label>
      </div>
    </div>

    <button class="action-btn" onclick={handleDump} disabled={dumping || !TABLES.some(t => dumpModes[t.key] !== 'off')}>
      {dumping ? 'Dumping...' : 'Dump Selected Tables'}
    </button>

    {#if Object.keys(dumpHistograms).length > 0}
      {#each Object.entries(dumpHistograms) as [tbl, data] (tbl)}
        {#if data.histRange}
          <div class="section">
            <h3>{shortName(tbl)} — {data.totalFirst.toLocaleString()} first, {data.totalUpdate.toLocaleString()} updates</h3>
            <canvas
              class="dump-hist-canvas"
              use:initDumpHist={data}
              onmousemove={onDumpCanvasMove}
              onmouseleave={onCanvasLeave}
            ></canvas>
            <div class="timeline-range">
              <span>{fmtDate(data.histRange[0])}</span>
              <span class="tl-legend">
                <i style="background:{DUMP_COLORS.first}"></i>first appearance
                <i style="background:{DUMP_COLORS.update}"></i>update
              </span>
              <span>{fmtDate(data.histRange[1])}</span>
            </div>
          </div>
        {/if}
      {/each}
    {/if}

    {#if dumpLog.length > 0}
      <pre class="log">{[...dumpLog].reverse().join('\n')}</pre>
    {/if}

  {:else if subTab === 'analyze'}
    <div class="section">
      <h3>Upload Files</h3>
      <p class="hint">Upload .jsonl.zst or .jsonl files (ids or data, any mix). Table is detected from each record's _table field.</p>
      <input type="file" accept=".zst,.jsonl" multiple onchange={onAnalyzeFileChange} disabled={analyzing} />
      {#if analyzeFiles.length > 0}
        <div class="file-list">
          {#each analyzeFiles as f}
            <span class="file-tag">{f.name} ({fmtBytes(f.size)})</span>
          {/each}
        </div>
      {/if}
    </div>

    <div class="btn-row">
      <button class="action-btn" onclick={handleAnalyze} disabled={analyzing || analyzeFiles.length === 0}>
        {analyzing ? 'Analyzing...' : 'Analyze'}
      </button>
      <button class="action-btn" onclick={handleAnalyzeLocal} disabled={analyzing}>
        {analyzing ? 'Analyzing...' : 'Local DB Only'}
      </button>
    </div>

    {#if analyzeError}
      <pre class="error">{analyzeError}</pre>
    {/if}

    {#if analyzeSummary}
      {#if !analyzeSummary.localOnly}
        <div class="section">
          <h3>Summary</h3>
          <p class="summary-line">Total rows across all files: <strong>{analyzeSummary.totalFileRows.toLocaleString()}</strong></p>
        </div>
      {/if}

      {#if !analyzeSummary.localOnly && analyzeSummary.breakdown && Object.keys(analyzeSummary.breakdown).length > 0}
        <div class="section">
          <h3>Type Breakdown</h3>
          <table class="result-table">
            <thead>
              <tr><th>Table</th><th class="num">ids</th><th class="num">records</th></tr>
            </thead>
            <tbody>
              {#each Object.entries(analyzeSummary.breakdown) as [tbl, counts]}
                <tr>
                  <td>{shortName(tbl)}</td>
                  <td class="num">{counts.id.toLocaleString()}</td>
                  <td class="num">{counts.record.toLocaleString()}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    {/if}

    {#each Object.entries(analyzeTableResults) as [tbl, stats]}
      <div class="section">
        <h3>{shortName(tbl)}{stats.localOnly ? '' : ' — Comparison'}</h3>

        {#if !stats.localOnly}
          <table class="result-table">
            <thead>
              <tr><th></th><th class="num">Count</th><th class="num">From</th><th class="num">To</th></tr>
            </thead>
            <tbody>
              <tr><td>Unique (token, seen_at) pairs</td><td class="num">{stats.totalInputRows.toLocaleString()}</td><td></td><td></td></tr>
              <tr><td>New tokens (not in local DB)</td><td class="num new">{stats.newTokenCount.toLocaleString()}</td><td class="num ts">{fmtDate(stats.tsRanges?.new?.[0])}</td><td class="num ts">{fmtDate(stats.tsRanges?.new?.[1])}</td></tr>
              <tr><td>Newer rows (seen_at &gt; local max)</td><td class="num newer">{stats.newerCount.toLocaleString()}</td><td class="num ts">{fmtDate(stats.tsRanges?.newer?.[0])}</td><td class="num ts">{fmtDate(stats.tsRanges?.newer?.[1])}</td></tr>
              <tr><td>Older rows (seen_at &lt; local min)</td><td class="num older">{stats.olderCount.toLocaleString()}</td><td class="num ts">{fmtDate(stats.tsRanges?.older?.[0])}</td><td class="num ts">{fmtDate(stats.tsRanges?.older?.[1])}</td></tr>
              <tr><td>Same rows (exact duplicates)</td><td class="num same">{stats.sameCount.toLocaleString()}</td><td class="num ts">{fmtDate(stats.tsRanges?.same?.[0])}</td><td class="num ts">{fmtDate(stats.tsRanges?.same?.[1])}</td></tr>
              <tr><td>Middle rows (between min/max)</td><td class="num">{stats.middleCount.toLocaleString()}</td><td class="num ts">{fmtDate(stats.tsRanges?.middle?.[0])}</td><td class="num ts">{fmtDate(stats.tsRanges?.middle?.[1])}</td></tr>
            </tbody>
          </table>
        {/if}

        {#if stats.localTotalRows != null}
          <table class="result-table" style="margin-top:{stats.localOnly ? '0' : '8'}px">
            <thead>
              <tr><th></th><th class="num">Count</th></tr>
            </thead>
            <tbody>
              <tr><td>Total records</td><td class="num">{stats.localTotalRows.toLocaleString()}</td></tr>
              <tr><td>Unique tokens</td><td class="num">{stats.localTotalTokens.toLocaleString()}</td></tr>
              {#if !stats.localOnly}
                <tr><td>Local-only records (not in file)</td><td class="num local-only">{stats.localOnlyRecords.toLocaleString()}</td></tr>
                <tr><td>Local-only tokens (not in file)</td><td class="num local-only">{stats.localOnlyTokens.toLocaleString()}</td></tr>
              {/if}
            </tbody>
          </table>
        {/if}

        {#if stats.histRange}
          <div class="timeline-wrap">
            <div class="timeline-labels">
              {#if !stats.localOnly}<span class="tl-label">File</span>{/if}
              <span class="tl-label">{stats.localOnly ? 'Collection' : 'Local'}</span>
            </div>
            <canvas
              class="timeline-canvas"
              style="height:{stats.localOnly ? '50px' : '80px'}"
              use:initTimeline={stats}
              onmousemove={onCanvasMove}
              onmouseleave={onCanvasLeave}
            ></canvas>
            <div class="timeline-range">
              <span>{fmtDate(stats.histRange[0])}</span>
              <span class="tl-legend">
                {#if !stats.localOnly}
                  <i style="background:{TYPE_COLORS.new}"></i>new
                  <i style="background:{TYPE_COLORS.newer}"></i>newer
                  <i style="background:{TYPE_COLORS.older}"></i>older
                  <i style="background:{TYPE_COLORS.same}"></i>same
                  <i style="background:{TYPE_COLORS.middle}"></i>mid
                {/if}
                <i style="background:{LOCAL_COLOR}"></i>local
              </span>
              <span>{fmtDate(stats.histRange[1])}</span>
            </div>
          </div>
        {/if}
      </div>
    {/each}

    {#if analyzeLog.length > 0}
      <pre class="log">{[...analyzeLog].reverse().join('\n')}</pre>
    {/if}

  {:else if subTab === 'ingest'}
    <div class="section">
      <h3>Upload Files</h3>
      <p class="hint">Upload .data.jsonl.zst or .jsonl files to ingest. Table is detected from each record's _table field. Only records with _type "record" are ingested.</p>
      <input type="file" accept=".zst,.jsonl" multiple onchange={onIngestFileChange} disabled={ingesting} />
      {#if ingestFiles.length > 0}
        <div class="file-list">
          {#each ingestFiles as f}
            <span class="file-tag">{f.name} ({fmtBytes(f.size)})</span>
          {/each}
        </div>
      {/if}
    </div>

    <div class="section">
      <h3>Options</h3>
      <div class="opts">
        <label>
          <input type="checkbox" bind:checked={ingestOpts.includeOlder} disabled={ingesting} />
          Include older records (seen_at &lt; local max)
        </label>
        <label>
          <input type="checkbox" bind:checked={ingestOpts.includeSame} disabled={ingesting} />
          Include same-timestamp records (exact duplicates)
        </label>
      </div>
    </div>

    <button class="action-btn" onclick={handleIngest} disabled={ingesting || ingestFiles.length === 0}>
      {ingesting ? 'Ingesting...' : 'Ingest'}
    </button>

    {#if ingestResult?.tableStats && Object.keys(ingestResult.tableStats).length > 0}
      <div class="section">
        <h3>Per-table Breakdown</h3>
        <table class="result-table">
          <thead>
            <tr><th>Table</th><th class="num">Records</th><th class="num">Inserted</th><th class="num">Already exist</th><th class="num">Older filtered</th><th class="num">Same filtered</th></tr>
          </thead>
          <tbody>
            {#each Object.entries(ingestResult.tableStats) as [tbl, s]}
              <tr>
                <td>{shortName(tbl)}</td>
                <td class="num">{s.total.toLocaleString()}</td>
                <td class="num new">{s.inserted.toLocaleString()}</td>
                <td class="num">{s.alreadyExist > 0 ? s.alreadyExist.toLocaleString() : '—'}</td>
                <td class="num">{s.skippedOlder > 0 ? s.skippedOlder.toLocaleString() : '—'}</td>
                <td class="num">{s.skippedSame > 0 ? s.skippedSame.toLocaleString() : '—'}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}

    {#if ingestLog.length > 0}
      <LogPanel entries={ingestLog} reverse={true} title="Ingest log" maxHeight="40vh" />
    {/if}

  {:else if subTab === 'network'}
    <!-- Connection status -->
    <div class="section">
      <div class="net-header">
        <button class="action-btn" onclick={handleP2PToggle} disabled={p2pBusy}>
          {p2pState.active ? 'Disconnect' : 'Connect'}
        </button>
        <span class="net-status">
          {#if p2pState.active}
            Connected as
            {#if editingName}
              <input class="name-input" type="text" bind:value={nameInput} maxlength="32"
                onkeydown={(e) => { if (e.key === 'Enter') { p2p.setDisplayName(nameInput); editingName = false; } if (e.key === 'Escape') editingName = false; }}
                onblur={() => { p2p.setDisplayName(nameInput); editingName = false; }}
              />
            {:else}
              <button class="name-btn" onclick={() => { nameInput = p2pState.displayName || ''; editingName = true; }}
                title="Click to edit display name"
              >{p2pState.displayName || p2pState.selfId?.slice(0, 8) || '?'}</button>
            {/if}
            — {peerEntries.length} peer{peerEntries.length !== 1 ? 's' : ''}
          {:else}
            Not connected
          {/if}
        </span>
        {#if p2pState.active}
          <button class="action-btn small" onclick={() => p2p.refreshCatalog()}>Refresh</button>
          <span class="tp-up" title="Upload speed (seeding)">&#x25B2; {fmtBytes(throughput.totalUp)}/s</span>
          <span class="tp-down" title="Download speed">&#x25BC; {fmtBytes(throughput.totalDown)}/s</span>
        {/if}
        {#each peerEntries as [peerId, catalog] (peerId)}
          {@const label = p2pState.peerLabels?.[peerId]}
          {@const displayName = catalog.displayName || peerId.slice(0, 8)}
          <div class="peer-chip" title={peerId}>
            {#if editingPeerLabel === peerId}
              <input class="peer-label-input" type="text" bind:value={peerLabelInput} maxlength="64"
                placeholder={displayName}
                onkeydown={(e) => {
                  if (e.key === 'Enter') { p2p.setPeerLabel(peerId, peerLabelInput); editingPeerLabel = null; }
                  if (e.key === 'Escape') editingPeerLabel = null;
                }}
                onblur={() => { p2p.setPeerLabel(peerId, peerLabelInput); editingPeerLabel = null; }}
              />
            {:else}
              <button class="peer-name-btn" onclick={() => { peerLabelInput = label || ''; editingPeerLabel = peerId; }}
                title="Click to label this peer — ID: {peerId}"
              >{label || displayName}</button>
              {#if label}<span class="peer-display-hint">({displayName})</span>{/if}
              <span class="peer-seeds-count">{catalog.seeds?.length || 0} seeds</span>
              <span class="peer-ts" title="last seen">{fmtAgo(catalog.lastSeenAt)}</span>
            {/if}
          </div>
        {/each}
      </div>
    </div>

    <!-- Active download slots -->
    {#if p2pState.downloads?.length > 0 || p2pState.dlQueue?.length > 0}
      <div class="section dl-slots">
        <h3>Download Slots ({shownDownloads.length} active, {shownQueue.length} queued{scope && scope !== 'engine' ? ` for this app; all apps: ${p2pState.downloads?.length || 0} active, ${p2pState.dlQueue?.length || 0} queued` : ''})</h3>
        {#each shownDownloads as dl (dl.dlKey)}
          {@const peerId = dl.dlKey.split(':')[0]}
          {@const peerEntry = p2pState.peers?.[peerId]}
          {@const pLabel = p2pState.peerLabels?.[peerId] || peerEntry?.displayName || peerId.slice(0, 8)}
          <div class="dl-slot active">
            <span class="dl-slot-peer">{pLabel}</span>
            <span class="dl-slot-table">{dl.table ? shortName(dl.table) : dl.dlKey.split(':')[1]}</span>
            {#if dl.flavor}<span class="flavor-badge small" class:ids={dl.flavor==='ids'} class:data={dl.flavor==='data'}>{dl.flavor}</span>{/if}
            <span class="dl-slot-phase">{dl.phase || 'connecting'}</span>
            {#if dl.total}
              <span class="dl-slot-progress">{(dl.progress * 100).toFixed(0)}%</span>
              <span class="dl-slot-size">{fmtBytes(dl.downloaded)}/{fmtBytes(dl.total)}</span>
            {/if}
            <span class="dl-slot-speed">{fmtBytes(dl.downloadSpeed || 0)}/s</span>
            <span class="dl-slot-peers">{dl.numPeers || 0}p</span>
            <button class="dl-slot-cancel" onclick={() => p2p.cancelDownload(dl.dlKey)} title="Cancel">✕</button>
          </div>
        {/each}
        {#if shownQueue.length > 0}
          <div class="dl-queue-summary">
            Queue: {#each shownQueue.slice(0, 5) as q, i (q.dlKey)}
              {#if i > 0}, {/if}
              {@const qPeerId = q.peerId || q.dlKey.split(':')[0]}
              {@const qPeer = p2pState.peerLabels?.[qPeerId] || p2pState.peers?.[qPeerId]?.displayName || qPeerId.slice(0, 8)}
              <span class="dl-q-item" class:boosted={q.boosted}
                title="{qPeer}: {q.dlKey}{q.boosted ? ' (boosted)' : ''} — click to boost"
                onclick={() => p2p.boostDownload(q.dlKey)}
              >{qPeer}/{shortName(q.table)}.{q.flavor} ({(q.rows || 0).toLocaleString()})</span>
            {/each}
            {#if shownQueue.length > 5}
              <span class="hint"> +{shownQueue.length - 5} more</span>
            {/if}
          </div>
        {/if}
        {#if shownWaits.length > 0}
          <details class="range-waits" open={shownWaits.some((w) => rangeWaits.now - w.since >= rangeWaits.minMs)}>
            <summary>Waiting ranges ({shownWaits.length}) — closed ranges the queue is leaving out, and why</summary>
            <table>
              <thead><tr><th>Peer</th><th>Table</th><th>Flavor</th><th class="num">Rows from</th><th class="num">to</th><th>Why</th><th class="num">Waiting</th></tr></thead>
              <tbody>
                {#each shownWaits as w (w.peer + w.table + w.flavor + w.lo)}
                  <tr class:long={rangeWaits.now - w.since >= rangeWaits.minMs}>
                    <td>{w.peer}</td><td>{shortName(w.table)}</td><td>{w.flavor}</td>
                    <td class="num">{Number(w.lo).toLocaleString()}</td><td class="num">{Number(w.hi).toLocaleString()}</td>
                    <td title={(WAIT_REASON[w.reason] || '') + (w.detail ? ' — ' + w.detail : '')}>{w.reason}{#if w.detail}<div style="font-size:11px;opacity:.7">{w.detail}</div>{/if}</td>
                    <td class="num">{Math.round((rangeWaits.now - w.since) / 60000)} min</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </details>
        {/if}
      </div>
    {/if}

    <!-- Seeds section -->
    <div class="section">
      <div class="seeds-header">
        <h3>Seeds</h3>
        <button class="action-btn small" onclick={() => { loadSeeds(); seedsNextRefresh = Date.now() + SEEDS_REFRESH_MS; }} disabled={seedsLoading}>
          {seedsLoading ? '...' : 'Reload'}
        </button>
        <span class="refresh-countdown" title="Auto-refresh every 30s">{seedsCountdown}</span>
        <div class="auto-reseed-controls">
          <label class="auto-reseed-toggle">
            <input type="checkbox" checked={p2pState.autoReseedConfig?.enabled ?? true} onchange={(e) => p2p.setAutoReseed({ enabled: e.target.checked })} />
            Auto-reseed
          </label>
          {#if p2pState.autoReseedConfig?.enabled !== false}
            <label class="ar-field" title="Minimum new (unseeded) rows before recreating">
              min rows
              <input type="number" class="ar-input" min="1" value={p2pState.autoReseedConfig?.minRows ?? 200}
                onchange={(e) => p2p.setAutoReseed({ minRows: Math.max(1, parseInt(e.target.value) || 200) })} />
            </label>
            <label class="ar-field" title="Minimum hours since last seed creation">
              interval h
              <input type="number" class="ar-input" min="0" step="0.5" value={Math.round((p2pState.autoReseedConfig?.minIntervalMs ?? 7200000) / 3600000 * 10) / 10}
                onchange={(e) => p2p.setAutoReseed({ minIntervalMs: Math.max(0, parseFloat(e.target.value) || 2) * 3600000 })} />
            </label>
          {/if}
        </div>
      </div>

      {#if seedsError}
        <p class="error" style="font-size:12px;padding:6px">{seedsError}</p>
      {/if}

      <table class="result-table compact seed-grid">
        <thead>
          <tr><th></th><th>Flavor</th><th>From</th><th>To</th><th class="num">Rows</th><th>Age</th><th>Size</th><th title="Total bytes uploaded">Up</th><th title="Current upload speed">Up/s</th><th title="Peer connections served">#Peers</th><th>Status</th><th></th></tr>
        </thead>
        <tbody>
          {#each TABLES as t, i (t.key)}
            {#if firstOfApp(t, i)}<tr class="app-group"><td colspan="12">{t.app}</td></tr>{/if}
            {@const existing = seedByTable[t.key]}
            {@const busy = seedBusy[t.key]}
            {@const active = existing && seedingSet.has(existing.id)}
            {@const info = existing ? activeSeedInfo.get(existing.id) : null}
            <tr>
              <td>
                <label class="seed-toggle">
                  <input type="checkbox" checked={!!existing} onchange={() => handleToggleSeed(t.key)} disabled={busy} />
                  {t.label}
                </label>
              </td>
              <td>
                {#if existing}
                  <span class="flavor-badge small" class:ids={existing.flavor === 'ids'} class:data={existing.flavor === 'data'}>{existing.flavor}</span>
                {:else}
                  <span class="radio-group compact">
                    <label><input type="radio" value="ids" bind:group={seedSettings[t.key].flavor} /> ids</label>
                    <label><input type="radio" value="data" bind:group={seedSettings[t.key].flavor} /> data</label>
                  </span>
                {/if}
              </td>
              <td>
                {#if existing}
                  <span class="ts-col">{existing.time_from ? fmtDate(existing.time_from) : 'all'}</span>
                {:else}
                  <input type="datetime-local" class="seed-time-input" bind:value={seedSettings[t.key].from} />
                {/if}
              </td>
              <td>
                {#if existing}
                  <span class="ts-col">{existing.time_to ? fmtDate(existing.time_to) : 'all'}</span>
                {:else}
                  <input type="datetime-local" class="seed-time-input" bind:value={seedSettings[t.key].to} />
                {/if}
              </td>
              <td class="num">{existing ? (existing.row_count || 0).toLocaleString() : '—'}</td>
              <td class="ts-col">{existing ? fmtAgo(existing.created_at) : '—'}</td>
              <td class="num">{existing ? fmtBytes(info?.size || existing.byte_size || 0) : '—'}</td>
              <td class="num">{info?.uploaded ? fmtBytes(info.uploaded) : '—'}</td>
              <td class="num">{info?.uploadSpeed ? fmtBytes(info.uploadSpeed) + '/s' : '—'}</td>
              <td class="num">{info?.wires ? info.wires : '—'}</td>
              <td>
                {#if active}
                  <span class="seed-status seeding">seeding{info?.numPeers ? ` (${info.numPeers}p)` : ''}</span>
                {:else if existing}
                  <span class="seed-status idle">idle</span>
                {:else}
                  <span class="hint">—</span>
                {/if}
              </td>
              <td class="seed-actions-cell">
                {#if existing}
                  {#if active}
                    <button class="action-btn small" onclick={() => handleDeactivateSeed(existing.id)} disabled={p2pBusy || busy}>Stop</button>
                  {:else}
                    <button class="action-btn small" onclick={() => handleActivateSeed(existing.id)} disabled={p2pBusy || !p2pState.active || busy}>Seed</button>
                  {/if}
                  <button class="action-btn small" onclick={() => handleRecreateSeed(t.key)} disabled={busy} title="Recreate with new settings">Recreate</button>
                  <button class="action-btn small" class:on={histOpen.has(existing.id)} onclick={() => toggleHist(existing.id)}
                          title="Rows per day: this seed vs our table (one query over the table, only while open)">Histogram</button>
                {/if}
              </td>
            </tr>
            {#if existing && histOpen.has(existing.id)}
              <tr class="hist-row">
                <td colspan="12">
                  <SeedHistogram seedId={existing.id} />
                </td>
              </tr>
            {/if}
          {/each}
        </tbody>
      </table>
    </div>

    <!-- Auto-download config (per-table) -->
    <div class="section">
      <h3>Auto-download</h3>
      <table class="result-table compact auto-dl-tbl">
        <thead>
          <tr>
            <th></th>
            <th>Flavors</th>
            <th class="num" title="Minimum new/newer rows before auto-downloading">Min diff</th>
            <th class="num" title="Minimum minutes between re-downloads">Interval min</th>
          </tr>
        </thead>
        <tbody>
          {#each TABLES as t, i (t.key)}
            {#if firstOfApp(t, i)}<tr class="app-group"><td colspan="4">{t.app}</td></tr>{/if}
            {@const cfg = { enabled: true, flavors: ['ids'], minDiffRows: 200, minIntervalMs: 7200000, ...(p2pState.autoDownloadConfig?.[t.key] || {}) }}
            <tr>
              <td>
                <label class="seed-toggle">
                  <input type="checkbox" checked={cfg.enabled}
                    onchange={(e) => p2p.setAutoDownload({ [t.key]: { enabled: e.target.checked } })} />
                  {t.label}
                </label>
              </td>
              <td>
                {#if cfg.enabled}
                  <label class="adl-flavor">
                    <input type="checkbox" checked={cfg.flavors.includes('ids')}
                      onchange={(e) => {
                        const f = new Set(cfg.flavors);
                        e.target.checked ? f.add('ids') : f.delete('ids');
                        p2p.setAutoDownload({ [t.key]: { flavors: [...f] } });
                      }} /> ids
                  </label>
                  <label class="adl-flavor">
                    <input type="checkbox" checked={cfg.flavors.includes('data')}
                      onchange={(e) => {
                        const f = new Set(cfg.flavors);
                        e.target.checked ? f.add('data') : f.delete('data');
                        p2p.setAutoDownload({ [t.key]: { flavors: [...f] } });
                      }} /> data
                  </label>
                {:else}
                  <span class="hint">—</span>
                {/if}
              </td>
              <td class="num">
                {#if cfg.enabled}
                  <input type="number" class="ar-input" min="0" value={cfg.minDiffRows}
                    onchange={(e) => p2p.setAutoDownload({ [t.key]: { minDiffRows: Math.max(0, parseInt(e.target.value) || 0) } })} />
                {:else}
                  <span class="hint">—</span>
                {/if}
              </td>
              <td class="num">
                {#if cfg.enabled}
                  <input type="number" class="ar-input" min="0" step="1" value={Math.round(cfg.minIntervalMs / 60000)}
                    onchange={(e) => p2p.setAutoDownload({ [t.key]: { minIntervalMs: Math.max(0, parseInt(e.target.value) || 120) * 60000 } })} />
                {:else}
                  <span class="hint">—</span>
                {/if}
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>

    <!-- Peer seeds flat table -->
    {#if peerEntries.length > 0}
      <div class="section">
        <h3>Peer Seeds</h3>
        <div class="tl-legend peer-legend">
          Analysis: <span class="an-new">N</span>new
          <span class="an-newer">+</span>newer
          <span class="an-older">-</span>older
          <span class="an-same">=</span>same
        </div>
        {#if flatPeerSeeds.length > 0}
          <table class="result-table compact peer-seeds-tbl">
            <thead>
              <tr>
                <th class="sortable" onclick={() => togglePeerSort('peer')}>Peer{sortIndicator('peer')}</th>
                <th class="sortable" onclick={() => togglePeerSort('table')}>Table{sortIndicator('table')}</th>
                <th class="sortable num" onclick={() => togglePeerSort('rows')}>Rows{sortIndicator('rows')}</th>
                <th class="sortable" onclick={() => togglePeerSort('range')}>Range{sortIndicator('range')}</th>
                <th class="sortable" onclick={() => togglePeerSort('created')}>Created{sortIndicator('created')}</th>
                <th class="sortable" onclick={() => togglePeerSort('firstSeen')}>First seen{sortIndicator('firstSeen')}</th>
                <th class="sortable" onclick={() => togglePeerSort('lastSeen')}>Last seen{sortIndicator('lastSeen')}</th>
                <th>IDS</th>
                <th>Data</th>
                <th class="num an-new" title="New tokens — not in local DB">New</th>
                <th class="num an-newer" title="Newer — token exists locally, peer's row is newer">Newer</th>
                <th class="num an-older" title="Older — token exists locally, peer's row is older">Older</th>
                <th class="num an-same" title="Same — exact (token, seen_at) already present">Same</th>
                <th class="num an-middle" title="Middle — within local time range, not exact">Middle</th>
              </tr>
            </thead>
            <tbody>
              {#each flatPeerSeeds as ps, i (ps.gkey)}
                {#if groupedByApp && (i === 0 || flatPeerSeeds[i - 1].app !== ps.app)}
                  <tr class="app-group"><td colspan="15">{ps.app}</td></tr>
                {/if}
                {@const idsKey = ps.ids ? `${ps.peerId}:${ps.ids.id}` : null}
                {@const dataKey = ps.data ? `${ps.peerId}:${ps.data.id}` : null}
                {@const idsTFKey = ps.ids ? `${ps.table}:ids` : null}
                {@const dataTFKey = ps.data ? `${ps.table}:data` : null}
                {@const idsAnalysis = (idsKey ? peerSeedAnalysis[idsKey] : null) || (idsTFKey ? peerSeedAnalysisTF[idsTFKey] : null)}
                {@const dataAnalysis = (dataKey ? peerSeedAnalysis[dataKey] : null) || (dataTFKey ? peerSeedAnalysisTF[dataTFKey] : null)}
                {@const aTable = idsAnalysis?.stats ? Object.values(idsAnalysis.stats.tables || {})[0] : null}
                {@const idsDl = idsKey ? downloadsByKey.get(idsKey) : null}
                {@const dataDl = dataKey ? downloadsByKey.get(dataKey) : null}
                {@const rows = ps.data?.rows || ps.ids?.rows || 0}
                {@const timeFrom = ps.ids?.timeFrom || ps.data?.timeFrom}
                {@const timeTo = ps.ids?.timeTo || ps.data?.timeTo}
                {@const peerLabel = p2pState.peerLabels?.[ps.peerId]}
                {@const createdAt = ps.ids?.createdAt || ps.data?.createdAt}
                <tr>
                  <td class="peer-col" title={ps.peerId}>{peerLabel || ps.peerDisplayName || ps.peerId.slice(0, 8)}</td>
                  <td>{shortName(ps.table)}</td>
                  <td class="num">{rows.toLocaleString()}</td>
                  <td class="range">{timeFrom ? fmtDate(timeFrom) : ''}{timeFrom || timeTo ? ' — ' : ''}{timeTo ? fmtDate(timeTo) : ''}</td>
                  <td class="ts-col" title={createdAt || ''}>{fmtAgo(createdAt)}</td>
                  <td class="ts-col" title={ps.peerFirstSeen || ''}>{fmtAgo(ps.peerFirstSeen)}</td>
                  <td class="ts-col" title={ps.peerLastSeen || ''}>{fmtAgo(ps.peerLastSeen)}</td>
                  <!-- IDS column -->
                  <td class="dl-cell">
                    {#if !ps.ids}
                      <span class="hint">—</span>
                    {:else if idsDl}
                      {#if idsDl.phase === 'connecting'}
                        <span class="seed-st st-progress">connecting</span>
                      {:else if idsDl.total}
                        <span class="seed-st st-progress">{(idsDl.progress * 100).toFixed(0)}%</span>
                      {:else}
                        <span class="seed-st st-progress">waiting</span>
                      {/if}
                    {:else if idsAnalysis?.stats}
                      <span class="seed-st st-done">done</span>
                    {:else if idsAnalysis?.error}
                      <button class="seed-st st-failed" title={`${idsAnalysis.error}\n\n— click to retry —`}
                        onclick={() => p2p.downloadFromSeed(ps.peerId, ps.ids)}>failed ↻</button>
                    {:else}
                      {@const idsQ = idsKey ? dlQueueByKey.get(idsKey) : null}
                      {#if idsQ}
                        <button class="seed-st st-pending" title="Queue position #{idsQ.position}{idsQ.boosted ? ' (boosted)' : ''} — click to boost"
                          onclick={() => p2p.boostDownload(idsKey)}>
                          #{idsQ.position}{idsQ.boosted ? '↑' : ''}
                        </button>
                      {:else}
                        {@const idsTblCfg = { enabled: true, flavors: ['ids'], minDiffRows: 200, minIntervalMs: 7200000, ...(p2pState.autoDownloadConfig?.[ps.table] || {}) }}
                        {#if idsTblCfg.enabled && idsTblCfg.flavors.includes('ids')}
                          <button class="seed-st st-auto-pending" onclick={() => p2p.downloadFromSeed(ps.peerId, ps.ids)} title="Auto-download enabled for IDS — waiting for schedule.&#10;Click to download now (bypass the min-diff/interval wait).">auto ↓</button>
                        {:else}
                          <button class="seed-st st-avail" onclick={() => p2p.downloadFromSeed(ps.peerId, ps.ids)} title="Download IDS ({(ps.ids.rows || 0).toLocaleString()} rows)">avail</button>
                        {/if}
                      {/if}
                    {/if}
                  </td>
                  <!-- Data column -->
                  <td class="dl-cell">
                    {#if !ps.data}
                      <span class="hint">—</span>
                    {:else if dataDl}
                      {#if dataDl.phase === 'connecting'}
                        <span class="seed-st st-progress">connecting</span>
                      {:else if dataDl.total}
                        <span class="seed-st st-progress">{(dataDl.progress * 100).toFixed(0)}%</span>
                      {:else}
                        <span class="seed-st st-progress">waiting</span>
                      {/if}
                    {:else if dataAnalysis?.stats}
                      {#if dataAnalysis.partial}
                        {@const errs = (dataAnalysis.errors || []).map(e => `${e.rows ? e.rows.toLocaleString() + ' rows: ' : ''}${e.error}`).join('\n')}
                        <button class="seed-st st-partial" title={`Partial import — ${(dataAnalysis.inserted || 0).toLocaleString()} ok, ${(dataAnalysis.failed || 0).toLocaleString()} failed${dataAnalysis.skipped ? ', ' + dataAnalysis.skipped.toLocaleString() + ' skipped' : ''}\n\n${errs || 'reason unknown'}\n\n— click to retry —`}
                          onclick={() => handleDlAndAnalyze(ps.peerId, ps.data)}>
                          {(dataAnalysis.inserted || 0).toLocaleString()}✓/{(dataAnalysis.failed || 0).toLocaleString()}✗ ↻
                        </button>
                      {:else if dataAnalysis.ingested}
                        <span class="seed-st st-done" title={`Imported ${(dataAnalysis.inserted || 0).toLocaleString()} rows${dataAnalysis.analyzedAt ? ` — ${fmtAgo(dataAnalysis.analyzedAt)}` : ''}`}>imported</span>
                      {:else if dataAnalysis.skippedIngest}
                        <span class="seed-st st-skip" title="Downloaded — no new/newer rows to import">no new</span>
                      {:else}
                        <span class="seed-st st-done">done</span>
                      {/if}
                    {:else if dataAnalysis?.error}
                      <button class="seed-st st-failed" title={`${dataAnalysis.error}\n\n— click to retry —`}
                        onclick={() => handleDlAndAnalyze(ps.peerId, ps.data)}>failed ↻</button>
                    {:else}
                      {@const dataQ = dataKey ? dlQueueByKey.get(dataKey) : null}
                      {#if dataQ}
                        <button class="seed-st st-pending" title="Queue position #{dataQ.position}{dataQ.boosted ? ' (boosted)' : ''} — click to boost"
                          onclick={() => p2p.boostDownload(dataKey)}>
                          #{dataQ.position}{dataQ.boosted ? '↑' : ''}
                        </button>
                      {:else}
                        {@const tblCfg = { enabled: true, flavors: ['ids'], minDiffRows: 200, minIntervalMs: 7200000, ...(p2pState.autoDownloadConfig?.[ps.table] || {}) }}
                        {#if tblCfg.enabled && tblCfg.flavors.includes('data')}
                          <button class="seed-st st-auto-pending" onclick={() => handleDlAndAnalyze(ps.peerId, ps.data)} title="Auto-download enabled for data — waiting for schedule.&#10;Click to import now (bypass the min-diff/interval wait).">auto ↓</button>
                        {:else}
                          <button class="seed-st st-avail" onclick={() => handleDlAndAnalyze(ps.peerId, ps.data)} title="Download data ({(ps.data.rows || 0).toLocaleString()} rows)">avail</button>
                        {/if}
                      {/if}
                    {/if}
                  </td>
                  <!-- Analysis: one column per metric (new / newer / older / same / middle).
                       Click any value to expand the histogram. -->
                  {#if aTable}
                    <td class="num an-new clickable" onclick={() => { expandedPeerSeed = expandedPeerSeed === ps.gkey ? null : ps.gkey; }} title="New tokens (not in local DB) — click to expand">{(aTable.newTokenCount || 0).toLocaleString()}</td>
                    <td class="num an-newer clickable" onclick={() => { expandedPeerSeed = expandedPeerSeed === ps.gkey ? null : ps.gkey; }} title="Newer than local — click to expand">{(aTable.newerCount || 0).toLocaleString()}</td>
                    <td class="num an-older clickable" onclick={() => { expandedPeerSeed = expandedPeerSeed === ps.gkey ? null : ps.gkey; }} title="Older than local — click to expand">{(aTable.olderCount || 0).toLocaleString()}</td>
                    <td class="num an-same clickable" onclick={() => { expandedPeerSeed = expandedPeerSeed === ps.gkey ? null : ps.gkey; }} title="Exact match already present — click to expand">{(aTable.sameCount || 0).toLocaleString()}</td>
                    <td class="num an-middle clickable" onclick={() => { expandedPeerSeed = expandedPeerSeed === ps.gkey ? null : ps.gkey; }} title="Within local range, not exact — click to expand">{(aTable.middleCount || 0).toLocaleString()}</td>
                  {:else if idsAnalysis?.error}
                    <td class="dl-error" colspan="5" title={idsAnalysis.error}>{idsAnalysis.error.length > 40 ? idsAnalysis.error.slice(0, 40) + '...' : idsAnalysis.error}</td>
                  {:else if idsAnalysis?.stats}
                    <td class="analysis-ts" colspan="5">{fmtDate(idsAnalysis.analyzedAt)}</td>
                  {:else}
                    <td class="hint" colspan="5">—</td>
                  {/if}
                </tr>
                {#if expandedPeerSeed === ps.gkey && idsAnalysis?.stats}
                  {@const exStats = withHistograms(idsAnalysis).stats}
                  {@const exTable = Object.values(exStats.tables || {})[0]}
                  {#if exTable}
                    {@const exTotal = (exTable.newTokenCount || 0) + (exTable.newerCount || 0) + (exTable.olderCount || 0) + (exTable.sameCount || 0) + (exTable.middleCount || 0)}
                    <tr class="analysis-expand-row">
                      <td colspan="15">
                        <div class="analysis-detail analysis-detail-wide">
                          {#if exTable.histRange}
                            <canvas
                              class="timeline-canvas analysis-timeline"
                              style="height:80px"
                              use:initTimeline={exTable}
                              onmousemove={onCanvasMove}
                              onmouseleave={onCanvasLeave}
                            ></canvas>
                            <div class="timeline-range analysis-range">
                              <span>{fmtDate(exTable.histRange[0])}</span>
                              <span class="tl-legend">
                                <i style="background:{TYPE_COLORS.new}"></i>new
                                <i style="background:{TYPE_COLORS.newer}"></i>newer
                                <i style="background:{TYPE_COLORS.older}"></i>older
                                <i style="background:{TYPE_COLORS.middle}"></i>mid
                                <i style="background:{TYPE_COLORS.same}"></i>same
                                <i style="background:{LOCAL_COLOR}"></i>local
                              </span>
                              <span>{fmtDate(exTable.histRange[1])}</span>
                            </div>
                          {:else}
                            <div class="analysis-bar-large">
                              {#if exTable.newTokenCount > 0}<span class="ab-new" style="width:{(exTable.newTokenCount/exTotal)*100}%"></span>{/if}
                              {#if exTable.newerCount > 0}<span class="ab-newer" style="width:{(exTable.newerCount/exTotal)*100}%"></span>{/if}
                              {#if exTable.olderCount > 0}<span class="ab-older" style="width:{(exTable.olderCount/exTotal)*100}%"></span>{/if}
                              {#if (exTable.middleCount || 0) > 0}<span class="ab-middle" style="width:{((exTable.middleCount || 0)/exTotal)*100}%"></span>{/if}
                              {#if exTable.sameCount > 0}<span class="ab-same" style="width:{(exTable.sameCount/exTotal)*100}%"></span>{/if}
                            </div>
                          {/if}
                          <div class="analysis-legend">
                            <span><i class="sw" style="background:{TYPE_COLORS.new}"></i> <b>{(exTable.newTokenCount || 0).toLocaleString()}</b> new ({exTotal > 0 ? ((exTable.newTokenCount/exTotal)*100).toFixed(1) : 0}%)</span>
                            <span><i class="sw" style="background:{TYPE_COLORS.newer}"></i> <b>{(exTable.newerCount || 0).toLocaleString()}</b> newer ({exTotal > 0 ? ((exTable.newerCount/exTotal)*100).toFixed(1) : 0}%)</span>
                            <span><i class="sw" style="background:{TYPE_COLORS.older}"></i> <b>{(exTable.olderCount || 0).toLocaleString()}</b> older ({exTotal > 0 ? ((exTable.olderCount/exTotal)*100).toFixed(1) : 0}%)</span>
                            {#if (exTable.middleCount || 0) > 0}<span><i class="sw" style="background:{TYPE_COLORS.middle}"></i> <b>{(exTable.middleCount || 0).toLocaleString()}</b> mid ({exTotal > 0 ? (((exTable.middleCount || 0)/exTotal)*100).toFixed(1) : 0}%)</span>{/if}
                            <span><i class="sw" style="background:#ccc"></i> <b>{(exTable.sameCount || 0).toLocaleString()}</b> same ({exTotal > 0 ? ((exTable.sameCount/exTotal)*100).toFixed(1) : 0}%)</span>
                            <span class="analysis-ts">analyzed {fmtDate(idsAnalysis.analyzedAt)}</span>
                          </div>
                        </div>
                      </td>
                    </tr>
                  {/if}
                {/if}
              {/each}
            </tbody>
          </table>
        {:else}
          {@const noSeeds = peerEntries.every(([, c]) => !c.seeds?.length)}
          {#if noSeeds}
            <p class="hint">{peerEntries.length} peer(s) connected, no active seeds</p>
          {/if}
        {/if}
      </div>
    {/if}

    <!-- P2P log -->
    {#if p2pState.log?.length > 0}
      <pre class="log net-log">{[...p2pState.log].reverse().join('\n')}</pre>
    {/if}
  {/if}

  {#if tooltip}
    <div class="tooltip" style="left:{tooltip.x + 12}px;top:{tooltip.y - 8}px">{tooltip.text}</div>
  {/if}
</div>

<style>
  /* Engine Snapshots: a per-app group header row before each app's tables. */
  tr.app-group td { background: #eef1f7; color: #445; font-weight: 600; font-size: 11px;
    text-transform: uppercase; letter-spacing: 0.04em; padding: 4px 8px; border-top: 2px solid #c8d0e0; }
  .wrap { display: flex; flex-direction: column; gap: 12px; padding: 12px; }
  .page-head { display: flex; align-items: center; gap: 16px; }
  h2 { font-size: 14px; margin: 0; }
  h3 { font-size: 13px; margin: 0 0 6px; color: #444; }
  .sub-tabs { display: flex; gap: 4px; }
  .sub-tabs button {
    padding: 4px 12px;
    border: 1px solid #ccc;
    border-radius: 4px;
    background: #fff;
    cursor: pointer;
    font-size: 12px;
  }
  .sub-tabs button.on {
    background: #e8f0fe;
    border-color: #4688f1;
    color: #1a73e8;
    font-weight: 600;
  }
  .section {
    background: white;
    padding: 10px 12px;
    border: 1px solid #e0e0e0;
    border-radius: 6px;
  }
  .mode-grid { border-collapse: collapse; font-size: 13px; }
  .mode-grid th { font-weight: 600; padding: 2px 10px; text-align: center; color: #555; font-size: 12px; }
  .mode-grid th:first-child { text-align: left; }
  .mode-grid td { padding: 2px 10px; }
  .mode-grid .tbl-name { white-space: nowrap; }
  .mode-grid .radio-cell { text-align: center; }
  .mode-grid .since-rowid { width: 7.5em; margin-left: 4px; font-size: 0.85em; }
  .preview-count { font-variant-numeric: tabular-nums; white-space: nowrap; font-size: 12px; }
  .preview-range { font-size: 11px; color: #777; white-space: nowrap; }
  .preview-file { font-size: 10px; color: #888; font-family: monospace; word-break: break-all; max-width: 300px; }
  .time-range { display: flex; gap: 16px; flex-wrap: wrap; }
  .time-range label { font-size: 13px; display: flex; align-items: center; gap: 6px; }
  .time-range input { font-size: 12px; }
  .hint { font-size: 12px; color: #666; margin: 0 0 6px; }
  .file-list { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
  .file-tag {
    font-size: 11px;
    background: #f0f4f8;
    border: 1px solid #d0d7de;
    border-radius: 3px;
    padding: 2px 6px;
    color: #333;
  }
  .summary-line { font-size: 13px; margin: 0; }
  .opts { display: flex; flex-direction: column; gap: 4px; }
  .opts label { font-size: 13px; display: flex; align-items: center; gap: 6px; }
  .btn-row { display: flex; gap: 8px; align-items: center; }
  .action-btn {
    padding: 6px 16px;
    border: 1px solid #ccc;
    border-radius: 4px;
    background: #fff;
    cursor: pointer;
    font-size: 13px;
    align-self: flex-start;
  }
  .action-btn:disabled { opacity: 0.5; cursor: not-allowed; }
  .log {
    font-size: 12px;
    color: #555;
    padding: 6px 10px;
    background: #f0f8ff;
    border-radius: 4px;
    margin: 0;
    white-space: pre-wrap;
    line-height: 1.6;
  }
  .error {
    background: #fdd;
    color: #900;
    padding: 8px;
    border-radius: 4px;
    font-size: 12px;
  }
  .result-table { width: 100%; border-collapse: collapse; font-size: 13px; }
  .result-table th { text-align: left; padding: 4px 8px; border-bottom: 2px solid #ddd; font-weight: 600; color: #333; }
  .result-table th.num { text-align: right; }
  .result-table td { padding: 4px 8px; border-bottom: 1px solid #eee; }
  .result-table td:first-child { color: #444; }
  .num { text-align: right; font-weight: 600; font-variant-numeric: tabular-nums; }
  .num.new { color: #1a73e8; }
  .num.newer { color: #0d904f; }
  .num.older { color: #c26400; }
  .num.same { color: #666; }
  .num.ts { font-weight: 400; font-size: 12px; color: #777; white-space: nowrap; }
  .num.local-only { color: #9a3412; }

  /* ---- Snapshot run tab ---- */
  .snap-run-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; }
  .snap-run-head h3 { margin: 0 0 2px; }
  .snap-live { margin-top: 14px; }
  .snap-live h4 { margin: 0 0 6px; font-size: 13px; color: #555; }
  .snap-summary { margin-top: 12px; padding: 8px 12px; background: #e8f5ee; border: 1px solid #b6e0c8; border-radius: 6px; color: #0d5c37; }
  .hist-tbl { width: 100%; border-collapse: collapse; font-size: 13px; }
  .hist-tbl th { text-align: left; font-weight: 600; color: #666; border-bottom: 1px solid #ddd; padding: 6px 10px; }
  .hist-tbl th.num { text-align: right; }
  .hist-tbl td { padding: 6px 10px; border-bottom: 1px solid #f0f0f0; }
  .hist-tbl td.ts { color: #777; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .hist-tbl tr.err-row td { background: #fdf1f1; }
  .hist-tbl tr.detail-row td { background: #fafafa; padding: 8px 14px; }
  .status { display: inline-block; padding: 1px 8px; border-radius: 10px; font-size: 11px; font-weight: 600; }
  .status-ok { background: #d9f0e2; color: #0d7a45; }
  .status-error { background: #fbdcdc; color: #b3261e; }
  .status-running { background: #e3edfb; color: #1a56c4; }
  .mat-tag { display: inline-block; background: #ede4fb; color: #6a3fb5; font-size: 10px; font-weight: 700; padding: 0 5px; border-radius: 4px; vertical-align: middle; }
  .detail-grid { display: flex; flex-wrap: wrap; gap: 6px; }
  .chip { background: #f0f0f2; border-radius: 6px; padding: 3px 9px; font-size: 12px; color: #444; }
  .chip.mat { background: #f4eefc; }
  .link { background: none; border: 0; color: #1a56c4; cursor: pointer; padding: 0; font: inherit; text-decoration: underline; }
  .err { color: #b3261e; background: #fdeaea; border: 1px solid #f3c2c2; border-radius: 6px; padding: 8px 12px; margin: 10px 0; }
  .dump-hist-canvas {
    width: 100%; height: 60px;
    cursor: crosshair;
    border: 1px solid #e0e0e0; border-radius: 3px;
    background: #fafafa;
  }
  .timeline-wrap { margin-top: 8px; }
  .timeline-labels {
    display: flex; flex-direction: column; float: left; width: 36px;
    font-size: 10px; color: #888; line-height: 1;
  }
  .tl-label { height: 40px; display: flex; align-items: center; }
  .timeline-canvas {
    width: calc(100% - 40px); height: 80px;
    margin-left: 40px; cursor: crosshair;
    border: 1px solid #e0e0e0; border-radius: 3px;
    background: #fafafa;
  }
  .timeline-range {
    display: flex; justify-content: space-between; align-items: center;
    font-size: 10px; color: #888; margin-top: 2px; padding-left: 40px;
  }
  .tl-legend {
    display: flex; align-items: center; gap: 6px; font-size: 10px; color: #666;
  }
  .tl-legend i {
    display: inline-block; width: 8px; height: 8px; border-radius: 1px;
    margin-right: 1px;
  }
  .tooltip {
    position: fixed; z-index: 999; pointer-events: none;
    background: rgba(0,0,0,0.82); color: #fff;
    font-size: 11px; padding: 4px 8px; border-radius: 4px;
    white-space: nowrap;
  }
  /* Network tab styles */
  .net-header { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .net-status { font-size: 13px; color: #444; }
  .name-btn {
    background: none; border: none; border-bottom: 1px dashed #888; cursor: pointer;
    font: inherit; color: inherit; padding: 0 2px; margin: 0;
  }
  .name-btn:hover { border-bottom-color: #1a73e8; color: #1a73e8; }
  .name-input {
    font: inherit; border: 1px solid #1a73e8; border-radius: 3px;
    padding: 0 4px; width: 120px; outline: none;
  }
  .action-btn.small { padding: 2px 8px; font-size: 11px; }
  .action-btn.small.on { background: #e8f0fe; border-color: #1a73e8; color: #1a73e8; }
  .action-btn.danger { color: #c00; border-color: #daa; }
  .seeds-header { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
  .tp-up { color: #1a73e8; font-size: 11px; font-variant-numeric: tabular-nums; }
  .tp-down { color: #34a853; font-size: 11px; font-variant-numeric: tabular-nums; }
  .dl-slots h3 { margin: 0 0 6px; }
  .dl-slot { display: flex; align-items: center; gap: 8px; padding: 4px 0; font-size: 12px; }
  .dl-slot.active { color: #1a73e8; }
  .dl-slot-peer { font-weight: 600; min-width: 60px; }
  .dl-slot-table { min-width: 100px; }
  .dl-slot-phase { color: #888; min-width: 65px; text-transform: capitalize; }
  .dl-slot-progress { font-weight: 600; min-width: 36px; text-align: right; font-variant-numeric: tabular-nums; }
  .dl-slot-size { font-size: 11px; color: #666; font-variant-numeric: tabular-nums; }
  .dl-slot-speed { font-size: 11px; color: #555; font-variant-numeric: tabular-nums; min-width: 70px; }
  .dl-slot-peers { font-size: 11px; color: #888; }
  .dl-slot-cancel { background: none; border: none; cursor: pointer; color: #c00; font-size: 13px; padding: 0 4px; line-height: 1; }
  .dl-queue-summary { font-size: 11px; color: #666; padding: 4px 0; border-top: 1px solid #eee; margin-top: 4px; }
  .range-waits { margin-top: 6px; font-size: 11px; }
  .range-waits summary { cursor: pointer; color: #555; }
  .range-waits table { width: 100%; border-collapse: collapse; margin-top: 4px; }
  .range-waits th, .range-waits td { padding: 2px 6px; border-bottom: 1px solid #f0f0f0; text-align: left; }
  .range-waits td.num, .range-waits th.num { text-align: right; }
  .range-waits tr.long td { color: #b45309; }
  .dl-q-item { cursor: pointer; color: #1a73e8; }
  .dl-q-item:hover { text-decoration: underline; }
  .dl-q-item.boosted { font-weight: 600; }
  .auto-dl-tbl { font-size: 12px; }
  .auto-dl-tbl th { font-size: 11px; }
  .auto-dl-tbl td { padding: 3px 8px; }
  .adl-flavor { font-size: 11px; margin-right: 8px; cursor: pointer; display: inline-flex; align-items: center; gap: 3px; }
  .adl-flavor input { margin: 0; }
  .auto-reseed-controls { margin-left: auto; display: flex; align-items: center; gap: 10px; }
  .auto-reseed-toggle { font-size: 11px; color: #666; cursor: pointer; display: flex; align-items: center; gap: 4px; }
  .ar-field { font-size: 10px; color: #888; display: flex; align-items: center; gap: 3px; white-space: nowrap; }
  .ar-input { width: 52px; font-size: 11px; padding: 1px 4px; border: 1px solid #ccc; border-radius: 3px; text-align: right; }
  .seeds-header h3 { margin: 0; flex: 1; }
  .refresh-countdown { font-size: 10px; color: #999; font-variant-numeric: tabular-nums; min-width: 24px; }
  .seed-grid td { vertical-align: middle; }
  .seed-toggle { font-size: 12px; display: flex; align-items: center; gap: 6px; cursor: pointer; white-space: nowrap; }
  .seed-time-input { font-size: 11px; padding: 1px 3px; width: 140px; }
  .seed-actions-cell { white-space: nowrap; }
  .seed-actions-cell .action-btn { margin-left: 2px; }
  .hist-row td { padding: 0 8px 6px !important; border-bottom: 2px solid #e0e0e0; }
  .radio-group { display: flex; gap: 8px; }
  .radio-group label { flex-direction: row; align-items: center; gap: 3px; cursor: pointer; }
  .radio-group.compact { gap: 4px; font-size: 11px; }
  .radio-group.compact label { gap: 2px; }
  .flavor-badge {
    display: inline-block; padding: 1px 6px; border-radius: 3px;
    font-size: 10px; font-weight: 600; text-transform: uppercase;
  }
  .flavor-badge.ids { background: #e8f0fe; color: #1a73e8; }
  .flavor-badge.data { background: #e6f4ea; color: #0d904f; }
  .flavor-badge.small { font-size: 9px; padding: 0 4px; }
  .seed-status { font-size: 11px; }
  .seed-status.seeding { color: #0d904f; font-weight: 600; }
  .seed-status.idle { color: #999; }
  .range { font-size: 12px; color: #666; white-space: nowrap; }
  .result-table.compact { font-size: 12px; }
  .result-table.compact td { padding: 2px 8px; }
  .dl-cell { white-space: nowrap; text-align: center; }
  /* Peer seeds flat table */
  .peer-seeds-tbl th.sortable { cursor: pointer; user-select: none; white-space: nowrap; }
  .peer-seeds-tbl th.sortable:hover { color: #1a73e8; }
  .peer-col { font-family: monospace; font-size: 11px; color: #666; }
  .ts-col { font-size: 11px; color: #777; white-space: nowrap; }
  .analysis-col { font-size: 11px; white-space: nowrap; }
  .analysis-summary { font-variant-numeric: tabular-nums; }
  .peer-legend { margin: -2px 0 6px; }
  .an-new { color: #1a73e8; font-weight: 600; }
  .an-newer { color: #0d904f; font-weight: 600; }
  .an-older { color: #c26400; font-weight: 600; }
  .an-middle { color: #8b5cf6; font-weight: 600; }
  .an-same { color: #999; }
  /* Per-metric analysis columns: color the header + numeric cell, click to expand. */
  th.an-new, td.an-new { color: #1a73e8; }
  th.an-newer, td.an-newer { color: #0d904f; }
  th.an-older, td.an-older { color: #c26400; }
  th.an-same, td.an-same { color: #999; }
  th.an-middle, td.an-middle { color: #8b5cf6; }
  td.an-new, td.an-newer, td.an-older, td.an-same, td.an-middle { font-weight: 600; font-variant-numeric: tabular-nums; }
  td.clickable { cursor: pointer; }
  td.clickable:hover { background: rgba(0,0,0,0.04); }
  .analysis-ts { color: #999; font-size: 10px; margin-left: 4px; }
  .busy-label { font-size: 11px; color: #1a73e8; font-style: italic; }
  .dl-error { display: block; font-size: 10px; color: #c00; max-width: 160px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; cursor: help; }
  /* Seed state badges (ids/data columns) */
  .seed-st {
    display: inline-block; font-size: 10px; font-weight: 600; text-transform: uppercase;
    padding: 0 5px; border-radius: 3px; line-height: 18px;
  }
  .st-done { background: #e6f4ea; color: #0d904f; }
  .st-skip { background: #f3f3f3; color: #888; }
  .st-pending { background: #e8f0fe; color: #1a73e8; border: none; cursor: pointer; font: inherit; }
  button.st-pending:hover { background: #d2e3fc; }
  .st-progress { background: #fff3e0; color: #e65100; }
  .st-failed { background: #fce8e6; color: #c00; cursor: help; }
  .st-partial { background: #fef7e0; color: #b06000; cursor: help; white-space: nowrap; }
  .st-avail {
    background: none; border: 1px dashed #aaa; color: #666; cursor: pointer;
    font: inherit; font-size: 10px; font-weight: 600; text-transform: uppercase;
    padding: 0 5px; border-radius: 3px; line-height: 16px;
  }
  .st-avail:hover { border-color: #1a73e8; color: #1a73e8; }
  .st-auto-pending {
    background: #f3e8fd; color: #7b1fa2; border: none; cursor: pointer;
    font: inherit; font-size: 10px; font-weight: 600; text-transform: uppercase;
    padding: 0 5px; border-radius: 3px; line-height: 18px;
  }
  button.st-auto-pending:hover { background: #e7d2fb; }
  /* Analysis bar (inline stacked bar in peer seeds table) */
  .analysis-bar-btn {
    background: none; border: none; cursor: pointer; padding: 0; margin: 0;
    display: inline-flex; align-items: center; gap: 6px; font: inherit;
  }
  .analysis-bar-btn:hover { opacity: 0.8; }
  .analysis-bar, .analysis-bar-large {
    display: inline-flex; height: 10px; border-radius: 2px; overflow: hidden;
    border: 1px solid #ddd;
  }
  .analysis-bar-large { height: 20px; width: 100%; border-radius: 3px; }
  .ab-new { background: #1a73e8; }
  .ab-newer { background: #0d904f; }
  .ab-older { background: #c26400; }
  .ab-middle { background: #8b5cf6; }
  .ab-same { background: #ddd; }
  .analysis-expand-row td { padding: 4px 8px 8px !important; border-bottom: 2px solid #e0e0e0; }
  .analysis-detail { max-width: 500px; }
  .analysis-detail-wide { max-width: 100%; }
  .analysis-timeline { width: 100%; margin-left: 0; }
  .analysis-range { padding-left: 0; }
  .analysis-legend {
    display: flex; flex-wrap: wrap; gap: 8px 16px; font-size: 11px; color: #555; margin-top: 4px;
  }
  .analysis-legend .sw { display: inline-block; width: 10px; height: 10px; border-radius: 2px; vertical-align: -1px; margin-right: 2px; }
  .net-log { max-height: 200px; overflow-y: auto; }
  /* Peer list */
  .peer-list { display: flex; flex-wrap: wrap; gap: 6px; }
  .peer-chip {
    display: flex; align-items: center; gap: 6px;
    padding: 4px 10px; border: 1px solid #d0d7de; border-radius: 4px;
    background: #f8f9fa; font-size: 12px;
  }
  .peer-name-btn {
    background: none; border: none; border-bottom: 1px dashed #888; cursor: pointer;
    font: inherit; font-weight: 600; color: #333; padding: 0; margin: 0;
  }
  .peer-name-btn:hover { border-bottom-color: #1a73e8; color: #1a73e8; }
  .peer-label-input {
    font: inherit; border: 1px solid #1a73e8; border-radius: 3px;
    padding: 0 4px; width: 100px; outline: none; font-size: 12px;
  }
  .peer-display-hint { font-size: 11px; color: #888; }
  .peer-seeds-count { font-size: 11px; color: #666; }
  .peer-ts { font-size: 10px; color: #999; }
</style>
