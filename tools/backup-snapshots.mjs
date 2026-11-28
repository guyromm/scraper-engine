#!/usr/bin/env node
// Daily SNAPSHOT backup — dumps EVERY *_snapshot table (discovered at runtime) to disk.
//
// Why not tools/snap_dump.mjs: that tool hardcodes SNAPSHOT_TABLES to the pre-prefix yad2 names
// (vehicles_cars_*, realestate_*) which NO LONGER EXIST — running it today backs up nothing. Apps
// come and go (facebook/whatsapp/yad2/…), so the table list must be DISCOVERED from sqlite_master,
// never hardcoded.
//
// Why not `db:dump` (whole DB): the live DB is a single ~33GB SQLite file and db:dump buffers the
// entire file in memory (plus a compressed copy) → OOM. snap:dump streams per table in batches and
// releases the DB mutex between them, so it is safe alongside live collection. Raw `r` is NOT
// covered (it isn't in snapshotMap) — this backs up the derived snapshot tables.
//
// Usage: node tools/backup-snapshots.mjs <outDir>
// Exit: 0 ok · non-zero on failure (so the wrapper/monitor can alarm).

import { mkdirSync, writeFileSync, appendFileSync, statSync, readFileSync, existsSync, renameSync, rmSync } from 'fs';
import { resolve, join, dirname, basename } from 'path';

// INCREMENTAL CHAIN (2026-10-16). A FULL dump of every snapshot table every night took 2-3 h (one table is
// 33G / 6.6M rows and grows ~2.7G/day), halved capture for ~2 h and wrote ~40G/day. Now: one FULL dump, then
// nightly INCREMENTALS — only rows with rowid above the previous night's cutoff — through the SAME
// snap:dump sinceRowid path the Snapshots → Dump UI offers ("Incremental"), so this backup exercises the
// user-facing export every night. The chain state lives ON DISK (<BACKUP_DIR>/chain.json), never in the DB:
// it must survive the DB wipe it exists to recover from. A new full dump starts when there is no chain, the
// chain's full is >= FULL_EVERY_DAYS old, BACKUP_FULL=1, or a table's MAX(rowid) fell below its cutoff (the
// DB was reset) — that table alone is re-dumped in full. Restore = the chain's full folder + every later
// folder of the chain, in any order (every import is ON CONFLICT DO NOTHING). See docs/DISASTER-RECOVERY.md.
const FULL_EVERY_DAYS = Number(process.env.FULL_EVERY_DAYS || 7);
import WebSocket from 'ws';

const CDP_PORTS = [Number(process.env.CDP_PORT || process.env.CfT_PORT || 9223), 9222, 9229];
const READ_CHUNK = 512 * 1024;

async function findExtensionTarget() {
  for (const port of CDP_PORTS) {
    for (const host of ['127.0.0.1', '[::1]']) {
      try {
        const r = await fetch(`http://${host}:${port}/json`);
        const targets = await r.json();
        // MUST be a real extension-origin PAGE. The dashboard's sandbox.html is an IFRAME with a
        // sandboxed origin — OPFS there fails with "Storage directory access is denied because the
        // context is sandboxed". Match type==='page' (host.html) and explicitly reject sandbox frames.
        const ok = (x) => x.url?.startsWith('chrome-extension://') && !x.url.includes('sandbox') && x.webSocketDebuggerUrl;
        const t = targets.find(x => ok(x) && x.type === 'page')
               || targets.find(x => ok(x) && x.type === 'background_page');   // offscreen doc also works
        if (t?.webSocketDebuggerUrl) return t.webSocketDebuggerUrl;
      } catch {}
    }
  }
  return null;
}

function cdp(wsUrl) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl, { perMessageDeflate: false, maxPayload: 512 * 1024 * 1024 });
    let id = 0; const pending = new Map();
    ws.on('message', (d) => {
      const m = JSON.parse(d);
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    });
    ws.on('error', rej);
    // A CLOSED SOCKET MUST FAIL EVERY PENDING CALL (2026-10-08). Without this, Chrome dying mid-dump
    // left the in-flight call unresolved forever; with nothing else scheduled Node simply EXITED 0, and
    // daily-backup.sh recorded "BACKUP OK" for a set holding 3 of 15 tables.
    let closed = false;
    ws.on('close', () => {
      closed = true;
      for (const r of pending.values()) r({ error: { message: 'CDP connection closed (Chrome went away mid-backup)' } });
      pending.clear();
    });
    ws.on('open', () => res({
      call: (method, params = {}) => new Promise((r) => {
        if (closed) return r({ error: { message: 'CDP connection closed' } });
        const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params }));
      }),
      close: () => ws.close(),
    }));
  });
}

