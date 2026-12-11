// Chrome network capture via chrome.debugger API.
// Ported from the parent repo's extension/background.js — captures HTTP
// request/response pairs from yad2.co.il tabs and inserts them into the
// local SQLite r table via the offscreen document worker.

import { dbExec, dbExecBatch, getCaptureConfigs } from './index.js';
import { extractOpName } from '../shared/op-name.js';
import { contentKey } from '../shared/content-key.js';
import { appForUrlWith } from '../shared/app-attribution.js';
import { extractJsonScriptBlocks, normalizeMarkers } from '../shared/html-json-blocks.js';

// Capture filter is driven by the installed scrapers' manifests (#29) via
// getCaptureConfigs() — one normalized config per enabled scraper: { hostPattern,
// bodyMimes, nextData:[{urlPattern,scriptId}], maxBodyBytes }. We compile the host
// patterns into a combined matcher; a URL is captured if ANY scraper's host pattern
// matches. Recompiled lazily when the config set changes (manifest reload / respawn).
let _compiled = { sig: null, hostRe: null, nextData: [], maxBodyBytes: 100 * 1024 * 1024, byApp: [] };

function captureCfg() {
  const cfgs = getCaptureConfigs();
  const sig = JSON.stringify(cfgs);
  if (sig !== _compiled.sig) {
    const hosts = cfgs.map(c => c.hostPattern).filter(Boolean);
    // PER-APP MATCHERS, kept ALONGSIDE the combined regex (2026-08-09). The combined `hostRe` stays
    // the hot-path gate (one test decides capture/skip); these only run for requests we are actually
    // keeping, to stamp r.app. Attribution has to happen HERE — after the fact the only signal is
    // page_url, and LIKE '%host%' over a 118 GB table is a forbidden full scan.
    const byApp = cfgs
      .filter(c => c.hostPattern && c.slug)
      .map(c => ({ slug: c.slug, re: new RegExp(c.hostPattern) }));
    _compiled = {
      sig,
      hostRe: hosts.length ? new RegExp(hosts.map(h => `(?:${h})`).join('|')) : /yad2\.co\.il/,
      // Each scraper contributes 0..N nextData extraction rules (match.capture[]).
      nextData: cfgs.flatMap(c => c.nextData || []).filter(n => n && n.urlPattern)
        .map(n => ({ urlRe: new RegExp(n.urlPattern), scriptId: n.scriptId || '__NEXT_DATA__' })),
      // APP-DECLARED OP RULES (2026-09-07) — the generic capture-time op-tagging facility. Each app
      // may declare capture.opRules: [{ match: <regex src>, op: <name> }]; compiled once here and
      // handed to extractOpName so an app's views match r.op (indexed) instead of url LIKE (full scan).
      opRules: cfgs.flatMap(c => c.opRules || []).filter(o => o && o.match && o.op)
        .map(o => { try { return { re: new RegExp(o.match), op: o.op }; } catch { return null; } })
        .filter(Boolean),
      // APP-DECLARED RAW-HTML URL patterns (2026-09-09): a matching response's HTML is stored VERBATIM
      // rather than dropped for having no extractable JSON. See scraper-runtime capture.rawHtml.
      // A rule with jsonScriptMarkers keeps only the matching JSON script blocks (see html-json-blocks.js).
      rawHtml: cfgs.flatMap(c => c.rawHtml || []).filter(n => n && n.urlPattern)
        .map(n => { try { return { re: new RegExp(n.urlPattern), markers: normalizeMarkers(n.jsonScriptMarkers) }; } catch { return null; } })
        .filter(Boolean),
      maxBodyBytes: Math.max(...cfgs.map(c => c.maxBodyBytes || 0), 100 * 1024 * 1024),
      // APP-DECLARED CONTENT KEYS (2026-11-13, #269/1): op → { items, fields }. See shared/content-key.js.
      contentKeys: new Map(cfgs.flatMap(c => c.contentKeys || []).flatMap(k => k.ops.map(op => [op, k]))),
      byApp,
    };
  }
  return _compiled;
}

