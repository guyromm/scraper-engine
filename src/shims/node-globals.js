// Minimal Node global shims for WebTorrent and its transitive dependencies.
// Must be imported (side-effect) before any WebTorrent code runs.
// Only affects the page/context where it's imported — does NOT leak into
// the offscreen document or SQLite worker.

if (typeof globalThis.process === 'undefined') {
  globalThis.process = {
    env: { NODE_ENV: 'production' },
    browser: true,
    version: '',
    platform: 'browser',
    nextTick(cb, ...args) {
      queueMicrotask(() => cb(...args));
    },
  };
}

if (typeof globalThis.global === 'undefined') {
  globalThis.global = globalThis;
}
