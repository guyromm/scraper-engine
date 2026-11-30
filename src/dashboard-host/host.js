// App-dashboard HOST (packaged, has chrome.*). Loads the enabled app's dashboard bundle
// from its DB scraper package and runs it inside the sandboxed iframe, brokering the
// dashboard's chrome.runtime calls (sendMessage/onMessage/getURL/getManifest). The engine
// ships NO app UI — this host is entirely app-agnostic.

const frame = document.getElementById('frame');
const msg = document.getElementById('msg');

// Fetch the enabled app's dashboard bundle (a single self-contained JS string) from the
// DB scraper package, via the worker. The app declares dashboard.entry in its manifest;
// the bundle file lives in the app's git repo (e.g. 'dashboard/bundle.js').
async function loadAppDashboardBundle() {
  const res = await chrome.runtime.sendMessage({ type: 'scraper:dashboard-bundle' });
  if (!res || res.error || res.none) throw new Error(res?.error || 'no dashboard bundle available');
  return res;   // { code, slug, manifest }
}

let sandboxReady = false;
let bundle = null;

async function tryInit() {
  if (!sandboxReady || !bundle) return;
  frame.contentWindow.postMessage({
    __appdash: true, kind: 'init',
    code: bundle.code,
    manifest: { ...(bundle.manifest || {}), __id: chrome.runtime.id, version: chrome.runtime.getManifest().version },
    baseUrl: chrome.runtime.getURL(''),
  }, '*');
}

// Broker: relay messages between the sandbox and the real chrome.runtime.
window.addEventListener('message', async (e) => {
  const d = e.data;
  if (!d || !d.__appdash || e.source !== frame.contentWindow) return;
  if (d.kind === 'sandbox-ready') {
    sandboxReady = true;
    tryInit();
  } else if (d.kind === 'sendMessage') {
    // The app called chrome.runtime.sendMessage — forward to the real runtime, return result.
    let result;
    try { result = await chrome.runtime.sendMessage(d.msg); }
    catch (err) { result = { error: String(err && err.message) }; }
    frame.contentWindow.postMessage({ __appdash: true, kind: 'response', id: d.id, result }, '*');
  } else if (d.kind === 'ready') {
    msg.style.display = 'none';
    frame.style.display = 'block';
  } else if (d.kind === 'error') {
    msg.textContent = 'Dashboard error: ' + d.error;
  }
});

// Relay runtime broadcasts (p2p:state, snap:progress, etc.) DOWN into the sandbox so the
// app's onMessage listeners fire.
chrome.runtime.onMessage.addListener((m) => {
  if (frame.contentWindow) frame.contentWindow.postMessage({ __appdash: true, kind: 'broadcast', msg: m }, '*');
  // don't return true — we don't respond to broadcasts here.
});

(async () => {
  try {
    bundle = await loadAppDashboardBundle();
    tryInit();
  } catch (err) {
    msg.textContent = 'No app dashboard available: ' + (err && err.message) +
      '  (enable an app whose package includes a dashboard bundle).';
  }
})();
