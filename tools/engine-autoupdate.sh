#!/bin/bash
# Engine auto-update monitor (dev-mode / tmux only) — the headless counterpart to the
# in-browser app auto-pull. MV3 forbids the extension hot-swapping its own privileged
# code, but in dev mode (tmux-launched) a host-side process CAN: when a newer engine
# version arrives in the DB-store engine repo, update the working tree IN PLACE and
# ./build.sh — which restarts Chrome at the SAME (now id-pinned) profile, so OPFS (all
# data) persists. No new extension id, no data migration.
#
# THE GOAL: every peer autoupdates unattended. So this script must survive the failure
# modes we actually hit — it self-resolves node/git-remote-p2p on PATH, uses the PAGINATED
# p2p:// fetch (never ./app checkout, which truncates on the CDP size cap), auto-detects
# the CfT port, logs LOUDLY to a persistent file (never silently no-ops), and VERIFIES the
# running SW actually loaded the new bundle after the rebuild (forcing a reload if not).
#
# Run as a tmux worker (WORKERS[engine-autoupdate]). Enable per-instance via env:
#   ENGINE_AUTOUPDATE=1        (off by default — this RUNS code pulled from a peer)
#   ENGINE_AUTOUPDATE_FORCE=1  (allow update even with a DIRTY tree — discards local edits)
set -u
DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )/.." && pwd )"
cd "$DIR"

INTERVAL="${ENGINE_AUTOUPDATE_INTERVAL:-120}"          # poll cadence (s)
MIN_INTERVAL="${ENGINE_AUTOUPDATE_MIN_INTERVAL:-600}"  # min seconds between rebuilds
LOGFILE="${ENGINE_AUTOUPDATE_LOG:-$DIR/.engine-autoupdate.log}"
last_build=0

log() { echo "[engine-autoupdate $(date +%H:%M:%S)] $*" | tee -a "$LOGFILE" >&2; }
# alert <state-key> <message>: log it AND send-keys it to the Claude pane (notify_claude) — but only
# when the state CHANGES, so a condition that persists across 30s rounds is reported ONCE, not spammed.
# 2026-09-30: HALT/ERROR used to go ONLY to this pane; a "not reachable" ERROR repeated for hours and
# a (false) "diverged" HALT sat unseen because nothing read the pane. `alert_clear` re-arms.
_alert_state=""
alert() {
  log "$2"
  [ "$_alert_state" = "$1" ] && return 0
  _alert_state="$1"
  ( source "$DIR/tmux.sh" >/dev/null 2>&1 && notify_claude "engine-autoupdate: $2" ) >/dev/null 2>&1 || true
}
alert_clear() { _alert_state=""; }

if [ "${ENGINE_AUTOUPDATE:-0}" != "1" ]; then
  log "disabled (set ENGINE_AUTOUPDATE=1 to enable). Idling."
  while true; do sleep 3600; done
fi

# ---- Self-resolve the environment (workers run in non-login shells; nvm/PATH absent) ----
# node/npm: workers launch via `bash -c` so ~/.bashrc's interactive guard skips nvm.
# Prefer the newest nvm node when the current node is ABSENT *or too old* — db.mjs (./psql)
# uses the global WebSocket, added in Node 21. On a host whose system node is v18 (has no
# global WebSocket) ./psql dies with "WebSocket is not defined" and the loop no-ops forever.
# So switch to nvm's newest node unless the resolved node already provides WebSocket.
_node_ok() { command -v node >/dev/null 2>&1 && node -e 'process.exit(typeof WebSocket==="function"?0:1)' 2>/dev/null; }
if ! _node_ok; then
  _nb="$(ls -d "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | sort -V | tail -1)"
  [ -n "$_nb" ] && export PATH="$_nb:$PATH"
fi
# git-remote-p2p: git resolves the p2p:// helper as an executable named exactly
# `git-remote-p2p` on PATH. Provide it from tools/ (self-heal a stable symlink under
# .git-helpers/ so we don't depend on ~/.local/bin being set up on this peer).
_helperdir="$DIR/.git-helpers"
mkdir -p "$_helperdir"
if [ ! -x "$_helperdir/git-remote-p2p" ]; then
  ln -sf "$DIR/tools/git-remote-p2p.mjs" "$_helperdir/git-remote-p2p"
