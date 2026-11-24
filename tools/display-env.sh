#!/bin/bash
# display-env.sh — resolve a WORKING X DISPLAY for Chrome, switchable between the real X11 session
# and a self-contained Xvfb.
#
# WHY THIS EXISTS (2026-08-13): after a power-failure reboot the box came up HEADLESS. `.xinitrc`
# ran `~/Downloads/immersed.AppImage` which HUNG before `exec awesome`, so the window manager never
# started and X `:0` was left half-initialised — Xorg alive but not serving. Chrome then died with
# "Missing X server or $DISPLAY", CDP never came up, and the tmux chrome worker relaunched every
# ~2.5 min in a failing loop. Collection was down for the whole time with NO data loss (OPFS is on
# disk). x11vnc cannot fix a hung server; the robust answer for an unattended headless box is a
# dedicated Xvfb that depends on NOTHING — no monitor, no .xinitrc, no immersed, no awesome.
#
# Sourced by tmux.sh, which then bakes DISPLAY/XAUTHORITY into CHROME_ENV. Sets:
#   CHROME_DISPLAY   — the DISPLAY string to use (e.g. ":0" or ":99")
#   CHROME_XAUTH     — the XAUTHORITY file (empty for Xvfb — it needs none)
#
# SWITCH with DISPLAY_MODE (env):
#   auto  (default) — use the real X session if it actually RESPONDS; else start/keep Xvfb. This is
#                     what makes a headless reboot self-heal without a human.
#   x11             — force the real session (:0 or awesome's DISPLAY). Use when you WANT to see it.
#   xvfb            — force the dedicated Xvfb, even if a real session exists.

DISPLAY_MODE="${DISPLAY_MODE:-auto}"
XVFB_DISPLAY="${XVFB_DISPLAY:-:99}"
XVFB_RES="${XVFB_RES:-2560x1440x24}"

# Does an X server on $1 (DISPLAY) with optional $2 (XAUTHORITY) actually SERVE requests? A server
# process existing is NOT enough — the wedged :0 above had a live Xorg that never answered.
_x_responds() {
  local disp="$1" xauth="$2"
  [ -z "$disp" ] && return 1
  DISPLAY="$disp" XAUTHORITY="$xauth" timeout 4 xdpyinfo >/dev/null 2>&1
}

# Discover the real session's DISPLAY/XAUTHORITY the same way tmux.sh used to (from awesome's env,
# falling back to :0 / ~/.Xauthority).
_real_display() {
  local awpid disp xauth
  awpid="$(pgrep -x awesome 2>/dev/null | head -1)"
  disp="${DISPLAY:-}"; xauth="${XAUTHORITY:-}"
  if [ -n "$awpid" ] && [ -r "/proc/$awpid/environ" ]; then
    [ -z "$disp" ]  && disp="$(tr '\0' '\n' < "/proc/$awpid/environ" 2>/dev/null | sed -n 's/^DISPLAY=//p' | head -1)"
    [ -z "$xauth" ] && xauth="$(tr '\0' '\n' < "/proc/$awpid/environ" 2>/dev/null | sed -n 's/^XAUTHORITY=//p' | head -1)"
  fi
  [ -z "$disp" ]  && disp=":0"
  [ -z "$xauth" ] && xauth="$HOME/.Xauthority"
  echo "$disp|$xauth"
}

# Ensure a dedicated Xvfb is running on $XVFB_DISPLAY, and that it RESPONDS. Idempotent: a healthy
# existing Xvfb is reused; a wedged one is killed and restarted.
_ensure_xvfb() {
  if _x_responds "$XVFB_DISPLAY" ""; then return 0; fi
  # Kill any stale Xvfb on THIS display number — surgically, by matching the exact Xvfb command with
  # its display arg at word boundaries, and NEVER this script's own shell. `pkill -f "Xvfb :99 "`
  # once matched the driving shell (whose cmdline contained that string) and killed the harness
  # (exit 144). Enumerate candidate pids and filter to a real Xvfb process before killing.
  local _pid
  for _pid in $(pgrep -x Xvfb 2>/dev/null); do
    if tr '\0' ' ' < "/proc/$_pid/cmdline" 2>/dev/null | grep -qE "(^| )Xvfb ${XVFB_DISPLAY}( |$)"; then
      kill "$_pid" 2>/dev/null
    fi
  done
  # Remove the stale lock a crashed X leaves behind, else the new server refuses the display number.
  rm -f "/tmp/.X${XVFB_DISPLAY#:}-lock" 2>/dev/null
  Xvfb "$XVFB_DISPLAY" -screen 0 "$XVFB_RES" -nolisten tcp >/tmp/xvfb.log 2>&1 &
  # Wait up to ~10s for it to actually serve.
  for _ in $(seq 1 20); do
    _x_responds "$XVFB_DISPLAY" "" && return 0
    sleep 0.5
  done
  return 1
}

