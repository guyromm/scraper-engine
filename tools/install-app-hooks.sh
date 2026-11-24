#!/usr/bin/env bash
# Point every ENGINE app repo (apps/<slug> with a manifest.json carrying engineApi) at the shared app
# hooks in tools/hooks/app, and the ENGINE repo itself at tools/hooks/engine — today: pre-push = the
# schema-migration gate (docs/APP-SCHEMA-MIGRATIONS.md).
# Idempotent; safe to re-run after cloning a new app. Sets git config only (no history/refs/index).
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
for a in "$ROOT"/apps/*/; do
  [ -d "$a/.git" ] || continue
  node -e 'process.exit(require(process.argv[1]+"/manifest.json").engineApi ? 0 : 1)' "$a" 2>/dev/null || { echo "skip $(basename "$a") (not an engine app)"; continue; }
  git -C "$a" config core.hooksPath "$ROOT/tools/hooks/app"
  echo "hooks → $(basename "$a")"
done
# The engine repo itself: its sql/schema changes need sql/migrations just like an app's schema/.
git -C "$ROOT" config core.hooksPath "$ROOT/tools/hooks/engine"
echo "hooks → engine"
