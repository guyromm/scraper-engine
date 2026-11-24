# Shipped incremental `r` backup — design

Status: DRAFT for review. No code yet. Written 2026-09-20 after the 2026-09-18 incident, in which
the live OPFS DB reset to empty and the raw `r` captures since 2026-09-04 were **unrecoverable** —
because the offline r-backup had been disabled and its intended replacement (`rExportRun`) was never
scheduled or given a durable destination. This design makes incremental `r` backup a **real shipped
feature** (works for a consumer install with no shell / no CDP / no dev repo), so the raw source of
truth is never again protected only by a dev-env script that can silently stop.

## What we already have (do NOT rebuild)

- **`rExportRun` (src/worker/snapshot-transfer.js)** — a crash-safe, lock-yielding, incremental export
  of `r`. Walks `id > cursor` in bounded windows, compresses to zstd chunks, `yield`s between windows
  so capture interleaves, and records everything in the `r_retirement` ledger. `mode='backup'` exports
  + verifies + **keeps every row** (never deletes). This is solid; the feature is missing only two
  things around it: a SCHEDULE and a DURABLE DESTINATION.
- **`r_retirement` ledger** — one crash-safe row per backup/retire job (mode, id_from/id_to pinned at
  claim time, status lifecycle, rows_written/verified). A job interrupted by a crash is always
  discoverable and resumable. Reuse verbatim.
