#!/usr/bin/env node
// E2E TEST: the consumer-zip PYRAMID (#37, the maintainer 11-29). Three throwaway Chromes on Xvfb :98, all running THIS
// tree's dist:  A (top) -> zip -> B -> zip -> C.
//   A  gets the facebook app CODE from the live dev instance (#1) through the public code room only (read-only for #1:
//      no trust group is shared with it, so no data moves between #1 and A). A's data are synthetic rows inserted here.
//   B  is launched from a pyramid zip built on A (window.__buildConsumerZip: a NEW per-zip secret, B trusts A).
//   C  is launched from a pyramid zip built on B.
// Assertions:
//   1 data DOWN: A's rows reach B and C.
//   2 data UP two levels: rows inserted on C as local reach B, then A; on A they are attributed to C
//     (import_peer_id in zip_member for A's zip, import_peer_name = C).
//   3 forged origin: a row on B claiming to originate on A is NOT stored on A; a row on C claiming the same is stored
//     on A only attributed to C (re-stamped at B), never as A's own.
//   4 code never flows up: A's installed shas are unchanged at the end.
//   5 revoke: removing A's zip group stops C's NEW rows reaching A, while they still reach B.
//   6 a real trust group on A (throwaway, added here) is untouched: still present and joined; no zip carries it.
// Usage: DISPLAY=:98 node tools/e2e-zip-pyramid.mjs [--dev-port 9223] [--wait 1500] [--base ~/.cache/hq/e2e-pyr]
// Never writes to the dev instance: it only reads its display name and app list. Profiles are kept (paths printed).
import { spawn, execSync } from 'node:child_process';
import { existsSync, mkdirSync, cpSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DIST = join(ROOT, 'dist');
const LAUNCHER = join(ROOT, 'tools', 'e2e-consumer-sync.sh');
const argv = process.argv.slice(2);
const argOf = (n, d) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const DEV_PORT = Number(argOf('--dev-port', 9223));
const WAIT_S = Number(argOf('--wait', 1500));
const BASE = argOf('--base', join(homedir(), '.cache', 'hq', 'e2e-pyr'));
const PA = 9661, PB = 9662, PC = 9663;
const APP = 'facebook', TABLE = 'fb_event_pages_snapshot';
const T0 = Date.now();
const el = () => `${Math.round((Date.now() - T0) / 1000)}s`;
const log = (...a) => console.log(`[pyr ${el()}]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (process.env.DISPLAY !== ':98') { console.error('run with DISPLAY=:98 (test Chromes on Xvfb :98 only)'); process.exit(2); }

// ---- minimal CDP (as e2e-chain-sync.mjs) ----
async function targets(port) { return fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).catch(() => null); }
async function pickTarget(port) {
  const res = await targets(port); if (!res) return null;
  const off = res.find((t) => (t.url || '').includes('offscreen.html'));
  const dash = res.find((t) => (t.url || '').includes('host.html'));
  const ext = res.find((t) => (t.url || '').startsWith('chrome-extension://') && t.type === 'page');
  return (off || dash || ext)?.webSocketDebuggerUrl || null;
}
function evalOn(wsUrl, expr, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('cdp eval timeout')); }, timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, awaitPromise: true, returnByValue: true, timeout: timeoutMs - 500 } }));
    ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id !== 1) return; clearTimeout(timer); try { ws.close(); } catch {}
      if (m.result?.exceptionDetails) return reject(new Error(m.result.exceptionDetails.exception?.description || 'eval exception'));
      resolve(m.result?.result?.value); };
    ws.onerror = (e) => { clearTimeout(timer); reject(new Error('ws error: ' + (e?.message || e))); };
  });
}
async function sendMsg(port, msg, timeoutMs = 30000) {
  const ws = await pickTarget(port); if (!ws) throw new Error(`no CDP target on ${port}`);
  const raw = await evalOn(ws, `(async()=>{ try { const r = await chrome.runtime.sendMessage(${JSON.stringify(msg)}); return JSON.stringify(r ?? null); } catch(e){ return JSON.stringify({__err:String(e)}); } })()`, timeoutMs);
  const p = raw ? JSON.parse(raw) : null; if (p?.__err) throw new Error(p.__err); return p;
}
async function q(port, sql, params = [], timeoutMs = 30000) {
  const r = await sendMsg(port, { type: 'db:query', sql, params }, timeoutMs);
  if (r?.error) throw new Error(`${port}: ${r.error}`);
  return r?.rows || [];
}
const meta = async (port, k) => (await q(port, `SELECT value AS v FROM _meta WHERE key = ?`, [k]))[0]?.v ?? null;

// ---- instances ----
const procs = [];
function cleanup() { for (const p of procs) { try { process.kill(-p.pid, 'SIGKILL'); } catch {} } }
process.on('exit', cleanup);
process.on('SIGINT', () => { cleanup(); process.exit(130); });
function launch(name, extDir, port) {
  const profile = join(BASE, name, 'profile'); mkdirSync(profile, { recursive: true });
  log(`launch ${name} on ${port} (profile ${profile})`);
  const p = spawn('bash', [LAUNCHER, extDir, profile, String(port)], { detached: true, stdio: ['ignore', 'ignore', 'ignore'], env: { ...process.env, DISPLAY: ':98' } });
  procs.push(p); return profile;
}
async function waitFor(label, fn, timeoutS = WAIT_S, everyMs = 10000) {
  const end = Date.now() + timeoutS * 1000; let last = '';
  while (Date.now() < end) {
    try { const r = await fn(); if (r?.ok) { log(`${label}: OK (${r.detail || ''})`); return r; } const d = r?.detail || ''; if (d !== last) { log(`${label}: ${d}`); last = d; } }
    catch (e) { const d = 'busy: ' + String(e.message).slice(0, 120); if (d !== last) { log(`${label}: ${d}`); last = d; } }
    await sleep(everyMs);
  }
  log(`${label}: TIMEOUT after ${timeoutS}s`); return null;
}
async function openDash(port) {
  const has = async () => (await targets(port) || []).find((t) => (t.url || '').includes('host.html'))?.webSocketDebuggerUrl;
  let ws = await has();
  if (!ws) {
    const extId = ((await targets(port)) || []).find((t) => (t.url || '').startsWith('chrome-extension://'))?.url?.split('/')[2];
    await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(`chrome-extension://${extId}/src/dashboard-host/host.html`)}`, { method: 'PUT' }).catch(() => null);
    for (let i = 0; i < 20 && !ws; i++) { await sleep(1500); ws = await has(); }
  }
  if (!ws) throw new Error(`no host.html on ${port}`);
  return ws;
}
// Build a zip on `port` and unzip it to BASE/<name>/ext. Returns { extDir, bootstrap }. Secrets are never printed.
async function buildZip(port, name, scope) {
  const ws = await openDash(port);
  for (let i = 0; i < 20; i++) { if (await evalOn(ws, `typeof window.__buildConsumerZip === 'function'`, 10000).catch(() => false)) break; await sleep(1500); }
  const raw = await evalOn(ws, `(async()=>{ try { const z = await window.__buildConsumerZip(${JSON.stringify({ source: 'running', scope })}); return JSON.stringify({sha:z.sha, b64:z.b64}); } catch(e){ return JSON.stringify({__err:String(e)}); } })()`, 180000);
  const p = JSON.parse(raw); if (p.__err) throw new Error('zip build failed: ' + p.__err);
  const dir = join(BASE, name); mkdirSync(dir, { recursive: true });
  const zipFile = join(dir, 'consumer.zip'); writeFileSync(zipFile, Buffer.from(p.b64, 'base64'));
  const extDir = join(dir, 'ext'); rmSync(extDir, { recursive: true, force: true }); mkdirSync(extDir, { recursive: true });
  execSync(`unzip -q -o ${JSON.stringify(zipFile)} -d ${JSON.stringify(extDir)}`);
  rmSync(zipFile, { force: true });   // the zip is a credential (its share secret); the unpacked ext is the instance itself
  return { extDir, bootstrap: JSON.parse(readFileSync(join(extDir, 'bootstrap.json'), 'utf8')) };
}
const fbEnabled = async (port) => (await q(port, `SELECT enabled FROM scraper WHERE id = ?`, [APP]))[0]?.enabled === 1;
const tableExists = async (port) => (await q(port, `SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name = ?`, [TABLE])).length > 0;
const countLike = async (port, prefix) => Number((await q(port, `SELECT COUNT(*) AS n FROM ${TABLE} WHERE event_id >= ? AND event_id < ?`, [prefix, prefix + '￿']))[0]?.n || 0);
const nowTs = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
async function insertRows(port, prefix, n, extra = {}) {
  for (let i = 0; i < n; i++) {
    const cols = { event_id: `${prefix}${i}`, seen_at: nowTs(), url: `https://www.facebook.com/events/${prefix}${i}/`, name: `e2e pyramid ${prefix}${i}`, found_via: 'discovery', ...extra };
    const ks = Object.keys(cols);
    await q(port, `INSERT INTO ${TABLE} (${ks.join(', ')}) VALUES (${ks.map(() => '?').join(', ')})`, ks.map((k) => cols[k]));
  }
}
// TEST PACING ONLY: re-seed after 1 new row and 1 min, and download a 1-row diff after 1 min. The defaults (200 rows,
// 2 h per table+flavor) would hold a few synthetic rows for hours.
const fastReseed = async (port) => {
  await sendMsg(port, { type: 'p2p:set-auto-reseed', enabled: true, minRows: 1, minIntervalMs: 60000 });
  await sendMsg(port, { type: 'p2p:set-auto-download', config: { [TABLE]: { minDiffRows: 1, minIntervalMs: 60000 } } });
};

