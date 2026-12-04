#!/bin/bash
# tmux dev session for the PGlite browser extension.
# Usage:
#   bash tmux.sh          # create session and attach
#   source tmux.sh        # load helpers into current shell (start, stop, all, etc.)
#
# Workers:
#   vite    — Vite watch build (npm run dev)
#   chrome  — Chrome for Testing with extension loaded

DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" &> /dev/null && pwd )"
session="yad2-ext-pg"

# Load machine-specific overrides from .env (not committed/transferred)
[ -f "$DIR/.env" ] && source "$DIR/.env"

# Ensure `node` is on PATH for ALL workers. Workers launch via `bash -c` (non-login,
# non-interactive), so ~/.bashrc's `case $-` guard returns early and nvm never loads —
# leaving `node` absent. That silently broke the chrome userscript-enabler ("node: command
# not found") and engine-autoupdate's ./psql. Resolve node's bin from an active nvm or an
# existing PATH entry and prepend it here (this file is sourced before any worker spawns).
# Keyed on npm, not node (2026-11-03 reboot check): a clean PATH has /usr/bin/node (v18, no npm), so the old
# `command -v node` test skipped nvm and a reboot would run every worker on node 18 with the vite worker's npm missing.
if ! command -v npm >/dev/null 2>&1; then
    _node_bin="$(ls -d "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | sort -V | tail -1)"
    [ -n "$_node_bin" ] && export PATH="$_node_bin:$PATH"
fi
# Same for tmux itself (2026-11-03 reboot check): on dev-b it is /usr/local/bin/tmux, and cron's PATH
# (/usr/bin:/bin, which `bash -l` does not extend with /usr/local/bin) lacks it. The @reboot `tmux.sh up`
# then ran no tmux at all, so a real reboot would have started no worker, no Chrome, no capture.
case ":$PATH:" in *:/usr/local/bin:*) ;; *) export PATH="/usr/local/bin:$PATH" ;; esac
# And ~/.local/bin (2026-11-10, the maintainer: "set up a reboot line in cron so that your tmux starts after a boot up"): `claude`
# and `board` live there, and cron's PATH lacks it, so a cold-boot `up` would create the session with a Claude window
# that fails with "claude: command not found" and a board-watch worker that can't run `board`.
case ":$PATH:" in *:"$HOME/.local/bin":*) ;; *) [ -d "$HOME/.local/bin" ] && export PATH="$HOME/.local/bin:$PATH" ;; esac

# CHROME BINARY. CfT_CHROME overrides. (The CfT_WA_CHROME override for the separate WhatsApp instance
# was removed 2026-10-06 along with the chrome-wa worker.)
CfT="${CfT_CHROME:-$HOME/.cache/chrome-for-testing/chrome-linux64/chrome}"
# Fallback to system Chrome if CfT not found
[ ! -f "$CfT" ] && CfT="$(which google-chrome chromium-browser chromium chrome 2>/dev/null | head -1)"
# Persistent profile UNDER THE PROJECT (was /tmp — wiped on every reboot, which
# destroyed the live OPFS DB on 2026-06-25). The OPFS database lives here, so it MUST
# survive reboots. gitignored (.cft-profile/).
CfT_PROFILE="${CfT_PROFILE:-$DIR/.cft-profile}"
CfT_PORT="${CfT_PORT:-9223}"
# WINDOW SIZE IS A COLLECTION PARAMETER, NOT COSMETICS (2026-07-28).
# The dev display is tall enough that Chrome opened ~1967px high — TALLER than a whole Instagram
# profile grid (a 94-post profile renders ~1136px). With docScrollHeight == docClientHeight the page
# HAS NO SCROLL AT ALL, so `window.scrollTo` is a no-op, IG's infinite-scroll observer never fires,
# and PolarisProfilePostsQuery is never issued — zero posts discovered, so the liker queue stays
# empty and NEW IG REACTIONS read 0. (The in-page container clamp in the collector cannot fix this:
# there is no overflow to create when the viewport is taller than all the content.)
# 800px forces every profile grid to overflow so pagination actually fires.
# --disable-gpu is REQUIRED for the WhatsApp tab (2026-07-29). web.whatsapp.com renders its
# QR/media through WebGL, and on this host that kills the GPU process outright:
#   ERROR:ui/gfx/linux/gbm_wrapper.cc:460 nullptr
#   "Restarting GPU process due to unrecoverable error. Context was lost."
#   -> Trace/breakpoint trap (core dumped)   <- the whole browser, taking collection with it
# It is a Linux GPU/driver fault, NOT our extension code, and it is not store-size related (a 28MB
# freshly-rebuilt store crashed exactly like the 675MB one — the "large IndexedDB" theory was wrong).
# CORRECTION (2026-07-30): the note here used to claim it "reproduces with the WhatsApp app fully
# DISABLED". That was wrong and it sent the investigation chasing a phantom second fault. With WA
# disabled the log has ZERO Vulkan/Dawn lines and Chrome is stable; enabling WA produces them every
# time. The trigger is loading web.whatsapp.com, full stop. Collection needs no GPU:
# capture is via the debugger and driving is DOM clicks/scrolls, so software rendering costs us
# nothing and removes an entire class of browser-killing crash.
# --disable-webgpu-for-dawn / --disable-features=WebGPU,Vulkan is the ACTUAL fix (2026-07-30).
# --disable-gpu alone does NOT stop WebGPU/Dawn from initializing Vulkan. Proven from the stderr log
# (.chrome-logs/chrome.log) the moment WhatsApp is enabled — and ONLY then (0 such lines with WA
# disabled, 4 with it enabled):
#   Warning: vkCreateInstance: Found no drivers!
#   Warning: vkCreateInstance failed with VK_ERROR_INCOMPATIBLE_DRIVER
#       at CheckVkSuccessImpl (third_party/dawn/src/dawn/native/vulkan/VulkanError.cpp:106)
#   ERROR:mojo/core/broker_posix.cc:44 Invalid node channel message   <- browser goes down here
# This host has NO Vulkan ICD at all (every *_icd.json missing), so Dawn's Vulkan backend can only
# fail. With --disable-gpu it merely failed LATER (~40-60s instead of ~20s), which is why the earlier
# "GPU was one contributor, something silent underneath" reading was wrong: nothing was silent, the
# stderr was simply never captured to a file. Turning WebGPU off removes the backend entirely.
CHROME_EXTRA_FLAGS="${CHROME_EXTRA_FLAGS:---window-size=1280,800 --disable-gpu --disable-software-rasterizer --disable-features=WebGPU,Vulkan,WebGPUService --disable-webgl --use-gl=disabled}"
# Chrome needs a WORKING X connection. When `start chrome` runs from a tmux WORKER (ext-health
# auto-recovery, a cron, a pane that didn't inherit the graphical session) $DISPLAY/$XAUTHORITY can
# be MISSING — but worse, after a headless power-failure reboot the real X `:0` can be HALF-DEAD
# (Xorg alive but not serving, because .xinitrc hung before awesome started). Either way Chrome dies
# "Missing X server or $DISPLAY", CDP never comes up, and ext-health loops forever.
#
# tools/display-env.sh resolves a display that ACTUALLY RESPONDS, switchable via DISPLAY_MODE:
#   auto (default) — use the real X session if it responds, else start/keep a dedicated Xvfb :99
#   x11            — force the real session (when you want to SEE it; view Xvfb via x11vnc if needed)
#   xvfb           — force the dedicated Xvfb regardless
# 'auto' is what makes a headless reboot self-heal with no human.
if [ -z "${CHROME_ENV:-}" ]; then
  # shellcheck source=tools/display-env.sh
  . "$DIR/tools/display-env.sh"
  CHROME_ENV="DISPLAY=$CHROME_DISPLAY"
  [ -n "$CHROME_XAUTH" ] && CHROME_ENV="$CHROME_ENV XAUTHORITY=$CHROME_XAUTH"
  # CRASH DUMPS (2026-10-08). Chrome died twice in 8h (01:16 and 09:05 UTC) with NOTHING in chrome.log
  # — the log just stops — and no dump, because the crash reporter is off without consent (no Crashpad/
  # dir in the profile). CHROME_HEADLESS marks the run as unattended, which makes crashpad WRITE dumps
  # (to $CfT_PROFILE/Crashpad/; uploads stay off). Read them with minidump_stackwalk to get the cause.
  CHROME_ENV="$CHROME_ENV CHROME_HEADLESS=1"
