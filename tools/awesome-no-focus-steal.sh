#!/bin/bash
# Deny FOCUS-STEALING (window-raise) from the DEV CfT Chrome only — runtime, NOT persisted.
#
# WHY: the Facebook collector self-drives by TOP-LEVEL navigations (window.location.assign to the next
# permalink). Chromium raises its window on a top-level nav (an EWMH _NET_ACTIVE_WINDOW request), and
# AwesomeWM honors it → the dev Chrome pops to the foreground and steals keyboard focus every job cycle.
# The engine's SW guard only deflects the active TAB, not the window RAISE — this covers the raise.
#
# SCOPE (strict, cannot touch your personal browser): matches ONLY a client whose
#   class == "Chromium-browser"  AND  instance contains ".cft-profile"
# i.e. exactly the CfT dev Chrome launched with --user-data-dir=<repo>/.cft-profile. Your personal
# Chrome is class "Google-chrome" (never matched); Firefox/terminals never matched.
#
# NON-GLOBAL: injected at RUNTIME into the running AwesomeWM via awesome-client. It is NOT written to
# ~/.config/awesome/rc.lua, so it affects only THIS session and vanishes on a WM restart. Re-run this
# script (e.g. from tmux.sh after starting the dev Chrome) to re-apply.
#
# The rule: on request::activate for the CfT client, if the activation context is NOT a genuine user
# action (mouse click/enter), DENY it — that's the app auto-raising itself. A real user click still
# focuses the window normally, so you can always click into the dev Chrome to inspect it.
set -euo pipefail

# AwesomeWM runs on its OWN session bus, which is often NOT the DBUS_SESSION_BUS_ADDRESS a tmux/cron
# subshell inherits. ALWAYS discover awesome's real bus from its /proc environ and target that — don't
# trust an inherited address (it can point at a different bus and silently no-op). No awesome → exit 0
# quietly (headless peers / non-Awesome sessions must not fail their Chrome launch over this).
AWPID="$(pgrep -x awesome | head -1 || true)"
[ -z "$AWPID" ] && { echo "[no-focus-steal] AwesomeWM not running — skipping (dev-only)"; exit 0; }
ADDR="$(tr '\0' '\n' < "/proc/$AWPID/environ" 2>/dev/null | sed -n 's/^DBUS_SESSION_BUS_ADDRESS=//p' | head -1)"
[ -z "$ADDR" ] && { echo "[no-focus-steal] could not read awesome DBUS address — skipping"; exit 0; }
export DBUS_SESSION_BUS_ADDRESS="$ADDR"
# Also inherit awesome's DISPLAY/XAUTHORITY so awesome-client can reach it from any shell.
AWDISP="$(tr '\0' '\n' < "/proc/$AWPID/environ" 2>/dev/null | sed -n 's/^DISPLAY=//p' | head -1)"
[ -n "$AWDISP" ] && export DISPLAY="$AWDISP"

# AwesomeWM v4.3: request::activate is served by awful.ewmh's default handler, which PERFORMS the
# activation. To VETO it we register an ewmh activate FILTER (awful.ewmh.add_activate_filter): if any
# filter returns false for a (client, context), the activation is denied. This is the supported,
# surgical way — it doesn't disturb any other client or the stock handlers.
awesome-client <<'LUA'
do
  local awful = require("awful")
  -- awful.ewmh has no public REMOVE for activate filters, so re-running would stack duplicates. We
  -- install the closure exactly ONCE, and have it delegate to a swappable global predicate + an
  -- enable flag. Re-running just refreshes those globals — the single registered closure re-reads
  -- them each call, so behavior updates with no duplicate filters and no WM restart.
  _G.__cft_enabled = true
  _G.__cft_predicate = function(c, context)
    if not (c and c.class == "Chromium-browser"
              and c.instance and c.instance:find(".cft-profile", 1, true)) then return end  -- other clients: no opinion
    -- DENY ONLY THE APP'S OWN RAISE (2026-10-19). Chromium's self-activation arrives as context "ewmh"
    -- (_NET_ACTIVE_WINDOW). Everything else is the user: tasklist/taskbar click, keybinding, client.jumpto,
    -- mouse. The old allow-list (mouse_click/mouse_enter only) also refused the TASKBAR click — once the window
    -- moved to tag 4 the user could not bring it up at all.
    if context == "ewmh" then return false end                                            -- app-initiated raise: DENY
    return                                                                                -- user action: no opinion (allow)
  end
  if not _G.__cft_filter_installed then
    awful.ewmh.add_activate_filter(function(c, context, hints)
      if not _G.__cft_enabled then return end
      return _G.__cft_predicate(c, context, hints)
    end)
    _G.__cft_filter_installed = true
    return "installed"
  else
    return "refreshed (predicate updated, no duplicate filter)"
  end
