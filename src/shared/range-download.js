// range-download.js — the PURE downloader-side selection for CLOSED rowid-range seeds (docs/P2P-RANGE-SEEDS.md,
// CL-7). No I/O: p2p-node.js computeDownloadQueue feeds it the peers' advertised rangeSeeds[] plus our own memory and
// appends what it returns AFTER the legacy (whole-table / open-tail) candidates — tails first, closed ranges after.
//
// A closed range is immutable, so it is identified by its torrent INFOHASH (D1/D7), never by peer or seed id:
//   * a range whose infohash is in rangeDone was resolved before (ingested / nothing-new) — never again;
//   * the same infohash advertised by two peers is ONE candidate;
//   * an ids range is a candidate while it is neither done nor already analysed (its analysis is the new/newer probe);
//   * a data range needs the analysis of ITS OWN ids range (pairInfohash) showing >= closedMinDiffRows new/newer rows
//     — never "any ids analysis of the table";
//   * a cold range (no magnet) cannot be downloaded; it is returned in `warm` so the caller asks its seeder to
//     serve it ('seedwant', CL-9). Data ranges are only warmed once their ids pair says they are worth it.
// Order: unlocked data ranges before ids, then smallest range first, then newest range (highest hi) first.

export const RANGE_DL_DEFAULTS = Object.freeze({
  closedMinDiffRows: 1,              // Q2: a closed range is a one-time pull — any new/newer row justifies it
  retryMs: 10 * 60 * 1000,           // a range attempted (or warm-requested) this recently is not re-picked
  resumeRetryMs: 90 * 1000,          // ... unless its pieces are kept on disk (resumable): then retry soon (#41)
});

/**
 * @param {object} p
 * @param {Array<{peerId:string, rangeSeeds:Array}>} p.peers   trusted-or-not is the caller's business
 * @param {Set<string>|Map<string,*>} p.rangeDone            infohashes already resolved
 * @param {Map<string,{diff:number}>} p.pairAnalysis          ids-range infohash → its analysis (diff = new + newer)
 * @param {Set<string>} [p.inFlightTF]                        `${table}:${flavor}` with a download running (any kind)
 * @param {Map<string,number>} [p.attempted]                  infohash (or `${peerId}:${seedId}` when no infohash) → ms
 *                                                            of the last DOWNLOAD dispatch
 * @param {Map<string,number>} [p.warmAsked]                  same key → ms of the last 'seedwant' (a separate clock, so
 *                                                            the download right after a warm-up is not throttled)
 * @param {Set<string>} [p.resumable]                         infohashes whose downloaded pieces are kept (resumable)
 * @param {(table:string)=>{enabled:boolean, flavors:string[]}} p.tableCfg
 * @param {number} p.nowMs
 * @param {object} [p.cfg]
 * @returns {{candidates:Array<{peerId, seed, dlKey, rows, boosted:false, range:true}>, warm:Array<{peerId, seed}>,
 *            skipped:Array<{peerId, seed, reason:string}>}}  reason: table-off | ids-pair-unanalysed | cold-warm-asked |
 *            cold-waiting | retry-clock | table-busy
 */