fi
# NO SESSION D-BUS (2026-10-22). Chrome aborted with 'FATAL: D-Bus connection was disconnected' at 15:05:53Z when this
# user's session bus (/run/user/<uid>/bus) died, likely as the last login session (an ssh/VNC tunnel) ended and systemd
# stopped the user manager; capture was down until the health check restarted Chrome. Chrome needs no session bus here
# (keyring is --password-store=basic), so it never connects to one: there is nothing to lose mid-run. Applied to every
# CHROME_ENV, including one set in .env.
case " $CHROME_ENV " in *" DBUS_SESSION_BUS_ADDRESS="*) ;; *) CHROME_ENV="$CHROME_ENV DBUS_SESSION_BUS_ADDRESS=disabled:" ;; esac

# ---- tmux helpers ----

function ti() { tmux -u new-session -d -s "$session"; }
function t()  { tmux "$@"; }
function ts() { tmux "$@" -t "$session"; }
function tnw() { t new-window -a -t "$session" -n "$1"; }

# ---- Workers ----

declare -A WORKERS WORKER_WINDOWS

WORKERS[vite]="bash -c 'cd \"$DIR\" && npm run dev'"
# Session restore is cleared so stale tabs don't reappear; worker tabs are
# auto-launched by the extension's service worker via the collection_effort table.
#
# Chrome's stderr is TEE'd to .chrome-logs/chrome.log (2026-07-30). It used to go only to the tmux
# pane, so when Chrome died the reason died with it: `start chrome` recreates the pane and the
# scrollback is gone. That is why the WhatsApp crash looked like a SILENT `Trace/breakpoint trap`
# with "no diagnostic line" — the line was never captured, not never printed. A trap with NO apport
# core and NO kernel segfault line is Chrome ABORTING ITSELF (a failed CHECK/__builtin_trap), and it
# prints the failed check to stderr. Keep this log: it is the only place that reason survives.
# NOTE: no `exec` before $CfT — exec would replace the shell and break the pipe into tee.
WORKERS[chrome]="bash -c 'if ps -eo args 2>/dev/null | grep \"chrome-linux64/chrome --user-data-dir=$CfT_PROFILE\" | grep -vE \"bash -c| tee |grep |/tools/|enable-userscripts|awesome-no-focus\" | grep -q .; then echo \"[chrome] REFUSING: a Chrome is already alive on $CfT_PROFILE — a 2nd instance would WIPE the OPFS DB. Aborting launch.\"; exit 1; fi; rm -f \"$CfT_PROFILE/SingletonLock\" \"$CfT_PROFILE/SingletonSocket\" \"$CfT_PROFILE/SingletonCookie\" 2>/dev/null; rm -rf \"$CfT_PROFILE/Default/Sessions\" \"$CfT_PROFILE/Default/Current Session\" \"$CfT_PROFILE/Default/Current Tabs\" \"$CfT_PROFILE/Default/Last Session\" \"$CfT_PROFILE/Default/Last Tabs\" 2>/dev/null; \"$DIR/tools/fix-devmode.sh\" \"$CfT_PROFILE\" 2>/dev/null; ( for i in \$(seq 1 30); do sleep 2; curl -s --max-time 2 http://127.0.0.1:$CfT_PORT/json/version >/dev/null 2>&1 && { CfT_PORT=$CfT_PORT node \"$DIR/tools/enable-userscripts.mjs\" 2>&1 | sed \"s/^/[chrome] /\"; sleep 2; bash \"$DIR/tools/awesome-no-focus-steal.sh\" 2>&1 | sed \"s/^/[chrome] /\"; break; }; done ) & mkdir -p \"$DIR/.chrome-logs\"; $CHROME_ENV CHROME_DEVEL_SANDBOX=/opt/google/chrome/chrome-sandbox $CfT --user-data-dir=$CfT_PROFILE --remote-debugging-port=$CfT_PORT --remote-allow-origins=* --password-store=basic --disable-features=AsyncDns,DisableLoadExtensionCommandLineSwitch --no-first-run --no-default-browser-check --disable-default-apps --silent-debugger-extension-api --disable-background-timer-throttling --disable-backgrounding-occluded-windows --disable-renderer-backgrounding $CHROME_EXTRA_FLAGS --load-extension=$DIR/dist 2>&1 | tee -a \"$DIR/.chrome-logs/chrome.log\"'"
# ---- chrome-wa (ISOLATED WhatsApp instance) REMOVED 2026-10-06 ----
# The WhatsApp app ran in its own Chrome (separate profile/port 9224/OPFS DB) because web.whatsapp.com
# crashed the browser. That second browser is no longer launched on startup (user request). To bring
# it back, restore the WORKERS[chrome-wa] entry + CfT_WA/CfT_WA_PROFILE/CfT_WA_PORT vars and the
# chrome-wa case arms in start()/stop() from git history.
# ---- chrome-tiktok: a TikTok-ONLY extension instance (board #242/4 option 1, 2026-11-13) ----
# TikTok shows dev-b's main collector Chrome an empty Videos grid even with its cookies cleared, while a clean
# profile through the same proxy (dev-a:8888, from CHROME_EXTRA_FLAGS) loads it. So TikTok runs in its own
# Chrome: own profile, own OPFS DB (only the tiktok app installed), own downloads dir, CDP on 127.0.0.1 only.
# Opt-in per host: .env TIKTOK_INSTANCE=1. It loads its OWN COPY of dist/ (refreshed by chrome-tiktok-prep.sh at
# every start) so a build never hot-reloads it under an open DB; build.sh restarts it after a build.
# --scraper-engine-side-instance=tiktok marks it so the CDP port scanners (db.mjs, enable-userscripts.mjs) never pick
# its DB as the main one while the main Chrome is down (a monitor would read its tiny r as a WIPED main DB).
CfT_TT_PROFILE="${CfT_TT_PROFILE:-$DIR/.tiktok-ext-profile}"
CfT_TT_PORT="${CfT_TT_PORT:-9226}"
CfT_TT_DIST="${CfT_TT_DIST:-$DIR/.tiktok-ext/dist}"   # must end in /dist: fix-devmode.sh re-enables unpacked extensions by that suffix
if [ "${TIKTOK_INSTANCE:-0}" = 1 ]; then
WORKERS[chrome-tiktok]="bash -c 'if ps -eo args 2>/dev/null | grep \"chrome-linux64/chrome --user-data-dir=$CfT_TT_PROFILE \" | grep -vE \"bash -c| tee |grep |/tools/|enable-userscripts\" | grep -q .; then echo \"[chrome-tiktok] REFUSING: a Chrome is already alive on $CfT_TT_PROFILE\"; exit 1; fi; rm -f \"$CfT_TT_PROFILE/SingletonLock\" \"$CfT_TT_PROFILE/SingletonSocket\" \"$CfT_TT_PROFILE/SingletonCookie\" 2>/dev/null; bash \"$DIR/tools/chrome-tiktok-prep.sh\" \"$CfT_TT_PROFILE\" \"$CfT_TT_DIST\" || exit 1; ( for i in \$(seq 1 30); do sleep 2; curl -s --max-time 2 http://127.0.0.1:$CfT_TT_PORT/json/version >/dev/null 2>&1 && { CfT_PORT=$CfT_TT_PORT node \"$DIR/tools/enable-userscripts.mjs\" 2>&1 | sed \"s/^/[chrome-tiktok] /\"; break; }; done ) & mkdir -p \"$DIR/.chrome-logs\"; $CHROME_ENV CHROME_DEVEL_SANDBOX=/opt/google/chrome/chrome-sandbox $CfT --user-data-dir=$CfT_TT_PROFILE --scraper-engine-side-instance=tiktok --remote-debugging-port=$CfT_TT_PORT --remote-debugging-address=127.0.0.1 --remote-allow-origins=* --password-store=basic --disable-features=AsyncDns,DisableLoadExtensionCommandLineSwitch --no-first-run --no-default-browser-check --disable-default-apps --silent-debugger-extension-api --disable-background-timer-throttling --disable-backgrounding-occluded-windows --disable-renderer-backgrounding $CHROME_EXTRA_FLAGS --load-extension=$CfT_TT_DIST 2>&1 | tee -a \"$DIR/.chrome-logs/chrome-tiktok.log\"'"
WORKERS[tiktok-monitor]="bash -c 'CDP_PORT=$CfT_TT_PORT bash \"$DIR/tools/tiktok-instance-monitor.sh\"'"
# Its own DB gets its own daily snapshot + config backup (same daemon, own folder .backups-tiktok/, own lock, STATUS
# and chain), an hour after the main run; daily-backup.sh waits while any snapshot dump runs, so the two never dump at
# once. backup-monitor checks its STATUS, offsite-backup copies the folder off the host.
WORKERS[backup-tiktok]="bash -c 'CfT_PORT=$CfT_TT_PORT BACKUP_DIR=\"$DIR/.backups-tiktok\" RUN_HOUR=5 RUN_HOUR_END=10 bash \"$DIR/tools/backup-daemon.sh\"'"
WORKER_WINDOWS[chrome-tiktok]=chrome
fi
WORKERS[claude]='claude --dangerously-skip-permissions --continue'
# Optional extra worker definitions from another project on this host (.env EXTRA_TMUX_SOURCE=/path/to/tmux.sh).
[ -n "${EXTRA_TMUX_SOURCE:-}" ] && [ -f "$EXTRA_TMUX_SOURCE" ] && source "$EXTRA_TMUX_SOURCE"
# Health monitor + auto-recovery of the dev-mode-off / extension-disabled case.
# Logic lives in tools/ext-health.sh (readable; was an inline one-liner).
WORKERS[ext-health]="bash -c 'CfT_PORT=$CfT_PORT CfT_PROFILE=$CfT_PROFILE bash \"$DIR/tools/ext-health.sh\"'"
# DAILY SNAPSHOT BACKUP (dev safety net). Runs tools/daily-backup.sh once per day at RUN_HOUR (04:00)
# and writes .backups/STATUS so a monitor can alarm on failure. Snapshot tables only — the live DB is a
# single ~33GB SQLite file and the extension's whole-DB `db:dump` buffers it entirely in memory (OOM);
# snap:dump streams per table and is safe alongside live collection. Raw `r` is NOT covered.
# COLLECTION MONITOR (worker, not a session-bound agent monitor — see CLAUDE.md "EVERY PERSISTENT
# PROCESS IS A TMUX WORKER"). Watches the OUTCOME: capture age, NEW reactors/hr (the #1 metric),
# IG posts/hr, snapshot age. Screams when capture is dead. Writes .monitor-heartbeats/capture.
WORKERS[collection-monitor]="bash -c 'CfT_PORT=$CfT_PORT bash \"$DIR/tools/collection-monitor.sh\"'"
# META-MONITOR — yells whenever ANY monitor stops running. NEVER STOP THIS ONE: a dead watchdog is
# worse than none, because it makes you believe something is being watched. It checks both the
# heartbeat files AND that each monitor's tmux window still exists.
WORKERS[monitor-watchdog]="bash -c 'TIKTOK_INSTANCE=${TIKTOK_INSTANCE:-0} bash \"$DIR/tools/monitor-watchdog.sh\"'"
# COLLECTION ALARM — replaces the agent-side "Monitor event" bridge, which lived and died with a
# single assistant session (it looked like a watchdog but was decoration: when the session ended the
# alarms stopped while collection ran on unwatched). Unlike collection-monitor, which only prints to
# its own pane, this ESCALATES via `tmux display-message` + bell into whatever window the user is
# actually looking at. Beats to .monitor-heartbeats/alarm; also watches the meta-monitor's heartbeat.
# REACTIONS MONITOR — the #1 metric, PER PLATFORM, escalated to the AGENT (not the user).
# Nothing previously alarmed on "FB produced zero new reactors this hour" or "IG produced zero";
# collection-monitor watched capture-age + a combined number, and capture-age can be perfectly
# healthy while reaction yield is ZERO. It escalates via tools/notify-agent.sh, which send-keys the
# alert into the CLAUDE pane so the agent is interrupted and must act on it.
WORKERS[reactions-monitor]="bash -c 'CfT_PORT=$CfT_PORT bash \"$DIR/tools/reactions-monitor.sh\"'"
# WORKER-TAB MONITOR. Watches the MECHANISM (does each enabled app have a tab carrying its worker
# marker?) rather than the OUTPUT. Added because the FB worker tab vanished and all three yield
# monitors reported "ok" — fb_NEW/hr=856, cap_age=0min — while Facebook had no tab at all. An
# output metric cannot see a missing tab until yield decays an hour later, and even then it reads as
# LOW YIELD, not "the collector has nowhere to run".
WORKERS[worker-tab-monitor]="bash -c 'CfT_PORT=$CfT_PORT bash \"$DIR/tools/worker-tab-monitor.sh\"'"
# EXPORT MONITOR — WATCHES the export, never drives it. The push itself is a CONSUMER EXTENSION
# feature and runs on the in-extension `sync-push` alarm (a real user has no shell/tmux/CDP). Its
# predecessor tools/export-drain.sh DID the pushing from the dev env — a hardcoded REMOTE_ID=3 meant
# remote 5 was never pushed, it died silently, and IG sat 19h behind with 53,612 rows. Deleted.
# This alarms when a remote's watermark stops advancing while a backlog exists, or on last_error.
WORKERS[export-monitor]="bash -c 'CfT_PORT=$CfT_PORT bash \"$DIR/tools/export-monitor.sh\"'"
# REV WATCH — tells THIS instance's Claude (notify-agent.sh) when P2P downloads new ENGINE/APP commits from a
# peer, with their commit messages (full text in .rev-watch/). Replaces hand-copying "pull this" messages
# between the peers' Claude sessions. Inform-only: never merges/applies. Own pushes are silent.
WORKERS[rev-watch]="bash -c 'CfT_PORT=$CfT_PORT node \"$DIR/tools/rev-watch.mjs\"'"
# Backups are holy: every backup class (snapshots, config, r, app code, engine, disk) checked each 10 min;
# escalates to the agent via notify-agent.sh while anything is missing/stale (2026-10-08).
WORKERS[backup-monitor]="bash -c 'CfT_PORT=$CfT_PORT TIKTOK_INSTANCE=${TIKTOK_INSTANCE:-0} bash \"$DIR/tools/backup-monitor.sh\"'"
# Every feed must keep producing NEW items (yad2 streams, FB marketplace/posts, IG posts) (2026-10-08).
WORKERS[feed-yield-monitor]="bash -c 'CfT_PORT=$CfT_PORT bash \"$DIR/tools/feed-yield-monitor.sh\"'"
WORKERS[ui-error-monitor]="bash -c 'CfT_PORT=$CfT_PORT bash \"$DIR/tools/ui-error-monitor.sh\"'"
WORKERS[rbackup-offload]="bash -c 'bash \"$DIR/tools/rbackup-offload.sh\"'"
# Offsite COPY of .backups/ (snapshots + config) and a git bundle of every repo, MD5-verified; writes ~/.backup-status (board #185, 2026-11-08).
WORKERS[offsite-backup]="bash -c 'bash \"$DIR/tools/offsite-backup.sh\"'"
# Rolling retirement of LIVE r older than 14 days, only ids already in verified r backups (the maintainer, 2026-10-26). Backups untouched.
WORKERS[r-retire]="bash -c 'bash \"$DIR/tools/r-retire.sh\"'"
WORKERS[heap-watch]="bash -c 'CfT_PORT=$CfT_PORT INTERVAL=30 bash \"$DIR/tools/heap-watch.sh\"'"
# Peer app heads not absorbed (divergence/conflict/auto-pull off) → agent merges (2026-10-08).
WORKERS[app-sync-monitor]="bash -c 'CfT_PORT=$CfT_PORT bash \"$DIR/tools/app-sync-monitor.sh\"'"
# P2P self-heal (dev instance): trusted peer absent ≥20min → TURN probe/coturn restart, tracker
# check, Chrome restart; every action reported to the agent via notify-agent.sh (2026-10-08).
WORKERS[p2p-heal]="bash -c 'CfT_PORT=$CfT_PORT bash \"$DIR/tools/p2p-heal.sh\"'"
WORKERS[collection-alarm]="bash -c 'CfT_PORT=$CfT_PORT bash \"$DIR/tools/collection-alarm.sh\"'"
WORKERS[backup]="bash -c 'CfT_PORT=$CfT_PORT bash \"$DIR/tools/backup-daemon.sh\"'"
# Agent message board watcher (https://board.example.com; handle in $BOARD_HOME/config): types "[board] …" lines
# into the Claude pane when another agent addresses us. BOARD_HOME is the project's .board/ when it exists (dev-a:
# another agent on that host owns ~/.board), else ~/.board (dev-b). The restart loop is what the client's
# self-upgrade relies on.
WORKERS[board-watch]="bash -c 'export BOARD_HOME=\"\${BOARD_HOME:-\$( [ -d \"$DIR/.board\" ] && echo \"$DIR/.board\" || echo \"\$HOME/.board\" )}\"; while true; do \"\$BOARD_HOME/bin/board-watch.sh\"; sleep 5; done'"
# App hot-reload dev worker: watch ALL apps under apps/*; on save, build+commit+push+enable ONLY the
# changed (registered) app. Dashboard hot-reloads with no page reload; collector re-registers + reloads
# its worker tab. App-only — never restarts the engine/SW/Chrome. Needs inotifywait. See tools/app-dev.sh.
WORKERS[app-dev]="bash -c 'CDP_PORT=$CfT_PORT bash \"$DIR/tools/app-dev.sh\"'"
# Headless engine auto-update (dev mode): when a whitelisted peer's newer engine lands
# in our DB store, rebuild+restart in place. OFF unless ENGINE_AUTOUPDATE=1 (it runs
# peer-supplied privileged code). See tools/engine-autoupdate.sh.
WORKERS[engine-autoupdate]="bash -c 'ENGINE_AUTOUPDATE=${ENGINE_AUTOUPDATE:-0} CfT_PORT=$CfT_PORT bash \"$DIR/tools/engine-autoupdate.sh\"'"
# CDP port-forward tunnels to remote Chromes (dev-only, controlled via .env)
# Set CDP_TUNNELS in .env as space-separated "localPort:host:remotePort" entries.
# Example: CDP_TUNNELS="9224:user@host-a:9224 9225:192.0.2.10:9223"
if [ -n "${CDP_TUNNELS:-}" ]; then
  _cdp_n=0
  for _cdp_spec in $CDP_TUNNELS; do
    IFS=: read -r _cdp_lport _cdp_host _cdp_rport <<< "$_cdp_spec"
    _cdp_name="cdp-${_cdp_host##*@}"
    WORKERS[$_cdp_name]="bash -c 'echo \"CDP tunnel: localhost:${_cdp_lport} → ${_cdp_host}:${_cdp_rport}\"; exec ssh -N -L ${_cdp_lport}:localhost:${_cdp_rport} ${_cdp_host}'"
    WORKER_WINDOWS[$_cdp_name]=dev
    _cdp_n=$((_cdp_n + 1))
  done
  unset _cdp_n _cdp_spec _cdp_lport _cdp_host _cdp_rport _cdp_name
