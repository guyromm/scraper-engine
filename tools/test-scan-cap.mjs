#!/usr/bin/env node
// test-scan-cap.mjs — the chunked scan of a self-floored view (scanCapIngest in src/worker/scan-cap.js, #269).
// Runs the REAL instagram post_images view (prefixed as an install does) on node:sqlite over synthetic IG
// profile-posts captures, and checks:
//   1. with no scan_cap key the new view returns exactly what the old view returns (older engines unchanged);
//   2. the chunked walk (many small windows) ingests the same (shortcode, img_idx) set as one unbounded pass;
//   3. afterwards scan_floor = the top, the scan_cap key is gone, and more than one window ran;
//   4. a second walk with nothing new inserts nothing; a walk with no floor yet returns chunked:false.
// Usage: node tools/test-scan-cap.mjs [<instagram app dir>]   (default: apps/instagram; OLD_VIEW=<file> for check 1)
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanCapIngest } from '../src/worker/scan-cap.js';
import { makePrefixer } from '../src/shared/app-schema.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const APP = process.argv[2] || join(ROOT, 'apps/instagram');
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL:', m); } };
const px = makePrefixer('ig_', ['post_images', 'post_images_snapshot', 'post_images_snapshot_uidx', 'post_images_snapshot_reqid_idx']);
const sqlOf = (f) => px(readFileSync(f, 'utf8'));
const VIEW_NEW = sqlOf(join(APP, 'schema/post_images.VIEW.sql'));
const VIEW_OLD = process.env.OLD_VIEW && existsSync(process.env.OLD_VIEW) ? px(readFileSync(process.env.OLD_VIEW, 'utf8')) : null;

const OPS = ['PolarisProfilePostsQuery', 'PolarisProfilePostsTabContentQuery_connection'];
function mkdb(viewSql) {
  const d = new DatabaseSync(':memory:');
  d.exec(`CREATE TABLE r (id INTEGER PRIMARY KEY, op TEXT, s INTEGER, ts TEXT, v TEXT);
          CREATE INDEX r_op_id_idx ON r (op, id);
          CREATE TABLE r_content_key (id INTEGER PRIMARY KEY, op TEXT, vk TEXT);
          CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT);`);
  d.exec(sqlOf(join(APP, 'schema/post_images_snapshot.TABLE.sql')));
  d.exec(sqlOf(join(APP, 'schema/post_images_snapshot_uidx.INDEX.sql')));
  d.exec(viewSql);
  // synthetic captures: ids 1..3000, every 7th an IG profile-posts page of 12 posts drawn from 150 shortcodes
  // (so posts repeat across captures, as IG re-sends them), every 5th post a carousel of 3; the rest is noise.
  let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const ins = d.prepare(`INSERT INTO r (id, op, s, ts, v) VALUES (?, ?, ?, ?, ?)`);
  for (let id = 1; id <= 3000; id++) {
    if (id % 7) { ins.run(id, 'Other', 200, '2026-11-22 00:00:00', '{}'); continue; }
    const edges = [];
    for (let k = 0; k < 12; k++) {
      const n = Math.floor(rnd() * 150);
      const node = { code: 'C' + n, pk: String(1000 + n), media_type: n % 5 ? 1 : 8, original_width: 1080, original_height: 1350,
        image_versions2: { candidates: [{ url: `https://cdn.example.com/${n}.jpg?cap=${id}` }] } };
      if (n % 5 === 0) node.carousel_media = [0, 1, 2].map((c) => ({ media_type: 1, original_width: 1080, original_height: 1350,
        image_versions2: { candidates: [{ url: `https://cdn.example.com/${n}_${c}.jpg?cap=${id}` }] } }));
      edges.push({ node });
    }
    ins.run(id, OPS[id % 2], 200, '2026-11-22 00:00:00', JSON.stringify({ data: { xdt_api__v1__feed__user_timeline_graphql_connection: { edges } } }));
  }
  return {
    d,
    query: async (sql, params = []) => {
      const q = sql.replace(/\$\d+/g, '?'); const st = d.prepare(q);
      if (/^\s*(SELECT|WITH)/i.test(q)) return { rows: st.all(...params) };
      const res = st.run(...params); return { rows: [], affectedRows: Number(res.changes) };
    },
  };
}
const COLS = 'req_id, src_req_id, seen_at, shortcode, post_pk, img_idx, media_type, image_url, image_width, image_height';
const args = { table: 'ig_post_images_snapshot', view: 'ig_post_images', insCols: COLS, selVals: COLS, conflict: '(shortcode, img_idx)', yieldLock: async () => {} };
const keys = (db) => db.d.prepare(`SELECT shortcode || ':' || img_idx AS k FROM ig_post_images_snapshot ORDER BY 1`).all().map((x) => x.k).join(',');
const meta = (db, k) => db.d.prepare(`SELECT value FROM _meta WHERE key = ?`).get(k)?.value ?? null;
const FLOOR = 100;   // a floor inside the 4000-id window, as on a running install