// Which app does this request belong to? Delegates to the SHARED matcher so the Chrome and Firefox
// capture backends attribute rows identically — r.app must not mean different things per engine.
function appForUrl(url, pageUrl) {
  return appForUrlWith(captureCfg().byApp, url, pageUrl);
}

// Backwards-compatible shim: a RegExp-like object whose .test() consults the live
// manifest-derived host matcher, so existing TARGET_PATTERN.test(url) call sites keep
// working without each one calling captureCfg().
const TARGET_PATTERN = { test: (url) => captureCfg().hostRe.test(url || '') };

// Per-Chrome worker label
let _workerLabel = null;
chrome.storage.local.get('worker_label', (d) => { _workerLabel = d.worker_label || null; });
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.worker_label) _workerLabel = changes.worker_label.newValue || null;
});

// Track attached tabs and pending requests
const attachedTabs = new Set();
const pendingRequests = new Map();
const pendingResponses = new Map();
const finishedRequests = new Set();

// Attach debugger before navigation starts (catches the document request). The URL filter
// was hardcoded to yad2.co.il — a yad2-ism that meant this reliable pre-navigation attach
// NEVER covered other apps (facebook), leaving them on the flakier onUpdated fallback. Fire on
// ALL top-frame navigations and gate by the manifest-derived TARGET_PATTERN, so every enabled
// app's hosts attach on the same reliable path.
chrome.webNavigation.onBeforeNavigate.addListener(
  (details) => {
    if (details.frameId === 0 && !attachedTabs.has(details.tabId) && TARGET_PATTERN.test(details.url)) {
      attach(details.tabId);
    }
  }
);

// Fallback: attach on tab update for tabs we missed
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (
    changeInfo.status === 'loading' &&
    tab.url &&
    TARGET_PATTERN.test(tab.url) &&
    !attachedTabs.has(tabId)
  ) {
    attach(tabId);
  }
});

