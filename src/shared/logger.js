// CLIENT-SIDE entry point to the unified operational log (app_log).
//
// Usable from anywhere that has chrome.runtime.sendMessage: the service worker, an extension page,
// a dashboard, or a USER_SCRIPT collector. The worker owns the schema, the buffering and the
// retention (see sqlite-worker.js); this is just the pipe.
//
// DESIGN RULES THIS FILE ENFORCES:
//  * `event` is REQUIRED and is a STABLE DOTTED KEY ('rotation.stuck', 'rest.http403'). It is the
//    column you GROUP BY to rank failures — across subsystems today, across installs later. Free
//    text goes in `msg`; anything variable (ids, counts, durations) goes in `fields`.
//  * LOGGING MUST NEVER BREAK THE CALLER. Every path swallows its own errors and nothing here is
//    awaited by the caller. A logger that can throw is a logger people stop calling in hot paths.
//  * BATCHED AT THIS END TOO. A collector emitting a line per step should not cost a message per
//    step, so lines coalesce briefly and go over as one array.

const QUEUE = [];
let timer = null;
let FLUSH_MS = 3000;
const MAX_QUEUE = 500;          // client-side cap; the worker has its own, larger one
let dropped = 0;

// REDACTION. Encryption (when log sharing lands) protects logs in transit and does NOTHING about
// what we chose to put in them — encrypted PII is still PII. Strip the obvious credentials and
// signed-URL parameters BEFORE the line ever leaves the caller.
const REDACT_KEYS = /^(cookie|authorization|x-csrftoken|csrftoken|password|token|jwt|secret|api[_-]?key)$/i;
const SIGNED_URL_PARAM = /([?&](oe|oh|_nc_sid|_nc_ohc|sig|signature|access_token)=)[^&\s]*/gi;

function redactValue(v) {
  if (typeof v === 'string') {
    const s = v.replace(SIGNED_URL_PARAM, '$1<redacted>');
    return s.length > 500 ? s.slice(0, 500) + '…' : s;
  }
  return v;
}

function redactFields(f) {
  if (!f || typeof f !== 'object') return f;
  const out = {};
  for (const [k, v] of Object.entries(f)) {
    if (REDACT_KEYS.test(k)) { out[k] = '<redacted>'; continue; }
    out[k] = (v && typeof v === 'object' && !Array.isArray(v)) ? redactFields(v) : redactValue(v);
  }
  return out;
}

/**
 * Record one operational log line.
 * @param {object} e
 * @param {string} e.event   REQUIRED stable dotted key, e.g. 'snapshot.table.failed'
 * @param {string} [e.scope] 'engine' or an app slug — defaults to 'engine'
 * @param {string} [e.source] subsystem ('collector', 'snapshot', 'p2p', …)
 * @param {string} [e.level] 'debug' | 'info' | 'warn' | 'error'
 * @param {string} [e.msg]   human text (never grouped on — use `event` for that)
 * @param {object} [e.fields] structured detail; redacted and JSON-serialised by the worker
 */
export function logEvent(e) {
  try {
    if (!e || !e.event) return;
    if (QUEUE.length >= MAX_QUEUE) { QUEUE.shift(); dropped++; }
    QUEUE.push({
      scope: e.scope || 'engine',
      source: e.source || 'app',
      level: e.level || 'info',
      event: String(e.event),
      msg: e.msg == null ? null : String(e.msg),
      fields: redactFields(e.fields) || null,
      runId: e.runId || null,
    });
    if (!timer) timer = setTimeout(() => { flushLog(); }, FLUSH_MS);
  } catch { /* logging must never throw into the caller */ }
}

/** Send whatever is queued. Safe to call at any time; a no-op when empty. */
export function flushLog() {
  try {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!QUEUE.length) return;
    const lines = QUEUE.splice(0);
    if (dropped) {
      lines.push({ scope: 'engine', source: 'logging', level: 'warn', event: 'logging.dropped.client',
                   msg: `${dropped} line(s) dropped before send`, fields: { dropped }, runId: null });
      dropped = 0;
    }
    // Fire and forget: the caller must never wait on logging. Errors (no receiver, SW asleep) are
    // swallowed — a lost log line is strictly better than a broken caller.
    try { chrome.runtime.sendMessage({ type: 'log:write', lines })?.catch?.(() => {}); } catch {}
  } catch { }
}

/** Override the batch window (tests, or a caller that wants tighter latency). */
export function setLogFlushMs(ms) { FLUSH_MS = Math.max(0, Number(ms) || 0); }
