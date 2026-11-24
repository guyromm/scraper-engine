<script>
  // Unified log panel used across the dashboard (Process Logs, Collection activity/errors,
  // snapshot ingest, DB restore). Renders a dark monospace panel and ALWAYS offers a
  // Copy-to-clipboard button that yields the full log as plain text for easy pasting.
  //
  // Accepts a heterogeneous `entries` array — each item is either:
  //   - a string                                  → rendered as one line
  //   - { ts?, source?, msg, level? }             → time [source] msg, tinted on error
  // so every existing log surface can route through this one component.

  let {
    entries = [],
    title = null,
    reverse = false,          // newest-first
    maxHeight = '80vh',
    empty = 'No log entries yet.',
    // optional extra header controls (buttons/labels) rendered next to Copy
    controls = null,
  } = $props();

  const rows = $derived(reverse ? entries.slice().reverse() : entries);

  function fmtTime(ts) {
    if (ts == null) return '';
    const d = new Date(ts);
    return isNaN(d) ? String(ts) : d.toLocaleTimeString('en-GB', { hour12: false });
  }

  // Flatten any entry (string or object) to a single plaintext line.
  function lineText(e) {
    if (e == null) return '';
    if (typeof e === 'string') return e;
    const t = fmtTime(e.ts);
    const src = e.source ? `[${e.source}]` : '';
    return [t, src, e.msg ?? ''].filter(Boolean).join(' ');
  }

  const plaintext = $derived(rows.map(lineText).join('\n'));

  let copied = $state(false);
  let copyTimer = null;
  async function copyAll() {
    const text = plaintext;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        // Fallback for non-secure contexts / older engines.
        const ta = document.createElement('textarea');
        ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
        document.body.appendChild(ta); ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      copied = true;
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => (copied = false), 1500);
    } catch (err) {
      console.error('[LogPanel] copy failed:', err);
    }
  }

  const isError = (e) => typeof e === 'object' && e !== null && (e.level === 'error' || e.error === true);
</script>

<div class="logpanel">
  <div class="lp-header">
    {#if title}<span class="lp-title">{title}</span>{/if}
    <span class="lp-count">{rows.length} {rows.length === 1 ? 'line' : 'lines'}</span>
    <span class="lp-spacer"></span>
    {#if controls}{@render controls()}{/if}
    <button class="lp-copy" onclick={copyAll} disabled={rows.length === 0} title="Copy all log lines to clipboard">
      {copied ? '✓ Copied' : 'Copy'}
    </button>
  </div>

  <div class="lp-list" style="max-height: {maxHeight}">
    {#each rows as e}
      {#if typeof e === 'string'}
        <div class="lp-line">{e}</div>
      {:else}
        <div class="lp-line" class:error={isError(e)}>
          {#if e.ts != null}<span class="lp-time">{fmtTime(e.ts)}</span>{/if}
          {#if e.source}<span class="lp-source">[{e.source}]</span>{/if}
          <span class="lp-msg">{e.msg ?? ''}</span>
        </div>
      {/if}
    {/each}
    {#if rows.length === 0}
      <div class="lp-empty">{empty}</div>
    {/if}
  </div>
</div>

<style>
  .logpanel { display: flex; flex-direction: column; gap: 6px; }
  .lp-header { display: flex; align-items: center; gap: 10px; }
  .lp-title { font-size: 13px; font-weight: 600; }
  .lp-count { color: #888; font-size: 11px; font-variant-numeric: tabular-nums; }
  .lp-spacer { flex: 1; }
  .lp-copy {
    padding: 3px 10px; border: 1px solid #ccc; border-radius: 4px;
    background: #fff; cursor: pointer; font-size: 12px; min-width: 5.5ch;
  }
  .lp-copy:disabled { opacity: 0.5; cursor: default; }
  .lp-list {
    font-family: 'SF Mono', 'Fira Code', ui-monospace, monospace;
    font-size: 12px; overflow-y: auto;
    background: #1e1e2e; color: #cdd6f4;
    padding: 8px; border-radius: 4px;
  }
  .lp-line { padding: 2px 0; display: flex; gap: 8px; }
  .lp-line.error { color: #f38ba8; }
  .lp-time { color: #6c7086; min-width: 8ch; flex: none; }
  .lp-source { color: #89b4fa; min-width: 12ch; flex: none; }
  .lp-msg { white-space: pre-wrap; word-break: break-word; }
  .lp-empty { color: #6c7086; padding: 16px; text-align: center; }
</style>