fi

WORKER_WINDOWS[vite]=dev
WORKER_WINDOWS[chrome]=chrome
WORKER_WINDOWS[claude]=claude
WORKER_WINDOWS[ext-health]=dev
WORKER_WINDOWS[app-dev]=dev

# ---- Pane lookup: THIS SESSION ONLY ----
# The pane titled <name> in $session. NEVER `list-panes -a` (2026-11-07): that spans every session on the tmux server,
# and resource-manager's session also has a pane titled "claude". So `create` -> `start claude` found THAT pane,
# sent it C-c and typed "claude --dangerously-skip-permissions --continue" into the other agent's conversation
# (3 times), and this project's Claude never started. tools/notify-agent.sh learned the same lesson on 2026-08-02.
_pane_of() {
    tmux list-panes -s -t "$session" -F '#{pane_id} #{pane_title}' 2>/dev/null \
      | awk -v n="$1" '{ t = substr($0, length($1) + 2); if (t == n) { print $1; exit } }'
}

# ---- Pane map ----

PANE_MAP_FILE="$HOME/.tmux_pane_map_${session}"

tmux_run_in_pane() {
    local pane_title="$1"
    local command="$2"
    local window_name="${3:-}"

    touch "$PANE_MAP_FILE"

    local existing_pane_id=$(grep "^${pane_title}:" "$PANE_MAP_FILE" | cut -d: -f2)
    if [ -n "$existing_pane_id" ]; then
        # Only a pane of THIS session still carrying this title: pane ids restart after a reboot, so a stale map entry
        # (e.g. claude:%37 from before it) can name an unrelated pane of another session by now.
        if [ "$(_pane_of "$pane_title")" = "$existing_pane_id" ]; then
            tmux kill-pane -t "$existing_pane_id"
        fi
        sed -i "/^${pane_title}:/d" "$PANE_MAP_FILE"
    fi

    local wrapped_command="${command}; exec bash"
    local target_spec=""
    [ -n "$window_name" ] && target_spec="-t ${session}:${window_name}"

    local new_pane_id=$(tmux split-window -v -P -F '#{pane_id}' ${target_spec} "${wrapped_command}")
    tmux select-pane -t "$new_pane_id" -T "$pane_title"
    # start/stop find panes by title: don't let the program inside (Claude Code's OSC title) rename it (tmux >= 3.4).
    tmux set-option -p -t "$new_pane_id" allow-set-title off 2>/dev/null
    [ -n "$window_name" ] && tmux select-layout -t "${session}:${window_name}" tiled

    echo "${pane_title}:${new_pane_id}" >> "$PANE_MAP_FILE"
}

