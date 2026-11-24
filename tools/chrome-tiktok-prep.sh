#!/usr/bin/env bash
# Prepare the TikTok-only Chrome (tmux.sh worker chrome-tiktok, board #242/4) before each launch.
#   1. Copy dist/ to the instance's own extension dir. The instance never loads the shared dist/: a build rewrites
#      dist/build-stamp.txt and the SW hot-reloads on it, which under an open SQLite DB is the reload race that killed
#      the backend for 65 min (CLAUDE.md "BUILDING"). build.sh restarts chrome-tiktok after a build instead.
#   2. First launch only: point the profile's downloads at its own dir, so this DB's r-backup downloads never land
#      in ~/Downloads/scraper-engine-r-backups next to the main instance's segments (a restore would mix two DBs).
#   3. Developer mode on (tools/fix-devmode.sh), as for the main profile.
# Usage: chrome-tiktok-prep.sh <profile-dir> <extension-copy-dir>
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROFILE="${1:?profile dir}"; EXT="${2:?extension copy dir}"
DOWNLOADS="${CfT_TT_DOWNLOADS:-$DIR/Downloads-tiktok-ext}"
[ -f "$DIR/dist/manifest.json" ] || { echo "[chrome-tiktok-prep] no built dist/ — run ./build.sh first" >&2; exit 1; }
mkdir -p "$PROFILE/Default" "$EXT" "$DOWNLOADS"
chmod 700 "$PROFILE"
rsync -a --delete "$DIR/dist/" "$EXT/"
if [ ! -f "$PROFILE/Default/Preferences" ]; then
  printf '{"download":{"default_directory":"%s","prompt_for_download":false},"extensions":{"ui":{"developer_mode":true}}}' \
    "$DOWNLOADS" > "$PROFILE/Default/Preferences"
fi
"$DIR/tools/fix-devmode.sh" "$PROFILE" 2>/dev/null || true
echo "[chrome-tiktok-prep] extension copy $(cat "$EXT/build-stamp.txt" 2>/dev/null) in $EXT; downloads -> $DOWNLOADS"
