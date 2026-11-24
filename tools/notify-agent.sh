#!/bin/bash
# notify-agent.sh "<message>" — ESCALATE TO THE AGENT, NOT THE HUMAN.
#
# WHY THIS EXISTS (2026-07-29): the monitors escalated with `tmux display-message`, which flashes in
# the USER's status bar and vanishes. That is backwards. The user is not the one who fixes a dead
# collector — the AGENT is. During a 3.5-HOUR capture outage the monitors correctly printed
# "COLLECTION PRESUMED DOWN" into their own panes, and nothing woke the agent, so nothing acted on it.
# A monitor whose alarm reaches no one who can ACT is decoration.
#
# This types the alert straight into the Claude pane as a prompt, so the agent is interrupted and MUST
# respond. The pane is discovered by TITLE (Claude Code sets its pane title), with a pinned fallback,
# because pane INDEXES move whenever windows are added.
#
# The send-keys pattern needs sleeps between the text and the Enter keypresses or Claude Code does not
# register the submit (see the user's global CLAUDE.md).
set -uo pipefail
MSG="${1:-collection alert}"
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# Find the Claude pane: the one whose current command is `bash` but whose TITLE is not a worker name.
# Claude Code sets a descriptive pane title (e.g. "⠐ Debug reactions collection…"), never a bare
# worker name, so exclude the known worker titles and `dev-a`/`chrome`.
# Find the Claude pane by its WINDOW: tmux.sh puts Claude in its own window, and Claude Code sets a
# descriptive pane title. Worker panes all live in the shared `dev`/index-0 window and are titled with
# their worker name. Matching on "a bash pane that is not a known worker" BROKE the moment a new worker
# pane appeared (it grabbed the new reactions-monitor pane instead of Claude). So: prefer an explicit
# AGENT_PANE, else the pane whose title contains no known worker name AND is alone in its window.
# Pane id in session $1 whose process tree holds a `claude` process with cwd = this repo (first match).
claude_pane_by_process() {
  local sess="$1" procs
  procs="$(ps -e -o pid=,ppid=,comm= 2>/dev/null)"
  tmux list-panes -s -t "$sess" -F '#{pane_id} #{pane_pid}' 2>/dev/null | while read -r pid0 ppid0; do
    # every descendant of the pane's root process
    local kids="$ppid0" all="$ppid0" k
    while [ -n "$kids" ]; do
      kids="$(awk -v set=" $kids " 'index(set, " " $2 " ") {print $1}' <<<"$procs" | tr '\n' ' ')"
      all="$all $kids"
    done
    for k in $all; do
      [ "$(awk -v p="$k" '$1==p {print $3}' <<<"$procs")" = claude ] || continue
      [ "$(readlink "/proc/$k/cwd" 2>/dev/null)" = "$DIR" ] && { echo "$pid0"; return; }
    done
  done | head -1
}

find_claude_pane() {
  local p
  # SCOPE EVERY LOOKUP TO **THIS SESSION** (2026-08-02). `tmux list-panes -a` spans EVERY session on
  # the tmux server — including other projects and other people's work. Step 1 took the FIRST pane
  # running `claude`, which was a DIFFERENT session entirely ("finance-2", titled "Review July work
  # hours and currency rates"), so this project's collection alarms were being typed as prompts into
  # an unrelated agent's conversation. That is worse than a missed alert: it injects text into
  # someone else's session. Never use `-a` here; always restrict to $SESS.
  local SESS
  SESS="$(tmux display-message -p '#{session_name}' 2>/dev/null)"
  [ -z "$SESS" ] && return   # not inside tmux: caller falls back / prints only

  # 0) BY PROCESS TREE (2026-10-28): the pane in THIS SESSION with a `claude` process among its descendants
  #    whose cwd is this repo. Independent of pane index (panes renumber when an earlier one closes) and of
  #    pane title (tmux.sh now sets allow-set-title off, so Claude no longer retitles its pane — which broke
  #    step 2 and left every alert with "NO AGENT PANE").
  p="$(claude_pane_by_process "$SESS")"
  [ -n "$p" ] && { echo "$p"; return; }
  # 1) A pane in THIS SESSION running the `claude` binary. Usually right, but NOT reliable: while
  #    Claude Code executes a tool it forks, so pane_current_command reads `bash`/`node`.
  p="$(tmux list-panes -s -t "$SESS" -F '#{pane_id}|#{pane_current_command}' 2>/dev/null \
        | awk -F'|' '$2=="claude"{print $1; exit}')"
  [ -n "$p" ] && { echo "$p"; return; }
  # 2) THE RELIABLE SIGNAL: Claude Code sets a DESCRIPTIVE pane title (e.g.
  #    "⠐ Debug reactions collection…"). Every tmux.sh worker pane is titled with its bare worker
  #    name, and shells are titled with the short hostname. So: the pane whose title is none of those.
  #    This replaces a `window_panes==1` test that was simply WRONG — the agent's window has 2 panes,
  #    so that branch never matched and discovery fell through to a HARDCODED `%6`. That constant is
  #    correct only by luck and breaks the moment panes are recreated, which would silently send every
  #    collection alarm into the void (or into another worker's pane).
  tmux list-panes -s -t "$SESS" -F '#{pane_id}|#{pane_title}' 2>/dev/null | awk -F'|' -v host="$(hostname -s)" '
    {
      t=$2
      if (t==host || t=="chrome" || t=="chrome-wa" || t=="vite" || t=="app-dev") next
      # a bare worker name: lowercase/digits/dashes only, no spaces — skip it
      if (t ~ /^[a-z0-9][a-z0-9._-]*$/) next
      print $1; exit
    }'
}

PANE="${AGENT_PANE:-$(find_claude_pane)}"

# NO HARDCODED PANE FALLBACK. This used to fall back to a literal `%6`, which is a SERVER-WIDE id:
# once panes are recreated (or another session claims that id) the fallback types this project's
# alerts into an arbitrary pane — possibly another user's agent. If we cannot identify the pane in
# THIS session, print to stderr and exit non-zero. A visible un-delivered alert is strictly better
# than one delivered to the wrong conversation.
if [ -z "$PANE" ]; then
  echo "[notify-agent $(date +%H:%M:%S)] NO AGENT PANE in this session — not sending. MSG: $MSG" >&2
  exit 1
fi

# BELT AND BRACES: verify the chosen pane really is in THIS session before typing into it. Cheap, and
# it catches an AGENT_PANE override that points somewhere else.
SESS="$(tmux display-message -p '#{session_name}' 2>/dev/null)"
if [ -n "$SESS" ] && ! tmux list-panes -s -t "$SESS" -F '#{pane_id}' 2>/dev/null | grep -qx -- "$PANE"; then
  echo "[notify-agent $(date +%H:%M:%S)] REFUSING: pane $PANE is not in session '$SESS'. MSG: $MSG" >&2
  exit 1
fi

# Type the alert, then Enter twice with sleeps (Claude Code needs the pause to register the submit).
tmux send-keys -t "$PANE" "$MSG" 2>/dev/null && sleep 0.6 \
  && tmux send-keys -t "$PANE" Enter 2>/dev/null && sleep 0.6 \
  && tmux send-keys -t "$PANE" Enter 2>/dev/null
echo "[notify-agent $(date +%H:%M:%S)] -> $SESS:$PANE :: $MSG"