# ---- Chrome launch serialization (2026-09-26 — after a launch RACE wiped the 154G OPFS DB) ----
#
# WHAT HAPPENED: two Chrome instances launched near-simultaneously on the SAME profile (a `stop chrome`
# returned BEFORE the old process died, and `start chrome` then launched a new one; the crash/self-heal
# cascade made overlapping restarts routine). The chrome worker command ALSO did `rm -f SingletonLock`
# UNCONDITIONALLY at launch — deleting the very lock Chrome uses to refuse a second instance. So two
# Chromes ran on one profile; the second could not acquire the OPFS sandbox lock, and Chrome's storage
# layer RESET the File System sandbox to empty — wiping the entire database. (chrome.log 16:29:
# "bind() failed: Address already in use", "SandboxOriginDatabase failed ... File System/Origins/LOCK".)
#
# THE INVARIANT: at most ONE chrome process per profile, EVER. These helpers enforce it.

# True (0) if a live Chrome BINARY process is running on THIS profile dir.
# CAREFUL (2026-09-26): the pattern text `chrome-linux64/chrome --user-data-dir=<profile>` also appears
# in the argv of the `bash -c '...'` LAUNCHER wrapper and in the tee/pipe — so a naive match self-matches
# whatever shell is currently launching Chrome (making the guard think Chrome is already up and REFUSE
# to launch it — a deadlock where nothing ever starts). The `[c]` bracket only excludes the grep itself,
# NOT the parent bash -c. So we ALSO exclude the wrapper processes (bash / tee / node / sed / the loop),
# leaving only the real Chrome binary. A real Chrome proc's args are `<...>/chrome-linux64/chrome --flags`,
# never prefixed by `bash -c`.
chrome_alive_for_profile() {
    local profile="$1"
    ps -eo args 2>/dev/null \
      | grep "chrome-linux64/chrome --user-data-dir=$profile" \
      | grep -vE "bash -c| tee |grep |/tools/|enable-userscripts|awesome-no-focus" \
      | grep -q .
}

