#!/usr/bin/env bash
# Rolling retirement of LIVE raw captures (r) older than rRetireDays (.dev-instance.json, opt-in per host) on dev-b (the maintainer, 2026-10-26: "Rolling
# 14 days"; first one-off cut 2026-10-23, board #735/#36). r BACKUPS ARE NEVER TOUCHED (CLAUDE.md hard rule): this only
# deletes rows from the live DB, and only ids that verified r-backup jobs already cover with no gap (r_retirement rows
# status='done', rows_verified > 0 — the off-device backups that rbackup-offload moves to the storage box with an MD5
# check). Anything not covered stays live. Paced primary-key deletes (50 rows, 3 s apart) so capture keeps the
# connection; halts on an error, on Chrome being down, or on 3 slow batches in a row. One pass a day.
# Run as a tmux worker (WORKERS[r-retire]).
set -u
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"; cd "$DIR"
# OPT-IN PER HOST (agent-a #913): the retention window comes ONLY from this host's .dev-instance.json "rRetireDays"
# (gitignored, per instance), set by the host owner's decision. Absent/0 = never deletes; the worker just heartbeats.
# A plain WORKERS entry must never start deleting on a host that merely integrated the engine.
rr_days() { node -e 'try{const d=require(process.argv[1]).rRetireDays;console.log(Number.isInteger(d)&&d>=1?d:0)}catch{console.log(0)}' "$DIR/.dev-instance.json" 2>/dev/null || echo 0; }
DAYS=$(rr_days); STEP=200; HB="$DIR/.monitor-heartbeats/r-retire"
say() { echo "[r-retire $(date -u +%F' '%T)] $*"; }
escalate() { say "ALERT: $*"; bash "$DIR/tools/notify-agent.sh" "R-RETIRE: $*" 2>/dev/null || true; }
q() { timeout 120 ./psql -tA "$1" 2>&1; }
mkdir -p "$(dirname "$HB")"

# id of the first r row at or after the cutoff time, by binary search on the primary key (ts is not indexed; ids grow with ts)
# A FAILED PROBE MUST NEVER MOVE THE CUTOFF (2026-10-28). The search compared ts as text, so a probe that returned nothing
# (DB briefly unreachable right after a build) sorted as 'older than the cutoff' and pushed it up to a row only 3 days
# old (id 1,591,789 instead of 1,282,364); the pass was stopped before it reached newer rows. Now every probe must return
# a real timestamp or the pass aborts, and the result is checked at both edges. The DELETE also filters ts < want, so
# even a wrong cutoff can never remove a row inside the window.
is_ts() { [[ "$1" =~ ^20[0-9][0-9]-[0-9][0-9]-[0-9][0-9]\ [0-9][0-9]:[0-9][0-9]:[0-9][0-9] ]]; }
cutoff_id() {
  local lo hi mid ts before at
  lo=$(q "SELECT MIN(id) FROM r"); hi=$(q "SELECT MAX(id) FROM r")
  # Check EACH value (12-06): a "$lo$hi" test let an empty MIN(id) through when only that read timed out (the weekly
  # quick_check held the DB), so the edge probes ran as "id < AND ..." and logged SQL syntax errors.
  case "$lo" in *[!0-9]*|'') echo ""; return;; esac
  case "$hi" in *[!0-9]*|'') echo ""; return;; esac
  while [ "$lo" -lt "$hi" ]; do
    mid=$(( (lo + hi) / 2 ))
    # NULL-ts rows are skipped (2026-11-05, agent-b #1576): the 10-30 restore left thousands of r rows without a ts
    # (dev-b: every row 1,357,935-1,635,108), and a probe landing on one made the whole pass abort. It's a PK range walk
    # past a few thousand rows, still cheap; the DELETE sweeps the NULL-ts rows with their neighbours.
    ts=$(q "SELECT ts FROM r WHERE id >= $mid AND ts IS NOT NULL ORDER BY id LIMIT 1")
    is_ts "$ts" || { echo ""; return; }
    if [[ "$ts" < "$WANT" ]]; then lo=$((mid + 1)); else hi=$mid; fi
  done
  before=$(q "SELECT ts FROM r WHERE id < $lo AND ts IS NOT NULL ORDER BY id DESC LIMIT 1"); at=$(q "SELECT ts FROM r WHERE id >= $lo AND ts IS NOT NULL ORDER BY id LIMIT 1")
  { [ -z "$before" ] || { is_ts "$before" && [[ "$before" < "$WANT" ]]; }; } && is_ts "$at" && ! [[ "$at" < "$WANT" ]] || { echo ""; return; }
  echo "$lo"
}

