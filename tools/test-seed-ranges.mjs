#!/usr/bin/env node
// test-seed-ranges.mjs — unit tests for src/shared/seed-ranges.js (the pure range-seed planner, board task #12).
// No browser, no DB:  node tools/test-seed-ranges.mjs   (exit 1 on any failure)
import { planTableRanges as _plan, rangeRowsFor, RANGE_DEFAULTS, isDeltaSeed, isLegacyDelta, planLegacyDelta, deltaFoldRows, deltaCarriesNewRows } from '../src/shared/seed-ranges.js';
// Chunking is OFF by default in the engine until CL-5..9 ship; these tests exercise it with the 2 GB threshold.
const planTableRanges = (p) => _plan({ ...p, cfg: { chunkMinBytes: 2e9, ...(p.cfg || {}) } });

let fails = 0, passes = 0;
const ok = (cond, msg) => { if (cond) passes++; else { fails++; console.error('FAIL:', msg); } };
const H = 3600_000;

// ---- a tiny in-memory "worker" that applies planner actions, so scenarios can be stepped ----
function makeState(seeds = []) { return { nextId: 100, seeds: seeds.map((s) => ({ retired_at: null, ...s })) }; }
function apply(state, actions, nowMs, bytesPerRow = 1000) {
  for (const a of actions) {
    if (a.op === 'retire') { const s = state.seeds.find((x) => x.id === a.seedId); if (s) s.retired_at = nowMs; }
    else if (a.op === 'adopt') { const s = state.seeds.find((x) => x.id === a.seedId); s.range_lo = a.lo; s.range_closed = 1; }
    else if (a.op === 'close') { for (const id of a.seedIds) state.seeds.find((x) => x.id === id).range_closed = 1; }
    else if (a.op === 'create') state.seeds.push({ id: state.nextId++, flavor: a.flavor, range_lo: a.lo, max_rowid: a.hi,
      range_closed: a.closed ? 1 : 0, row_count: a.hi - a.lo + 1, byte_size: (a.hi - a.lo + 1) * bytesPerRow,
      created_ms: nowMs, retired_at: null });
    else if (a.op === 'reset') state.reset = true;
  }
}
const live = (st) => st.seeds.filter((s) => s.retired_at == null);

function checkInvariants(st, maxRowid, tag) {
  const ranged = live(st).filter((s) => s.range_lo != null);
  if (!ranged.length) return;
  for (const fl of ['ids', 'data']) {
    const closed = ranged.filter((s) => s.flavor === fl && s.range_closed === 1).sort((a, b) => a.range_lo - b.range_lo);
    let expect = 1;
    for (const s of closed) { ok(s.range_lo === expect, `${tag} ${fl}: closed contiguous (lo ${s.range_lo} != ${expect})`); expect = s.max_rowid + 1; }
    const open = ranged.filter((s) => s.flavor === fl && s.range_closed !== 1).sort((a, b) => a.range_lo - b.range_lo);
    // #20: an open tail plus at most one open delta right after it.
    ok(open.length <= 2, `${tag} ${fl}: at most a tail + a delta (got ${open.length})`);
    if (open[0]) ok(open[0].range_lo === expect, `${tag} ${fl}: tail starts after closed (${open[0].range_lo} != ${expect})`);
    if (open[1]) ok(open[1].range_lo === open[0].max_rowid + 1, `${tag} ${fl}: delta starts right after the tail (${open[1].range_lo} != ${open[0].max_rowid + 1})`);
    const covered = open.length ? open[open.length - 1].max_rowid : expect - 1;
    ok(covered <= maxRowid, `${tag} ${fl}: coverage ${covered} <= maxRowid ${maxRowid}`);
  }
  const openOf = (fl) => ranged.filter((s) => s.flavor === fl && s.range_closed !== 1).sort((a, b) => a.range_lo - b.range_lo);
  const [oi, od] = [openOf('ids'), openOf('data')];
  ok(oi.length === od.length, `${tag}: ids/data have the same open segments (${oi.length} vs ${od.length})`);
  for (let k = 0; k < Math.min(oi.length, od.length); k++)
    ok(oi[k].range_lo === od[k].range_lo && oi[k].max_rowid === od[k].max_rowid, `${tag}: ids/data open segment ${k} cover the same range`);
}

// 0. engine default: chunking off
ok(_plan({ maxRowid: 1, nowMs: 0, live: [{ id: 1, flavor: 'data', max_rowid: 1, byte_size: 9e12, row_count: 1 }] }).mode === 'legacy', 'default (chunking off) keeps even a huge table legacy');
// 1. small table stays legacy
{
  const r = planTableRanges({ maxRowid: 1000, nowMs: 0, live: [{ id: 1, flavor: 'data', max_rowid: 900, byte_size: 5e6, row_count: 900 }] });
  ok(r.mode === 'legacy', 'small table stays legacy');
}
// 2. unknown size stays legacy
ok(planTableRanges({ maxRowid: 10, nowMs: 0, live: [{ id: 1, flavor: 'data', max_rowid: 9 }] }).mode === 'legacy', 'unknown byte_size stays legacy');