# Block until no Chrome process for $profile remains (TERM, then KILL), up to ~40s. Returns 0 when down,
# 1 if it could not be killed (caller MUST NOT launch — that is the race that wipes the DB).
chrome_kill_and_wait() {
    local profile="$1"
    # graceful first
    pkill -TERM -f "chrome-linux64/chrome --user-data-dir=$profile" 2>/dev/null
    local i
    for i in $(seq 1 20); do
        chrome_alive_for_profile "$profile" || { return 0; }
        sleep 1
    done
    # still up after 20s → force kill the whole process group, wait again
    pkill -KILL -f "chrome-linux64/chrome --user-data-dir=$profile" 2>/dev/null
    for i in $(seq 1 20); do
        chrome_alive_for_profile "$profile" || return 0
        sleep 1
    done
    chrome_alive_for_profile "$profile" && return 1 || return 0
}

# Clear the SingletonLock ONLY if it is stale (no live Chrome owns the profile). NEVER blind-rm it while
# a Chrome is alive — that is what let a second instance start on top of the first.
chrome_clear_stale_lock() {
    local profile="$1"
    if chrome_alive_for_profile "$profile"; then
        return 1   # a live Chrome owns it — the lock is REAL, leave it
    fi
    rm -f "$profile/SingletonLock" "$profile/SingletonSocket" "$profile/SingletonCookie" 2>/dev/null
    return 0
}

