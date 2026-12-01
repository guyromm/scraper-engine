<script>
  // SETTINGS (#431 step 6): the typed _meta editor. The worker (config:meta-list, src/worker/meta-keys.js) decides what
  // this page may see: secret values never arrive here, only "set / not set"; long values arrive as a preview.
  // Declared settings are editable (type-checked by the worker), runtime state is read-only, wall flags can be cleared,
  // undeclared keys are read-only. Every write is logged in app_log with who made it. Filter + group in the URL.
  import { readViewKey, writeViewKey } from '../lib/view-state.js';
  let { scope = 'engine' } = $props();

  let rows = $state([]), err = $state(''), loading = $state(false), msg = $state('');
  let show = $state(readViewKey('mshow', ['settings', 'state', 'undeclared', 'all'], 'settings'));
  let filter = $state(new URLSearchParams((location.hash || '').replace(/^#\/?\??/, '')).get('mq') || '');
  let editing = $state(null), draft = $state('');

  async function load() {
    loading = true; err = '';
    try {
      const res = await chrome.runtime.sendMessage({ type: 'config:meta-list', payload: { scope } });
      if (!res || res.error) throw new Error(res?.error || 'no answer');
      rows = res.rows || [];
    } catch (e) { err = e.message; } finally { loading = false; }
  }
  $effect(() => { scope; load(); });

  const group = (r) => r.editable || r.clearable ? 'settings' : r.declared ? 'state' : 'undeclared';
  const shown = $derived(rows.filter((r) => (show === 'all' || group(r) === show) && (!filter || r.key.toLowerCase().includes(filter.toLowerCase()))));
  const counts = $derived(rows.reduce((c, r) => { c[group(r)] = (c[group(r)] || 0) + 1; return c; }, {}));
  function pickShow(v) { show = v; writeViewKey('mshow', v === 'settings' ? null : v); }
  function setFilter(v) { filter = v; writeViewKey('mq', v || null); }

  function startEdit(r) { editing = r.key; draft = r.declared?.secret ? '' : String(r.value ?? ''); msg = ''; }
  async function save(r) {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'config:meta-set', payload: { key: r.key, value: draft, who: 'ui' } });
      if (!res || res.error) throw new Error(res?.error || 'no answer');
      msg = `${r.key} saved`; editing = null; await load();
    } catch (e) { msg = e.message; }
  }
  async function clearKey(r) {
    if (!confirm(`Clear ${r.key}? Do it only after looking at what stopped the collector.`)) return;
    try {
      const res = await chrome.runtime.sendMessage({ type: 'config:meta-clear', payload: { key: r.key, who: 'ui' } });
      if (!res || res.error) throw new Error(res?.error || 'no answer');
      msg = `${r.key} cleared`; await load();
    } catch (e) { msg = e.message; }
  }
</script>

<div class="wrap">
  <div class="bar">
    {#each [['settings', 'Settings'], ['state', 'Runtime state'], ['undeclared', 'Undeclared'], ['all', 'All']] as [id, label]}
      <button class:on={show === id} onclick={() => pickShow(id)}>{label}{#if id !== 'all'} ({counts[id] || 0}){/if}</button>
    {/each}
    <input placeholder="filter keys" value={filter} oninput={(e) => setFilter(e.currentTarget.value)} />
    <button onclick={load} disabled={loading}>{loading ? 'Loading…' : 'Refresh'}</button>
    {#if msg}<span class="msg">{msg}</span>{/if}
  </div>
  {#if err}<p class="err">{err}</p>{/if}
  <table>
    <thead><tr><th>Key</th><th>Value</th><th>Type</th><th>About</th><th></th></tr></thead>
    <tbody>
      {#each shown as r (r.key)}
        <tr>
          <td class="key">{r.key}</td>
          <td class="val">
            {#if editing === r.key}
              {#if r.declared?.type === 'bool'}
                <select bind:value={draft}><option value="1">on (1)</option><option value="0">off (0)</option></select>
              {:else if r.declared?.type === 'enum'}
                <select bind:value={draft}>{#each r.declared.values || [] as v}<option value={String(v)}>{v}</option>{/each}</select>
              {:else if r.declared?.type === 'json'}
                <textarea rows="4" bind:value={draft}></textarea>
              {:else}
                <input type={r.declared?.secret ? 'password' : 'text'} bind:value={draft} autocomplete="off" />
              {/if}
            {:else if r.hidden}
              <span class="hidden">{r.isSet ? `‹hidden: ${r.hidden}›` : 'not set'}</span>
            {:else if !r.isSet}<span class="hint">not set</span>
            {:else}<code>{r.value}</code>{#if r.truncated}<span class="hint"> … ({r.length.toLocaleString()} chars)</span>{/if}{/if}
          </td>
          <td>{r.declared?.type || ''}{#if r.declared?.secret} <span class="badge">secret</span>{/if}{#if r.declared?.kind === 'state'} <span class="badge">runtime</span>{/if}</td>
          <td class="about">{r.declared?.description || (r.declared ? '' : 'undeclared: read-only')}</td>
          <td class="act">
            {#if editing === r.key}
              <button onclick={() => save(r)}>Save</button> <button onclick={() => (editing = null)}>Cancel</button>
            {:else}
              {#if r.editable}<button onclick={() => startEdit(r)}>{r.declared?.secret ? (r.isSet ? 'Replace' : 'Set') : 'Edit'}</button>{/if}
              {#if r.clearable && r.isSet}<button onclick={() => clearKey(r)}>Clear</button>{/if}
            {/if}
          </td>
        </tr>
      {/each}
    </tbody>
  </table>
  {#if !shown.length && !loading}<p class="hint">No keys here.</p>{/if}
</div>

<style>
  .wrap { padding: 10px 16px; }
  .bar { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; margin-bottom: 8px; }
  .bar button, .act button { background: #fff; border: 1px solid #ccc; border-radius: 4px; padding: 3px 10px; cursor: pointer; font-size: 12px; }
  .bar button.on { background: #e8f0fe; border-color: #1a73e8; color: #1a73e8; font-weight: 600; }
  input, select, textarea { font-size: 12px; padding: 3px 6px; }
  textarea { width: 100%; font-family: ui-monospace, monospace; }
  table { border-collapse: collapse; width: 100%; }
  th, td { text-align: left; padding: 4px 8px; border-bottom: 1px solid #eee; font-size: 12px; vertical-align: top; }
  td.key { font-family: ui-monospace, monospace; white-space: nowrap; }
  td.val { max-width: 480px; word-break: break-all; }
  td.about { color: #555; max-width: 380px; }
  td.act { white-space: nowrap; }
  .hidden { color: #8a6d00; }
  .badge { background: #eee; border-radius: 3px; padding: 0 4px; font-size: 11px; color: #555; }
  .hint { color: #888; }
  .msg { color: #1a73e8; font-size: 12px; }
  .err { color: #c62828; }
</style>
