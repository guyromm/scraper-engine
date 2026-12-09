#!/usr/bin/env node
// E2E TEST: transitive P2P propagation (#1 → #2 → #3) of app CODE + app DATA + ENGINE, plus a
// buildless engine self-update round-trip (#2 produces a zip carrying #1's NEW engine, #4 loads it
// and runs that engine WITHOUT losing data).
//
// Chain:
//   #1 dev (port 9223, already running — NEVER killed)
//   #2 consumer of #1 (port 9333)
//   #3 consumer of #2 (port 9444)     ← proves transitivity: gets facebook+data via #2, not #1
//   #4 loads #2's UPDATED-engine zip (port 9555)  ← proves buildless engine self-update
//
// Flow:
//   0. Preflight #1: displayName, enabled apps, per-table counts, engine HEAD (ENGINE_HEAD_0).
//   1. Build #2 payload = #1 dist + bootstrap(trust #1). Launch #2. Wait #2 syncs facebook+data
//      (≥THRESHOLD) AND engineHead(#2)==ENGINE_HEAD_0 (engine repo propagated + installed_sha fix).
//   2. Build #3 payload from readState(#2) + bootstrap(trust #2). Launch #3. Wait #3 syncs (via #2).
//   3. #1 pushes a DUMMY update to BOTH repos: touch a source comment → ./build.sh (restarts #1's
//      chrome) → git add -A + commit + ./app engine push (→ ENGINE_HEAD_1); dummy commit in
//      apps/facebook + ./app facebook push (→ new facebook HEAD).
//   4. Wait #2 then #3 auto-update: facebook shaBySlug==newHEAD AND engineHead==ENGINE_HEAD_1.
//   5. Produce updated zip from #2 buildlessly (window.__buildConsumerZip over CDP) — assert its
//      sha == ENGINE_HEAD_1. Unzip → ext4.
//   6. Launch #4 from that zip. Assert runningBuild(#4) == #1's NEW build stamp (its running engine
//      IS #1's new dist, buildlessly) AND #4 syncs data from #2 (no wipe: fresh install reaches parity).
//
// SIDE EFFECTS (loud): this test MUTATES the live engine repo AND apps/facebook (real commits +
// ./build.sh which RESTARTS #1's Chrome). It is NOT side-effect-free like e2e-consumer-sync.mjs.
// The commits are small dummy comment changes; ./app *push is pre-authorized (p2p://local).
//
// Usage:  node tools/e2e-chain-sync.mjs [--dev-port 9223] [--timeout 1800] [--skip-update] [--scope app:table[,table]]
//   --skip-update : stop after step 2 (transitive app+data sync only, no engine push / #4).
//   --scope       : SCOPED mode (board #37, 2026-11-27). #1 holds many apps and GBs of data, so #2 takes only the named
//                   app + tables (bootstrap with autoPullDeny + scope, as the Apps-page zip builder writes it), and only
//                   those tables are counted on #1. Step 2 then builds #3's payload with #2's OWN synthBootstrap
//                   (window.__buildConsumerZip, source 'running') instead of the test's hand-made bootstrap, after
//                   checking on #2 that a default zip carries NO trust-group secrets and a trustGroups:true one does
//                   (a throwaway trust group, added on #2 only for that check and removed right after).
//   Run it from the tree whose dist/ you want #2 to run (it copies ROOT/dist). Test Chromes need DISPLAY=:98.
// Exit 0 on all-pass. Standalone raw CDP over global WebSocket.

