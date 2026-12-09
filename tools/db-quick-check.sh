#!/bin/bash
# db-quick-check.sh — run PRAGMA quick_check on the live extension DB, unattended, and report the result to the agent.
#
# WHY (board #188/1, 11-10): the in-place integrity check needs an off-peak slot (it holds the extension's single
# SQLite connection for the whole run, so capture stops), and twice the slot was missed because it depended on the
# agent acting on a reminder at 00:00Z. A cron entry now runs THIS script at the slot; the agent only reads the result.
#
# Usage: tools/db-quick-check.sh [table]   (no argument = every table, or the whole DB with QC_MODE=whole)
# Writes .db-quick-check/<UTC stamp>.log (start/end, duration, the quick_check output, the capture gap measured from
# r's newest ts before vs after) and escalates the summary through notify-agent.sh. One-shot: not a worker.
# Needs CfT_PORT (Chrome CDP port) in the environment when it isn't the default.
# Environment (#188/2):
#   QC_MODE=tables|whole  (no table argument only; default 'tables', rev 2 of review #126, 11-22). 'tables' checks each
#                    table on its own with pragma_quick_check('<t>') (the table and its indexes), skipping QC_IGNORE
#                    tables, one statement per table, so capture gets the connection back between tables. 'whole' is
#                    the old whole-DB form. Why 'tables' is the default: whole-DB quick_check stops REPORTING at 100
#                    errors and the frozen __corrupt table alone uses all 100 (11-17), so nothing else was proven; the
#                    error cap cannot be raised on SQLite 3.53, whose table-valued pragma_quick_check(N) takes N as a
#                    TABLE name ("no such table: 100000", review #126 comment #19). Cost of 'tables': the whole-DB-only
#                    checks (free list, page accounting) are not run.
#   QC_IGNORE=REGEX  table names whose errors are known and expected (default '__corrupt$': the tables kept frozen after
#                    a rebuild, never dropped). 'tables' mode skips them; 'whole' mode maps each "Tree <root>" error to
#                    its table through sqlite_master and is ok only when every error is in an ignored table (errors with
#                    no tree, e.g. free-list or page-count errors, are never ignored).
#   QC_NOTIFY=always|fail  'fail' = escalate only when the verdict is not ok (for the recurring cron run).
#   QC_TASK=label    the board task named in the escalation (default '#188').
#   QC_CAP_S=N       PER-TABLE CAP (#188/2, the maintainer's (a) on 11-29), tables mode only; default 600, 0 = none. Why a cap: one
#                    quick_check holds the single DB connection for its whole table, so capture stops for that long (11-29:
#                    a yad2 table ran 22+ min, capture down 26 min). quick_check is ONE SQLite opcode, so neither the
#                    worker's db:interrupt nor its time ceiling can stop it midway (the progress handler never ticks inside
#                    it): the only stop is a Chrome restart (pre-authorized, data-safe). So a table is DEFERRED to the
#                    extra slot (a) up front when its last measured run took more than 80% of the cap, or (b) when it
#                    passes the cap now: the script then restarts Chrome, waits for the DB and goes on with the next table.
#   QC_SLOT=weekly|extra  'extra' = the second night slot: checks only the tables listed in .db-quick-check/deferred.txt
#                    (typically with a longer QC_CAP_S), and removes each one that finishes. A table capped there too is
#                    reported as NOT checked.
#   QC_TABLE_CAPS="t1=S1,t2=S2"  PER-TABLE OVERRIDE of QC_CAP_S (#188/2, the maintainer's (a) on 12-09: the yad2 recommendations
#                    table did not finish in 30 min, so it alone gets 60 min in the extra slot). Unlisted tables keep QC_CAP_S.
QC_MODE="${QC_MODE:-tables}"; [[ "$QC_MODE" =~ ^(tables|whole)$ ]] || { echo "bad QC_MODE" >&2; exit 2; }
QC_IGNORE="${QC_IGNORE:-__corrupt\$}"; QC_NOTIFY="${QC_NOTIFY:-always}"; QC_TASK="${QC_TASK:-#188}"
QC_CAP_S="${QC_CAP_S:-600}"; [[ "$QC_CAP_S" =~ ^[0-9]+$ ]] || { echo "bad QC_CAP_S" >&2; exit 2; }
QC_TABLE_CAPS="${QC_TABLE_CAPS:-}"; [[ "$QC_TABLE_CAPS" =~ ^([A-Za-z0-9_]+=[0-9]+(,[A-Za-z0-9_]+=[0-9]+)*)?$ ]] || { echo "bad QC_TABLE_CAPS" >&2; exit 2; }
QC_SLOT="${QC_SLOT:-weekly}"; [[ "$QC_SLOT" =~ ^(weekly|extra)$ ]] || { echo "bad QC_SLOT" >&2; exit 2; }
DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )/.." && pwd )"; cd "$DIR" || exit 1
# cron's PATH finds /usr/bin/node (v18, no global WebSocket → db.mjs fails in 1 s; the 11-11 00:00Z run died so).
# Use nvm's newest node first, as tmux.sh does.
_nb="$(ls -d "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | sort -V | tail -1)"; [ -n "$_nb" ] && export PATH="$_nb:$PATH"
OUT="$DIR/.db-quick-check"; mkdir -p "$OUT"
DEFER="$OUT/deferred.txt"      # tables waiting for the extra slot, one per line
DURS="$OUT/durations.tsv"      # table <TAB> seconds of its last finished check <TAB> UTC date
last_dur() { awk -F'\t' -v t="$1" '$1 == t { d = $2 } END { print d + 0 }' "$DURS" 2>/dev/null; }
set_dur() { { grep -v -P "^\Q$1\E\t" "$DURS" 2>/dev/null; printf '%s\t%s\t%s\n' "$1" "$2" "$(date -u +%F)"; } > "$DURS.tmp" && mv "$DURS.tmp" "$DURS"; }
defer_add() { { cat "$DEFER" 2>/dev/null; echo "$1"; } | sort -u > "$DEFER.tmp" && mv "$DEFER.tmp" "$DEFER"; }
defer_del() { [ -f "$DEFER" ] && { grep -vx -- "$1" "$DEFER" > "$DEFER.tmp"; mv "$DEFER.tmp" "$DEFER"; }; true; }
# Stop a check that passed the cap: the only way is a Chrome restart (see QC_CAP_S). Then wait up to 5 min for the DB.
restart_chrome() {
  ( source ./tmux.sh >/dev/null 2>&1 && stop chrome >/dev/null 2>&1; start chrome >/dev/null 2>&1 )
  local i; for i in $(seq 1 30); do sleep 10; q "SELECT 1 AS one" | grep -q '"one": 1' && return 0; done; return 1
}
LOG="$OUT/$(date -u +%Y%m%dT%H%M%SZ).log"
# Optional argument: one table name, to check only that table (and its indexes).
TBL="${1:-}"; [ -n "$TBL" ] && { [[ "$TBL" =~ ^[A-Za-z0-9_]+$ ]] || { echo "bad table name" >&2; exit 2; }; }
q() { node tools/db.mjs --json "$1" 2>&1; }
newest() { q "SELECT MAX(ts) AS t FROM r WHERE id > (SELECT MAX(id)-50 FROM r)" | sed -n 's/.*"t": "\(.*\)".*/\1/p'; }
# THE RESULT GOES TO _meta, NOT ONLY TO THE REPLY (#188/1, 11-14). A whole-DB check holds the worker ~45 min, and
# the relay's 45 s watchdog drops the reply ('worker response lost'): the 11-12 run finished nowhere. So ONE statement
# runs the check and writes its rows into _meta.db_quick_check; the reply may be lost, the row is not. The run id ties
# the row to THIS run, so an older result is never mistaken for ours.
RUN="$(date -u +%Y%m%dT%H%M%SZ)-$$"
meta() { q "SELECT value FROM _meta WHERE key = 'db_quick_check'" | sed -n 's/.*"value": "\(.*\)".*/\1/p' | sed 's/\\"/"/g'; }
# cap_for TABLE: its QC_TABLE_CAPS entry, else QC_CAP_S. CAP holds the current target's cap (set in check_one).
cap_for() { local c; c=$(echo ",$QC_TABLE_CAPS," | grep -o ",$1=[0-9]*," | sed "s/.*=//; s/,//"); echo "${c:-$QC_CAP_S}"; }
CAP="$QC_CAP_S"
over_cap() { [ "$CAP" -gt 0 ] && [ $(( $(date -u +%s) - $1 )) -ge "$CAP" ]; }
do_cap() {
  echo "cap $(date -u +%FT%TZ) [$1]: still running after ${CAP}s: restarting Chrome to stop it"
  if restart_chrome; then echo "cap: DB back $(date -u +%FT%TZ)"; else echo "cap: DB NOT back 5 min after the restart"; fi
  defer_add "$1"
  echo "result: {\"target\":\"$1\",\"state\":\"capped\",\"after_s\":$CAP}"
}
# check_one TARGET: one quick_check statement for TARGET ('*' = whole DB, else a table name); prints its "result:" line.
check_one() {
  local tgt="$1" src="pragma_quick_check" reply res="" i m
  CAP=$(cap_for "$tgt")
  [ "$tgt" != '*' ] && src="pragma_quick_check('$tgt')"
  q "INSERT OR REPLACE INTO _meta(key, value) VALUES ('db_quick_check', json_object('run', '$RUN', 'state', 'running', 'target', '$tgt', 'started', strftime('%Y-%m-%dT%H:%M:%SZ','now')))" >/dev/null
  local ts=$(date -u +%s) rf="$OUT/.reply-$RUN"
  # The check itself, in the background so the cap below can stop it. Expect 'watchdog: worker response lost' after
  # ~45 s on a long check; that is the relay, not the check.
  ( q "INSERT OR REPLACE INTO _meta(key, value) SELECT 'db_quick_check', json_object('run', '$RUN', 'state', 'done', 'target', '$tgt', 'started', (SELECT json_extract(value, '\$.started') FROM _meta WHERE key = 'db_quick_check'), 'finished', strftime('%Y-%m-%dT%H:%M:%SZ','now'), 'result', json_group_array(quick_check)) FROM $src" > "$rf" ) &
  local qpid=$!
  while kill -0 $qpid 2>/dev/null; do
    if over_cap "$ts"; then kill $qpid 2>/dev/null; wait $qpid 2>/dev/null; rm -f "$rf"; do_cap "$tgt"; return; fi
    sleep 5
  done
  reply=$(cat "$rf" 2>/dev/null); rm -f "$rf"
  echo "reply $(date -u +%FT%TZ) [$tgt]: $(echo "$reply" | head -c 300)"
  # A real SQLite error in the reply (SQLITE_INTERRUPT from the ceiling, a build without the INSERT-form exemption,
  # a syntax error) means the check ended without writing a row: report it now instead of polling 4 h for nothing.
  if echo "$reply" | grep -q 'SQLITE_'; then res="FAILED [$tgt]: $(echo "$reply" | head -c 300)"; fi
  # A DB that was OFFLINE when the check was sent (a Chrome restart in progress: 'database is offline', or no extension
  # page at all) never ran it, and no done row will ever come. 12-09 00:41Z: the last table was sent during a restart,
  # the script polled for 30 min and would have restarted Chrome at its cap with capture live. Report NOT RUN now; the
  # table stays in deferred.txt for the next slot.
  if [ -z "$res" ] && echo "$reply" | grep -q 'database is offline\|No Chrome extension page'; then
    echo "result: {\"target\":\"$tgt\",\"state\":\"not_run\",\"why\":\"DB offline when sent\"}"; return
  fi
  # Poll until THIS run's row for THIS target says done (up to 4 h, the statement's own ceiling). Polls made while the
  # worker is busy queue behind the check and fail at the relay's 45 s; each is a one-row read.
  for i in $(seq 1 490); do   # 5 s for the first minute (most tables take seconds), then 30 s: about 4 h in all
    [ -n "$res" ] && break
    # The relay drops the reply after ~45 s while the worker goes on checking, so the cap is enforced here too.
    if over_cap "$ts"; then do_cap "$tgt"; return; fi
    m=$(meta)
    if echo "$m" | grep -q "\"run\":\"$RUN\"" && echo "$m" | grep -q "\"target\":\"$tgt\"" && echo "$m" | grep -q '"state":"done"'; then res="$m"; break; fi
    if [ "$i" -le 12 ]; then sleep 5; else sleep 30; fi
  done
  echo "result: ${res:-NONE: no done row for run $RUN target $tgt after the poll limit; last _meta.db_quick_check = $(meta)}"
  # Remember how long it held the DB (the up-front deferral reads it next week); a finished table leaves the extra list.
  if [ -n "$res" ] && echo "$res" | grep -q '"state":"done"'; then
    local held=$(( $(date -u +%s) - ts )); echo "held [$tgt]: ${held}s"; set_dur "$tgt" "$held"; defer_del "$tgt"
  fi
}
{
  before=$(newest); t0=$(date -u +%s)
  if [ -n "$TBL" ]; then targets="$TBL"
  elif [ "$QC_MODE" = whole ]; then targets='*'
  elif [ "$QC_SLOT" = extra ]; then targets=$(grep -E '^[A-Za-z0-9_]+$' "$DEFER" 2>/dev/null | sort -u)
  else
    # Every b-tree table (rootpage > 0: not views, not virtual tables), minus the ignored ones. sqlite_ internal
    # tables are checked too (sqlite_sequence, sqlite_stat1).
    targets=$(q "SELECT name FROM sqlite_master WHERE type = 'table' AND rootpage > 0 ORDER BY name" \
      | sed -n 's/.*"name": "\(.*\)".*/\1/p' | grep -Ev "$QC_IGNORE" | grep -E '^[A-Za-z0-9_]+$')
    skipped=$(q "SELECT name FROM sqlite_master WHERE type = 'table' AND rootpage > 0 ORDER BY name" \
      | sed -n 's/.*"name": "\(.*\)".*/\1/p' | grep -E "$QC_IGNORE" | tr '\n' ' ')
  fi
  echo "start $(date -u +%FT%TZ) run=$RUN slot=$QC_SLOT cap_s=$QC_CAP_S table_caps=[${QC_TABLE_CAPS}] mode=${TBL:+table:}${TBL:-$QC_MODE} targets=$(echo $targets | wc -w) skipped=[${skipped:-}] newest_r_before=$before"
  [ -z "$targets" ] && [ "$QC_SLOT" = weekly ] && echo "result: NONE: no tables to check (sqlite_master read failed?)"
  [ -z "$targets" ] && [ "$QC_SLOT" = extra ] && echo "extra slot: nothing deferred"
  for t in $targets; do
    # Up-front deferral (weekly, tables mode): a table whose last check took > 80% of the cap goes to the extra slot.
    if [ -z "$TBL" ] && [ "$QC_MODE" = tables ] && [ "$QC_SLOT" = weekly ] && [ "$QC_CAP_S" -gt 0 ] \
       && [ $(( $(last_dur "$t") * 10 )) -gt $(( QC_CAP_S * 8 )) ]; then
      defer_add "$t"; echo "result: {\"target\":\"$t\",\"state\":\"deferred\",\"last_s\":$(last_dur "$t")}"; continue
    fi
    check_one "$t"
  done
  t1=$(date -u +%s)
  echo "end   $(date -u +%FT%TZ) duration_s=$((t1-t0)) (to the last result read-back)"
  sleep 60; after=$(newest)
  echo "newest_r_after_60s=$after"
} > "$LOG" 2>&1
dur=$(sed -n 's/.* duration_s=\([0-9]*\).*/\1/p' "$LOG")
# Classify the errors by table (one cheap sqlite_master read): tools/quick-check-verdict.mjs says ok only when every
# error is in a QC_IGNORE table, every checked target finished, and a whole-DB run did not hit the error cap.
ROOTS="$OUT/.roots-$RUN.json"
q "SELECT rootpage, CASE WHEN type = 'index' THEN tbl_name ELSE name END AS t FROM sqlite_master WHERE rootpage > 0" > "$ROOTS"
summary=$(node tools/quick-check-verdict.mjs "$LOG" "$ROOTS" "$QC_IGNORE" "$QC_SLOT" 2>&1); rc=$?
rm -f "$ROOTS"
echo "verdict: $summary" >> "$LOG"
[ "$QC_NOTIFY" = fail ] && [ $rc -eq 0 ] && exit 0
bash tools/notify-agent.sh "DB QUICK_CHECK ($QC_TASK): $summary, ${dur:-?}s; log $LOG — note the result on $QC_TASK" >/dev/null 2>&1 || true
