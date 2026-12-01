// Older / in-between sightings move between peers in an allow-listed per-sighting table (#20/4/2, review #128, rule 2).
// Against real SQLite (node:sqlite) with the real snapshotAnalyze, snapshotIngest (OPFS path) and ingestBatch (stream
// path). Two tables from a stubbed app manifest:
//   sight_snapshot  conflict (post_id, seen_at) -> one row per sighting: older + middle are rows we lack, ingested
//   one_snapshot    conflict (k)                -> one row per key: unchanged (older/middle/newer skipped)
// Local P1 sightings 10-02, 10-05, 10-08. Peer P1: 10-01 (older), 10-04 (middle), 10-05 (same), 10-09 (newer); P2 new.
// Rule 2 needs BOTH the allow-list (_meta.p2p_ingest_rule2_tables) and the caller's free-space flag (opts.missingSightings).
// Usage: node tools/test-missing-sightings.mjs
import { DatabaseSync } from 'node:sqlite';
import { registerHooks } from 'node:module';
registerHooks({ load(url, ctx, next) {
  if (url.endsWith('/src/worker/scraper-runtime.js')) {
    return { format: 'module', shortCircuit: true, source: `export async function enabledScraperRuntimes() { return [{ slug: 't', installedSha: null,
      manifest: { tablePrefix: '', snapshotMap: [{ table: 'sight_snapshot', conflict: '(post_id, seen_at)' }, { table: 'one_snapshot', conflict: '(k)' }] } }]; }` };
  }
  const r = next(url, ctx);
  if (url.includes('/src/') && r.source) {
    const src = String(r.source);
    if (src.includes('import.meta.glob(')) return { ...r, source: src.replaceAll('import.meta.glob(', '((..._a) => ({}))(') };
  }
  return r;
} });
const { snapshotAnalyze, snapshotIngest, ingestBatchBegin, ingestBatch, ingestBatchEnd, refreshSnapshotTables, keepsRowPerSighting,
  ingestsMissingSightings, keepsOneRowPerKey, snapshotTablesKeyMeta } = await import('../src/worker/snapshot-transfer.js');
const { tableDiff, conflictKeepsRowPerSighting, INGEST_RULE_VER, RULE2_TABLES_DEFAULT, parseRule2Tables, analysisStaleForRule2,
  verdictStaleForRule2 } = await import('../src/shared/range-download.js');
const { compressFrame } = await import('../src/shared/zstd-write.js');
const { zstdReady } = await import('../src/shared/zstd-codec.js');
await zstdReady();
let pass = 0, fail = 0; const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };

