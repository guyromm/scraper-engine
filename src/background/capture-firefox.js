// Firefox network capture via browser.webRequest.filterResponseData().
// Firefox-exclusive API that captures response bodies as a stream filter.
// No debugger API needed, no warning bar shown to users.
//
// Guard: this module is bundled into the same file as the Chrome capture module
// by Vite. The side effects must not run on Chrome where `browser` globals and
// `filterResponseData` do not exist.

import { dbExec, getCaptureConfigs } from './index.js';
import { extractOpName } from '../shared/op-name.js';
import { appForUrlWith, compileAppMatchers } from '../shared/app-attribution.js';
import { extractJsonScriptBlocks, normalizeMarkers } from '../shared/html-json-blocks.js';

if (typeof browser !== 'undefined' && browser.webRequest?.filterResponseData) {

// APP-DERIVED CAPTURE SCOPE — NOT A HARDCODED HOST (fixed 2026-08-12).
//
// This was `['*://*.yad2.co.il/*']`, which would have captured NOTHING for facebook, instagram,
// whatsapp or any peer-received app — the engine hosts apps, it does not know yad2 specially.
// capture-chrome.js derives its scope from getCaptureConfigs() (one entry per ENABLED scraper), and
// Firefox must match that contract exactly or `r` means different things on the two engines.
//
// The shapes differ, though: Chrome tests a regex per request, while a webRequest listener is
// registered ONCE with a static URL filter. Re-registering whenever the app set changes would drop
// in-flight filters, so instead we register broadly on <all_urls> and apply the SAME per-request
// predicate Chrome uses. That also means an app installed later is captured immediately, with no
// listener churn.
const TARGET_URLS = ['<all_urls>'];

/** Per-request scope test — the Firefox equivalent of capture-chrome's TARGET_PATTERN. */
function inCaptureScope(url) {
  try {
    const cfgs = getCaptureConfigs();
    if (!cfgs.length) return false;          // no enabled app ⇒ capture nothing (never "everything")
    for (const c of cfgs) {
      if (!c.hostPattern) continue;
      if (new RegExp(c.hostPattern).test(url || '')) return true;
    }
  } catch { /* config unavailable this tick — do not capture rather than capture blindly */ }
  return false;
}

// Per-browser worker label
let _workerLabel = null;
chrome.storage.local.get('worker_label', (d) => { _workerLabel = d.worker_label || null; });
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.worker_label) _workerLabel = changes.worker_label.newValue || null;
});

// Track request metadata (URL, method, headers) from onBeforeRequest
const requestMeta = new Map();

