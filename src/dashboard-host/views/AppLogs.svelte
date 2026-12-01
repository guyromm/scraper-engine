<script>
  // LOGS at app scope (#431 step 6, doc:ext-ui-review; agreed with dev-a in board thread 6139). Two panes, both read
  // by id range only (constraint 3: never by time alone; ig_collector_diag is ~750k rows):
  // - Events: app_log rows of the last WINDOW ids that name this app. app_log has no app column (source is the engine
  //   subsystem), so a row belongs to the app when its msg mentions the slug or the table prefix. Not `fields`: a
  //   LIKE over its JSON took ~2 s on 5,000 rows (12-01), msg alone ~0.2 s.
  // - Collector marks: the last N rows of <prefix>collector_diag (what the collector did, page by page).
  // Filters and the pane are in the URL (lpane, llevel, lq), so a refresh returns here.
  import { query } from '../../db/api.js';
  import { readViewKey, writeViewKey } from '../lib/view-state.js';
  let { slug, prefix } = $props();

  const WINDOW = 5000, MARKS = 300;
  let pane = $state(readViewKey('lpane', ['events', 'marks'], 'events'));
  let level = $state(readViewKey('llevel', ['', 'info', 'warn', 'error'], ''));
  let q = $state(new URLSearchParams((location.hash || '').replace(/^#\/?\??/, '')).get('lq') || '');
  let events = $state([]), marks = $state([]), err = $state(''), loading = $state(false), hasDiag = $state(true);

  function pick(p) { pane = p; writeViewKey('lpane', p === 'events' ? null : p); load(); }
  function setLevel(v) { level = v; writeViewKey('llevel', v || null); load(); }
  function setQ(v) { q = v; writeViewKey('lq', v || null); }

  async function load() {
    loading = true; err = '';
    try {
      if (pane === 'events') {
        const like = (s) => `%${String(s).replace(/[%_\\]/g, (c) => '\\' + c)}%`;
        const params = [like(slug), like(prefix)];
        let extra = '';
        if (level) { extra += ' AND a.level = ?'; params.push(level); }
        if (q) { extra += " AND (a.msg LIKE ? ESCAPE '\\' OR a.event LIKE ? ESCAPE '\\')"; params.push(like(q), like(q)); }
        const r = await query(
          `SELECT a.id, a.ts, a.level, a.source, a.event, substr(a.msg, 1, 400) AS msg FROM app_log a
            WHERE a.id > (SELECT MAX(id) - ${WINDOW} FROM app_log)
              AND (a.msg LIKE ? ESCAPE '\\' OR a.msg LIKE ? ESCAPE '\\')${extra}
            ORDER BY a.id DESC LIMIT 300`, params);
        events = r?.rows || [];
      } else {
        const t = `${prefix}collector_diag`;
        hasDiag = ((await query(`SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?`, [t]))?.rows || []).length > 0;
        if (!hasDiag) { marks = []; return; }
        const params = [];
        let extra = '';
        if (q) { extra = " AND (d.phase LIKE ? ESCAPE '\\' OR d.href LIKE ? ESCAPE '\\')"; const l = `%${q.replace(/[%_\\]/g, (c) => '\\' + c)}%`; params.push(l, l); }
        const r = await query(`SELECT d.id, d.at, d.wi, d.phase, substr(d.href, 1, 160) AS href FROM "${t}" d
                                WHERE d.id > (SELECT MAX(id) - ${MARKS} FROM "${t}")${extra} ORDER BY d.id DESC`, params);
        marks = r?.rows || [];
      }
    } catch (e) { err = e.message; } finally { loading = false; }
  }
  $effect(() => { slug; prefix; load(); });
</script>

<div class="wrap">
  <div class="bar">
    <div class="subs">
      <button class:on={pane === 'events'} onclick={() => pick('events')}>Events</button>
      <button class:on={pane === 'marks'} onclick={() => pick('marks')}>Collector marks</button>
    </div>
    {#if pane === 'events'}
      <select value={level} onchange={(e) => setLevel(e.currentTarget.value)}>
        <option value="">all levels</option><option value="info">info</option><option value="warn">warn</option><option value="error">error</option>
      </select>
    {/if}
    <input placeholder="filter text" value={q} oninput={(e) => setQ(e.currentTarget.value)} onkeydown={(e) => e.key === 'Enter' && load()} />
    <button class="btn" onclick={load} disabled={loading}>{loading ? 'Loading…' : 'Refresh'}</button>
    <span class="hint">{pane === 'events' ? `app_log rows naming ${slug} or ${prefix}, last ${WINDOW.toLocaleString()} ids` : `last ${MARKS} marks of ${prefix}collector_diag`}</span>
  </div>
  {#if err}<p class="err">{err}</p>{/if}
  {#if pane === 'events'}
    {#if !events.length && !loading}<p class="hint">No log rows name this app in the last {WINDOW.toLocaleString()} ids.</p>{/if}
    <table>
      <tbody>
        {#each events as e (e.id)}
          <tr class={e.level}><td class="ts">{e.ts}</td><td>{e.level}</td><td>{e.source}</td><td>{e.event}</td><td class="msg">{e.msg}</td></tr>
        {/each}
      </tbody>
    </table>
  {:else}
    {#if !hasDiag}<p class="hint">{slug} keeps no collector marks ({prefix}collector_diag doesn't exist).</p>{/if}
    <table>
      <tbody>
        {#each marks as m (m.id)}
          <tr><td class="ts">{m.at}</td><td>w{m.wi}</td><td>{m.phase}</td><td class="msg">{m.href}</td></tr>
        {/each}
      </tbody>
    </table>
  {/if}
</div>

<style>
  .wrap { padding: 10px 16px; }
  .bar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-bottom: 8px; }
  .subs { display: flex; gap: 4px; }
  .subs button, .btn { background: #fff; border: 1px solid #ccc; border-radius: 4px; padding: 4px 12px; cursor: pointer; font-size: 13px; }
  .subs button.on { background: #e8f0fe; border-color: #1a73e8; color: #1a73e8; font-weight: 600; }
  input, select { font-size: 13px; padding: 3px 6px; }
  table { border-collapse: collapse; width: 100%; }
  td { padding: 3px 8px; border-bottom: 1px solid #eee; font-size: 12px; vertical-align: top; }
  td.ts { white-space: nowrap; color: #666; }
  td.msg { font-family: ui-monospace, monospace; word-break: break-all; }
  tr.warn td { background: #fff8e1; }
  tr.error td { background: #ffebee; }
  .hint { color: #888; font-size: 12px; }
  .err { color: #c62828; }
</style>
