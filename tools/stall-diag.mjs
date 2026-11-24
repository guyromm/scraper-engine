#!/usr/bin/env node
// stall-diag.mjs — snapshot the service worker's view of capture BEFORE restarting Chrome on a stall.
//
// A restart destroys the evidence of why capture stopped. On 2026-10-19 21:07 capture died while the DB
// answered reads instantly and the SW's own relay-rtt log lines kept landing, and nothing recorded which
// leg had failed. Run this first (it only reads chrome.* state over CDP, it never touches the DB):
//   node tools/stall-diag.mjs [cdpPort]          → prints JSON and saves it under .stall-diag/<utc>.json
//   node tools/stall-diag.mjs [cdpPort] --line   → saves the JSON, prints a one-line summary (monitors use this)
//
// What it captures: which tabs the debugger is attached to (capture listens on those), the worker tabs,
// and whether the offscreen document exists. Debugger detached from a worker tab = capture's source died;
// attached + offscreen present = look at the SW→offscreen capture port instead.
import { mkdirSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const line = args.includes('--line');
const port = args.find(a => /^\d+$/.test(a)) || process.env.CDP_PORT || '9223';
const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
const sw = targets.find(t => t.type === 'service_worker' && t.url.includes('/src/background/'));
if (!sw) { console.error('no extension service worker target'); process.exit(1); }

const expr = `(async () => {
  const dbg = await chrome.debugger.getTargets();
  const tabs = await chrome.tabs.query({});
  let ctx = null; try { ctx = (await chrome.runtime.getContexts({})).map(c => c.contextType + ' ' + (c.documentUrl || '').slice(-40)); } catch (e) { ctx = String(e); }
  return {
    at: new Date().toISOString(),
    debuggerAttached: dbg.filter(t => t.attached).map(t => ({ tabId: t.tabId, url: (t.url || '').slice(0, 100) })),
    workerTabs: tabs.filter(t => /[#&]_(w|fbw|igw|slw)=/.test(t.url || t.pendingUrl || ''))
      .map(t => ({ id: t.id, status: t.status, discarded: t.discarded, url: (t.url || t.pendingUrl).slice(0, 100) })),
    contexts: ctx,
  };
})()`;

const ws = new WebSocket(sw.webSocketDebuggerUrl);
const out = await new Promise((resolve) => {
  const timer = setTimeout(() => resolve({ error: 'SW did not answer in 10 s' }), 10000);
  ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate',
    params: { expression: expr, returnByValue: true, awaitPromise: true } }));
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id !== 1) return;
    clearTimeout(timer);
    resolve(d.result?.result?.value ?? { error: d.result?.exceptionDetails?.text || d.error || 'no value' });
  };
});
ws.close();
const json = JSON.stringify(out, null, 2);
mkdirSync('.stall-diag', { recursive: true });
const file = `.stall-diag/${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
writeFileSync(file, json);
if (!line) console.log(json);
else if (out.error) console.log(`stall-diag: ${out.error} (${file})`);
else {
  const att = new Set(out.debuggerAttached.map(t => t.tabId));
  const detached = out.workerTabs.filter(t => !att.has(t.id)).map(t => t.url.replace(/^https:\/\/(www\.)?/, '').slice(0, 40));
  const offscreen = (out.contexts || []).some?.(c => c.startsWith('OFFSCREEN')) ? 'yes' : 'NO';
  console.log(`stall-diag: debugger on ${out.workerTabs.length - detached.length}/${out.workerTabs.length} worker tabs`
    + (detached.length ? ` (DETACHED: ${detached.join(', ')})` : '') + `, offscreen=${offscreen} (${file})`);
}
