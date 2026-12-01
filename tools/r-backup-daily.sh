#!/usr/bin/env bash
# DAILY INCREMENTAL r BACKUP (offline, dev/operator).
#
# WHY offline: the in-extension rExportRun wedges the single SQLite connection, so we read the raw `r`
# table straight from the OPFS DB file instead.
#
# COPY-THEN-DUMP (2026-09-04) — the pause is now SECONDS, not minutes. The OPFS file must be read with
# Chrome STOPPED (SAH-pool handles released) for a clean, non-torn image. But we do NOT need Chrome
# stopped for the whole DUMP — only for the COPY. So: stop chrome → cp the OPFS file (a few seconds,
# ~600MB/s) → START CHROME IMMEDIATELY (collection resumes) → then dump/compress from the private COPY
# while collection runs. Previously the dump ran with Chrome down for ~15.5 min, which looked exactly
# like a crash to ext-health and cost 15 min of collection every day. Now the pause is just the copy.
#
# Chrome is only ever `chrome-linux64/chrome` (CfT); this NEVER touches Firefox or system Chrome.
#
# Output: $BACKUP_DIR/r/<YYYY-MM-DD>-from<N>.ndjson.zst  + advances $BACKUP_DIR/r/watermark
# Restore: feed the NDJSON.zst files (in id order) via rbackup:import or tools/restore-r-offline.mjs.
set -uo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKUP_DIR="${BACKUP_DIR:-$DIR/.backups}"
RDIR="$BACKUP_DIR/r"
WM="$RDIR/watermark"
KEEP_DAYS="${KEEP_R_DAYS:-30}"
mkdir -p "$RDIR"
say() { echo "[$(date +%H:%M:%S)] r-backup: $*"; }

DBFILE="$(find "$DIR/.cft-profile/Default/File System" -type f -size +1M -printf '%s\t%p\n' 2>/dev/null | sort -rn | head -1 | cut -f2)"
if [ -z "$DBFILE" ]; then say "FATAL: no OPFS DB file found"; exit 2; fi

LAST_ID="$(cat "$WM" 2>/dev/null || echo 0)"; [ -z "$LAST_ID" ] && LAST_ID=0

# A private copy of the OPFS file lives here; the dump reads from it, not the live file.
WORKDIR="$(mktemp -d "${TMPDIR:-/tmp}/rbak.XXXXXX")"
COPY="$WORKDIR/opfs-copy.bin"
cleanup() { rm -rf "$WORKDIR" 2>/dev/null; }
trap cleanup EXIT

# Mark the backup as running so ext-health can distinguish this planned pause from a real crash.
echo "RUNNING $(date +%s)" > "$BACKUP_DIR/.r-backup-running"

# --- THE PAUSE (seconds): stop chrome → copy the OPFS file → start chrome ---
say "pausing collection for a fast OPFS copy (seconds, not the whole dump)"
PAUSE_START=$(date +%s)
if command -v tmux >/dev/null 2>&1; then
  ( cd "$DIR" && export DISPLAY="${DISPLAY:-:0}" && source ./tmux.sh >/dev/null 2>&1 && CHROME_IGNORE_BACKUP=1 stop chrome >/dev/null 2>&1 ) || true
fi
# ensure the CfT chrome is fully down so SAH handles are released (never touch other browsers)
for pid in $(pgrep -f 'chrome-linux64/chrome' 2>/dev/null); do
  tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -q 'chrome-linux64/chrome' && kill -9 "$pid" 2>/dev/null
done
sleep 2

# FAST COPY of the whole OPFS file (SAH header + payload) while chrome is down. cp is ~1-2s for GBs.
cp --reflink=auto "$DBFILE" "$COPY" 2>/dev/null || cp "$DBFILE" "$COPY"
COPY_OK=$?

# START CHROME IMMEDIATELY — collection resumes now; the dump below runs against the COPY.
if command -v tmux >/dev/null 2>&1; then
  ( cd "$DIR" && export DISPLAY="${DISPLAY:-:0}" && source ./tmux.sh >/dev/null 2>&1 && CHROME_IGNORE_BACKUP=1 start chrome >/dev/null 2>&1 ) || true
fi
rm -f "$BACKUP_DIR/.r-backup-running"
PAUSE_SECS=$(( $(date +%s) - PAUSE_START ))
say "collection resumed — pause was ${PAUSE_SECS}s (copy $(du -h "$COPY" 2>/dev/null | cut -f1))"

if [ "$COPY_OK" -ne 0 ] || [ ! -s "$COPY" ]; then say "FATAL: OPFS copy failed"; exit 3; fi

# --- THE DUMP (chrome is UP again; reads the private copy, cannot affect collection) ---
STAMP="$(date +%F)"
OUT="$RDIR/${STAMP}-from$((LAST_ID + 1)).ndjson.zst"
say "dumping r rows with id > $LAST_ID from the copy → $(basename "$OUT")"
if node "$DIR/tools/backup-r-offline.mjs" --out "$OUT" --id-from "$((LAST_ID + 1))" --dbfile "$COPY" 2>&1 | sed 's/^/  /'; then
  NEWMAX="$(zstd -dc "$OUT" 2>/dev/null | tail -1 | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s.trim()).id)}catch{console.log("")}})')"
  if [ -n "$NEWMAX" ]; then echo "$NEWMAX" > "$WM"; say "watermark → $NEWMAX"; else say "no new rows (watermark unchanged at $LAST_ID)"; rm -f "$OUT"; fi
else
  say "DUMP FAILED"; RC=1
fi

# Retention: keep the last $KEEP_DAYS of daily r dumps (never delete the watermark).
ls -1t "$RDIR"/20??-??-??-*.ndjson.zst 2>/dev/null | tail -n +$((KEEP_DAYS + 1)) | while read -r old; do
  say "retention: removing $(basename "$old")"; rm -f "$old"
done

say "done"
exit "${RC:-0}"