// Decode Firefox webRequest requestBody into a text POST body (parity with Chrome's
// request.postData). Firefox gives {raw:[{bytes:ArrayBuffer}]} for non-form bodies or
// {formData:{k:[v]}} for form posts. Returns a string or null.
function extractRequestBody(rb) {
  if (!rb) return null;
  try {
    if (rb.raw && rb.raw.length) {
      const dec = new TextDecoder('utf-8');
      return rb.raw.map(p => (p.bytes ? dec.decode(new Uint8Array(p.bytes)) : '')).join('');
    }
    if (rb.formData) {
      // Reconstruct an application/x-www-form-urlencoded string (FB GraphQL posts this way).
      return Object.entries(rb.formData)
        .flatMap(([k, vs]) => vs.map(v => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`))
        .join('&');
    }
  } catch { /* malformed upload data — skip */ }
  return null;
}

browser.webRequest.onBeforeRequest.addListener(
  (details) => {
    // Only filter main_frame and xmlhttprequest (API calls + page loads)
    if (details.type !== 'main_frame' && details.type !== 'xmlhttprequest') return;

    // SCOPE CHECK BEFORE ATTACHING THE FILTER. We listen on <all_urls> so newly-installed apps are
    // captured without re-registering, but `filterResponseData` makes us the STREAM for that
    // response — every attached filter has to buffer and re-emit every byte. Attaching to the whole
    // web would be both a performance disaster and a privacy violation. Bail here so an
    // out-of-scope request is never intercepted at all.
    if (!inCaptureScope(details.url)) return;

    const filter = browser.webRequest.filterResponseData(details.requestId);
    const chunks = [];
    const decoder = new TextDecoder('utf-8');

    requestMeta.set(details.requestId, {
      url: details.url,
      method: details.method,
      // Request POST body (parity with Chrome's r.req_body — FB GraphQL query id/vars live
      // here). Firefox surfaces it as {raw:[{bytes}]} or {formData}; needs "requestBody" in
      // the listener's extraInfoSpec. Decode raw bytes to text; else null.
      req_body: extractRequestBody(details.requestBody),
      tab_id: details.tabId,
      page_url: details.documentUrl || details.originUrl || null,
    });

    // BOUND THE BUFFER. Chrome's per-app capture config carries maxBodyBytes; Firefox had no limit
    // at all, so a large response (video, download, a multi-MB feed) would accumulate unboundedly in
    // the BACKGROUND PAGE — the same context that hosts the SQLite worker on this engine, so an OOM
    // there takes the database down with it.
    //
    // CRITICAL: exceeding the cap stops us BUFFERING, never RE-EMITTING. `filter.write()` must run
    // for every chunk regardless, or the page receives a truncated response and the site breaks —
    // we are the stream on Firefox, not a passive observer as on Chrome.
    const maxBody = (() => {
      try {
        const c = getCaptureConfigs().find(x => x.hostPattern && new RegExp(x.hostPattern).test(details.url));
        const n = Number(c?.maxBodyBytes);
        return Number.isFinite(n) && n > 0 ? n : 8 * 1024 * 1024;
      } catch { return 8 * 1024 * 1024; }
    })();
    let bufferedBytes = 0;
    let truncated = false;

    filter.ondata = (event) => {
      if (!truncated) {
        bufferedBytes += event.data.byteLength;
        if (bufferedBytes > maxBody) {
          truncated = true;
          chunks.length = 0;          // drop what we have — a partial body is not parseable anyway
          console.warn(`[capture-firefox] body over ${maxBody} bytes — not captured: ${details.url.slice(0, 80)}`);
        } else {
          chunks.push(new Uint8Array(event.data));
        }
      }
      filter.write(event.data); // ALWAYS pass through unmodified, capped or not
    };

    filter.onstop = () => {
      filter.close();
      if (truncated) { requestMeta.delete(details.requestId); return; }   // over cap — nothing to store

      // Reassemble and parse
      const totalLength = chunks.reduce((s, c) => s + c.length, 0);
      const merged = new Uint8Array(totalLength);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.length;
      }

      const raw = decoder.decode(merged);
      const meta = requestMeta.get(details.requestId);
      requestMeta.delete(details.requestId);

      let body = null;
      try {
        body = JSON.parse(raw);
      } catch {
        // HTML response → try each ENABLED APP'S declared in-page JSON extraction rule.
        // This was hardcoded to `yad2\.co\.il/(vehicles|realestate)` + `__NEXT_DATA__`, which is
        // the same engine-knows-yad2-specially bug as the old TARGET_URLS. capture-chrome.js drives
        // this from each scraper's `nextData: [{urlPattern, scriptId}]` rules, so an app that embeds
        // its data in a differently-named <script> tag works without an engine change.
        try {
          for (const c of getCaptureConfigs()) {
            for (const n of (c.nextData || [])) {
              if (!n?.urlPattern) continue;
              if (!new RegExp(n.urlPattern).test(meta?.url || '')) continue;
              const sid = n.scriptId || '__NEXT_DATA__';
              const re = new RegExp(`<script\\s+id="${sid}"[^>]*>([\\s\\S]*?)</script>`);
              const m = raw.match(re);
              if (m) { try { body = JSON.parse(m[1]); } catch {} }
              if (body) break;
            }
            if (body) break;
          }
        } catch { /* config unavailable — no in-page extraction this time */ }
        // APP-DECLARED RAW-HTML CAPTURE (2026-09-09) — parity with capture-chrome.js. No JSON island →
        // if the URL matches an app's capture.rawHtml pattern, store the HTML VERBATIM (as a string, so
        // insertCapture keeps it raw). This is how a prose-only HTML page reaches r.
        if (body == null) {
          try {
            for (const c of getCaptureConfigs()) {
              for (const rr of (c.rawHtml || [])) {
                if (!(rr?.urlPattern && new RegExp(rr.urlPattern).test(meta?.url || ''))) continue;
                const mk = normalizeMarkers(rr.jsonScriptMarkers);
                if (!mk) { body = raw; break; }
                // jsonScriptMarkers: keep only the matching JSON script blocks (parity with capture-chrome.js).
                const ex = extractJsonScriptBlocks(raw, mk);
                body = ex.blocks.length ? ex.blocks : false; // false = matched, nothing to store
                break;
              }
              if (body != null) break;
            }
          } catch { /* config unavailable */ }
        }
      }

      if (body && meta) {
        insertCapture(meta, body);
      }
    };

    filter.onerror = () => {
      requestMeta.delete(details.requestId);
    };
  },
  { urls: TARGET_URLS },
  ['blocking', 'requestBody']   // requestBody → details.requestBody (r.req_body capture)
);

// Capture response headers
browser.webRequest.onHeadersReceived.addListener(
  (details) => {
    const meta = requestMeta.get(details.requestId);
    if (meta) {
      meta.s = details.statusCode;
      meta.resp_h = details.responseHeaders;
    }
  },
  { urls: TARGET_URLS },
  ['responseHeaders']
);

async function insertCapture(meta, body) {
  if (!_workerLabel) {
    try {
      const d = await new Promise((r) => chrome.storage.local.get('worker_label', r));
      if (d?.worker_label) _workerLabel = d.worker_label;
    } catch {}
  }

  // PARITY WITH THE CHROME PATH (2026-08-11). This insert had drifted badly: it wrote only 10
  // columns and predates `op`, `ts`, `app`, `origin`, `src_id` and `nbytes`. Rows captured that way
  // are WORSE THAN MISSING — every app view matches on the indexed `op`, so they would be invisible
  // to the whole pipeline while still consuming space, and unattributable in the histogram/backup.
  // Anything added to capture-chrome.js's INSERT must be added here in the same change.
  const bodyStr = typeof body === 'string' ? body : JSON.stringify(body);

  // The GraphQL operation name lives ONLY in the POST body (or, for REST GETs, is derived from the
  // url) — same extractor as Chrome so `op` means exactly the same thing on both engines. App-declared
  // capture.opRules are threaded in identically (see op-name.js) so op-tagging is engine-agnostic.
  const _opRules = getCaptureConfigs().flatMap(c => c.opRules || []).filter(o => o && o.match && o.op);
  const op = extractOpName(meta.req_body, meta.url, _opRules);

  // Which app this belongs to, stamped at capture: the only alternative is `page_url LIKE '%host%'`
  // over a 128 GB table, which is a forbidden full scan.
  const app = appForUrlWith(compileAppMatchers(getCaptureConfigs()), meta.url, meta.page_url);

  // Payload size computed here, where the strings are already in hand. Summing LENGTH(v) later reads
  // every body off disk — that is the 128 GB, and it already OOM'd one screen.
  const nbytes = (bodyStr ? bodyStr.length : 0)
    + (meta.req_body ? String(meta.req_body).length : 0)
    + (meta.resp_h ? JSON.stringify(meta.resp_h).length : 0)
    + (meta.req_h ? JSON.stringify(meta.req_h).length : 0);

  await dbExec(
    `INSERT INTO r (url, method, req_h, req_body, resp_h, s, v, page_url, tab_id, browser_ip,
                    op, ts, app, origin, nbytes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'local', ?)`,
    [
      meta.url,
      meta.method,
      meta.req_h ? JSON.stringify(meta.req_h) : null,
      meta.req_body || null,
      meta.resp_h ? JSON.stringify(meta.resp_h) : null,
      meta.s || null,
      bodyStr,
      meta.page_url || null,
      meta.tab_id || null,
      _workerLabel || null,
      op,
      // ts EXPLICITLY, never relying on a column DEFAULT — a rebuilt `r` without it silently inserts
      // NULL and every time-ranged view and the cap-age liveness check break. Format matches
      // SQLite's CURRENT_TIMESTAMP exactly so it sorts against historical rows.
      new Date().toISOString().slice(0, 19).replace('T', ' '),
      app,
      nbytes,
    ]
  );
}

console.log('[capture-firefox] webRequest.filterResponseData capture active');

} // end guard: browser.webRequest.filterResponseData
