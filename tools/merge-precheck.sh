#!/bin/bash
# merge-precheck.sh — systematic PRE-MERGE comparison of the ENGINE and every APP against every
# remote we might merge from (git origin, the DB git store, P2P peers). Implements the automated
# half of docs/MERGE-CHECKLIST.md and ends with the list of things a HUMAN must decide.
#
# STRICTLY READ-ONLY against the real repos — it never changes refs, index, working tree or the DB:
#   * Remote objects are fetched ONLY into scratch bare repos under $MERGE_PRECHECK_DIR
#     (default ~/.cache/merge-precheck) that borrow the real object store via `alternates`.
#     NEVER into the engine repo itself: on 2026-09-29 a plain object fetch into the engine repo
#     made commits the engine-autoupdater was waiting for appear on disk, and it immediately ran
#     `git checkout -f` + rebuild (discarding local edits). Keep remote objects OUT of $DIR/.git.
#   * Conflicts are computed with `git merge-tree --write-tree` (no worktree, no index).
#   * Optional --build does a trial `vite build` of the merge result in a scratch worktree
#     (its own dist/, never the live one Chrome loads).
#
# Usage:  tools/merge-precheck.sh [--build] [--engine-only|--apps-only]
set -u
DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$DIR" || exit 1
[ -f "$DIR/.env" ] && source "$DIR/.env" >/dev/null 2>&1
export CfT_PORT="${CfT_PORT:-9224}"
SCR="${MERGE_PRECHECK_DIR:-$HOME/.cache/merge-precheck}"
BUILD=0; DO_ENGINE=1; DO_APPS=1
for a in "$@"; do case "$a" in
  --build) BUILD=1 ;; --engine-only) DO_APPS=0 ;; --apps-only) DO_ENGINE=0 ;;
  *) echo "unknown arg $a" >&2; exit 2 ;; esac; done
mkdir -p "$SCR"

DECIDE=()                       # human decisions, collected as we go
decide() { DECIDE+=("$*"); }
h1() { printf '\n==================== %s ====================\n' "$*"; }
h2() { printf '\n--- %s\n' "$*"; }
s8() { printf '%s' "${1:0:8}"; }
q() { ./psql -tA "$1" 2>/dev/null | tr -d '\r'; }   # tiny, indexed/small-table queries only

# scratch bare repo that borrows objects from $1 (a real .git/objects dir, may be empty)
scratch_repo() {
  local name="$1" alt="$2" g="$SCR/$1.git"
  [ -d "$g" ] || git init -q --bare "$g"
  [ -n "$alt" ] && echo "$alt" > "$g/objects/info/alternates"
  echo "$g"
}
have_commit() { git --git-dir="$1" cat-file -e "$2^{commit}" 2>/dev/null; }

