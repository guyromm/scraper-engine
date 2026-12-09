#!/usr/bin/env node
// p2p-msg.mjs '<json message>' — send ONE runtime message to the engine (from the dashboard host page, a
// legitimate sender, exactly like peer-heads.mjs) and print the JSON reply. Dev-side tool, e.g.:
//   node tools/p2p-msg.mjs '{"type":"p2p:reannounce","why":"p2p-heal"}'
// The port: env first, then the repo .env's CfT_PORT (as db.mjs does), then 9224. Without the .env step, a shell
// without CfT_PORT (e.g. `./app <slug> push --install`) asked the wrong port, and the re-instantiate failed with
// "fetch failed" on a host whose Chrome runs elsewhere.
import { readFileSync } from 'node:fs';
const envPort = () => { try { return readFileSync(new URL('../.env', import.meta.url), 'utf8').match(/^\s*CfT_PORT\s*=\s*["']?(\d+)/m)?.[1]; } catch { return undefined; } };
const PORT = process.env.CfT_PORT || process.env.CDP_PORT || envPort() || '9224';
const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
let host = list.find(t => (t.url || '').includes('dashboard-host/host') && t.webSocketDebuggerUrl);
if (!host) {
  const ext = list.find(t => (t.url || '').startsWith('chrome-extension://'));
  if (!ext) { console.error('p2p-msg: no extension target'); process.exit(1); }
  const extid = new URL(ext.url).host;
  const bws = (await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json()).webSocketDebuggerUrl;
  const b = new WebSocket(bws); await new Promise(r => b.onopen = r);
  await new Promise(r => { b.onmessage = r; b.send(JSON.stringify({ id: 1, method: 'Target.createTarget',
    params: { url: `chrome-extension://${extid}/src/dashboard-host/host.html#/?scope=engine&tab=config`, background: true } })); });
  b.close();
  for (let i = 0; i < 20 && !host; i++) {
    await new Promise(r => setTimeout(r, 500));
    host = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json())
      .find(t => (t.url || '').includes('dashboard-host/host') && t.webSocketDebuggerUrl);
  }
  if (!host) { console.error('p2p-msg: could not open dashboard host page'); process.exit(1); }
}
const msg = process.argv[2];
if (!msg) { console.error("usage: p2p-msg.mjs '<json message>'"); process.exit(2); }
const ws = new WebSocket(host.webSocketDebuggerUrl); await new Promise(r => ws.onopen = r);
const res = await new Promise(r => {
  ws.onmessage = e => { const d = JSON.parse(e.data); if (d.id === 1) r(d); };
  ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { awaitPromise: true, returnByValue: true,
    expression: `new Promise(res=>{const t=setTimeout(()=>res({error:'timeout'}),15000);chrome.runtime.sendMessage(${JSON.stringify(JSON.parse(msg))},s=>{clearTimeout(t);res(s)})})` } }));
});
ws.close();
console.log(JSON.stringify(res.result?.result?.value ?? null));
process.exit(0);