end
LUA

# ---- OPTIONALLY PIN THE DEV CHROME TO A WORKSPACE (TAG) — PER-INSTANCE SETTING ----
# Which tag (if any) is a choice of THIS machine's desktop, not of the repo: it comes from CFT_TAG, else from
# "awesomeTag" in the gitignored .dev-instance.json (dev-a: 4). Unset = do not move the window at all.
# (Was hardcoded to tag 1 for every instance until 2026-10-19.)
DIR_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [ -z "${CFT_TAG:-}" ] && [ -f "$DIR_ROOT/.dev-instance.json" ]; then
  CFT_TAG="$(node -e 'try{const v=require(process.argv[1]).awesomeTag;if(v!=null)console.log(v)}catch{}' "$DIR_ROOT/.dev-instance.json" 2>/dev/null)"
fi
case "${CFT_TAG:-}" in
  '') echo "[no-focus-steal] no awesomeTag for this instance — dev Chrome window not pinned to a tag"; exit 0;;
  *[!0-9]*) echo "[no-focus-steal] awesomeTag/CFT_TAG='$CFT_TAG' is not a tag number — not pinning"; exit 0;;
esac
# Same STRICT match as the activate filter above: ONLY class "Chromium-browser" whose instance
# contains ".cft-profile" (the CfT dev Chrome). The personal browser is class "Google-chrome" and is
# never touched. Runtime-only, like the rest of this script — nothing is written to rc.lua.
#
# Two parts, both needed:
#   1) A `manage` signal handler so EVERY newly-mapped dev-Chrome window lands on the configured tag (this covers
#      the worker tabs' windows and any relaunch, not just the first one).
#   2) A sweep over already-open clients, so re-running this script fixes a Chrome that is already up.
# Moving a client to a tag does NOT raise or focus it, so this cannot reintroduce focus stealing —
# and c:move_to_tag() deliberately does not switch the VIEWED tag, so your current workspace stays put.
sed "s/__CFT_TAG__/$CFT_TAG/g" <<'LUA' | awesome-client
do
  local awful = require("awful")
  local function cft_tag1(c)
    if not (c and c.class == "Chromium-browser"
              and c.instance and c.instance:find(".cft-profile", 1, true)) then return end
    local s = c.screen or awful.screen.focused()
    local t = s and s.tags and s.tags[__CFT_TAG__]
    if t then c:move_to_tag(t) end        -- move only; never raises, never switches the viewed tag
  end
  _G.__cft_tag1 = cft_tag1
  if not _G.__cft_tag1_installed then
    client.connect_signal("manage", function(c) if _G.__cft_tag1 then _G.__cft_tag1(c) end end)
    _G.__cft_tag1_installed = true
  end
  local n = 0
  for _, c in ipairs(client.get()) do
    if c.class == "Chromium-browser" and c.instance and c.instance:find(".cft-profile", 1, true) then
      cft_tag1(c); n = n + 1
    end
  end
  return "tag __CFT_TAG__ rule active; moved " .. n .. " existing dev-Chrome window(s)"
end
LUA
echo "[no-focus-steal] ewmh activate-filter applied to CfT dev Chrome (class=Chromium-browser, .cft-profile) — runtime only, not persisted"
echo "[no-focus-steal] dev Chrome pinned to workspace/tag $CFT_TAG (new windows + existing ones), without raising or switching your view"