import { spawn, execFileSync, execSync } from 'node:child_process';
import { mkdtempSync, cpSync, writeFileSync, readFileSync, rmSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DIST = join(ROOT, 'dist');
const LAUNCHER = join(ROOT, 'tools', 'e2e-consumer-sync.sh');
const APP = join(ROOT, 'app');   // ./app symlink → tools/app.mjs

const argv = process.argv.slice(2);
const argOf = (name, def) => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] ? argv[i + 1] : def; };
const has = (name) => argv.includes(name);
const DEV_PORT = Number(argOf('--dev-port', '9223'));
const TIMEOUT_S = Number(argOf('--timeout', '1800'));      // per-hop deadline; 30 min default (3 hops over public relays)
const ROW_THRESHOLD = Number(argOf('--row-threshold', '0.9'));
const SKIP_UPDATE = has('--skip-update');
const SCOPE = (() => {
  const v = argOf('--scope', '');
  if (!v) return null;
  const [app, tl] = v.split(':');
  return { app, tables: (tl || '').split(',').filter(Boolean) };
})();
const PORT2 = 9333, PORT3 = 9444, PORT4 = 9555;
// --artifacts DIR (board #37, 12-02): before the consumers are torn down, save for each of #2 and #3 a SCREENSHOT of its
// Facebook dashboard (what a consumer user sees, not a DB count) and the key columns of every scoped table, so the rows a
// consumer is missing can be diffed against #1 afterwards.
const ARTIFACTS = argOf('--artifacts', '');
function cdpCall(wsUrl, method, params = {}, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error(method + ' timeout')); }, timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method, params }));
    ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id !== 1) return; clearTimeout(timer); try { ws.close(); } catch {}
      m.error ? reject(new Error(m.error.message)) : resolve(m.result); };
    ws.onerror = () => { clearTimeout(timer); reject(new Error('ws error')); };
  });
}
async function saveArtifacts(port, tag) {
  mkdirSync(ARTIFACTS, { recursive: true });
  try {
    const list = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json());
    const extId = (list.find((t) => (t.url || '').startsWith('chrome-extension://')) || {}).url?.split('/')[2];
    const url = `chrome-extension://${extId}/src/dashboard-host/host.html#/?scope=${SCOPE ? SCOPE.app : 'facebook'}&tab=overview`;
    const t = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' }).then((r) => r.json());
    await cdpCall(t.webSocketDebuggerUrl, 'Emulation.setDeviceMetricsOverride', { width: 1500, height: 1600, deviceScaleFactor: 1, mobile: false });
    for (const wait of [45000, 30000]) {   // the FB dashboard runs 20-30 s of reads on first open
      await sleep(wait);
      const shot = await cdpCall(t.webSocketDebuggerUrl, 'Page.captureScreenshot', { format: 'png' }, 30000);
      writeFileSync(join(ARTIFACTS, `dash-${tag}-${wait / 1000}s.png`), Buffer.from(shot.data, 'base64'));
    }
    log(`[${tag}] dashboard screenshots saved in ${ARTIFACTS}`);
  } catch (e) { log(`[${tag}] dashboard screenshot FAILED: ${e.message}`); }
  for (const tbl of (SCOPE?.tables || [])) {
    try {
      const rows = await dbQuery(port, `SELECT post_id || char(9) || seen_at AS k FROM "${tbl}"`, 120000);
      writeFileSync(join(ARTIFACTS, `keys-${tag}-${tbl}.tsv`), rows.map((r) => r.k).join('\n') + '\n');
      log(`[${tag}] ${rows.length} keys of ${tbl} saved`);
    } catch (e) { log(`[${tag}] key dump of ${tbl} FAILED: ${e.message}`); }
  }
}

const log = (...a) => console.log('[chain]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- minimal CDP client (verbatim from e2e-consumer-sync.mjs) ----
async function pickTarget(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).catch(() => null);
  if (!res) return null;
  const off = res.find((t) => (t.url || '').includes('offscreen.html'));
  const dash = res.find((t) => (t.url || '').includes('host.html'));
  const ext = res.find((t) => (t.url || '').startsWith('chrome-extension://') && t.type === 'page');
  return (off || dash || ext)?.webSocketDebuggerUrl || null;
}
async function pickDashTarget(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).catch(() => null);
  if (!res) return null;
  const dash = res.find((t) => (t.url || '').includes('host.html'))
    || res.find((t) => (t.url || '').startsWith('chrome-extension://') && t.type === 'page' && !(t.url || '').includes('offscreen'));
  return dash?.webSocketDebuggerUrl || null;
}
function evalOnTarget(wsUrl, expr, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    let ws;
    try { ws = new WebSocket(wsUrl); } catch (e) { return reject(e); }
    const timer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('cdp eval timeout')); }, timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, awaitPromise: true, returnByValue: true, timeout: timeoutMs - 500 } }));
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id !== 1) return;
      clearTimeout(timer);
      try { ws.close(); } catch {}
      if (m.result?.exceptionDetails) return reject(new Error(m.result.exceptionDetails.exception?.description || 'eval exception'));
      resolve(m.result?.result?.value);
    };
    ws.onerror = (e) => { clearTimeout(timer); reject(new Error('ws error: ' + (e?.message || e))); };
  });
}
async function sendMsg(port, msg, timeoutMs = 30000) {
  const ws = await pickTarget(port);
  if (!ws) throw new Error(`no CDP target on port ${port}`);
  const expr = `(async()=>{ try { const r = await chrome.runtime.sendMessage(${JSON.stringify(msg)}); return JSON.stringify(r ?? null); } catch(e){ return JSON.stringify({__err: String(e)}); } })()`;
  const raw = await evalOnTarget(ws, expr, timeoutMs);
  const parsed = raw ? JSON.parse(raw) : null;
  if (parsed && parsed.__err) throw new Error(parsed.__err);
  return parsed;
}
const dbQuery = async (port, sql, timeoutMs = 30000, params = []) => (await sendMsg(port, { type: 'db:query', sql, params }, timeoutMs))?.rows || [];

