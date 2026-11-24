#!/bin/bash
# META-MONITOR — the watchdog over the watchdogs. A tmux WORKER (see the "EVERY PERSISTENT PROCESS
# IS A TMUX WORKER" rule in CLAUDE.md). NEVER STOP THIS.
#
# THE WHOLE POINT: when a monitor is NOT running, somebody must get yelled at. A silently-dead
# monitor is WORSE than no monitor — it manufactures the belief that something is being watched.
# Capture died for 16.5 HOURS because the capture monitor had been stopped and nothing reported its
# absence.
#
# Each monitor touches .monitor-heartbeats/<name> on EVERY loop iteration (including when its own DB
# probe fails). This worker screams if any required heartbeat is missing or stale. It ALSO verifies
# the worker's tmux window actually exists, so "heartbeat file left behind by a dead process" cannot
# masquerade as healthy.
set -uo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# THIS tmux session. Every pane/window lookup below is scoped to it — `-a` spans the whole tmux
# server (other projects, other users), so an unrelated pane sharing a worker's name would mask a
# dead worker here. Empty when not running under tmux; the lookups then simply find nothing.
SESS="$(tmux display-message -p '#{session_name}' 2>/dev/null || true)"
cd "$DIR"
HB_DIR="${HB_DIR:-$DIR/.monitor-heartbeats}"
mkdir -p "$HB_DIR"
INTERVAL="${INTERVAL:-300}"
STALE_S="${STALE_S:-2400}"          # a heartbeat older than this = the monitor is wedged/dead
# name:tmux-window pairs that MUST be alive.
# ext-health is REQUIRED: it is the ONLY automated recovery for Chrome dropping developer_mode from
# Secure Preferences (issue #110), which makes chrome.userScripts.register() succeed while NOTHING
# EVER INJECTS — collectors registered, 30KB of code, zero execution, zero capture. ext-health died
# silently and nothing noticed for ~2 HOURS. Its heartbeat is the tmux pane check below (it does not
# write a heartbeat file), which is exactly why the pane check exists.
REQUIRED="${REQUIRED:-capture:collection-monitor revs:rev-watch backup-monitor:backup-monitor feed-yield-monitor:feed-yield-monitor app-sync-monitor:app-sync-monitor p2p-heal:p2p-heal ui-error-monitor:ui-error-monitor offsite-backup:offsite-backup}"
# Panes that must exist even though they write no heartbeat file.
# backup is watched by PANE too: backup-daemon.sh sleeps until its daily run hour and writes
# .backups/STATUS, not a per-loop heartbeat file, so a heartbeat-age check would false-alarm all day.
# Pane presence is the right liveness signal for it. (It was found DEAD here — the daily DB backup,
# i.e. the safety net that mattered most on the day the DB got corrupted, was silently not running.)
# A PANE EXISTING IS NOT A WORKER RUNNING (2026-07-30).
# `start <name>` recreates the PANE and sets its title, so a pane whose loop has DIED still matches a
# title check forever. export-drain died at 19:16 with `Terminated` in its pane; the pane (and title)
# survived, every check reported it "running", and the IG export sat 19 HOURS behind with 53,612 rows
# unpushed. So panes are checked for LIVENESS (a child process under the pane's shell), not presence.
REQUIRED_PANES="${REQUIRED_PANES:-ext-health chrome backup export-monitor collection-alarm reactions-monitor backup-monitor feed-yield-monitor app-sync-monitor p2p-heal ui-error-monitor offsite-backup}"
# The TikTok-only instance (tmux.sh chrome-tiktok, .env TIKTOK_INSTANCE=1, #242/4) and its monitor, where enabled.
if [ "${TIKTOK_INSTANCE:-0}" = 1 ]; then REQUIRED="$REQUIRED tiktok-monitor:tiktok-monitor"; REQUIRED_PANES="$REQUIRED_PANES chrome-tiktok tiktok-monitor"; fi

say() { echo "[monitor-watchdog $(date +%H:%M:%S)] $*"; }

while true; do
  # The meta-monitor beats too. Its tmux pane used to be its ONLY liveness proof, which meant a dead
  # meta-monitor was detectable only by a human looking at tmux — and the whole point of this worker
  # is that nobody has to look. With a heartbeat on disk, `tools/monitor-status.sh` (and any future
  # watcher) can prove the watchman itself is alive without trusting an agent session to notice.
  touch "$HB_DIR/watchdog"
  PROBLEMS=""
  for pair in $REQUIRED; do
    name="${pair%%:*}"; win="${pair##*:}"
    f="$HB_DIR/$name"
    if [ ! -f "$f" ]; then
      PROBLEMS="$PROBLEMS ${name}(NO-HEARTBEAT-EVER)"
    else
      age=$(( $(date +%s) - $(stat -c %Y "$f") ))
      [ "$age" -gt "$STALE_S" ] && PROBLEMS="$PROBLEMS ${name}(STALE-${age}s)"
    fi
    # The heartbeat file can outlive the process — confirm the worker is actually there.
    # Workers WITHOUT a WORKER_WINDOWS[] entry in tmux.sh land in the shared `dev` window as PANES,
    # titled by worker name — so a window-name-only check false-alarms on every one of them. Accept
    # EITHER a matching pane title OR a matching window name.
    # SCOPE TO THIS SESSION (2026-08-02): `-a` spans every session on the tmux server, so a pane in
    # an UNRELATED session that happens to share a worker's name would make a DEAD worker here look
    # alive — a watchdog reporting false health is worse than none. Same bug class that had
    # notify-agent typing this project's alerts into another session's agent.
    if ! tmux list-panes -s -t "$SESS" -F '#{pane_title}' 2>/dev/null | grep -qx "$win" \
       && ! tmux list-windows -t "$SESS" -F '#{window_name}' 2>/dev/null | grep -qx "$win"; then
      PROBLEMS="$PROBLEMS ${name}(WORKER-'${win}'-MISSING)"
    fi
  done
  for w in $REQUIRED_PANES; do
    pid=$(tmux list-panes -s -t "$SESS" -F '#{pane_title} #{pane_pid}' 2>/dev/null | awk -v n="$w" '$1==n{print $2; exit}')
    if [ -z "$pid" ]; then
      PROBLEMS="$PROBLEMS ${w}(PANE-MISSING)"
    elif ! pgrep -P "$pid" >/dev/null 2>&1; then
      # Pane exists but its shell has NO CHILD — the worker loop exited (the `Terminated` case).
      PROBLEMS="$PROBLEMS ${w}(PANE-IDLE-worker-dead)"
    fi
  done
  if [ -n "$PROBLEMS" ]; then
    # ESCALATE TO CLAUDE, not the user — notify-agent.sh send-keys into the running Claude window.
    # The meta-monitor exists to catch a dead watchdog; if its own alert only echoed to this pane it
    # would be as useless as the collection-monitor hole that cost 55h of collection (Oct 2-4 2026).
    bash "$DIR/tools/notify-agent.sh" "*** MONITOR DOWN ***$PROBLEMS — A WATCHDOG IS NOT RUNNING. Collection may be dead and UNREPORTED. fix: source ./tmux.sh && start <name>" >/dev/null 2>&1 || true
    say "*** MONITOR DOWN ***$PROBLEMS — A WATCHDOG IS NOT RUNNING. Collection may be dead and UNREPORTED."
    say "    fix: source ./tmux.sh && start collection-monitor   (and/or start backup)"
  else
    say "ok: all monitors alive"
  fi
  sleep "$INTERVAL"
done
