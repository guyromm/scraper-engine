#!/usr/bin/env node
// nostr-relay-probe.mjs host... : publish ONE signed ephemeral event shaped like a Trystero room event (kind 2xxxx, tag x)
// to each relay and read it back. ok=true echo=true means the relay can carry room signalling from this host; a refusal
// text, ok=null (no answer) or no echo means it cannot. Usage: node tools/nostr-relay-probe.mjs relay.nostr.net nos.lol
import WebSocket from 'ws';
import * as secp from '@noble/secp256k1';
import { createHash, randomBytes } from 'node:crypto';
const sk = randomBytes(32); const pk = Buffer.from(secp.schnorr.getPublicKey(sk)).toString('hex');
const topic = 'probe-' + randomBytes(6).toString('hex'); const kind = 20000 + (parseInt(createHash('sha1').update(topic).digest('hex').slice(0, 6), 16) % 10000);
const ev = { kind, tags: [['x', topic]], created_at: Math.floor(Date.now() / 1000), content: 'probe', pubkey: pk };
ev.id = createHash('sha256').update(JSON.stringify([0, ev.pubkey, ev.created_at, ev.kind, ev.tags, ev.content])).digest('hex');
ev.sig = Buffer.from(await secp.schnorr.signAsync(Buffer.from(ev.id, 'hex'), sk)).toString('hex');
const relays = process.argv.slice(2);
await Promise.all(relays.map((h) => new Promise((res) => {
  const r = { h, open: false, ok: null, echo: false };
  const done = () => { try { ws.terminate(); } catch {} console.log(`${h.padEnd(28)} open=${r.open} ok=${r.ok} echo=${r.echo}`); res(); };
  const t = setTimeout(done, 20000);
  const ws = new WebSocket('wss://' + h, { handshakeTimeout: 6000 });
  ws.on('open', () => { r.open = true; ws.send(JSON.stringify(['REQ', 's1', { kinds: [kind], '#x': [topic], since: ev.created_at - 5 }])); setTimeout(() => ws.send(JSON.stringify(['EVENT', ev])), 300); });
  ws.on('message', (m) => { try { const a = JSON.parse(m); if (a[0] === 'OK') r.ok = a[2] ? 'true' : `false(${String(a[3]).slice(0, 50)})`; if (a[0] === 'EVENT' && a[2]?.id === ev.id) { r.echo = true; clearTimeout(t); done(); } } catch {} });
  ws.on('error', (e) => { r.ok = 'err:' + String(e.message).slice(0, 40); });
  ws.on('close', () => {});
})));
process.exit(0);