# highest id up to which verified backup jobs cover r with no gap (from the lowest live id)
covered_to() {
  q "WITH j AS (SELECT CAST(id_from AS INTEGER) f, CAST(id_to AS INTEGER) t FROM r_retirement
       WHERE status='done' AND CAST(rows_verified AS INTEGER) > 0 ORDER BY f),
     o AS (SELECT f, t, MAX(t) OVER (ORDER BY f ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) pm FROM j)
     SELECT COALESCE(MIN(CASE WHEN pm IS NOT NULL AND f > pm + 1 THEN pm END), MAX(t)) FROM o"
}

retire_pass() {
  local cut cov end lo hi s ms out slow=0 n=0
  WANT=$(date -u -d "-$DAYS days" '+%F %T')
  cut=$(cutoff_id); cov=$(covered_to)
  # Check EACH value (2026-11-01): testing "$cut$cov" let an empty cutoff through whenever the coverage was a number,
  # so a pass whose cutoff probe failed logged "done (0 batches)", counted as the day's pass and retried only 24 h later.
  case "$cut" in *[!0-9]*|'') say "could not read the cutoff id (DB busy/unreachable?), retrying in 10 min"; return 1;; esac
  case "$cov" in *[!0-9]*|'') say "could not read backup coverage (DB busy/unreachable?), retrying in 10 min"; return 1;; esac
  end=$cut; [ "$cov" -lt "$end" ] && { escalate "backup coverage ends at id $cov, below the ${DAYS}-day cutoff $cut: retiring only up to $cov; check the r backup"; end=$((cov + 1)); }
  lo=$(q "SELECT MIN(id) FROM r")
  [ "$lo" -ge "$end" ] && { say "nothing older than ${DAYS} days (min id $lo, cutoff $cut)"; return; }
  # RESTORE TEST GATE (the maintainer 12-07, #7859; board #8287): delete only after this pass's own range restores from the box
  # (tools/r-restore-verify.sh: every segment restores, record counts match, restore = live count, 20 spot checks).
  # A failed gate deletes nothing, alerts, and counts as the day's pass (no hourly 800 MB re-download loop).
  if ! bash "$DIR/tools/r-restore-verify.sh" "$lo" "$end" >/dev/null 2>&1; then
    escalate "restore test FAILED for r ids [$lo, $end): nothing deleted today (see .monitor-heartbeats/r-restore-verify.log)"
    date +%s > "$DIR/.r-retire-last"; return 1
  fi
  say "retiring r ids [$lo, $end) — older than ${DAYS} days (ts < $WANT, cutoff id $cut), backups verified to $cov"
  while [ "$lo" -lt "$end" ]; do
    hi=$((lo + STEP)); [ "$hi" -gt "$end" ] && hi=$end
    # ts IS NULL too (2026-11-05): 1,228 rows the 10-30 restore put back without a ts sat below the cutoff id forever,
    # since NULL < '$WANT' is never true. They are inside the batch's id range, which is below the cutoff id and inside
    # the verified backup coverage (checked above), so they are as old and as backed-up as their neighbours.
    s=$(date +%s%N); out=$(q "DELETE FROM r WHERE id >= $lo AND id < $hi AND (ts < '$WANT' OR ts IS NULL)"); ms=$(( ($(date +%s%N) - s) / 1000000 ))
    if echo "$out" | grep -qiE "error|No Chrome"; then escalate "halted at id $lo: ${out:0:120} (retrying in 10 min)"; return 1; fi
    if [ "$ms" -gt 15000 ]; then slow=$((slow + 1)); [ "$slow" -ge 3 ] && { escalate "halted at id $lo: 3 slow batches in a row (retrying in 10 min)"; return 1; }; sleep 30; else slow=0; fi
    lo=$hi; n=$((n + 1)); touch "$HB"; sleep 3
  done
  say "done: r now starts at id $(q 'SELECT MIN(id) FROM r') ($n batches)"
}

if [ "$DAYS" -lt 1 ]; then
  say "NOT ENABLED on this host (.dev-instance.json has no rRetireDays): no live r is ever deleted here; idling with a heartbeat"
  while true; do touch "$HB"; sleep 600; DAYS=$(rr_days); [ "$DAYS" -ge 1 ] && { say "rRetireDays=$DAYS set; restart this worker to enable it"; }; done
fi
say "watching: retire live r older than ${DAYS} days once a day (rRetireDays in .dev-instance.json), only ids covered by verified r backups"
while true; do
  touch "$HB"
  last=$(cat "$DIR/.r-retire-last" 2>/dev/null || echo 0)
  if [ $(( $(date +%s) - last )) -ge 86400 ]; then
    # only a COMPLETED pass counts for the day: a halted one (Chrome restart, DB error) retries on the next 10-min tick
    retire_pass && date +%s > "$DIR/.r-retire-last"
  fi
  sleep 600
done
