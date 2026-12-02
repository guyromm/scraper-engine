<script>
  // ENGINE TARGETS (#431 step 4, doc:ext-ui-review; contract agreed with dev-a in board thread 6218): every app's
  // targets and queues in one table, from each app's manifest.targets queries (worker message scraper:targets). The
  // app decides due / priority / next visit; this page only renders, filters and sorts (constraint 6). Read-only:
  // editing stays in each app's own Targets panel. Filters in the URL (tapp, tdue, tq).
  import { onMount } from 'svelte';
  import { readViewKey, writeViewKey } from '../lib/view-state.js';
  let { onOpenApp = () => {} } = $props();

  let data = $state(null), err = $state(''), loading = $state(false), loadedAt = $state(null);
  const hp = () => new URLSearchParams((location.hash || '').replace(/^#\/?\??/, ''));
  let fApp = $state(hp().get('tapp') || '');
  let fDue = $state(readViewKey('tdue', ['1'], '') === '1');
  let fq = $state(hp().get('tq') || '');

  async function load() {
    loading = true;
    try {
      const res = await chrome.runtime.sendMessage({ type: 'scraper:targets' });
      if (!res || res.error) throw new Error(res?.error || 'no answer');
      data = res; err = ''; loadedAt = new Date();
    } catch (e) { err = e.message; } finally { loading = false; }
  }
  onMount(() => { load(); const t = setInterval(load, 120000); return () => clearInterval(t); });

  const ts = (v) => { if (v == null || v === '') return null; const t = Date.parse(String(v).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(v)) ? '' : 'Z')); return Number.isFinite(t) ? t : null; };
  function rel(v) {
    const t = ts(v); if (t == null) return v == null ? '' : String(v);
    const s = (t - Date.now()) / 1000, a = Math.abs(s);
    const txt = a < 90 ? `${Math.round(a)} s` : a < 5400 ? `${Math.round(a / 60)} min` : a < 172800 ? `${Math.round(a / 3600)} h` : `${Math.round(a / 86400)} d`;
    return s < 0 ? `${txt} ago` : `in ${txt}`;
  }
  // due first, then the most overdue (next_at furthest in the past), then priority, then the app's own order
  const sorted = (rows) => rows.map((r, i) => ({ r, i })).sort((a, b) =>
    (Number(b.r.due || 0) - Number(a.r.due || 0)) || ((ts(a.r.next_at) ?? Infinity) - (ts(b.r.next_at) ?? Infinity))
    || (Number(b.r.priority || 0) - Number(a.r.priority || 0)) || (a.i - b.i)).map((x) => x.r);
  const visible = (r) => (!fDue || Number(r.due) === 1) && (!fq || `${r.target} ${r.owner || ''} ${r.note || ''}`.toLowerCase().includes(fq.toLowerCase()));
  const dueCount = (a) => a.lists.reduce((n, l) => n + l.rows.filter((r) => Number(r.due) === 1).length, 0);

  function setApp(v) { fApp = v; writeViewKey('tapp', v || null); }
  function setDue(v) { fDue = v; writeViewKey('tdue', v ? '1' : null); }
  function setQ(v) { fq = v; writeViewKey('tq', v || null); }
</script>

