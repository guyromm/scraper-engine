#!/usr/bin/env node
// Collection monitor — refreshes every N seconds showing:
//   - Current effort + page from content script badge marker
//   - Last visit per subcat (from r table page_url)
//   - Rows collected in last hour per subcat
//   - Snapshot health (last run, counts)
//
// Usage:
//   node ext/tools/monitor.mjs            # one-shot
//   node ext/tools/monitor.mjs --watch    # refresh every 60s
//   node ext/tools/monitor.mjs -n 30      # refresh every 30s

const CDP_PORTS = [9223, 9222, 9229];

// ---- CDP helpers ----

async function findDebugUrl() {
  for (const port of CDP_PORTS) {
    for (const host of ['127.0.0.1', '[::1]']) {
      try {
        const r = await fetch(`http://${host}:${port}/json`);
        const targets = await r.json();
        const dash = targets.find(t => t.type === 'page' &&   // not the sandboxed app iframe (no chrome.runtime) — see db.mjs
          t.url?.startsWith('chrome-extension://') && t.url?.includes('dashboard'));
        const ext = dash || targets.find(t =>
          t.url?.startsWith('chrome-extension://') && (t.type === 'page' || t.type === 'background_page'));
        if (ext) return ext.webSocketDebuggerUrl;
      } catch {}
    }
  }
  return null;
}

async function findPageTarget() {
  for (const port of CDP_PORTS) {
    for (const host of ['127.0.0.1', '[::1]']) {
      try {
        const r = await fetch(`http://${host}:${port}/json`);
        const targets = await r.json();
        const page = targets.find(t =>
          t.type === 'page' && t.url?.includes('yad2.co.il'));
        if (page) return { wsUrl: page.webSocketDebuggerUrl, url: page.url };
      } catch {}
    }
  }
  return null;
}

function cdp(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 1;
    const cbs = new Map();
    const timer = setTimeout(() => reject(new Error('WS timeout')), 5000);
    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolve({
        call(method, params = {}) {
          const myId = id++;
          return new Promise((res, rej) => {
            cbs.set(myId, { res, rej });
            ws.send(JSON.stringify({ id: myId, method, params }));
          });
        },
        close() { ws.close(); },
      });
    });
    ws.addEventListener('message', e => {
      const msg = JSON.parse(e.data);
      if (msg.id && cbs.has(msg.id)) {
        const { res, rej } = cbs.get(msg.id);
        cbs.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message));
        else res(msg.result);
      }
    });
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('WS error')); });
  });
}

async function dbQuery(conn, sql) {
  const expr = `chrome.runtime.sendMessage({ type: 'db:query', sql: ${JSON.stringify(sql)}, params: [] })`;
  const result = await conn.call('Runtime.evaluate', {
    expression: expr, awaitPromise: true, returnByValue: true,
  });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
  const val = result.result?.value;
  if (val?.error) throw new Error(val.error);
  return val?.rows || [];
}

// ---- Formatters ----

function ago(isoTs) {
  if (!isoTs) return 'never';
  // PGlite returns timestamptz as ISO string (may already have Z or +00 suffix)
  const d = new Date(isoTs);
  if (isNaN(d.getTime())) return 'never';
  const ms = Date.now() - d.getTime();
  if (ms < 0) return 'just now';
  if (ms < 60_000) return Math.round(ms / 1000) + 's ago';
  if (ms < 3600_000) return Math.round(ms / 60_000) + 'm ago';
  return (ms / 3600_000).toFixed(1) + 'h ago';
}

function pad(s, n) { return String(s).padEnd(n); }
function rpad(s, n) { return String(s).padStart(n); }

// ---- Main ----

