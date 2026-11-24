#!/usr/bin/env node
// p2p-trust-sync.mjs — re-assert THIS dev instance's persistent P2P trust (.dev-instance.json) into the
// extension (2026-10-08).
//
// Trust lived only in the DB (p2p_auto_pull), so it was lost on every OPFS wipe, and a row keyed to a
// peer's session id went stale whenever that id rotated: dev-a's only auto-pull row was tied to a dead
// dev-b id, so nothing from dev-b had been pulled for days. The trust FILE is the source of truth; this
// makes the DB match it, by DISPLAY NAME (p2p:set-auto-pull {peerLabel}), and labels the peer
// (p2p_peer_names). Idempotent and cheap: one SELECT, and a message only when something is missing.
//
//   node tools/p2p-trust-sync.mjs [--quiet]       (run every cycle by tools/rev-watch.mjs)
// Exit 0 = in sync (or fixed); 1 = could not reach the extension / apply.
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const FILE = join(DIR, '.dev-instance.json');
const quiet = process.argv.includes('--quiet');
const say = (m) => { if (!quiet) console.log(`[p2p-trust-sync] ${m}`); };

if (!existsSync(FILE)) { say('no .dev-instance.json — nothing to assert'); process.exit(0); }
const _cfg = JSON.parse(readFileSync(FILE, 'utf8'));
const peers = (_cfg.trustedPeers || []).filter((p) => p?.displayName);
// TRUST GROUP SECRETS (2026-10-09): [{label, secret}] — every peer holding one is trusted peer-wide, whatever
// identity it shows. Re-asserted every cycle, so a wiped DB rejoins its groups within one cycle.
const trustSecrets = (_cfg.trustSecrets || []).filter((t) => t?.label && typeof t.secret === 'string' && t.secret.length >= 8);
const safe = (s) => /^[A-Za-z0-9_.*-]+$/.test(String(s));

function q(sql) {
  const out = execFileSync('node', [join(DIR, 'tools/db.mjs'), '--json', sql], { encoding: 'utf8', timeout: 60000, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  return JSON.parse(out.slice(out.indexOf('[')));
}

// Send a message to the P2P node from the offscreen document (the SW relays it back to the node).
async function p2pMessage(msg) {
  const port = process.env.CfT_PORT || 9223;
  const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const t = targets.find((x) => x.type === 'background_page' && x.url.includes('/offscreen/'));
  if (!t) throw new Error('no offscreen document on CDP');
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  try {
    return await new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error('timeout')), 30000);
      ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id !== 1) return; clearTimeout(timer); res(d.result?.result?.value); };
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: {
        expression: `chrome.runtime.sendMessage(${JSON.stringify(msg)})`, awaitPromise: true, returnByValue: true, timeout: 25000 } }));
    });
  } finally { ws.close(); }
}

let rc = 0;
try {
  const rows = q(`SELECT peer_id, slug, enabled, peer_label FROM p2p_auto_pull`);
  const names = q(`SELECT peer_id, label FROM p2p_peer_names`);
  for (const p of peers) {
    if (!safe(p.displayName) || (p.label && !safe(p.label))) { say(`skip unsafe entry ${JSON.stringify(p)}`); continue; }
    const scope = p.scope || '*';
    const have = rows.some((r) => r.peer_label === p.displayName && r.slug === scope && Number(r.enabled) === 1);
    if (!have) {
      const res = await p2pMessage({ type: 'p2p:set-auto-pull', peerId: `label:${p.displayName}`, peerLabel: p.displayName, slug: scope, enabled: true });
      if (res?.error) { rc = 1; say(`FAILED to trust ${p.displayName}: ${res.error}`); }
      else console.log(`[p2p-trust-sync] trusted ${p.label || p.displayName} (display name '${p.displayName}', scope '${scope}') — re-asserted from .dev-instance.json`);
    }
    // Our label for the peer (UI/log readability). Keyed by display name, like the existing row.
    if (p.label && !names.some((n) => n.peer_id === p.displayName && n.label === p.label)) {
      q(`INSERT INTO p2p_peer_names (peer_id, label) VALUES ('${p.displayName}', '${p.label}') ON CONFLICT (peer_id) DO UPDATE SET label = excluded.label`);
      say(`labelled ${p.displayName} → ${p.label}`);
    }
  }
  if (trustSecrets.length) {
    const have = (await p2pMessage({ type: 'p2p:export-trust-secrets' }))?.secrets || [];
    for (const t of trustSecrets) {
      if (have.some((h) => h.label === t.label && h.secret === t.secret)) continue;
      const res = await p2pMessage({ type: 'p2p:set-trust-secret', label: t.label, secret: t.secret });
      if (res?.error) { rc = 1; say(`FAILED to set trust group ${t.label}: ${res.error}`); }
      else console.log(`[p2p-trust-sync] trust group '${t.label}' re-asserted from .dev-instance.json`);
    }
  }
  // THIS instance's TURN relay (board #43): kept in the gitignored .dev-instance.json as iceServers, never in the code
  // (so no consumer zip carries it). Sent via a P2P message, never on a command line; applied at once.
  const iceExtra = Array.isArray(_cfg.iceServers) ? _cfg.iceServers : [];
  // NO RELAY CONFIGURED (2026-10-22, the maintainer: no TURN, coturn off): clear a TURN the extension still stores from earlier, or
  // it would keep trying a dead relay. Only TURN entries count; the STUN list is built in.
  if (!iceExtra.length) {
    const have = (await p2pMessage({ type: 'p2p:get-ice-urls' }))?.urls || [];
    if (have.some((u) => /^turns?:/.test(String(u)))) {
      const res = await p2pMessage({ type: 'ice:set', servers: [] });
      if (res?.error) { rc = 1; say(`FAILED to clear ICE servers: ${res.error}`); }
      else console.log('[p2p-trust-sync] no iceServers in .dev-instance.json: cleared the stored TURN relay');
    }
  }
  if (iceExtra.length) {
    const have = (await p2pMessage({ type: 'p2p:get-ice-urls' }))?.urls || [];
    const want = iceExtra.map((e) => [].concat(e.urls).join(','));
    if (want.some((u) => !have.includes(u))) {
      const res = await p2pMessage({ type: 'ice:set', servers: iceExtra });
      if (res?.error) { rc = 1; say(`FAILED to set ICE servers: ${res.error}`); }
      else console.log(`[p2p-trust-sync] ICE servers re-asserted from .dev-instance.json: ${want.join(' ')}`);
    }
  }
  // PUBLIC CODE ROOM (#185, 11-23): `publicCode: false` keeps this instance out of the public code room. Re-asserted every
  // cycle like the trust secrets, because the extension's default (key absent) is ON: a wiped DB would otherwise put a dev
  // instance whose repos still carry private history into the public room.
  if (typeof _cfg.publicCode === 'boolean') {
    const want = _cfg.publicCode ? '1' : '0';
    const cur = q(`SELECT value FROM _meta WHERE key = 'p2p_public_code'`)[0]?.value ?? null;
    if (cur !== want) {
      q(`INSERT INTO _meta (key, value) VALUES ('p2p_public_code', '${want}') ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
      console.log(`[p2p-trust-sync] p2p_public_code re-asserted from .dev-instance.json: ${want} (was ${cur ?? 'absent = on'})`);
    }
  }
  say(`in sync (${peers.length} trusted peer(s), ${trustSecrets.length} trust group(s), ${iceExtra.length} extra ICE server(s))`);
} catch (e) {
  rc = 1;
  say(`could not sync trust: ${String(e.message || e).split('\n')[0]}`);
}
process.exit(rc);
