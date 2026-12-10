#!/bin/bash
# app-dev.sh [slug]  — auto build→commit→push→enable on save, for app code under apps/<slug>/.
#
#   app-dev.sh            → watch ALL apps under apps/*; on a save, deploy ONLY the app that changed.
#   app-dev.sh whatsapp   → watch just that one app.
#
# Deploys ONLY apps present in the running extension's scraper registry (enabled or installed) — a
# save under apps/<foo>/ where <foo> isn't registered is skipped (nothing to enable). This lets it run
# as a single dev WORKER (tmux.sh: `start app-dev`) covering every app you actually run.
#
# The DASHBOARD hot-reloads with NO page reload (the host polls the app's installed_sha and remounts
# the sandbox iframe when it changes). A COLLECTOR change additionally re-registers the userScript and
# reloads the web.whatsapp.com / facebook.com worker tab so the new content code injects.
#
# NOTHING here restarts the engine/SW/offscreen/Chrome — app-only changes never need ./build.sh.
# Saves are committed to the app's dev branch and installed HERE with `./app <slug> push --install`; peers only ever get
# master, which moves through an approved review (merge dev -> master, push master). See ensure_dev_branch below.
# Requires inotifywait (inotify-tools) + CDP on $CDP_PORT (default 9223).
set -uo pipefail
DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )/.." && pwd )"; cd "$DIR"
# Without inotifywait the watch loop below read an empty pipe and the worker EXITED SILENTLY right after
# its banner (2026-11-01: dead for days, so IG 0173221 shipped without its rebuilt collector bundle).
if ! command -v inotifywait >/dev/null 2>&1; then
  msg="app-dev DOWN: inotifywait missing (needs: sudo apt install inotify-tools) — app bundles are NOT rebuilt on save; rebuild by hand (npx vite build --config apps/<slug>/vite.collector.config.js) before ./app <slug> push"
  echo "[app-dev $(date +%T)] $msg" >&2
  bash "$DIR/tools/notify-agent.sh" "$msg" 2>/dev/null || true
  exec sleep infinity   # stay visibly broken in the pane instead of vanishing
fi
ONLY="${1:-}"                                  # optional: restrict to one slug
CDP_PORT="${CDP_PORT:-${CfT_PORT:-9223}}"

# --- CDP helpers ---------------------------------------------------------------
_ws() { # $1 = url substring
  curl -s --max-time 4 "http://127.0.0.1:$CDP_PORT/json" 2>/dev/null \
    | python3 -c "import sys,json;[print(t['webSocketDebuggerUrl']) for t in json.load(sys.stdin) if '$1' in t.get('url','') and 'sw.js' not in t.get('url','')]" | head -1
}
_eval() { # $1 = ws url, $2 = expression → prints JSON value
  node -e '
    const WebSocket=require("ws"); const ws=new WebSocket(process.argv[1]);
    ws.on("open",()=>ws.send(JSON.stringify({id:1,method:"Runtime.evaluate",params:{expression:process.argv[2],awaitPromise:true,returnByValue:true,timeout:60000}})));
    ws.on("message",d=>{const m=JSON.parse(d); if(m.id===1){const v=m.result&&m.result.result&&m.result.result.value; console.log(v===undefined?"":JSON.stringify(v)); ws.close(); process.exit(0);}});
    ws.on("error",()=>process.exit(1)); setTimeout(()=>process.exit(1),62000);
  ' "$1" "$2" 2>/dev/null
}

# Slugs registered in the running extension (so we only try to deploy real apps).
registered_slugs() {
  local off; off="$(_ws offscreen.html)"; [ -z "$off" ] && return 1
  _eval "$off" "(async()=>{const r=await chrome.runtime.sendMessage({type:'scraper:list-summaries'});return (r&&r.scrapers||[]).filter(s=>!s.isEngine).map(s=>s.slug).join(',');})()" | tr -d '"'
}