// ---- state readers ----
async function readState(port, timeoutMs = 30000, onlyTables = null) {
  const displayName = (await dbQuery(port, `SELECT value AS v FROM _meta WHERE key='p2p_display_name'`, timeoutMs))[0]?.v || null;
  const scrapers = await dbQuery(port, `SELECT id, enabled, user_disabled, installed_sha FROM scraper WHERE id <> 'engine' ORDER BY id`, timeoutMs);
  const enabled = scrapers.filter((s) => s.enabled && !s.user_disabled).map((s) => s.id).sort();
  const shaBySlug = Object.fromEntries(scrapers.map((s) => [s.id, s.installed_sha]));
  const tablesResp = await sendMsg(port, { type: 'snap:tables' }, timeoutMs);
  const tables = (tablesResp?.tables || []).filter((t) => !onlyTables || onlyTables.includes(t));   // scoped: never COUNT(*) the rest
  const counts = {};
  for (const t of tables) {
    try { counts[t] = Number((await dbQuery(port, `SELECT count(*) AS c FROM "${t}"`, timeoutMs))[0]?.c || 0); }
    catch { counts[t] = null; }
  }
  return { displayName, enabled, shaBySlug, tables, counts };
}
const engineHead = async (port, timeoutMs = 30000) =>
  (await dbQuery(port, `SELECT installed_sha AS h FROM scraper WHERE id='engine'`, timeoutMs))[0]?.h || null;
const runningBuild = async (port, timeoutMs = 30000) =>
  (await dbQuery(port, `SELECT value AS v FROM _meta WHERE key='running_build'`, timeoutMs))[0]?.v || null;

// ---- instance registry + cleanup ----
const procs = [];       // { proc, port }
const workDirs = [];
function cleanup() {
  for (const { proc } of procs) { try { if (proc && !proc.killed) process.kill(-proc.pid, 'SIGKILL'); } catch {} }
  for (const d of workDirs) { try { if (existsSync(d)) rmSync(d, { recursive: true, force: true }); } catch {} }
}
process.on('exit', cleanup);
process.on('SIGINT', () => { cleanup(); process.exit(130); });

function launchInstance(extDir, profileDir, port) {
  log(`launching instance on port ${port} (ext=${extDir})`);
  const proc = spawn('bash', [LAUNCHER, extDir, profileDir, String(port)], { detached: true, stdio: 'inherit' });
  procs.push({ proc, port });
  return proc;
}
async function waitCDP(port, tries = 45) {
  for (let i = 0; i < tries; i++) {
    await sleep(2000);
    if (await pickTarget(port).catch(() => null)) return true;
  }
  return false;
}

// Poll an instance until it matches a TARGET state (enabled apps + row parity), or deadline.
// target = { displayName, enabled, counts, tables, shaBySlug?, engineHead? }.
// opts.requireEngineHead : assert engineHead(port) == that value (engine propagated).
// opts.requireFacebookSha : assert shaBySlug.facebook == that value (app auto-updated).
// Returns the final observed state (may be partial on timeout — caller asserts).
async function waitSync(port, target, label, { requireEngineHead = null, requireFacebookSha = null, deadlineMs } = {}) {
  const requireEngineHeadArg = requireEngineHead;   // 'dev' = follow #1's current head
  const deadline = deadlineMs || (Date.now() + TIMEOUT_S * 1000);
  let last = '', sawPeer = false, bootstrapped = false, staleTimeouts = 0;
  while (Date.now() < deadline) {
    await sleep(8000);
    try {
      if (!bootstrapped) {
        const bp = (await dbQuery(port, `SELECT value AS v FROM _meta WHERE key='bootstrap_applied'`))[0]?.v;
        if (bp) { bootstrapped = true; log(`[${label}] ✓ bootstrap applied`); }
      }
      const st = await sendMsg(port, { type: 'p2p:get-state' });
      const state = st?.state || st || {};
      const peers = Object.values(state.peers || {});
      if (!sawPeer && peers.some((p) => p.displayName === target.displayName)) { sawPeer = true; log(`[${label}] ✓ discovered peer '${target.displayName}'`); }

      const cur = await readState(port);
      staleTimeouts = 0;
      const eh = requireEngineHead ? await engineHead(port) : null;
      if (requireEngineHead === 'dev') requireEngineHead = await engineHead(DEV_PORT);   // #1's head NOW, not at preflight
      const fbSha = cur.shaBySlug?.facebook || null;

      const appsMatch = JSON.stringify(cur.enabled) === JSON.stringify(target.enabled);
      const rowsOk = target.tables.every((t) => (target.counts[t] || 0) === 0 || (cur.counts[t] || 0) >= target.counts[t] * ROW_THRESHOLD);
      const engineOk = !requireEngineHead || eh === requireEngineHead;
      if (requireEngineHeadArg === 'dev') requireEngineHead = 'dev';
      const fbShaOk = !requireFacebookSha || fbSha === requireFacebookSha;

      const remaining = Math.round((deadline - Date.now()) / 1000);
      const summary = `[${label}] peer=${sawPeer} boot=${bootstrapped} apps=[${cur.enabled}] counts=${JSON.stringify(cur.counts)}`
        + (requireEngineHead ? ` engine=${String(eh).slice(0, 8)}/${String(requireEngineHead).slice(0, 8)}` : '')
        + (requireFacebookSha ? ` fb=${String(fbSha).slice(0, 8)}/${String(requireFacebookSha).slice(0, 8)}` : '')
        + ` dls=${(state.downloads || []).length} (${remaining}s left)`;
      if (summary !== last) { log(summary); last = summary; }

      if (appsMatch && rowsOk && engineOk && fbShaOk && cur.enabled.length > 0) { log(`[${label}] ✓ reached target`); return cur; }
    } catch (e) {
      staleTimeouts++;
      log(`[${label}] … busy/ingesting (poll ${staleTimeouts}): ${e.message}`);
    }
  }
  log(`[${label}] ⏱ deadline reached — returning last observed state`);
  // Final settled read (retry through busy).
  for (let a = 0; a < 5; a++) { try { return await readState(port, 60000); } catch { await sleep(15000); } }
  return null;
}

