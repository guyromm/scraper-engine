#!/usr/bin/env node
// snap-dump-stop.mjs — stop the extension's in-flight snap:dump and free its OPFS staging files.
//
// WHY (2026-10-26): daily-backup.sh's disk guard stopped the backup at 19 GB free by killing backup-snapshots.mjs,
// but the snap:dump call that script had started kept running INSIDE the extension and wrote a 3.5 GB staging file
// into OPFS snap-transfer/ (worst case: the largest table, ~30 GB) — on a nearly full disk, where a full disk wipes
// the OPFS DB. Nothing removed it either: snap:dump only clears snap-transfer/ when the NEXT dump starts.
//
// What it does:
//   1. sends snap:dump-cancel (builds with it stop at the next batch and discard their partial files themselves;
//      an older build ignores it, so step 2 still waits for that dump to end);
//   2. waits until no dump staging file in snap-transfer/ is still growing (max WAIT_MIN, default 120);
//   3. removes the dump staging files: '<table>[.r<lo>-<hi>].(ids|data).jsonl.zst' — never P2P staged downloads
//      ('<peerId>_<seedId>__…'), r backups ('r-backup-…') or anything else in that dir.
// Exit 0 = nothing left staged; 1 = files still growing after WAIT_MIN (left in place, reported); 3 = no Chrome.
// Usage: CDP_PORT=9223 node tools/snap-dump-stop.mjs
import WebSocket from 'ws';

const PORT = Number(process.env.CDP_PORT || process.env.CfT_PORT || 9223);
const WAIT_MIN = Number(process.env.WAIT_MIN || 120);
const DUMP_RE = /^[a-z0-9_]+(\.r\d+-\d+)?\.(ids|data)\.jsonl\.zst(\.crswap)?$/;
const say = (m) => console.error(`[snap-dump-stop ${new Date().toISOString().slice(11, 19)}] ${m}`);

const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`).catch(() => null))?.json().catch(() => null);
const ok = (x) => x.url?.startsWith('chrome-extension://') && !x.url.includes('sandbox') && x.webSocketDebuggerUrl;
const t = targets && (targets.find(x => ok(x) && x.type === 'page') || targets.find(x => ok(x) && x.type === 'background_page'));
if (!t) { say(`no chrome-extension:// page on port ${PORT} (is Chrome up?)`); process.exit(3); }

const ws = new WebSocket(t.webSocketDebuggerUrl, { perMessageDeflate: false });
await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
let id = 0; const pending = new Map();
ws.on('message', (d) => { const m = JSON.parse(d); if (pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
const evalPage = (expr) => new Promise((r) => {
  const i = ++id; pending.set(i, r);
  ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression: expr, awaitPromise: true, returnByValue: true } }));
}).then((m) => m.result?.result?.value);

const listStaged = () => evalPage(`(async () => { try {
  const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('snap-transfer');
  const out = []; for await (const [n, h] of d) if (h.kind === 'file' && ${DUMP_RE}.test(n)) out.push({ n, s: (await h.getFile()).size });
  return out; } catch (e) { return []; } })()`);

const cancel = await evalPage(`(async () => { try { return await chrome.runtime.sendMessage({ type: 'snap:dump-cancel' }); }
  catch (e) { return { error: String(e && e.message || e) }; } })()`);
say(`snap:dump-cancel → ${JSON.stringify(cancel)}`);

const deadline = Date.now() + WAIT_MIN * 60000;
let prev = JSON.stringify(await listStaged());
for (;;) {
  await new Promise((r) => setTimeout(r, 30000));
  const cur = JSON.stringify(await listStaged());
  if (cur === prev) break;                       // nothing grew in 30 s: no dump is writing
  if (Date.now() > deadline) { say(`staging files still growing after ${WAIT_MIN} min — left in place: ${cur}`); ws.close(); process.exit(1); }
  prev = cur;
}
const files = JSON.parse(prev).filter((f) => !f.n.endsWith('.crswap'));
if (!files.length) { say('no dump staging files left in snap-transfer/'); ws.close(); process.exit(0); }
const res = await evalPage(`(async () => { const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('snap-transfer');
  const out = []; for (const n of ${JSON.stringify(files.map((f) => f.n))}) { try { await d.removeEntry(n); out.push('removed ' + n); }
  catch (e) { out.push('FAILED ' + n + ': ' + e.message); } } return out; })()`);
say(`${(res || []).join('; ')} (${(files.reduce((a, f) => a + f.s, 0) / 1e9).toFixed(2)} GB)`);
ws.close();
process.exit((res || []).some((l) => l.startsWith('FAILED')) ? 1 : 0);