export function selectRangeDownloads({ peers, rangeDone, pairAnalysis, inFlightTF = new Set(), attempted = new Map(),
  warmAsked = new Map(), resumable = new Set(), tableCfg, nowMs, cfg = {}, pairSettledNothingNew = () => false }) {
  const C = { ...RANGE_DL_DEFAULTS, ...cfg };
  const isDone = (ih) => !!ih && rangeDone.has(ih);
  const attemptKey = (peerId, s) => s.infohash || `${peerId}:${s.id}`;
  // A range with pieces on disk retries on the short clock: when its seeder restarts mid-transfer (dev-c, 10-21: a 90 %
  // range from peer-x waited ~6 min), the kept pieces make the retry cheap and waiting only delays the data.
  const recently = (m, k) => nowMs - (m.get(k) || 0) < (resumable.has(k) ? C.resumeRetryMs : C.retryMs);

  const seen = new Set();          // infohash (or peer:seed) already taken — one candidate per immutable content
  const picked = [], warm = [];
  const all = [];
  for (const { peerId, rangeSeeds } of peers || []) for (const s of rangeSeeds || []) all.push({ peerId, s });
  // Smallest range first (2026-11-02, board #1350): ranges share one big lane, and each holds it through its analyze.
  // Largest-first put dev-a's 11M-row [1..N] range ahead of seven smaller ones, so no verdict landed for hours and
  // one analyze timeout re-ran the biggest job. Equal-sized ranges (re-cut chunks) still go newest first.
  const rowsOf = (s) => Number(s.rows) || (Number(s.hi) - Number(s.lo) + 1) || 0;
  // DATA before ids (2026-11-02, board #1384): a data range is only a candidate once its own ids pair was analysed as
  // worth pulling, and pulling it is what lands the rows and the verdict. Ids-first let a stream of 2M-row ids chunks
  // (each holding the big lane ~10-20 min through its analyze, several timing out and re-running) keep every unlocked
  // data range waiting: on dev-b no closed-range data pull ran for 8 h while 6 of them were unlocked.
  all.sort((a, b) => (a.s.flavor === b.s.flavor ? 0 : a.s.flavor === 'data' ? -1 : 1)
    || (rowsOf(a.s) - rowsOf(b.s)) || (Number(b.s.hi) - Number(a.s.hi)));

  // SKIP REASONS (#20, 2026-11-30): every range this pass leaves out is reported with WHY, so the caller can say why a
  // range waited (dev-b 11-28: ig_search_posts deltas landed 1-2 h apart and nothing in the log told which gate held them).
  // A range that needs nothing (done, analysed ids, a data pair with nothing to pull) is not a skip and is not reported.
  const skipped = [];
  const skip = (peerId, s, reason) => skipped.push({ peerId, seed: s, reason });
  // A RE-CUT DATA RANGE RE-OPENS ITS DONE IDS PAIR (2026-12-09, #393/3). A seeder re-cuts a short data file under a new
  // infohash, but the ids file of the same rowid range is byte-identical, so it keeps its infohash, which is already done
  // here ('ingested' / 'short'). Its analysis lives only in memory, so after a restart the new data range waited forever
  // as 'ids-pair-unanalysed' (a dev instance 12-09: [37757676..39975804] of yad2 real estate, 270+ min). Such an ids range is
  // pulled again to be analysed; its data pair follows. A pair settled as 'nothing-new' stays closed (handled below).
  const reopenIds = new Set();
  for (const { s } of all) {
    if (s?.flavor === 'data' && s.pairInfohash && !isDone(s.infohash) && isDone(s.pairInfohash)
        && !pairAnalysis.has(s.pairInfohash) && !pairSettledNothingNew(s.pairInfohash)) reopenIds.add(s.pairInfohash);
  }
  for (const { peerId, s } of all) {
    if (!s || !s.table || !s.flavor) continue;
    const cfgT = tableCfg(s.table);
    if (!cfgT?.enabled || !(cfgT.flavors || []).includes(s.flavor)) { skip(peerId, s, 'table-off'); continue; }
    if (isDone(s.infohash) && !(s.flavor === 'ids' && reopenIds.has(s.infohash))) continue;
    if (s.flavor === 'ids' && s.infohash && pairAnalysis.has(s.infohash)) continue;   // analysed; its data pair is next
    const key = attemptKey(peerId, s);
    if (seen.has(key)) continue;
    if (s.flavor === 'data') {
      // Its ids pair must be resolved as worth pulling. Done-as-nothing-new pairs never reach here (the caller marks
      // the data infohash done too); no analysis yet → wait for the ids range.
      // Its ids pair already has a final 'nothing-new' verdict: the data range holds nothing to pull, whatever its own
      // verdict says (2026-12-01: a dev instance held 35 such data ranges waiting forever as ids-pair-unanalysed; their
      // verdicts predate recording the data pair, or the data seed was re-cut under a new infohash).
      if (s.pairInfohash && pairSettledNothingNew(s.pairInfohash)) continue;
      const a = s.pairInfohash ? pairAnalysis.get(s.pairInfohash) : null;
      if (!a) { skip(peerId, s, 'ids-pair-unanalysed'); continue; }
      if (!(Number(a.diff) >= C.closedMinDiffRows)) continue;
    }
    seen.add(key);
    if (!s.magnet) {
      if (!recently(warmAsked, key)) { warm.push({ peerId, seed: s }); skip(peerId, s, 'cold-warm-asked'); }
      else skip(peerId, s, 'cold-waiting');
      continue;
    }
    if (recently(attempted, key)) { skip(peerId, s, 'retry-clock'); continue; }
    if (inFlightTF.has(`${s.table}:${s.flavor}`)) { skip(peerId, s, 'table-busy'); continue; }
    picked.push({ peerId, seed: s, dlKey: `${peerId}:${s.id}`, rows: s.rows || 0, boosted: false, range: true });
  }
  return { candidates: picked, warm, skipped };
}

