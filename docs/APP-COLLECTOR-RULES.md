# How to write an app collector that PERFORMS, DOESN'T HANG, DOESN'T WASTE, and ESCALATES

**Read `docs/APP-AUTHORING.md` first.** It fixes where data comes from: traffic -> `r` -> SQL VIEW -> `snapshotMap`
-> `*_snapshot`. A collector drives pages and keeps its own queue/attempt state; it never parses responses or writes
data rows.

Rules every `apps/<slug>/content/index.js` collector MUST follow. Written 2026-09-23 after the IG
liker collector spent a full DAY rotating across profiles producing ~0 new likers while every monitor
stayed green — because it measured the wrong things and had no defence against dead/unpredictable pages.
These are not style preferences; each rule is paid for by a real outage. The engine cannot enforce most
of them (the collector is app code), so they live here and MUST be applied by hand in every app.

The four obligations, in priority order:

## 1. PERFORM — measure and optimise for YIELD, never liveness

- **The metric is NEW data collected, never "the collector is running".** A collector that visits pages,
  fires the site's ops, and advances its diag marks can still collect ZERO new rows — re-fetching what
  it already holds, or hitting empty/blocked pages. Liveness (marks advancing, ops firing, capture-age
  fresh) answers "is it alive"; only NEW distinct rows answer "is it producing". Report and alarm on the
  latter. (IG fired the liker op 66× in a window and banked 0 new likers; the monitor counted the 66 op
  captures as health and never fired. FB had the identical bug earlier — 84% re-collection reported as
  "healthy". See [[capture-age-is-not-progress]], [[new-reaction-metric-key-inflation]].)
- **Rank work by expected NEW yield per unit cost, not by a fixed clock and not by what you already
  have.** A revisit clock re-hits pages with nothing new; ranking by `like_count`/`row_count` re-picks
  the richest page you already drained. Score = `expected_new / time_cost`, decayed per empty visit,
  floored so nothing is retired forever. (This is the FB reaction scheduler / ig_*_yield views —
  [[reaction-yield-scheduler]].) A page you have fully drained must score ~0 so the collector moves on.
- **A never-visited target has the only guaranteed headroom.** Prefer it. But do not let "never visited"
  outrank real value blindly (a decade-old dead handle is never-visited AND worthless).

## 2. DON'T HANG — every wait is bounded, every dead end is an exit, not a loop

- **Every DB call and every page-wait is TIMEBOXED.** A sendMessage to the DB worker can hang forever
  (single connection busy); a `waitForSelector` can wait forever on a page that never renders it. Wrap
  each in a timeout; losing one query/element is cheap (next tick redoes it), losing the collector is
  not. (IG froze 7 min on one un-timeboxed stampProfile UPDATE.) The engine gives you no watchdog inside
  the collector — you write the timeouts.
- **A blocked / 404 / dead page is "this page is FINISHED", never a permanent early-return AND never a
  silent re-loop.** Detect it (isBlocked: prose+buttons, "isn't available", HTTP-error shell), record
  it (see rule 3), and fall through to claim the NEXT unit of work. A dead page that just `return`s with
  no state change is re-selected next cycle → an invisible infinite loop that LOOKS like healthy
  rotation. (IG: `blocked-page:moving-on` returned without recording which page or backing it off, so
  the same dead profiles were re-picked for a day.)
- **A "go home / go to X" navigation where X is ALREADY the current page is a no-op that wedges.** If
  your recovery is "navigate to the seed page" and you are already on it, `location.assign` does nothing,
  the script does not reload, and any `navigating` latch stays stuck forever. Guard every recovery-nav
  with "am I already there?" and fall through to a real claim instead. (FB react-goto navCold wedge —
  [[react-goto-navcold-stall]]; IG no-tile:retry-here loop.)
