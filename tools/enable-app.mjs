#!/usr/bin/env node
// enable-app.mjs — send one scraper:enable (or arbitrary) message to the running extension via CDP,
// using the ALREADY-OPEN dashboard host page (no Target.createTarget — reuse what's live), with an
// explicit hard timeout so it never hangs silently. Prints the raw response or the error.
//   node tools/enable-app.mjs '<json-message>'
import WebSocket from 'ws';
const MSG = process.argv[2];
if (!MSG) { console.error('usage: enable-app.mjs \'<json>\''); process.exit(1); }
const PORT = process.env.CDP_PORT || '9223';
const HARD_MS = Number(process.env.HARD_MS || 240000);

const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
let host = list.find(t => (t.url || '').includes('dashboard-host/host') && t.webSocketDebuggerUrl);
if (!host) {
  // open one via browser endpoint
  const ext = list.find(t => (t.url || '').startsWith('chrome-extension://'));
  if (!ext) { console.error('no extension target'); process.exit(2); }
  const extid = new URL(ext.url).host;
  const bws = (await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json()).webSocketDebuggerUrl;
  const b = new WebSocket(bws); await new Promise(r => b.on('open', r));
  b.send(JSON.stringify({ id: 1, method: 'Target.createTarget', params: { url: `chrome-extension://${extid}/src/dashboard-host/host.html#/?scope=engine&tab=config` } }));
  await new Promise(r => setTimeout(r, 3000)); b.close();
  const l2 = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  host = l2.find(t => (t.url || '').includes('dashboard-host/host') && t.webSocketDebuggerUrl);
  if (!host) { console.error('could not open host page'); process.exit(3); }
}

const ws = new WebSocket(host.webSocketDebuggerUrl, { maxPayload: 64 * 1024 * 1024 });
let id = 0; const pend = new Map();
ws.on('message', d => { const m = JSON.parse(d.toString()); if (m.id && pend.has(m.id)) { const p = pend.get(m.id); pend.delete(m.id); m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result); } });
const cdp = (method, params) => new Promise((res, rej) => { const i = ++id; pend.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params })); });
await new Promise(r => ws.on('open', r));

const hardTimer = setTimeout(() => { console.error(`HARD TIMEOUT ${HARD_MS}ms — no response to ${MSG}`); process.exit(9); }, HARD_MS);

const expr = `(async()=>{try{const r=await chrome.runtime.sendMessage(${MSG});return JSON.stringify(r);}catch(e){return JSON.stringify({error:String(e&&e.message||e)});}})()`;
try {
  const res = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  clearTimeout(hardTimer);
  console.log(res?.result?.value ?? JSON.stringify(res));
  process.exit(0);
} catch (e) {
  clearTimeout(hardTimer);
  console.error('EVAL ERROR:', e.message);
  process.exit(4);
}