// 1. no cap key: the new view == the old view
if (VIEW_OLD) {
  const a = mkdb(VIEW_OLD), b = mkdb(VIEW_NEW);
  for (const x of [a, b]) x.d.prepare(`INSERT INTO _meta VALUES ('scan_floor:ig_post_images_snapshot', ?)`).run(String(FLOOR));
  const rows = (x) => JSON.stringify(x.d.prepare(`SELECT ${COLS} FROM ig_post_images ORDER BY shortcode, img_idx`).all());
  ok(rows(a) === rows(b) && rows(a).length > 100, 'without scan_cap the new view returns exactly the old view\'s rows');
} else console.log('(check 1 skipped: set OLD_VIEW=<old post_images.VIEW.sql>)');

// 2 + 3. chunked walk vs one unbounded pass
const ref = mkdb(VIEW_NEW), ch = mkdb(VIEW_NEW);
for (const x of [ref, ch]) x.d.prepare(`INSERT INTO _meta VALUES ('scan_floor:ig_post_images_snapshot', ?)`).run(String(FLOOR));
ref.d.exec(`INSERT INTO ig_post_images_snapshot (${COLS}) SELECT ${COLS} FROM ig_post_images WHERE 1=1 ON CONFLICT (shortcode, img_idx) DO NOTHING`);
ch.d.prepare(`INSERT INTO _meta VALUES ('scan_window:ig_post_images_snapshot', '50')`).run();
const res = await scanCapIngest(ch, { ...args, scanTop: 3000, targetMs: -1 });   // targetMs -1: every window "slow", stays small
ok(res.chunked && res.windows > 10, `walked in many windows (${res.windows})`);
ok(keys(ch) === keys(ref) && keys(ref).length > 0, `chunked = unbounded image set (${ch.d.prepare('SELECT COUNT(*) n FROM ig_post_images_snapshot').get().n} rows)`);
ok(meta(ch, 'scan_floor:ig_post_images_snapshot') === '3000', `scan_floor advanced to the top (${meta(ch, 'scan_floor:ig_post_images_snapshot')})`);
ok(meta(ch, 'scan_cap:ig_post_images_snapshot') === null, 'scan_cap removed after the walk');
const maxReq = ch.d.prepare(`SELECT MAX(req_id) m FROM ig_post_images_snapshot`).get().m;
ok(maxReq <= 3000, `req_id never above the top (${maxReq})`);
// 4. nothing new; no floor
const again = await scanCapIngest(ch, { ...args, scanTop: 3000 });
ok(!again.chunked && again.added === 0, 'caught up: no walk');
ch.d.exec(`INSERT INTO r (id, op, s, ts, v) VALUES (3001, 'Other', 200, '2026-11-22 00:00:00', '{}')`);
const one = await scanCapIngest(ch, { ...args, scanTop: 3001 });
ok(one.chunked && one.added === 0 && meta(ch, 'scan_floor:ig_post_images_snapshot') === '3001', 'a window with no new capture inserts nothing and advances the floor');
const nf = mkdb(VIEW_NEW);
ok(!(await scanCapIngest(nf, { ...args, scanTop: 3000 })).chunked, 'no floor yet: chunked:false (the one-pass loop records it)');

console.log(`${fail ? 'FAIL' : 'ok'}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
