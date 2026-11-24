// Extract the GraphQL operation name from a URL-encoded request body.
//
// SHARED ON PURPOSE — imported by BOTH the capture path (background/capture-chrome.js, which sets
// r.op at insert time) and the history backfill (worker/scheduler.js). These MUST produce identical
// results: if they diverge, some rows get one spelling of the name and some another, and a view
// matching `op = 'X'` silently misses rows — a data-loss-shaped bug, not a slow one. One definition,
// one behaviour.
//
// Both spellings occur in the wild and BOTH must be handled: FB/IG send `api_req_friendly_name=` as
// a form field, some requests carry `fb_api_req_friendly_name=` or `operationName=`. Matching only
// one leaves `op` NULL for real traffic.
//
// Anchored on `(?:^|&)` and stopped at `&` so a body containing the string elsewhere cannot widen
// the match (e.g. `notapi_req_friendly_name=Sneaky&api_req_friendly_name=Real` → `Real`).
// Returns null when there is no body or no operation name (GETs, non-GraphQL captures); those are
// matched on other indexed columns.
// APP-DECLARED OP RULES ARE A FIRST-CLASS FACILITY (2026-09-07). Any app can tag its own captures at
// insert time by declaring `capture.opRules: [{ match: <regex source>, op: <name> }]` in its manifest
// — the engine threads the enabled apps' compiled rules into `opRules` here. This is what lets an
// app's snapshot VIEW match on `r.op = 'X'` (a covering seek via r_op_id_idx) INSTEAD of the forbidden
// `url LIKE '%…%'` full scan of the multi-GB r table (the exact scan that wedged the yad2 result
// views). It is NOT yad2-specific: FB/IG's built-in rules below are the same idea hardcoded; opRules
// generalises it so every app gets the index without an engine change. Rules are consulted AFTER the
// built-in GraphQL/REST detection (so a body-tagged GraphQL op always wins) and matched against the
// URL. `opRules` is an array of { re: RegExp, op: string } (pre-compiled by the caller) OR
// { match: string, op } (compiled here on the fly for the backfill path). First match wins.
export function extractOpName(reqBody, url, opRules) {
  if (reqBody && typeof reqBody === 'string') {
    const m = /(?:^|&)(?:fb_)?api_req_friendly_name=([^&]+)/.exec(reqBody)
           || /(?:^|&)operationName=([^&]+)/.exec(reqBody);
    if (m) {
      try { return decodeURIComponent(m[1]); } catch { return m[1]; }
    }
  }
  // REST ENDPOINTS GET A SYNTHETIC op (2026-07-31). Not every meaningful response is GraphQL.
  // Instagram now serves post likers from a REST GET:
  //   https://www.instagram.com/api/v1/media/<media_id>/likers/   -> {"users":[{pk,username,...}]}
  // A GET has NO request body, so op stayed NULL, the capture was never tagged, and post_likers
  // (which matches `r.op = 'PolarisPostLikedByListDialogQuery'`) skipped it entirely. Result: the
  // liker dialog opened and returned 20 real reactors while IG collection recorded ZERO for hours.
  // Tagging it here keeps the view on an INDEXED equality match — the alternative, matching
  // `url LIKE '%/likers/%'` in the view, is a leading-wildcard scan of a ~30GB table and is
  // forbidden by the "nothing queries r without an index" rule.
  if (url && typeof url === 'string') {
    if (/\/api\/v1\/media\/\d+\/likers\/?(?:\?|$)/.test(url)) return 'IGRestMediaLikers';
    // OUR OWN "following" list — same reasoning as likers above: a REST GET has no request body, so
    // without a synthetic op it lands with op NULL and is invisible to any indexed view.
    // Path: /api/v1/friendships/<user_pk>/following/?count=…&max_id=…
    // NOT to be confused with /api/v1/friendships/show_many/, which is a per-account STATUS check for
    // whoever happens to be on screen (keyed by bare pk, no usernames) — not a list of anything.
    if (/\/api\/v1\/friendships\/\d+\/following\/?(?:\?|$)/.test(url)) return 'IGRestFollowing';
    // APP-DECLARED URL→op rules (the generic facility). Checked last so built-in detection wins.
    if (opRules && opRules.length) {
      for (const rule of opRules) {
        if (!rule || !rule.op) continue;
        let re = rule.re;
        if (!re && rule.match) { try { re = new RegExp(rule.match); } catch { continue; } }
        try { if (re && re.test(url)) return rule.op; } catch {}
      }
    }
  }
  return null;
}