// 3. adopt a 39 GB monolith: data adopted in place, ids adopted when same cut, tail pair created
{
  const st = makeState([
    { id: 1605, flavor: 'data', max_rowid: 7_868_597, byte_size: 39e9, row_count: 7_868_597 },
    { id: 1609, flavor: 'ids', max_rowid: 7_868_597, byte_size: 9e8, row_count: 7_868_597 },
  ]);
  const r = planTableRanges({ maxRowid: 7_900_000, nowMs: 0, live: live(st) });
  ok(r.mode === 'chunked', 'monolith → chunked');
  ok(r.actions.filter((a) => a.op === 'adopt').length === 2, 'both flavors adopted (same cut)');
  ok(!r.actions.some((a) => a.op === 'create' && a.closed), 'no closed range rebuilt on adopt');
  ok(r.actions.filter((a) => a.op === 'create' && !a.closed && a.lo === 7_868_598).length === 2, 'tail pair [M+1..max]');
  ok(r.rangeRows === rangeRowsFor(39e9, 7_868_597), 'range_rows from bytes/row');
  apply(st, r.actions, 0); checkInvariants(st, 7_900_000, 'adopt');
}
// 4. adopt with ids cut at a different rowid: ids retired + recreated closed [1..M]
{
  const st = makeState([{ id: 1, flavor: 'data', max_rowid: 5_000_000, byte_size: 3e9, row_count: 5_000_000 },
                        { id: 2, flavor: 'ids', max_rowid: 4_900_000, byte_size: 1e8, row_count: 4_900_000 }]);
  const r = planTableRanges({ maxRowid: 5_000_000, nowMs: 0, live: live(st) });
  ok(r.actions.some((a) => a.op === 'retire' && a.seedId === 2), 'mismatched ids retired');
  ok(r.actions.some((a) => a.op === 'create' && a.flavor === 'ids' && a.closed && a.lo === 1 && a.hi === 5_000_000), 'ids closed [1..M] created');
  ok(!r.actions.some((a) => a.op === 'create' && !a.closed), 'no tail when table did not grow');
  apply(st, r.actions, 0); checkInvariants(st, 5_000_000, 'adopt-mismatch');
}
// 5. activating build blocks adoption
ok(planTableRanges({ maxRowid: 10, nowMs: 0, activating: new Set([1]),
  live: [{ id: 1, flavor: 'data', max_rowid: 9, byte_size: 3e9, row_count: 9 }] }).mode === 'legacy', 'no adopt while building');

// 6. R1 tail re-cut on its own growth (not table 5%), O(tail)
{
  const rr = 200_000;
  const st = makeState([
    { id: 1, flavor: 'data', range_lo: 1, max_rowid: 1_000_000, range_closed: 1, byte_size: 5e9, row_count: 1e6 },
    { id: 2, flavor: 'ids', range_lo: 1, max_rowid: 1_000_000, range_closed: 1 },
    { id: 3, flavor: 'data', range_lo: 1_000_001, max_rowid: 1_010_000, range_closed: 0, created_ms: 0 },
    { id: 4, flavor: 'ids', range_lo: 1_000_001, max_rowid: 1_010_000, range_closed: 0, created_ms: 0 },
  ]);
  let r = planTableRanges({ maxRowid: 1_010_000 + 40_000, rangeRows: rr, nowMs: 2 * H, live: live(st) });
  ok(!r.actions.some((a) => a.op === 'retire' || (a.op === 'create' && a.lo === 1_000_001)), 'growth 40k < 25% of 200k → no tail re-cut');
  ok(r.actions.filter((a) => a.op === 'create' && a.delta && a.lo === 1_010_001 && a.hi === 1_050_000).length === 2, '... but a delta pair over the new rows (#20)');
  r = planTableRanges({ maxRowid: 1_010_000 + 60_000, rangeRows: rr, nowMs: 10 * 60_000, live: live(st) });
  ok(r.actions.length === 0, 'enough growth but younger than minInterval → no re-cut');
  r = planTableRanges({ maxRowid: 1_010_000 + 60_000, rangeRows: rr, nowMs: 2 * H, live: live(st) });
  ok(r.actions.filter((a) => a.op === 'retire').length === 2 && r.actions.filter((a) => a.op === 'create' && a.lo === 1_000_001 && a.hi === 1_070_000).length === 2,
     'tail re-cut [lo..max] both flavors');
  ok(!r.actions.some((a) => a.op === 'create' && a.lo === 1), 'closed range untouched by re-cut');
  r = planTableRanges({ maxRowid: 1_010_000 + 4_000, rangeRows: rr, nowMs: 7 * H, live: live(st) });
  ok(r.actions.filter((a) => a.op === 'create' && a.lo === 1_000_001 && a.hi === 1_014_000).length === 2,
     'R1b: small growth (>= minRows) on a tail older than maxTailStale → re-cut');
  r = planTableRanges({ maxRowid: 1_010_000 + 500, rangeRows: rr, nowMs: 7 * H, live: live(st) });
  ok(!r.actions.some((a) => a.op === 'retire' || (a.op === 'create' && a.lo === 1_000_001)), 'R1b: stale tail but growth < minRows → no tail re-cut');
  ok(r.actions.filter((a) => a.op === 'create' && a.delta && a.lo === 1_010_001 && a.hi === 1_010_500).length === 2, '... the 500 new rows go out as a delta (#20)');
}
// 7. R2 full / overshooting tail closes as-is, new tail after it
{
  const st = makeState([
    { id: 1, flavor: 'data', range_lo: 1, max_rowid: 300_000, range_closed: 0, created_ms: 0, byte_size: 3e8, row_count: 300_000 },
    { id: 2, flavor: 'ids', range_lo: 1, max_rowid: 300_000, range_closed: 0, created_ms: 0 },
  ]);
  const r = planTableRanges({ maxRowid: 310_000, rangeRows: 200_000, nowMs: 0, live: live(st) });
  const close = r.actions.find((a) => a.op === 'close');
  ok(close && close.lo === 1 && close.hi === 300_000, 'oversized tail closed as one range (not split)');
  ok(r.actions.filter((a) => a.op === 'create' && a.lo === 300_001 && a.hi === 310_000).length === 2, 'new tail after the closed one');
  apply(st, r.actions, 0); checkInvariants(st, 310_000, 'overshoot');
}
// 8. renumbered rowids → reset
{
  const r = planTableRanges({ maxRowid: 500, rangeRows: 1000, nowMs: 0, live: [
    { id: 1, flavor: 'data', range_lo: 1, max_rowid: 900, range_closed: 1 }, { id: 2, flavor: 'ids', range_lo: 1, max_rowid: 900, range_closed: 1 }] });
  ok(r.actions.some((a) => a.op === 'reset') && r.actions.filter((a) => a.op === 'retire').length === 2, 'MAX(rowid) < range hi → reset');
}
// 9. gap repaired, ids/data mismatch repaired, duplicate tails retired
{
  const st = makeState([
    { id: 1, flavor: 'data', range_lo: 1, max_rowid: 100, range_closed: 1 }, { id: 2, flavor: 'data', range_lo: 201, max_rowid: 300, range_closed: 1 },
    { id: 3, flavor: 'ids', range_lo: 1, max_rowid: 300, range_closed: 1 },
    { id: 4, flavor: 'data', range_lo: 301, max_rowid: 350, range_closed: 0, created_ms: 0 }, { id: 5, flavor: 'data', range_lo: 301, max_rowid: 340, range_closed: 0, created_ms: 0 },
    { id: 6, flavor: 'ids', range_lo: 301, max_rowid: 320, range_closed: 0, created_ms: 0 },
  ]);
  const r = planTableRanges({ maxRowid: 400, rangeRows: 1000, nowMs: 0, live: live(st) });
  ok(r.actions.some((a) => a.op === 'create' && a.flavor === 'data' && a.lo === 101 && a.hi === 200 && a.closed), 'data gap [101..200] filled');
  apply(st, r.actions, 0); checkInvariants(st, 400, 'repair');
}

