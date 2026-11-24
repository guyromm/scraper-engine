#!/bin/bash
# vnc-connect.sh — print the one-liner to run ON YOUR DESKTOP that tunnels over SSH to this box's
# Chrome X display and opens it in vinagre.
#
# Everything is resolved live, so it stays correct when DISPLAY or the VNC port changes:
#   DISPLAY  <- the running Chrome launcher's `DISPLAY=:N` (fallback: CHROME_DISPLAY in .env, then :2)
#   PORT     <- the VNC server serving that display (`-rfbport P`; fallback 5900+N)
#   HOST     <- $VNC_SSH_HOST, else <user>@<hostname>  (e.g. user@host-a)
#
# Usage (on this box):      tools/vnc-connect.sh
# Usage (from the desktop): eval "$(ssh user@host tools/vnc-connect.sh)"
# The VNC password is in ~/.vnc/passwd (set/changed with `vncpasswd`).

DIR="$(cd "$(dirname "$0")/.." && pwd)"

disp="$(ps -eo args | grep 'chrome-linux64/[c]hrome --user-data-dir' | grep -oE 'DISPLAY=:[0-9]+' | head -1 | cut -d= -f2)"
if [ -z "$disp" ] && [ -f "$DIR/.env" ]; then
  disp="$(grep -E '^(export )?CHROME_DISPLAY=' "$DIR/.env" | tail -1 | cut -d= -f2 | tr -d '"')"
fi
disp="${disp:-:2}"
n="${disp#:}"

# VNC server for that display: Xtightvnc/Xvnc ":N ... -rfbport P", or x11vnc "-display :N ... -rfbport P"
port="$(ps -eo args | grep -E '([X]tightvnc|[X]vnc|[X]tigervnc|[x]11vnc)' \
  | grep -E "(^|[ =]):$n( |$)" | grep -oE -- '-rfbport [0-9]+' | head -1 | awk '{print $2}')"
port="${port:-$((5900 + n))}"

host="$VNC_SSH_HOST"
if [ -z "$host" ]; then
  host="$(whoami)@$(hostname)"
fi

echo "ssh -f -N -o ExitOnForwardFailure=yes -L $port:127.0.0.1:$port $host && vinagre localhost:$port"