// Every request we start tracking must leave these maps: on a body fetch, on a mime skip, on Network.loadingFailed, or
// when its tab closes or the debugger detaches. Before 2026-11-06 a FAILED request (cancelled on navigation, aborted
// fetch, network error) never left them, and neither did a request in flight when the debugger detached. A worker tab
// lives for days, so the SW kept every such request's url, headers and POST body (FB GraphQL bodies) for the life of
// the extension (agent-b #1589: the extension renderer died "V8 OOM" after 18.9 h; dev-a's SW heap had 1.4 GB
// committed). captureMapSizes() is exposed on the SW global so the sizes can be read over CDP.
function clearTab(tabId) {
  imageResponses.delete(tabId);
  mediaResponses.delete(tabId);
  const pfx = tabId + ':';
  for (const key of [...pendingRequests.keys(), ...finishedRequests]) {
    if (key.startsWith(pfx)) cleanup(key);
  }
}
// PICTURES FROM THE BROWSER'S OWN CACHE (#729, guy 12-10: "taking cached browser pics is the standard practice for
// scraper engine apps whenever pics are needed"). An app asks for the bytes of pictures its page has ALREADY shown
// ({type:'img:cached', urls}); nothing here ever makes a request to the site. Two reads, both over the debugger
// capture already holds on the tab, so cross-origin CDN pictures (fbcdn, cdninstagram, img.yad2) work as well as
// same-origin ones:
//   1. Network.getResponseBody by the image response's requestId (noted below from Network.responseReceived): the
//      exact bytes the page received, while the renderer still buffers them;
//   2. Page.getResourceContent from the main frame's resource tree: what the page holds in memory for that URL.
// Neither: a miss, and the app records the URL with empty bytes (never a fetch). Per tab, the newest
// IMG_PER_TAB image responses are remembered (url -> requestId, mime), cleared with the tab (clearTab).
const imageResponses = new Map();   // tabId -> Map(url -> {requestId, mime})
const IMG_PER_TAB = 500;
function noteImage(tabId, url, requestId, mime) {
  if (!url || url.startsWith('data:')) return;
  let m = imageResponses.get(tabId);
  if (!m) { m = new Map(); imageResponses.set(tabId, m); }
  m.delete(url); m.set(url, { requestId, mime: String(mime).split(';')[0].trim() });
  if (m.size > IMG_PER_TAB) m.delete(m.keys().next().value);
}
const _b64 = (r) => (r.base64Encoded ? r.body ?? r.content : btoa(unescape(encodeURIComponent(r.body ?? r.content ?? ''))));
// DOWNLOAD FALLBACK (guy 12-11, #729: "taking pics from cache is an act of efficiency and convenience, not mandatory.
// if we don't scroll and thus images are not loaded into cache then obviously a separate image download step is
// required"). With {download: true}, a URL that neither read finds, i.e. the page never loaded it (a venue's
// og:image when the page shows another size), is fetched ONCE here, via 'download'. A picture the page did load always
// comes from the reads above, never from a second download. The app stores what it gets, so it does not ask again.
async function downloadImage(url) {
  try {
    const resp = await fetch(url, { credentials: 'omit', signal: AbortSignal.timeout(20000) });
    if (!resp.ok) return null;
    const mime = (resp.headers.get('content-type') || '').split(';')[0].trim();
    const buf = new Uint8Array(await resp.arrayBuffer());
    let bin = ''; for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    return { url, mime, b64: btoa(bin), via: 'download' };
  } catch { return null; }
}
async function cachedImages(tabId, urls, opts = {}) {
  const want = [...new Set((Array.isArray(urls) ? urls : []).map(String))].slice(0, 40);
  if (!tabId || !attachedTabs.has(tabId)) return { error: 'img:cached: this tab has no capture debugger (not a worker tab)', results: want.map((url) => ({ url, miss: true })) };
  const seen = imageResponses.get(tabId) || new Map();
  let tree = null;
  const results = [];
  for (const url of want) {
    let out = null;
    const hit = seen.get(url);
    if (hit) {
      try {
        const r = await chrome.debugger.sendCommand({ tabId }, 'Network.getResponseBody', { requestId: hit.requestId });
        if (r && r.body) out = { url, mime: hit.mime, b64: _b64(r), via: 'response' };
      } catch {}   // evicted from the renderer's buffer: try the resource tree
    }
    if (!out) {
      try {
        if (!tree) tree = (await chrome.debugger.sendCommand({ tabId }, 'Page.getResourceTree'))?.frameTree || {};
        const res = (tree.resources || []).find((x) => x.url === url);
        if (res || hit) {
          const r = await chrome.debugger.sendCommand({ tabId }, 'Page.getResourceContent', { frameId: tree.frame.id, url });
          if (r && r.content) out = { url, mime: (res && res.mimeType) || (hit && hit.mime) || '', b64: _b64(r), via: 'resource' };
        }
      } catch {}
    }
    if (out && !/^image\//.test(out.mime)) out = null;
    if (out && (out.b64.length < 136 || out.b64.length > 20e6)) out = null;   // < ~100 bytes: not a picture; > ~15 MB: refuse
    if (!out && opts.download && /^https?:/.test(url)) {
      out = await downloadImage(url);
      if (out && (!/^image\//.test(out.mime) || out.b64.length < 136 || out.b64.length > 20e6)) out = null;
    }
    results.push(out || { url, miss: true });
  }
  return { results };
}
globalThis.cachedImages = cachedImages;

// MEDIA BODIES FROM THE BROWSER'S OWN BUFFERS (#242/3/1, 12-10: YouTube frames from the signed-in browser). Same rule
// as img:cached above: nothing here ever makes a request to the site. A worker tab's video player fetches its media as
// responses the page receives anyway (YouTube: POSTs to googlevideo.com/videoplayback answered as
// application/vnd.yt-ump); the newest MEDIA_PER_TAB such responses are remembered when they finish loading (requestId,
// url, mime, size, time), and {type:'media:cached', mime, since} returns the bytes the renderer still holds for those
// whose mime matches. Never stored in r (binary, megabytes); the app decides what to keep.
const mediaResponses = new Map();   // tabId -> [{requestId, url, mime, at, finished}]
const MEDIA_PER_TAB = 60;
const MEDIA_MIME_RE = /^(application\/vnd\.yt-ump|video\/|audio\/)/;
function noteMedia(tabId, url, requestId, mime) {
  let a = mediaResponses.get(tabId);
  if (!a) { a = []; mediaResponses.set(tabId, a); }
  a.push({ requestId, url, mime: String(mime).split(';')[0].trim(), at: Date.now(), finished: false });
  if (a.length > MEDIA_PER_TAB) a.shift();
}
function mediaFinished(tabId, requestId) {
  const e = (mediaResponses.get(tabId) || []).find((x) => x.requestId === requestId);
  if (e) e.finished = true;
}
async function cachedMedia(tabId, opts = {}) {
  if (!tabId || !attachedTabs.has(tabId)) return { error: 'media:cached: this tab has no capture debugger (not a worker tab)', results: [] };
  let re = null;
  try { re = opts.mime ? new RegExp(String(opts.mime)) : null; } catch { return { error: 'media:cached: bad mime pattern', results: [] }; }
  const since = Number(opts.since) || 0, maxTotal = 60e6;
  let total = 0;
  const results = [];
  for (const e of mediaResponses.get(tabId) || []) {
    if (e.at < since || (re && !re.test(e.mime))) continue;
    if (!e.finished) { results.push({ url: e.url, mime: e.mime, at: e.at, pending: true }); continue; }
    try {
      const r = await chrome.debugger.sendCommand({ tabId }, 'Network.getResponseBody', { requestId: e.requestId });
      const b64 = r && r.body != null ? _b64(r) : '';
      if (!b64) { results.push({ url: e.url, mime: e.mime, at: e.at, miss: true }); continue; }
      if (total + b64.length > maxTotal) { results.push({ url: e.url, mime: e.mime, at: e.at, skipped: 'total over 60 MB' }); continue; }
      total += b64.length;
      results.push({ url: e.url, mime: e.mime, at: e.at, b64 });
    } catch { results.push({ url: e.url, mime: e.mime, at: e.at, miss: true }); }   // evicted from the renderer's buffer
  }
  return { results };
}
globalThis.cachedMedia = cachedMedia;
globalThis.captureMapSizes = () => ({ pendingRequests: pendingRequests.size, pendingResponses: pendingResponses.size, finishedRequests: finishedRequests.size, attachedTabs: attachedTabs.size, imageTabs: imageResponses.size, mediaTabs: mediaResponses.size });

// Clean up on tab close
chrome.tabs.onRemoved.addListener((tabId) => {
  attachedTabs.delete(tabId);
  clearTab(tabId);
});

async function attach(tabId) {
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
    attachedTabs.add(tabId);
    await chrome.debugger.sendCommand({ tabId }, 'Network.enable');
    // Enable the Page domain so we receive Page.javascriptDialogOpening. A worker tab is engine-driven
    // with no user present, so a native "Leave site?" beforeunload confirm (FB raises one when a reply
    // COMPOSER got dirtied) would PAUSE the renderer and WEDGE the tab indefinitely — the injected
    // collector can't dismiss its own tab's native dialog, and while it's up the page's JS is frozen. The
    // debugger we already attach for capture CAN dismiss it: auto-accept every dialog (accept=true =
    // "Leave", proceed with the engine's navigation). This is the in-extension mechanism (no dev tooling)
    // that guarantees a dialog can never hang a worker tab, independent of injection timing.
    try { await chrome.debugger.sendCommand({ tabId }, 'Page.enable'); } catch {}
    ensureCaptureKeepalive();
  } catch {
    // Already attached or tab gone
  }
}

// MV3 suspends the service worker after ~30s idle. A page LOAD fires a burst of Network events
// (SW stays awake), but SLOW interactions like scrolling fire one request every few seconds —
// long enough for the SW to suspend BETWEEN them, so chrome.debugger.onEvent deliveries for
// scroll-time requests are lost (the reason FB timeline pagination never reached `r`). While any
// tab is attached, ping each attached tab's debugger on an interval: a cheap sendCommand keeps
// the SW awake so onEvent keeps flowing. Stops when no tabs remain attached.
let _keepaliveTimer = null;
function ensureCaptureKeepalive() {
  if (_keepaliveTimer) return;
  _keepaliveTimer = setInterval(() => {
    if (attachedTabs.size === 0) { clearInterval(_keepaliveTimer); _keepaliveTimer = null; return; }
    for (const tabId of attachedTabs) {
      // A trivial CDP call — resets the SW idle timer and confirms the session is live.
      chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', { expression: '0', returnByValue: true })
        .catch(() => { attachedTabs.delete(tabId); });
    }
  }, 20000);   // < 30s MV3 idle window
}

// GUARD THE TOP-LEVEL DEBUGGER LISTENERS (2026-08-12 — this KILLED the Firefox boot).
//
// index.js only imports this module when `captureBackend === 'cdp'`, so in SOURCE terms it never
// runs on Firefox. But VITE INLINES it into the main bundle rather than emitting a separate chunk
// (dist/src/background/ contains ONLY index.js), so the dynamic-import gate is erased at build
// time and every top-level statement here executes unconditionally. On Firefox `chrome.debugger`
// is undefined, so this line threw
//   `TypeError: can't access property "onEvent", chrome.debugger is undefined`
// at module scope and the ENTIRE background script died — no heavy host, no SQLite worker, no DB.
//
// LESSON: a dynamic import() is NOT a runtime guard once a bundler can inline it. Any module that
// touches an engine-specific API at TOP LEVEL must guard itself. (The other top-level listeners
// here — storage/tabs/webNavigation — exist on both engines and need no guard.)
if (chrome.debugger) {

// Handle debugger events
chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  if (!tabId) return;

  // Auto-dismiss any JS dialog (chiefly the beforeunload "Leave site?" confirm) so it can never wedge an
  // engine-driven worker tab. accept=true proceeds with the navigation the engine requested; the renderer
  // unfreezes immediately. Fires on capture-attached tabs only (the worker/permalink tabs).
  if (method === 'Page.javascriptDialogOpening') {
    chrome.debugger.sendCommand({ tabId }, 'Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
    return;
  }

  if (method === 'Network.requestWillBeSent') {
    const { requestId, request } = params;
    // Only track yad2 domain requests — skip third-party (ads, trackers, CDNs)
    if (!TARGET_PATTERN.test(request.url)) return;
    const key = tabId + ':' + requestId;
    pendingRequests.set(key, {
      url: request.url,
      method: request.method,
      req_h: request.headers,
      // Request POST body (e.g. Facebook GraphQL carries fb_api_req_friendly_name +
      // variables here — no other way to identify/parse the query). Generic: any app
      // that needs the request payload reads r.req_body. Absent for GETs.
      req_body: request.postData || null,
      tab_id: tabId,
      page_url: params.documentURL || null,
    });
  }

  if (method === 'Network.responseReceived') {
    const { requestId, response } = params;
    if (/^image\//.test(response.mimeType || '')) noteImage(tabId, response.url, requestId, response.mimeType);
    if (MEDIA_MIME_RE.test(response.mimeType || '')) noteMedia(tabId, response.url, requestId, response.mimeType);
    const key = tabId + ':' + requestId;
    const req = pendingRequests.get(key);
    if (!req) return;

    // Fetch body for JSON API responses and HTML documents — skip CSS, JS, fonts, images,
    // and other static assets that will never have useful data (avoids hundreds of expensive
    // getResponseBody CDP calls). EXCEPTION: always fetch API/GraphQL endpoints regardless of
    // mime — Facebook serves its GraphQL responses as text/html or application/x-javascript
    // (with the `for (;;);` anti-hijack prefix), NOT application/json, so a mime gate silently
    // dropped the timeline/feed pagination bodies (the reason ProfileCometTimeline… never
    // reached r). The URL, not the mime, decides for API endpoints.
    const mime = response.mimeType || '';
    // An app-DECLARED endpoint (an opRule's URL) counts as API too (2026-11-04): Instagram's Bloks about screen
    // (/async/wbloks/fetch/, #1286) answers as application/x-javascript with the 'for (;;);' prefix, so the mime
    // gate dropped it although the app had declared an op for exactly that URL.
    const isApi = isApiUrl(req.url);
    if (!isApi && !mime.includes('json') && !mime.includes('html')) {
      cleanup(key);
      return;
    }

    req.resp_h = response.headers;
    req.s = response.status;
    pendingResponses.set(key, { response });

    // If loadingFinished already fired, fetch body now
    if (finishedRequests.has(key)) {
      finishedRequests.delete(key);
      fetchBody(tabId, requestId, key);
    }
  }

  // A failed request gets no body: forget it (see clearTab above).
  if (method === 'Network.loadingFailed') {
    cleanup(tabId + ':' + params.requestId);
    return;
  }

  // Count the DECODED bytes as they arrive, so an oversized body is refused BEFORE it is fetched (below).
  if (method === 'Network.dataReceived') {
    const req = pendingRequests.get(tabId + ':' + params.requestId);
    if (req) req.bytes = (req.bytes || 0) + (params.dataLength || 0);
    return;
  }

  if (method === 'Network.loadingFinished') {
    const { requestId } = params;
    const key = tabId + ':' + requestId;
    mediaFinished(tabId, requestId);

    // If request was already dropped (filtered by mime type), skip
    if (!pendingRequests.has(key)) return;

    // SIZE CHECK BEFORE THE FETCH (2026-11-06, agent-b #1616). The 100 MB check in insertCapture ran only after
    // getResponseBody (a base64 string), atob (a 2nd copy), JSON.parse (the object) and JSON.stringify (a 3rd copy),
    // so ONE huge response held several copies of itself in the service worker at once. That is enough for a "V8
    // javascript OOM" that takes the whole extension renderer down with it, DB worker included (dev-b 08:22Z with
    // 915 MB live; dev-a 11:24Z). Now the decoded size (dataReceived) or the wire size (encodedDataLength) decides
    // first, and an oversized body is never fetched. Logged with its url so the next one is visible.
    const big = Math.max(pendingRequests.get(key).bytes || 0, params.encodedDataLength || 0);
    if (big > captureCfg().maxBodyBytes) {
      console.warn(`[capture-chrome] NOT fetching oversized body (${(big / 1e6).toFixed(1)} MB > maxBodyBytes): ${pendingRequests.get(key).url}`);
      cleanup(key);
      return;
    }

    // If responseReceived already fired, fetch body now
    if (pendingResponses.has(key)) {
      fetchBody(tabId, requestId, key);
    } else {
      // Mark as finished, wait for responseReceived
      finishedRequests.add(key);
    }
  }
});

function fetchBody(tabId, requestId, key) {
  const req = pendingRequests.get(key);
  const resp = pendingResponses.get(key);
  if (!req) return;

  chrome.debugger
    .sendCommand({ tabId }, 'Network.getResponseBody', { requestId })
    .then((result) => {
      let body = null;
      if (result && result.body) {
        let raw = result.body;
        if (result.base64Encoded) {
          try { raw = atob(raw); } catch {}
        }
        try {
          body = JSON.parse(raw);
        } catch {
          // For matching HTML documents, extract the embedded JSON the manifest names
          // (yad2 is a Next.js app → __NEXT_DATA__). Each scraper's nextDataExtract
          // gives the URL pattern it applies to + the <script id> to pull out.
          if (resp?.response?.mimeType?.includes('html')) {
            for (const nd of captureCfg().nextData) {
              if (!nd.urlRe.test(req.url)) continue;
              const re = new RegExp(`<script\\s+id="${nd.scriptId}"[^>]*>([\\s\\S]*?)</script>`);
              const m = raw.match(re);
              if (m) { try { body = JSON.parse(m[1]); break; } catch {} }
            }
            // APP-DECLARED RAW-HTML CAPTURE (2026-09-09): if no JSON island matched but the URL matches
            // an app's capture.rawHtml pattern, store the HTML VERBATIM (the app parses its prose-only
            // fields from r.v). This is the ONLY way a server-rendered HTML page with no embedded JSON
            // reaches r — the default path below drops it. Store raw and stop here.
            // A rule with jsonScriptMarkers stores only the marker-matching <script type="application/json">
            // blocks, parsed, as one JSON array; a page with no matching block stores nothing.
            const rh = body == null ? captureCfg().rawHtml.find((r2) => r2.re.test(req.url || '')) : null;
            if (rh) {
              if (!rh.markers) insertCapture(req, raw, { isRaw: true });
              else {
                const ex = extractJsonScriptBlocks(raw, rh.markers);
                if (ex.blocks.length) insertCapture(req, ex.blocks);
                else console.warn(`[capture-chrome] html json-blocks: no block matched (${ex.scanned} scanned, ${ex.bad} unparsable): ${req.url}`);
              }
              cleanup(key);
              return;
            }
          }
          // MULTI-JSON responses (Facebook GraphQL pagination — timeline/feed — stream several
          // newline-delimited JSON objects in ONE body) fail JSON.parse. They are NOT junk: the
          // app's view splits them by newline (r.v is the raw text). So keep the RAW body rather
          // than dropping it. KEY: gate on the URL being an API/graphql endpoint, NOT the mime —
          // Facebook serves its 2-3 MB timeline responses as `content-type: text/html` (with the
          // `for (;;);` anti-hijack prefix). The old `!html` gate excluded exactly those, so the
          // posts feed was silently dropped. For a graphql URL, any parse-failed body is the raw
          // multi-JSON payload; keep it. (Non-API html still goes through nextData extraction
          // above and is NOT stored raw here.)
          const apiUrl = isApiUrl(req.url);
          if (body == null && raw && (apiUrl
              ? (/^\s*[[{]/.test(raw) || /^\s*for\s*\(;;\);/.test(raw))
              : (!resp?.response?.mimeType?.includes('html') && /^\s*[[{]/.test(raw)))) {
            insertCapture(req, raw, { isRaw: true });
            cleanup(key);
            return;
          }
        }
      }
      // Only insert if we got a parseable body — skip CSS, JS, fonts, images
      if (body) {
        insertCapture(req, body);
      }
      cleanup(key);
    })
    .catch(() => {
      cleanup(key);
    });
}

// GraphQL, or a URL an app declared an op for (capture.opRules): its body is kept whatever the mime, raw if needed.
function isApiUrl(url) {
  const u = url || '';
  if (/\/api\/graphql|\/graphql/i.test(u)) return true;
  return captureCfg().opRules.some((o) => o.re.test(u));
}

function cleanup(key) {
  pendingRequests.delete(key);
  pendingResponses.delete(key);
  finishedRequests.delete(key);
}

// Handle debugger detach
chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId) { attachedTabs.delete(source.tabId); clearTab(source.tabId); }
});

} // end guard: chrome.debugger (see the note above — bundler inlining defeats the import gate)

// Max body size is per-manifest (capture.maxBodyBytes), defaulting to ~100MB — under
// Chrome's ~128MB port structured-clone limit. See captureCfg().

// Insert captured request into the local SQLite r table.
// Adapted from parent's send() which POSTs to PostgREST.
async function insertCapture(req, body, opts = {}) {
  // Re-read worker label if we don't have it cached
  if (!_workerLabel) {
    try {
      const d = await new Promise((r) => chrome.storage.local.get('worker_label', r));
      if (d && d.worker_label) _workerLabel = d.worker_label;
    } catch {}
  }

  // isRaw: `body` is already the exact response TEXT (a multi-JSON FB body) — store it verbatim
  // so the app's view can split it by newline. Otherwise serialize the parsed object.
  const bodyStr = opts.isRaw ? (body || null) : (body ? JSON.stringify(body) : null);

  // Skip if serialized body exceeds the manifest's max (or Chrome's port clone limit)
  if (bodyStr && bodyStr.length > captureCfg().maxBodyBytes) {
    console.warn(`[capture-chrome] skipping oversized body (${(bodyStr.length / 1e6).toFixed(1)}MB): ${req.url}`);
    return;
  }

  // ---- op: the GraphQL OPERATION NAME, extracted ONCE HERE, at capture time ----
  // NOTHING MAY EVER QUERY `r` WITHOUT AN INDEX. Views used to identify traffic with
  // `req_body LIKE '%api_req_friendly_name=<X>%'` — 39 such predicates across the app views. `r` has
  // no index on req_body (and a LIKE '%…%' could not use one anyway), so each of those read EVERY
  // candidate row's multi-KB body off disk to decide relevance: measured 34 SECONDS for ONE such scan
  // over 317k rows / 31GB, ~41% of worker time in native read(), which starved the single shared
  // connection and killed capture for hours.
  // The operation name is a FIXED, SINGLE-VALUED field — it belongs in a column, not a substring
  // search. With `op` + the r_op_id_idx(op, id) index the same lookup plans as
  // `SEARCH r USING COVERING INDEX (op=? AND id>?)`: the body is never touched to decide relevance.
  // Extracted here because this is the one place the request body is already in hand.
  // URL is passed too: some meaningful responses are REST GETs with NO body (e.g. Instagram's
  // /api/v1/media/<id>/likers/), which get a synthetic op so views can match them on the index.
  const op = extractOpName(req.req_body, req.url, captureCfg().opRules);

  // WHICH APP THIS BELONGS TO — stamped here, at the only moment the matching config is in hand.
  // `origin` is 'local' because this row was captured by THIS install; imported rows carry a peer id.
  // `src_id` is left NULL here and set to `id` by the backfill/trigger path — we do not know the
  // autoincrement id until after the insert, and a second UPDATE per capture would double the write
  // cost on the hot path for a value that is trivially derivable.
  const app = appForUrl(req.url, req.page_url);

  // Payload size, computed HERE where the strings are already in memory. Sizing a segment later by
  // SUM(LENGTH(v)) reads every body off disk — that IS the 118 GB, and it OOM'd the Retire histogram.
  const nbytes = (bodyStr ? bodyStr.length : 0)
    + (req.req_body ? String(req.req_body).length : 0)
    + (req.resp_h ? JSON.stringify(req.resp_h).length : 0)
    + (req.req_h ? JSON.stringify(req.req_h).length : 0);

  // CONTENT KEY (2026-11-13, #269/1): when the app declared which items its views extract from this op, hash them now,
  // while the parsed body is in hand, and record the key next to the row in the SAME transaction (last_insert_rowid()
  // is this row's id: both statements run back to back under the worker's single connection). A view that keeps only
  // the first sighting of each item then skips later captures with the same key without parsing them.
  let vk = null;
  const keySpec = op ? captureCfg().contentKeys.get(op) : null;
  if (keySpec) { try { vk = contentKey(keySpec, opts.isRaw ? bodyStr : body); } catch { vk = null; } }

  const insertR = [
    `INSERT INTO r (url, method, req_h, req_body, resp_h, s, v, page_url, tab_id, browser_ip, op, ts, app, origin, nbytes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'local', ?)`,
    [
      req.url,
      req.method,
      req.req_h ? JSON.stringify(req.req_h) : null,
      req.req_body || null,
      req.resp_h ? JSON.stringify(req.resp_h) : null,
      req.s || null,
      bodyStr,
      req.page_url || null,
      req.tab_id || null,
      _workerLabel || null,
      op,
      // ts EXPLICITLY, never relying on the column DEFAULT.
      // r.ts is supposed to be `ts TEXT DEFAULT CURRENT_TIMESTAMP`, but a DB whose `r` was rebuilt
      // without that default silently inserts NULL — capture keeps "working" while every new row is
      // undated, which breaks cap-age/liveness checks, the snapshot watermark and every time-ranged
      // view. Passing it from here makes capture correct on ANY shape of the table.
      // Format matches SQLite's CURRENT_TIMESTAMP exactly ('YYYY-MM-DD HH:MM:SS', UTC) so it sorts
      // and compares identically to every historical row — an ISO 'T'/'Z' string would NOT.
      new Date().toISOString().slice(0, 19).replace('T', ' '),
      app,
      nbytes,
    ],
  ];
  if (vk) {
    await dbExecBatch([
      { sql: insertR[0], params: insertR[1] },
      { sql: 'INSERT OR IGNORE INTO r_content_key (id, op, vk) VALUES (last_insert_rowid(), ?, ?)', params: [op, vk] },
    ]);
  } else {
    await dbExec(insertR[0], insertR[1]);
  }
}

console.log('[capture-chrome] debugger-based capture active');