function buildPayload(distSrc, trustPeerLabel, tables, tag, scoped = null) {
  const wd = mkdtempSync(join(tmpdir(), `chain-${tag}-`));
  workDirs.push(wd);
  const extDir = join(wd, 'ext');
  const profileDir = join(wd, 'profile');
  cpSync(distSrc, extDir, { recursive: true });
  const bootstrap = {
    autoPullPeer: { peer_label: trustPeerLabel, slug: '*', enabled: 1 },
    autoDownload: Object.fromEntries((tables || []).map((t) => [t, { flavors: ['ids', 'data'] }])),
    // scoped (#37): the same shape synthBootstrap writes for a scoped zip (deny the producer's other apps, limit tables)
    ...(scoped ? { autoPullDeny: scoped.deny, scope: { apps: [scoped.app], tables, trustGroups: false } } : {}),
    generatedAt: 1,
  };
  writeFileSync(join(extDir, 'bootstrap.json'), JSON.stringify(bootstrap, null, 2));
  return { wd, extDir, profileDir };
}

async function main() {
  if (!existsSync(DIST)) { log('FAIL: dist/ not found — run ./build.sh first'); process.exit(2); }
  const results = [];
  const check = (name, ok, detail) => { results.push({ name, ok }); log(`${ok ? 'PASS' : 'FAIL'} — ${name}: ${detail}`); };

  // ---- Step 0: preflight #1 ----
  log(`preflight #1 (dev, port ${DEV_PORT})…`);
  const dev0 = await readState(DEV_PORT, 30000, SCOPE ? SCOPE.tables : null).catch((e) => { log('FAIL: cannot read #1:', e.message); process.exit(2); });
  if (!dev0.displayName) { log('FAIL: #1 has no P2P displayName'); process.exit(2); }
  if (!dev0.enabled.includes('facebook')) { log(`FAIL: #1 must have facebook enabled (has [${dev0.enabled}])`); process.exit(2); }
  const ENGINE_HEAD_0 = await engineHead(DEV_PORT);
  log(`#1: displayName=${dev0.displayName} enabled=[${dev0.enabled}] engineHEAD=${String(ENGINE_HEAD_0).slice(0, 8)} counts=${JSON.stringify(dev0.counts)}`);

  // Scoped: #2's target is the one app; the rest of #1's apps are denied in #2's bootstrap.
  let scoped = null;
  if (SCOPE) {
    const all = (await dbQuery(DEV_PORT, `SELECT id FROM scraper WHERE id <> 'engine'`)).map((x) => x.id);
    scoped = { app: SCOPE.app, deny: all.filter((x) => x !== SCOPE.app) };
    dev0.enabled = [SCOPE.app];
    log(`scoped: app=${SCOPE.app} tables=[${dev0.tables}] deny=[${scoped.deny}]`);
  }

  // ---- Step 1: #2 consumes #1 ----
  // Scoped: #2 is a REAL zip from #1's own builder (window.__buildConsumerZip). Since the trust-group rooms, data moves
  // only inside a gated room, and a zip gets its own room from the builder. The hand-made bootstrap below has no room,
  // so #2 saw #1 in the public code room, got the app code and never one data seed (dls=0, runs 11-27 and 11-30).
  // The zip room is revoked on #1 when the run ends (pass, fail or crash).
  let p2;
  if (scoped) {
    const z = await buildZipFromInstance(DEV_PORT, { source: 'running', scope: { apps: [scoped.app], tables: dev0.tables, trustGroups: false } }, '2', { hostOnly: true, closeAfter: true });
    const b2 = JSON.parse(readFileSync(join(z.extDir, 'bootstrap.json'), 'utf8'));
    if (b2.zipGroup?.zipId) DEV_ZIP_LABEL = `zip:${b2.zipGroup.zipId}`;
    check('#2 zip from #1 has its own zip room and no real trust secrets', !!b2.zipGroup?.zipId && !('trustSecrets' in b2),
      `zipGroup=${b2.zipGroup?.zipId || 'none'} keys=[${Object.keys(b2)}]`);
    p2 = { extDir: z.extDir, profileDir: join(dirname(z.extDir), 'profile') };
  } else {
    p2 = buildPayload(DIST, dev0.displayName, dev0.tables, '2', scoped);
  }
  launchInstance(p2.extDir, p2.profileDir, PORT2);
  if (!await waitCDP(PORT2)) { log('FAIL: #2 CDP never came up'); return bail(); }
  log('#2 CDP up — waiting for hands-off sync from #1…');
  const s2 = await waitSync(PORT2, dev0, '2', { requireEngineHead: 'dev' });
  if (!s2) { log('FAIL: #2 never became responsive'); return bail(); }
  check('#2 enabled apps == #1', JSON.stringify(s2.enabled) === JSON.stringify(dev0.enabled), `[${s2.enabled}] vs [${dev0.enabled}]`);
  check('#2 facebook data ≥ threshold', dev0.tables.every((t) => (dev0.counts[t] || 0) === 0 || (s2.counts[t] || 0) >= dev0.counts[t] * ROW_THRESHOLD),
    dev0.tables.map((t) => `${t}:${s2.counts[t]}/${dev0.counts[t]}`).join(', '));
  { const h1 = await engineHead(DEV_PORT), h2 = await engineHead(PORT2);
    check('#2 engine HEAD == #1 (now)', h2 === h1, `${String(h2).slice(0, 8)} vs ${String(h1).slice(0, 8)} (preflight ${String(ENGINE_HEAD_0).slice(0, 8)})`); }

  // ---- Step 2: #3 consumes #2 (transitive) ----
  const state2 = await readState(PORT2);
  let p3;
  if (SCOPE) {
    // #2's own zip builder (this tree's synthBootstrap). First the secret check: a throwaway trust group on #2.
    const tg = `e2e-${Date.now().toString(36)}`;
    const throwaway = [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, '0')).join('');   // never printed
    const add = await sendMsg(PORT2, { type: 'p2p:set-trust-secret', label: tg, secret: throwaway });
    if (add?.error) log(`WARN: could not add the throwaway trust group on #2: ${add.error}`);
    const def = await buildZipFromInstance(PORT2, { source: 'running' }, 'def');
    const withTg = await buildZipFromInstance(PORT2, { source: 'running', scope: { trustGroups: true } }, 'tg');
    await sendMsg(PORT2, { type: 'p2p:remove-trust-secret', label: tg }).catch(() => {});
    const bDef = JSON.parse(readFileSync(join(def.extDir, 'bootstrap.json'), 'utf8'));
    const bTg = JSON.parse(readFileSync(join(withTg.extDir, 'bootstrap.json'), 'utf8'));
    check('#2 default zip carries NO trust-group secrets', !('trustSecrets' in bDef), `keys=[${Object.keys(bDef)}]`);
    check('#2 trustGroups:true zip carries them (opt-in works)', Array.isArray(bTg.trustSecrets) && bTg.trustSecrets.some((t) => t.label === tg), `${(bTg.trustSecrets || []).length} group(s)`);
    check('#2 default zip trusts #2 by name', bDef.autoPullPeer?.peer_label === state2.displayName, `${bDef.autoPullPeer?.peer_label}`);
    rmSync(withTg.extDir, { recursive: true, force: true });   // the credential-bearing copy goes right away
    p3 = { extDir: def.extDir, profileDir: join(dirname(def.extDir), 'profile') };
  } else {
    p3 = buildPayload(p2.extDir, state2.displayName, state2.tables, '3');   // #3 loads #2's dist (== #1's), trusts #2
  }
  launchInstance(p3.extDir, p3.profileDir, PORT3);
  if (!await waitCDP(PORT3)) { log('FAIL: #3 CDP never came up'); return bail(); }
  log('#3 CDP up — waiting for TRANSITIVE sync from #2…');
  const s3 = await waitSync(PORT3, { displayName: state2.displayName, enabled: state2.enabled, tables: state2.tables, counts: state2.counts }, '3', { requireEngineHead: 'dev' });
  if (!s3) { log('FAIL: #3 never became responsive'); return bail(); }
  check('#3 enabled apps == #2 (transitive)', JSON.stringify(s3.enabled) === JSON.stringify(state2.enabled), `[${s3.enabled}] vs [${state2.enabled}]`);
  check('#3 facebook data ≥ threshold (transitive)', dev0.tables.every((t) => !(dev0.counts[t] > 0) || (state2.counts[t] || 0) > 0) && state2.tables.every((t) => (state2.counts[t] || 0) === 0 || (s3.counts[t] || 0) >= state2.counts[t] * ROW_THRESHOLD),
    state2.tables.map((t) => `${t}:${s3.counts[t]}/${state2.counts[t]}`).join(', '));
  { const h1 = await engineHead(DEV_PORT), h3 = await engineHead(PORT3);
    check('#3 engine HEAD == #1 (transitive, now)', h3 === h1, `${String(h3).slice(0, 8)} vs ${String(h1).slice(0, 8)}`); }

  if (SKIP_UPDATE) {
    if (ARTIFACTS) { await saveArtifacts(PORT2, '2'); await saveArtifacts(PORT3, '3'); }
    finish(results);
    return;
  }

  // ---- Step 3: #1 pushes dummy updates to engine + facebook ----
  log('=== #1 pushing dummy updates to engine + facebook ===');
  const stamp = String(Date.now());
  // Engine: marker + ./build.sh (this RESTARTS #1's chrome) + git commit. Returns the new git HEAD.
  // CRITICAL ORDERING: do NOT ./app engine push here — the push writes installed_sha into the RUNNING
  // instance's DB over CDP, and #1's chrome is mid-restart right after build.sh, so the write would
  // miss (installed_sha stayed stale in the first attempt). Push AFTER #1's CDP is back.
  const engGitHead = buildAndCommitEngineDummy(stamp);
  log('waiting for #1 chrome to come back after ./build.sh…');
  if (!await waitCDP(DEV_PORT, 90)) { log('FAIL: #1 did not come back after build'); return bail(); }
  await sleep(10000);   // let the worker boot + write running_build
  // NOW push into the live #1 DB store (sets installed_sha=engGitHead) + verify it LANDED.
  log(`./app engine push (#1 back up) — target HEAD ${String(engGitHead).slice(0, 8)}`);
  // CDP_PORT=DEV_PORT is CRITICAL: ./app -> db.mjs auto-discovers a CDP port by scanning ALL running
  // chromes (/proc), so with #2/#3 also up it would push installed_sha into the WRONG instance. Pin #1.
  execSync(`node ${JSON.stringify(APP)} engine push .`, { cwd: ROOT, stdio: 'inherit', timeout: 180000, env: { ...process.env, CDP_PORT: String(DEV_PORT) } });
  const ENGINE_HEAD_1 = await waitForEngineHead(DEV_PORT, engGitHead, 120000);
  const DEV_BUILD_1 = await runningBuild(DEV_PORT, 60000);
  log(`#1 new engine HEAD=${String(ENGINE_HEAD_1).slice(0, 8)} (was ${String(ENGINE_HEAD_0).slice(0, 8)}), running_build=${DEV_BUILD_1}`);
  check('#1 engine HEAD advanced', ENGINE_HEAD_1 && ENGINE_HEAD_1 === engGitHead && ENGINE_HEAD_1 !== ENGINE_HEAD_0, `${String(ENGINE_HEAD_0).slice(0, 8)} → ${String(ENGINE_HEAD_1).slice(0, 8)} (git ${String(engGitHead).slice(0, 8)})`);
  if (!ENGINE_HEAD_1 || ENGINE_HEAD_1 === ENGINE_HEAD_0) { log('ABORT: #1 installed_sha never advanced to the new engine — the rest of the run would compare stale HEADs'); finish(results); return; }

  // Facebook: dummy commit + push → new app HEAD. Verify it lands in #1's live DB too.
  const FB_SHA_1 = pushFacebookDummyCommit(stamp);
  await waitForFacebookHead(DEV_PORT, FB_SHA_1, 60000);
  log(`#1 new facebook HEAD=${String(FB_SHA_1).slice(0, 8)}`);

  // ---- Step 4: #2 then #3 auto-update ----
  log('=== waiting for #2 to auto-update engine + facebook ===');
  const s2u = await waitSync(PORT2, { displayName: dev0.displayName, enabled: dev0.enabled, tables: dev0.tables, counts: dev0.counts }, '2-update',
    { requireEngineHead: ENGINE_HEAD_1, requireFacebookSha: FB_SHA_1 });
  check('#2 auto-updated engine HEAD → #1 new', (await engineHead(PORT2)) === ENGINE_HEAD_1, `${String(await engineHead(PORT2)).slice(0, 8)} vs ${String(ENGINE_HEAD_1).slice(0, 8)}`);
  check('#2 auto-updated facebook HEAD → #1 new', ((await readState(PORT2)).shaBySlug.facebook) === FB_SHA_1, `${String((await readState(PORT2)).shaBySlug.facebook).slice(0, 8)} vs ${String(FB_SHA_1).slice(0, 8)}`);

  log('=== waiting for #3 to auto-update (transitive via #2) ===');
  const s3u = await waitSync(PORT3, { displayName: state2.displayName, enabled: state2.enabled, tables: state2.tables, counts: state2.counts }, '3-update',
    { requireEngineHead: ENGINE_HEAD_1, requireFacebookSha: FB_SHA_1 });
  check('#3 auto-updated engine HEAD → #1 new (transitive)', (await engineHead(PORT3)) === ENGINE_HEAD_1, `${String(await engineHead(PORT3)).slice(0, 8)}`);
  check('#3 auto-updated facebook HEAD → #1 new (transitive)', ((await readState(PORT3)).shaBySlug.facebook) === FB_SHA_1, `${String((await readState(PORT3)).shaBySlug.facebook).slice(0, 8)}`);

  // ---- Step 5: #2 produces buildless updated zip ----
  log('=== #2 producing buildless updated-engine zip ===');
  const zipPath = await buildZipFromInstance(PORT2);
  const zipSha = zipPath.sha;
  check('#2 zip carries #1 new engine (sha)', zipSha === ENGINE_HEAD_1, `zip sha ${String(zipSha).slice(0, 8)} vs ENGINE_HEAD_1 ${String(ENGINE_HEAD_1).slice(0, 8)}`);

  // ---- Step 6: #4 loads #2's updated zip ----
  const ext4 = zipPath.extDir;
  const profile4 = join(dirname(ext4), 'profile4');
  mkdirSync(profile4, { recursive: true });
  launchInstance(ext4, profile4, PORT4);
  if (!await waitCDP(PORT4)) { log('FAIL: #4 CDP never came up'); return bail(); }
  await sleep(8000);
  const build4 = await runningBuild(PORT4, 60000);
  check('#4 running engine == #1 new build (buildless self-update)', build4 && build4 === DEV_BUILD_1, `#4 running_build=${build4} vs #1 new=${DEV_BUILD_1}`);
  // #4 syncs data from #2 (bundled bootstrap trusts #2). A fresh install has nothing to lose; the
  // meaningful "no data loss" here = it REACHES parity while running #1's new engine.
  log('=== #4 syncing data from #2 while running #1 new engine ===');
  const s4 = await waitSync(PORT4, { displayName: state2.displayName, enabled: state2.enabled, tables: state2.tables, counts: state2.counts }, '4');
  check('#4 facebook data synced ≥ threshold on new engine', s4 && state2.tables.every((t) => (state2.counts[t] || 0) === 0 || (s4.counts[t] || 0) >= state2.counts[t] * ROW_THRESHOLD),
    s4 ? state2.tables.map((t) => `${t}:${s4.counts[t]}/${state2.counts[t]}`).join(', ') : 'no state');

  finish(results);
}

