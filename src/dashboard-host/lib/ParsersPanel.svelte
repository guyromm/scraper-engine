<script>
  // REGISTERED PARSERS of one app (docs/APP-AUTHORING.md 1b), on the app's Data tab: where each parser's cursor is,
  // how many captures it has read, and, loudly, any rows whose parse failed in the current version (those rows are
  // skipped until the next version bump). State: compute_job_state (job 'parser:<name>') and
  // _meta 'parser_errors:<slug>:<name>' (cumulative per version, written by compute-worker). Renders nothing for an
  // app without parsers.
  import { onMount } from 'svelte';
  import { query as dbQuery } from '../../db/api.js';
  let { slug } = $props();
  let rows = $state([]);
  let err = $state(null);
  async function load() {
    try {
      const st = await dbQuery(`SELECT job, cursor, processed_total, last_ok_at, last_run_at, last_error
                                FROM compute_job_state WHERE slug = ? AND job LIKE 'parser:%' ORDER BY job`, [slug]);
      const fails = await dbQuery(`SELECT key, value FROM _meta WHERE key LIKE ?`, [`parser_errors:${slug}:%`]);
      const fb = Object.fromEntries((fails || []).map((f) => { let v = null; try { v = JSON.parse(f.value); } catch {} return [String(f.key).split(':').pop(), v]; }));
      rows = (st || []).map((s) => {
        const name = String(s.job).slice('parser:'.length);
        const [version, at] = String(s.cursor || '').split(':');
        const f = fb[name] && fb[name].version === version ? fb[name] : null;
        return { name, version, at, processed: s.processed_total, ok: s.last_ok_at, lastError: s.last_error, fail: f };
      });
      err = null;
    } catch (e) { err = String(e && e.message || e); }
  }
  onMount(() => { load(); const t = setInterval(load, 30000); return () => clearInterval(t); });
</script>

{#if err}
  <div class="pp-err">Parsers: could not read state: {err}</div>
{:else if rows.length}
  <section class="pp">
    <h3>Parsers <span class="hint">(the engine runs them over captured traffic; docs/APP-AUTHORING.md 1b)</span></h3>
    <table>
      <thead><tr><th>parser</th><th>version</th><th>at r.id</th><th>captures read</th><th>last ok</th><th>failed rows (this version)</th></tr></thead>
      <tbody>
        {#each rows as r (r.name)}
          <tr class:bad={r.fail || r.lastError}>
            <td>{r.name}</td><td>{r.version}</td><td>{r.at}</td><td>{r.processed}</td><td>{r.ok || '-'}</td>
            <td>
              {#if r.fail}<strong>{r.fail.failed}</strong>, last {r.fail.at}: {r.fail.last} (r.id {r.fail.ids.slice(-5).join(', ')})
              {:else if r.lastError}<strong>error:</strong> {r.lastError}
              {:else}0{/if}
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
  </section>
{/if}

<style>
  .pp { margin: 0 0 1rem; }
  .pp h3 { margin: 0 0 .4rem; font-size: 1rem; }
  .hint { font-weight: normal; color: #888; font-size: .85em; }
  table { border-collapse: collapse; font-size: .9em; }
  th, td { border: 1px solid #ddd; padding: .25rem .5rem; text-align: left; vertical-align: top; }
  tr.bad td { background: #fde8e8; }
  .pp-err { color: #b00; margin-bottom: 1rem; }
</style>
