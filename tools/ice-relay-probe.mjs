// ICE relay probe (dev diagnostic, 2026-10-20, board #31): gathers candidates in the extension offscreen page with the
// production ICE servers and prints which kinds arrived (host/srflx/relay) plus any icecandidateerror. Read-only:
// a throwaway RTCPeerConnection, closed after 25 s. Usage: CDP_PORT=9224 node tools/ice-relay-probe.mjs
const port = process.env.CDP_PORT || 9224;
const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
const t = targets.find((x) => /offscreen/.test(x.url));
if (!t) { console.log('no offscreen target'); process.exit(1); }
const ws = new WebSocket(t.webSocketDebuggerUrl);
await new Promise((r) => ws.onopen = r);
// This instance's TURN relay comes from the gitignored .dev-instance.json (iceServers), never from the repo (board #43).
import { readFileSync } from 'node:fs';
let extra = [];
try { extra = JSON.parse(readFileSync(new URL('../.dev-instance.json', import.meta.url), 'utf8')).iceServers || []; } catch {}
const ICE = [{ urls: 'stun:stun.l.google.com:19302' }, ...extra];
const expr = `(async () => {
  const pc = new RTCPeerConnection({ iceServers: ${JSON.stringify(ICE)} });
  pc.createDataChannel('x');
  const cands = []; let err = '';
  pc.onicecandidate = (e) => { if (e.candidate) cands.push(e.candidate.candidate.split(' ').slice(4, 8).join(' ')); };
  pc.onicecandidateerror = (e) => { err += e.errorCode + ' ' + e.errorText + ' ' + e.url + '; '; };
  await pc.setLocalDescription(await pc.createOffer());
  await new Promise((r) => { const t0 = Date.now(); const i = setInterval(() => { if (pc.iceGatheringState === 'complete' || Date.now() - t0 > 25000) { clearInterval(i); r(); } }, 200); });
  const out = JSON.stringify({ state: pc.iceGatheringState, cands, err });
  pc.close(); return out;
})()`;
ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, awaitPromise: true, returnByValue: true } }));
ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id === 1) { console.log(d.result?.result?.value || JSON.stringify(d).slice(0, 400)); process.exit(0); } };
