<script>
  // Engine Network/P2P view: peers, seeds, downloads, data exchange. (Extracted from the
  // yad2 SnapshotsView 'network' sub-tab — engine-level, shared across all apps.)
  // TODO: port the full peer/seed/download UI here. Minimal live state for now.
  import { onMount } from 'svelte';
  import * as p2p from '../lib/p2p.js';

  let state = $state({ active: false, selfId: '', displayName: '', peers: {}, seeds: [] });
  let timer = null;

  async function refresh() {
    try { state = await p2p.getState() || state; } catch {}
  }
  onMount(() => {
    refresh();
    // 3s against `r` (the 37GB capture table) is the most expensive poll in the UI. 12s + hidden-tab
    // pause: still live enough to watch traffic, a quarter of the load on the shared connection.
    timer = setInterval(() => { if (!document.hidden) refresh(); }, 12000);
    return () => clearInterval(timer);
  });

  const peerList = $derived(Object.entries(state.peers || {}).map(([id, c]) => ({
    id, name: (c.catalog || c).displayName, engine: ((c.catalog || c).scrapers || []).find(s => s.slug === 'engine')?.head?.slice(0, 7),
  })));
</script>

<div class="net">
  <h2>Network — {state.displayName || '…'} {state.active ? '(online)' : '(offline)'}</h2>
  <p class="hint">self: {state.selfId?.slice(0, 10)} · {peerList.length} peer(s) · {(state.seeds || []).length} seed(s)</p>
  <table>
    <thead><tr><th>Peer</th><th>id</th><th>engine</th></tr></thead>
    <tbody>
      {#each peerList as p (p.id)}
        <tr><td>{p.name || '—'}</td><td><code>{p.id.slice(0, 10)}</code></td><td><code>{p.engine || '—'}</code></td></tr>
      {/each}
      {#if peerList.length === 0}<tr><td colspan="3" class="hint">no peers connected</td></tr>{/if}
    </tbody>
  </table>
</div>

<style>
  .net { padding: 16px; font: 13px system-ui, sans-serif; }
  h2 { font-size: 15px; margin: 0 0 6px; }
  .hint { color: #888; font-size: 12px; }
  table { border-collapse: collapse; margin-top: 10px; }
  th, td { text-align: left; padding: 4px 12px 4px 0; border-bottom: 1px solid #eee; }
  code { font-size: 12px; }
</style>
