// Navigate the FB worker tab to FB home with the worker hash to re-adopt it as the worker tab.
import WebSocket from 'ws';
const [wsUrl, target] = process.argv.slice(2);
const ws = new WebSocket(wsUrl);
let id = 0; const pending = new Map();
function send(method, params = {}) { return new Promise(r => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); }); }
ws.on('message', m => { const o = JSON.parse(m); if (o.id && pending.has(o.id)) { pending.get(o.id)(o.result); pending.delete(o.id); } });
ws.on('open', async () => {
  await send('Page.enable');
  await send('Page.navigate', { url: target });
  console.log('navigated to ' + target);
  ws.close(); process.exit(0);
});
ws.on('error', e => { console.error('ws error', e.message); process.exit(1); });
setTimeout(() => { console.error('timeout'); process.exit(1); }, 12000);