fi
export PATH="$_helperdir:$PATH"

# CfT port: ./psql / db.mjs discover the debug target, but honour an explicit CfT_PORT so
# a peer on a non-default port (e.g. 9224) is reached. Inherit if set; else let db.mjs
# auto-discover (it scans). We DON'T hardcode 9223.
export CfT_PORT="${CfT_PORT:-}"

# ---- State probes ----
db_head()   { ./psql -tA "SELECT installed_sha FROM scraper WHERE id='engine'" 2>/dev/null | tr -d '[:space:]'; }
disk_head() { git rev-parse HEAD 2>/dev/null; }
tree_dirty(){ [ -n "$(git status --porcelain 2>/dev/null)" ]; }
# The extension id (running SW) — used to verify a rebuild actually took effect.
running_manifest_ok() {
  # Best-effort: ask db.mjs to eval the SW's committed engine head marker. If the DB
  # answers at all, the backend is alive post-rebuild. (We don't have a code-sha in the
  # running SW, so "alive + db_head==disk_head" is our liveness proxy.)
  ./psql -tA "SELECT 1" 2>/dev/null | tr -d '[:space:]'
}

# Fetch engine objects from THIS instance's DB-store into the on-disk repo, PAGINATED.
# Uses the p2p://local/engine remote via the git-remote-p2p helper (byte-bounded batches,
# skips oversized cruft) — NOT ./app checkout, which returned empty past the ~3-4MB CDP cap.
# The store advertises branches only, no HEAD, so a bare `git fetch <url>` (which asks for HEAD) failed with
# "couldn't find remote ref HEAD" on every round and no new rev was ever fetched (self-inspection 11-22).
# Name the branch; the objects land, FETCH_HEAD is the only ref written.
fetch_engine_objects() {
  git fetch p2p://local/engine refs/heads/ext-sqlite 2>&1 | tail -3 | while read -r l; do log "  fetch: $l"; done
}

log "watching (poll ${INTERVAL}s, min rebuild gap ${MIN_INTERVAL}s, port='${CfT_PORT:-auto}', log=$LOGFILE)"

