#!/usr/bin/env node
// reload-collectors.mjs — make the RUNNING user scripts match the INSTALLED app code, and PROVE it.
//
// WHY THIS EXISTS (2026-07-28): after an app change the collector kept running the OLD bundle. The
// deploy path looked like it handled this but could not, for five independent reasons:
//
//   1. It drove `host.html` — the DASHBOARD page. That target only exists while a dashboard tab is
//      open, so `_ws host.html` returned empty and the whole function bailed at its FIRST line,
//      silently (`[ -z "$host" ] && return 1`). In practice user scripts were NEVER auto-reloaded.
//      Worse: the dashboard tab is itself a known collection-degrader (7-8s polling queries against
//      the single SQLite connection), so the correct state — dashboard closed — GUARANTEED the
//      re-register was skipped.
//   2. It only reloaded WhatsApp and Facebook tabs. Instagram was missing entirely, so IG always ran
//      stale code.
//   3. `unregister()` alone does not re-inject. A registered user script only enters a page on
//      NAVIGATION, so clearing scripts leaves tabs running the old copy until something reloads
//      them — and if the re-register alarm fires while a tab sits idle, nothing changes.
//   4. The 60s reload was fire-and-forget in a background subshell (`( sleep 60; ... ) &`), so its
//      failure could not be observed and its result was never checked.
//   5. Nothing VERIFIED the outcome. The only proof that new code is live is a NEW DIAG MARK from
//      the new build; the old flow never looked.
//
// This tool talks to the extension SERVICE WORKER (always present — never the dashboard), covers
// every app, reloads tabs so injection actually happens, and then WAITS FOR PROOF.
//
// Usage: node tools/reload-collectors.mjs [--expect-mark <substr>] [--timeout-s N]
import http from 'node:http';
import { WebSocket } from 'ws';

const CDP_PORT = process.env.CDP_PORT || process.env.CfT_PORT || 9223;
const args = process.argv.slice(2);
const argOf = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const EXPECT_MARK = argOf('--expect-mark', null);
const TIMEOUT_S = Number(argOf('--timeout-s', 180));

// NO HARDCODED HOSTS — defect #2's real root cause.
// Derived from the REGISTERED USER SCRIPTS' own `matches`, which the engine built from each app's
// `manifest.collector.matches` (the same source as getWorkerTabPatterns() in
// src/background/index.js, whose comment says "without hardcoding any app's host"). A literal host
// list here would make every NEW app invisible to this tool until someone remembered to edit it —
// exactly how Instagram ended up never being reloaded, since the old helper listed only WhatsApp
// and Facebook. Asking the running extension keeps this app-driven with no extra engine surface:
// install an app and it is covered automatically. Verified live — returns all four patterns
// including '*://*.facebook.com/groups/*', which the hardcoded list did not have.
const PATTERNS_EXPR = `(async()=>{
  const s = await chrome.userScripts.getScripts();
  const pats = new Set();
  for (const x of s) for (const m of (x.matches || [])) pats.add(m);
  return JSON.stringify([...pats]);
})()`;

const getJson = (path) => new Promise((res, rej) => {
  http.get(`http://127.0.0.1:${CDP_PORT}${path}`, (r) => {
    let s = ''; r.on('data', (d) => s += d); r.on('end', () => { try { res(JSON.parse(s)); } catch (e) { rej(e); } });
  }).on('error', rej);
});

// ALWAYS the extension service worker: it exists whenever the extension is alive, unlike host.html.
// Filter on chrome-extension:// — instagram.com and web.whatsapp.com register their OWN service
// workers, and picking one of those silently evaluates in the wrong context (a known trap).
async function extSW() {
  const targets = await getJson('/json');
  const t = targets.find((x) => x.type === 'service_worker' && (x.url || '').startsWith('chrome-extension://'));
  if (!t) throw new Error('extension service worker not found — is Chrome up?');
  return t.webSocketDebuggerUrl;
}