- **`sync_remote` / `sync-push` (exports #1-13)** — the extension already pushes snapshot tables to a
  PostgREST backend over HTTPS, incrementally by a watermark, INSERT-only role, ON CONFLICT idempotent,
  single-flight guard, 10-min alarm. This is the proven durable off-device sink. **r-backup should reuse
  this exact machinery**, not invent a new transport.

## The core constraint (already proven, do not relitigate)

`rExportRun`'s own comments state it: **OPFS cannot hold a real backup** (origin quota ~15.8 GB, and
OPFS is exactly what gets WIPED on the reset we are protecting against — so an OPFS sink is a RED LINE
(CLAUDE.md: "A BACKUP MUST LEAVE OPFS"). The export must land **off the browser origin**. The
first-class, shipped-consumer sink for that is a **browser DOWNLOAD** — it writes to the host machine's
filesystem, off OPFS, off the browser. We run a REAL (non-headless) browser, and an extension-initiated
download needs NO user gesture, NO shell, NO CDP, NO dev tooling — every consumer browser has it. The
current manual "export r" button already uses exactly this path (RetireView: createObjectURL(blob) + a
click). The ONLY thing missing is a SCHEDULE that fires that same download automatically.

## Design

### 1. Destination: a BROWSER DOWNLOAD to the host filesystem (primary, consumer-shipped)

The export streams to a file the browser writes to the host's Downloads (or a chosen subdir), OFF OPFS.

- Reuse the EXISTING download path the manual r-export already uses (dashboard page: assemble the
  streamed zstd chunks into a Blob → `URL.createObjectURL` → anchor click). No new `downloads` permission
  is needed (the current code works without it); if we want a fixed target subdir / conflict handling,
  adding the `downloads` permission + `chrome.downloads.download({ conflictAction:'uniquify' })` is the
  clean upgrade, but is optional.
- **File naming**: `r-backup-<YYYY-MM-DD>-from<lastId+1>-to<hiId>.jsonl.zst`, mirroring the offline
  `.backups/r/` naming so the SAME restore path (`rbackup:import` / `tools/restore-r-offline.mjs`) works
  unchanged. Incremental: each run exports `id > last_backed_up_id .. MAX(id)`; the watermark (last id
  successfully downloaded) is persisted in a `_meta` key or an `r_retirement` 'backup' row.
- **Streaming, not buffering**: `rExportRun` already emits bounded zstd chunks via `onChunk`. The download
  assembles them; for a large first run, prefer the streaming-download approach (a `WritableStream` to the
  download, or chunked File System Access if the user grants a directory) so we never buffer multi-GB in
  memory. (Detail to settle at implementation: current manual path Blob-buffers; fine for daily
  increments, but the FIRST full-history backup may need the streaming variant.)
- `id` is a real INTEGER PRIMARY KEY, so the incremental select is `WHERE id > $wm ORDER BY id` — a
  covering PK seek, no dedup window (unlike the snapshot exports, which need ROW_NUMBER dedup).
- **Where the file lands is the user's real filesystem** — survives uninstall / clear-site-data / OPFS
  reset / profile delete. That is the entire point.

### 1b. Optional secondary sink: HTTPS push to a backend (sync-remote), for off-SITE durability

A download protects against an OPFS/browser wipe but still lives on the same HOST. For users who want
off-MACHINE durability, ALSO offer `r` as a sync-remote target (same PostgREST transport as snapshot
exports #1-13): incremental by `id > last_pushed_id`, ON CONFLICT(id) DO NOTHING, backend table mirroring
`r`'s full column set (id, ts, req_h, resp_h, s, v, url, method, page_url, tab_id, browser_ip,
user_agent, req_body, op, app, origin, src_id, nbytes — verified vs the live `r` DDL 2026-09-20). This is
OPTIONAL and additive — the download is the baseline every consumer gets; the remote push is for those
who provision a backend. Both are off-OPFS; neither is the OPFS red line.

### 2. Schedule: a service-worker `chrome.alarms` job (the shipped trigger)

- New SW alarm `r-backup`, daily (`periodInMinutes: 1440`). On fire: if r-backup is enabled and no
  r-backup job is in flight, claim an `r_retirement` mode='backup' row for `id > last_backed_up_id ..
  MAX(id)` and run `rExportRun`, routing its chunks to the DOWNLOAD sink (and, if configured, the
  sync-remote push).
- The download must be initiated from a PAGE context (SW cannot create object URLs / anchor clicks). So
  the alarm wakes the dashboard-host page (already the offscreen/host pattern the exports use) OR uses
  `chrome.downloads` from the SW directly (needs the `downloads` permission — the cleaner shipped route,
  since it does not depend on a page being open). RECOMMEND: add the `downloads` permission and drive the
  scheduled backup via `chrome.downloads.download` from the SW, so it runs with no page open — the true
  unattended consumer path. Keep the page-context blob-download for the manual button.
- Single-flight: reuse `_rbackupInFlight` (sqlite-worker.js — at most one export at a time). The alarm
  no-ops if busy.
- Re-registers on boot like every other alarm (survives restart), so it cannot silently stop the way the
  tmux script did. **This is the whole point: a shipped alarm can't be "switched off to reduce noise" or
  die with a dev session.**

### 3. Retention / volume

- `mode='backup'` never deletes from `r` — backups are purely additive off-device. Local `r` volume is a
  SEPARATE concern already handled by `cleanup-r` / r-retirement `mode='retire'` (which requires a
  verified export first). Keep them independent: backup protects data; retire manages local size. A
  retire job should refuse to run for an id range that has not yet been backup-EXPORTED (verified
  downloaded, and/or remote-ACKed if the remote tier is on) — the same "export+verify before delete"
  invariant `rExportRun` already enforces, extended so "verified" means "landed off-OPFS".

### 4. Monitoring (already half-shipped)

- The backup-freshness watchdog added to `tools/ext-health.sh` on 2026-09-19 alarms if backups go stale.
  Extend it (or add an in-extension check) to also assert the r-backup watermark (last downloaded id) is
  advancing — an r-backup that stops must scream, since a silent stop is exactly what caused the loss.
  For a shipped consumer, this check belongs IN the extension (an alarm that notifies), not the dev
  script — mirror how sync_remote_state.last_error already surfaces a stuck export. The dev-side check
  (does a fresh `r-backup-*.jsonl.zst` exist in the download dir?) stays too, for the operator.

## Why not the alternatives (record so we don't revisit)

- **Offline OPFS copy-then-dump** (`r-backup-daily.sh`): TESTED 2026-09-20 and FAILED — the OPFS file is
  40 GB on ext4 (no reflink), so the "fast copy" is a full byte copy that stalled ~32 GB and held Chrome
  down 3+ minutes = a nightly collection outage. Not viable at this DB size, and it is a dev-only crutch
  (needs a shell + Chrome stop) that a consumer can never run. Permanently rejected.
- **Leaving `r` in OPFS / backing OPFS into OPFS**: OPFS is precisely what the reset/uninstall/clear
  wipes. A "backup" on the same doomed medium is not a backup — it is the mistake that created the
  incident. HARD RED LINE (CLAUDE.md 2026-09-21). Never.
- **(Corrected 2026-09-21 — I was wrong to reject this) The DOWNLOAD sink is NOT rejected — it is the
  PRIMARY sink.** My earlier draft claimed a browser download "needs a user gesture / is useless
  unattended / no place to land for a headless consumer." That was flat wrong: we run a real non-headless
  browser, an extension-initiated download needs NO gesture, it lands on the host filesystem (off OPFS,
  the whole point), and a consumer browser's download capability is exactly the off-device path a consumer
  install has WITHOUT any dev tooling. The "no CDP/shell/tmux" consumer constraint is about DEV tooling,
  not about downloads. Download is the baseline; the remote push (§1b) is an optional off-machine tier.

## Deploy risk (must be respected)

Wiring the SW alarm + the download/remote sink is an ENGINE change → needs `./build.sh`, whose Chrome
restart can trigger the dev-mode-disable flap (that flap is what reset the DB on 2026-09-18). So:
- Build DELIBERATELY, not reactively. Verify snapshots+config are freshly backed up first.
- Watch the restart; be ready to recover (the recovery recipe is in memory: db-reset-recovery-2026-09-18).
- Consider doing it right after a known-good daily backup completes, so a worst-case reset loses the least.

## Open questions for the user

1. Download target — plain Downloads dir, or add the `downloads` permission to steer files into a fixed
   subdir (e.g. `Downloads/scraper-engine-r-backups/`) with `conflictAction:'uniquify'`? The permission also lets
   the SCHEDULED backup run with NO dashboard page open (drive it from the SW), which is the cleaner
   unattended path — recommend adding it.
2. Cadence — daily default. `r` grows fast (full bodies), so daily increments keep each download modest;
   the FIRST run is a full-history dump (large) and may want the streaming-download variant.
3. Enable the optional remote tier (§1b) too, for off-MACHINE durability (a download still lives on the
   same host)? If yes: reuse classifier with a new `r` table + INSERT-only role, or a separate host given
   `r`'s size? And backend retention — keep `r` indefinitely off-device, or age it out there (archival)?