# Risk scan of what THEY changed (base..theirs). Prints flags; adds decisions for the risky ones.
risk_scan() {
  local g="$1" base="$2" theirs="$3" label="$4" prefix="${5:-}"
  local files; files="$(git --git-dir="$g" diff --name-only "$base" "$theirs")"
  local n; n="$(printf '%s\n' "$files" | grep -c .)"
  echo "  files changed by them: $n"
  git --git-dir="$g" diff --stat=120 "$base" "$theirs" | tail -1 | sed 's/^/  /'
  local flag
  flag="$(printf '%s\n' "$files" | grep -E '(^|/)schema/|^sql/|src/db/migrations\.js' )"
  [ -n "$flag" ] && { echo "  [SCHEMA] $(echo $flag | tr '\n' ' ')"; decide "$label: schema/migration changes ($(echo "$flag" | wc -l) files) — review for data-destroying DDL before merging"; }
  if printf '%s\n' "$files" | grep -qx 'manifest.json'; then
    local mk; mk="$(git --git-dir="$g" diff "$base" "$theirs" -- manifest.json | grep -E '^[-+] *"(key|version|permissions)"' | head -3)"
    echo "  [MANIFEST] changed ${mk:+— $mk}"
    echo "$mk" | grep -q '"key"' && decide "$label: manifest \"key\" CHANGES → new extension id → the OPFS DB is ORPHANED. Must be refused or planned"
  fi
  flag="$(printf '%s\n' "$files" | grep -E '^(tmux\.sh|tools/.*\.sh|\.env.*|build\.sh)$')"
  [ -n "$flag" ] && echo "  [DEV-ENV] $(echo $flag | tr '\n' ' ') — launch/monitor scripts; re-verify Chrome boots after merge"
  flag="$(printf '%s\n' "$files" | grep -E '(^|/)package(-lock)?\.json$')"
  [ -n "$flag" ] && echo "  [DEPS] $(echo $flag | tr '\n' ' ') — npm install needed"
  flag="$(printf '%s\n' "$files" | grep -E 'p2p-node\.js|scraper-git\.js|git-remote-p2p|p2p')"
  [ -n "$flag" ] && echo "  [P2P] $(echo $flag | tr '\n' ' ') — protocol/merge logic; peers on older versions may misbehave"
  flag="$(printf '%s\n' "$files" | grep -E 'sqlite-worker\.js|opfs|backup|retention|cleanup')"
  [ -n "$flag" ] && echo "  [STORAGE] $(echo $flag | tr '\n' ' ')"
  flag="$(printf '%s\n' "$files" | grep -E '(^|/)content/')"
  [ -n "$flag" ] && echo "  [COLLECTOR] $(echo $flag | tr '\n' ' ') — collection behavior changes; watch yield after merge"
  printf '%s\n' "$files" | grep -qE '(^|/)CLAUDE\.md$|^docs/' && echo "  [RULES/DOCS] CLAUDE.md or docs changed — read them, they may change agent rules"
  local destr; destr="$(git --git-dir="$g" diff "$base" "$theirs" | grep -E '^\+' | grep -vE '^\+\+\+' \
    | grep -vE '^\+\s*(//|#|--|\*)' \
    | grep -E '\b(DROP (TABLE|VIEW|INDEX|TRIGGER)|DELETE FROM|TRUNCATE TABLE)\b|rm -rf|removeEntry\(|\.remove\(\{ *recursive' | head -5)"
  if [ -n "$destr" ]; then
    echo "  [DESTRUCTIVE] added lines match drop/delete/rm patterns:"; echo "$destr" | cut -c1-150 | sed 's/^/      /'
    decide "$label: their diff ADDS destructive statements (DROP/DELETE/rm) — review each is intended and scoped"
  fi
}

