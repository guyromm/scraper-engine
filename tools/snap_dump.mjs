#!/usr/bin/env node
// Export ALL snapshot tables for ALL time, headless (no UI) — via CDP.
//
// Triggers the extension's `snap:dump` (mode 'all', no timeRange) for every
// snapshot table, then reads the resulting OPFS `snap-transfer/` files out and
// writes them to disk. Output is the same JSONL.zst format the UI produces
// (<table>.ids.jsonl.zst + <table>.data.jsonl.zst), ingestable via snap:ingest.
//
// Usage:
//   ./snap_dump                 # write files to the current directory
//   ./snap_dump ./snap-export   # write files to a given directory
//
// Requires the extension's dashboard (or any chrome-extension:// page) to be
// open in the debugged Chrome — OPFS is only reachable from the extension
// origin, not from a yad2 content-script page.

import { mkdirSync, writeFileSync, appendFileSync, statSync } from 'fs';
import { resolve } from 'path';

const CDP_PORTS = [9223, 9222, 9229];

const SNAPSHOT_TABLES = [
  'vehicles_cars_results_all_snapshot',
  'vehicles_cars_items_all_snapshot',
  'realestate_results_all_snapshot',
  'realestate_recommendations_listings_all_snapshot',
];

const READ_CHUNK = 512 * 1024; // raw bytes per CDP read

// ---- CDP plumbing (mirrors tools/db.mjs) ----

async function findExtensionTarget() {
  for (const port of CDP_PORTS) {
    for (const host of ['127.0.0.1', '[::1]']) {
      try {
        const r = await fetch(`http://${host}:${port}/json`);
        const targets = await r.json();
        const dash = targets.find(t => t.type === 'page' &&   // not the sandboxed app iframe (no chrome.runtime) — see db.mjs
          t.url?.startsWith('chrome-extension://') && t.url?.includes('dashboard'));
        const ext = dash || targets.find(t =>
          t.url?.startsWith('chrome-extension://') &&
          (t.type === 'page' || t.type === 'background_page'));
        if (ext) return ext.webSocketDebuggerUrl;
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
    const timer = setTimeout(() => reject(new Error('WebSocket timeout')), 5000);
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
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('WebSocket error')); });
  });
}

// Evaluate an async expression in the page, await it, return the value by value.
async function evalPage(conn, expr) {
  const result = await conn.call('Runtime.evaluate', {
    expression: expr,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  }
  const val = result.result?.value;
  if (val && val.__error) throw new Error(val.__error);
  return val;
}

// ---- main ----

async function main() {
  const outDir = resolve(process.argv[2] || process.cwd());

  const wsUrl = await findExtensionTarget();
  if (!wsUrl) {
    console.error('No chrome-extension:// page found on the debug port.');
    console.error('Open the extension dashboard (it must be a chrome-extension:// page;');
    console.error('a yad2 content-script page cannot read the extension OPFS).');
    process.exit(1);
  }

  const conn = await cdp(wsUrl);
  await conn.call('Runtime.enable');

  // 1. Trigger the dump: all tables, mode 'all', no time range (= all time).
  const tables = SNAPSHOT_TABLES.map(t => ({ table: t, mode: 'all' }));
  console.error(`Dumping ${tables.length} snapshot tables (all rows, all time)...`);
  const dumpRes = await evalPage(conn, `
    (async () => {
      try {
        const r = await chrome.runtime.sendMessage({
          type: 'snap:dump',
          tables: ${JSON.stringify(tables)},
          timeRange: null,
        });
        return r || {};
      } catch (e) { return { __error: String(e && e.message || e) }; }
    })()
  `);
  if (dumpRes?.error) throw new Error(dumpRes.error);

  // 2. Enumerate the produced files in OPFS snap-transfer/.
  const files = await evalPage(conn, `
    (async () => {
      try {
        const root = await navigator.storage.getDirectory();
        const dir = await root.getDirectoryHandle('snap-transfer', { create: false });
        const out = [];
        for await (const [name, h] of dir) {
          if (h.kind === 'file' && (name.endsWith('.ids.jsonl.zst') || name.endsWith('.data.jsonl.zst'))) {
            const f = await h.getFile();
            out.push({ name, size: f.size });
          }
        }
        return out.sort((a, b) => a.name.localeCompare(b.name));
      } catch (e) { return { __error: String(e && e.message || e) }; }
    })()
  `);
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('Dump produced no output files in OPFS snap-transfer/');
  }

  mkdirSync(outDir, { recursive: true });

  // 3. Stream each file out in base64 chunks and write to disk.
  for (const { name, size } of files) {
    const dest = resolve(outDir, name);
    writeFileSync(dest, Buffer.alloc(0)); // truncate/create
    let off = 0;
    while (off < size) {
      const len = Math.min(READ_CHUNK, size - off);
      const b64 = await evalPage(conn, `
        (async () => {
          try {
            const root = await navigator.storage.getDirectory();
            const dir = await root.getDirectoryHandle('snap-transfer', { create: false });
            const fh = await dir.getFileHandle(${JSON.stringify(name)}, { create: false });
            const f = await fh.getFile();
            const buf = new Uint8Array(await f.slice(${off}, ${off + len}).arrayBuffer());
            let s = '';
            for (let i = 0; i < buf.length; i++) s += String.fromCharCode(buf[i]);
            return btoa(s);
          } catch (e) { return { __error: String(e && e.message || e) }; }
        })()
      `);
      appendFileSync(dest, Buffer.from(b64, 'base64'));
      off += len;
      process.stderr.write(`\r${name}: ${off}/${size} bytes`);
    }
    const written = statSync(dest).size;
    process.stderr.write(`\r`);
    console.error(`wrote ${name} (${written} bytes) -> ${dest}`);
  }

  conn.close();
  console.error(`\nDone. ${files.length} files written to ${outDir}`);
}

main().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