function evaluate(wsUrl, expression, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, { perMessageDeflate: false });
    const timer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('CDP evaluate timeout')); }, timeoutMs);
    ws.on('open', () => ws.send(JSON.stringify({
      id: 1, method: 'Runtime.evaluate',
      params: { expression, awaitPromise: true, returnByValue: true },
    })));
    ws.on('error', (e) => { clearTimeout(timer); reject(e); });
    ws.on('message', (d) => {
      const m = JSON.parse(d);
      if (m.id !== 1) return;
      clearTimeout(timer); try { ws.close(); } catch {}
      if (m.result?.exceptionDetails) return reject(new Error(m.result.exceptionDetails.text || 'eval threw'));
      resolve(m.result?.result?.value);
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const sw = await extSW();

  const before = await evaluate(sw, `(async()=>{
    const s = await chrome.userScripts.getScripts();
    return JSON.stringify(s.map(x=>x.id));
  })()`);
  console.log(`[reload-collectors] registered before: ${before}`);

  // Clear, then force the SW to re-register immediately instead of waiting up to 60s for the alarm.
  // ALSO CLEAR THE REGISTRATION FINGERPRINT (2026-08-01). registerCollectors() skips its work when
  // chrome.storage.local `collector_fp` matches what it is about to register — that guard exists
  // because re-registering RE-INJECTS into open tabs and was restarting the collector every minute.
  // But this tool deliberately unregisters first, and the stale fingerprint then made the follow-up
  // register a no-op: "no user scripts registered after nudge — collectors would be DEAD". Dropping
  // the fingerprint here tells the SW that a real re-register is required.
  const cleared = await evaluate(sw, `(async()=>{
    const s = await chrome.userScripts.getScripts();
    if (s.length) await chrome.userScripts.unregister({ ids: s.map(x=>x.id) });
    try { await chrome.storage.local.remove('collector_fp'); } catch {}
    return s.length;
  })()`);
  console.log(`[reload-collectors] unregistered: ${cleared}`);

  // register-collectors runs on a 1-minute alarm. Nudge it WITHOUT clobbering the recurring alarm:
  // passing {when} to alarms.create REPLACES a periodic alarm with a one-shot (that mistake once
  // killed the snapshot alarm), so re-specify periodInMinutes.
  await evaluate(sw, `(async()=>{ chrome.alarms.create('register-collectors',{periodInMinutes:1, delayInMinutes:0}); return 1; })()`);

  // Wait for re-registration to actually happen before reloading tabs — reloading first would race
  // the injection and leave tabs with no collector at all.
  let regs = [];
  for (let i = 0; i < 40; i++) {
    await sleep(3000);
    regs = JSON.parse(await evaluate(sw, `(async()=>JSON.stringify((await chrome.userScripts.getScripts()).map(x=>x.id)))()`));
    if (regs.length >= JSON.parse(before).length && regs.length > 0) break;
  }
  console.log(`[reload-collectors] registered after: ${JSON.stringify(regs)}`);
  if (!regs.length) throw new Error('no user scripts registered after nudge — collectors would be DEAD');

  // Reload every worker tab so the freshly-registered scripts actually inject (defect #3).
  const patterns = JSON.parse(await evaluate(sw, PATTERNS_EXPR));
  console.log(`[reload-collectors] app-derived patterns: ${JSON.stringify(patterns)}`);
  if (!patterns.length) throw new Error('no collector match patterns — no app installed/registered?');
  const reloaded = await evaluate(sw, `(async()=>{
    const pats = ${JSON.stringify(patterns)};
    const out = [];
    for (const p of pats) {
      const tabs = await chrome.tabs.query({ url: p });
      for (const t of tabs) { await chrome.tabs.reload(t.id); out.push((t.url||'').slice(0, 48)); }
    }
    return JSON.stringify(out);
  })()`);
  console.log(`[reload-collectors] reloaded tabs: ${reloaded}`);

  if (!EXPECT_MARK) {
    console.log('[reload-collectors] OK (no --expect-mark given; not verifying injection)');
    return;
  }

  // PROOF: a diag mark that only the NEW build can emit. Registration + reload are necessary but
  // NOT sufficient — this is the only evidence the running code is the code we just shipped.
  console.log(`[reload-collectors] waiting up to ${TIMEOUT_S}s for diag mark containing "${EXPECT_MARK}" ...`);
  const { execFileSync } = await import('node:child_process');
  const deadline = Date.now() + TIMEOUT_S * 1000;
  const sql = `SELECT COUNT(*) n FROM (SELECT phase FROM fb_collector_diag WHERE at>=datetime('now','-10 minutes') AND phase LIKE '%${EXPECT_MARK}%' UNION ALL SELECT phase FROM ig_collector_diag WHERE at>=datetime('now','-10 minutes') AND phase LIKE '%${EXPECT_MARK}%')`;
  while (Date.now() < deadline) {
    await sleep(10000);
    try {
      const out = execFileSync('node', ['tools/db.mjs', sql], { encoding: 'utf8', timeout: 110000 });
      const n = Number((out.split('\n')[2] || '').trim());
      if (n > 0) { console.log(`[reload-collectors] VERIFIED: "${EXPECT_MARK}" observed ${n}x — new code is live`); return; }
    } catch {}
    process.stdout.write('.');
  }
  throw new Error(`mark "${EXPECT_MARK}" never appeared — collectors may still be running OLD code`);
}

main().catch((e) => { console.error(`[reload-collectors] FAILED: ${e.message}`); process.exit(1); });