async function run() {
  const wsUrl = await findDebugUrl();
  if (!wsUrl) {
    console.error('No Chrome extension page found on port 9222.');
    process.exit(1);
  }

  const conn = await cdp(wsUrl);

  try {
    const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
    console.log(`\x1b[1m=== Collection Monitor === ${now}\x1b[0m\n`);

    // ---- Current page + content script status ----
    const pageTarget = await findPageTarget();
    let badge = '?';
    if (pageTarget) {
      try {
        const pageConn = await cdp(pageTarget.wsUrl);
        const r = await pageConn.call('Runtime.evaluate', {
          expression: 'document.documentElement.getAttribute("data-yad2cs")',
        });
        badge = r.result?.value || '?';
        pageConn.close();
      } catch {}
    }

    console.log(`  \x1b[36mPage:\x1b[0m  ${pageTarget?.url || 'none'}`);
    console.log(`  \x1b[36mState:\x1b[0m ${badge}\n`);

    // ---- Per-subcat: last visit + last hour counts ----
    const subcats = await dbQuery(conn, `
      SELECT
        e.effort,
        e.path_prefix,
        e.enabled,
        (SELECT MAX(r.ts) FROM r WHERE r.page_url LIKE '%' || e.path_prefix || '%'
           OR r.url LIKE '%' || REPLACE(REPLACE(e.path_prefix, '/vehicles/', ''), '/realestate/', '') || '%') AS last_seen,
        (SELECT COUNT(*) FROM r WHERE (r.page_url LIKE '%' || e.path_prefix || '%'
           OR r.url LIKE '%' || REPLACE(REPLACE(e.path_prefix, '/vehicles/', ''), '/realestate/', '') || '%')
           AND r.ts > now() - interval '1 hour') AS last_hour
      FROM collection_effort e
      ORDER BY e.effort
    `);

    console.log(`  \x1b[1m${pad('Effort', 40)} ${rpad('1h', 5)} ${pad('Last seen', 12)} Enabled\x1b[0m`);
    console.log(`  ${'-'.repeat(72)}`);
    for (const s of subcats) {
      const en = s.enabled ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m';
      const ls = ago(s.last_seen);
      const hour = s.last_hour || 0;
      const hourColor = hour > 0 ? '\x1b[32m' : '\x1b[90m';
      console.log(`  ${pad(s.effort, 40)} ${hourColor}${rpad(hour, 5)}\x1b[0m ${pad(ls, 12)} ${en}`);
    }

    // ---- Snapshot health ----
    const snapLogs = await dbQuery(conn, `
      SELECT ts, msg FROM log WHERE source = 'snapshot' ORDER BY ts DESC LIMIT 5
    `);
    const errors = await dbQuery(conn, `
      SELECT ts, msg FROM log WHERE level = 'error' ORDER BY ts DESC LIMIT 3
    `);

    console.log(`\n  \x1b[1mRecent snapshots:\x1b[0m`);
    for (const l of snapLogs) {
      console.log(`    ${ago(l.ts).padEnd(10)} ${l.msg}`);
    }

    if (errors.length) {
      console.log(`\n  \x1b[31;1mRecent errors:\x1b[0m`);
      for (const e of errors) {
        console.log(`    ${ago(e.ts).padEnd(10)} ${e.msg}`);
      }
    }

    // ---- Totals ----
    const totals = await dbQuery(conn, `
      SELECT 'cars' AS cat, COUNT(*) AS rows, COUNT(DISTINCT token) AS tokens FROM vehicles_cars_results_all_snapshot
      UNION ALL
      SELECT 'realestate', COUNT(*), COUNT(DISTINCT token) FROM realestate_results_all_snapshot
    `);
    const rTotal = await dbQuery(conn, `SELECT COUNT(*) AS c FROM r`);

    console.log(`\n  \x1b[1mTotals:\x1b[0m`);
    console.log(`    r table:    ${rTotal[0]?.c || 0} rows`);
    for (const t of totals) {
      console.log(`    ${pad(t.cat + ':', 14)} ${rpad(t.rows, 7)} rows, ${rpad(t.tokens, 6)} tokens`);
    }
    console.log('');
  } finally {
    conn.close();
  }
}

// ---- CLI ----

const args = process.argv.slice(2);
let interval = 0;
if (args.includes('--watch') || args.includes('-w')) interval = 60;
const nIdx = args.indexOf('-n');
if (nIdx >= 0 && args[nIdx + 1]) interval = parseInt(args[nIdx + 1], 10);

async function loop() {
  while (true) {
    console.clear();
    try {
      await run();
    } catch (e) {
      console.error('Error:', e.message);
    }
    if (!interval) break;
    await new Promise(r => setTimeout(r, interval * 1000));
  }
}

loop().catch(e => { console.error('Error:', e.message); process.exit(1); });
