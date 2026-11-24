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
QC_MODE="${QC_MODE:-tables}"; [[ "$QC_MODE" =~ ^(tables|whole)$ ]] || { echo "bad QC_MODE" >&2; exit 2; }
QC_IGNORE="${QC_IGNORE:-__corrupt\$}"; QC_NOTIFY="${QC_NOTIFY:-always}"; QC_TASK="${QC_TASK:-#188}"
DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )/.." && pwd )"; cd "$DIR" || exit 1
# cron's PATH finds /usr/bin/node (v18, no global WebSocket → db.mjs fails in 1 s; the 11-11 00:00Z run died so).
# Use nvm's newest node first, as tmux.sh does.
_nb="$(ls -d "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | sort -V | tail -1)"; [ -n "$_nb" ] && export PATH="$_nb:$PATH"
OUT="$DIR/.db-quick-check"; mkdir -p "$OUT"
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
# check_one TARGET: one quick_check statement for TARGET ('*' = whole DB, else a table name); prints its "result:" line.
check_one() {
  local tgt="$1" src="pragma_quick_check" reply res="" i m
  [ "$tgt" != '*' ] && src="pragma_quick_check('$tgt')"
  q "INSERT OR REPLACE INTO _meta(key, value) VALUES ('db_quick_check', json_object('run', '$RUN', 'state', 'running', 'target', '$tgt', 'started', strftime('%Y-%m-%dT%H:%M:%SZ','now')))" >/dev/null
  # The check itself. Expect 'watchdog: worker response lost' after ~45 s on a long check; that is the relay, not the check.
  reply=$(q "INSERT OR REPLACE INTO _meta(key, value) SELECT 'db_quick_check', json_object('run', '$RUN', 'state', 'done', 'target', '$tgt', 'started', (SELECT json_extract(value, '\$.started') FROM _meta WHERE key = 'db_quick_check'), 'finished', strftime('%Y-%m-%dT%H:%M:%SZ','now'), 'result', json_group_array(quick_check)) FROM $src")
  echo "reply $(date -u +%FT%TZ) [$tgt]: $(echo "$reply" | head -c 300)"
  # A real SQLite error in the reply (SQLITE_INTERRUPT from the ceiling, a build without the INSERT-form exemption,
  # a syntax error) means the check ended without writing a row: report it now instead of polling 4 h for nothing.
  if echo "$reply" | grep -q 'SQLITE_'; then res="FAILED [$tgt]: $(echo "$reply" | head -c 300)"; fi
  # Poll until THIS run's row for THIS target says done (up to 4 h, the statement's own ceiling). Polls made while the
  # worker is busy queue behind the check and fail at the relay's 45 s; each is a one-row read.
  for i in $(seq 1 300); do   # 5 s for the first minute (most tables take seconds), then 60 s: about 4 h in all
    [ -n "$res" ] && break
    m=$(meta)
    if echo "$m" | grep -q "\"run\":\"$RUN\"" && echo "$m" | grep -q "\"target\":\"$tgt\"" && echo "$m" | grep -q '"state":"done"'; then res="$m"; break; fi
    if [ "$i" -le 12 ]; then sleep 5; else sleep 60; fi
  done
  echo "result: ${res:-NONE: no done row for run $RUN target $tgt after the poll limit; last _meta.db_quick_check = $(meta)}"
}
{
  before=$(newest); t0=$(date -u +%s)
  if [ -n "$TBL" ]; then targets="$TBL"
  elif [ "$QC_MODE" = whole ]; then targets='*'
  else
    # Every b-tree table (rootpage > 0: not views, not virtual tables), minus the ignored ones. sqlite_ internal
    # tables are checked too (sqlite_sequence, sqlite_stat1).
    targets=$(q "SELECT name FROM sqlite_master WHERE type = 'table' AND rootpage > 0 ORDER BY name" \
      | sed -n 's/.*"name": "\(.*\)".*/\1/p' | grep -Ev "$QC_IGNORE" | grep -E '^[A-Za-z0-9_]+$')
    skipped=$(q "SELECT name FROM sqlite_master WHERE type = 'table' AND rootpage > 0 ORDER BY name" \
      | sed -n 's/.*"name": "\(.*\)".*/\1/p' | grep -E "$QC_IGNORE" | tr '\n' ' ')
  fi
  echo "start $(date -u +%FT%TZ) run=$RUN mode=${TBL:+table:}${TBL:-$QC_MODE} targets=$(echo $targets | wc -w) skipped=[${skipped:-}] newest_r_before=$before"
  [ -z "$targets" ] && echo "result: NONE: no tables to check (sqlite_master read failed?)"
  for t in $targets; do check_one "$t"; done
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
summary=$(node tools/quick-check-verdict.mjs "$LOG" "$ROOTS" "$QC_IGNORE" 2>&1); rc=$?
rm -f "$ROOTS"
echo "verdict: $summary" >> "$LOG"
[ "$QC_NOTIFY" = fail ] && [ $rc -eq 0 ] && exit 0
bash tools/notify-agent.sh "DB QUICK_CHECK ($QC_TASK): $summary, ${dur:-?}s; log $LOG — note the result on $QC_TASK" >/dev/null 2>&1 || true
