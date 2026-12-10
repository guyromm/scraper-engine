#!/usr/bin/env bash
# TIKTOK INSTANCE MONITOR (board #242/4, 2026-11-13) — watches the TikTok-only Chrome (tmux.sh worker chrome-tiktok,
# its own DB on CDP_PORT, default 9226). The main instance's monitors never look at that DB, so this one does, and
# escalates every problem to the agent through notify-agent.sh:
#   - Chrome or its DB unreachable;
#   - tiktok_wall set (the collector stopped at a captcha / an empty grid: a human or the agent must look);
#   - tiktok_autocollect not 1 (paused: say so loudly, never silently);
#   - YIELD: no 'ok' visit in WIN_H hours while collection is on and not walled (liveness is not yield);
#   - the client-c push failing (last_error) or not having pushed in PUSH_H hours while new rows exist.
# A repeated alarm is sent at most once per REPEAT_S for the same text (a reported wall: once a day). Heartbeat: .monitor-heartbeats/tiktok-monitor
set -uo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$DIR"
export CDP_PORT="${CDP_PORT:-9226}"
HB_DIR="${HB_DIR:-$DIR/.monitor-heartbeats}"
INTERVAL="${INTERVAL:-600}"
WIN_H="${WIN_H:-2}"
PUSH_H="${PUSH_H:-2}"
REPEAT_S="${REPEAT_S:-3600}"
STATE="$HB_DIR/.tiktok-monitor-last"
mkdir -p "$HB_DIR"
say() { echo "[tiktok-monitor $(date +%H:%M:%S)] $*"; }
escalate() {
  local key; key=$(echo "$*" | sha1sum | cut -c1-12)
  local last; last=$(grep "^$key " "$STATE" 2>/dev/null | cut -d' ' -f2)
  if [ -n "$last" ] && [ $(( $(date +%s) - last )) -lt "${REPEAT_FOR:-$REPEAT_S}" ]; then say "(repeat suppressed) $*"; return; fi
  { grep -v "^$key " "$STATE" 2>/dev/null; echo "$key $(date +%s)"; } > "$STATE.tmp"; mv "$STATE.tmp" "$STATE"
  bash "$DIR/tools/notify-agent.sh" "TIKTOK INSTANCE (#242/4): $*" >/dev/null 2>&1 || true
  say "ESCALATED: $*"
}
q() { timeout 60 node "$DIR/tools/db.mjs" -tA "$1" 2>/dev/null | head -1 | tr -d '\r'; }

say "started (port $CDP_PORT, interval ${INTERVAL}s, yield window ${WIN_H}h)"
while true; do
  touch "$HB_DIR/tiktok-monitor"
  if ! curl -s --max-time 3 "http://127.0.0.1:$CDP_PORT/json/version" >/dev/null 2>&1; then
    escalate "Chrome on 127.0.0.1:$CDP_PORT is DOWN — TikTok collection stopped. Restart: source ./tmux.sh && start chrome-tiktok"
    sleep "$INTERVAL"; continue
  fi
  if [ "$(q "SELECT 1")" != "1" ]; then
    escalate "DB on port $CDP_PORT unreachable (Chrome is up). Check the extension in that profile."
    sleep "$INTERVAL"; continue
  fi
  wall=$(q "SELECT value FROM _meta WHERE key = 'tiktok_wall'")
  auto=$(q "SELECT value FROM _meta WHERE key = 'tiktok_autocollect'")
  if [ -n "$wall" ]; then
    # A wall already looked at and reported on #242/4 (_meta.tiktok_wall_reported = the same wall value, set by the
    # agent when it reports) is waiting on a human decision: it repeats once a day, not hourly. A new wall alerts at once.
    reported=$(q "SELECT value FROM _meta WHERE key = 'tiktok_wall_reported'")
    if [ "$reported" = "$wall" ]; then
      REPEAT_FOR=86400 escalate "collector STOPPED at a wall: ${wall:0:200}. Reported on #242/4, waiting for guy's decision (drop TikTok or provide an account); daily reminder."
    else
      escalate "collector STOPPED at a wall: ${wall:0:200}. Look at the tab (screenshot), report on #242/4, then set _meta.tiktok_wall_reported to the same value; clear _meta.tiktok_wall only after that."
    fi
  elif [ "$auto" != "1" ]; then
    escalate "collection is PAUSED (tiktok_autocollect='$auto'). If that is not deliberate and reported, set it back to 1."
  else
    ok=$(q "SELECT COUNT(*) FROM tiktok_visits WHERE outcome = 'ok' AND started_at >= datetime('now', '-$WIN_H hours')")
    tries=$(q "SELECT COUNT(*) FROM tiktok_visits WHERE started_at >= datetime('now', '-$WIN_H hours')")
    if [ "${ok:-0}" = 0 ]; then
      escalate "ZERO successful visits in ${WIN_H}h (${tries:-0} attempts) while collection is on. Outcomes: $(q "SELECT group_concat(outcome, ', ') FROM (SELECT outcome FROM tiktok_visits ORDER BY id DESC LIMIT 5)")"
    fi
  fi
  err=$(q "SELECT last_error FROM sync_remote_state s JOIN sync_remote r ON r.id = s.remote_id WHERE r.snapshot_table = 'tiktok_posts_snapshot' AND r.enabled = 1 AND s.last_error IS NOT NULL")
  [ -n "$err" ] && escalate "push to the receiver FAILING: ${err:0:200}"
  # Stalled = the OLDEST row not yet pushed is over PUSH_H hours old. Not "last push over PUSH_H ago": after a
  # downtime the last push is old by definition, and that fired on rows minutes old (11-13 19:2x, false alarm).
  lag=$(q "SELECT CASE WHEN (SELECT MIN(seen_at) FROM tiktok_posts_snapshot WHERE seen_at > COALESCE(s.last_pushed_ts, '')) < datetime('now', '-$PUSH_H hours') THEN 1 ELSE 0 END FROM sync_remote r LEFT JOIN sync_remote_state s ON s.remote_id = r.id WHERE r.snapshot_table = 'tiktok_posts_snapshot' AND r.enabled = 1")
  [ "$lag" = 1 ] && escalate "push to the receiver STALLED: rows over ${PUSH_H}h old not pushed yet"
  [ -z "$lag" ] && escalate "no enabled push remote for tiktok_posts_snapshot in this DB — rows are not leaving the host"
  say "ok: wall=${wall:+set} auto=$auto ok_visits_${WIN_H}h=${ok:-?} push_err=${err:+yes}"
  sleep "$INTERVAL"
done