// 10. randomized simulation: a growing table, bursts, restarts mid-way; invariants hold after every step
{
  let rng = 12345; const rand = () => (rng = (rng * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  for (let trial = 0; trial < 50; trial++) {
    let maxRowid = 2_000_000 + Math.floor(rand() * 1e6), now = 0;
    const st = makeState([{ id: 1, flavor: 'data', max_rowid: maxRowid, byte_size: 2.5e9, row_count: maxRowid },
                          { id: 2, flavor: 'ids', max_rowid: maxRowid - (rand() < 0.5 ? 0 : 5), byte_size: 1e8, row_count: maxRowid }]);
    let rangeRows = null;
    for (let step = 0; step < 120; step++) {
      now += (0.25 + rand()) * H;
      maxRowid += rand() < 0.1 ? Math.floor(rand() * 600_000) : Math.floor(rand() * 40_000);   // occasional ingest burst
      const r = planTableRanges({ maxRowid, rangeRows, nowMs: now, live: live(st) });
      if (r.mode === 'chunked') { rangeRows = r.rangeRows; apply(st, r.actions, now, 1000); checkInvariants(st, maxRowid, `sim${trial}.${step}`); }
      // a second plan on the same state must be a no-op or only tail work (idempotent repair)
      const again = planTableRanges({ maxRowid, rangeRows, nowMs: now, live: live(st) });
      ok(!again.actions.some((a) => a.op === 'create' && a.closed) && !again.actions.some((a) => a.op === 'reset'),
         `sim${trial}.${step}: re-plan creates no closed range / reset`);
    }
    const closedData = live(st).filter((s) => s.flavor === 'data' && s.range_closed === 1);
    ok(closedData.every((s) => s.id === 1 || (s.max_rowid - s.range_lo + 1) >= rangeRows), `sim${trial}: every non-adopted closed range is >= range_rows`);
  }
}

// 11. SPLIT (2026-11-02, engine passes splitFactor 1.5): an oversized closed range is retired and re-covered by
//     range_rows-sized closed ranges, both flavors alike; a re-plan is then a no-op.
{
  const rr = 2_000_000;
  const st = makeState([
    { id: 1, flavor: 'data', range_lo: 1, max_rowid: 11_046_175, range_closed: 1, byte_size: 1.6e9, row_count: 11_046_175 },
    { id: 2, flavor: 'ids', range_lo: 1, max_rowid: 11_046_175, range_closed: 1 },
    { id: 3, flavor: 'data', range_lo: 11_046_176, max_rowid: 11_050_000, range_closed: 0, created_ms: 0 },
    { id: 4, flavor: 'ids', range_lo: 11_046_176, max_rowid: 11_050_000, range_closed: 0, created_ms: 0 },
  ]);
  const cfg = { splitFactor: 1.5 };
  const r = planTableRanges({ maxRowid: 11_050_000, rangeRows: rr, nowMs: 0, live: live(st), cfg });
  ok(r.actions.filter((a) => a.op === 'retire' && (a.seedId === 1 || a.seedId === 2)).length === 2, 'split: oversized closed pair retired');
  const cr = (fl) => r.actions.filter((a) => a.op === 'create' && a.closed && a.flavor === fl);
  ok(cr('data').length === 6 && cr('ids').length === 6, 'split: 6 closed ranges per flavor');
  ok(cr('data').every((a) => a.hi - a.lo + 1 <= rr) && cr('data')[0].lo === 1 && cr('data')[5].hi === 11_046_175, 'split: chunks <= range_rows cover [1..N]');
  ok(!r.actions.some((a) => a.op === 'create' && !a.closed), 'split: tail untouched');
  apply(st, r.actions, 0); checkInvariants(st, 11_050_000, 'split');
  const again = planTableRanges({ maxRowid: 11_050_000, rangeRows: rr, nowMs: 0, live: live(st), cfg });
  ok(again.actions.length === 0, 'split: re-plan is a no-op');
  ok(planTableRanges({ maxRowid: 11_050_000, rangeRows: rr, nowMs: 0, live: live(st).concat([]), cfg: { splitFactor: 1.5 }, activating: new Set() }).actions.length === 0, 'split: idempotent');
}

// 12. BUSY TAIL (2026-11-04, #1456): a tail a peer is downloading is not re-cut until maxBusyDeferMs.
{
  const rr = 2_000_000;
  const st = makeState([
    { id: 1, flavor: 'data', range_lo: 1, max_rowid: 2_000_000, range_closed: 1, byte_size: 1e9, row_count: 2e6 },
    { id: 2, flavor: 'ids', range_lo: 1, max_rowid: 2_000_000, range_closed: 1 },
    { id: 3, flavor: 'data', range_lo: 2_000_001, max_rowid: 3_500_000, range_closed: 0, created_ms: 0 },
    { id: 4, flavor: 'ids', range_lo: 2_000_001, max_rowid: 3_500_000, range_closed: 0, created_ms: 0 },
  ]);
  let r = planTableRanges({ maxRowid: 3_510_000, rangeRows: rr, nowMs: 7 * H, live: live(st) });
  ok(r.actions.some((a) => a.op === 'retire' && a.seedId === 3), 'busy: stale tail re-cuts when nobody downloads it');
  r = planTableRanges({ maxRowid: 3_510_000, rangeRows: rr, nowMs: 7 * H, live: live(st), busy: new Set([3]) });
  ok(!r.actions.some((a) => a.op === 'retire'), 'busy: re-cut deferred while a peer downloads the tail');
  ok(r.actions.filter((a) => a.op === 'create' && a.delta && a.lo === 3_500_001 && a.hi === 3_510_000).length === 2, 'busy tail: the new rows still go out as a delta (#20)');
  r = planTableRanges({ maxRowid: 3_510_000, rangeRows: rr, nowMs: 25 * H, live: live(st), busy: new Set([3]) });
  ok(r.actions.some((a) => a.op === 'retire' && a.seedId === 3), 'busy: re-cut after maxBusyDeferMs anyway');
}

// 13. DELTA SEGMENT (#20 option B): new rows past the tail go out as a small open delta pair every ~30 min.
{
  const M = 60_000, rr = 2_000_000;
  const base = () => makeState([
    { id: 1, flavor: 'data', range_lo: 1, max_rowid: 2_000_000, range_closed: 1, byte_size: 1e9, row_count: 2e6 },
    { id: 2, flavor: 'ids', range_lo: 1, max_rowid: 2_000_000, range_closed: 1 },
    { id: 3, flavor: 'data', range_lo: 2_000_001, max_rowid: 2_100_000, range_closed: 0, created_ms: 0 },
    { id: 4, flavor: 'ids', range_lo: 2_000_001, max_rowid: 2_100_000, range_closed: 0, created_ms: 0 },
  ]);
  const deltas = (r) => r.actions.filter((a) => a.op === 'create' && a.delta);
  let st = base();
  ok(deltas(planTableRanges({ maxRowid: 2_100_500, rangeRows: rr, nowMs: 20 * M, live: live(st) })).length === 0, 'delta: not before deltaIntervalMs since the tail cut');
  ok(deltas(planTableRanges({ maxRowid: 2_100_000, rangeRows: rr, nowMs: 40 * M, live: live(st) })).length === 0, 'delta: not without new rows');
  ok(deltas(planTableRanges({ maxRowid: 2_100_005, rangeRows: rr, nowMs: 40 * M, live: live(st) })).length === 2, 'delta: a slow table\'s 5 new rows go out once the cut is deltaIntervalMs old');
  let r = planTableRanges({ maxRowid: 2_100_500, rangeRows: rr, nowMs: 40 * M, live: live(st) });
  ok(deltas(r).length === 2 && deltas(r).every((a) => a.lo === 2_100_001 && a.hi === 2_100_500 && !a.closed), 'delta: first cut [tailHi+1..max], both flavors, open');
  ok(!r.actions.some((a) => a.op === 'retire'), 'delta: the tail is kept as is');
  apply(st, r.actions, 40 * M); checkInvariants(st, 2_100_500, 'delta-1');
  const [di, dd] = live(st).filter((s) => s.range_lo === 2_100_001).sort((a, b) => a.flavor < b.flavor ? 1 : -1);
  ok(planTableRanges({ maxRowid: 2_100_500, rangeRows: rr, nowMs: 41 * M, live: live(st) }).actions.length === 0, 'delta: re-plan right after is a no-op');
  ok(planTableRanges({ maxRowid: 2_101_000, rangeRows: rr, nowMs: 60 * M, live: live(st) }).actions.length === 0, 'delta: no re-cut within deltaIntervalMs of the last delta');
  r = planTableRanges({ maxRowid: 2_101_000, rangeRows: rr, nowMs: 71 * M, live: live(st) });
  ok(r.actions.filter((a) => a.op === 'retire').map((a) => a.seedId).sort().join() === [di.id, dd.id].sort().join(), 'delta re-cut retires only the old delta pair');
  ok(deltas(r).length === 2 && deltas(r).every((a) => a.lo === 2_100_001 && a.hi === 2_101_000), 'delta re-cut covers [tailHi+1..max] (cost O(rows since the tail))');
  ok(planTableRanges({ maxRowid: 2_101_000, rangeRows: rr, nowMs: 71 * M, live: live(st), busy: new Set([dd.id]) }).actions.length === 0, 'delta: busy delta re-cut deferred');
  ok(deltas(planTableRanges({ maxRowid: 2_101_000, rangeRows: rr, nowMs: 40 * M + 2 * H + M, live: live(st), busy: new Set([dd.id]) })).length === 2, 'delta: busy delta re-cut after deltaMaxBusyDeferMs anyway');
  ok(planTableRanges({ maxRowid: 2_101_000, rangeRows: rr, nowMs: 71 * M, live: live(st), activating: new Set([dd.id]) }).actions.length === 0, 'delta: nothing while the delta builds');
  // tail re-cut (R1b at 6 h) folds the delta in: both pairs retired, one new tail over everything
  r = planTableRanges({ maxRowid: 2_105_000, rangeRows: rr, nowMs: 7 * H, live: live(st) });
  ok(r.actions.filter((a) => a.op === 'retire').length === 4 && deltas(r).length === 0
     && r.actions.filter((a) => a.op === 'create' && a.lo === 2_000_001 && a.hi === 2_105_000).length === 2, 'tail re-cut folds the delta into the new tail');
  apply(st, r.actions, 7 * H); checkInvariants(st, 2_105_000, 'delta-fold');
  // a full tail closes; the delta goes with it, a new tail starts past the closed range
  st = base(); apply(st, planTableRanges({ maxRowid: 2_100_500, rangeRows: rr, nowMs: 40 * M, live: live(st) }).actions, 40 * M);
  r = planTableRanges({ maxRowid: 2_100_500, rangeRows: 100_000, nowMs: 41 * M, live: live(st) });
  ok(r.actions.some((a) => a.op === 'close') && r.actions.filter((a) => a.op === 'retire').length === 2
     && r.actions.filter((a) => a.op === 'create' && a.lo === 2_100_001 && a.hi === 2_100_500 && !a.delta).length === 2, 'tail close retires the delta; a new tail takes its rows');
  apply(st, r.actions, 41 * M); checkInvariants(st, 2_100_500, 'delta-close');
  // a half delta (one flavor lost) is retired and re-cut as a pair
  st = base(); apply(st, planTableRanges({ maxRowid: 2_100_500, rangeRows: rr, nowMs: 40 * M, live: live(st) }).actions, 40 * M);
  const lost = live(st).find((s) => s.range_lo === 2_100_001 && s.flavor === 'ids'); lost.retired_at = 1;
  r = planTableRanges({ maxRowid: 2_100_500, rangeRows: rr, nowMs: 41 * M, live: live(st) });
  ok(r.actions.filter((a) => a.op === 'retire').length === 1 && deltas(r).length === 2, 'half delta: retired and re-cut as a pair');
  // isDeltaSeed tells a delta from a tail by position
  st = base(); apply(st, planTableRanges({ maxRowid: 2_100_500, rangeRows: rr, nowMs: 40 * M, live: live(st) }).actions, 40 * M);
  const L = live(st);
  ok(L.filter((s) => isDeltaSeed(s, L)).length === 2 && L.filter((s) => isDeltaSeed(s, L)).every((s) => s.range_lo === 2_100_001), 'isDeltaSeed: the two delta seeds, not the tail or closed');
  // a day of growth stepped every 5 min: invariants hold and no row past the tail waits more than ~35 min for a cut
  st = base(); let mx = 2_100_000, worst = 0;
  for (let t = 0; t <= 24 * H; t += 5 * M) {
    mx += 150;
    const rp = planTableRanges({ maxRowid: mx, rangeRows: rr, nowMs: t, live: live(st) });
    apply(st, rp.actions, t); checkInvariants(st, mx, `day@${t / M}m`);
    const covered = Math.max(...live(st).filter((s) => s.range_lo != null && s.flavor === 'data').map((s) => s.max_rowid));
    if (covered < mx) worst = Math.max(worst, t - (st.lastFull ?? 0)); else st.lastFull = t;
  }
  ok(worst <= 35 * M, `day: rows wait at most ~35 min for a seed (worst ${worst / M} min)`);
}


// ---- LEGACY DELTA PAIR (#20/6): an unchunked table's new rows travel as a small open delta, not a whole re-seed ----
{
  const M = 60_000;
  // riding-like: whole ids cut at 590,000, whole data at 593,169 (they re-cut independently), both 6 h old.
  const base = () => makeState([
    { id: 1, flavor: 'ids', range_lo: null, max_rowid: 590_000, row_count: 590_000, byte_size: 3e6, created_ms: 0 },
    { id: 2, flavor: 'data', range_lo: null, max_rowid: 593_169, row_count: 593_169, byte_size: 6e8, created_ms: 0 },
  ]);
  const plan = (st, mx, t, extra = {}) => planLegacyDelta({ maxRowid: mx, nowMs: t, live: live(st), ...extra });
  const creates = (r) => r.actions.filter((a) => a.op === 'create');
  let st = base();
  ok(creates(plan(st, 590_000, 40 * M)).length === 0, 'legacy delta: no rows past the cut → nothing');
  ok(creates(plan(st, 590_005, 40 * M)).length === 2, 'legacy delta: 5 rows past the cut, cut deltaIntervalMs old → a delta pair');
  ok(creates(plan(st, 600_000, 10 * M)).length === 0, 'legacy delta: whole seeds < deltaIntervalMs old → nothing');
  let r = plan(st, 600_000, 40 * M);
  ok(creates(r).length === 2 && creates(r).every((a) => a.lo === 590_001 && a.hi === 600_000 && a.delta && !a.closed),
    'legacy delta: one open pair over [min(whole ids, data hi)+1 .. MAX(rowid)]');
  apply(st, r.actions, 40 * M);
  let L = live(st);
  ok(L.filter((s) => isLegacyDelta(s, L)).length === 2 && L.filter((s) => isDeltaSeed(s, L)).length === 2, 'isLegacyDelta / isDeltaSeed: both delta seeds');
  ok(!L.some((s) => s.range_lo == null && isDeltaSeed(s, L)), 'a whole-table seed is never a delta');
  // the planner keeps the table legacy: the delta is not chunking
  ok(planTableRanges({ maxRowid: 600_000, nowMs: 41 * M, live: L }).mode === 'legacy', 'planTableRanges: a legacy delta does not make the table chunked');
  // too soon to re-cut; then a re-cut after another interval with >= deltaMinRows new
  ok(plan(st, 600_500, 60 * M).actions.length === 0, 'legacy delta: re-cut waits deltaIntervalMs');
  r = plan(st, 600_500, 71 * M);
  ok(r.actions.filter((a) => a.op === 'retire').length === 2 && creates(r).length === 2 && creates(r)[0].lo === 590_001 && creates(r)[0].hi === 600_500,
    'legacy delta: re-cut retires the old pair and cuts [lo .. new MAX(rowid)]');
  apply(st, r.actions, 71 * M);
  // a peer downloading it defers the re-cut (up to deltaMaxBusyDeferMs)
  const busyIds = new Set(live(st).filter((s) => s.range_lo != null).map((s) => s.id));
  r = plan(st, 601_000, 102 * M, { busy: busyIds });
  ok(creates(r).length === 0 && r.notes.some((n) => /deferred/.test(n)), 'legacy delta: busy pair is not re-cut');
  r = plan(st, 601_000, 71 * M + 2 * H + M, { busy: busyIds });
  ok(creates(r).length === 2, 'legacy delta: busy deferral ends after deltaMaxBusyDeferMs');
  // whole ids re-cut (new seed, max_rowid not pinned yet): hold; once pinned, the stale pair is retired and re-cut from the new lo
  st = base(); apply(st, plan(st, 600_000, 40 * M).actions, 40 * M);
  st.seeds.find((s) => s.id === 1).retired_at = 50 * M;
  st.seeds.push({ id: 50, flavor: 'ids', range_lo: null, max_rowid: null, created_ms: 50 * M, retired_at: null });
  ok(plan(st, 601_000, 90 * M).actions.length === 0, 'legacy delta: a whole seed without max_rowid → wait');
  L = live(st); ok(L.filter((s) => isLegacyDelta(s, L)).length === 2, 'the old pair stays a delta (served) meanwhile');
  st.seeds.find((s) => s.id === 50).max_rowid = 601_000;
  r = plan(st, 601_400, 120 * M);
  ok(r.actions.filter((a) => a.op === 'retire').length === 2 && creates(r).every((a) => a.lo === 593_170 && a.hi === 601_400),
    'legacy delta: after a whole re-cut the stale pair retires; the new pair starts at min(new hi)+1');
  // ...but not when no row is past the new cut: the stale pair only retires
  r = plan(st, 593_169, 120 * M);
  ok(r.actions.filter((a) => a.op === 'retire').length === 2 && creates(r).length === 0, 'legacy delta: stale pair retired, nothing new to cut');
  // a half pair is retired and re-cut whole
  st = base(); apply(st, plan(st, 600_000, 40 * M).actions, 40 * M);
  live(st).find((s) => s.range_lo != null && s.flavor === 'ids').retired_at = 1;
  r = plan(st, 600_400, 41 * M);
  ok(r.actions.filter((a) => a.op === 'retire').length === 1 && creates(r).length === 2, 'legacy delta: half pair retired and re-cut as a pair');
  // a chunked table (closed range present) is not this planner's business
  const ch = makeState([{ id: 1, flavor: 'data', range_lo: 1, range_closed: 1, max_rowid: 1000 }, { id: 2, flavor: 'data', range_lo: 1001, max_rowid: 1500 }]);
  ok(plan(ch, 5000, 10 * H).actions.length === 0 && !isLegacyDelta(live(ch)[1], live(ch)), 'legacy delta: chunked table → no actions, its tail is not a legacy delta');
  // no whole pair at all (e.g. ids never seeded): stray open ranges are retired, nothing cut
  const lone = makeState([{ id: 1, flavor: 'data', range_lo: null, max_rowid: 100, created_ms: 0 }, { id: 2, flavor: 'data', range_lo: 101, max_rowid: 400, created_ms: 0 }]);
  r = plan(lone, 1000, 10 * H);
  ok(r.actions.length === 1 && r.actions[0].op === 'retire' && creates(r).length === 0, 'legacy delta: no whole ids seed → retire the stray, cut nothing');
  // renumbered rowids: everything open retires
  st = base(); apply(st, plan(st, 600_000, 40 * M).actions, 40 * M);
  r = plan(st, 100, 80 * M);
  ok(r.actions.length === 2 && r.actions.every((a) => a.op === 'retire'), 'legacy delta: MAX(rowid) below the whole seed → retire the pair');
  // activating seed: hands off
  ok(plan(st, 610_000, 80 * M, { activating: new Set([1]) }).actions.length === 0, 'legacy delta: a whole seed building → no actions');
  // adoption (table grew past chunkMinBytes) retires the legacy delta and adopts the whole seeds
  st = base(); apply(st, plan(st, 600_000, 40 * M).actions, 40 * M);
  live(st).find((s) => s.id === 2).byte_size = 3e9;
  live(st).find((s) => s.id === 1).max_rowid = 593_169;
  r = planTableRanges({ maxRowid: 600_000, nowMs: 50 * M, live: live(st) });
  ok(r.mode === 'chunked' && r.actions.filter((a) => a.op === 'retire' && /adoption/.test(a.why)).length === 2
    && r.actions.some((a) => a.op === 'adopt' && a.seedId === 2), 'adoption retires the legacy delta pair');
  apply(st, r.actions, 50 * M); checkInvariants(st, 600_000, 'legacy-adopt');
  // a day of riding-like growth stepped every 5 min with a whole re-seed every 6 h: rows wait <= ~35 min for some seed
  st = base(); let mx = 593_169, worst = 0, lastFull = 0;
  for (let t = 0; t <= 24 * H; t += 5 * M) {
    mx += 15;
    if (t > 0 && t % (6 * H) === 0) {   // autoReseedCheck re-cuts both whole seeds
      for (const s of live(st).filter((x) => x.range_lo == null)) s.retired_at = t;
      st.seeds.push({ id: st.nextId++, flavor: 'ids', range_lo: null, max_rowid: mx, created_ms: t, retired_at: null },
        { id: st.nextId++, flavor: 'data', range_lo: null, max_rowid: mx, created_ms: t, retired_at: null });
    }
    apply(st, plan(st, mx, t).actions, t);
    const Ls = live(st);
    const covered = Math.max(...Ls.filter((s) => s.flavor === 'data').map((s) => s.max_rowid));
    const deltas = Ls.filter((s) => isLegacyDelta(s, Ls));
    if (deltas.length && deltas.length !== 2) { ok(false, `day: delta count ${deltas.length} @${t / M}m`); break; }
    if (covered >= mx - 15 * 14) lastFull = t; else worst = Math.max(worst, t - lastFull);   // within deltaMinRows
  }
  ok(worst <= 35 * M, `legacy day: rows past deltaMinRows wait at most ~35 min (worst ${worst / M} min)`);
}

// 15. DELTA FOLD BY SIZE (#20, 11-28): with a live delta the tail re-cuts on the delta's size, not every 6 h (R1b).
{
  const M = 60_000;
  // fold rows = sqrt(2 G T / 48), G per day estimated over the age: due once rows x hours >= T
  ok(deltaFoldRows(10_000, 10 * H, 100_000) === 10_000, 'fold: 10k rows over 10 h on a 100k tail -> 10k (rows x h = T)');
  ok(deltaFoldRows(10, 10 * H, 100_000) === RANGE_DEFAULTS.minRows, 'fold: never below minRows');
  ok(deltaFoldRows(5, 1, 100_000) >= RANGE_DEFAULTS.minRows, 'fold: age below deltaIntervalMs does not blow up the rate');
  ok(deltaCarriesNewRows(500, 0, 500, 10 * H) && deltaCarriesNewRows(500, 9 * H, 900, 10 * H) && !deltaCarriesNewRows(500, 0, 900, 7 * H),
     'carries: nothing past it, or younger than maxTailStaleMs');
  const base = () => makeState([
    { id: 1, flavor: 'data', range_lo: 1, max_rowid: 2_000_000, range_closed: 1, byte_size: 1e9, row_count: 2e6 },
    { id: 2, flavor: 'ids', range_lo: 1, max_rowid: 2_000_000, range_closed: 1 },
    { id: 3, flavor: 'data', range_lo: 2_000_001, max_rowid: 2_100_000, range_closed: 0, created_ms: 0 },
    { id: 4, flavor: 'ids', range_lo: 2_000_001, max_rowid: 2_100_000, range_closed: 0, created_ms: 0 },
    { id: 5, flavor: 'data', range_lo: 2_100_001, max_rowid: 2_105_000, range_closed: 0, created_ms: 6.5 * H },
    { id: 6, flavor: 'ids', range_lo: 2_100_001, max_rowid: 2_105_000, range_closed: 0, created_ms: 6.5 * H },
  ]);
  const tailCut = (r) => r.actions.some((a) => a.op === 'create' && !a.delta && a.lo === 2_000_001);
  let st = base();
  let r = planTableRanges({ maxRowid: 2_105_000, rangeRows: 2_000_000, nowMs: 7 * H, live: live(st) });
  ok(!tailCut(r) && !r.actions.some((a) => a.op === 'retire'), 'fold: live delta, 5k rows x 7 h < 100k tail -> no R1b re-cut at 6 h');
  r = planTableRanges({ maxRowid: 2_105_100, rangeRows: 2_000_000, nowMs: 7 * H, live: live(st) });
  ok(!tailCut(r) && r.actions.filter((a) => a.op === 'create' && a.delta).length === 2, '... the delta re-cuts instead (O(rows since the tail))');
  r = planTableRanges({ maxRowid: 2_115_000, rangeRows: 2_000_000, nowMs: 7 * H, live: live(st) });
  ok(tailCut(r) && r.actions.filter((a) => a.op === 'retire').length === 4, 'fold: 15k rows x 7 h >= 100k -> tail re-cut folds the delta');
  apply(st, r.actions, 7 * H); checkInvariants(st, 2_115_000, 'fold');
  st = base();
  r = planTableRanges({ maxRowid: 2_115_000, rangeRows: 2_000_000, nowMs: 7 * H, live: live(st), busy: new Set([3]) });
  ok(!tailCut(r), 'fold: a tail a peer is downloading is still deferred');
  // a stale delta (stopped re-cutting) gives R1b back
  st = base(); for (const s of live(st)) if (s.id >= 5) s.created_ms = 0;
  r = planTableRanges({ maxRowid: 2_106_000, rangeRows: 2_000_000, nowMs: 7 * H, live: live(st) });
  ok(tailCut(r), 'fold: a delta older than maxTailStaleMs with rows past it -> R1b as before');
  // a day of realestate-like growth (1.04M-row tail, ~110k rows/day), planned every 5 min
  st = makeState([
    { id: 1, flavor: 'data', range_lo: 1, max_rowid: 2_000_000, range_closed: 1, byte_size: 1e9, row_count: 2e6 },
    { id: 2, flavor: 'ids', range_lo: 1, max_rowid: 2_000_000, range_closed: 1 },
    { id: 3, flavor: 'data', range_lo: 2_000_001, max_rowid: 3_040_000, range_closed: 0, created_ms: 0 },
    { id: 4, flavor: 'ids', range_lo: 2_000_001, max_rowid: 3_040_000, range_closed: 0, created_ms: 0 },
  ]);
  let mx = 3_040_000, tailCuts = 0, worst = 0, lastCovered = 0, streamed = 0;
  for (let t = 5 * M; t <= 24 * H; t += 5 * M) {
    mx += 382;
    r = planTableRanges({ maxRowid: mx, rangeRows: 2_000_000, nowMs: t, live: live(st) });
    for (const a of r.actions) if (a.op === 'create' && a.flavor === 'data') { streamed += a.hi - a.lo + 1; if (!a.delta) tailCuts++; }
    apply(st, r.actions, t); checkInvariants(st, mx, `fold-day@${t / M}m`);
    const covered = Math.max(...live(st).filter((s) => s.flavor === 'data').map((s) => s.max_rowid));
    if (covered >= mx - 382 * 7) lastCovered = t; else worst = Math.max(worst, t - lastCovered);
  }
  ok(tailCuts >= 1 && tailCuts <= 2, `fold day: 1-2 tail re-cuts a day instead of 4 (got ${tailCuts})`);
  ok(worst <= 35 * M, `fold day: new rows still reach a seed within ~35 min (worst ${worst / M} min)`);
  ok(streamed < 4 * 1_040_000, `fold day: fewer rows streamed than 4 whole-tail re-cuts (${streamed.toLocaleString()})`);
}

// 12. FOLD ONLY WHAT THE DELTA CARRIES (2026-12-06, board #7732). dev-b 12-04: the delta was last cut at 22:41Z (a quiet
// night), 40 rows came at 04:5x, the tail was 6 h old -> R1b re-cut the tail to MAX(rowid) and those 40 rows were only ever
// in a 1.23M-row tail seed. Now the tail ends at the delta's hi and the 40 rows start the next delta in the same plan.
{
  const M = 60_000;
  const tailLo = 877_515, tHi = 2_096_328, dHi = 2_108_369;
  const st = makeState([
    { id: 1, flavor: 'data', range_lo: 1, max_rowid: tailLo - 1, range_closed: 1, byte_size: 1.5e8, row_count: tailLo - 1 },
    { id: 2, flavor: 'ids', range_lo: 1, max_rowid: tailLo - 1, range_closed: 1 },
    { id: 3, flavor: 'data', range_lo: tailLo, max_rowid: tHi, range_closed: 0, created_ms: 0, byte_size: 2e8, row_count: tHi - tailLo + 1 },
    { id: 4, flavor: 'ids', range_lo: tailLo, max_rowid: tHi, range_closed: 0, created_ms: 0 },
    { id: 5, flavor: 'data', range_lo: tHi + 1, max_rowid: dHi, range_closed: 0, created_ms: 4 * H },
    { id: 6, flavor: 'ids', range_lo: tHi + 1, max_rowid: dHi, range_closed: 0, created_ms: 4 * H },
  ]);
  const now = 4 * H + 6 * H + 16 * M;   // delta 6 h 16 min old: stale by age
  let r = planTableRanges({ maxRowid: dHi + 40, rangeRows: 2_000_000, nowMs: now, live: live(st) });
  const tails = r.actions.filter((a) => a.op === 'create' && !a.delta && a.lo === tailLo);
  const dls = r.actions.filter((a) => a.op === 'create' && a.delta);
  ok(tails.length === 2 && tails.every((a) => a.hi === dHi), 'fold 12-04: the re-cut tail ends at the delta\'s hi, not MAX(rowid)');
  ok(dls.length === 2 && dls.every((a) => a.lo === dHi + 1 && a.hi === dHi + 40), 'fold 12-04: the 40 new rows start the next delta at once');
  apply(st, r.actions, now); checkInvariants(st, dHi + 40, 'fold-12-04');
  // a delta that stopped re-cutting (failing builds): >= minRows piled up past it -> the old fold-everything (R1b) stays
  const st2 = makeState(st.seeds.filter(() => false).concat([
    { id: 1, flavor: 'data', range_lo: 1, max_rowid: tailLo - 1, range_closed: 1, byte_size: 1.5e8, row_count: tailLo - 1 },
    { id: 2, flavor: 'ids', range_lo: 1, max_rowid: tailLo - 1, range_closed: 1 },
    { id: 3, flavor: 'data', range_lo: tailLo, max_rowid: tHi, range_closed: 0, created_ms: 0, byte_size: 2e8, row_count: tHi - tailLo + 1 },
    { id: 4, flavor: 'ids', range_lo: tailLo, max_rowid: tHi, range_closed: 0, created_ms: 0 },
    { id: 5, flavor: 'data', range_lo: tHi + 1, max_rowid: dHi, range_closed: 0, created_ms: 0 },
    { id: 6, flavor: 'ids', range_lo: tHi + 1, max_rowid: dHi, range_closed: 0, created_ms: 0 },
  ]));
  r = planTableRanges({ maxRowid: dHi + 5_000, rangeRows: 2_000_000, nowMs: 7 * H, live: live(st2) });
  ok(r.actions.filter((a) => a.op === 'create' && !a.delta && a.lo === tailLo && a.hi === dHi + 5_000).length === 2
     && !r.actions.some((a) => a.op === 'create' && a.delta), 'fold: a stuck delta with 5k rows piled past it still folds everything (R1b)');
  // a slow day (a few rows an hour, quiet nights): no tail re-cut ever carries a row no small seed offered first
  const st3 = makeState([
    { id: 1, flavor: 'data', range_lo: 1, max_rowid: tailLo - 1, range_closed: 1, byte_size: 1.5e8, row_count: tailLo - 1 },
    { id: 2, flavor: 'ids', range_lo: 1, max_rowid: tailLo - 1, range_closed: 1 },
    { id: 3, flavor: 'data', range_lo: tailLo, max_rowid: tHi, range_closed: 0, created_ms: 0, byte_size: 2e8, row_count: tHi - tailLo + 1 },
    { id: 4, flavor: 'ids', range_lo: tailLo, max_rowid: tHi, range_closed: 0, created_ms: 0 },
  ]);
  let mx = tHi + 12_000, offered = tHi, bad = 0, cuts = 0;
  for (let t = 5 * M; t <= 48 * H; t += 5 * M) {
    const hour = (t / H) % 24;
    if (hour < 22 && hour >= 5) mx += 40; else if (Math.round(t / M) % 360 === 0) mx += 40;   // a burst once in the quiet night
    r = planTableRanges({ maxRowid: mx, rangeRows: 2_000_000, nowMs: t, live: live(st3) });
    for (const a of r.actions) if (a.op === 'create' && a.flavor === 'data') {
      if (a.delta) offered = Math.max(offered, a.hi);
      else { cuts++; if (a.hi > offered) bad++; }
    }
    apply(st3, r.actions, t); checkInvariants(st3, mx, `slow-day@${t / M}m`);
  }
  ok(cuts >= 1 && bad === 0, `slow 2 days: ${cuts} tail re-cut(s), none carrying rows no delta offered first (bad ${bad})`);
}

console.log(`${fails ? 'FAILED' : 'ok'}: ${passes} passed, ${fails} failed`);
process.exit(fails ? 1 : 0);
