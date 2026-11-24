// Send db:reclaim-unused to the live extension worker via CDP (dashboard page),
// which calls reduceUnusedCapacity(16): drops UNUSED SAH-pool slots only — never
// touches live DB data. Reports capacityBefore→After + slots removed.
// Read-only w.r.t. data; safe on the live DB.
import http from 'node:http';
import { WebSocket } from 'ws';

const PORT = process.env.CfT_PORT || 9223;

function getJSON(path) {
  return new Promise((res, rej) => {
    http.get(`http://127.0.0.1:${PORT}${path}`, (r) => {
      let d = ''; r.on('data', (c) => d += c); r.on('end', () => res(JSON.parse(d)));
    }).on('error', rej);
  });
}

const targets = await getJSON('/json/list');
const page = targets.find((t) => t.type === 'page' && /chrome-extension:\/\/.*dashboard\.html/.test(t.url || ''))
          || targets.find((t) => t.type === 'page' && /chrome-extension:/.test(t.url || ''));
if (!page) { console.error('no extension dashboard page open'); process.exit(1); }
console.log('using page:', page.url.slice(0, 60));

const ws = new WebSocket(page.webSocketDebuggerUrl);
let id = 0;
const call = (method, params) => new Promise((resolve, reject) => {
  const myId = ++id;
  const onMsg = (m) => {
    const j = JSON.parse(m);
    if (j.id === myId) { ws.off('message', onMsg); j.error ? reject(new Error(JSON.stringify(j.error))) : resolve(j.result); }
  };
  ws.on('message', onMsg);
  ws.send(JSON.stringify({ id: myId, method, params }));
});

await new Promise((r) => ws.on('open', r));
await call('Runtime.enable', {});

const expr = `chrome.runtime.sendMessage({ type: 'db:reclaim-unused' })`;
const result = await call('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
if (result.exceptionDetails) { console.error('EXCEPTION:', result.exceptionDetails.text); process.exit(1); }
console.log('db:reclaim-unused result:', JSON.stringify(result.result?.value, null, 2));
ws.close();
