#!/bin/bash
# rbackup-offload.sh — MOVE raw-capture backup segments off this disk to the instance's own remote storage (rclone).
#
# WHY (2026-10-13): the r-backup segments (~/Downloads/scraper-engine-r-backups, ~20 GB/day) share the volume with
# the live OPFS DB; at 92% used the disk had ~3 days left, and a FULL disk wipes OPFS (2026-10-04). CLAUDE.md:
# r backups are NEVER deleted — disk pressure is solved by MOVING them. The destination is an rclone remote this
# instance was given (REMOTE / .dev-instance.json rbackupRemote; it must support MD5, e.g. sftp with md5sum).
#
# WHAT A "MOVE" MEANS HERE — a local segment is removed ONLY after its remote copy's MD5 equals the local MD5:
#   1. pick finished segments (*.zst, no .crdownload) older than KEEP_LOCAL_H (recent ones stay local: fast
#      restore + backup-monitor's freshness check reads the newest local segment)
#   2. hardlink each into STAGING as <user>@<host>-<name> (same filesystem → no extra space; the user asked
#      for the user@host prefix on uploaded files)
#   3. rclone copy STAGING → REMOTE
#   4. rclone check (MD5, one-way) STAGING vs REMOTE; for every file reported MATCHING, remove the original and
#      its staging link. Anything else stays local and is reported.
# Remote layout: <REMOTE>/<user>@<host>-<original name>
# Restore from the box: rclone copy <REMOTE>/ <dir> --include '<user>@<host>-*'
DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )/.." && pwd )"
SRC="${SRC:-${R_BACKUP_DIR:-$HOME/Downloads/scraper-engine-r-backups}}"   # R_BACKUP_DIR: the one knob shared with backup-monitor/ext-health
STAGING="${STAGING:-$HOME/Downloads/.r-offload-staging}"
# PER-INSTANCE DESTINATION (2026-10-19): each host offloads to the storage it was given — never another host's
# box (CLAUDE.md "never reuse access"). REMOTE env > .dev-instance.json "rbackupRemote". No built-in default
# (2026-11-08, #185: the public tree names no host's storage): an instance without one keeps its r backups local only.
if [ -z "${REMOTE:-}" ] && [ -f "$DIR/.dev-instance.json" ]; then
  REMOTE="$(node -e 'try{const v=require(process.argv[1]).rbackupRemote;if(v)console.log(v)}catch{}' "$DIR/.dev-instance.json" 2>/dev/null)"
fi
REMOTE="${REMOTE:-}"
PREFIX="${PREFIX:-$(whoami)@$(hostname)-}"
# How long finished segments stay local before moving: KEEP_LOCAL_H env > .dev-instance.json "rbackupKeepLocalH" > 48.
# A host short on disk keeps fewer hours locally; the segments still all go to its box (moved, md5-verified, never deleted).
if [ -z "${KEEP_LOCAL_H:-}" ] && [ -f "$DIR/.dev-instance.json" ]; then
  KEEP_LOCAL_H="$(node -e 'try{const v=require(process.argv[1]).rbackupKeepLocalH;if(v)console.log(v)}catch{}' "$DIR/.dev-instance.json" 2>/dev/null)"
fi
KEEP_LOCAL_H="${KEEP_LOCAL_H:-48}"
INTERVAL="${INTERVAL:-1800}"
HB="$DIR/.monitor-heartbeats/rbackup-offload"
say() { echo "[rbackup-offload $(date +%H:%M:%S)] $*"; }
OFFLOADED_MARK="$DIR/.monitor-heartbeats/.rbackup-newest-offloaded"   # read by tools/ext-health.sh
escalate() { bash "$DIR/tools/notify-agent.sh" "R-BACKUP OFFLOAD: $*" >/dev/null 2>&1 || true; say "ESCALATED: $*"; }
source "$DIR/tools/lib-rclone-auth.sh"   # auth_gate: one login per cycle, a growing pause on a refusal
mkdir -p "$STAGING" "$(dirname "$HB")"
if [ -z "$REMOTE" ]; then
  # Not configured: say so once, loudly, and keep heartbeating so the meta-monitor sees a live worker, not a dead one.
  escalate "no offload remote configured (REMOTE env / .dev-instance.json rbackupRemote): r backups stay on this host only, and disk use grows with them"
  while true; do touch "$HB"; say "idle: no offload remote configured"; sleep "$INTERVAL"; done
