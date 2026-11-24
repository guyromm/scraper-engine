#!/usr/bin/env bash
# Launch a CLEAN-PROFILE consumer Chrome for the E2E sync test — a second, independent CfT instance
# (different profile dir + different debug port than the dev instance) loading a CONSUMER extension dir
# unpacked. Mirrors the tmux.sh WORKERS[chrome] recipe (same binary discovery + flags), but points at a
# throwaway profile and the consumer-ext dir. NEVER touches the dev profile ($DIR/.cft-profile).
#
# Usage:
#   tools/e2e-consumer-sync.sh <consumer-ext-dir> <consumer-profile-dir> <debug-port>
# It EXECs Chrome in the foreground (so a tmux window can host it and notify on exit). A background
# waiter enables the "Allow User Scripts" toggle once CDP is up.
set -u
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

EXT_DIR="${1:?consumer-ext-dir required}"
PROFILE="${2:?consumer-profile-dir required}"
PORT="${3:?debug-port required}"

# Binary discovery — identical to tmux.sh.
CfT="${CfT_CHROME:-$HOME/.cache/chrome-for-testing/chrome-linux64/chrome}"
[ ! -f "$CfT" ] && CfT="$(which google-chrome chromium-browser chromium chrome 2>/dev/null | head -1)"
if [ -z "${CfT:-}" ] || [ ! -e "$CfT" ]; then
  echo "e2e: no Chrome/CfT binary found (looked for CfT_CHROME, ~/.cache/chrome-for-testing, google-chrome/chromium)" >&2
  exit 3
fi

[ -d "$EXT_DIR" ] || { echo "e2e: consumer ext dir not found: $EXT_DIR" >&2; exit 3; }
mkdir -p "$PROFILE"

# Clean any stale singleton locks (fresh profile shouldn't have them, but be safe).
rm -f "$PROFILE/SingletonLock" "$PROFILE/SingletonSocket" 2>/dev/null || true
# Pre-apply the dev-mode prefs so the unpacked ext isn't disabled on load (Chrome 137+).
"$DIR/tools/fix-devmode.sh" "$PROFILE" 2>/dev/null || true

# Background: once CDP answers, enable the per-extension "Allow User Scripts" toggle (needed so the
# DB-delivered collector can register) — same as the dev worker does.
(
  for i in $(seq 1 40); do
    sleep 2
    if curl -s --max-time 2 "http://127.0.0.1:$PORT/json/version" >/dev/null 2>&1; then
      CDP_PORT="$PORT" node "$DIR/tools/enable-userscripts.mjs" 2>&1 | sed "s/^/[consumer] /"
      break
    fi
  done
) &

echo "e2e: launching consumer Chrome  bin=$CfT  profile=$PROFILE  port=$PORT  ext=$EXT_DIR" >&2
# Same setuid-sandbox binary the dev instance uses (tmux.sh sets CHROME_DEVEL_SANDBOX). Fall back to
# --no-sandbox only if that binary is absent (throwaway test profile, acceptable).
SANDBOX_BIN="${CHROME_DEVEL_SANDBOX:-/opt/google/chrome/chrome-sandbox}"
NOSANDBOX=""
if [ ! -u "$SANDBOX_BIN" ]; then
  echo "e2e: setuid sandbox '$SANDBOX_BIN' not found — falling back to --no-sandbox (test profile only)" >&2
  NOSANDBOX="--no-sandbox"
fi
exec env CHROME_DEVEL_SANDBOX="$SANDBOX_BIN" "$CfT" $NOSANDBOX \
  --user-data-dir="$PROFILE" \
  --remote-debugging-port="$PORT" \
  --remote-allow-origins=* \
  --password-store=basic \
  --disable-features=AsyncDns \
  --no-first-run --no-default-browser-check --disable-default-apps \
  --silent-debugger-extension-api \
  --disable-background-timer-throttling --disable-backgrounding-occluded-windows --disable-renderer-backgrounding \
  --load-extension="$EXT_DIR" \
  about:blank
