// Engine dashboard-host SHELL entry. This is app-agnostic engine UI: a top header with
// the app switcher + engine-global views (Snapshots-all / SQL / Logs / DB / Apps /
// Network), and a sandboxed iframe that renders the SELECTED app's own dashboard bundle
// (loaded from its DB package) beneath the header. The engine ships no app-specific UI.
import { mount } from 'svelte';
import Shell from './Shell.svelte';

// UI ERROR SINK (2026-10-08). Errors the dashboard SHOWS (e.g. "no such column: imported_at" in the
// Snapshots view) used to live only on screen — nobody learned of them unless they happened to look.
// Every engine error reaches the UI as a `{error}` response to chrome.runtime.sendMessage (in the
// extension AND through the web relay's shim; app dashboards go through the host broker, same call),
// so wrap that ONE choke point, plus window errors and unhandled rejections, and record each into the
// DB `log` table (source 'ui', level 'error'). tools/ui-error-monitor.sh forwards new rows to the agent.
// Reports use the ORIGINAL sendMessage (no recursion) and are deduped per text for 60 s.
try {
  const rt = globalThis.chrome?.runtime;
  if (rt?.sendMessage && !rt.__uiErrWrapped) {
    const orig = rt.sendMessage.bind(rt);
    const seen = new Map();
    const report = (what, err) => {
      try {
        const text = String(err && err.message || err || '').slice(0, 600);
        if (!text) return;
        const view = (location.hash || '').replace(/^#\/?\??/, '').slice(0, 80);
        const msg = `[${view || 'home'}] ${what}: ${text}`;
        const now = Date.now();
        if (now - (seen.get(msg) || 0) < 60_000) return;
        seen.set(msg, now);
        orig({ type: 'db:exec', sql: `INSERT INTO log (source, level, msg) VALUES ('ui', 'error', ?)`, params: [msg] }).catch(() => {});
      } catch { /* never let the reporter break the UI */ }
    };
    const isOwn = (m) => m?.type === 'db:exec' && String(m.sql || '').startsWith("INSERT INTO log (source, level, msg) VALUES ('ui'");
    rt.sendMessage = (...args) => {
      const m = args[0];
      const p = orig(...args);
      if (p && typeof p.then === 'function') {
        p.then((r) => { if (r && r.error && !isOwn(m)) report(m?.type || 'message', r.error); },
               (e) => { if (!isOwn(m)) report(m?.type || 'message', e); });
      }
      return p;
    };
    rt.__uiErrWrapped = true;
    window.addEventListener('error', (e) => report('window.error', e.error || e.message));
    window.addEventListener('unhandledrejection', (e) => report('unhandled-rejection', e.reason));
  }
} catch { /* no chrome.runtime (SSR/test) */ }

const app = mount(Shell, { target: document.getElementById('app') });
export default app;

// CDP/test hook: expose the buildless engine-zip producer on window so an automated test can
// invoke it over CDP (the UI path triggers a browser <a download>, which isn't returnable over
// CDP). Harmless in production — it's an inert function reference, only runs when called. Lazily
// imports self-package.js (with JSZip) so it doesn't bloat the initial shell bundle.
try {
  // opts.source: 'store' (default, the DB-store engine dist) or 'running' (this extension's own
  // package). opts.scope narrows what the consumer takes (see synthBootstrap in self-package.js).
  window.__buildConsumerZip = async ({ source = 'store', scope = null } = {}) => {
    const { buildConsumerZipFromStore, downloadExtensionZip } = await import('./lib/self-package.js');
    const { blob, sha = null, fileCount, bootstrapWarning = null } = source === 'running'
      ? await downloadExtensionZip(null, { scope, trigger: false })
      : await buildConsumerZipFromStore({ trigger: false, scope });
    const buf = new Uint8Array(await blob.arrayBuffer());
    // base64 in 32KB slices to avoid String.fromCharCode stack overflow on a multi-MB zip.
    let bin = '';
    for (let i = 0; i < buf.length; i += 32768) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 32768));
    return { sha, fileCount, bootstrapWarning, bytes: buf.length, b64: btoa(bin) };
  };
} catch { /* window unavailable (SSR) — ignore */ }