fi

while true; do
  touch "$HB"
  # 1+2: stage eligible segments as prefixed hardlinks
  n=0
  while IFS= read -r -d '' f; do
    b=$(basename "$f")
    if [ ! -e "$STAGING/$PREFIX$b" ]; then ln "$f" "$STAGING/$PREFIX$b" && n=$((n+1)); fi
  # -H: SRC may be a symlink to the real dir (an older default name kept as a link). Without it find lists the link itself,
  # never a file under it, and this loop reported 'nothing to offload' for 7 days (11-24 to 12-01) while 1,235 segments
  # waited.
  done < <(find -H "$SRC" -maxdepth 1 -type f -name '*.zst' -mmin +$(( KEEP_LOCAL_H * 60 )) -print0)
  staged=$(find "$STAGING" -maxdepth 1 -type f | wc -l)
  if [ "$staged" -eq 0 ]; then say "ok: nothing older than ${KEEP_LOCAL_H}h to offload"; sleep "$INTERVAL"; continue; fi
  say "staged $staged segment(s) ($n new) — uploading to $REMOTE"

  # 3: upload, only after one clean login (auth_gate: a refused login pauses this worker instead of retrying)
  if ! auth_gate "$REMOTE" rbackup-offload; then touch "$HB"; sleep "$INTERVAL"; continue; fi
  if ! out=$(rclone copy "$STAGING" "$REMOTE" --transfers 4 --checkers 8 --retries 3 2>&1); then
    escalate "upload FAILED ($staged staged, nothing removed locally): $(echo "$out" | tail -1 | cut -c1-200)"
  fi

  # 4: verify by MD5 and remove only verified originals
  # HASHES MUST ACTUALLY BE COMPARED (2026-10-19). With a remote that has no hash (sftp port 22 /
  # md5sum_command = none — one instance's config until 2026-10-19) `rclone check` logs "No common hash found" and
  # reports files as MATCHING on SIZE ALONE, so ~2,800 segments were deleted locally after a size-only check.
  # A run that could not compare hashes deletes NOTHING and escalates; fix the remote (port 23 + md5sum).
  rep=$(mktemp); chk=$(rclone check "$STAGING" "$REMOTE" --one-way --combined "$rep" 2>&1)
  if echo "$chk" | grep -qiE "no common hash|hashes could not be checked"; then
    rm -f "$rep"
    escalate "MD5 NOT AVAILABLE on $REMOTE (rclone check fell back to size-only) — NOTHING deleted locally. Configure the remote with port 23 + md5sum_command md5sum."
    touch "$HB"; sleep "$INTERVAL"; continue
  fi
  moved=0; bad=0; freed=0
  while IFS= read -r line; do
    st=${line:0:1}; name=${line:2}
    [ -z "$name" ] && continue
    if [ "$st" = "=" ]; then
      orig="$SRC/${name#$PREFIX}"
      sz=$(stat -c %s "$STAGING/$name" 2>/dev/null || echo 0)
      # Remember the newest segment that left this host VERIFIED, with its own mtime, so ext-health can tell a backup
      # that moved off (nothing local after rbackupKeepLocalH) from a backup that stopped (2026-11-06: a 12 h keep-local
      # emptied the dir and ext-health fell back to a 2026-09-04 legacy file: "1532h stale").
      if [ -e "$orig" ] && [ "$(stat -c %Y "$orig")" -gt "$(stat -c %Y "$OFFLOADED_MARK" 2>/dev/null || echo 0)" ]; then
        echo "$name" > "$OFFLOADED_MARK" && touch -r "$orig" "$OFFLOADED_MARK"
      fi
      rm -f "$orig" "$STAGING/$name" && moved=$((moved+1)) && freed=$((freed+sz))
    else
      bad=$((bad+1))
    fi
  done < "$rep"
  rm -f "$rep"
  say "moved $moved segment(s) ($((freed/1024/1024/1024)) GB freed), $bad not verified (kept local)"
  [ "$bad" -gt 0 ] && escalate "$bad segment(s) uploaded but NOT verified by MD5 — kept locally, will retry next cycle (check said: $(echo "$chk" | grep -iE 'error|fail' | grep -v ' 0 differences' | head -1 | cut -c1-200))"
  touch "$HB"
  sleep "$INTERVAL"
done