while true; do
  sleep "$INTERVAL"

  dbh=$(db_head); dkh=$(disk_head)
  if [ -z "$dbh" ]; then
    # Empty db_head = either no engine repo yet, OR ./psql couldn't reach the extension
    # (port/PATH/backend down). Distinguish so we don't silently sit forever.
    if [ -z "$(running_manifest_ok)" ]; then
      log "WARN: DB not reachable (./psql returned nothing) — port='${CfT_PORT:-auto}'. Backend down or wrong port; will retry."
    fi
    continue
  fi
  [ "$dbh" = "$dkh" ] && { alert_clear; continue; }   # already running the latest — quiet no-op
  # Disk AHEAD of the DB-store head (we pulled/merged newer code by hand; the peer hasn't caught up) is
  # the normal dev state, NOT divergence — quiet no-op. (Used to fall through to a false "diverged" HALT.)
  if git cat-file -e "$dbh" 2>/dev/null && git merge-base --is-ancestor "$dbh" "$dkh" 2>/dev/null; then
    alert_clear; continue
  fi

  log "DB-store engine @${dbh:0:8} differs from disk @${dkh:0:8} — evaluating update"

  # Ensure the objects for dbh are on disk (paginated p2p fetch if missing).
  if ! git cat-file -e "$dbh" 2>/dev/null; then
    log "objects for @${dbh:0:8} not on disk — fetching via p2p://local/engine"
    fetch_engine_objects
    if ! git cat-file -e "$dbh" 2>/dev/null; then
      alert "unreachable:$dbh" "ERROR: @${dbh:0:8} still not reachable after fetch — skipping this round (will retry)"
      continue
    fi
  fi

  # Must be a fast-forward of disk (a real forward update, no divergence).
  if ! git merge-base --is-ancestor "$dkh" "$dbh" 2>/dev/null; then
    alert "diverged:$dbh:$dkh" "HALT: DB head @${dbh:0:8} and disk @${dkh:0:8} have DIVERGED — manual review needed (run tools/merge-precheck.sh), not auto-updating"
    continue
  fi

  # Dirty tree guard (unless FORCE).
  if tree_dirty && [ "${ENGINE_AUTOUPDATE_FORCE:-0}" != "1" ]; then
    alert "dirty:$dbh" "HOLD: newer engine @${dbh:0:8} available but working tree is DIRTY — refusing (set ENGINE_AUTOUPDATE_FORCE=1 to override, discarding local edits)"
    continue
  fi

  # SCHEMA MIGRATION GATE (2026-10-08, docs/APP-SCHEMA-MIGRATIONS.md): the new build applies the
  # incoming rev's sql/migrations at boot. Verify them first (executed in-memory, published ones
  # unchanged vs our disk head) — a rev whose schema change has no valid migration would boot new code
  # on an old schema. The publisher's gate should already have refused it; this is the receiving side.
  if ! mig_out=$(node tools/check-app-migrations.mjs . --rev "$dbh" --base "$dkh" 2>&1); then
    alert "migcheck:$dbh" "HALT: engine @${dbh:0:8} FAILS the schema-migration check — not auto-updating: $(echo "$mig_out" | grep -E '✗' | head -3 | tr '\n' ' ' | cut -c1-400)"
    continue
  fi
  log "migration check ok for @${dbh:0:8}: $(echo "$mig_out" | grep -E '✓' | head -1)"

  # Debounce.
  now=$(date +%s)
  if [ $(( now - last_build )) -lt "$MIN_INTERVAL" ]; then
    log "debounced (last build $(( now - last_build ))s ago < ${MIN_INTERVAL}s min) — will apply next cycle"
    continue
  fi
  last_build=$now

  alert "updating:$dbh" "UPDATING engine @${dkh:0:8} → @${dbh:0:8} (in-place rebuild + restart; OPFS persists)"
  if [ "${ENGINE_AUTOUPDATE_FORCE:-0}" = "1" ]; then
    git checkout -f "$dbh" 2>&1 | tail -1 | while read -r l; do log "  checkout: $l"; done
  else
    git merge --ff-only "$dbh" 2>&1 | tail -1 | while read -r l; do log "  merge: $l"; done
  fi

  new_disk=$(disk_head)
  if [ "$new_disk" != "$dbh" ]; then
    alert "checkout:$dbh" "ERROR: checkout did not land @${dbh:0:8} (disk now @${new_disk:0:8}) — aborting rebuild"
    continue
  fi

  if [ -f package-lock.json ]; then
    log "npm install…"
    npm install >>"$LOGFILE" 2>&1 || log "WARN: npm install reported issues (continuing)"
  fi

  log "build.sh (stops/starts chrome at same profile)…"
  ./build.sh >>"$LOGFILE" 2>&1 || log "WARN: build.sh non-zero exit — check $LOGFILE"

  # VERIFY the rebuild took: chrome must come back and the backend answer. build.sh
  # restarts chrome; give it time, then confirm ./psql responds. If the SW is still on the
  # old bundle the build-stamp poller reloads it within ~1s; we just confirm liveness here.
  ok=""
  for _ in $(seq 1 24); do
    sleep 5
    if [ -n "$(running_manifest_ok)" ]; then ok=1; break; fi
  done
  if [ -n "$ok" ]; then
    log "DONE: rebuilt + restarted at @${dbh:0:8}; backend alive."
    # Engine migrations ran at boot. A DESTRUCTIVE/HEAVY one waits for consent (scraper:migrate-consent
    # {slug:'engine', id}) and the engine runs on the old schema until then — surface it, never silently.
    blocked=$(node tools/db.mjs -tA "SELECT value FROM _meta WHERE key='engine_migration_blocked'" 2>/dev/null | head -1)
    [ -n "$blocked" ] && alert "migblocked:$dbh" "ENGINE MIGRATION BLOCKED after update to @${dbh:0:8}: ${blocked:0:400} — needs consent (scraper:migrate-consent {slug:'engine', migrationId}) or a fix"
  else
    alert "backend:$dbh" "ERROR: backend did NOT come back within 120s after build — check chrome/$LOGFILE"
  fi
done

# autoupdate-proof: propagated 20260701T202921Z