- **The re-entrancy latch and the idle re-drive are mandatory.** One drive at a time (a `_driving`
  latch), and an idle timer that re-drives when parked with nothing in flight — so a tab left idle picks
  up newly-due work instead of sitting dead. A latch that a no-op nav leaves stuck must have a watchdog
  that force-clears it after longer-than-any-legit-nav. ([[collector-userscript-selfheal]].)

## 3. DON'T WASTE / DON'T RE-HIT AN UNPREDICTABLE FAILURE — back off, and RANDOMISE within a bucket

- **When a specific target fails UNPREDICTABLY (blocked, 404, no-tile, empty), MARK IT so it is not
  re-selected immediately.** Two mechanisms, both required:
  - **(a) A per-target backoff / cooldown on failure.** Stamp the failing target with a "tried, got
    nothing" timestamp AND a failure counter, and exclude it from selection for a growing interval
    (short at first — the failure may be transient; longer as the streak grows). A target that fails N
    times running is effectively dead: score it to the floor so it is only retried rarely. NEVER let a
    high stored score keep re-selecting a dead target every cycle. (IG re-picked dead high-score
    profiles because `blocked-page` recorded nothing and the score never dropped.)
  - **(b) RANDOMISE selection within the top priority bucket.** `ORDER BY score DESC LIMIT 1` is
    DETERMINISTIC: it returns the SAME target every cycle until that target's own cooldown moves it, so
    one dead-but-high-scoring target (or a few) monopolise every claim. Instead: take the top-K by score
    (or all above a threshold) and pick RANDOMLY among them (`ORDER BY score DESC LIMIT K` then random,
    or `ORDER BY score DESC, random()` within ties). Random tie-break also stops two parallel worker
    tabs colliding on the same target. The priority (bucket order, score band) is preserved; only the
    pick WITHIN the bucket is randomised.
- **Do not spend a rate-limited action on a target proven not to yield.** If a path (e.g. a bytext
  fallback, a 'C'-era post with no clickable affordance, a cold permalink that 429s) NEVER produces a
  capture, skip it rather than burning the visit. Measure it once; then encode "don't bother" in the
  score/skip, not in a human's memory. ([[ig-rest-likers-bypass-grid]], the IG grid/permalink rules.)
- **Never scan the multi-GB `r` table from inside the collector loop.** Bound every `r` query by
  `id > MAX(id)-N` AND an indexed `op`; NEVER `LIKE '%…%'` on url/v/req_body. A heavy probe in the loop
  holds the single connection and starves capture. (See the top of the repo CLAUDE.md — this is the
  hardest rule.) Read your own snapshot tables, not `r`, for anything but the last few minutes.

## 4. ESCALATE — collection breakage must page a HUMAN/agent, loudly, and the monitor must measure YIELD

- **Every collector writes an ATTEMPT log the DB can read, with IDENTITY and OUTCOME.** Not just
  `blocked-page:moving-on` — record WHICH target, WHAT happened (blocked / 404 / no-tile / empty /
  captured-N / throttled), so an operator (or a monitor) can answer "which handles are dead?", "is it
  re-hitting the same failure?", "did anything actually get collected?" WITHOUT reading the page. A diag
  mark with no identity is undiagnosable — you cannot fix what you cannot see. Prefer a structured row
  (`target`, `phase`, `outcome`, `at`) over an opaque string. (This whole IG incident was undiagnosable
  from the marks because `blocked-page` carried no profile identity.)
- **The monitor for this app MUST measure the OUTCOME (new rows), not the plumbing.** A monitor whose
  green light stays green during total waste is worse than none — it manufactures false confidence. The
  liker/reaction/post monitor must alarm on "the collector is ALIVE and TRYING (ops firing, marks
  advancing) but produced ZERO new distinct rows over the window" — the precise state liveness checks
  miss. Counting the op firing (a capture happened) is NOT counting yield (a NEW row landed). ([[capture-age-is-not-progress]], and the IG blind spot that motivated this doc.)
