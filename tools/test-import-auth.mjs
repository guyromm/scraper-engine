// import_remote auth_remote_id + method (#2883), against real SQLite (node:sqlite) and a stubbed fetch: the import
// borrows a push remote's token, sends it ONLY to that remote's origin, and can POST. Usage: node tools/test-import-auth.mjs
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
const mod = await import('../src/offscreen/import-lists.js');
const { runImportLists } = mod;

let pass = 0, fail = 0; const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };
const d = new DatabaseSync(':memory:');
for (const t of ['import_remote', 'sync_remote', 'sync_remote_state']) d.exec(readFileSync(new URL(`../sql/schema/${t}.TABLE.sql`, import.meta.url), 'utf8'));
d.exec(`CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE scraper (id TEXT, table_prefix TEXT);
  INSERT INTO scraper VALUES ('tiktok', 'tiktok_');
  CREATE TABLE tiktok_matched (handle TEXT, platform_post_id TEXT PRIMARY KEY, url TEXT, published_at TEXT, fetched_at TEXT);`);
const run = (sql, params = []) => { const st = d.prepare(sql); return /^\s*(SELECT|WITH)/i.test(sql) ? { rows: st.all(...params) } : (st.run(...params), { rows: [] }); };
const queryWorker = async (sql, params) => run(sql, params);
const execWorker = async (type, p) => {
  if (type === 'db:exec') return run(p.sql, p.params);
  if (type === 'db:exec-batch') { d.exec('BEGIN'); for (const s of p.statements) run(s.sql, s.params); d.exec('COMMIT'); return {}; }
  return {};
};
mod.init(queryWorker, execWorker);

d.exec(`INSERT INTO sync_remote (id, name, login_url, email, password, post_url, snapshot_table) VALUES
  (1, 'client-c', '', '', '', 'https://cp.example/api/tiktok_ingest', 'tiktok_posts_snapshot');
  INSERT INTO sync_remote_state (remote_id, jwt) VALUES (1, 'TOK');`);
const calls = [];
globalThis.fetch = async (url, opts) => {
  calls.push({ url, method: opts.method || 'GET', auth: opts.headers?.Authorization, body: opts.body });
  return new Response(JSON.stringify([{ handle: 'a', platform_post_id: '7300000000000000001', url: 'u', published_at: '2026-11-01', extra: 1 }]), { status: 200 });
};

// 1. Same origin, POST: the token goes, the body is {}, the table is filled.
d.exec(`INSERT INTO import_remote (id, name, get_url, target_table, auth_remote_id, method) VALUES (1, 'matched', 'https://cp.example/api/rpc/collector_matched', 'tiktok_matched', 1, 'POST')`);
let r = await runImportLists({ id: 1 });
ok(r.results[0].ok, `same-origin import ok (${JSON.stringify(r.results[0])})`);
ok(calls[0]?.auth === 'Bearer TOK' && calls[0].method === 'POST' && calls[0].body === '{}', 'POST with the borrowed token and body {}');
ok(d.prepare(`SELECT platform_post_id FROM tiktok_matched`).get()?.platform_post_id === '7300000000000000001', 'row written');

// 2. Another origin: refused before any fetch, last good rows kept.
calls.length = 0;
d.exec(`UPDATE import_remote SET get_url = 'https://evil.example/api/rpc/collector_matched' WHERE id = 1`);
r = await runImportLists({ id: 1 });
ok(!r.results[0].ok && /origin/.test(r.results[0].error), 'other origin refused');
ok(calls.length === 0, 'no request sent to the other origin');
ok(d.prepare(`SELECT COUNT(*) AS n FROM tiktok_matched`).get().n === 1, 'last good rows kept');

// 3. Default method stays GET; no auth_remote_id and no login = no Authorization header.
d.exec(`INSERT INTO import_remote (id, name, get_url, target_table) VALUES (2, 'plain', 'https://cp.example/x', 'tiktok_matched')`);
r = await runImportLists({ id: 2 });
ok(r.results[0].ok && calls.at(-1).method === 'GET' && calls.at(-1).auth === undefined, 'plain GET unchanged');

// 4. Missing remote.
d.exec(`UPDATE import_remote SET get_url = 'https://cp.example/y', auth_remote_id = 9 WHERE id = 1`);
r = await runImportLists({ id: 1 });
ok(!r.results[0].ok && /no such sync_remote/.test(r.results[0].error), 'unknown auth_remote_id is an error');

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