/** The diff an ids analysis implies for a range: new keys + newer sightings (what a data pull would add). */
export function rangeDiff(analysis) {
  const t = Object.values(analysis?.tables || {})[0];
  return t ? tableDiff(t) : null;
}
// Rows a data download of this table could add: new keys + the newer rows the ingest can apply. An analysis without
// newerIngestableCount (taken before 2026-11-14) falls back to newerCount, as before. See keepsOneRowPerKey.
export function tableDiff(t, { missing = true } = {}) {
  // + revisedCount (feat/rederived-ids, #20/4/2 part 3) when present: a re-derived row lands through the
  // replace-on-descendant path even in a one-row-per-key table, so it is never zeroed with the newer ones.
  const newer = t.newerIngestableCount != null ? t.newerIngestableCount : t.newerCount;
  // + missingSightingsCount (#20/4/2, 11-17): the older/middle sightings a per-sighting table lacks; absent before rule 2.
  // missing=false: the free-space guard is down, so a backfill of missing sightings alone does not justify a pull.
  return (Number(t.newTokenCount) || 0) + (Number(newer) || 0) + (Number(t.revisedCount) || 0)
    + (missing ? (Number(t.missingSightingsCount) || 0) : 0);
}

// THE INGEST RULE VERSION (#20/4/2, 11-17). 1 = an ingest skipped every peer row whose observedAt was at or before our
// newest sighting of that key ("older"/"middle"), in EVERY table. 2 = a per-sighting table (below) ingests those rows:
// each is a real sighting we lack (dev-a's 10-04 timeline sightings of posts dev-b also saw on 10-02 and 10-05 never
// reached dev-b; ~50K in one range). Verdicts (p2p_range_done.rule_ver) and analyses (ingestRuleVer) of a per-sighting
// table made under an older rule are not final: the range is re-analysed and pulled under the current one.
export const INGEST_RULE_VER = 2;

// RULE 2 IS OPT-IN PER TABLE (review #128, agent-a). Nearly every table is per-sighting by its manifest (all yad2,
// most facebook/instagram), and both hosts collected the same yad2 efforts in parallel until #214, so moving every
// table's full sighting history could add tens of GB per side on disks where a full disk wipes the OPFS DB. Rule 2
// applies only to the tables in _meta.p2p_ingest_rule2_tables (JSON array); a table is added once its measured volume
// is known and the maintainer agrees. Default: the table #20/4/2 needs.
// fb_group_posts_snapshot added 12-02 (#37, board #6319): a consumer zip dropped 16 of 42,491 older group-post sightings
// on sync (each an older sighting of a post it held); guy's standing call is to store everything.
export const RULE2_TABLES_DEFAULT = Object.freeze(['fb_profile_timeline_posts_snapshot', 'fb_group_posts_snapshot']);
export function parseRule2Tables(v) {
  if (v == null || String(v).trim() === '') return [...RULE2_TABLES_DEFAULT];
  try { const a = JSON.parse(v); if (Array.isArray(a)) return a.map(String); } catch {}
  return [...RULE2_TABLES_DEFAULT];   // unreadable: fall back to the default, never to "all tables"
}

// Is this analysis stale for a rule-2 table? It is when it did not count the missing sightings (taken before rule 2,
// or before the table joined the allow-list): the ids range must be analysed again. Pure (selector tests cover it).
export function analysisStaleForRule2(stats, isRule2Table) {
  const [table, t] = Object.entries(stats?.tables || {})[0] || [];
  return !!table && isRule2Table(table) === true && t?.missingSightingsCounted !== true;
}
// Is a p2p_range_done verdict final? Not for a rule-2 table when it was made without rule 2 (rule_ver NULL/1).
export function verdictStaleForRule2(row, isRule2Table) {
  return isRule2Table(row.table_name) === true && (Number(row.rule_ver) || 1) < INGEST_RULE_VER;
}

// Does the manifest conflict tuple include the observedAt column? Then the table keeps one row PER SIGHTING
// (fb_profile_timeline_posts_snapshot: UNIQUE (post_id, seen_at)), and a peer's older or in-between sighting of a key
// we hold is a row we lack, not a stale copy. From the manifest only (index names differ between hosts).
export function conflictKeepsRowPerSighting(conflict, observedAt = 'seen_at') {
  const cols = String(conflict || '').replace(/[()"\s]/g, '').split(',').filter(Boolean);
  return cols.length > 1 && cols.includes(observedAt);
}

// Does a manifest conflict tuple, e.g. "(shortcode, img_idx)", leave out the observedAt column? Then the table keeps
// one row per key and a newer sighting from a peer can never be ingested (keepsOneRowPerKey in snapshot-transfer.js).
export function conflictKeepsOneRowPerKey(conflict, observedAt = 'seen_at') {
  const cols = String(conflict || '').replace(/[()"\s]/g, '').split(',').filter(Boolean);
  return cols.length > 0 && !cols.includes(observedAt);
}
