#!/bin/bash
# Build ext-pg with Chrome stop/start to avoid OPFS lock race.
# The build-stamp auto-reload causes createSyncAccessHandle conflicts
# when PGlite's old worker still holds OPFS handles while the new one starts.
#
# Usage: ./build.sh           # build + restart local chrome
#        ./build.sh --deploy  # build + deploy to all remotes + restart all

set -euo pipefail
DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" &> /dev/null && pwd )"
cd "$DIR"

# Backup safety: `stop chrome` / `start chrome` (tmux.sh) wait for a running snapshot dump themselves.

# Tell ext-health this Chrome outage is PLANNED (it honours a <180s-old stamp; see tools/ext-health.sh).
date +%s > "$DIR/.build-running"

# Stop local chrome to release OPFS handles
# Use bash -c to source tmux.sh safely (its bottom guard checks $0 =~ bash$)
bash -c "source '$DIR/tmux.sh' && stop chrome" 2>/dev/null || true
sleep 1

# NO ScriptCache DELETE (removed 2026-10-09). It used to `rm -rf .../Service Worker/ScriptCache` here
# against the stale-SW trap (Chrome reusing an old compiled SW). But deleting the script store while
# `Service Worker/Database` still lists the registration left Chrome with a registration whose script
# is gone: the extension SW failed to start (DidStartWorkerFail: 5) after 3 of 4 builds on 2026-10-09 →
# no SW, DB unreachable, capture DEAD until a plain stop/start (which never failed). Instead of
# deleting, VERIFY after start (below) that the SW runs THIS build, and fail loudly if not.

# Build
npm run build
rc=$?

# Restart local chrome (re-stamp: the 180s grace must cover the extension's boot, not the build)
date +%s > "$DIR/.build-running"
bash -c "source '$DIR/tmux.sh' && start chrome" 2>/dev/null || true

if [ $rc -ne 0 ]; then
  echo "Build failed!" >&2
  exit $rc
fi

# Verify the extension came up on THIS build (running_build marker == dist stamp). Not a retry: a
# failure here is reported, never papered over by another restart.
# A STALE SERVICE WORKER (build-check exit 2) is a known Chrome behaviour, not a failure: after a restart
# Chrome can keep running its cached OLD extension SW while the DB worker is fresh (2026-10-11: three
# builds in a row). The SW's own dev auto-reload is the safe way out — it flushes/closes the DB before
# chrome.runtime.reload() (3c85791) and the reload re-reads dist/. Trigger it ONCE by bumping the stamp
# 1 ms (still within build-check's 5 s tolerance of the baked __BUILD_STAMP__), then keep verifying.
sw_kicked=0
for i in $(seq 1 18); do
  sleep 5
  rc_chk=0; out=$(bash "$DIR/tools/build-check.sh" 2>&1) || rc_chk=$?   # `|| ` — set -e must not kill the loop
  if [ $rc_chk -eq 0 ]; then echo "[build] $out"; break; fi
  if [ $rc_chk -eq 2 ] && [ $sw_kicked -eq 0 ] && [ "$i" -ge 6 ]; then
    echo "[build] $out — triggering the SW's own safe reload (stamp +1ms)"
    s=$(cat "$DIR/dist/build-stamp.txt"); echo $((s + 1)) > "$DIR/dist/build-stamp.txt"; sw_kicked=1
  fi
  if [ "$i" -eq 18 ]; then
    echo "[build] *** EXTENSION NOT ON THE NEW BUILD 90s after start: $out" >&2
    echo "[build] *** (no SW / DB unreachable = capture DOWN). Check chrome://serviceworker-internals; DO NOT ignore." >&2
    exit 3
  fi
done

# The TikTok-only instance (tmux.sh chrome-tiktok, #242/4) runs its OWN COPY of dist/, so the build did not touch
# it. Restart it now (its stop closes its DB first; its start copies the new dist/) so it runs this build too.
bash -c "source '$DIR/tmux.sh' >/dev/null 2>&1; [ -n \"\${WORKERS[chrome-tiktok]:-}\" ] && [ -n \"\$(_pane_of chrome-tiktok)\" ] && { stop chrome-tiktok && start chrome-tiktok; } || true"

# Deploy to remotes if --deploy flag is set
if [ "${1:-}" = "--deploy" ]; then
  shift
  hosts=("$@")
  # Default deploy targets: .env DEPLOY_HOSTS (space-separated user@host); none built in.
  if [ ${#hosts[@]} -eq 0 ]; then
    read -r -a hosts <<< "${DEPLOY_HOSTS:-}"
    [ ${#hosts[@]} -eq 0 ] && { echo "[build] --deploy: no hosts given and DEPLOY_HOSTS is unset" >&2; exit 2; }
  fi
  "$DIR/deploy.sh" "${hosts[@]}"

  # Restart chrome on each remote
  for host in "${hosts[@]}"; do
    echo "[$host] restarting chrome..."
    ssh "$host" "cd ~/ext-pg && bash -c 'source tmux.sh && stop chrome 2>&1 && sleep 2 && start chrome 2>&1'" &
  done
  wait
  echo "All remotes deployed and restarted."
fi