- **Distinguish "nothing DUE" (healthy idle) from "work due but not collected" (real stall).** Don't
  page when the collector is correctly idle (all targets in cooldown, rate-limit hold armed, app
  disabled). DO page when there IS claimable work and it is not being collected. Gate the alarm on
  "work available" so a quiet trough is silent but a real breakage screams. ([[fb-stall-monitor-idle-guard]].)
- **Monitors are tmux workers, never session-bound.** A watchdog that dies with a session or can be
  "quieted while debugging" is decoration. It writes a heartbeat every loop; the meta-monitor watches
  the heartbeat. ([[monitors-must-be-tmux-workers]].)
- **A backoff/throttle must SELF-HEAL, never be a guessed fixed timer.** Success clears it; failure
  re-arms it. A fixed multi-hour hold idles through a recovered endpoint. (IG liker rate-limit backoff —
  [[ig-rest-likers-bypass-grid]].)

## 5. PICTURES COME FROM THE BROWSER CACHE FIRST; A DOWNLOAD ONLY FOR WHAT THE PAGE NEVER SHOWED (guy 12-10/12-11, #729)

guy: "taking cached browser pics is the standard practice for scraper engine apps whenever pics are needed."
Corrected 12-11 (#729): "taking pics from cache is an act of efficiency and convenience, not mandatory. if we don't
scroll and thus images are not loaded into cache then obviously a separate image download step is required".

- **Whenever an app needs a picture's bytes, it reads them from what the page already received**, through the
  engine's one helper: `chrome.runtime.sendMessage({type: 'img:cached', urls})` from the collector, answered with
  `{results: [{url, mime, b64, via} | {url, miss: true}]}` (at most 40 urls per call). The engine reads the bytes
  over the capture debugger it already holds on the worker tab (`Network.getResponseBody` by the image response's
  request id, else `Page.getResourceContent` from the page's resource tree), so a CDN picture on another host
  (fbcdn, cdninstagram, img.yad2) works as well as a same-origin one. Nothing in it makes a request.
- **Ask while the page that showed the picture is still open** (right after it loaded, before navigating on):
  the renderer keeps what that page received, not the history of every page.
- **A picture the page DID show is never downloaded again:** if `img:cached` misses it, fix the helper or ask
  sooner, don't fetch around it.
- **A picture the page NEVER showed may be downloaded in a separate step** when the bytes are really needed. That's
  the case when the collector fetches data without drawing it, e.g. a group visit is its feed replay, which never
  renders the photos. Today that's sync-push's `photos` option (pethelp's group photos): it sends the bytes the
  app stored from the cache (`<prefix>_images`) first and downloads only the rest. A collector gets the same
  with `{type: 'img:cached', urls, download: true}`: cache reads first, a one-time download (`via: 'download'`) only
  for a URL the page never loaded; store what comes back so it is never asked again. Keep it polite: only the
  pictures a consumer needs, once each, never a crawl of the site's images. If a consumer doesn't need the bytes,
  store the URL and leave the bytes empty.
- Store each picture once (an `<app>_images` table keyed by its URL, e.g. `websites_images`), and push it as bytes
  (bytea hex) next to the rows that name it.
- Do not write a per-app cache reader: if `img:cached` misses something it should have, fix the helper.

## The one-line test for each rule

- PERFORM: "If I re-ran the last hour, would the NEW-row count be > 0? Is my ranking blind to what I
  already hold?"
- DON'T HANG: "Is there any wait here without a timeout? Any dead-end that `return`s without changing
  state so the next cycle repeats it? Any recovery-nav to a page I might already be on?"
- DON'T WASTE: "When THIS target fails unpredictably, what stops me picking it again next cycle? Is my
  within-bucket pick deterministic (always the same one) or randomised?"
- ESCALATE: "From the DB alone — no page, no CDP — can I see which targets are dead and whether anything
  was collected? Would my monitor fire if yield went to zero while the collector kept 'running'?"
- PICTURES: "Did the page show this picture? Then its bytes come from `img:cached`, never a second download."
