<script>
  import { seedHistogram } from '../../db/api.js';

  let { seedId, autoRefreshMs = 60000 } = $props();

  let data = $state(null);     // { buckets, seedTotal, localTotal, scrapedTotal, peerTotal, manualTotal }
  let loading = $state(false);
  let error = $state('');
  let tooltip = $state(null);
  let pendingTimer = null;
  const PENDING_RETRY_MS = 15000;

  async function fetchData() {
    if (!seedId) return;
    try {
      const result = await seedHistogram(seedId, 30);
      if (result?.error) throw new Error(result.error);
      // Still being computed in the worker, nothing cached yet: keep "loading..." and ask again soon.
      if (result?.pending && !result.buckets?.length) {
        if (!data) { clearTimeout(pendingTimer); pendingTimer = setTimeout(fetchData, PENDING_RETRY_MS); }
        return;
      }
      // Double-buffer: only swap on success
      data = result;
      error = '';
    } catch (err) {
      if (!data) error = err.message; // Only show error if no previous data
    }
  }

  // Initial fetch + auto-refresh
  let refreshTimer = null;
  $effect(() => {
    const id = seedId; // track dependency
    loading = true;
    fetchData().finally(() => { loading = false; });

    if (refreshTimer) clearInterval(refreshTimer);
    if (autoRefreshMs > 0) {
      refreshTimer = setInterval(fetchData, autoRefreshMs);
    }
    return () => {
      if (refreshTimer) clearInterval(refreshTimer);
      clearTimeout(pendingTimer);
    };
  });

  // ---- Chart dimensions ----
  const WIDTH = 300;
  const HEIGHT = 60;
  const BAR_GAP = 1;

  // Colors for provenance stacking
  const COLORS = {
    scraped: 'rgba(13, 144, 79, 0.7)',   // green — locally scraped
    peer:    'rgba(156, 39, 176, 0.6)',   // purple — P2P downloaded
    manual:  'rgba(255, 152, 0, 0.7)',    // orange — manually imported
  };

  function fmtDate(ts) {
    if (!ts) return '';
    return new Date(ts).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' });
  }

  function fmtNum(n) {
    return n?.toLocaleString() ?? '0';
  }

  // Date + HH:MM for tooltip bucket ranges (buckets are hours wide, so the day alone
  // is ambiguous — a "23 Jun" bucket can run into 24 Jun).
  function fmtDateTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    return d.toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  }
  function fmtRange(a, b) {
    const s = fmtDateTime(a), e = fmtDateTime(b);
    return e && e !== s ? `${s} → ${e}` : s;
  }

  // Derived chart data
  let chartBars = $derived.by(() => {
    if (!data?.buckets || data.buckets.length === 0) return [];
    const buckets = data.buckets;
    const n = buckets.length;
    const barW = Math.max((WIDTH / n) - BAR_GAP, 1);

    let maxCount = 0;
    for (const b of buckets) {
      const total = (b.scrapedCount || 0) + (b.peerCount || 0) + (b.manualCount || 0);
      if (total > maxCount) maxCount = total;
    }
    if (maxCount === 0) maxCount = 1;

    // Each bucket spans [t, nextBucket.t). For the LAST bucket the end is the table's
    // max seen_at (data.rangeEnd), so the tooltip can show the true closed range
    // instead of only the bucket start — buckets here are ~6.8h wide, so a label like
    // "23 Jun" silently swallowed all of 24 Jun. See fmtRange.
    const rangeEnd = data?.rangeEnd || buckets[n - 1]?.t;
    return buckets.map((b, i) => {
      const scraped = b.scrapedCount || 0;
      const peer = b.peerCount || 0;
      const manual = b.manualCount || 0;
      const total = scraped + peer + manual;
      const scale = (HEIGHT - 4) / maxCount;
      return {
        x: i * (barW + BAR_GAP),
        w: barW,
        scrapedH: scraped * scale,
        peerH: peer * scale,
        manualH: manual * scale,
        scraped, peer, manual, total,
        seedCount: b.seedCount || 0,
        t: b.t,
        tEnd: (i + 1 < n) ? buckets[i + 1].t : rangeEnd,
      };
    });
  });

  let firstDate = $derived(data?.buckets?.[0]?.t ? fmtDate(data.buckets[0].t) : '');
  let lastDate = $derived(data?.buckets?.length > 0 ? fmtDate(data.buckets[data.buckets.length - 1].t) : '');

  function onBarEnter(e, bar) {
    const rect = e.currentTarget.closest('svg').getBoundingClientRect();
    const parts = [];
    if (bar.scraped) parts.push(`scraped: ${fmtNum(bar.scraped)}`);
    if (bar.peer) parts.push(`peer: ${fmtNum(bar.peer)}`);
    if (bar.manual) parts.push(`manual: ${fmtNum(bar.manual)}`);
    if (parts.length === 0) parts.push('0');
    // Flip the tooltip to the LEFT of the cursor when near the right viewport edge,
    // otherwise a right-anchored nowrap tooltip overflows off-screen and gets clipped
    // (the rightmost bar showed only "23 Jun -"). Threshold ~260px leaves room for the
    // widest expected tooltip text.
    const anchorRight = e.clientX > window.innerWidth - 260;
    tooltip = {
      x: e.clientX,
      y: rect.top - 4,
      anchorRight,
      text: `${fmtRange(bar.t, bar.tEnd)} — ${parts.join(', ')} (seed: ${fmtNum(bar.seedCount)})`,
    };
  }
  function onBarLeave() { tooltip = null; }