// Evaluate an async expression in the extension page and return its value.
async function evalPage(conn, expr) {
  const r = await conn.call('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true, timeout: 1800000 });
  if (r.error) throw new Error(JSON.stringify(r.error));
  const res = r.result?.result;
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.text || 'eval threw');
  const v = res?.value;
  if (v && v.__error) throw new Error(v.__error);
  return v;
}

async function main() {
  const outDir = resolve(process.argv[2] || process.cwd());
  mkdirSync(outDir, { recursive: true });

  const wsUrl = await findExtensionTarget();
  if (!wsUrl) { console.error('FATAL: no chrome-extension:// page on the debug port (is Chrome up?)'); process.exit(3); }
  const conn = await cdp(wsUrl);
  await conn.call('Runtime.enable');

  // 1. DISCOVER snapshot tables (never hardcode — see header).
  const tableNames = await evalPage(conn, `
    (async () => { try {
      const r = await chrome.runtime.sendMessage({ type: 'db:query',
        sql: "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '%_snapshot' ORDER BY name", params: [] });
      return (r?.rows || []).map(x => x.name);
    } catch (e) { return { __error: String(e && e.message || e) }; } })()`);
  if (!Array.isArray(tableNames) || !tableNames.length) { console.error('FATAL: discovered no *_snapshot tables'); process.exit(3); }
  // TEST HOOK: BACKUP_TABLES=a,b restricts the run to those tables (exercise the chain on a small table into a
  // scratch dir). Never set in the nightly wrapper.
  if (process.env.BACKUP_TABLES) {
    const only = new Set(process.env.BACKUP_TABLES.split(',').map((x) => x.trim()).filter(Boolean));
    tableNames.splice(0, tableNames.length, ...tableNames.filter((t) => only.has(t)));
    console.error(`BACKUP_TABLES: restricted to ${tableNames.join(', ') || '(none)'}`);
  }
  console.error(`discovered ${tableNames.length} snapshot tables`);

  // 2. Dump them, ONE TABLE PER CALL. Two reasons:
  //  (a) snap:dump REJECTS the whole batch if ANY table isn't in an app's snapshotMap — a table can
  //      exist in sqlite_master while its app is gone/disabled (observed: an orphan
  //      yad2_market_riding_tool_results_all_snapshot failed the entire backup with
  //      "unknown snapshot table"). Per-table calls let us SKIP the orphan and still back up the rest.
  //  (b) peak memory stays low — snapshotDump streams internally, and one table at a time bounds it.
  const dumped = [], skipped = [];
  let totalBytes = 0, fileCount = 0;

  // Chain decision.
  const backupDir = dirname(outDir), stamp = basename(outDir);
  const chainPath = join(backupDir, 'chain.json');
  let chain = null;
  try { chain = JSON.parse(readFileSync(chainPath, 'utf8')); } catch {}
  const ageDays = chain?.full ? (Date.parse(stamp) - Date.parse(chain.full)) / 86400000 : Infinity;
  const fullRun = !chain || process.env.BACKUP_FULL === '1' || !(ageDays < FULL_EVERY_DAYS)
               || !existsSync(join(backupDir, chain.full, '.OK'));
  console.error(fullRun ? `FULL backup (new chain${chain ? `; previous full ${chain.full}, ${ageDays.toFixed(1)} d old` : ''})`
                        : `INCREMENTAL backup on chain from ${chain.full} (${(chain.days || []).length} day(s) so far)`);
  const ranges = {};   // table -> { fromRowid, toRowid, rows, incremental, files }

  // PROGRESS HEARTBEAT (2026-11-27). snap:dump writes a whole table into OPFS snap-transfer/ before this script copies
  // it out, so on the weekly full the 8 GB real-estate table puts nothing in outDir for ~2.5 h and backup-monitor (which
  // reads the newest mtime in outDir) called a working dump HUNG after 60 min. While a table dumps, read the size of its
  // staging files every minute and touch outDir/.progress whenever it grew: a dump that is writing keeps the folder
  // fresh, one that stopped writing still goes quiet and is reported HUNG. Read-only on OPFS, no DB access.
  const stagedBytes = (t) => evalPage(conn, `
      (async () => { try {
        const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('snap-transfer', { create: false });
        let n = 0;
        for await (const [name, h] of dir) if (h.kind === 'file' && name.startsWith(${JSON.stringify(t + '.')}) && !name.includes('__')) n += (await h.getFile()).size;
        return n;
      } catch (e) { return 0; } })()`).catch(() => 0);
  const progressPath = join(outDir, '.progress');
  const withHeartbeat = async (t, work) => {
    let last = -1;
    const tick = setInterval(async () => {
      const n = await stagedBytes(t);
      if (n > last) { last = n; try { writeFileSync(progressPath, `${new Date().toISOString()} ${t} ${n}\n`); } catch {} }
    }, 60_000);
    try { return await work; } finally { clearInterval(tick); }
  };

  const dumpOne = async (t, sinceRowid) => {
    const spec = { table: t, mode: 'all' };
    if (sinceRowid != null) spec.sinceRowid = sinceRowid;
    return await withHeartbeat(t, evalPage(conn, `
      (async () => { try {
        const r = await chrome.runtime.sendMessage({ type: 'snap:dump', tables: [${JSON.stringify(spec)}], timeRange: null });
        return r || {};
      } catch (e) { return { __error: String(e && e.message || e) }; } })()`).catch(e => ({ error: e.message })));
  };

  for (const t of tableNames) {
    const since = (!fullRun && chain?.tables && chain.tables[t] != null) ? Number(chain.tables[t]) : null;
    // FULL = INCREMENTAL FROM ROWID 0 (2026-10-18). The mode-'all' dump pages in (key, observedAt) order through
    // the unique index — scattered reads over the whole table; on the 7M-row real-estate table under host load it
    // froze the single DB connection for >1 h (2026-10-17 04:xx and 2026-10-18 05:00, both killed). The rowid path
    // walks the table b-tree sequentially and yields between batches. Same rows, same restore (ON CONFLICT).
    let res = await dumpOne(t, since != null ? since : 0);
    let range = res?.ranges?.[0];
    // The table shrank below the chain's cutoff => the DB was reset since: this table needs a FULL dump.
    if (!res?.error && since != null && range && Number(range.toRowid) < since) {
      console.error(`  ${t}: MAX(rowid) ${range.toRowid} < chain cutoff ${since} — table was reset; dumping it in FULL`);
      res = await dumpOne(t, 0); range = res?.ranges?.[0];
    }
    if (res?.error) {
      // An unknown/orphan table is EXPECTED and non-fatal; anything else is a real failure.
      if (/unknown snapshot table/i.test(res.error)) { skipped.push(t); console.error(`  skip ${t} (not in any app's snapshotMap)`); continue; }
      throw new Error(`${t}: ${res.error}`);
    }
    // 3. Stream THIS table's files out IMMEDIATELY. snap:dump CLEARS snap-transfer/ at the start of
    //    every call, so files must be drained per table — enumerating once at the end would only ever
    //    find the LAST table's output.
    const files = await evalPage(conn, `
      (async () => { try {
        const root = await navigator.storage.getDirectory();
        const dir = await root.getDirectoryHandle('snap-transfer', { create: false });
        const out = [];
        for await (const [name, h] of dir) {
          // Only this dump's own files (2026-11-06). snap-transfer/ is shared with P2P downloads, whose staging files are
          // named <peerId>_<seed>__<table>.<flavor>.jsonl.zst; the dump used to copy those into the backup set too
          // (7 on 11-05: peer data in OUR backup, and inflated file counts).
          if (h.kind === 'file' && /^[a-z0-9_]+\\.(r\\d+-\\d+\\.)?(ids|data)\\.jsonl\\.zst$/.test(name) && !name.includes('__')) {
            const f = await h.getFile(); out.push({ name, size: f.size });
          }
        }
        return out.sort((a,b) => a.name.localeCompare(b.name));
      } catch (e) { return { __error: String(e && e.message || e) }; } })()`);
    // A known table that dumped NOTHING is a failed backup of that table — UNLESS it has no rows, in
    // which case there is legitimately nothing to write (fb_rgq_snapshot sits at 0 rows).
    if (!Array.isArray(files) || !files.length) {
      const n = await evalPage(conn, `
        (async () => { try {
          const r = await chrome.runtime.sendMessage({ type: 'db:query', sql: 'SELECT COUNT(*) AS n FROM "${t}"', params: [] });
          return r?.rows?.[0]?.n;
        } catch (e) { return { __error: String(e && e.message || e) }; } })()`);
      // An incremental with no new rows is legitimately empty (range.rows = 0).
      if (!(range && range.incremental && Number(range.rows) === 0) && Number(n) !== 0) throw new Error(`${t}: dump produced no files but the table has ${n} rows`);
      console.error(`  ${t}: ${range?.incremental ? 'no new rows since ' + range.fromRowid : 'empty (0 rows)'} — nothing to dump`);
      if (range) ranges[t] = { ...range, files: [] };
      dumped.push(t);
      continue;
    }
    if (range) ranges[t] = { ...range, files: files.map(f => f.name) };

    for (const f of files) {
      const dest = join(outDir, f.name);
      writeFileSync(dest, Buffer.alloc(0));
      // base64 chunks — never whole-file in memory.
      for (let off = 0; off < f.size; off += READ_CHUNK) {
        const b64 = await evalPage(conn, `
          (async () => { try {
            const root = await navigator.storage.getDirectory();
            const dir = await root.getDirectoryHandle('snap-transfer', { create: false });
            const h = await dir.getFileHandle(${JSON.stringify(f.name)}, { create: false });
            const file = await h.getFile();
            // FileReader encodes natively, off the JS loop. The old per-byte string build ran ~70k times per
            // 35G file on the OFFSCREEN document's main thread — the same thread that relays every DB message —
            // and stalled capture for 10+ min on a loaded host (2026-10-18 07:28, 07:55-08:15).
            const blob = file.slice(${off}, ${off + READ_CHUNK});
            const url = await new Promise((res, rej) => { const fr = new FileReader();
              fr.onload = () => res(fr.result); fr.onerror = () => rej(fr.error); fr.readAsDataURL(blob); });
            return url.slice(url.indexOf(',') + 1);
          } catch (e) { return { __error: String(e && e.message || e) }; } })()`);
        appendFileSync(dest, Buffer.from(b64, 'base64'));
      }
      const got = statSync(dest).size;
      if (got !== f.size) throw new Error(`size mismatch for ${f.name}: got ${got}, expected ${f.size}`);
      totalBytes += got; fileCount++;
      // FREE THE OPFS STAGING COPY NOW (2026-10-17). snap:dump writes each file into OPFS snap-transfer/ and only
      // clears it at the NEXT dump — so the last big table's ~33G staging file sat inside the browser profile all
      // day, on a disk at 94-95%. Once the copy on disk is verified (size check above), remove the staged one.
      await evalPage(conn, `
        (async () => { try {
          const root = await navigator.storage.getDirectory();
          const dir = await root.getDirectoryHandle('snap-transfer', { create: false });
          await dir.removeEntry(${JSON.stringify(f.name)});
          return true;
        } catch (e) { return { __error: String(e && e.message || e) }; } })()`).catch(() => {});
      console.error(`  ${f.name}  ${(got/1e6).toFixed(1)}MB`);
    }
    dumped.push(t);
  }
  if (!dumped.length) throw new Error('no table could be dumped (all unknown to the extension)');
  conn.close();
  rmSync(progressPath, { force: true });   // a heartbeat, not part of the backup set

  // Record what this folder holds, then advance the chain — only now that EVERY table succeeded.
  writeFileSync(join(outDir, 'RANGES.json'), JSON.stringify({ stamp, kind: fullRun ? 'full' : 'incremental', chainFull: fullRun ? stamp : chain.full, ranges }, null, 1));
  if (fullRun) writeFileSync(join(outDir, '.FULL'), '');
  const next = fullRun ? { full: stamp, days: [stamp], tables: {} } : { ...chain, days: [...new Set([...(chain.days || []), stamp])], tables: { ...(chain.tables || {}) } };
  for (const [t, r] of Object.entries(ranges)) next.tables[t] = Number(r.toRowid);
  writeFileSync(chainPath + '.tmp', JSON.stringify(next, null, 1)); renameSync(chainPath + '.tmp', chainPath);
  console.error(`chain: ${fullRun ? 'new full' : 'incremental'} — ${Object.keys(next.tables).length} table cutoffs recorded (chain from ${next.full}, ${next.days.length} day(s))`);
  console.error(`OK: ${dumped.length} tables (${skipped.length} skipped), ${fileCount} files, ${(totalBytes/1e6).toFixed(1)}MB → ${outDir}`);
  process.exit(0);
}

main().catch(e => { console.error('FATAL:', e.message); process.exit(1); });
