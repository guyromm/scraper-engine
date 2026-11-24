#!/usr/bin/env bash
# DAILY BACKUP DAEMON — a long-running tmux worker (same shape as ext-health.sh / app-dev.sh).
#
# Runs tools/daily-backup.sh ONCE PER DAY and records the outcome to $BACKUP_DIR/STATUS so a monitor
# can alarm on failure without re-running the backup itself. Sleeps in short increments so a Chrome
# restart / machine sleep can't make it miss a day silently.
#
# Start:  source ./tmux.sh && start backup      (after adding WORKERS[backup] to tmux.sh)
# or:     bash tools/backup-daemon.sh
set -uo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKUP_DIR="${BACKUP_DIR:-$DIR/.backups}"
STATUS="$BACKUP_DIR/STATUS"
RUN_HOUR="${RUN_HOUR:-4}"            # local hour to run (04:00 — quiet time for collection)
# RETRY WINDOW ENDS AT RUN_HOUR_END (2026-10-17). It used to retry every 10 min ALL DAY until today's .OK
# existed: a backup interrupted at 10:51 restarted a FULL multi-hour dump at 11:01, which at 12:40 reached the
# 33G real-estate table and froze the DB under host load (collection down until it was killed at 13:01).
# A failed night now waits for the next night's window; backup-monitor still reports the FAIL loudly.
RUN_HOUR_END="${RUN_HOUR_END:-9}"
mkdir -p "$BACKUP_DIR"

say() { echo "[backup-daemon $(date +%F\ %H:%M:%S)] $*"; }
say "started — will run daily at ${RUN_HOUR}:00 (BACKUP_DIR=$BACKUP_DIR)"

while true; do
  TODAY="$(date +%F)"
  HOUR="$(date +%-H)"
  # Run if we haven't produced today's backup yet AND we're at/after the scheduled hour.
  if [ ! -e "$BACKUP_DIR/$TODAY/.OK" ] && [ "$HOUR" -ge "$RUN_HOUR" ] 2>/dev/null && [ "$HOUR" -lt "$RUN_HOUR_END" ] 2>/dev/null; then
    say "running daily backup for $TODAY"
    if BACKUP_DIR="$BACKUP_DIR" bash "$DIR/tools/daily-backup.sh"; then
      SIZE=$(du -sh "$BACKUP_DIR/$TODAY" 2>/dev/null | cut -f1)
      printf 'OK %s %s %s\n' "$TODAY" "$(date +%H:%M:%S)" "${SIZE:-?}" > "$STATUS"
      say "backup OK ($SIZE)"
    else
      RC=$?
      printf 'FAIL %s %s rc=%s\n' "$TODAY" "$(date +%H:%M:%S)" "$RC" > "$STATUS"
      say "backup FAILED rc=$RC — STATUS marked FAIL (monitor should alarm)"
    fi
  fi
  sleep 600     # re-check every 10 min; the .OK marker makes the run idempotent per day
done