</script>

<div class="hist-wrap">
  {#if error && !data}
    <div class="hist-error">{error}</div>
  {:else if !data}
    <div class="hist-loading">loading...</div>
  {:else}
    <svg viewBox="0 0 {WIDTH} {HEIGHT}" class="hist-svg" preserveAspectRatio="none">
      {#each chartBars as bar, i}
        <!-- Stacked bars: scraped (bottom), peer (middle), manual (top) -->
        {#if bar.scrapedH > 0}
          <rect
            x={bar.x} y={HEIGHT - 2 - bar.scrapedH}
            width={bar.w} height={bar.scrapedH}
            fill={COLORS.scraped}
          />
        {/if}
        {#if bar.peerH > 0}
          <rect
            x={bar.x} y={HEIGHT - 2 - bar.scrapedH - bar.peerH}
            width={bar.w} height={bar.peerH}
            fill={COLORS.peer}
          />
        {/if}
        {#if bar.manualH > 0}
          <rect
            x={bar.x} y={HEIGHT - 2 - bar.scrapedH - bar.peerH - bar.manualH}
            width={bar.w} height={bar.manualH}
            fill={COLORS.manual}
          />
        {/if}
        <!-- Seed count indicator line (thin white line at seed level) -->
        {#if bar.seedCount > 0 && bar.total > bar.seedCount}
          {@const seedH = (bar.seedCount / (data.buckets.reduce((mx, b) => Math.max(mx, (b.scrapedCount||0)+(b.peerCount||0)+(b.manualCount||0)), 1))) * (HEIGHT - 4)}
          <rect
            x={bar.x} y={HEIGHT - 2 - seedH - 0.5}
            width={bar.w} height={1}
            fill="rgba(255,255,255,0.8)"
          />
        {/if}
        <!-- Invisible hover target -->
        <rect
          x={bar.x} y="0"
          width={bar.w} height={HEIGHT}
          fill="transparent"
          onmouseenter={(e) => onBarEnter(e, bar)}
          onmouseleave={onBarLeave}
        />
      {/each}
    </svg>
    <div class="hist-range">
      <span>{firstDate}</span>
      <span class="hist-summary">
        <i class="sw scraped"></i>scraped: {fmtNum(data.scrapedTotal)}
        {#if data.peerTotal > 0}<i class="sw peer"></i>peer: {fmtNum(data.peerTotal)}{/if}
        {#if data.manualTotal > 0}<i class="sw manual"></i>manual: {fmtNum(data.manualTotal)}{/if}
        <span class="seed-total">seed: {fmtNum(data.seedTotal)}</span>
      </span>
      <span>{lastDate}</span>
    </div>
  {/if}

  {#if tooltip}
    <div
      class="hist-tooltip"
      style={tooltip.anchorRight
        ? `right:${window.innerWidth - tooltip.x + 12}px;top:${tooltip.y}px`
        : `left:${tooltip.x + 12}px;top:${tooltip.y}px`}
    >
      {tooltip.text}
    </div>
  {/if}
</div>

<style>
  .hist-wrap { position: relative; width: 100%; }
  .hist-svg {
    width: 100%; height: 60px;
    border: 1px solid #e0e0e0; border-radius: 3px;
    background: #fafafa; cursor: crosshair;
    display: block;
  }
  .hist-range {
    display: flex; justify-content: space-between; align-items: center;
    font-size: 10px; color: #888; margin-top: 1px;
  }
  .hist-summary { font-size: 10px; color: #666; display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
  .seed-total { color: #999; margin-left: 2px; }
  .sw { display: inline-block; width: 8px; height: 8px; border-radius: 1px; }
  .sw.scraped { background: rgba(13, 144, 79, 0.7); }
  .sw.peer { background: rgba(156, 39, 176, 0.6); }
  .sw.manual { background: rgba(255, 152, 0, 0.7); }
  .hist-loading, .hist-error {
    font-size: 11px; color: #999; padding: 4px;
    text-align: center; min-height: 60px;
    display: flex; align-items: center; justify-content: center;
  }
  .hist-error { color: #c00; }
  .hist-tooltip {
    position: fixed; z-index: 999; pointer-events: none;
    background: rgba(0,0,0,0.82); color: #fff;
    font-size: 11px; padding: 4px 8px; border-radius: 4px;
    white-space: nowrap; transform: translateY(-100%);
  }
</style>