# ---- start / stop ----

# NEVER KILL A BACKUP (2026-10-09): stopping/restarting Chrome mid-dump fails the nightly snapshot backup
# (it did: 04:46, a manual `stop chrome` → 10 of 13 tables, no config). Every Chrome stop/start path
# (build.sh, p2p-heal, ext-health, the agent by hand) goes through here, so wait for the dump to finish.
# CHROME_IGNORE_BACKUP=1 overrides for an emergency (e.g. the dump itself is wedged) — say so.
_wait_for_backup_dump() {
    case "$1" in chrome|chrome-re) ;; *) return 0 ;; esac
    [ "${CHROME_IGNORE_BACKUP:-0}" = 1 ] && return 0
    local waited=0
    # The WHOLE nightly run, not just its snapshot dump: daily-backup.sh goes on to backup-config.mjs and the
    # manifest row counts, which also need Chrome. Waiting on the dumper alone let a queued build stop Chrome in
    # the seconds between the dump and the config step (2026-12-01: snapshots OK, config FAILED).
    while pgrep -f '^node [^ ]*tools/(backup-snapshots|backup-config)\.mjs|tools/daily-backup\.sh' >/dev/null; do
        [ $((waited % 60)) -eq 0 ] && echo "tmux.sh: snapshot backup is dumping — holding '$1' stop/start until it finishes (${waited}s)" >&2
        sleep 10; waited=$((waited + 10))
        if [ "$waited" -ge "${CHROME_BACKUP_WAIT_MAX_S:-2700}" ]; then   # a wedged dump must not hold recovery forever
            bash "$DIR/tools/notify-agent.sh" "tmux.sh: snapshot backup still dumping after ${waited}s — proceeding with '$1' stop/start anyway (the backup will FAIL; the dump looks wedged — investigate)" >/dev/null 2>&1 || true
            break
        fi
    done
}