# Compare OURS vs one THEIRS candidate inside scratch repo $g. Adds decisions.
compare() {
  local g="$1" label="$2" ours="$3" theirs="$4" dirty="${5:-}"
  if [ -z "$theirs" ]; then echo "  (no sha)"; return; fi
  if ! have_commit "$g" "$theirs"; then
    echo "  THEIRS @$(s8 "$theirs"): objects NOT available locally (advertised but never pulled) — cannot compare"
    decide "$label: @$(s8 "$theirs") is advertised but its objects are not here — pull it (or find out why auto-pull didn't) before judging"
    return
  fi
  if [ "$ours" = "$theirs" ]; then echo "  UP-TO-DATE (@$(s8 "$ours"))"; return; fi
  local base ahead behind
  base="$(git --git-dir="$g" merge-base "$ours" "$theirs" 2>/dev/null)"
  if [ -z "$base" ]; then echo "  UNRELATED HISTORIES — no merge base"; decide "$label: unrelated histories — do not merge blindly"; return; fi
  ahead="$(git --git-dir="$g" rev-list --count "$theirs..$ours")"
  behind="$(git --git-dir="$g" rev-list --count "$ours..$theirs")"
  if [ "$behind" = 0 ]; then echo "  OURS AHEAD by $ahead (they have nothing we lack — informational: that remote is behind us)"; return; fi
  local rel="FAST-FORWARD"; [ "$ahead" != 0 ] && rel="DIVERGED"
  echo "  $rel: ours +$ahead / theirs +$behind  (base @$(s8 "$base"))"
  echo "  their commits:"; git --git-dir="$g" log --format='    %h %ad %an: %s' --date=short "$ours..$theirs" | cut -c1-140 | head -15
  [ "$ahead" != 0 ] && { echo "  our commits they lack:"; git --git-dir="$g" log --format='    %h %ad %an: %s' --date=short "$theirs..$ours" | cut -c1-140 | head -10; }
  if [ "$rel" = DIVERGED ]; then
    local mt rc
    mt="$(git --git-dir="$g" merge-tree --write-tree --name-only --no-messages "$ours" "$theirs" 2>&1)"; rc=$?
    if [ $rc = 1 ]; then
      echo "  CONFLICTS:"; echo "$mt" | tail -n +2 | sed 's/^/    /' | head -20
      decide "$label: merging @$(s8 "$theirs") CONFLICTS in $(echo "$mt" | tail -n +2 | grep -c .) file(s): $(echo "$mt" | tail -n +2 | head -5 | tr '\n' ' ')— choose resolution per file"
    elif [ $rc = 0 ]; then
      echo "  merge-tree: CLEAN (result tree @$(s8 "$(echo "$mt" | head -1)"))"
      MERGE_TREE="$(echo "$mt" | head -1)"
    else echo "  merge-tree error: $mt" | head -3; fi
  fi
  risk_scan "$g" "$base" "$theirs" "$label"
  if [ -n "$dirty" ]; then
    local theirfiles overlap
    theirfiles="$(git --git-dir="$g" diff --name-only "$base" "$theirs")"
    overlap="$(comm -12 <(printf '%s\n' "$dirty" | sort -u) <(printf '%s\n' "$theirfiles" | sort -u))"
    if [ -n "$overlap" ]; then
      echo "  UNCOMMITTED LOCAL EDITS in files they changed: $(echo $overlap)"
      decide "$label: our UNCOMMITTED edits overlap their changes ($(echo $overlap)) — git will refuse to merge (and the autoupdater's checkout -f would DISCARD them); decide keep/drop each"
    fi
  fi
  [ "$rel" = FAST-FORWARD ] && decide "$label: fast-forward to @$(s8 "$theirs") available (+$behind commit(s), no conflicts) — approve the merge?"
  [ "$rel" = DIVERGED ] && [ -n "${MERGE_TREE:-}" ] && decide "$label: diverged but merges CLEANLY with @$(s8 "$theirs") — approve a merge commit?"
  LAST_REL="$rel"; LAST_THEIRS="$theirs"
}

trial_build() {   # $1 scratch git dir, $2 commit-ish or tree, $3 ours (parent), $4 label
  local g="$1" what="$2" ours="$3" label="$4" c wt="$SCR/build-$4"
  if git --git-dir="$g" cat-file -t "$what" 2>/dev/null | grep -q tree; then
    c="$(git --git-dir="$g" commit-tree "$what" -p "$ours" -p "$LAST_THEIRS" -m "merge-precheck trial")"
  else c="$what"; fi
  rm -rf "$wt"; git --git-dir="$g" worktree prune 2>/dev/null
  git --git-dir="$g" worktree add -q --detach "$wt" "$c" 2>&1 | tail -1
  ln -s "$DIR/node_modules" "$wt/node_modules"
  echo "  trial build of @$(s8 "$c") in $wt ..."
  if (cd "$wt" && timeout 600 npx vite build --logLevel error >"$SCR/build-$label.log" 2>&1); then
    echo "  BUILD OK ($(du -sh "$wt/dist" 2>/dev/null | cut -f1))"
  else
    echo "  BUILD FAILED — see $SCR/build-$label.log:"; tail -5 "$SCR/build-$label.log" | sed 's/^/    /'
    decide "$label: the merge result does NOT BUILD — do not merge until fixed"
  fi
}

# ------------------------------------------------------------------ live state
h1 "LIVE STATE"
PEERS="$(timeout 30 node tools/peer-heads.mjs 2>/dev/null)"
if [ -z "$PEERS" ]; then echo "  P2P state unavailable (Chrome/extension down?) — peer heads will be missing"
else echo "$PEERS" | awk -F'\t' '{printf "  %-5s %-12s %-10s @%s\n",$1,$2,$3,substr($4,1,8)}'; fi
AU_PID="$(pgrep -n -f '^bash (.*/)?tools/engine-autoupdate\.sh')"
if [ -n "$AU_PID" ]; then
  AU_ENV="$(tr '\0' '\n' < /proc/$AU_PID/environ 2>/dev/null | grep -E '^ENGINE_AUTOUPDATE(_FORCE)?=' | tr '\n' ' ')"
  echo "  engine-autoupdate RUNNING (pid $AU_PID) $AU_ENV"
  echo "$AU_ENV" | grep -q 'ENGINE_AUTOUPDATE_FORCE=1' && AU_FORCE=1
