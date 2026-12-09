#!/usr/bin/env node
// snapshot-gap-fill.mjs — derive snapshot rows for a RANGE of r ids that the normal ingest has already passed.
//
// WHEN: after an r restore that KEPT the original ids (tools/snap-restore.mjs over own r-backups) into a DB
// that had already started capturing again at a higher id. Every snapshot ingest cursors on MAX(req_id/r_id),
// which is now in the NEW id range, so the restored captures between a table's backup and the wipe are never
// derived. The runbook's reset (docs/DISASTER-RECOVERY.md, NULL every req_id above MAX(r.id)) is for a FRESH r
// whose old ids are gone; here the new-range rows still exist in r, so NULLing them would make the ingest
// re-derive them, conflict with the existing rows, insert nothing, and never advance again.
// So this tool leaves existing rows alone and INSERTs the gap directly: for each snapshotMap entry,
//   lo = the table's highest cursor value <= --hi (where its restored backup ends), hi = --hi (the last id
//   the restored r covers), and windows of (lo, hi] go through the app's own view, ON CONFLICT DO NOTHING.
// Views that floor themselves on MAX(req_id) of their own table (FB/IG) are run as a rewritten copy whose
// floor is the window; views with a "last N ids of r" recency window get that window replaced the same way.
// A view whose floor this tool cannot rewrite safely is SKIPPED and reported, never guessed at.
//   node tools/snapshot-gap-fill.mjs --hi 1487110 [--only <table>[,<table>]] [--dry]
import WebSocket from 'ws';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const PORT = process.env.CDP_PORT || '9223';
const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const HI = Number(arg('--hi'));
const ONLY = (arg('--only') || '').split(',').filter(Boolean);
const DRY = process.argv.includes('--dry');
if (!Number.isInteger(HI) || HI <= 0) { console.error('usage: snapshot-gap-fill.mjs --hi <last restored r.id> [--only t1,t2] [--dry]'); process.exit(1); }

// The extension's dashboard page is the channel into the DB; open one when none is up (as snap-restore does).
async function findHost() {
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  let host = list.find(t => (t.url || '').includes('dashboard-host/host') && t.webSocketDebuggerUrl);
  if (!host) {
    const ext = list.find(t => (t.url || '').startsWith('chrome-extension://'));
    if (!ext) throw new Error('no extension on CDP');
    const bwsUrl = (await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json()).webSocketDebuggerUrl;
    const b = new WebSocket(bwsUrl); await new Promise(r => b.on('open', r));
    b.send(JSON.stringify({ id: 1, method: 'Target.createTarget', params: { url: `chrome-extension://${new URL(ext.url).host}/src/dashboard-host/host.html#/?scope=engine&tab=config` } }));
    await new Promise(r => setTimeout(r, 2500)); b.close();
    const l2 = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    host = l2.find(t => (t.url || '').includes('dashboard-host/host') && t.webSocketDebuggerUrl);
  }
  if (!host) throw new Error('could not open the extension dashboard page');
  return host.webSocketDebuggerUrl;
}
const ws = new WebSocket(await findHost(), { maxPayload: 64 * 1024 * 1024 });
let cid = 0; const pend = new Map();
ws.on('message', d => { const m = JSON.parse(d.toString()); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } });
const cdp = (method, params) => new Promise((res, rej) => { const i = ++cid; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); setTimeout(() => { if (pend.has(i)) { pend.delete(i); rej(new Error('cdp timeout ' + method)); } }, 120000); });
await new Promise(r => ws.on('open', r));