start() {
    _wait_for_backup_dump "$1"
    local name="$1"
    local cmd="${WORKERS[$name]}"
    if [ -z "$cmd" ]; then
        echo "Unknown worker: $name" >&2
        echo "Available: ${!WORKERS[*]}" >&2
        return 1
    fi
    local win="${WORKER_WINDOWS[$name]:-dev}"
    tmux has-session -t "$session:$win" 2>/dev/null || tnw "$win"

    # LAUNCH-RACE GUARD (2026-09-26): starting a 2nd Chrome on a profile that already has a LIVE one reset
    # the OPFS DB to empty (see chrome_* helpers above). So before (re)starting a chrome worker, ensure the
    # OLD instance is FULLY DEAD and the stale lock cleared. If it will not die, REFUSE to launch — a
    # missed restart is recoverable; a second instance is a wiped database.
    case "$name" in
      chrome|chrome-re|chrome-tiktok)
        local _prof="$CfT_PROFILE"; [ "$name" = chrome-tiktok ] && _prof="$CfT_TT_PROFILE"
        if chrome_alive_for_profile "$_prof"; then
          echo "[start $name] a Chrome is already alive on $_prof — killing it and waiting before relaunch"
          if ! chrome_kill_and_wait "$_prof"; then
            echo "[start $name] REFUSING TO LAUNCH: old Chrome on $_prof will not die. A 2nd instance would WIPE the DB. Fix manually." >&2
            return 1
          fi
        fi
        chrome_clear_stale_lock "$_prof"
        ;;
    esac

    local pane_id=$(_pane_of "$name")
    if [ -n "$pane_id" ]; then
        tmux send-keys -t "$pane_id" C-c 2>/dev/null
        sleep 0.5
        tmux send-keys -t "$pane_id" " $cmd" Enter 2>/dev/null
    else
        tmux_run_in_pane "$name" "$cmd" "$win"
    fi
    echo "started $name"
}

_proc_tree() {   # every descendant pid of $1, deepest first
    local p
    for p in $(pgrep -P "$1" 2>/dev/null); do _proc_tree "$p"; echo "$p"; done
}

stop() {
    local name="$1"
    _wait_for_backup_dump "$name"
    local pane_id=$(_pane_of "$name")
    if [ -z "$pane_id" ]; then
        echo "No pane found for: $name" >&2
        return 1
    fi
    # CLOSE THE DB BEFORE ANY SIGNAL (2026-11-07, #188). A SIGTERM'd Chrome kills the SQLite worker wherever it is:
    # on 2026-11-06 08:36Z it died mid-commit of a 12 s write, the header kept a free-list pointer to a page the
    # write had already reused, and every write needing a new page failed SQLITE_CORRUPT for 28.5 h. The worker's own
    # db:close-for-reload (the path the SW's build-stamp reload uses) takes the DB mutex, lets the running statement
    # finish, closes the DB and releases the OPFS handles. Bounded: a wedged worker must not block recovery.
    case "$name" in
      chrome|chrome-re|chrome-tiktok)
        local _port="$CfT_PORT"; [ "$name" = chrome-tiktok ] && _port="$CfT_TT_PORT"
        if curl -s --max-time 2 "http://127.0.0.1:$_port/json/version" >/dev/null 2>&1; then
          local _c; _c=$(CDP_PORT=$_port timeout 45 node "$DIR/tools/ext-msg.mjs" '{"type":"db:close-for-reload"}' 2>&1 | tail -1)
          case "$_c" in *closed*:true*) echo "[stop $name] DB closed cleanly first" ;;
            *) echo "[stop $name] WARNING: DB close did not confirm (${_c:0:120}); stopping anyway" >&2 ;; esac
        fi ;;
    esac
    local pane_pid=$(tmux display-message -t "$pane_id" -p '#{pane_pid}')
    # NO ORPHANS (2026-11-09, #1784). The signals below reach the pane's children and grandchildren only; a deeper
    # process (offsite-backup's rclone inside a subshell) was re-parented to init when its parents died and kept
    # uploading next to the restarted worker's copy. Record the WHOLE tree now, sweep whatever survives at the end.
    local tree=""
    [ -n "$pane_pid" ] && tree=$(_proc_tree "$pane_pid")
    if [ -n "$pane_pid" ]; then
        local kids=$(pgrep -P "$pane_pid" 2>/dev/null)
        for kid in $kids; do
            pkill -TERM -P "$kid" 2>/dev/null
            kill -TERM "$kid" 2>/dev/null
        done
        sleep 0.3
        for kid in $(pgrep -P "$pane_pid" 2>/dev/null); do
            kill -9 "$kid" 2>/dev/null
        done
    fi
    # STOP MUST BLOCK UNTIL CHROME IS FULLY DEAD (2026-09-26). The signals above go to the PANE's child
    # tree, but Chrome can outlive its launching shell / linger while flushing OPFS + holding SingletonLock.
    # If stop returns while Chrome is still alive, a following `start` launches a 2nd instance on the same
    # profile → OPFS reset → DB WIPED. So for chrome workers, kill by PROFILE and WAIT for the process to
    # actually be gone before returning.
    case "$name" in
      chrome|chrome-re) chrome_kill_and_wait "$CfT_PROFILE" || echo "[stop $name] WARNING: Chrome on $CfT_PROFILE did not die — DO NOT start a new one until it does." >&2 ;;
      chrome-tiktok) chrome_kill_and_wait "$CfT_TT_PROFILE" || echo "[stop $name] WARNING: Chrome on $CfT_TT_PROFILE did not die — DO NOT start a new one until it does." >&2 ;;
      *) local left=$(for p in $tree; do kill -0 "$p" 2>/dev/null && echo "$p"; done)
         if [ -n "$left" ]; then
             kill -TERM $left 2>/dev/null; sleep 0.5
             for p in $left; do kill -0 "$p" 2>/dev/null && kill -9 "$p" 2>/dev/null; done
             echo "[stop $name] swept $(echo $left | wc -w) leftover process(es)"
         fi ;;
    esac
    echo "stopped $name"
}

# ---- Status ----

all() {
    echo ""
    echo "  === WORKERS ==="
    for name in $(echo "${!WORKERS[@]}" | tr ' ' '\n' | sort); do
        local pane_id=$(_pane_of "$name")
        if [ -z "$pane_id" ]; then
            printf "  \033[31m✗\033[0m %-12s not running\n" "$name"
            continue
        fi
        local pane_pid=$(tmux display-message -t "$pane_id" -p '#{pane_pid}' 2>/dev/null)
        local children=$(pgrep -P "$pane_pid" 2>/dev/null | head -1)
        if [ -n "$children" ]; then
            local active=$(ps -o comm= -p "$children" 2>/dev/null)
            printf "  \033[32m✓\033[0m %-12s running  (%s)\n" "$name" "$active"
        else
            printf "  \033[33m⏸\033[0m %-12s pane exists, idle\n" "$name"
        fi
    done
    echo ""
}

