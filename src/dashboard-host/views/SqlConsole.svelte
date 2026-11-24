<script>
  import { query, exec } from '../../db/api.js';

  let sql = $state("SELECT type, name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name");
  let rows = $state([]);
  let columns = $state([]);
  let error = $state('');
  let elapsed = $state(0);
  let running = $state(false);
  let execResult = $state('');

  function isWriteStatement(s) {
    const trimmed = s.trimStart().toUpperCase();
    return /^(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP)\b/.test(trimmed);
  }

  async function run() {
    if (running) return;
    running = true;
    error = '';
    execResult = '';
    rows = [];
    columns = [];
    const t0 = performance.now();
    try {
      if (isWriteStatement(sql)) {
        const result = await exec(sql);
        execResult = `${result.changes ?? 0} row(s) affected`;
      } else {
        const result = await query(sql);
        rows = result.rows || [];
        columns = result.columns || [];
      }
      elapsed = Math.round(performance.now() - t0);
    } catch (e) {
      error = e.message;
      elapsed = Math.round(performance.now() - t0);
    }
    running = false;
  }

  function handleKeydown(e) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      run();
    }
  }
</script>

<div class="console">
  <div class="editor">
    <textarea
      bind:value={sql}
      onkeydown={handleKeydown}
      spellcheck="false"
      placeholder="SELECT * FROM r LIMIT 10"
      rows="4"
    ></textarea>
    <div class="toolbar">
      <button onclick={run} disabled={running}>
        {running ? 'Running...' : 'Run (Ctrl+Enter)'}
      </button>
      {#if elapsed > 0}
        <span class="meta">{execResult || `${rows.length} rows`} in {elapsed}ms</span>
      {/if}
    </div>
  </div>

  {#if error}
    <pre class="error">{error}</pre>
  {/if}

  {#if columns.length > 0}
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            {#each columns as col}
              <th>{col}</th>
            {/each}
          </tr>
        </thead>
        <tbody>
          {#each rows as row}
            <tr>
              {#each columns as col}
                <td>{row[col] ?? ''}</td>
              {/each}
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/if}
</div>

<style>
  .console { display: flex; flex-direction: column; gap: 8px; }
  .editor { display: flex; flex-direction: column; gap: 6px; }
  textarea {
    width: 100%;
    font-family: 'SF Mono', 'Fira Code', monospace;
    font-size: 13px;
    padding: 8px;
    border: 1px solid #ccc;
    border-radius: 4px;
    resize: vertical;
    background: #1e1e2e;
    color: #cdd6f4;
  }
  .toolbar {
    display: flex;
    align-items: center;
    gap: 12px;
  }
  button {
    padding: 6px 14px;
    border: 1px solid #aaa;
    border-radius: 4px;
    background: #fff;
    cursor: pointer;
    font-size: 13px;
  }
  button:hover { background: #f0f0f0; }
  button:disabled { opacity: 0.5; cursor: default; }
  .meta { color: #666; font-size: 12px; }
  .error {
    background: #fdd;
    color: #900;
    padding: 8px;
    border-radius: 4px;
    font-size: 12px;
    white-space: pre-wrap;
  }
  .table-wrap {
    overflow: auto;
    max-height: 70vh;
    border: 1px solid #ddd;
    border-radius: 4px;
  }
  table {
    border-collapse: collapse;
    font-size: 12px;
    white-space: nowrap;
  }
  th, td {
    padding: 4px 8px;
    border-bottom: 1px solid #eee;
    text-align: left;
    max-width: 400px;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  th {
    position: sticky;
    top: 0;
    background: #f5f5f5;
    font-weight: 600;
    border-bottom: 2px solid #ddd;
  }
  tr:hover td { background: #f8f8ff; }
</style>
