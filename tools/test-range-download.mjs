#!/usr/bin/env node
// Unit tests for src/shared/range-download.js — the downloader's closed-range selection (docs/P2P-RANGE-SEEDS.md CL-7).
//   node tools/test-range-download.mjs
import { selectRangeDownloads, rangeDiff, tableDiff, conflictKeepsOneRowPerKey, RANGE_DL_DEFAULTS } from '../src/shared/range-download.js';

let pass = 0, fail = 0;
const eq = (name, got, want) => {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) pass++; else { fail++; console.log(`FAIL ${name}\n  got  ${g}\n  want ${w}`); }
};

const NOW = 10_000_000;
const cfgAll = () => ({ enabled: true, flavors: ['ids', 'data'] });
const R = (id, flavor, lo, hi, ih, pair, hot = true, table = 't') =>
  ({ id, table, flavor, lo, hi, rows: hi - lo + 1, infohash: ih, pairInfohash: pair, magnet: hot ? `magnet:${ih}` : null, cold: !hot });
const run = (over) => selectRangeDownloads({
  peers: [], rangeDone: new Map(), pairAnalysis: new Map(), tableCfg: cfgAll, nowMs: NOW, ...over,
});
const ids = (r) => r.candidates.map((c) => c.seed.id);

// 1. newest range first; data waits for its own ids analysis, then goes before pending ids
{
  const peers = [{ peerId: 'A', rangeSeeds: [
    R(1, 'ids', 1, 100, 'i1', 'd1'), R(2, 'data', 1, 100, 'd1', 'i1'),
    R(3, 'ids', 101, 200, 'i2', 'd2'), R(4, 'data', 101, 200, 'd2', 'i2'),
  ] }];
  eq('ids first, newest first, data gated', ids(run({ peers })), [3, 1]);
  const pairAnalysis = new Map([['i1', { diff: 5 }], ['i2', { diff: 0 }]]);
  // i1/i2 analysed → ids not re-picked; d1 (diff 5) becomes a candidate; d2 (diff 0) does not
  eq('data gated on OWN pair', ids(run({ peers, pairAnalysis })), [2]);
  // an unlocked data range goes ahead of a not-yet-analysed ids range (its pull lands rows + the verdict)
  const more = [{ peerId: 'A', rangeSeeds: [...peers[0].rangeSeeds, R(5, 'ids', 201, 300, 'i3', 'd3')] }];
  eq('unlocked data before pending ids', ids(run({ peers: more, pairAnalysis })), [2, 5]);
}

// 1b. a re-cut data range (new infohash) whose ids pair is done but not analysed re-opens that ids range; nothing-new does not
{
  const peers = [{ peerId: 'A', rangeSeeds: [R(1, 'ids', 1, 100, 'i1', 'd2'), R(2, 'data', 1, 100, 'd2', 'i1')] }];
  const rangeDone = new Map([['i1', { verdict: 'ingested' }], ['d1', { verdict: 'ingested' }]]);
  eq('re-cut data: done ids pair pulled again', ids(run({ peers, rangeDone })), [1]);
  eq('re-cut data: once analysed, data goes', ids(run({ peers, rangeDone, pairAnalysis: new Map([['i1', { diff: 9 }]]) })), [2]);
  const nn = new Map([['i1', { verdict: 'nothing-new' }]]);
  eq('re-cut data: nothing-new pair stays closed', ids(run({ peers, rangeDone: nn, pairSettledNothingNew: (ih) => nn.get(ih)?.verdict === 'nothing-new' })), []);
  const both = new Map([['i1', { verdict: 'ingested' }], ['d2', { verdict: 'ingested' }]]);
  eq('data done too: ids stays closed', ids(run({ peers, rangeDone: both })), []);
}

// 1a. a data range whose ids pair has a final 'nothing-new' verdict is not pulled and not reported as waiting
{
  const peers = [{ peerId: 'A', rangeSeeds: [R(1, 'ids', 1, 100, 'i1', 'd1'), R(2, 'data', 1, 100, 'd1', 'i1')] }];
  const rangeDone = new Map([['i1', { verdict: 'nothing-new' }]]);
  const r = run({ peers, rangeDone, pairSettledNothingNew: (ih) => rangeDone.get(ih)?.verdict === 'nothing-new' });
  eq('pair settled nothing-new: no candidate', ids(r), []);
  eq('pair settled nothing-new: no wait', r.skipped.length, 0);
  // a pair that is only being analysed (in rangeDone as staged, no verdict) still holds the data range back
  const staged = { has: (ih) => ih === 'i1' };
  eq('pair staged: data still waits', run({ peers, rangeDone: staged }).skipped.map((w) => w.reason), ['ids-pair-unanalysed']);
}

// 1b. smaller ranges before bigger ones (the big lane serializes them); equal sizes keep newest first
{
  const peers = [{ peerId: 'A', rangeSeeds: [
    R(1, 'ids', 1, 11000, 'b1', 'bd1'), R(2, 'ids', 1, 300, 's1', 'sd1'), R(3, 'ids', 1, 2000, 'm1', 'md1'),
  ] }];
  eq('smallest range first', ids(run({ peers })), [2, 3, 1]);
}

