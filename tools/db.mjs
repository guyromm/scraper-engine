#!/usr/bin/env node
// CLI tool to query the extension's PGlite database via CDP.
//
// Uses the Chrome DevTools Protocol to find an extension page (dashboard or
// offscreen), then sends chrome.runtime.sendMessage({type:'db:query'}) and
// prints the results.
//
// Usage:
//   node ext-pg/tools/db.mjs "SELECT COUNT(*) FROM r"
//   node ext-pg/tools/db.mjs tables
//   node ext-pg/tools/db.mjs schema
//   node ext-pg/tools/db.mjs schema <table>
//   node ext-pg/tools/db.mjs "SELECT * FROM r LIMIT 5"         -- table format
//   node ext-pg/tools/db.mjs -x "SELECT * FROM r LIMIT 1"     -- expanded (vertical)
//   node ext-pg/tools/db.mjs --json "SELECT * FROM r LIMIT 5"  -- JSON output
//   echo "SELECT 1" | node ext-pg/tools/db.mjs                 -- stdin
//   node ext-pg/tools/db.mjs --params-file p.json "INSERT ... VALUES (?, ?)"  -- bind params from a JSON array file

import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));

// CDP debugging port(s) are discovered, never hardcoded. In priority order:
//   1. CDP_PORT / CDP_PORTS env var      — explicit override (comma/space separated)
//   2. CfT_PORT env var, then CfT_PORT from the nearest .env — the canonical port tmux.sh launches with
//   3. --remote-debugging-port of running Chrome processes (/proc scan) — robust fallback
// findDebugTarget probes these in order and stops at the first one exposing a usable
// extension/yad2 page, so a stale browser on another port is skipped automatically.
function candidatePorts() {
  const override = process.env.CDP_PORTS || process.env.CDP_PORT;
  if (override) {
    return [...new Set(override.split(/[\s,]+/).map(Number).filter(Boolean))];
  }
  const ports = [];
  const add = p => { if (p && !ports.includes(p)) ports.push(p); };
  // The tmux workers pass CfT_PORT in the ENVIRONMENT (WORKERS[...]="CfT_PORT=$CfT_PORT ..."). Without
  // this, a host whose .env lacks CfT_PORT fell through to the /proc scan, which returns ports in pid
  // order: with a second Chrome running (the #35 consumer) every monitor probed THAT browser's DB.
  add(Number(process.env.CfT_PORT) || null);
  add(portFromEnvFile());
  for (const p of portsFromProcesses()) add(p);
  return ports;
}