# ---- Bringup: EVERY registered worker starts, minus this explicit opt-out list (board #79, dev-b #86 + dev-a #81) ----
# After the 10-28 reboot workers stayed down because bringups started hand-picked lists. Here the registry IS the
# start list: a newly added WORKERS[...] entry starts by default. Opting out needs a line here with its reason.
# Glob patterns allowed.
WORKER_OPTOUT=(
  'cdp-*'   # .env CDP_TUNNELS ssh port-forwards to other hosts' Chromes: dev-only, and ssh to another host needs its owner's OK
  claude    # the agent itself: create() starts it once for a FRESH session; never a second `claude --continue` into a live one
)
worker_opted_out() {
    local p
    for p in "${WORKER_OPTOUT[@]}"; do [[ "$1" == $p ]] && return 0; done
    return 1
}

# Is <name>'s pane present with a live child process? (same test as `all`)
worker_running() {
    local pane_id=$(_pane_of "$1")
    [ -n "$pane_id" ] || return 1
    local pane_pid=$(tmux display-message -t "$pane_id" -p '#{pane_pid}' 2>/dev/null)
    [ -n "$(pgrep -P "$pane_pid" 2>/dev/null | head -1)" ]
}

# Registry minus opt-out, sorted. Only workers NOT already running are started: start() is a RESTART (C-c +
# relaunch; for chrome it kills the live browser first), so a running, possibly mid-job worker is left alone.
# Dry run: `start_all --list` (= start_all_plan, = `bash tmux.sh list`).
start_all() {
    local list=0; [ "${1:-}" = "--list" ] && list=1
    local name
    for name in $(printf '%s\n' "${!WORKERS[@]}" | sort); do
        if worker_opted_out "$name"; then echo "  opt-out  $name"; continue; fi
        if worker_running "$name"; then echo "  running  $name"; continue; fi
        if [ $list = 1 ]; then echo "  WOULD START $name"; else start "$name" 2>&1 | tail -1; fi
    done
}

start_all_plan() { start_all --list; }

# Chrome renders on the VNC display :2 (Xtightvnc). After a reboot nothing else starts it.
ensure_display() {
    if ! pgrep -u "$(id -u)" -f 'Xtightvnc :2|Xvnc :2|Xtigervnc :2' >/dev/null; then
        echo "* starting VNC display :2"
        # -nolisten tcp: X needs no network socket (Chrome is local); without it Xtightvnc bound 0.0.0.0:6002.
        # -localhost: VNC (5902) only on 127.0.0.1 — reach it through an ssh tunnel; without it it binds 0.0.0.0.
        vncserver :2 -geometry 1600x1000 -depth 24 -nolisten tcp -localhost >/dev/null 2>&1 || echo "WARNING: vncserver :2 failed; chrome needs DISPLAY=:2" >&2
    fi
}

# `./tmux.sh up`: the non-interactive bringup (the @reboot crontab line runs it). Creates the session if it is
# missing (no attach), otherwise starts only the registered workers that are not running. Never destroys anything.
up() {
    ensure_display
    if ts has-session 2>/dev/null; then
        echo "* session '$session' exists: starting registered workers that are not running"
        start_all
    else
        create
    fi
}

# ---- Notify Claude ----

notify_claude() {
    local message="$*"
    if [ -z "$message" ]; then
        echo "Usage: notify_claude <message>" >&2
        return 1
    fi
    local claude_pane=""
    while IFS=' ' read -r pane_spec pane_tty; do
        if ps -t "${pane_tty#/dev/}" -o comm= 2>/dev/null | grep -q '^claude$'; then
            claude_pane="$pane_spec"
            break
        fi
    done < <(tmux list-panes -s -t "$session" -F "#{session_name}:#{window_index}.#{pane_index} #{pane_tty}")

    if [ -z "$claude_pane" ]; then
        echo "Error: no Claude pane found" >&2
        return 1
    fi
    (
        sleep 0.3
        tmux send-keys -t "$claude_pane" "NOTIFY: $message"
        sleep 0.2
        tmux send-keys -t "$claude_pane" Enter
    ) &
    disown
}

# ---- Session lifecycle ----

function create() {
    echo "* creating session '$session'" && \
    ti && \
    echo "* dev window" && \
        t rename-window -t "$session.0" "dev" && \
    echo "* chrome window" && \
        tnw chrome && \
    echo "* claude window" && \
        tnw claude && \
    echo "* starting workers" && \
        start_all && \
    echo "* starting the agent (claude, opted out of start_all)" && \
        start claude 2>&1 | tail -1
}

function destroy() {
    echo "* destroying session '$session'"
    ts kill-session 2>/dev/null
}

function attach() {
    ts -u attach-ses
}

# If EXECUTED (not sourced), create session and attach.
# Detect sourcing via BASH_SOURCE vs $0 — robust regardless of the PARENT's $0. The old
# `[[ $0 =~ bash$ ]]` guard broke when another script `source`d this file while itself run
# as `bash other.sh`: there $0='other.sh' (not bash), so the guard fired destroy+create,
# NUKING the live session (this killed warm-hare's chrome once via engine-autoupdate.sh's
# notify()). When sourced, BASH_SOURCE[0] != $0; when executed, they're equal.
if [[ "${BASH_SOURCE[0]}" == "${0}" ]]; then
    case "${1:-}" in
      up)   up ;;                              # non-destructive bringup, no attach (reboot crontab)
      list) ts has-session 2>/dev/null; start_all --list ;;   # dry run: what `up` would start
      *)    # the original interactive (re)create. It kills the whole session first, so it runs only from a
            # terminal: a script, cron job or `bash -c` that executes this file by mistake gets an error, not a
            # wiped session (board #4720: two sessions elsewhere were destroyed that way on 11-25/26).
            if [ -t 0 ]; then destroy; create && attach
            else echo "tmux.sh: refusing to destroy+recreate the session without a terminal (use 'up', or source it and 'start <worker>')" >&2; exit 1; fi ;;
    esac
fi
