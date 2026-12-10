import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import assert from 'node:assert';
// Pull queues (queue_remote -> queue_item, #195/1) against real SQLite (node:sqlite) and a stubbed queue API.
// Run: node tools/test-queue-remote.mjs
const W = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const db = new DatabaseSync(':memory:');
db.exec(`CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT)`);
for (const f of ['queue_remote.TABLE.sql', 'queue_item.TABLE.sql', 'queue_item_status_idx.INDEX.sql']) db.exec(fs.readFileSync(`${W}/sql/schema/${f}`, 'utf8'));
const logs = [];
const queryWorker = async (sql, params = []) => { try { return { rows: db.prepare(sql).all(...params) }; } catch (e) { return { error: e.message }; } };
const execWorker = async (type, m) => {
  try {
    if (type === 'db:exec') { db.prepare(m.sql).run(...(m.params || [])); return {}; }
    if (type === 'db:exec-batch') { db.exec('BEGIN'); try { for (const s of m.statements) db.prepare(s.sql).run(...s.params); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; } return {}; }
    if (type === 'log:write') { logs.push(...m.lines); return {}; }
  } catch (e) { return { error: e.message }; }
};
// mock queue service
const queue = [1, 2, 3].map((n) => ({ id: 'u' + n, seq: n, channel: n === 2 ? 'fb' : 'ig', recipient: 'r' + n, text: 'hi ' + n, promo_id: 'p', name: 'Friend ' + n }));
let taken = new Set(), reports = [], logins = 0, expireOnce = true;
globalThis.fetch = async (url, opts) => {
  const body = JSON.parse(opts.body);
  const auth = opts.headers.Authorization;
  const res = (code, j) => ({ ok: code < 300, status: code, text: async () => JSON.stringify(j) });
  if (url.endsWith('/rpc/service_login')) { logins++; assert.equal(body._login, 'agent@host1'); assert.equal(body._secret, 's3cret'); return res(200, { token: 'T' + logins }); }
  if (!auth) return res(401, { message: 'no' });
  if (expireOnce && auth === 'Bearer T1') { expireOnce = false; return res(401, { message: 'expired' }); }
  if (url.endsWith('/rpc/dm_queue_pull')) {
    const items = queue.filter((i) => i.seq > body._after && !taken.has(i.id)).slice(0, body._limit);
    items.forEach((i) => taken.add(i.id));
    return res(200, { items, cursor: items.length ? items[items.length - 1].seq : body._after });
  }
  if (url.endsWith('/rpc/dm_outcome_report')) { reports.push(...body._items); return res(200, { received: body._items.length, updated: body._items.length, rejected: [] }); }
  return res(404, {});
};
const mod = await import(`${W}/src/offscreen/queue-remote.js`);
mod.init(queryWorker, execWorker);
db.prepare(`INSERT INTO queue_remote (name, pull_url, report_url, login_url, email, password, login_body_template, pull_limit, enabled)
  VALUES ('dm-queue', 'https://x/rpc/dm_queue_pull', 'https://x/rpc/dm_outcome_report', 'https://x/rpc/service_login', 'agent@host1', 's3cret', '{"_login":EMAIL,"_secret":PASSWORD}', 2, 1)`).run();
// disabled remote is never touched
db.prepare(`INSERT INTO queue_remote (name, pull_url) VALUES ('off', 'https://x/rpc/dm_queue_pull')`).run();

let r = await mod.runQueueRemotes();
assert.equal(r.results.length, 1); assert.equal(r.results[0].taken, 2, JSON.stringify(r));
assert.equal(logins, 2, 're-login after 401');
r = await mod.runQueueRemotes();                         // not due: no pull
assert.equal(r.results[0].skipped, 'not due');
r = await mod.runQueueRemotes({ force: true });
assert.equal(r.results[0].taken, 1);
const items = db.prepare(`SELECT * FROM queue_item ORDER BY seq`).all();
assert.equal(items.length, 3); assert.equal(db.prepare(`SELECT cursor FROM queue_remote WHERE id=1`).get().cursor, 3);
assert.ok(!items[0].payload.includes('Friend'), 'person name stripped');
assert.equal(items[1].channel, 'fb'); assert.equal(items[0].body, 'hi 1');
// a sender finishes one, another is left working for 2 h
db.exec(`UPDATE queue_item SET status='done', outcome='sent', done_at=CURRENT_TIMESTAMP, sender_id='61596914320267' WHERE item_id='u1'`);
db.exec(`UPDATE queue_item SET status='working', attempted_at=datetime('now','-2 hours') WHERE item_id='u3'`);
r = await mod.runQueueRemotes();
assert.equal(r.results[0].reported, 2, JSON.stringify(r));
// an interrupted item is 'uncertain', never 'failed' (a remote may re-queue a failed item: a second message)
assert.deepEqual(reports.map((x) => [x.id, x.outcome]).sort(), [['u1', 'sent'], ['u3', 'uncertain']]);
// the acting account is reported (#751); omitted when unknown
assert.equal(reports.find((x) => x.id === 'u1').sender_id, '61596914320267');
assert.equal(reports.find((x) => x.id === 'u3').sender_id, undefined);
assert.match(reports.find((x) => x.id === 'u3').reason, /interrupted/);
r = await mod.runQueueRemotes();
assert.equal(r.results[0].skipped, 'not due', 'nothing to report twice');
assert.equal(db.prepare(`SELECT COUNT(*) n FROM queue_item WHERE status='queued'`).get().n, 1);   // fb item waits for its sender
// pull failure is loud and keeps state
globalThis.fetch = async () => { throw new Error('ECONNREFUSED'); };
r = await mod.runQueueRemotes({ force: true });
assert.equal(r.results[0].ok, false); assert.ok(logs.some((l) => l.event === 'queue.pull_failed'));
assert.equal(db.prepare(`SELECT cursor FROM queue_remote WHERE id=1`).get().cursor, 3);
const st = JSON.parse(db.prepare(`SELECT value FROM _meta WHERE key='queue_remote_status:1'`).get().value);
assert.equal(st.ok, false); assert.ok(st.lastOkAt);
assert.ok(!JSON.stringify(logs).includes('s3cret') && !JSON.stringify(st).includes('s3cret'), 'secret never logged');
console.log('all queue tests passed');