// Walk up from the script dir looking for a .env that declares CfT_PORT.
// (.env lives at the repo root; this script lives in tools/.)
function portFromEnvFile() {
  let dir = SCRIPT_DIR;
  for (let i = 0; i < 5; i++) {
    try {
      const txt = readFileSync(join(dir, '.env'), 'utf8');
      const m = txt.match(/^\s*CfT_PORT\s*=\s*["']?(\d+)/m);
      if (m) return Number(m[1]);
    } catch {}
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function portsFromProcesses() {
  // Linux /proc scan — finds whatever debugging port a running Chrome uses.
  let pids;
  try { pids = readdirSync('/proc').filter(p => /^\d+$/.test(p)); }
  catch { return []; }  // non-Linux or no /proc available
  const ports = [], sidePorts = new Set();
  for (const pid of pids) {
    let cmd;
    try { cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8'); }
    catch { continue; }
    if (!cmd.includes('chrome')) continue;
    const m = cmd.match(/--remote-debugging-port=(\d+)/);
    if (!m) continue;
    const n = Number(m[1]);
    // A SIDE INSTANCE (e.g. tmux.sh chrome-tiktok, its own small DB) is never the main DB: while the main Chrome is
    // down (every build) this fallback would otherwise hand its DB to a monitor, which would read its tiny r as a
    // WIPED main DB. Reach it only with an explicit CDP_PORT. Exclude the PORT, not just the flagged process: other
    // processes of that Chrome carry --remote-debugging-port without the flag, and one of them leaked 9226 to
    // feed-yield-monitor during a main restart (12-01: "yad2_effort_daily missing" on the TikTok DB).
    if (cmd.includes('--scraper-engine-side-instance')) { sidePorts.add(n); continue; }
    if (!ports.includes(n)) ports.push(n);
  }
  return ports.filter((n) => !sidePorts.has(n));
}

// ---- CDP helpers (no deps, uses built-in WebSocket) ----

async function findDebugTarget() {
  for (const port of candidatePorts()) {
    for (const host of ['127.0.0.1', '[::1]']) {
      try {
        const r = await fetch(`http://${host}:${port}/json`);
        const targets = await r.json();
        // Prefer dashboard, then any extension page (not service_worker — CDP Runtime.evaluate
        // hangs on MV3 service workers, and sendMessage from SW doesn't reach its own onMessage)
        // type === 'page' (2026-10-19): the app dashboard's SANDBOXED iframe (dashboard-host/sandbox.html)
        // also matches 'dashboard' and is often listed FIRST — it has no chrome.runtime, so every query
        // hung to the timeout and the monitors raised PROBE-FAIL "DB unreachable" while the DB answered
        // a host.html db:query in 656 ms.
        const dash = targets.find(t => t.type === 'page' &&
          t.url?.startsWith('chrome-extension://') && t.url?.includes('dashboard'));
        const ext = dash || targets.find(t =>
          t.url?.startsWith('chrome-extension://') &&
          (t.type === 'page' || t.type === 'background_page'));
        if (ext) return { wsUrl: ext.webSocketDebuggerUrl, needsIsolatedWorld: false };
        // Fallback: yad2 page with content script injected
        // (--silent-debugger-extension-api hides extension pages from CDP)
        const yad2 = targets.find(t =>
          t.type === 'page' && t.url?.includes('yad2.co.il'));
        if (yad2) return { wsUrl: yad2.webSocketDebuggerUrl, needsIsolatedWorld: true };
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
    const contexts = [];  // execution contexts reported by Runtime.enable
    const timer = setTimeout(() => reject(new Error('WebSocket timeout')), 5000);
    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolve({
        contexts,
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
      } else if (msg.method === 'Runtime.executionContextCreated') {
        contexts.push(msg.params.context);
      }
    });
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('WebSocket error')); });
    // A socket that closes with calls in flight (e.g. a multi-MB result) must FAIL them: otherwise the pending promise
    // leaves nothing on the event loop and node exits 0 with no output, which backup-config read as an empty result.
    ws.addEventListener('close', (e) => {
      for (const { rej } of cbs.values()) rej(new Error(`CDP socket closed (code ${e.code}) before the reply arrived`));
      cbs.clear();
    });
  });
}

let _runtimeEnabled = false;
let _isolatedContextId = null;

async function initRuntime(conn) {
  conn.contexts.length = 0;  // clear stale contexts
  await conn.call('Runtime.enable');
  _runtimeEnabled = true;
  if (conn.useIsolatedWorld) {
    await new Promise(r => setTimeout(r, 300));
    const extCtx = conn.contexts.find(c => c.origin?.startsWith('chrome-extension://'));
    if (!extCtx) throw new Error('No content script context found on page');
    _isolatedContextId = extCtx.id;
  }
}

async function dbQuery(conn, sql, params = []) {
  if (!_runtimeEnabled) await initRuntime(conn);

  const expr = `
    chrome.runtime.sendMessage({
      type: 'db:query',
      sql: ${JSON.stringify(sql)},
      params: ${JSON.stringify(params)},
    })
  `;
  const evalParams = {
    expression: expr,
    awaitPromise: true,
    returnByValue: true,
  };
  if (_isolatedContextId != null) {
    evalParams.contextId = _isolatedContextId;
  }
  const result = await conn.call('Runtime.evaluate', evalParams);

  // If the content script context is invalidated (extension reloaded since page load),
  // reload the page via CDP to get a fresh content script, then retry once.
  if (result.exceptionDetails && conn.useIsolatedWorld) {
    const errDesc = result.exceptionDetails.exception?.description || '';
    if (errDesc.includes('Extension context invalidated')) {
      await conn.call('Page.enable');
      await conn.call('Page.reload');
      // Wait for page to reload and content script to inject
      await new Promise(r => setTimeout(r, 5000));
      _runtimeEnabled = false;
      _isolatedContextId = null;
      await initRuntime(conn);
      const evalParams2 = { expression: expr, awaitPromise: true, returnByValue: true };
      if (_isolatedContextId != null) evalParams2.contextId = _isolatedContextId;
      const retry = await conn.call('Runtime.evaluate', evalParams2);
      if (retry.exceptionDetails) throw new Error(retry.exceptionDetails.text);
      const val = retry.result?.value;
      if (val?.error) throw new Error(val.error);
      return val;
    }
  }

  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.text);
  }
  const val = result.result?.value;
  if (val?.error) throw new Error(val.error);
  return val;
}