else echo "  engine-autoupdate not running"; fi
AP="$(q "SELECT peer_label||' ('||slug||') last_pull='||COALESCE(last_pull,'never') FROM p2p_auto_pull WHERE enabled=1")"
echo "  auto-pull whitelist: $(echo "$AP" | tr '\n' ';')"

# ------------------------------------------------------------------ engine
if [ $DO_ENGINE = 1 ]; then
h1 "ENGINE"
OURS="$(git rev-parse HEAD)"; BR="$(git symbolic-ref -q --short HEAD || echo DETACHED)"
echo "  ours: @$(s8 "$OURS") on $BR — $(git log -1 --format='%ad %s' --date=short | cut -c1-90)"
[ "$BR" = DETACHED ] && decide "ENGINE: HEAD is DETACHED at @$(s8 "$OURS") — decide which branch it belongs on"
DIRTY="$(git status --porcelain --untracked-files=no | grep -vE ' dist/' | awk '{print $NF}')"
if [ -n "$DIRTY" ]; then
  echo "  uncommitted tracked edits (excl. dist/): $(echo $DIRTY)"
  [ "${AU_FORCE:-0}" = 1 ] && decide "ENGINE: autoupdater runs with FORCE=1 and the tree has uncommitted edits ($(echo $DIRTY)) — the next engine update will DISCARD them"
fi
G="$(scratch_repo engine "$DIR/.git/objects")"
ORIGIN_URL="$(git remote get-url origin 2>/dev/null)"
[ -n "$ORIGIN_URL" ] && timeout 120 git --git-dir="$G" fetch -q --no-write-fetch-head --prune "$ORIGIN_URL" '+refs/heads/*:refs/theirs/origin/*' 2>&1 | tail -2
timeout 300 git --git-dir="$G" fetch -q --no-write-fetch-head --prune p2p://local/engine '+refs/heads/*:refs/theirs/db/*' 2>&1 | grep -v SKIPPED | tail -2
TRACK="${BR}"; [ "$BR" = DETACHED ] && TRACK="$(git config --get merge-precheck.branch || echo ext-sqlite)"
declare -A CAND=()
o="$(git --git-dir="$G" rev-parse -q --verify "refs/theirs/origin/$TRACK")" && CAND["origin/$TRACK"]="$o"
d="$(git --git-dir="$G" rev-parse -q --verify "refs/theirs/db/$TRACK")" && CAND["db-store/$TRACK"]="$d"
i="$(q "SELECT installed_sha FROM scraper WHERE id='engine'")" && [ -n "$i" ] && CAND["db installed_sha"]="$i"
while IFS=$'\t' read -r who pn slug head; do
  [ "$who" = peer ] && [ "$slug" = engine ] && CAND["peer $pn"]="$head"
done <<< "$PEERS"
# de-duplicate identical shas
declare -A SEEN=()
for k in "${!CAND[@]}"; do
  sha="${CAND[$k]}"
  if [ -n "${SEEN[$sha]:-}" ]; then SEEN[$sha]="${SEEN[$sha]}, $k"; else SEEN[$sha]="$k"; fi
done
for sha in "${!SEEN[@]}"; do
  h2 "engine vs ${SEEN[$sha]} (@$(s8 "$sha"))"
  MERGE_TREE=""; LAST_REL=""
  compare "$G" "ENGINE vs ${SEEN[$sha]}" "$OURS" "$sha" "$DIRTY"
  if [ $BUILD = 1 ] && [ -n "$LAST_REL" ]; then
    if [ -n "$MERGE_TREE" ]; then trial_build "$G" "$MERGE_TREE" "$OURS" "engine-$(s8 "$sha")"
    elif [ "$LAST_REL" = FAST-FORWARD ]; then trial_build "$G" "$sha" "$OURS" "engine-$(s8 "$sha")"; fi
  fi
done
fi