// 2. rangeDone skips both flavors; same infohash from two peers is one candidate
{
  const peers = [
    { peerId: 'A', rangeSeeds: [R(1, 'ids', 1, 100, 'i1', 'd1'), R(5, 'ids', 101, 200, 'i2', 'd2')] },
    { peerId: 'B', rangeSeeds: [R(9, 'ids', 1, 100, 'i1', 'd1')] },
  ];
  const r = run({ peers, rangeDone: new Map([['i2', {}]]) });
  eq('done skipped + cross-peer dedup', r.candidates.map((c) => `${c.peerId}:${c.seed.id}`), ['A:1']);
  eq('dlKey shape', r.candidates[0].dlKey, 'A:1');
  eq('range flag', r.candidates[0].range, true);
}

// 3. a pair analysis from ANOTHER range of the same table never unlocks a data range
{
  const peers = [{ peerId: 'A', rangeSeeds: [R(2, 'data', 1, 100, 'd1', 'i1')] }];
  eq('other pair does not unlock', ids(run({ peers, pairAnalysis: new Map([['iX', { diff: 999 }]]) })), []);
  eq('missing pairInfohash never pulls data', ids(run({ peers: [{ peerId: 'A', rangeSeeds: [R(2, 'data', 1, 100, 'd1', null)] }],
    pairAnalysis: new Map([['i1', { diff: 9 }]]) })), []);
}

// 4. cold ranges go to warm (ids now, data only once its pair says so); not downloadable
{
  const peers = [{ peerId: 'A', rangeSeeds: [R(1, 'ids', 1, 100, 'i1', 'd1', false), R(2, 'data', 1, 100, 'd1', 'i1', false)] }];
  let r = run({ peers });
  eq('cold ids → warm', r.warm.map((w) => w.seed.id), [1]);
  eq('cold → no candidate', ids(r), []);
  r = run({ peers, pairAnalysis: new Map([['i1', { diff: 3 }]]) });
  eq('cold data warmed once pair is positive', r.warm.map((w) => w.seed.id), [2]);
  // never-built cold range: no infohash yet → still warmable, keyed by peer:seed
  r = run({ peers: [{ peerId: 'A', rangeSeeds: [R(7, 'ids', 1, 100, null, null, false)] }] });
  eq('cold w/o infohash → warm', r.warm.map((w) => w.seed.id), [7]);
}

// 5. retry throttle and in-flight table:flavor
{
  const peers = [{ peerId: 'A', rangeSeeds: [R(1, 'ids', 1, 100, 'i1', 'd1'), R(3, 'ids', 101, 200, 'i2', 'd2')] }];
  const attempted = new Map([['i2', NOW - 1000]]);
  eq('recent attempt throttled', ids(run({ peers, attempted })), [1]);
  attempted.set('i2', NOW - RANGE_DL_DEFAULTS.retryMs - 1);
  eq('old attempt retried', ids(run({ peers, attempted })), [3, 1]);
  eq('in-flight table:flavor waits', ids(run({ peers, inFlightTF: new Set(['t:ids']) })), []);
  eq('in-flight other flavor ok', ids(run({ peers, inFlightTF: new Set(['t:data']) })), [3, 1]);
  const warmAttempted = new Map([['A:7', NOW - 5]]);
  eq('warm request throttled too', run({ peers: [{ peerId: 'A', rangeSeeds: [R(7, 'ids', 1, 9, null, null, false)] }],
    warmAsked: warmAttempted }).warm.length, 0);
  // the download right after a warm-up is NOT throttled by the warm request (separate clocks)
  eq('warm ask does not throttle the download', ids(run({ peers: [{ peerId: 'A', rangeSeeds: [R(7, 'ids', 1, 9, 'i7', 'd7')] }],
    warmAsked: new Map([['i7', NOW - 5]]) })), [7]);
}

// 6. per-table config
{
  const peers = [{ peerId: 'A', rangeSeeds: [R(1, 'ids', 1, 100, 'i1', 'd1', true, 'off'), R(3, 'ids', 1, 100, 'i3', 'd3', true, 'on')] }];
  const tableCfg = (t) => (t === 'off' ? { enabled: false, flavors: ['ids', 'data'] } : { enabled: true, flavors: ['ids'] });
  eq('disabled table skipped', ids(run({ peers, tableCfg })), [3]);
  eq('flavor not allowed', ids(run({ peers: [{ peerId: 'A', rangeSeeds: [R(4, 'data', 1, 9, 'd', 'i', true, 'on')] }],
    tableCfg, pairAnalysis: new Map([['i', { diff: 9 }]]) })), []);
}