# HARD PIN — CHROME_DISPLAY_OVERRIDE wins over everything (2026-08-26). Set it to a display number
# (e.g. ":7") to force EVERY Chrome-launching path onto that display, including the ones that source
# tmux.sh fresh and would otherwise auto-detect :0 — ext-health's dev-mode auto-recovery restart and
# worker-tab-monitor. Without this, a durable ":7" was impossible: those restarters never carry a
# per-invocation CHROME_ENV, so Chrome kept reverting to :0 after every dev-mode flip. Honoured only
# when the pinned display actually RESPONDS (a dead pin must fall through to normal resolution, never
# strand Chrome on a display with no server). XAUTHORITY is taken from the real session's if the pin
# matches it, else left to ~/.Xauthority. Export it from the shell profile so all workers inherit it.
if [ -n "${CHROME_DISPLAY_OVERRIDE:-}" ]; then
  IFS='|' read -r _ord _orx <<< "$(_real_display)"
  # Use the real session's XAUTHORITY when the override IS the real display; otherwise best-effort.
  _pin_xauth=""; [ "$CHROME_DISPLAY_OVERRIDE" = "$_ord" ] && _pin_xauth="$_orx"
  [ -z "$_pin_xauth" ] && _pin_xauth="$HOME/.Xauthority"
  if _x_responds "$CHROME_DISPLAY_OVERRIDE" "$_pin_xauth"; then
    CHROME_DISPLAY="$CHROME_DISPLAY_OVERRIDE"; CHROME_XAUTH="$_pin_xauth"
    echo "[display-env] CHROME_DISPLAY_OVERRIDE=$CHROME_DISPLAY_OVERRIDE responds — pinned" >&2
    export CHROME_DISPLAY CHROME_XAUTH
    return 0 2>/dev/null || true   # sourced: stop here; the pin is authoritative
  else
    echo "[display-env] CHROME_DISPLAY_OVERRIDE=$CHROME_DISPLAY_OVERRIDE does NOT respond — ignoring, falling through to $DISPLAY_MODE" >&2
  fi
fi

case "$DISPLAY_MODE" in
  x11)
    IFS='|' read -r _rd _rx <<< "$(_real_display)"
    CHROME_DISPLAY="$_rd"; CHROME_XAUTH="$_rx"
    _x_responds "$_rd" "$_rx" || echo "[display-env] WARNING: DISPLAY_MODE=x11 but $_rd does not respond — Chrome will fail. Use DISPLAY_MODE=auto or xvfb." >&2
    ;;
  xvfb)
    if _ensure_xvfb; then CHROME_DISPLAY="$XVFB_DISPLAY"; CHROME_XAUTH=""
    else echo "[display-env] ERROR: could not start Xvfb on $XVFB_DISPLAY (see /tmp/xvfb.log)" >&2; fi
    ;;
  auto|*)
    IFS='|' read -r _rd _rx <<< "$(_real_display)"
    if _x_responds "$_rd" "$_rx"; then
      CHROME_DISPLAY="$_rd"; CHROME_XAUTH="$_rx"
      echo "[display-env] real X session $_rd responds — using it" >&2
    elif _ensure_xvfb; then
      CHROME_DISPLAY="$XVFB_DISPLAY"; CHROME_XAUTH=""
      echo "[display-env] real X ($_rd) not serving — using dedicated Xvfb $XVFB_DISPLAY" >&2
    else
      CHROME_DISPLAY="$_rd"; CHROME_XAUTH="$_rx"
      echo "[display-env] neither real X nor Xvfb is usable — Chrome will likely fail (see /tmp/xvfb.log)" >&2
    fi
    ;;
esac

export CHROME_DISPLAY CHROME_XAUTH
