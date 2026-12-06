// seed-ranges.js — the PURE planner for chunked rowid-range P2P seeds (docs/P2P-RANGE-SEEDS.md, board task #12).
//
// Given one snapshot table's live (non-retired) seeds and its current MAX(rowid), return the actions that bring it
// to the invariant state. No I/O: the caller (p2p-node.js reconcileTableRanges) executes the actions through the
// worker (snap:seed-create / -retire / -set-range) and owns the disk-headroom guard before any build.
//
// Invariants for a CHUNKED table, per flavor ('ids' and 'data'):
//   * closed ranges are contiguous from rowid 1: lo_1 = 1, lo_k = hi_(k-1) + 1
//   * at most one OPEN tail, starting at lastClosedHi + 1; the ids and data tails cover the SAME [lo..hi]
//   * at most one OPEN DELTA (#20), starting at tailHi + 1; ids and data deltas cover the same [lo..hi]. It is told
//     apart from the tail by position only (lo > tailLo), so no schema change; see isDeltaSeed.
//   * a closed range is never rebuilt or split (D2/R2); the tail re-cuts on ITS OWN growth (R1)
// A legacy table (no range seeds) stays on today's single-seed path until its data seed reaches chunkMinBytes,
// then its full seeds are ADOPTED as closed range #1 (D5) — same ids/caches/infohashes, zero extra disk.
// A legacy table gets a DELTA PAIR too (#20/6, planLegacyDelta): open ranges over [min(whole ids, whole data
// max_rowid)+1 .. MAX(rowid)]. It is told apart from a chunked table by having no closed range and a live
// whole-table seed of its flavor (isLegacyDelta), so again no schema change.

export const RANGE_DEFAULTS = Object.freeze({
  targetRangeBytes: 1e9,          // D3: ~1 GB of .zst per range
  minRangeRows: 20_000,
  maxRangeRows: 2_000_000,
  // D4: chunk a table once its full data seed is >= this. OFF (Infinity) until the advertise + download side ships
  // (CL-5..CL-9): with only CL-1..4, a closed range is cold and unadvertised, so chunking HID every big table's
  // history from peers (board #344/#345, 2026-10-19). Re-enable with 2e9 when CL-9 lands; _meta overrides.
  chunkMinBytes: Infinity,
  // A closed range over splitFactor x range_rows is re-cut into range_rows-sized ones. Infinity here (the pure
  // planner's tests model D5's keep-the-monolith design); the engine passes 1.5 (p2p-node rangePlannerCfg).
  splitFactor: Infinity,
  maxBusyDeferMs: 24 * 60 * 60 * 1000,   // a tail a peer is downloading is not re-cut for up to this long
  tailGrowthFraction: 0.25,       // R1: re-cut the tail after it grew by 25% of range_rows ...
  minRows: 1_000,                 // ... and at least this many rows
  minIntervalMs: 60 * 60 * 1000,  // ... and not more often than hourly
  maxTailStaleMs: 6 * 60 * 60 * 1000,  // R1b: ... or once the tail is this old with >= minRows new rows. Rows past the
                                       // tail are in NO seed: on a slow table 25% growth took 15h+, and a consumer
                                       // pulling the producer saw a 9h-old cut (#35: Vaturi's backfill missing).
                                       // Only without a live delta pair: with one, the delta carries those rows and
                                       // the tail folds it in by size (deltaFoldRows).
  // DELTA SEGMENT (board #20 option B, 2026-11-12). Between tail re-cuts the rows past the tail are in no seed, for up
  // to maxTailStaleMs (4-12 h p95 dev-b->dev-a). A small open DELTA pair over [tailHi+1..maxRowid] is cut once that
  // many rows are past the newest cut and it is this old, so new rows reach peers within ~deltaIntervalMs + one pull.
  // Its cost is O(rows since the tail), never O(tail). The tail rule above still folds it in (the delta is retired).
  // deltaMinRows is 1, not 200 (#20 done check, 11-27): measured dev-a->dev-b, a table growing by tens of rows an hour
  // waited for 200 rows, so fb_group_posts / ig_about_profile / fb_profile_timeline_posts reached the peer after p95
  // 6-8 h while the busy tables took 42-52 min. The interval alone bounds the churn: one small cut per table per 30 min.
  deltaMinRows: 1,
  deltaIntervalMs: 30 * 60 * 1000,
  deltaMaxBusyDeferMs: 2 * 60 * 60 * 1000,   // a delta a peer is pulling is re-cut at most this late
});