async function send(msg) {
  const expr = `(async()=>{try{const r=await chrome.runtime.sendMessage(${JSON.stringify(msg)});return JSON.stringify(r);}catch(e){return JSON.stringify({error:String(e&&e.message||e)});}})()`;
  // A busy DB is not a failure: the timed-out request still runs in the offscreen, and every write here is
  // ON CONFLICT DO NOTHING, so re-sending after a pause is idempotent (same as snap-restore).
  for (let tries = 1; ; tries++) {
    try {
      const res = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      return JSON.parse(res?.result?.result?.value);
    } catch (e) {
      if (!/cdp timeout/.test(String(e && e.message)) || tries >= 5) throw e;
      console.error(`  (DB busy, retry ${tries}/4 in 60 s)`);
      await new Promise(r => setTimeout(r, 60000));
    }
  }
}
const query = async (sql) => { const r = await send({ type: 'db:query', sql, params: [] }); if (r?.error) throw new Error(r.error); return r.rows || []; };
const exec = async (sql) => { const r = await send({ type: 'db:exec-batch', statements: [{ sql, params: [] }] }); if (r?.error) throw new Error(r.error); return Number(r.results?.[0]?.changes ?? 0); };

// snapshotMap entries of the installed apps, with their table prefix applied.
const targets = [];
for (const app of readdirSync(join(ROOT, 'apps'))) {
  const mf = join(ROOT, 'apps', app, 'manifest.json');
  if (!existsSync(mf)) continue;
  const m = JSON.parse(readFileSync(mf, 'utf8'));
  for (const s of m.snapshotMap || []) targets.push({ view: (m.tablePrefix || '') + s.view, table: (m.tablePrefix || '') + s.table });
}

const FLOOR = /(\b[a-z]\w*\.(?:id|rowid))\s*>\s*COALESCE\(\s*\(\s*SELECT\s+MAX\((?:req_id|r_id)\)\s+FROM\s+"?\w+"?(?:\s+WHERE[^()]*)?\)\s*,\s*0\s*\)/gi;
const RECENT = /(\br\.id)\s*>\s*\(\s*SELECT\s+MAX\(id\)\s*-\s*\d+\s+FROM\s+r\s*\)/gi;
// ig_post_images: `r.id > MAX((SELECT MAX(id) - N FROM r), COALESCE((SELECT MAX(req_id) FROM <own>), 0))`.
const RECENT_OR_FLOOR = /(\br\.id)\s*>\s*MAX\(\s*\(\s*SELECT\s+MAX\(id\)\s*-\s*\d+\s+FROM\s+r\s*\)\s*,\s*COALESCE\(\s*\(\s*SELECT\s+MAX\((?:req_id|r_id)\)\s+FROM\s+"?\w+"?\s*\)\s*,\s*0\s*\)\s*\)/gi;
const rMin = Number((await query(`SELECT MIN(id) AS m FROM r`))[0]?.m ?? 0);