let DEV_ZIP_LABEL = null;   // the zip room this run created on #1; removed before exit
async function revokeDevZip() {
  if (!DEV_ZIP_LABEL) return;
  const label = DEV_ZIP_LABEL; DEV_ZIP_LABEL = null;
  const r = await sendMsg(DEV_PORT, { type: 'p2p:remove-trust-secret', label }).catch((e) => ({ error: e.message }));
  log(`revoked the run's zip room on #1 (${label}): ${r?.error ? 'FAILED ' + r.error : 'ok'}`);
}
async function bail(code = 2) { await revokeDevZip(); cleanup(); process.exit(code); }
async function finish(results) {
  await revokeDevZip();
  const allPass = results.every((r) => r.ok);
  log('');
  log(`CHAIN E2E RESULT: ${allPass ? 'PASS ✅' : 'FAIL ❌'}  (${results.filter((r) => r.ok).length}/${results.length} checks)`);
  cleanup();
  process.exit(allPass ? 0 : 1);
}

// ---- #1 mutation helpers (real commits + build + push; ./app push is pre-authorized p2p) ----
// Build + commit an engine dummy bump. Does NOT push (the caller pushes AFTER #1's chrome is back —
// build.sh restarts it, and ./app push writes installed_sha into the RUNNING instance over CDP).
// Returns the new git HEAD sha.
function buildAndCommitEngineDummy(stamp) {
  const f = join(ROOT, 'src', 'e2e-chain-marker.js');
  writeFileSync(f, `// e2e-chain dummy engine bump — overwritten each run\nexport const E2E_CHAIN_BUMP = ${JSON.stringify(stamp)};\n`);
  log('engine: wrote marker, running ./build.sh (restarts #1 chrome)…');
  execSync('./build.sh', { cwd: ROOT, stdio: 'inherit', timeout: 300000 });
  execSync('git add -A', { cwd: ROOT });
  execSync(`git commit -q -m ${JSON.stringify('e2e-chain: dummy engine bump ' + stamp)}`, { cwd: ROOT });
  return execSync('git rev-parse HEAD', { cwd: ROOT, encoding: 'utf8' }).trim();
}
// Poll the live instance's engine installed_sha until it equals the expected git HEAD (./app push
// writes it over CDP; give it time to land after a restart). Returns the value (or last-seen).
async function waitForEngineHead(port, expected, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try { last = await engineHead(port, 30000); if (last === expected) return last; } catch {}
    await sleep(5000);
  }
  return last;
}
async function waitForFacebookHead(port, expected, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try { last = (await readState(port)).shaBySlug?.facebook || null; if (last === expected) return last; } catch {}
    await sleep(5000);
  }
  return last;
}
function pushFacebookDummyCommit(stamp) {
  const appDir = join(ROOT, 'apps', 'facebook');
  const f = join(appDir, 'manifest.json');
  // Bump a harmless field so the tree changes without breaking the manifest.
  const m = JSON.parse(readFileSync(f, 'utf8'));
  m._e2e_bump = stamp;
  writeFileSync(f, JSON.stringify(m, null, 2) + '\n');
  execSync('git add -A', { cwd: appDir });
  execSync(`git commit -q -m ${JSON.stringify('e2e-chain: dummy facebook bump ' + stamp)}`, { cwd: appDir });
  execSync(`node ${JSON.stringify(APP)} facebook push ${JSON.stringify(appDir)}`, { cwd: ROOT, stdio: 'inherit', timeout: 120000, env: { ...process.env, CDP_PORT: String(DEV_PORT) } });
  return execSync('git rev-parse HEAD', { cwd: appDir, encoding: 'utf8' }).trim();
}

