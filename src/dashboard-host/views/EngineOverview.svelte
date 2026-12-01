<script>
  // ENGINE OVERVIEW (#431 step 5, doc:ext-ui-review; contract agreed with dev-a in board thread 6097). One row per
  // enabled app: what it newly collected today and yesterday (yield, declared by the app in manifest.overview.yield),
  // its last capture (liveness), walls, and its worker tabs. Everything comes from one cheap worker read
  // (scraper:overview: index seeks and small tables only) plus chrome.tabs for the worker tabs; it refreshes every 60 s.
  import { onMount } from 'svelte';
  let { onOpenApp = () => {} } = $props();

  let data = $state(null);
  let error = $state('');
  let tabs = $state([]);           // open tab urls, for counting worker tabs by marker
  let loadedAt = $state(null);

  async function load() {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'scraper:overview' });
      if (!res || res.error) throw new Error(res?.error || 'no answer');
      data = res; error = '';
      try { tabs = (await chrome.tabs.query({})).map((t) => t.url || ''); } catch { tabs = []; }
      loadedAt = new Date();
    } catch (e) { error = e.message; }
  }
  onMount(() => { load(); const t = setInterval(load, 60000); return () => clearInterval(t); });

  const workerTabs = (a) => a.workerHash ? tabs.filter((u) => u.includes(`#${a.workerHash}=`) || u.includes(`&${a.workerHash}=`)).length : null;
  // Expected worker tabs (dev-a): autocollect on × the app's worker count; 0 when autocollect is off, so an app that
  // is switched off is not shown as missing tabs. Unknown when the app declares no autocollect key.
  const expectedTabs = (a) => a.autocollect == null ? null : (a.autocollect ? (a.workerCount || 1) : 0);
  function ago(ts) {
    if (!ts) return '—';
    const t = Date.parse(String(ts).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(ts) ? '' : 'Z'));
    if (!Number.isFinite(t)) return String(ts);
    const s = Math.max(0, (Date.now() - t) / 1000);
    return s < 90 ? `${Math.round(s)} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 172800 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`;
  }
  const n = (v) => v == null ? '?' : Number(v).toLocaleString();
</script>

<div class="wrap">
  <header>
    <h2>Overview (all apps)</h2>
    {#if data}
      <span class="engine">engine {String(data.build || '').slice(0, 7) || '?'}{#if data.migrationBlocked} · <b class="bad">migration blocked</b>{/if}</span>
    {/if}
    <button class="btn" onclick={load}>Refresh</button>
    {#if loadedAt}<span class="hint">as of {loadedAt.toISOString().slice(11, 19)} UTC</span>{/if}
  </header>
  {#if error}<p class="err">{error}</p>{/if}
  {#if !data && !error}<p class="hint">Loading…</p>{/if}
  {#if data}
    <table>
      <thead><tr><th>App</th><th>New today (UTC)</th><th>New yesterday</th><th>Last capture</th><th>Worker tabs</th><th>Walls</th></tr></thead>
      <tbody>
        {#each data.apps as a (a.slug)}
          {@const exp = expectedTabs(a)}
          {@const open = workerTabs(a)}
          <tr>
            <td><button class="link" onclick={() => onOpenApp(a.slug)}>{a.slug}</button></td>
            <td>
              {#if a.yield.length}
                {#each a.yield as y}<div title={y.error || `${y.ms} ms`} class:slow={y.ms > 200} class:bad={y.error}>{n(y.today)} <span class="lbl">{y.label}</span></div>{/each}
              {:else}<span class="hint">not declared</span>{/if}
            </td>
            <td>{#each a.yield as y}<div class:slow={y.ms > 200}>{n(y.yesterday)} <span class="lbl">{y.label}</span></div>{/each}</td>
            <td title={a.lastCapture || ''}>{ago(a.lastCapture)}</td>
            <td class:bad={exp != null && open != null && open < exp}>
              {open == null ? '—' : open}{#if exp != null} / {exp}{/if}{#if a.autocollect === false} <span class="hint">(autocollect off)</span>{/if}
            </td>
            <td class:bad={!!a.wall}>{#if a.wall}{a.wall.kind || 'wall'}{#if a.wall.at} since {ago(a.wall.at)}{/if}{:else}—{/if}</td>
          </tr>
        {/each}
      </tbody>
    </table>
    <p class="hint">New = the app's own yield counters (manifest overview.yield): a negative difference shows as '?'. Last capture is liveness: it moves on re-sightings too. Greyed = its read took over 200 ms.</p>
  {/if}
</div>

<style>
  .wrap { padding: 12px 16px; }
  header { display: flex; align-items: center; gap: 12px; }
  h2 { margin: 0; font-size: 18px; }
  .engine { color: #555; font-size: 13px; }
  .btn { background: #fff; border: 1px solid #ccc; border-radius: 4px; padding: 3px 10px; cursor: pointer; font-size: 12px; }
  table { border-collapse: collapse; margin-top: 12px; width: 100%; max-width: 1100px; }
  th, td { text-align: left; padding: 6px 10px; border-bottom: 1px solid #e5e5e5; font-size: 13px; vertical-align: top; }
  th { font-weight: 600; color: #444; }
  .lbl { color: #777; font-size: 12px; }
  .hint { color: #888; font-size: 12px; }
  .err, .bad { color: #c62828; }
  .slow { opacity: 0.55; }
  .link { background: none; border: 0; color: #1a73e8; cursor: pointer; padding: 0; font: inherit; text-decoration: underline; }
</style>