enable_app() { # $1 = slug
  local off; off="$(_ws offscreen.html)"; [ -z "$off" ] && { echo "  ! no offscreen target"; return 1; }
  _eval "$off" "(async()=>{const e=await chrome.runtime.sendMessage({type:'scraper:enable',slug:'$1'});return 'enabled@'+String(e&&e.sha).slice(0,8);})()" | tr -d '"'
}
# Make the RUNNING user scripts match the code we just deployed.
#
# This used to drive `host.html` (the DASHBOARD page) and bail silently when no dashboard tab was
# open — which is the NORMAL and DESIRED state, since an open dashboard degrades collection. Net
# effect: user scripts were effectively NEVER auto-reloaded after an app change, and the collector
# quietly kept running the previous bundle. It also omitted Instagram, and never verified anything.
# tools/reload-collectors.mjs drives the extension SERVICE WORKER (always present), covers every
# app host, reloads tabs so injection actually occurs, and waits for proof. Run it SYNCHRONOUSLY —
# the old fire-and-forget subshell could fail unobserved.
reregister_and_reload_collector() {
  # NOTE the ${PIPESTATUS[0]}: piping through sed would otherwise mask a non-zero exit from the
  # reloader, so a FAILED verification would read as success — the exact silent-failure mode this
  # whole tool exists to eliminate.
  CDP_PORT="$CDP_PORT" node "$DIR/tools/reload-collectors.mjs" "$@" 2>&1 | sed 's/^/  /'
  local rc=${PIPESTATUS[0]}
  [ "$rc" -ne 0 ] && echo "  ✗ COLLECTOR RELOAD FAILED (rc=$rc) — collectors may be running OLD code"
  return "$rc"
}

# AUTO-COMMITS GO TO BRANCH dev, NEVER master (board #20/5 part 2, 2026-11-15). Peers pull an app's master only
# (#20/5 part 1), and master moves only when a review is approved (merge dev -> master, push master). dev-a's
# instagram auto-commits 47c799e/65f46be reached dev-b straight from master and broke ig_post_images (#2482).
# Getting onto dev never changes a file under the editor: dev is created at HEAD, or fast-forwarded to HEAD (it was
# merged), and only then switched to. A dev with commits HEAD lacks is left alone and the save is NOT committed.
ensure_dev_branch() { # $1 = app dir
  local app="$1" cur
  cur="$(git -C "$app" symbolic-ref -q --short HEAD)" || { echo "  ✗ $app: detached HEAD — NOT committed (check out dev)"; return 1; }
  [ "$cur" = dev ] && return 0
  if git -C "$app" rev-parse -q --verify refs/heads/dev >/dev/null; then
    if ! git -C "$app" merge-base --is-ancestor dev HEAD; then
      local msg="APP-DEV: $app is on '$cur' and its dev branch has commits '$cur' lacks — save NOT committed; switch to dev yourself (git -C $app switch dev)"
      echo "  ✗ $msg"; bash "$DIR/tools/notify-agent.sh" "$msg" >/dev/null 2>&1 || true
      return 1
    fi
    git -C "$app" fetch -q . HEAD:dev || { echo "  ✗ could not fast-forward dev to $cur — NOT committed"; return 1; }
    git -C "$app" switch -q dev || { echo "  ✗ could not switch to dev — NOT committed"; return 1; }
  else
    git -C "$app" switch -q -c dev || { echo "  ✗ could not create dev — NOT committed"; return 1; }
  fi
  echo "  → on branch dev (was $cur): auto-commits go to dev; master moves only through a review"
}

deploy() { # $1 = slug, $2 = what ('dashboard'|'collector'|'both')
  local slug="$1" what="$2" app="apps/$1"
  echo "── $(date +%H:%M:%S) [$slug] change ($what) → build+push+enable"
  [ "$what" != collector ] && [ -f "$app/vite.dashboard.config.js" ] && { npx vite build --config "$app/vite.dashboard.config.js" >/dev/null 2>&1 && echo "  ✓ dashboard bundle" || echo "  ✗ dashboard build FAILED"; }
  [ "$what" != dashboard ] && [ -f "$app/vite.collector.config.js" ] && { npx vite build --config "$app/vite.collector.config.js" >/dev/null 2>&1 && echo "  ✓ collector bundle" || echo "  ✗ collector build FAILED"; }
  ensure_dev_branch "$app" || return 1
  git -C "$app" add -A
  local committed=0
  git -C "$app" commit -q -m "app-dev: $slug $what $(date +%s)" 2>/dev/null && { committed=1; echo "  ✓ committed to dev"; } || echo "  = no change to commit"
  # ./app push runs the schema-MIGRATION GATE (docs/APP-SCHEMA-MIGRATIONS.md). If it refuses, STOP —
  # enabling/reloading would just re-run the previously published rev and hide the refusal.
  # --install: run dev HERE (the explicit install path). Peers still get only master.
  local out prc; out="$(CDP_PORT="$CDP_PORT" ./app "$slug" push "$app" --install 2>&1)"; prc=$?
  echo "$out" | sed 's/^/  /' | tail -2
  if [ "$prc" -ne 0 ]; then
    echo "$out" | grep -E '✗' | sed 's/^/  /'
    echo "  ✗ PUSH REFUSED — NOT enabled/reloaded. Schema change without a migration? → node tools/new-app-migration.mjs $app <name>"
    return 1
  fi
  # NOTHING NEW, NOTHING TO DO (#162/4/4/1, 2026-12-10). A file event with no new commit and nothing written to the
  # store (a git merge or checkout rewriting files, a save without changes) used to run the whole enable + reload
  # anyway. Each reload is one page load on every worker tab, which is what pushed the Facebook account past its
  # hourly page-load budget.
  if [ "$committed" = 0 ] && printf '%s' "$out" | grep -q ' 0 objects written'; then
    echo "  = $slug unchanged in the store — not re-enabled, no tab reloaded"
    return 0
  fi
  echo "  → $(enable_app "$slug")   (dashboard hot-reloads automatically)"
  # NO UNREGISTER-ALL + RELOAD-ALL HERE (#162/4/4/1, 2026-12-10). tools/reload-collectors.mjs unregistered EVERY
  # collector and reloaded EVERY app's worker tab; the service worker's register-collectors alarm then read the empty
  # registration as a loss and forced a recovery that reloaded all tabs again (2 to 3 Facebook page loads per deploy,
  # 2 to 6 deploys per merge). The engine already handles a new collector: when installed_sha changes it
  # re-registers and reloads ONLY that app's tabs ("collector code changed for <slug> → reloaded N tab(s)", within a
  # minute). reload-collectors.mjs stays for manual recovery.
  [ "$what" != dashboard ] && echo "  → the engine re-registers $slug's collector and reloads only its tab(s) within ~1 min"
}