// 6b. a resumable range (pieces kept) retries on the short clock; others keep the long one (#41)
{
  const peers = [{ peerId: 'A', rangeSeeds: [R(2, 'ids', 101, 200, 'i2', 'd2', true)] }];
  const attempted = new Map([['i2', NOW - RANGE_DL_DEFAULTS.resumeRetryMs - 1]]);
  eq('non-resumable: still throttled after 90 s', ids(run({ peers, attempted })), []);
  eq('resumable: retried after 90 s', ids(run({ peers, attempted, resumable: new Set(['i2']) })), [2]);
  attempted.set('i2', NOW - 1000);
  eq('resumable: not retried within 90 s', ids(run({ peers, attempted, resumable: new Set(['i2']) })), []);
}

// 7. rangeDiff
// DELTA (#20): an open delta pair advertised in rangeSeeds[] (delta: true) is selected like any hot range, so an engine
// that predates deltas pulls it too; its data waits on its own ids pair, and the small delta goes before a big range.
{
  const D = (id, fl, ih, pair) => ({ ...R(id, fl, 2_100_001, 2_100_500, ih, pair), delta: true });
  const peers = [{ peerId: 'A', rangeSeeds: [R(1, 'ids', 1, 2_000_000, 'bi', 'bd'), D(7, 'ids', 'di', 'dd'), D(8, 'data', 'dd', 'di')] }];
  eq('delta ids picked, smallest first', ids(run({ peers })), [7, 1]);
  eq('delta data after its own ids analysis', ids(run({ peers, pairAnalysis: new Map([['di', { diff: 500 }]]) })), [8, 1]);
}

eq('rangeDiff', rangeDiff({ tables: { t: { newTokenCount: 2, newerCount: 3, olderCount: 9 } } }), 5);
eq('rangeDiff empty', rangeDiff({}), null);

// 8. ONE ROW PER KEY (2026-11-14): newer rows a DO-NOTHING ingest can't apply don't count as diff
eq('one-row-per-key: images', conflictKeepsOneRowPerKey('(shortcode, img_idx)', 'seen_at'), true);
eq('row-per-sighting: reactions', conflictKeepsOneRowPerKey('(id, feedback_target_id, seen_at)', 'seen_at'), false);
eq('quoted cols', conflictKeepsOneRowPerKey('("token", "seen_at")'), false);
eq('no conflict', conflictKeepsOneRowPerKey(''), false);
eq('tableDiff ignores unappliable newer', tableDiff({ newTokenCount: 0, newerCount: 4211, newerIngestableCount: 0 }), 0);
eq('tableDiff keeps ingestable newer', tableDiff({ newTokenCount: 2, newerCount: 3, newerIngestableCount: 3 }), 5);
eq('tableDiff old analysis falls back', tableDiff({ newTokenCount: 2, newerCount: 3 }), 5);
eq('tableDiff keeps revised in one-row-per-key', tableDiff({ newTokenCount: 0, newerCount: 9, newerIngestableCount: 0, revisedCount: 4 }), 4);
eq('rangeDiff uses ingestable', rangeDiff({ tables: { t: { newTokenCount: 1, newerCount: 9, newerIngestableCount: 0 } } }), 1);

// SKIP REASONS (#20, 11-30): every range left out gets a reason; ranges that need nothing are not reported.
{
  const why = (r) => r.skipped.map((w) => `${w.seed.id}:${w.reason}`);
  const peers = [{ peerId: 'A', rangeSeeds: [
    R(1, 'ids', 1, 100, 'i1', 'd1'), R(2, 'data', 1, 100, 'd1', 'i1'),           // data waits for its ids pair
    R(3, 'ids', 101, 200, 'i2', 'd2', false),                                     // cold, not asked yet
    R(4, 'ids', 201, 300, 'i3', 'd3'),                                            // on the retry clock
    R(5, 'ids', 301, 400, 'i4', 'd4', true, 'u'),                                 // its table:flavor is downloading
    R(6, 'ids', 401, 500, 'i5', 'd5', true, 'off'),                               // table disabled
    R(7, 'ids', 501, 600, 'i6', 'd6'),                                            // done: not a skip
  ] }];
  const tableCfg = (t) => (t === 'off' ? { enabled: false, flavors: [] } : cfgAll());
  const r = run({ peers, tableCfg, rangeDone: new Map([['i6', 1]]), attempted: new Map([['i3', NOW - 1000]]), inFlightTF: new Set(['u:ids']) });
  eq('skip reasons', why(r).sort(), ['2:ids-pair-unanalysed', '3:cold-warm-asked', '4:retry-clock', '5:table-busy', '6:table-off'].sort());
  eq('picked beside the skips', ids(r), [1]);
  const r2 = run({ peers, tableCfg, rangeDone: new Map([['i6', 1]]), warmAsked: new Map([['i2', NOW - 1000]]) });
  eq('cold, already asked', why(r2).filter((x) => x.startsWith('3:')), ['3:cold-waiting']);
  // an analysed ids range whose data pair has nothing to pull: neither is a skip
  const r3 = run({ peers: [{ peerId: 'A', rangeSeeds: [R(1, 'ids', 1, 100, 'i1', 'd1'), R(2, 'data', 1, 100, 'd1', 'i1')] }], pairAnalysis: new Map([['i1', { diff: 0 }]]) });
  eq('nothing to pull is not a skip', [why(r3), ids(r3)], [[], []]);
}

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
