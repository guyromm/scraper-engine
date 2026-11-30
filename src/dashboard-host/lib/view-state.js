// URL-persisted state for ENGINE views (src/dashboard-host/views/*).
//
// THE RULE (CLAUDE.md): if a click changes what is on screen, it must change the URL, and a refresh
// must land the user back on the exact screen they were looking at. That includes SUB-TABS inside a
// view — a sub-tab held in a plain `$state` is lost on refresh and dumps the user on the first tab,
// which is exactly the bug shipped in the DB view (2026-08-10).
//
// Engine views run in the TOP FRAME and own `location.hash` directly, so they use this. App
// dashboards run in a sandboxed iframe, cannot touch the hash, and must use the host's
// `chrome.appState` bridge instead — do not use this file there.
//
// Hash shape is `#/?tool=db&dbtab=retire` or `#/?scope=engine&tab=config&ctab=remotes` (#431). Host keys (`scope`,
// `tab`, `tool`, and the legacy `app`/`eview`) are never touched here; each view namespaces its own key (`dbtab`,
// `ctab`, …) so two views can't collide.

const HOST_KEYS = new Set(['scope', 'tab', 'tool', 'app', 'eview']);

function params() {
  return new URLSearchParams((location.hash || '').replace(/^#\/?\??/, ''));
}

/** Read one view key from the hash, falling back when absent or not in `allowed`. */
export function readViewKey(key, allowed, fallback) {
  const v = params().get(key);
  // TOLERANT restore: an unknown value (stale link, renamed tab) falls back rather than rendering
  // an empty screen.
  if (v && (!allowed || allowed.includes(v))) return v;
  return fallback;
}

/**
 * Write one view key into the hash, preserving everything else.
 *
 * REPLACE, not push: a sub-tab is "which screen", but these are cheap lateral moves within one
 * view, and pushing would fill the Back stack with tab clicks. The top-level `eview` change already
 * pushed a history entry when the user entered this view. (Sort/filter keys are likewise replaces.)
 */
export function writeViewKey(key, value) {
  try {
    const p = params();
    if (value == null || value === '') p.delete(key);
    else p.set(key, value);
    // Keep host keys first so the hash stays readable/shareable.
    const host = [], rest = [];
    for (const [k, v] of p.entries()) {
      (HOST_KEYS.has(k) ? host : rest).push(`${k}=${encodeURIComponent(v)}`);
    }
    const next = '#/?' + [...host, ...rest].join('&');
    if (next === location.hash) return;
    history.replaceState(null, '', location.href.split('#')[0] + next);
  } catch { /* never let a URL write break the view */ }
}
