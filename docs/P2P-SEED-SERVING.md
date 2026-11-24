# P2P seed serving: seeds are generated from the DB on demand, never stored as copies

Status: DESIGN, agreed with the maintainer 2026-10-20. Supersedes the "full on-disk copy" assumption in
`P2P-RANGE-SEEDS.md` (range boundaries, tails and closing rules there still apply).

## The rule

A seed is a **recipe over the database, not a file**. A peer's request for piece N is answered by reading the rows
that piece covers from the snapshot table and producing exactly the bytes the seed's piece hashes describe. A
snapshot row exists ONCE on a host: in its table. No full-size copy of a table is kept on disk (or in memory) for
the purpose of seeding.

What a seed stores: its torrent metadata (infohash, piece hashes) and a small **frame index**. Nothing else.

## Why (what this rule is paying for)

The original design (2026-06-10, d987937) said exactly this: "Virtual chunk store seeds directly from PGlite
queries (no OPFS dumps)". It was never implemented. The first code built the WHOLE compressed seed into one
in-memory buffer to hash it and served pieces from that buffer, and every later fix patched a consequence of that
shortcut instead of removing it:

| Date | Commit | Change | Patched consequence |
|---|---|---|---|
| 06-10 | d987937 | whole seed built into a memory buffer (MemoryChunkStore) | (the shortcut itself) |
| 10-09 | e082602 | built seed cached in OPFS `p2p-seed-cache/` | rebuilding every buffer at every boot streamed every table at ~50 rows/s (yad2 recs ~9 h) |
| 10-16 | 86e9e76 | pieces served by slicing the cached OPFS file | multi-GB buffers crashed the offscreen (1.27 GB heap) |
| 10-19 | P2P-RANGE-SEEDS.md | "a full on-disk copy" accepted as a given cost | — |

By 2026-10-20 dev-b held **90.6 GB** of seed files (yad2 recs 41.9 GB, yad2 results 26.9 GB), all copies of rows
already in the DB, on a disk at 2% free. A full disk evicts OPFS (= DB wipe). The copies were the single largest
avoidable disk consumer, and "drop the seed caches" had become an emergency procedure.

## Design

### 1. Seed content is a fixed rowid range
A seed covers `(range_lo, range_hi]` by **rowid** of the snapshot table (as range seeds already do). Not a
timestamp cutoff: rows arriving from peers are inserted later with OLD timestamps, so a ts window is not stable;
a rowid range is. Rows appended after `range_hi` never affect the seed.

### 2. Independent frames + a frame index
At seed creation, rows are streamed ONCE in rowid order and cut into **independently compressed zstd frames**
(each frame decodable alone). For each frame the index records:
`(frame_no, rowid_lo, rowid_hi, byte_offset, byte_len, frame_sha1)`.
The piece hashes are computed over the concatenated frames during that one pass; the bytes are then discarded.
Frame size is chosen near the piece length so a piece spans at most two frames.

The one creation pass is unavoidable (piece hashes must exist before anyone can download). For a closed range it
happens once, ever.

### 3. Serving a piece
WebTorrent takes a custom chunk store. Its `get(index, opts, cb)`:
1. map piece `index` -> byte range -> the 1-2 frames overlapping it (frame index);
2. for each frame: `SELECT <pinned columns> FROM <table> WHERE rowid > lo AND rowid <= hi ORDER BY rowid`
   (primary-key range seek), serialize with the pinned serializer, compress with the pinned codec;
3. check the result against `frame_sha1`; on match, slice and return.

A bounded in-memory LRU of recently produced frames (a few, capped in MB) absorbs the rarest-first pattern where
several peers request neighbouring pieces. It is a cache of frames, never of a seed.

### 4. Determinism (what must be pinned per seed)
- the **column list** at creation (a later migration adds columns; they must not appear in old seeds' bytes);
- the **serializer** (JSONL key order, number/NULL formatting) and its version;
- the **codec** (zstd implementation, version, level, frame boundaries from the index).
These are recorded with the seed. A seed whose recipe the running code can no longer reproduce is retired and
re-cut, never served approximately.

### 5. Invalidation: a changed row retires the seed (the maintainer, 2026-10-20: "re-derivation invalidates a seed. fine!")
Snapshots are append-only in normal operation, but not absolutely: re-derivation (`P2P` revisions design, board
#491) updates derived columns of old rows in place, and some tables may upsert.
- The **re-derive job retires every seed whose range covers a row it updated**, then the range is re-cut (a new
  infohash). The changed values also travel in the revisions seed.
- The **frame hash check** in step 3 is the backstop: any drift (an unexpected UPDATE, a codec change) fails the
  check, the seed is retired and re-cut, and the piece is not served. Never serve bytes that do not match.
- A table that turns out to be routinely mutable is marked non-on-demand and keeps its seeds short-lived; that is
  an explicit per-table decision, logged, not a silent fallback to file copies.

**Audit 2026-10-20 (19 seeded tables on dev-b):** in code, only `app_log` is not append-only: engine retention
deletes old rows (`src/worker/sqlite-worker.js` ~:223/:226). Its ranges must sit behind the retention horizon, or
its seeds stay short-lived. Every seeded `*_snapshot` table has no UPDATE/DELETE in engine or app code (the grep
hits were aggregates READING them). Writers outside code that DO change snapshot rows, all caught by the frame
hash check and each required to retire the covering seeds:
- the DISASTER-RECOVERY watermark reset (`UPDATE <t>_snapshot SET req_id='0' ...`);
- hand-run dev repairs (e.g. the 543 fb_comments rows);
- VACUUM / destructive table rebuilds (rowid renumbering: `_meta.p2p_range_reset:<t>`, P2P-RANGE-SEEDS.md);
- re-derivation (above).

### 6. DB cost and pacing
Serving reads share the single SQLite connection with capture. Frame reads run at low priority, one at a time,
yielding between frames (the same discipline as aggregates). A peer pulling a 40 GB range therefore costs hours
of background primary-key reads instead of 40 GB of disk.

**Open blocker to measure first:** the 10-09 commit measured seed streaming at ~50 rows/s on wide rows. At that
rate one 50k-row frame takes ~17 minutes to produce, which makes on-demand serving useless. Before building
step 3, profile that path (it is a PK range scan; 50 rows/s suggests per-row overhead, tiny batches or
serialization cost, not SQLite) and get frame production to well under a second.

### 7. What stays on disk
- seed metadata + frame index (small; rows in `p2p_seeds` or a sibling table);
- in-flight DOWNLOAD piece folders (a download's own staging, already destroyed on finish — 2026-10-17);
- nothing else for seeding. `p2p-seed-cache/` goes away once every seed serves on demand.

## Migration path
1. Measure and fix seed streaming throughput (section 6 blocker).
2. Frame index + independent frames at creation (new seeds only; existing cached seeds keep serving).
3. On-demand chunk store with frame hash check and LRU; switch new seeds to it.
4. Re-cut existing cached seeds as on-demand seeds range by range, deleting each cache file only after its
   replacement has served a verified piece.
5. Re-derive job retires covering seeds (with the revisions work, board #491).
6. Remove `p2p-seed-cache/` and the "drop seed caches" disk-emergency step.