// Produce a consumer zip from a running instance over CDP (window.__buildConsumerZip on host.html),
// write it to disk, unzip into an ext dir. Returns { sha, extDir }.
async function buildZipFromInstance(port, opts = {}, tag = 'zip', { hostOnly = false, closeAfter = false } = {}) {
  // hostOnly: only an engine host.html tab will do (on #1 other extension pages exist; __buildConsumerZip lives on host.html).
  // closeAfter: close the host.html tab this function opened (on #1, a dashboard tab left open costs DB reads).
  const hostTarget = async () => ((await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).catch(() => [])) || [])
    .find((t) => (t.url || '').includes('/src/dashboard-host/host.html'));
  let opened = null;
  let ws = hostOnly ? (await hostTarget())?.webSocketDebuggerUrl : await pickDashTarget(port);
  if (!ws) {
    // A fresh consumer opens no dashboard tab: open host.html ourselves (extension id from its service worker).
    const list = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).catch(() => []);
    const extId = (list.find((t) => /^chrome-extension:\/\/[a-p]{32}\/src\//.test(t.url || '')) || {}).url?.split('/')[2];
    if (extId) {
      opened = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(`chrome-extension://${extId}/src/dashboard-host/host.html`)}`, { method: 'PUT' }).then((r) => r.json()).catch(() => null);
      for (let i = 0; i < 10 && !ws; i++) { await sleep(1500); ws = hostOnly ? (await hostTarget())?.webSocketDebuggerUrl : await pickDashTarget(port); }
      // the builder is installed after the page's boot: wait for it
      for (let i = 0; ws && i < 20; i++) { if (await evalOnTarget(ws, `typeof window.__buildConsumerZip === 'function'`, 10000).catch(() => false)) break; await sleep(1500); }
    }
  }
  if (!ws) throw new Error(`no host.html target on port ${port} for zip production`);
  const r = await evalOnTarget(ws, `(async()=>{ try { const z = await window.__buildConsumerZip(${JSON.stringify(opts)}); return JSON.stringify({sha:z.sha, b64:z.b64}); } catch(e){ return JSON.stringify({__err:String(e)}); } })()`, 120000);
  if (closeAfter && opened?.id) await fetch(`http://127.0.0.1:${port}/json/close/${opened.id}`).catch(() => null);
  const parsed = JSON.parse(r);
  if (parsed.__err) throw new Error('zip production failed: ' + parsed.__err);
  const wd = mkdtempSync(join(tmpdir(), `chain-${tag}-`));
  workDirs.push(wd);
  const zipFile = join(wd, 'engine.zip');
  writeFileSync(zipFile, Buffer.from(parsed.b64, 'base64'));
  const extDir = join(wd, 'ext4');
  mkdirSync(extDir, { recursive: true });
  execSync(`unzip -q -o ${JSON.stringify(zipFile)} -d ${JSON.stringify(extDir)}`, { timeout: 60000 });
  log(`built zip from port ${port}: sha=${String(parsed.sha).slice(0, 8)}, unzipped → ${extDir}`);
  return { sha: parsed.sha, extDir };
}

main().catch(async (e) => { log('FATAL:', e.stack || e.message); await bail(2); });
process.removeAllListeners('SIGINT');
process.on('SIGINT', () => { bail(130); });
