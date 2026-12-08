#!/bin/bash
# r-restore-verify.sh <lo> <hi> — RESTORE TEST GATE for r-retire (the maintainer 12-07, #7859; board #8287, #188/2).
# Before live r ids [lo, hi) are deleted, prove their offsite copy restores: pull every r-backup segment covering the range
# from this host's box (.dev-instance.json rbackupRemote), restore them into a scratch SQLite with
# tools/restore-r-offline.mjs, and require:
#   1. every segment restores (no zstd error, no unparsable line);
#   2. each covering r_retirement backup record's rows_verified equals the rows of its id range in the restore;
#   3. the restore holds exactly as many rows in [lo, hi) as live r does, and 20 random ids have the same ts/op/length(v).
# PASS (exit 0) appends a line to <remote>/README.md (the restore-test log) and to .monitor-heartbeats/r-restore-verify.log.
# Anything else exits non-zero and r-retire deletes nothing. Read-only on the live DB (PK-range reads only).
set -u
LO="$1"; HI="$2"
DIR="$(cd "$(dirname "$0")/.." && pwd)"; cd "$DIR" || exit 9
LOG="$DIR/.monitor-heartbeats/r-restore-verify.log"
say() { echo "$(date -u +%FT%TZ) [restore-verify $LO-$HI] $*" | tee -a "$LOG"; }
q() { node tools/db.mjs -tA "$1" 2>&1; }
REMOTE="$(node -e 'try{const v=require(process.argv[1]).rbackupRemote;if(v)console.log(v)}catch{}' "$DIR/.dev-instance.json")"
[ -n "$REMOTE" ] || { say "FAIL: no rbackupRemote on this host"; exit 3; }
W="$(mktemp -d "${TMPDIR:-/tmp}/r-restore-verify.XXXXXX")"; trap 'rm -rf "$W"' EXIT
q "SELECT id_from||' '||id_to||' '||rows_verified FROM r_retirement WHERE mode='backup' AND status='done' AND id_to > $LO AND id_from < $HI ORDER BY id_from" > "$W/recs"
grep -qE '^[0-9]+ [0-9]+ [0-9]+$' "$W/recs" || { say "FAIL: could not read backup records ($(head -c 120 "$W/recs"))"; exit 4; }
# the box names a record (id_from, id_to] as ...-from<id_from+1>-to<id_to>.jsonl[ (n)].zst
timeout 600 rclone lsf "$REMOTE" --include '*-r-backup-*-from*-to*.zst' > "$W/box" 2>/dev/null || { say "FAIL: cannot list $REMOTE"; exit 5; }
: > "$W/want"; miss=0
while read -r a b n; do
  f=$(grep -E -- "-from$((a + 1))-to${b}\.jsonl( \([0-9]+\))?\.zst$" "$W/box" | head -1)
  [ -n "$f" ] && echo "$f" >> "$W/want" || { miss=$((miss + 1)); say "missing on box: record ($a,$b]"; }
done < "$W/recs"
[ "$miss" -eq 0 ] || { say "FAIL: $miss record(s) have no segment on the box"; exit 6; }
mkdir -p "$W/seg"
timeout 1800 rclone copy "$REMOTE" "$W/seg" --files-from "$W/want" --transfers 4 2>>"$LOG" || { say "FAIL: download"; exit 7; }
nf=0; while IFS= read -r -d '' f; do
  node --no-warnings tools/restore-r-offline.mjs "$f" "$W/r.sqlite" >/dev/null 2>>"$LOG" || { say "FAIL: restore of $(basename "$f")"; exit 8; }
  nf=$((nf + 1)); done < <(find "$W/seg" -name '*.zst' -print0)
bad=0
while read -r a b n; do
  got=$(sqlite3 "$W/r.sqlite" "SELECT COUNT(*) FROM r WHERE id > $a AND id <= $b")
  [ "$got" = "$n" ] || { bad=$((bad + 1)); say "record ($a,$b]: rows_verified $n, restored $got"; }
done < "$W/recs"
[ "$bad" -eq 0 ] || { say "FAIL: $bad record count mismatch(es)"; exit 10; }
live=$(q "SELECT COUNT(*) FROM r WHERE id >= $LO AND id < $HI")
rest=$(sqlite3 "$W/r.sqlite" "SELECT COUNT(*) FROM r WHERE id >= $LO AND id < $HI")
case "$live" in *[!0-9]*|'') say "FAIL: live count unreadable ($live)"; exit 11;; esac
[ "$live" = "$rest" ] || { say "FAIL: live has $live rows in range, restore has $rest"; exit 12; }
sbad=0; for id in $(sqlite3 "$W/r.sqlite" "SELECT id FROM r WHERE id >= $LO AND id < $HI ORDER BY random() LIMIT 20"); do
  a=$(sqlite3 "$W/r.sqlite" "SELECT ts||'|'||IFNULL(op,'')||'|'||length(v) FROM r WHERE id=$id")
  b=$(q "SELECT ts||'|'||IFNULL(op,'')||'|'||length(v) FROM r WHERE id=$id")
  [ "$a" = "$b" ] || { sbad=$((sbad + 1)); say "spot $id: restore '$a' live '$b'"; }
done
[ "$sbad" -eq 0 ] || { say "FAIL: $sbad of 20 spot checks differ"; exit 13; }
line="| $(date -u +%F) | $LO – $((HI - 1)) | $nf | **PASS** (r-retire gate): $(wc -l < "$W/recs") records match; $rest rows = live; 20/20 spot checks equal |"
timeout 120 rclone copyto "$REMOTE/README.md" "$W/README.md" 2>/dev/null && echo "$line" >> "$W/README.md" && timeout 120 rclone copyto "$W/README.md" "$REMOTE/README.md" 2>/dev/null \
  || say "warning: README on the box not updated"
say "PASS: $nf segments, $(wc -l < "$W/recs") records, $rest rows"
exit 0
