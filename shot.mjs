// Screenshot a page target by its webSocketDebuggerUrl. Usage: node shot.mjs <wsUrl> <outPath>
import WebSocket from 'ws';
import { writeFileSync } from 'fs';
const [wsUrl, out] = process.argv.slice(2);
const ws = new WebSocket(wsUrl);
let id = 0; const pending = new Map();
function send(method, params={}) { return new Promise(r=>{ const i=++id; pending.set(i,r); ws.send(JSON.stringify({id:i,method,params})); }); }
ws.on('message', m => { const o = JSON.parse(m); if (o.id && pending.has(o.id)) { pending.get(o.id)(o.result); pending.delete(o.id); } });
ws.on('open', async () => {
  await send('Page.enable');
  const { data } = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(out, Buffer.from(data, 'base64'));
  console.log('wrote ' + out);
  ws.close(); process.exit(0);
});
ws.on('error', e => { console.error('ws error', e.message); process.exit(1); });
setTimeout(()=>{ console.error('timeout'); process.exit(1); }, 15000);
