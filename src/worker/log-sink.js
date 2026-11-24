// Standalone sink for the unified operational log (app_log).
//
// WHY A SEPARATE MODULE AND NOT AN EXPORT FROM sqlite-worker.js: sqlite-worker.js IMPORTS
// snapshot.js (and the other job modules), so those modules importing logEvent back out of it would
// be a circular import. A leaf module that neither imports nor is imported by anything heavy can be
// pulled in from any of them, including sqlite-worker.js itself.
//
// The sink holds a FUNCTION, not a DB handle: sqlite-worker.js owns the connection and the buffering
// (see logEvent/flushAppLog there) and registers itself here at boot. Anything logged before that
// registration is DROPPED ON PURPOSE rather than queued — a queue here would be a second, unbounded
// buffer sitting in front of the bounded one, which is precisely the failure mode the cap exists to
// prevent. Boot-time lines are a handful, and the legacy log() still records them.
let _sink = null;

export function setLogSink(fn) { _sink = typeof fn === 'function' ? fn : null; }

// Never throws and never returns a promise the caller must await: logging must be free at the call
// site, or people will avoid it in exactly the hot paths that need it most.
export function logEvent(entry) {
  if (!_sink || !entry || !entry.event) return;
  try { _sink(entry); } catch { /* logging must never break the thing it is logging about */ }
}
