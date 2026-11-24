// Prints the display name of every P2P peer seen in a DATA room within the last 3 minutes, one per line
// (p2p:peers via the extension). p2p-heal counts these as present: discovery (disc-v1) can flap while the data rooms
// stay connected (2026-10-22: a relay began spam-filtering our announces), and judging presence from discovery
// catalogs alone made each host restart its Chrome for a peer that was still exchanging data.
// Usage: CfT_PORT=9224 node tools/p2p-present.mjs
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const dir = path.dirname(fileURLToPath(import.meta.url));
let out = '';
try {
  out = execFileSync('node', [path.join(dir, 'ext-msg.mjs'), JSON.stringify({ type: 'p2p:peers' })],
    { env: { ...process.env, CDP_PORT: process.env.CDP_PORT || process.env.CfT_PORT || '9224', EXT_MSG_FULL: '1' }, timeout: 60000, encoding: 'utf8' });
} catch { process.exit(0); }
let v;
try { const o = JSON.parse(out.trim().split('\n').pop()); v = typeof o.result?.value === 'string' ? JSON.parse(o.result.value) : (o.result?.value ?? o); }
catch { process.exit(0); }
const now = Date.now();
for (const p of Object.values(v?.peers || {})) {
  const seen = Date.parse(p.lastSeenAt || '');
  if (p.displayName && Number.isFinite(seen) && now - seen < 3 * 60 * 1000) console.log(p.displayName);
}