async function main() {
  if (!existsSync(join(DIST, 'manifest.json'))) { log('no dist/ in this tree: run npx vite build here first'); process.exit(2); }
  mkdirSync(BASE, { recursive: true });
  const results = [];
  const check = (name, ok, detail) => { results.push({ name, ok }); log(`${ok ? 'PASS' : 'FAIL'} - ${name}: ${detail}`); };

  // ---- 0. the dev instance, read-only ----
  const devName = await meta(DEV_PORT, 'p2p_display_name');
  const devApps = (await q(DEV_PORT, `SELECT id FROM scraper WHERE id <> 'engine'`)).map((x) => x.id);
  if (!devName || !devApps.includes(APP)) { log(`dev instance unusable (name ${devName}, apps ${devApps})`); process.exit(2); }
  log(`dev: ${devName}; A takes only ${APP} code from it (public code room)`);

  // ---- 1. A ----
  const extA = join(BASE, 'A', 'ext'); rmSync(extA, { recursive: true, force: true }); mkdirSync(dirname(extA), { recursive: true });
  cpSync(DIST, extA, { recursive: true });
  writeFileSync(join(extA, 'bootstrap.json'), JSON.stringify({
    autoPullPeer: { peer_label: devName, slug: '*', enabled: 1 },
    autoPullDeny: devApps.filter((x) => x !== APP),
    autoDownload: { [TABLE]: { flavors: ['ids', 'data'] } },
    scope: { apps: [APP], tables: [TABLE], trustGroups: false }, generatedAt: 1,
  }, null, 2));
  const profA = launch('A', extA, PA);
  const upA = await waitFor('A ready (facebook enabled + table + name)', async () => {
    const ok = (await fbEnabled(PA)) && (await tableExists(PA)) && !!(await meta(PA, 'p2p_display_name'));
    return { ok, detail: `fb=${await fbEnabled(PA).catch(() => '?')}` };
  }, 1200);
  if (!upA) { finish(results, 'A never got the facebook app'); return; }
  const nameA = await meta(PA, 'p2p_display_name');
  const shasA0 = JSON.stringify(await q(PA, `SELECT id, installed_sha FROM scraper ORDER BY id`));
  await fastReseed(PA);
  // a throwaway REAL trust group on A (assertion 6); its secret is random and never printed
  const realLabel = 'e2e-real-' + Date.now().toString(36);
  const realSecret = [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, '0')).join('');
  await sendMsg(PA, { type: 'p2p:set-trust-secret', label: realLabel, secret: realSecret });
  await insertRows(PA, 'e2e-pyr-a-', 5);
  log(`A = ${nameA}: 5 synthetic rows, real trust group ${realLabel}`);

  // ---- 2. A -> zip -> B ----
  const zB = await buildZip(PA, 'B', { apps: [APP], tables: [TABLE], trustGroups: false });
  check('A zip has its own zip group and no real trust secrets', !!zB.bootstrap.zipGroup?.zipId && !('trustSecrets' in zB.bootstrap),
    `zipGroup=${zB.bootstrap.zipGroup?.zipId || 'none'} keys=[${Object.keys(zB.bootstrap)}]`);
  const zipA = zB.bootstrap.zipGroup?.zipId;
  const profB = launch('B', zB.extDir, PB);
  const downB = await waitFor('B gets A rows (data down 1)', async () => {
    const n = (await tableExists(PB)) ? await countLike(PB, 'e2e-pyr-a-') : -1;
    return { ok: n >= 5, detail: `fb=${await fbEnabled(PB).catch(() => '?')} rows=${n}/5` };
  });
  check('1a data down A -> B', !!downB, downB?.detail || 'timeout');
  if (!downB) { finish(results, 'B never got data'); return; }
  const nameB = await meta(PB, 'p2p_display_name');
  await fastReseed(PB);

  // ---- 3. B -> zip -> C ----
  const zC = await buildZip(PB, 'C', { apps: [APP], tables: [TABLE], trustGroups: false });
  check('B zip has its own zip group (not A\'s)', !!zC.bootstrap.zipGroup?.zipId && zC.bootstrap.zipGroup.zipId !== zipA && !('trustSecrets' in zC.bootstrap),
    `zipGroup=${zC.bootstrap.zipGroup?.zipId} parent=${zC.bootstrap.zipGroup?.parentName}`);
  const profC = launch('C', zC.extDir, PC);
  const downC = await waitFor('C gets A rows via B (data down 2)', async () => {
    const n = (await tableExists(PC)) ? await countLike(PC, 'e2e-pyr-a-') : -1;
    return { ok: n >= 5, detail: `fb=${await fbEnabled(PC).catch(() => '?')} rows=${n}/5` };
  });
  check('1b data down A -> B -> C', !!downC, downC?.detail || 'timeout');
  if (!downC) { finish(results, 'C never got data'); return; }
  const nameC = await meta(PC, 'p2p_display_name');
  await fastReseed(PC);

  // ---- 4. data UP + forged origins ----
  await insertRows(PC, 'e2e-pyr-c-', 3);
  await insertRows(PC, 'e2e-pyr-forgec-', 1, { import_source: 'peer', import_peer_name: nameA, import_peer_id: 'forged-on-c' });
  await insertRows(PB, 'e2e-pyr-forgeb-', 1, { import_source: 'peer', import_peer_name: nameA, import_peer_id: 'forged-on-b' });
  log(`inserted on C: 3 local + 1 forged (claims ${nameA}); on B: 1 forged (claims ${nameA})`);
  const upB = await waitFor('B gets C rows (data up 1)', async () => ({ ok: (await countLike(PB, 'e2e-pyr-c-')) >= 3, detail: `rows=${await countLike(PB, 'e2e-pyr-c-')}/3` }));
  check('2a data up C -> B', !!upB, upB?.detail || 'timeout');
  const upA2 = await waitFor('A gets C rows via B (data up 2)', async () => ({ ok: (await countLike(PA, 'e2e-pyr-c-')) >= 3, detail: `rows=${await countLike(PA, 'e2e-pyr-c-')}/3` }));
  check('2b data up C -> B -> A', !!upA2, upA2?.detail || 'timeout');
  if (upA2) {
    const rows = await q(PA, `SELECT t.event_id, t.import_source, t.import_peer_name, t.import_peer_id, z.zip_id, z.depth, z.peer_name AS member
                                FROM ${TABLE} t LEFT JOIN zip_member z ON z.peer_id = t.import_peer_id AND z.zip_id = ?
                               WHERE t.event_id >= 'e2e-pyr-c-' AND t.event_id < 'e2e-pyr-c-￿'`, [zipA]);
    const good = rows.filter((r) => r.import_source === 'peer' && r.import_peer_name === nameC && r.zip_id === zipA);
    check('2c on A, C rows are attributed to C and map to A\'s zip', good.length === rows.length && rows.length >= 3,
      `${good.length}/${rows.length} rows; depth ${[...new Set(rows.map((r) => r.depth))]}, member ${[...new Set(rows.map((r) => r.member))]}`);
    // the C rows must have been forwarded by B: B has had a seed cycle, so the forged B row had its chance too
    const forgeB = await q(PA, `SELECT import_source, import_peer_name FROM ${TABLE} WHERE event_id = 'e2e-pyr-forgeb-0'`);
    check('3a a row on B claiming to originate on A is NOT stored on A', forgeB.length === 0, `${forgeB.length} row(s)`);
    const forgeC = await q(PA, `SELECT import_source, import_peer_name FROM ${TABLE} WHERE event_id = 'e2e-pyr-forgec-0'`);
    check('3b a row on C claiming A is never A\'s own on A (absent, or attributed to C)', forgeC.every((r) => r.import_source === 'peer' && r.import_peer_name !== nameA),
      forgeC.length ? JSON.stringify(forgeC) : 'absent');
  }

  // ---- 5. code never flows up; the real group stays ----
  const shasA1 = JSON.stringify(await q(PA, `SELECT id, installed_sha FROM scraper ORDER BY id`));
  check('4 A installed shas unchanged (no code from children)', shasA0 === shasA1, shasA0 === shasA1 ? 'unchanged' : `${shasA0} -> ${shasA1}`);

  // ---- 6. revoke A's zip ----
  await sendMsg(PA, { type: 'p2p:remove-trust-secret', label: `zip:${zipA}` });
  log(`A revoked zip ${zipA}`);
  await insertRows(PC, 'e2e-pyr-c2-', 3);
  const c2B = await waitFor('after revoke: B still gets C rows', async () => ({ ok: (await countLike(PB, 'e2e-pyr-c2-')) >= 3, detail: `rows=${await countLike(PB, 'e2e-pyr-c2-')}/3` }));
  check('5a after revoke, C -> B still works', !!c2B, c2B?.detail || 'timeout');
  if (c2B) {
    log('waiting 12 min (two reseed/download cycles) for anything to reach A...');
    await sleep(12 * 60 * 1000);
    const nA = await countLike(PA, 'e2e-pyr-c2-');
    check('5b after revoke, nothing new reaches A', nA === 0, `${nA} row(s) on A`);
  }
  const groups = (await sendMsg(PA, { type: 'p2p:get-trust-groups' }))?.groups || [];
  const real = groups.find((g) => g.label === realLabel);
  check('6 A\'s real trust group untouched (present, joined) and the zip group gone', !!real && real.joined && !groups.some((g) => g.label === `zip:${zipA}`),
    `real=${!!real} joined=${real?.joined} zipLeft=${!groups.some((g) => g.label === `zip:${zipA}`)}`);
  finish(results, null, { profA, profB, profC });
}
function finish(results, why, profs = {}) {
  const pass = results.filter((r) => r.ok).length;
  log(`=== ${pass}/${results.length} passed${why ? ` (stopped: ${why})` : ''} in ${el()} ===`);
  for (const r of results) log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}`);
  log(`profiles kept under ${BASE}`);
  cleanup();
  process.exit(pass === results.length && !why ? 0 : 1);
}
main().catch((e) => { log('FATAL', e.stack || e.message); cleanup(); process.exit(2); });
