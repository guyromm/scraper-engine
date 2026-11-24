<script>
  // Config export / import — engine + app CONFIGURATION portability. Export selected config entities
  // to a JSON file; import a JSON file with a per-entity / per-row / per-field analysis and explicit
  // prompting for what to apply. DEFAULT import rule: a NEW row is imported; for a CHANGED existing
  // row, a field whose LOCAL value is NULL is filled from the file (default ON), a field whose local
  // value is already set is LEFT ALONE (default OFF — user can tick to overwrite).
  import { onMount } from 'svelte';
  import * as cfg from '../lib/config-io.js';
  import { getHashParam, setHashParam } from '../lib/hashstate.js';

  let mode = $state('export');       // 'export' | 'import' — persisted in the hash (cmode)
  let listing = $state(null);        // { engine:[...], apps:{slug:{name,entities:[...]}} }
  let sel = $state({});              // export selection: "engine:<id>" / "app:<slug>:<id>" → bool
  let busy = $state('');
  let note = $state(null);           // { ok, msg }

  // Import state.
  let analysis = $state(null);       // result of cfg.analyze
  let importedDoc = $state(null);    // the raw uploaded doc (needed to build decisions on apply)
  let pick = $state({});             // per-row/field selection: rowKey → { include, fields:{col:bool} }
  let applyResult = $state(null);
  let showIdentical = $state({});    // entityKey → bool: reveal the folded identical rows
  let dragOver = $state(false);      // drag-and-drop hover state

  const entKey = (scope, slug, id) => scope === 'engine' ? `engine:${id}` : `app:${slug}:${id}`;
  const rowKey = (scope, slug, id, k) => `${entKey(scope, slug, id)}#${k}`;
  // Group the analysis by SCOPE (engine + one per app) → each scope has entity SUB-sections.
  const scopeGroups = $derived(analysis ? [
    { scope: 'engine', slug: null, title: 'Engine', entMap: analysis.engine },
    ...Object.entries(analysis.apps || {}).map(([s, a]) => ({ scope: 'app', slug: s, title: a.name || s, entMap: a.entities })),
  ] : []);

  async function loadList() {
    busy = 'list'; note = null;
    try {
      listing = await cfg.listEntities();
      // default: select every entity for export
      const s = {};
      for (const e of listing.engine || []) s[entKey('engine', null, e.id)] = true;
      for (const [slug, app] of Object.entries(listing.apps || {})) for (const e of app.entities) s[entKey('app', slug, e.id)] = true;
      sel = s;
    } catch (e) { note = { ok: false, msg: e.message }; }
    busy = '';
  }
  onMount(async () => {
    const m = getHashParam('cmode'); if (m === 'import') mode = 'import';
    await loadList();
  });
  function setMode(m) { mode = m; setHashParam('cmode', m === 'export' ? '' : m); note = null; applyResult = null; }

  // ---- EXPORT SELECTION HELPERS ----
  // Every selectable entity key, flat — used by the global select-all/none.
  function allEntKeys() {
    const ks = [];
    for (const e of listing?.engine || []) ks.push(entKey('engine', null, e.id));
    for (const [slug, app] of Object.entries(listing?.apps || {})) for (const e of app.entities) ks.push(entKey('app', slug, e.id));
    return ks;
  }
  function groupEntKeys(scope, slug) {
    if (scope === 'engine') return (listing?.engine || []).map(e => entKey('engine', null, e.id));
    return (listing?.apps?.[slug]?.entities || []).map(e => entKey('app', slug, e.id));
  }
  // Set a batch of keys on/off (reassign sel so Svelte sees the change).
  function setKeys(keys, on) { const s = { ...sel }; for (const k of keys) s[k] = on; sel = s; }
  function selectAll(on) { setKeys(allEntKeys(), on); }
  function selectGroup(scope, slug, on) { setKeys(groupEntKeys(scope, slug), on); }
  // Count selected (for the footer + a "mixed" group state).
  const selCount = $derived(allEntKeys().filter(k => sel[k]).length);
  const selTotal = $derived(allEntKeys().length);
  function groupState(scope, slug) {
    const ks = groupEntKeys(scope, slug); if (!ks.length) return 'none';
    const on = ks.filter(k => sel[k]).length;
    return on === 0 ? 'none' : on === ks.length ? 'all' : 'some';
  }

  // Human-readable byte size.
  function fmtSize(n) {
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / (1024 * 1024)).toFixed(2) + ' MB';
  }

  // ---- EXPORT ----
  async function doExport() {
    busy = 'export'; note = null;
    try {
      const selection = { engine: [], apps: {} };
      for (const e of listing.engine || []) if (sel[entKey('engine', null, e.id)]) selection.engine.push(e.id);
      for (const [slug, app] of Object.entries(listing.apps || {})) {
        const ids = app.entities.filter(e => sel[entKey('app', slug, e.id)]).map(e => e.id);
        if (ids.length) selection.apps[slug] = ids;
      }
      if (!selection.engine.length && !Object.keys(selection.apps).length) {
        note = { ok: false, msg: 'Nothing selected — tick at least one entity to export.' };
        busy = ''; return;
      }
      const doc = await cfg.exportConfig(selection);
      const json = JSON.stringify(doc, null, 2);
      const blob = new Blob([json], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `config-${(doc.exportedAt || '').replace(/[:.]/g, '-').slice(0, 19) || 'export'}.json`;
      a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      // Report what actually landed in the file: size + per-scope row totals (not just entity counts).
      const nEng = selection.engine.length, nApp = Object.values(selection.apps).reduce((a, b) => a + b.length, 0);
      const engRows = Object.values(doc.engine || {}).reduce((t, e) => t + (e.rows?.length || 0), 0);
      const appRows = Object.values(doc.apps || {}).reduce((t, a2) => t + Object.values(a2.entities || {}).reduce((u, e) => u + (e.rows?.length || 0), 0), 0);
      note = { ok: true, msg: `Downloaded ${a.download} — ${fmtSize(blob.size)}, ${nEng + nApp} entities (${engRows + appRows} rows).` };
    } catch (e) { note = { ok: false, msg: e.message }; }
    busy = '';
  }

  // ---- IMPORT ----
  function onFile(ev) { const f = ev.target.files?.[0]; if (f) analyzeFile(f); ev.target.value = ''; }
  function onDrop(ev) {
    ev.preventDefault(); dragOver = false;
    const f = ev.dataTransfer?.files?.[0]; if (f) analyzeFile(f);
  }
  async function analyzeFile(file) {
    busy = 'analyze'; note = null; analysis = null; applyResult = null; pick = {}; showIdentical = {};
    try {
      const text = await file.text();
      const doc = JSON.parse(text);
      importedDoc = doc;
      analysis = await cfg.analyze(doc);
      // Seed default selections: new rows ON; changed rows ON with only the NULL-local fields ticked.
      const p = {};
      const seedScope = (scope, slug, entMap) => {
        for (const [id, ent] of Object.entries(entMap || {})) {
          if (ent.missing) continue;
          for (const r of ent.rows || []) {
            if (r.status === 'identical') continue;
            const rk = rowKey(scope, slug, id, r.key);
            const fields = {};
            if (r.status === 'changed') for (const f of r.fields) fields[f.col] = !!f.localNull;   // default: fill blanks only
            p[rk] = { include: true, fields };
          }
        }
      };
      seedScope('engine', null, analysis.engine);
      for (const [slug, app] of Object.entries(analysis.apps || {})) seedScope('app', slug, app.entities);
      pick = p;
    } catch (e) { note = { ok: false, msg: 'Could not read file: ' + e.message }; }
    busy = '';
  }

  function toggleRow(rk) { pick[rk] = { ...(pick[rk] || { fields: {} }), include: !(pick[rk]?.include) }; pick = { ...pick }; }
  function toggleField(rk, col) {
    const cur = pick[rk] || { include: true, fields: {} };
    pick[rk] = { ...cur, fields: { ...cur.fields, [col]: !cur.fields?.[col] } }; pick = { ...pick };
  }

  // Build the decisions array from `pick` + the analysis, then apply.
  async function doApply() {
    busy = 'apply'; note = null;
    const decisions = [];
    const build = (scope, slug, entMap) => {
      for (const [id, ent] of Object.entries(entMap || {})) {
        if (ent.missing) continue;
        for (const r of ent.rows || []) {
          const rk = rowKey(scope, slug, id, r.key);
          const chosen = pick[rk];
          if (!chosen?.include) continue;
          if (r.status === 'new') {
            decisions.push({ scope, slug, entityId: id, key: ent.key, action: 'insert', row: r.file });
          } else if (r.status === 'changed') {
            const fields = Object.entries(chosen.fields || {}).filter(([, v]) => v).map(([c]) => c);
            if (fields.length) decisions.push({ scope, slug, entityId: id, key: ent.key, action: 'update', row: r.file, fields });
          }
        }
      }
    };
    build('engine', null, analysis.engine);
    for (const [slug, app] of Object.entries(analysis.apps || {})) build('app', slug, app.entities);
    try {
      const res = await cfg.apply(decisions);
      applyResult = res?.results || [];
      const okN = applyResult.filter(r => r.ok).length, bad = applyResult.filter(r => !r.ok);
      note = { ok: bad.length === 0, msg: `Applied ${okN}/${applyResult.length} change(s)${bad.length ? ` — ${bad.length} failed` : ''}.` };
      analysis = null;   // re-upload to see the new state
    } catch (e) { note = { ok: false, msg: e.message }; }
    busy = '';
  }

  const fmt = (v) => v === null || v === undefined ? '∅' : (String(v).length > 40 ? String(v).slice(0, 40) + '…' : String(v));

  // Live VERDICT for a row given the current pick state:
  //   NEW           — row absent locally (inserted if included).
  //   KEPT ORIGINAL  — a changed/new row the user unchecked entirely (nothing applied).
  //   WILL OVERWRITE — an included changed row where at least one ticked field overwrites a NON-null local value.
  //   WILL FILL      — an included changed row that only fills null-local fields (no overwrite).
  //   IDENTICAL      — matches local, nothing to do.
  function verdict(scope, slug, id, r) {
    if (r.status === 'identical') return 'identical';
    const chosen = pick[rowKey(scope, slug, id, r.key)];
    if (!chosen?.include) return 'kept';
    if (r.status === 'new') return 'new';
    const ticked = r.fields.filter(f => chosen.fields?.[f.col]);
    if (!ticked.length) return 'kept';                              // included but no field ticked → nothing changes
    return ticked.some(f => !f.localNull) ? 'overwrite' : 'fill';
  }
  const VERDICT_LABEL = { identical: 'identical', kept: 'kept original', new: 'new', fill: 'will fill', overwrite: 'will overwrite' };
  // The value that WILL result for (row, col): the file value if that field is being applied, else local.
  function resultVal(scope, slug, id, r, col) {
    if (r.status === 'new') return r.file[col];
    const chosen = pick[rowKey(scope, slug, id, r.key)];
    const f = r.fields.find(x => x.col === col);
    if (!f) return r.local[col];                                   // unchanged field → stays local
    if (chosen?.include && chosen.fields?.[col]) return f.file;    // applied → file value
    return r.local[col];                                          // kept local
  }
  const isDiff = (r, col) => r.status === 'changed' && r.fields.some(f => f.col === col);
  const willApply = (scope, slug, id, r, col) => {
    if (r.status === 'new') return !!pick[rowKey(scope, slug, id, r.key)]?.include;
    const chosen = pick[rowKey(scope, slug, id, r.key)];
    return !!(chosen?.include && chosen.fields?.[col] && isDiff(r, col));
  };
</script>

<div class="cfg">
  <div class="head">
    <h2>Configuration</h2>
    <div class="tabs">
      <button class:on={mode==='export'} onclick={() => setMode('export')}>Export</button>
      <button class:on={mode==='import'} onclick={() => setMode('import')}>Import</button>
    </div>
  </div>
  <p class="hint">Move engine + app <b>configuration</b> (export remotes, collection targets, per-chat
    settings, feature toggles) between installs as JSON. Import matches on each entity's natural key and
    prompts what to apply — by default it fills blank fields and leaves existing values alone.</p>

  {#if note}<div class="banner {note.ok ? 'good' : 'bad'}">{note.msg}</div>{/if}

  {#if mode === 'export'}
    {#if listing}
      <div class="selbar">
        <span class="selcount">{selCount} / {selTotal} selected</span>
        <button class="linkbtn" onclick={() => selectAll(true)} disabled={selCount===selTotal}>Select all</button>
        <button class="linkbtn" onclick={() => selectAll(false)} disabled={selCount===0}>Select none</button>
      </div>
      <div class="entities">
        {#if listing.engine?.length}
        <div class="grp">
          <div class="grphd"><b>Engine</b>
            <span class="grpsel">
              <button class="linkbtn sm" onclick={() => selectGroup('engine', null, true)} disabled={groupState('engine',null)==='all'}>all</button>
              <button class="linkbtn sm" onclick={() => selectGroup('engine', null, false)} disabled={groupState('engine',null)==='none'}>none</button>
            </span>
          </div>
          {#each listing.engine as e (e.id)}
            <label class="ent"><input type="checkbox" bind:checked={sel[entKey('engine', null, e.id)]} />
              {e.label} <span class="cnt">({e.count})</span></label>
          {/each}
        </div>
        {/if}
        {#each Object.entries(listing.apps) as [slug, app] (slug)}
          <div class="grp">
            <div class="grphd"><b>{app.name}</b>
              <span class="grpsel">
                <button class="linkbtn sm" onclick={() => selectGroup('app', slug, true)} disabled={groupState('app',slug)==='all'}>all</button>
                <button class="linkbtn sm" onclick={() => selectGroup('app', slug, false)} disabled={groupState('app',slug)==='none'}>none</button>
              </span>
            </div>
            {#each app.entities as e (e.id)}
              <label class="ent"><input type="checkbox" bind:checked={sel[entKey('app', slug, e.id)]} />
                {e.label} <span class="cnt">({e.count})</span></label>
            {/each}
          </div>
        {/each}
      </div>
      <button class="primary" onclick={doExport} disabled={busy==='export' || selCount===0}>{busy==='export' ? 'Exporting…' : `⬇ Download config JSON (${selCount})`}</button>
    {:else}<p class="hint">{busy==='list' ? 'Loading…' : 'No config entities.'}</p>{/if}
  {:else}
    <!-- IMPORT: drag-and-drop OR click to choose a file -->
    <label class="drop" class:over={dragOver}
      ondragover={(e) => { e.preventDefault(); dragOver = true; }}
      ondragleave={() => dragOver = false}
      ondrop={onDrop}>
      <input type="file" accept="application/json,.json" onchange={onFile} />
      <span>{busy==='analyze' ? 'Analyzing…' : (dragOver ? 'Drop the config JSON here' : 'Drag a config JSON here, or click to choose…')}</span>
    </label>

    {#if analysis}
      {#each scopeGroups as g (g.scope + ':' + (g.slug || ''))}
        <div class="scope">
          <div class="scopehead">{g.title}</div>
          {#each Object.entries(g.entMap || {}) as [id, ent] (id)}
            {@const ek = entKey(g.scope, g.slug, id)}
            <div class="ientity">
              <div class="ihead">
                <b>{ent.missing ? id : ent.label}</b>
                {#if ent.missing}<span class="warn">not present in this install — skipped</span>
                {:else}<span class="counts">
                  {#if ent.counts.new}<span class="c new">{ent.counts.new} new</span>{/if}
                  {#if ent.counts.changed}<span class="c changed">{ent.counts.changed} changed</span>{/if}
                  {#if ent.counts.identical}<button class="foldbtn" onclick={() => showIdentical[ek] = !showIdentical[ek]}>
                    {showIdentical[ek] ? '▾' : '▸'} {ent.counts.identical} identical</button>{/if}
                </span>{/if}
              </div>
              {#if !ent.missing}
                {@const visible = ent.rows.filter(r => r.status !== 'identical' || showIdentical[ek])}
                {#if visible.length}
                  <div class="sheetwrap">
                    <table class="sheet">
                      <thead><tr>
                        <th class="chkh"></th>
                        <th class="verdh">verdict</th>
                        <th class="keyh">{ent.key.join(' + ')}</th>
                        {#each ent.cols as c}<th>{c}</th>{/each}
                      </tr></thead>
                      <tbody>
                        {#each visible as r (r.key)}
                          {@const v = verdict(g.scope, g.slug, id, r)}
                          {@const rk = rowKey(g.scope, g.slug, id, r.key)}
                          <tr class={v}>
                            <td class="chk">
                              {#if r.status !== 'identical'}<input type="checkbox" checked={pick[rk]?.include} onchange={() => toggleRow(rk)} />{/if}
                            </td>
                            <td class="verd"><span class="vbadge {v}">{VERDICT_LABEL[v]}</span></td>
                            <td class="keyc"><code>{r.key}</code></td>
                            {#each ent.cols as c}
                              {@const diff = isDiff(r, c)}
                              {@const applied = willApply(g.scope, g.slug, id, r, c)}
                              <td class="cell" class:diff={diff} class:applied={applied}
                                title={diff ? `local: ${fmt(r.local?.[c])}\nfile:  ${fmt(r.file?.[c])}\n${applied ? 'applying FILE value' : 'keeping LOCAL value'} — click to toggle` : ''}>
                                {#if diff}
                                  <button class="cellbtn" onclick={() => toggleField(rk, c)}>
                                    <span class="rv">{fmt(resultVal(g.scope, g.slug, id, r, c))}</span>
                                    <span class="alt">{applied ? '⟵file' : '⟵local'}</span>
                                  </button>
                                {:else}<span class="rv plain">{fmt(resultVal(g.scope, g.slug, id, r, c))}</span>{/if}
                              </td>
                            {/each}
                          </tr>
                        {/each}
                      </tbody>
                    </table>
                  </div>
                {:else}<div class="allsame">all rows identical</div>{/if}
              {/if}
            </div>
          {/each}
        </div>
      {/each}
      <button class="primary" onclick={doApply} disabled={busy==='apply'}>{busy==='apply' ? 'Applying…' : '✓ Apply selected'}</button>
    {/if}

    {#if applyResult}
      <div class="applied">
        {#each applyResult.filter(r => !r.ok) as r}<div class="bad">✗ {r.entityId} {JSON.stringify(r.key)}: {r.error}</div>{/each}
      </div>
    {/if}
  {/if}
</div>

<style>
  .cfg { padding: 16px; font: 13px system-ui, sans-serif; max-width: 1100px; }
  .head { display: flex; align-items: center; gap: 16px; }
  h2 { font-size: 16px; margin: 0; }
  .tabs button { font: 12px system-ui; padding: 5px 12px; border: 1px solid #ccc; background: #fff; cursor: pointer; }
  .tabs button:first-child { border-radius: 6px 0 0 6px; }
  .tabs button:last-child { border-radius: 0 6px 6px 0; border-left: none; }
  .tabs button.on { background: #2563eb; color: #fff; border-color: #2563eb; }
  .hint { color: #667; font-size: 12px; margin: 6px 0 14px; max-width: 80ch; line-height: 1.5; }
  .banner { padding: 8px 12px; border-radius: 6px; font-size: 13px; margin-bottom: 12px; }
  .banner.good { background: #ecfdf5; color: #065f46; border: 1px solid #a7f3d0; }
  .banner.bad { background: #fef2f2; color: #991b1b; border: 1px solid #fecaca; }
  button.primary { font: 13px system-ui; padding: 7px 14px; border-radius: 6px; background: #2563eb; color: #fff; border: 1px solid #2563eb; cursor: pointer; }
  button.primary:disabled { opacity: .5; }
  .entities { display: flex; flex-direction: column; gap: 12px; margin-bottom: 14px; }
  .selbar { display: flex; align-items: center; gap: 10px; margin: 2px 0 10px; font-size: 12px; }
  .selcount { color: #556; font-weight: 600; }
  .linkbtn { font: 12px system-ui; background: none; border: none; color: #2563eb; cursor: pointer; padding: 2px 4px; border-radius: 4px; }
  .linkbtn:hover:not(:disabled) { background: #eef2ff; }
  .linkbtn:disabled { color: #b9c0cc; cursor: default; }
  .linkbtn.sm { font-size: 11px; padding: 1px 4px; }
  .grp { border: 1px solid #eee; border-radius: 8px; padding: 10px 12px; }
  .grphd { display: flex; align-items: center; justify-content: space-between; }
  .grphd b { font-size: 13px; }
  .grpsel { display: flex; gap: 2px; }
  .grp b { font-size: 13px; }
  .ent { display: flex; align-items: center; gap: 7px; font-size: 12px; color: #445; margin: 5px 0 0; }
  .cnt { color: #99a; }
  .drop { display: flex; align-items: center; justify-content: center; gap: 8px; margin-bottom: 16px;
    padding: 22px; border: 2px dashed #cbd5e1; border-radius: 10px; cursor: pointer; color: #64748b;
    font-size: 13px; background: #fafbfc; transition: all .12s; }
  .drop:hover { border-color: #94a3b8; }
  .drop.over { border-color: #2563eb; background: #eff6ff; color: #1d4ed8; }
  .drop input { display: none; }
  .scope { margin-bottom: 18px; }
  .scopehead { font-size: 14px; font-weight: 700; color: #1e293b; padding: 4px 0 8px; border-bottom: 2px solid #e2e8f0; margin-bottom: 8px; }
  .foldbtn { background: none; border: none; cursor: pointer; color: #64748b; font-size: 12px; padding: 0 2px; }
  .foldbtn:hover { color: #334155; }
  .counts .c { margin-left: 8px; font-size: 12px; }
  .counts .c.new { color: #166534; } .counts .c.changed { color: #854d0e; }
  .same, .allsame { color: #94a3b8; font-size: 11px; }
  .allsame { padding: 6px 12px; }
  .badge.identical { background: #f1f5f9; color: #94a3b8; }
  .ientity { border: 1px solid #eee; border-radius: 8px; margin-bottom: 12px; overflow: hidden; }
  .ihead { display: flex; justify-content: space-between; align-items: center; padding: 8px 12px; background: #f8f8fa; }
  .counts { font-size: 12px; color: #778; }
  .warn { font-size: 12px; color: #92400e; }
  .sheetwrap { overflow-x: auto; }
  table.sheet { border-collapse: collapse; font-size: 12px; width: max-content; min-width: 100%; }
  table.sheet th, table.sheet td { border: 1px solid #eef0f3; padding: 4px 8px; text-align: left; white-space: nowrap; vertical-align: top; }
  table.sheet thead th { background: #f8f9fb; font-weight: 600; color: #475569; position: sticky; top: 0; }
  table.sheet th.chkh { width: 26px; }
  td.chk { width: 26px; text-align: center; }
  td.keyc code { font-size: 11px; color: #1e293b; font-weight: 600; }
  tr.new { background: #f6fef9; } tr.overwrite { background: #fffbeb; } tr.fill { background: #f5faff; }
  .vbadge { font-size: 10px; padding: 1px 6px; border-radius: 4px; text-transform: uppercase; font-weight: 600; white-space: nowrap; }
  .vbadge.new { background: #dcfce7; color: #166534; }
  .vbadge.fill { background: #dbeafe; color: #1e40af; }
  .vbadge.overwrite { background: #fef3c7; color: #92400e; }
  .vbadge.kept { background: #f1f5f9; color: #64748b; }
  .vbadge.identical { background: #f1f5f9; color: #94a3b8; }
  td.cell .rv { color: #334155; }
  td.cell .rv.plain { color: #64748b; }
  td.cell.diff { background: #fef9f2; }
  td.cell.diff.applied { background: #fff7ed; }
  .cellbtn { background: none; border: none; padding: 0; cursor: pointer; font: inherit; text-align: left; display: flex; align-items: baseline; gap: 6px; }
  .cellbtn .rv { font-weight: 600; }
  .cellbtn .alt { font-size: 9px; color: #94a3b8; text-transform: uppercase; }
  td.cell.applied .cellbtn .alt { color: #ea580c; }
  .applied .bad { color: #991b1b; font-size: 12px; margin-top: 4px; }
</style>