<div class="wrap">
  <header>
    <h2>Targets (all apps)</h2>
    {#if data}
      <select value={fApp} onchange={(e) => setApp(e.currentTarget.value)}>
        <option value="">all apps</option>
        {#each data.apps as a (a.slug)}<option value={a.slug}>{a.slug} ({dueCount(a)} due)</option>{/each}
      </select>
    {/if}
    <label><input type="checkbox" checked={fDue} onchange={(e) => setDue(e.currentTarget.checked)} /> due only</label>
    <input placeholder="filter" value={fq} oninput={(e) => setQ(e.currentTarget.value)} />
    <button onclick={load} disabled={loading}>{loading ? 'Loading…' : 'Refresh'}</button>
    {#if loadedAt}<span class="hint">as of {loadedAt.toISOString().slice(11, 19)} UTC · read-only; edit in each app's Targets tab</span>{/if}
  </header>
  {#if err}<p class="err">{err}</p>{/if}
  {#if data && !data.apps.length}<p class="hint">No app declares manifest.targets yet.</p>{/if}
  {#each (data?.apps || []).filter((a) => !fApp || a.slug === fApp) as a (a.slug)}
    <h3><button class="link" onclick={() => onOpenApp(a.slug)}>{a.slug}</button> <span class="hint">{dueCount(a)} due</span></h3>
    {#each a.lists as l (l.label)}
      {@const rows = sorted(l.rows).filter(visible)}
      {@const hasOwner = l.rows.some((r) => 'owner' in r)}
      <h4>{l.label} <span class="hint" class:slow={l.ms > 500}>
        {l.rows.length}{#if l.total != null && l.total > l.rows.length} of {l.total.toLocaleString()}{:else if l.rows.length >= l.limit} (limit {l.limit}){/if} · {l.ms} ms</span></h4>
      {#if l.error}<p class="err">{l.error}</p>{/if}
      {#if rows.length}
        <table>
          <thead><tr><th>Target</th><th>On</th><th>Due</th><th>Next</th><th>Last visit</th><th>Yield</th><th>Backoff</th><th>Priority</th>{#if hasOwner}<th title="the instance that visits this target (empty = any)">Owner</th>{/if}<th>Note</th></tr></thead>
          <tbody>
            {#each rows as r, i (i)}
              <tr class:due={Number(r.due) === 1} class:off={r.enabled != null && Number(r.enabled) === 0}>
                <td>{#if r.url}<a href={r.url} target="_blank" rel="noopener">{r.target}</a>{:else}{r.target}{/if}</td>
                <td>{r.enabled == null ? '' : Number(r.enabled) ? 'on' : 'off'}</td>
                <td>{r.due == null ? '' : Number(r.due) ? 'due' : ''}</td>
                <td title={r.next_at || ''}>{rel(r.next_at)}</td>
                <td title={r.last_visit || ''}>{rel(r.last_visit)}</td>
                <td>{r.yield ?? ''}</td>
                <td title={r.backoff_until || ''}>{ts(r.backoff_until) > Date.now() ? rel(r.backoff_until) : ''}</td>
                <td>{r.priority ?? ''}</td>
                {#if hasOwner}<td>{r.owner ?? ''}</td>{/if}
                <td class="note">{r.note ?? ''}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      {:else if !l.error}<p class="hint">nothing {fDue ? 'due' : 'listed'}</p>{/if}
    {/each}
  {/each}
</div>

<style>
  .wrap { padding: 12px 16px; }
  header { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
  h2 { margin: 0; font-size: 18px; }
  h3 { margin: 18px 0 4px; font-size: 15px; }
  h4 { margin: 10px 0 4px; font-size: 13px; color: #333; }
  table { border-collapse: collapse; width: 100%; max-width: 1300px; }
  th, td { text-align: left; padding: 3px 8px; border-bottom: 1px solid #eee; font-size: 12px; vertical-align: top; }
  th { color: #555; font-weight: 600; }
  tr.due td { background: #f3f8ff; }
  tr.off td { color: #999; }
  td.note { color: #555; max-width: 360px; }
  .hint { color: #888; font-size: 12px; font-weight: normal; }
  .slow { color: #b26a00; }
  .err { color: #c62828; }
  button { background: #fff; border: 1px solid #ccc; border-radius: 4px; padding: 3px 10px; cursor: pointer; font-size: 12px; }
  .link { border: 0; padding: 0; color: #1a73e8; text-decoration: underline; font-size: 15px; background: none; }
  input, select { font-size: 12px; padding: 3px 6px; }
</style>