# --- Watch set: every apps/<slug>/ (or just the one) ---------------------------
WATCH=()
if [ -n "$ONLY" ]; then
  [ -d "apps/$ONLY" ] || { echo "no such app: apps/$ONLY" >&2; exit 1; }
  WATCH+=( "apps/$ONLY" )
else
  for d in apps/*/; do [ -d "$d" ] && WATCH+=( "$d" ); done
fi
[ ${#WATCH[@]} -gt 0 ] || { echo "no apps to watch under apps/" >&2; exit 1; }

echo "app-dev: watching ${#WATCH[@]} app(s): ${WATCH[*]}  (CDP $CDP_PORT). Save to deploy."
# Watch each app dir recursively; the changed FILE tells us the slug + which bundle to rebuild.
# ONE DEPLOY PER BURST (#162/4/4/1, 2026-12-10): a merge or an editor save writes several files (and git writes each
# as create + move), and every event ran its own full deploy — 6 deploys in 2 minutes for one websites merge. Collect
# the events until 3 s pass with none, then deploy each app once with the widest kind seen.
next_path() {
  local p; declare -gA BURST=(); read -r p || return 1
  while :; do
    case "$p" in */bundle.js|*/collector.bundle.js|*.css|*/.git/*) ;; *)
      local s k; s="$(printf '%s' "$p" | sed -E 's#^apps/([^/]+)/.*#\1#')"
      case "$p" in apps/*/content/*) k=collector ;; apps/*/dashboard/*|apps/*/*.svelte) k=dashboard ;; *) k=both ;; esac
      if [ -z "${BURST[$s]:-}" ]; then BURST[$s]="$p|$k"
      elif [ "${BURST[$s]#*|}" != "$k" ]; then BURST[$s]="$p|both"; fi ;;
    esac
    read -r -t 3 p || break
  done
  return 0
}
while next_path; do
 for slug in "${!BURST[@]}"; do
  fullpath="${BURST[$slug]%|*}"; kind="${BURST[$slug]#*|}"
  [ -n "$ONLY" ] && [ "$slug" != "$ONLY" ] && continue
  # only deploy apps that are actually registered in the running extension
  # An EMPTY list means the extension could not answer (DB busy, Chrome restarting), not "no apps registered"
  # (2026-11-08: one busy minute made it skip a facebook edit as 'not registered', and the fix never deployed).
  # Retry, and say so plainly when it stays empty.
  reg=",,"; for _try in 1 2 3 4 5 6; do reg=",$(registered_slugs),"; [ "$reg" != ",," ] && break; sleep 10; done
  if [ "$reg" = ",," ]; then
    echo "  ! could not list registered apps (extension busy or down) — $slug NOT deployed; save again when it answers"
    bash "$DIR/tools/notify-agent.sh" "APP-DEV: $slug edit NOT deployed — the extension did not answer scraper:list-summaries for 60 s" >/dev/null 2>&1 || true
    continue
  fi
  case "$reg" in *",$slug,"*) : ;; *) echo "  (skip $slug — not registered in the running extension)"; continue ;; esac
  deploy "$slug" "$kind"
 done
done < <(
  inotifywait -q -m -e close_write,move,create -r "${WATCH[@]}" \
    --exclude '(bundle\.js|collector\.bundle\.js|\.css|\.git)' --format '%w%f' 2>/dev/null
)