const failed = [];
for (const { view, table } of targets) {
  if (ONLY.length && !ONLY.includes(table)) continue;
  const vrow = (await query(`SELECT sql FROM sqlite_master WHERE type='view' AND name='${view}'`))[0];
  const tcols = (await query(`PRAGMA table_info("${table}")`)).map(c => c.name);
  if (!vrow || !tcols.length) { console.log(`${table}: view or table missing — skip`); continue; }
  const idCol = tcols.includes('req_id') ? 'req_id' : tcols.includes('r_id') ? 'r_id' : null;
  if (!idCol) { console.log(`${table}: no req_id/r_id — skip`); continue; }
  let body = vrow.sql.replace(/^\s*CREATE\s+VIEW\s+(IF\s+NOT\s+EXISTS\s+)?"?\w+"?\s+AS\s+/i, '');
  const selfFloored = new RegExp(`MAX\\((req_id|r_id)\\)\\s+FROM\\s+"?${table}"?`, 'i').test(body);
  let mode = 'plain';
  if (selfFloored || RECENT.test(body)) {
    RECENT.lastIndex = 0;
    // Only a floor on an r id can take an r-id window; one on another table's rowid (ig_post_tags) cannot.
    let foreign = false;
    const rewritten = body.replace(RECENT_OR_FLOOR, '$1 > {{LO}} AND $1 <= {{HI}}')
      .replace(FLOOR, (m, lhs) => { if (/rowid$/i.test(lhs)) { foreign = true; return m; } return `${lhs} > {{LO}} AND ${lhs} <= {{HI}}`; })
      .replace(RECENT, '$1 > {{LO}} AND $1 <= {{HI}}');
    if (foreign) { console.log(`${table}: its view floors on another table's rowid, not r.id — SKIPPED (gap not filled)`); continue; }
    if (new RegExp(`MAX\\((req_id|r_id)\\)\\s+FROM\\s+"?${table}"?`, 'i').test(rewritten) || /MAX\(id\)\s*-\s*\d+\s+FROM\s+r\b/i.test(rewritten)) {
      console.log(`${table}: its view floors itself in a form this tool can't rewrite safely — SKIPPED (gap not filled)`); continue;
    }
    // The view's top-level batch LIMIT exists to bound one ingest pass; the window bounds it here instead.
    body = rewritten.replace(/\bLIMIT\s+([2-9]|\d{2,})\b/gi, '');
    mode = 'rewritten';
  }
  const vcols = (await query(`PRAGMA table_info("${view}")`)).map(c => c.name).filter(c => tcols.includes(c));
  const stamp = ['produced_by_app_rev', 'produced_by_engine_rev', 'produced_by_app_sha', 'produced_by_engine_sha'].filter(c => tcols.includes(c) && !vcols.includes(c));
  const insCols = [...vcols, ...stamp].map(c => `"${c}"`).join(', ');
  // Stamp the gap rows like the engine would, with the producing revs of the table's newest row.
  const selVals = [...vcols.map(c => `"${c}"`), ...stamp.map(c => `(SELECT "${c}" FROM "${table}" ORDER BY rowid DESC LIMIT 1)`)].join(', ');
  // Nothing below the oldest id in r can produce a row: start there.
  const lo0 = Math.max(rMin - 1, Number((await query(`SELECT "${idCol}" AS w FROM "${table}" WHERE "${idCol}" <= ${HI} ORDER BY "${idCol}" DESC LIMIT 1`))[0]?.w ?? 0));
  if (lo0 >= HI) { console.log(`${table}: already covers ${HI} — nothing to do`); continue; }
  console.log(`${table}: gap (${lo0}, ${HI}] = ${HI - lo0} r ids, ${mode} view${DRY ? ' [dry run]' : ''}`);
  if (DRY) continue;
  // Adaptive window (as the engine's ingest): keep each INSERT near TARGET_MS so capture keeps its turns.
  const TARGET_MS = 2500;
  let lo = lo0, W = mode === 'rewritten' ? 200 : 1000, added = 0, t00 = Date.now(), lastLog = 0;
  while (lo < HI) {
    const hi = Math.min(HI, lo + W);
    const src = mode === 'rewritten'
      // The newline matters: a view ending in a `-- comment` would otherwise swallow the closing paren.
      ? `(${body.replaceAll('{{LO}}', String(lo)).replaceAll('{{HI}}', String(hi))}\n) WHERE "${idCol}" > ${lo} AND "${idCol}" <= ${hi}`
      : `"${view}" WHERE "${idCol}" > ${lo} AND "${idCol}" <= ${hi}`;
    const t0 = Date.now();
    try { added += await exec(`INSERT INTO "${table}" (${insCols}) SELECT ${selVals} FROM ${src} ON CONFLICT DO NOTHING`); }
    catch (e) { console.log(`${table}: FAILED at (${lo}, ${hi}]: ${String(e.message).slice(0, 200)} — moving to the next table`); failed.push(table); break; }
    const dt = Date.now() - t0;
    lo = hi;
    W = dt > TARGET_MS ? Math.max(20, Math.floor(W / 2)) : Math.min(20000, W + 200);
    if (Date.now() - lastLog > 60000) { lastLog = Date.now(); console.log(`  ${table}: at ${lo}/${HI}, +${added} rows, window ${W}`); }
    await new Promise(r => setTimeout(r, 100));
  }
  if (failed.includes(table)) continue;
  console.log(`${table}: DONE +${added} rows in ${Math.round((Date.now() - t00) / 1000)} s`);
}
ws.close();
if (failed.length) { console.log(`FAILED: ${failed.join(', ')}`); process.exitCode = 1; }
