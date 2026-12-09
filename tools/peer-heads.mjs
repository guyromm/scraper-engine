#!/usr/bin/env node
// peer-heads.mjs — print the repo heads every connected P2P peer ADVERTISES, plus our own local
// catalog, as TSV lines:  <who>\t<peerName>\t<slug>\t<head>     (who = local | peer)
// Read-only: one p2p:get-state message sent from the dashboard host page (a legit sender — the
// SW/offscreen cannot sendMessage to their own listener). Used by tools/merge-precheck.sh and app-sync-monitor.
// Only the fields printed here come back over CDP: the full state was 14 MB on 11-21 and the reply failed (1006).
//   CfT_PORT=9224 node tools/peer-heads.mjs
const PORT = process.env.CfT_PORT || process.env.CDP_PORT || '9224';
const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
let host = list.find(t => (t.url || '').includes('dashboard-host/host') && t.webSocketDebuggerUrl);
if (!host) {
  const ext = list.find(t => (t.url || '').startsWith('chrome-extension://'));
  if (!ext) { console.error('peer-heads: no extension target'); process.exit(1); }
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
  if (!host) { console.error('peer-heads: could not open dashboard host page'); process.exit(1); }
}
const ws = new WebSocket(host.webSocketDebuggerUrl); await new Promise(r => ws.onopen = r);
const res = await new Promise(r => {
  ws.onmessage = e => { const d = JSON.parse(e.data); if (d.id === 1) r(d); };
  ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { awaitPromise: true, returnByValue: true,
    expression: `new Promise(res=>{const t=setTimeout(()=>res(null),10000);chrome.runtime.sendMessage({type:'p2p:get-state'},s=>{clearTimeout(t);res(s&&{displayName:s.displayName,localCatalog:s.localCatalog,peers:Object.fromEntries(Object.entries(s.peers||{}).map(([k,p])=>[k,{displayName:p.displayName,scrapers:p.scrapers}]))})})})` } }));
});
ws.close();
const s = res.result?.result?.value;
if (!s) { console.error('peer-heads: no p2p state (P2P node down?)'); process.exit(1); }
for (const x of s.localCatalog?.scrapers || []) console.log(['local', s.displayName || '?', x.slug, x.head || ''].join('\t'));
for (const p of Object.values(s.peers || {}))
  for (const x of p.scrapers || []) console.log(['peer', p.displayName || '?', x.slug || x.id, x.head || x.installed_sha || ''].join('\t'));