const mkDb = () => {
  const d = new DatabaseSync(':memory:');
  d.exec(`CREATE TABLE sight_snapshot (post_id TEXT, seen_at TEXT, v TEXT, imported_at TEXT, import_peer_id TEXT, import_peer_name TEXT, import_source TEXT, UNIQUE (post_id, seen_at));
          CREATE TABLE one_snapshot (k TEXT, seen_at TEXT, v TEXT, imported_at TEXT, import_peer_id TEXT, import_peer_name TEXT, import_source TEXT, UNIQUE (k));
          CREATE TABLE scraper (id TEXT, installed_sha TEXT); CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT);`);
  const q = async (sql, params = []) => {
    const st = d.prepare(sql.replace(/\$(\d+)/g, '?$1'));
    if (/^\s*(SELECT|WITH|PRAGMA)/i.test(sql)) return { rows: st.all(...params) };
    const r = st.run(...params); return { rows: [], affectedRows: r.changes };
  };
  return { d, db: { query: q, exec: q } };
};
const LOCAL = ['2026-10-02 09:00:00', '2026-10-05 09:00:00', '2026-10-08 09:00:00'];
const PEER = [['P1', '2026-10-01 09:00:00'], ['P1', '2026-10-04 09:00:00'], ['P1', '2026-10-05 09:00:00'], ['P1', '2026-10-09 09:00:00'], ['P2', '2026-10-04 09:00:00']];
const allow = (side, v) => side.d.prepare(`INSERT INTO _meta (key, value) VALUES ('p2p_ingest_rule2_tables', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).run(v);
const ON = { missingSightings: true };
const seedLocal = (side) => {
  for (const s of LOCAL) side.d.prepare(`INSERT INTO sight_snapshot (post_id, seen_at, v) VALUES ('P1', ?, 'mine')`).run(s);
  side.d.prepare(`INSERT INTO one_snapshot (k, seen_at, v) VALUES ('P1', '2026-10-05 09:00:00', 'mine')`).run();
};

// ---- pure helpers ----
ok(conflictKeepsRowPerSighting('(post_id, seen_at)') && conflictKeepsRowPerSighting('("id", "feedback_target_id", seen_at)'), 'conflict with observedAt = per sighting');
ok(!conflictKeepsRowPerSighting('(shortcode, img_idx)') && !conflictKeepsRowPerSighting('(seen_at)') && !conflictKeepsRowPerSighting(''), 'without observedAt / only observedAt / none = not per sighting');
ok(conflictKeepsRowPerSighting('(token, ts)', 'ts') && !conflictKeepsRowPerSighting('(token, seen_at)', 'ts'), 'observedAt column is honoured');
ok(tableDiff({ newTokenCount: 1, newerIngestableCount: 1, revisedCount: 0, missingSightingsCount: 2 }) === 4, 'tableDiff counts the missing sightings');
ok(tableDiff({ newTokenCount: 1, newerCount: 3 }) === 4, 'tableDiff of an analysis from before rule 2 is unchanged');
ok(tableDiff({ newTokenCount: 1, newerIngestableCount: 1, missingSightingsCount: 2 }, { missing: false }) === 2, 'space guard down: missing sightings do not count');
ok(JSON.stringify(RULE2_TABLES_DEFAULT) === '["fb_profile_timeline_posts_snapshot","fb_group_posts_snapshot"]', 'default allow-list = the #20/4/2 table + FB group posts (#37)');
ok(JSON.stringify(parseRule2Tables(null)) === JSON.stringify(RULE2_TABLES_DEFAULT) && JSON.stringify(parseRule2Tables('not json')) === JSON.stringify(RULE2_TABLES_DEFAULT),
  'unset / unreadable allow-list falls back to the default, never to all tables');
ok(parseRule2Tables('[]').length === 0 && parseRule2Tables('["a","b"]').length === 2, 'explicit allow-list honoured ([] = none)');
const is2 = (t) => t === 'x';
ok(analysisStaleForRule2({ tables: { x: { newTokenCount: 0 } } }, is2), 'analysis without missingSightingsCounted of a rule-2 table is stale');
ok(!analysisStaleForRule2({ tables: { x: { missingSightingsCounted: true } } }, is2), 'analysis that counted them is current');
ok(!analysisStaleForRule2({ tables: { y: {} } }, is2), 'other tables are never stale');
ok(verdictStaleForRule2({ table_name: 'x', rule_ver: null }, is2) && verdictStaleForRule2({ table_name: 'x', rule_ver: 1 }, is2), 'rule-1 verdict of a rule-2 table reopens');
ok(!verdictStaleForRule2({ table_name: 'x', rule_ver: INGEST_RULE_VER }, is2) && !verdictStaleForRule2({ table_name: 'y', rule_ver: null }, is2), 'rule-2 verdicts and other tables stay done');

// ---- files: the peer's ids (both tables) and data ----
const idsLines = [...PEER.map(([p, s]) => ({ _table: 'sight_snapshot', _type: 'id', post_id: p, seen_at: s })),
                  ...PEER.map(([p, s]) => ({ _table: 'one_snapshot', _type: 'id', k: p, seen_at: s }))];
const dataRows = () => [...PEER.map(([p, s]) => ({ _table: 'sight_snapshot', post_id: p, seen_at: s, v: 'peer' })),
                        ...PEER.map(([p, s]) => ({ _table: 'one_snapshot', k: p, seen_at: s, v: 'peer' }))];
const enc = (rows) => compressFrame(new TextEncoder().encode(rows.map((r) => JSON.stringify(r)).join('\n') + '\n'));
const files = new Map([['peer.ids.jsonl.zst', enc(idsLines)], ['peer.data.jsonl.zst', enc(dataRows())]]);
const dir = {
  getDirectoryHandle: async () => dir,
  getFileHandle: async (name) => { if (!files.has(name)) throw new Error('NotFound ' + name); const b = files.get(name);
    return { getFile: async () => ({ size: b.byteLength, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) }) }; },
  removeEntry: async () => {},
};
Object.defineProperty(globalThis.navigator, 'storage', { value: { getDirectory: async () => dir }, configurable: true });
const analyse = async (side) => (await snapshotAnalyze(side.db, ['peer.ids.jsonl.zst'], () => {}, () => {}, { keepFiles: true })).tables;
const P1 = (side, t = 'sight_snapshot') => side.d.prepare(`SELECT seen_at, v FROM ${t} WHERE ${t === 'one_snapshot' ? 'k' : 'post_id'} = 'P1' ORDER BY seen_at`).all();

// ---- registry ----
const A = mkDb(); seedLocal(A);
await refreshSnapshotTables(A.db);
ok(keepsRowPerSighting('sight_snapshot') && !keepsRowPerSighting('one_snapshot') && !keepsRowPerSighting('app_log'), 'keepsRowPerSighting from the manifest conflict');
ok(!ingestsMissingSightings('sight_snapshot'), 'not on the default allow-list: rule 2 off');
// ---- off: not allow-listed, or the space guard down -> rule 1 behaviour ----
let t0 = (await analyse(A)).sight_snapshot;
ok(t0.missingSightingsCount === 0 && t0.missingSightingsCounted === false && tableDiff(t0) === 2, `not allow-listed: missing ${t0.missingSightingsCount}, diff ${tableDiff(t0)} (want 0 / 2)`);
await snapshotIngest(A.db, ['peer.data.jsonl.zst'], ON, () => {}, () => {}, { peerId: 'pp', peerName: 'peer' });
ok(P1(A).length === 4, `not allow-listed: older/middle still skipped (P1 rows ${P1(A).length}, want 4 = 3 + newer)`);
allow(A, '["sight_snapshot"]'); await refreshSnapshotTables(A.db);
ok(ingestsMissingSightings('sight_snapshot') && !ingestsMissingSightings('one_snapshot'), 'allow-listed: rule 2 on for the per-sighting table only');
await snapshotIngest(A.db, ['peer.data.jsonl.zst'], {}, () => {}, () => {}, { peerId: 'pp', peerName: 'peer' });
ok(P1(A).length === 4, 'space guard down (no missingSightings flag): older/middle still skipped');
A.d.exec(`DELETE FROM sight_snapshot WHERE seen_at = '2026-10-09 09:00:00'; DELETE FROM sight_snapshot WHERE post_id = 'P2'; DELETE FROM one_snapshot WHERE k = 'P2'`);
ok(keepsOneRowPerKey('one_snapshot') && !keepsOneRowPerKey('sight_snapshot'), 'keepsOneRowPerKey unchanged');
const km = Object.fromEntries(snapshotTablesKeyMeta().map((e) => [e.name, e]));
ok(km.sight_snapshot.rule2 === true && km.one_snapshot.rule2 === false, 'snap:tables carries rule2 to the offscreen');

// ---- analysis ----
let t = await analyse(A);
let s = t.sight_snapshot, o = t.one_snapshot;
ok(s.newTokenCount === 1 && s.newerCount === 1 && s.olderCount === 1 && s.middleCount === 1 && s.sameCount === 1,
  `per-sighting classification new/newer/older/middle/same = ${s.newTokenCount}/${s.newerCount}/${s.olderCount}/${s.middleCount}/${s.sameCount}`);
ok(s.missingSightingsCount === 2 && s.missingSightingsCounted === true, `missingSightingsCount ${s.missingSightingsCount}, counted ${s.missingSightingsCounted}`);
ok(tableDiff(s) === 4, `per-sighting diff ${tableDiff(s)} (want 4: new 1 + newer 1 + missing 2)`);
ok(o.missingSightingsCount === 0 && tableDiff(o) === 1, `one-row-per-key: missing ${o.missingSightingsCount}, diff ${tableDiff(o)} (want 0 / 1: the new key only)`);

// ---- OPFS ingest path ----
const r1 = await snapshotIngest(A.db, ['peer.data.jsonl.zst'], ON, () => {}, () => {}, { peerId: 'pp', peerName: 'peer' });
const got = P1(A).map((x) => x.seen_at.slice(5, 10));
ok(JSON.stringify(got) === JSON.stringify(['10-01', '10-02', '10-04', '10-05', '10-08', '10-09']), `per-sighting after ingest: ${got.join(',')}`);
ok(P1(A).find((x) => x.seen_at.startsWith('2026-10-05')).v === 'mine', 'the same sighting keeps our copy');
ok(P1(A, 'one_snapshot').length === 1 && P1(A, 'one_snapshot')[0].v === 'mine', 'one-row-per-key table keeps its one row');
t = await analyse(A);
ok(tableDiff(t.sight_snapshot) === 0 && t.sight_snapshot.sameCount === 5, `re-analysis after the pull: diff ${tableDiff(t.sight_snapshot)} (no re-pull loop)`);
const r1b = await snapshotIngest(A.db, ['peer.data.jsonl.zst'], ON, () => {}, () => {}, { peerId: 'pp', peerName: 'peer' });
ok(r1b.inserted === 0 && A.d.prepare(`SELECT COUNT(*) n FROM sight_snapshot`).get().n === 7, `second ingest is idempotent (inserted ${r1b.inserted})`);

// ---- stream path ----
const B = mkDb(); seedLocal(B); allow(B, '["sight_snapshot"]');
await refreshSnapshotTables(B.db);
ingestBatchBegin('s1', ON, { peerId: 'pp', peerName: 'peer' });
await ingestBatch(B.db, 's1', dataRows(), () => {}, () => {});
const r2 = await ingestBatchEnd(B.db, 's1');
const got2 = P1(B).map((x) => x.seen_at.slice(5, 10));
ok(JSON.stringify(got2) === JSON.stringify(got), `stream path lands the same sightings: ${got2.join(',')}`);
ok(r2.tableStats.sight_snapshot.skippedOlder === 0, `stream path skipped no older sighting (${r2.tableStats.sight_snapshot.skippedOlder})`);
ok(r2.tableStats.one_snapshot.skippedOlder >= 1 && P1(B, 'one_snapshot').length === 1, 'stream path: one-row-per-key still skips older');

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