// ---- Formatters ----

function fmt(v) {
  if (v === null || v === undefined) return 'NULL';
  // jsonb/json columns arrive as parsed JS objects/arrays — render full JSON
  // source (like native psql dumps full field contents), not "[object Object]".
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

function printTable(rows, columns) {
  if (!rows.length) { console.log('(0 rows)'); return; }
  const cols = columns || Object.keys(rows[0]);
  const widths = cols.map(c => c.length);
  const formatted = rows.map(row =>
    cols.map((c, i) => {
      const v = fmt(row[c]);
      widths[i] = Math.max(widths[i], v.length);
      return v;
    })
  );
  const sep = widths.map(w => '-'.repeat(w + 2)).join('+');
  console.log(' ' + cols.map((c, i) => c.padEnd(widths[i])).join(' | '));
  console.log(sep);
  for (const row of formatted) {
    console.log(' ' + row.map((v, i) => v.padEnd(widths[i])).join(' | '));
  }
  console.log(`(${rows.length} rows)`);
}

function printTuples(rows, columns) {
  if (!rows.length) return;
  const cols = columns || Object.keys(rows[0]);
  for (const row of rows) {
    console.log(cols.map(c => {
      const v = row[c];
      if (v === null || v === undefined) return '';
      return typeof v === 'object' ? JSON.stringify(v) : String(v);
    }).join('|'));
  }
}

// CSV output (RFC 4180): a header row of column names, then one row per record. A field is quoted iff
// it contains a comma, double-quote or newline; embedded quotes are doubled. NULL renders as an empty
// (unquoted) field; object/array values render as their JSON. No footer/row-count, so the output is a
// clean CSV suitable for `./psql --csv "SELECT …" > file.csv`. Emits the header even for 0 rows when
// the column list is known (from the driver), so an empty result still yields a valid one-line CSV.
function printCsv(rows, columns) {
  const cols = columns || (rows.length ? Object.keys(rows[0]) : null);
  if (!cols) return;   // no columns knowable (0 rows, no driver column list) → nothing to emit
  const cell = (v) => {
    if (v === null || v === undefined) return '';
    const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  console.log(cols.map(cell).join(','));
  for (const row of rows) console.log(cols.map(c => cell(row[c])).join(','));
}

function printExpanded(rows, columns) {
  if (!rows.length) { console.log('(0 rows)'); return; }
  const cols = columns || Object.keys(rows[0]);
  const maxKey = Math.max(...cols.map(c => c.length));
  for (let i = 0; i < rows.length; i++) {
    console.log(`-[ RECORD ${i + 1} ]` + '-'.repeat(Math.max(0, 40 - 12 - String(i+1).length)));
    for (const c of cols) {
      console.log(`${c.padStart(maxKey)} | ${fmt(rows[i][c])}`);
    }
  }
  console.log(`(${rows.length} rows)`);
}

// ---- Built-in commands ----

// SQLite catalog (was pg_tables/pg_views/information_schema/pg_constraint/pg_indexes).
async function cmdTables(conn) {
  const r = await dbQuery(conn,
    `SELECT name, type FROM sqlite_master
     WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%'
     ORDER BY type, name`);
  printTable(r.rows, r.columns);
}

async function cmdDdl(conn, name) {
  if (!name) {
    console.error('Usage: ./psql ddl <name>');
    process.exit(1);
  }
  const safeName = name.replace(/'/g, "''");
  // SQLite stores the exact original CREATE text for every object in sqlite_master.
  const obj = await dbQuery(conn,
    `SELECT type, sql FROM sqlite_master WHERE name = '${safeName}' AND sql IS NOT NULL`);
  if (!obj.rows.length) {
    console.error(`No object named '${name}'`);
    process.exit(1);
  }
  console.log(obj.rows[0].sql.trim() + ';');
  // For a table, also print its indexes (sqlite_master rows of type 'index' that
  // carry SQL — auto-indexes for PK/UNIQUE have NULL sql and are skipped).
  if (obj.rows[0].type === 'table') {
    const idx = await dbQuery(conn,
      `SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='${safeName}' AND sql IS NOT NULL ORDER BY name`);
    for (const r of idx.rows) console.log(r.sql.trim() + ';');
  }
}

async function cmdSchema(conn, name) {
  if (name) {
    // Column info via PRAGMA table_info (works for tables AND views).
    const r = await dbQuery(conn,
      `SELECT name AS column_name, type AS data_type,
              CASE WHEN "notnull" = 1 THEN 'NO' ELSE 'YES' END AS is_nullable,
              dflt_value AS column_default
       FROM pragma_table_info('${name.replace(/'/g, "''")}')`);
    if (r.rows.length) {
      console.log(`-- Table/view: ${name}`);
      printTable(r.rows, r.columns);
    } else {
      console.error(`No object named '${name}'`);
    }
  } else {
    // All tables/views — SQLite has no cheap per-object column count in one query,
    // so just list name + type (use `./psql schema <name>` for columns).
    const r = await dbQuery(conn,
      `SELECT name, type FROM sqlite_master
       WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%'
       ORDER BY type, name`);
    printTable(r.rows, r.columns);
  }
}

// ---- Main ----

async function main() {
  const args = process.argv.slice(2);
  let jsonMode = false;
  let expandedMode = false;
  let tuplesOnly = false;
  let csvMode = false;
  // --params-file <path>: bind ? placeholders from a JSON array in a file, so a secret (an import_remote
  // password, say) never appears on a command line, in shell history or in the SQL text slow_op_log keeps.
  let params = [];
  const pf = args.indexOf('--params-file');
  if (pf !== -1) { params = JSON.parse(readFileSync(args[pf + 1], 'utf8')); args.splice(pf, 2); }
  const filtered = args.filter(a => {
    if (a === '--json' || a === '-j') { jsonMode = true; return false; }
    if (a === '--csv') { csvMode = true; return false; }
    if (a === '-x' || a === '--expanded') { expandedMode = true; return false; }
    // Support -t, -A, -q and combined forms like -qtA, -tA, -At, etc.
    if (/^-[qtA]{1,3}$/.test(a) && a.includes('t')) { tuplesOnly = true; return false; }
    return true;
  });

  // Read from stdin if no args and stdin is piped
  let input = filtered.join(' ').trim();
  if (!input && !process.stdin.isTTY) {
    input = '';
    for await (const chunk of process.stdin) input += chunk;
    input = input.trim();
  }

  const target = await findDebugTarget();
  if (!target) {
    console.error('No Chrome extension page found. Is Chrome running with --remote-debugging-port?');
    process.exit(1);
  }
  const conn = await cdp(target.wsUrl);
  conn.useIsolatedWorld = target.needsIsolatedWorld;

  try {
    if (!input || input === 'help') {
      console.log(`Usage:
  ./psql "SQL"           Run a query, print table
  ./psql -x "SQL"        Run a query, expanded vertical display
  ./psql -tA "SQL"       Run a query, tuples only (no headers/footers, pipe-delimited)
  ./psql --json "SQL"    Run a query, print JSON
  ./psql --csv "SQL"     Run a query, print CSV (header + rows, RFC 4180) — e.g. ./psql --csv "…" > out.csv
  ./psql tables          List tables and views
  ./psql schema          Show all objects with column counts
  ./psql schema <name>   Show columns for one table/view
  ./psql ddl <name>      Show CREATE statement for a table/view/index`);
    } else if (input === 'tables') {
      await cmdTables(conn);
    } else if (input.startsWith('ddl')) {
      const name = input.replace(/^ddl\s*/, '').trim() || null;
      await cmdDdl(conn, name);
    } else if (input.startsWith('schema')) {
      const name = input.replace(/^schema\s*/, '').trim() || null;
      await cmdSchema(conn, name);
    } else {
      const r = await dbQuery(conn, input, params);
      if (jsonMode) {
        console.log(JSON.stringify(r.rows, null, 2));
      } else if (csvMode) {
        printCsv(r.rows, r.columns);
      } else if (tuplesOnly) {
        printTuples(r.rows, r.columns);
      } else if (expandedMode) {
        printExpanded(r.rows, r.columns);
      } else {
        printTable(r.rows, r.columns);
      }
    }
  } finally {
    conn.close();
  }
}

main().catch(e => { console.error('Error:', e.message); process.exit(1); });