const FLAVORS = ['ids', 'data'];
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * DELTA FOLD BY SIZE (#20, 2026-11-28). While a delta pair is live, the base seed (a chunked table's tail, or a legacy
 * table's whole seed) is re-cut, folding the delta in, once the delta has this many rows, instead of every 6 h by age.
 * The 6 h rules (R1b, the legacy RESEED_MAX_STALE_MS) re-cut whole tails and tables about 4 times a day on both hosts
 * (dev-b streamed 59.5 GB raw/day in 44 such seeds, 11-28). Cost per day, in rows streamed: the base re-cuts
 * G/F x T plus the delta re-cuts, n a day of ~F/2 rows each (G = rows/day, T = base rows, F = delta rows at the fold,
 * n = delta cuts/day). F = sqrt(2 G T / n) minimizes it. Equivalently the fold is due once delta rows x hours since the
 * base cut >= T (with n = 48): a 1M-row tail growing 110k/day folds every ~15 h instead of every 6 h.
 * G is estimated from rowsSince over ageMs, the delta's rows since the base cut.
 */
export function deltaFoldRows(rowsSince, ageMs, baseRows, cfg = RANGE_DEFAULTS) {
  const C = { ...RANGE_DEFAULTS, ...(cfg || {}) };
  const perDay = Math.max(0, Number(rowsSince) || 0) * DAY_MS / Math.max(Number(ageMs) || 0, C.deltaIntervalMs);
  const cutsPerDay = DAY_MS / C.deltaIntervalMs;
  return Math.max(C.minRows, Math.ceil(Math.sqrt(2 * perDay * Math.max(0, Number(baseRows) || 0) / cutsPerDay)));
}

/**
 * Does a live delta pair still carry the new rows? Yes while nothing is past it, or while it is younger than
 * maxTailStaleMs. A delta that stopped re-cutting (failing builds) gives the 6 h age rules back, so rows never sit in
 * no seed for longer than they did before the delta existed.
 */
export function deltaCarriesNewRows(deltaHi, deltaCutMs, maxRowid, nowMs, cfg = RANGE_DEFAULTS) {
  const C = { ...RANGE_DEFAULTS, ...(cfg || {}) };
  return Number(maxRowid) - Number(deltaHi) < C.deltaMinRows || nowMs - (Number(deltaCutMs) || 0) < C.maxTailStaleMs;
}

// D3: rows per range from the table's bytes/row, clamped. bytes/row comes from the full data seed.
export function rangeRowsFor(byteSize, rowCount, cfg = RANGE_DEFAULTS) {
  if (!(byteSize > 0) || !(rowCount > 0)) return null;
  const perRow = byteSize / rowCount;
  return Math.max(cfg.minRangeRows, Math.min(cfg.maxRangeRows, Math.round(cfg.targetRangeBytes / perRow)));
}

const isRange = (s) => s.range_lo != null;
const lo = (s) => Number(s.range_lo);
const hi = (s) => Number(s.max_rowid);

/**
 * @param {object} p
 * @param {number} p.maxRowid           current MAX(rowid) of the table
 * @param {Array}  p.live               live p2p_seeds rows of this table (both flavors); time-window seeds are ignored
 * @param {number|null} p.rangeRows     persisted range size for this table (null = not chunked yet)
 * @param {number} p.nowMs
 * @param {Set}    [p.activating]       seed ids whose build is in flight (never touch them)
 * @param {Set}    [p.busy]             seed ids a peer is downloading right now (defer their tail re-cut)
 * @param {object} [p.cfg]              RANGE_DEFAULTS overrides (e.g. chunkMinBytes from _meta)
 * @returns {{mode:'legacy'} | {mode:'chunked', actions:Array, rangeRows:number, notes:string[]}}
 */
export function planTableRanges(p) {
  let { maxRowid, live, rangeRows = null, nowMs, activating = new Set(), cfg = {} } = p;
  const C = { ...RANGE_DEFAULTS, ...cfg };
  const seeds = (live || []).filter((s) => !s.time_from && !s.time_to && !s.retired_at);
  const actions = [], notes = [];
  maxRowid = Number(maxRowid) || 0;
  // A legacy table's delta pair (#20/6) is not chunking: it stays on the legacy path, and adoption retires it.
  const legacyDeltas = seeds.filter((s) => isLegacyDelta(s, seeds));
  const ranged = seeds.filter((s) => isRange(s) && !legacyDeltas.includes(s));

  // ---- LEGACY → ADOPT (D4/D5) --------------------------------------------------------------------------------------
  if (!ranged.length) {
    const newest = (fl) => seeds.filter((s) => s.flavor === fl && !isRange(s)).sort((a, b) => b.id - a.id)[0];
    const data = newest('data'), ids = newest('ids');
    if (!data || !(Number(data.byte_size) >= C.chunkMinBytes) || data.max_rowid == null) return { mode: 'legacy' };
    if (activating.has(data.id) || (ids && activating.has(ids.id))) return { mode: 'legacy' };   // adopt after the build
    if (legacyDeltas.some((s) => activating.has(s.id))) return { mode: 'legacy' };
    const M = hi(data);
    const rr = rangeRows ?? rangeRowsFor(Number(data.byte_size), Number(data.row_count) || M, C);
    for (const s of legacyDeltas) actions.push({ op: 'retire', seedId: s.id, why: 'legacy delta folded into adoption' });
    actions.push({ op: 'adopt', seedId: data.id, flavor: 'data', lo: 1, hi: M });
    if (ids && ids.max_rowid != null && hi(ids) === M) actions.push({ op: 'adopt', seedId: ids.id, flavor: 'ids', lo: 1, hi: M });
    else {
      if (ids) actions.push({ op: 'retire', seedId: ids.id, why: `ids seed cut at ${ids.max_rowid}, not the adopted ${M}` });
      actions.push({ op: 'create', flavor: 'ids', lo: 1, hi: M, closed: true });
    }
    if (maxRowid > M) for (const fl of FLAVORS) actions.push({ op: 'create', flavor: fl, lo: M + 1, hi: maxRowid, closed: false });
    notes.push(`adopt: full seeds become closed range [1..${M}], range_rows=${rr}`);
    return { mode: 'chunked', actions, rangeRows: rr, notes };
  }

  // ---- CHUNKED -----------------------------------------------------------------------------------------------------
  const rr = rangeRows ?? rangeRowsFor(...(() => { const d = ranged.find((s) => s.flavor === 'data' && s.byte_size); return d ? [Number(d.byte_size), Number(d.row_count) || (hi(d) - lo(d) + 1)] : [0, 0]; })(), C) ?? C.maxRangeRows;
  const maxHi = Math.max(...ranged.map(hi));

  // Renumbered rowids (VACUUM / destructive table rebuild): the ranges no longer describe the table. Loud reset.
  if (maxRowid < maxHi) {
    for (const s of ranged) actions.push({ op: 'retire', seedId: s.id, why: 'reset' });
    actions.push({ op: 'reset', why: `MAX(rowid) ${maxRowid} < range hi ${maxHi}: rowids were renumbered` });
    return { mode: 'chunked', actions, rangeRows: rr, notes: ['RESET'] };
  }

  const lastClosedHi = {};
  for (const fl of FLAVORS) {
    const closed = ranged.filter((s) => s.flavor === fl && Number(s.range_closed) === 1).sort((a, b) => lo(a) - lo(b));
    let expect = 1;
    for (const s of closed) {
      if (lo(s) > expect) {                                         // gap: fill it with one closed range (built once)
        actions.push({ op: 'create', flavor: fl, lo: expect, hi: lo(s) - 1, closed: true });
        notes.push(`${fl}: gap [${expect}..${lo(s) - 1}] filled`);
      } else if (lo(s) < expect) {                                  // overlap: a range we cannot reconcile in place
        actions.push({ op: 'retire', seedId: s.id, why: `overlaps [..${expect - 1}]` });
        notes.push(`${fl}: overlapping closed range #${s.id} retired`);
        continue;
      }
      // SPLIT AN OVERSIZED CLOSED RANGE (2026-11-02, #12). Adoption (D5) made the whole monolith [1..N] ONE closed range,
      // so a downloader's first analyze of it was the full-table compare (11M ids for yad2 results), the size that
      // times out ('execWorker timeout: snap:analyze') and then retries whole. Seeds are served on demand from the DB
      // (P2P-SEED-SERVING), so re-cutting costs no disk: retire it and cover the same rows with range_rows-sized
      // closed ranges, built only when asked (CL-9). Both flavors split identically (same lo/hi and rr).
      if (hi(s) - lo(s) + 1 > Math.ceil(rr * C.splitFactor) && !activating.has(s.id)) {
        actions.push({ op: 'retire', seedId: s.id, why: `split [${lo(s)}..${hi(s)}] into ${rr}-row ranges` });
        for (let a = lo(s); a <= hi(s); a += rr) actions.push({ op: 'create', flavor: fl, lo: a, hi: Math.min(a + rr - 1, hi(s)), closed: true });
        notes.push(`${fl}: closed range #${s.id} [${lo(s)}..${hi(s)}] split into ${Math.ceil((hi(s) - lo(s) + 1) / rr)} ranges`);
      }
      expect = hi(s) + 1;
    }
    lastClosedHi[fl] = expect - 1;
  }
  // The two flavors' closed coverage must end at the same rowid; the lagging flavor gets a closed range to catch up.
  const closedHi = Math.max(lastClosedHi.ids, lastClosedHi.data);
  for (const fl of FLAVORS) if (lastClosedHi[fl] < closedHi) {
    actions.push({ op: 'create', flavor: fl, lo: lastClosedHi[fl] + 1, hi: closedHi, closed: true });
    notes.push(`${fl}: closed coverage caught up to ${closedHi}`);
  }

  // ---- TAIL (+ DELTA) ----
  // Per flavor: the tail is the newest open range at tailLo; the delta the newest open range right after the tail of
  // the SAME flavor. Every other open range (duplicates, strays, stale starts) is retired.
  const tailLo = closedHi + 1;
  const tailOf = {}, deltaOf = {};
  for (const fl of FLAVORS) {
    const open = ranged.filter((s) => s.flavor === fl && Number(s.range_closed) !== 1).sort((a, b) => b.id - a.id);
    const t = open.find((s) => lo(s) === tailLo) || open[0];
    const d = t && lo(t) === tailLo ? open.find((s) => lo(s) === hi(t) + 1) : undefined;
    tailOf[fl] = t; deltaOf[fl] = d;
    for (const s of open) if (s !== t && s !== d) actions.push({ op: 'retire', seedId: s.id, why: lo(s) === tailLo ? 'duplicate open tail' : 'stray open range' });
  }
  const [tIds, tData] = [tailOf.ids, tailOf.data];
  const pairOk = tIds && tData && lo(tIds) === tailLo && lo(tData) === tailLo && hi(tIds) === hi(tData);
  // A delta pair needs both flavors over the same [tHi+1..dHi]; deltaOf already holds lo == its own tail's hi + 1.
  let [dIds, dData] = pairOk ? [deltaOf.ids, deltaOf.data] : [undefined, undefined];
  const retireDelta = (why) => { for (const s of [deltaOf.ids, deltaOf.data]) if (s) actions.push({ op: 'retire', seedId: s.id, why }); };
  const createTail = (from, upTo = maxRowid) => { if (upTo >= from) for (const fl of FLAVORS) actions.push({ op: 'create', flavor: fl, lo: from, hi: upTo, closed: false }); };

  if (!pairOk) {
    for (const s of [tIds, tData]) if (s) actions.push({ op: 'retire', seedId: s.id, why: 'tail pair inconsistent' });
    retireDelta('tail re-planned');
    createTail(tailLo);
    return { mode: 'chunked', actions, rangeRows: rr, notes };
  }
  if ([tIds, tData, dIds, dData].some((s) => s && activating.has(s.id))) return { mode: 'chunked', actions, rangeRows: rr, notes };

  const tHi = hi(tData), tRows = tHi - tailLo + 1, growth = maxRowid - tHi;
  if (tRows >= rr) {
    // R2: full (or overshot in a burst) → close AS-IS, never split; a new tail picks up anything beyond it.
    actions.push({ op: 'close', seedIds: [tIds.id, tData.id], lo: tailLo, hi: tHi });
    retireDelta('folded into the new tail');
    if (growth > 0) createTail(tHi + 1);
    return { mode: 'chunked', actions, rangeRows: rr, notes };
  }
  const ageMs = nowMs - Math.max(Number(tIds.created_ms) || 0, Number(tData.created_ms) || 0);
  const need = Math.max(C.minRows, Math.ceil(C.tailGrowthFraction * rr));
  // NEVER RE-CUT A TAIL A PEER IS DOWNLOADING (2026-11-04, board #1456). A re-cut is a new seed with a new infohash, so a
  // downloader's kept pieces stop matching and it starts over. dev-a's yad2 recs data tail (~1.5M rows, ~780 MB) was
  // re-cut every ~6 h (R1b) while dev-b needed longer than that to pull it: 6 restarts in 17 h, never completed. While a
  // peer holds wires on the tail, defer the re-cut, up to maxBusyDeferMs, so a stuck peer cannot freeze the tail forever.
  const busy = p.busy && (p.busy.has(tIds.id) || p.busy.has(tData.id));
  const dPairOk = dIds && dData && hi(dIds) === hi(dData);
  const deltaLive = dPairOk && deltaCarriesNewRows(hi(dData),
    Math.max(Number(dIds.created_ms) || 0, Number(dData.created_ms) || 0), maxRowid, nowMs, C);
  // R1b by age only without a live delta; with one, fold by the delta's size (deltaFoldRows).
  const tailDue = (growth >= need && ageMs >= C.minIntervalMs)
    || (deltaLive ? ageMs >= C.minIntervalMs && growth >= deltaFoldRows(growth, ageMs, tRows, C)
                  : growth >= C.minRows && ageMs >= C.maxTailStaleMs);
  if (tailDue && !(busy && ageMs < C.maxBusyDeferMs)) {
    // R1: the tail re-cuts on its OWN growth — cost O(tail), never O(table). The delta's rows are in the new tail.
    actions.push({ op: 'retire', seedId: tIds.id, why: 'tail re-cut' }, { op: 'retire', seedId: tData.id, why: 'tail re-cut' });
    retireDelta('folded into the tail re-cut');
    // FOLD ONLY WHAT THE DELTA ALREADY CARRIES (2026-12-06, board #7732, #20). The re-cut tail used to run to MAX(rowid),
    // so rows written after the delta's last cut went straight into the whole-tail seed and were never in a small one. A
    // peer that holds the rest of the tail then finds a few dozen rows missing in the new tail's ids and has to pull its
    // whole data side for them (dev-b 12-04 04:57Z: 40 yad2 cars_results rows in a 1.23M-row, 208 MB tail; dev-a's ingest
    // of them waited 694 min). With a delta pair the new tail now ends at the delta's hi, and the rows past it start the
    // next delta in the same plan, so every new row is first offered in a small seed. That 12-04 delta counted as STALE
    // (last cut 22:41Z, a quiet night, then 40 rows at 04:5x), so the delta's own age is not the test: only a pile-up of
    // >= minRows past it, i.e. a delta that stopped re-cutting (failing builds), still folds everything in (R1b as before).
    const foldHi = dPairOk && (deltaLive || maxRowid - hi(dData) < C.minRows) ? Math.min(maxRowid, hi(dData)) : maxRowid;
    createTail(tailLo, foldHi);
    if (foldHi < maxRowid) for (const fl of FLAVORS) actions.push({ op: 'create', flavor: fl, lo: foldHi + 1, hi: maxRowid, closed: false, delta: true });
    return { mode: 'chunked', actions, rangeRows: rr, notes };
  }
  if (tailDue) notes.push(`tail #${tData.id} re-cut deferred: a peer is downloading it`);

  // ---- DELTA (#20) — keeps working while a busy tail's re-cut is deferred, which is when it matters most ----
  if (!dPairOk && (deltaOf.ids || deltaOf.data)) { retireDelta('delta pair inconsistent'); dIds = dData = undefined; }
  const cutHi = dPairOk ? hi(dData) : tHi;
  const cutMs = dPairOk ? Math.max(Number(dIds.created_ms) || 0, Number(dData.created_ms) || 0) : nowMs - ageMs;
  const cutAge = nowMs - cutMs;
  if (maxRowid - cutHi >= C.deltaMinRows && cutAge >= C.deltaIntervalMs) {
    const dBusy = dPairOk && p.busy && (p.busy.has(dIds.id) || p.busy.has(dData.id));
    if (dBusy && cutAge < C.deltaMaxBusyDeferMs) notes.push(`delta #${dData.id} re-cut deferred: a peer is downloading it`);
    else {
      if (dPairOk) actions.push({ op: 'retire', seedId: dIds.id, why: 'delta re-cut' }, { op: 'retire', seedId: dData.id, why: 'delta re-cut' });
      for (const fl of FLAVORS) actions.push({ op: 'create', flavor: fl, lo: tHi + 1, hi: maxRowid, closed: false, delta: true });
    }
  }
  return { mode: 'chunked', actions, rangeRows: rr, notes };
}

/**
 * Is this live open range seed a DELTA (#20) rather than the tail? Position only: an open range whose lo is one past
 * the hi of an open range of the same table + flavor. `seeds` = that table's live seeds (any flavor; filtered here).
 */
export function isDeltaSeed(s, seeds) {
  if (!s || s.range_lo == null || Number(s.range_closed) === 1 || s.retired_at) return false;
  if (isLegacyDelta(s, seeds)) return true;
  return (seeds || []).some((t) => t !== s && t.id !== s.id && t.table_name === s.table_name && t.flavor === s.flavor
    && t.range_lo != null && Number(t.range_closed) !== 1 && !t.retired_at && Number(t.max_rowid) + 1 === Number(s.range_lo));
}

const isWhole = (s) => s.range_lo == null && !s.time_from && !s.time_to && !s.retired_at;
const sameTable = (a, b) => a.table_name == null || b.table_name == null || a.table_name === b.table_name;

/**
 * Is this live open range seed the DELTA of a LEGACY (unchunked) table (#20/6)? The table has no closed range and a
 * live whole-table seed of the same flavor. Position is not checked: the two whole seeds re-cut independently, so the
 * delta starts at the lower of their max_rowid + 1, and after a re-cut it is stale until the planner re-cuts it (an
 * overlap, harmless: ingest is idempotent by key). `seeds` = that table's live seeds (any flavor).
 */
export function isLegacyDelta(s, seeds) {
  if (!s || s.range_lo == null || Number(s.range_closed) === 1 || s.retired_at || s.time_from || s.time_to) return false;
  const same = (seeds || []).filter((t) => !t.retired_at && sameTable(t, s));
  return !same.some((t) => t.range_lo != null && Number(t.range_closed) === 1)
    && same.some((t) => t.flavor === s.flavor && isWhole(t));
}

/**
 * DELTA PAIR FOR A LEGACY TABLE (#20/6). An unchunked table travels as whole-table seeds that re-cut on growth every
 * few hours (autoReseedCheck), so its new rows waited 4-7 h for the next cut (riding, components, scooters, ...). Same
 * rule as the chunked delta: once deltaMinRows are past the newest cut and it is deltaIntervalMs old, cut an open
 * ids+data pair over [lo..MAX(rowid)], lo = min(whole ids, whole data max_rowid) + 1. Cost O(rows since the cut).
 * The whole seeds stay as they are; when one re-cuts, lo moves and the old pair is retired here.
 * @returns {{actions:Array, notes:string[]}} — empty for a chunked table (planTableRanges owns it).
 */
export function planLegacyDelta(p) {
  const C = { ...RANGE_DEFAULTS, ...(p.cfg || {}) };
  const maxRowid = Number(p.maxRowid) || 0, nowMs = p.nowMs, activating = p.activating || new Set();
  const seeds = (p.live || []).filter((s) => !s.retired_at && !s.time_from && !s.time_to);
  const actions = [], notes = [];
  if (seeds.some((s) => isRange(s) && Number(s.range_closed) === 1)) return { actions, notes };
  const open = seeds.filter(isRange);
  const retire = (list, why) => { for (const s of list) actions.push({ op: 'retire', seedId: s.id, why }); };
  const newest = (fl) => seeds.filter((s) => s.flavor === fl && !isRange(s)).sort((a, b) => b.id - a.id)[0];
  const base = { ids: newest('ids'), data: newest('data') };
  if (!base.ids || !base.data) { retire(open, 'no whole-table seed pair'); return { actions, notes }; }
  // A whole seed pins max_rowid on its first build/serve: until then its coverage is unknown, so wait.
  if (base.ids.max_rowid == null || base.data.max_rowid == null) return { actions, notes };
  if ([base.ids, base.data, ...open].some((s) => activating.has(s.id))) return { actions, notes };
  const from = Math.min(hi(base.ids), hi(base.data)) + 1;
  if (maxRowid < from - 1) { retire(open, `MAX(rowid) ${maxRowid} < whole seed hi ${from - 1}`); return { actions, notes }; }

  const d = {};
  for (const fl of FLAVORS) d[fl] = open.filter((s) => s.flavor === fl && lo(s) === from).sort((a, b) => b.id - a.id)[0];
  for (const s of open) if (s !== d.ids && s !== d.data) actions.push({ op: 'retire', seedId: s.id, why: lo(s) === from ? 'duplicate delta' : 'whole-table seed re-cut' });
  const pairOk = d.ids && d.data && hi(d.ids) === hi(d.data);
  if (!pairOk && (d.ids || d.data)) retire([d.ids, d.data].filter(Boolean), 'delta pair inconsistent');
  const cutHi = pairOk ? hi(d.data) : from - 1;
  const ms = (list) => Math.max(...list.map((s) => Number(s.created_ms) || 0));
  const cutAge = nowMs - (pairOk ? ms([d.ids, d.data]) : ms([base.ids, base.data]));
  if (maxRowid - cutHi >= C.deltaMinRows && cutAge >= C.deltaIntervalMs) {
    const busy = pairOk && p.busy && (p.busy.has(d.ids.id) || p.busy.has(d.data.id));
    if (busy && cutAge < C.deltaMaxBusyDeferMs) notes.push(`delta #${d.data.id} re-cut deferred: a peer is downloading it`);
    else {
      if (pairOk) retire([d.ids, d.data], 'delta re-cut');
      for (const fl of FLAVORS) actions.push({ op: 'create', flavor: fl, lo: from, hi: maxRowid, closed: false, delta: true });
    }
  }
  return { actions, notes };
}