# ------------------------------------------------------------------ apps
if [ $DO_APPS = 1 ]; then
h1 "APPS"
while IFS='|' read -r slug inst; do
  [ -z "$slug" ] && continue
  h2 "app $slug — running @$(s8 "$inst")"
  ALT=""; DISK=""; ADIRTY=""
  if git -C "apps/$slug" rev-parse --show-toplevel 2>/dev/null | grep -q "/apps/$slug$"; then
    ALT="$DIR/apps/$slug/.git/objects"; DISK="$(git -C "apps/$slug" rev-parse HEAD)"
    ADIRTY="$(git -C "apps/$slug" status --porcelain --untracked-files=no | awk '{print $NF}')"
  fi
  G="$(scratch_repo "app-$slug" "$ALT")"
  timeout 300 git --git-dir="$G" fetch -q --no-write-fetch-head --prune "p2p://local/$slug" '+refs/heads/*:refs/theirs/db/*' 2>&1 | grep -v SKIPPED | tail -2 \
    | sed "s|^|  WARN fetching our DB-store copy of $slug: |"
  if [ -n "$DISK" ]; then
    echo "  disk checkout apps/$slug: @$(s8 "$DISK")${ADIRTY:+ (uncommitted: $(echo $ADIRTY))}"
    AURL="$(git -C "apps/$slug" remote get-url origin 2>/dev/null)"
    [ -n "$AURL" ] && timeout 120 git --git-dir="$G" fetch -q --no-write-fetch-head --prune "$AURL" '+refs/heads/*:refs/theirs/origin/*' 2>&1 | tail -1
    if have_commit "$G" "$inst" && [ "$DISK" != "$inst" ]; then
      a="$(git --git-dir="$G" rev-list --count "$inst..$DISK")"; b="$(git --git-dir="$G" rev-list --count "$DISK..$inst")"
      echo "  disk vs running: disk +$a / running +$b"
      [ "$a" != 0 ] && decide "APP $slug: disk checkout has $a commit(s) the RUNNING app lacks — unpublished local work? (./app $slug push to publish)"
      [ "$a" = 0 ] && [ "$b" != 0 ] && echo "  (disk checkout is merely STALE — $b behind the running app; harmless unless you edit it)"
    fi
    o="$(git --git-dir="$G" rev-parse -q --verify refs/theirs/origin/HEAD || git --git-dir="$G" for-each-ref --format='%(objectname)' refs/theirs/origin/ | head -1)"
    [ -n "$o" ] && [ "$o" != "$inst" ] && { h2 "app $slug running vs its git origin"; compare "$G" "APP $slug vs origin" "$inst" "$o" ""; }
  fi
  while IFS=$'\t' read -r who pn pslug head; do
    [ "$who" = peer ] && [ "$pslug" = "$slug" ] || continue
    echo "  vs peer $pn:"; compare "$G" "APP $slug vs peer $pn" "$inst" "$head" "$ADIRTY"
  done <<< "$PEERS"
  H="$(q "SELECT at||' '||action||' '||COALESCE(relation,'')||' conflicts='||COALESCE(conflicts,0)||' '||COALESCE(result,'')||' '||COALESCE(substr(error,1,80),'') FROM p2p_code_history WHERE slug='$slug' AND at>=datetime('now','-7 days') AND (COALESCE(conflicts,0)>0 OR error IS NOT NULL) ORDER BY at DESC LIMIT 5")"
  if [ -n "$H" ]; then
    echo "  recent auto-merge conflicts/errors (7d):"; echo "$H" | sed 's/^/    /'
    decide "APP $slug: auto-merge recorded conflicts/errors in the last 7 days — review p2p_code_history"
  fi
done <<< "$(q "SELECT id||'|'||COALESCE(installed_sha,'') FROM scraper WHERE id<>'engine' ORDER BY id")"
fi

# ------------------------------------------------------------------ decisions
h1 "DECISIONS FOR YOU (${#DECIDE[@]})"
if [ ${#DECIDE[@]} = 0 ]; then echo "  nothing to decide — everything is up to date and consistent"
else i=1; for d in "${DECIDE[@]}"; do echo "  $i. $d"; i=$((i+1)); done; fi
