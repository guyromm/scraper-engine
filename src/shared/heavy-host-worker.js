// FIREFOX HEAVY HOST — the SQLite worker bridge, hosted in the EVENT PAGE.
//
// This is the Firefox-side counterpart of `src/offscreen/index.js`. It is a SEPARATE file on
// purpose: the offscreen document is the live Chromium capture spine and must not be refactored to
// accommodate a second engine (see docs/FIREFOX-SPIKE-RESULTS.md §11). It runs ONLY when
// `heavyHost === 'background'`, i.e. never on Chromium.
//
// It hosts the SAME `src/worker/sqlite-worker.js` — the storage engine is identical on both
// browsers (OPFS + SAH-pool, measured ~1 GB/s on Firefox 142, §1). What changes is only who owns
// the worker and how replies get back to the caller.
//
// DELIBERATELY NOT COPIED FROM THE OFFSCREEN DOC:
//   - the port reconnect logic — there is no port here; the event page IS the background.
//   - the offscreen-recreation alarm — nothing to recreate.
// DELIBERATELY KEPT (they are engine-independent and each exists because of a real failure):
//   - ONE in-flight message at a time + a queue. The worker owns the single SQLite connection;
//     overlapping dispatch is what starves capture.
//   - a WATCHDOG that fails pending callers instead of hanging forever when a worker reply is lost.

let worker = null;
let workerBusy = false;
const queue = [];
const pending = new Map();
let nextId = 1;

// Match the offscreen doc's watchdog window. A lost reply must FAIL its caller loudly rather than
// leave the queue wedged — a silent wedge reads downstream as "the DB is slow" forever.
const WATCHDOG_MS = 120000;
let inflightSince = 0;
let inflightId = null;
let inflightType = null;

function drain() {
  if (workerBusy || !queue.length || !worker) return;
  const job = queue.shift();
  workerBusy = true;
  inflightSince = Date.now();
  inflightId = job.id;
  inflightType = job.msg?.type || '?';
  // PROTOCOL: the SQLite worker reads the correlation as `id` (`const { id, type, ...payload }`)
  // and REPLIES with it as `__mid` (`self.postMessage({ __mid: id, ... })`). The Chrome offscreen
  // host sends `{ id, ...msg }` and reads `{ __mid: id }` back — asymmetric but exact. This FF host
  // MUST send `id`, not `__mid`. Sending `__mid` made the worker see id=undefined, reply with
  // `__mid:undefined`, and our onmessage treated that as an unsolicited notification (`__mid == null`)
  // — so EVERY db:query hung until the 120s watchdog. (Found via ffDiag: worker init-resolved in
  // ~392ms, DB open, yet SELECT 1 never returned — the reply was being dropped, not the query lost.)
  worker.postMessage({ id: job.id, ...job.msg });
}

function checkWatchdog() {
  if (!workerBusy || !inflightSince) return;
  const stuck = Date.now() - inflightSince;
  if (stuck < WATCHDOG_MS) return;
  console.error(`[heavy-host] WATCHDOG: worker stuck ${(stuck / 1000).toFixed(0)}s on `
    + `id=${inflightId} (${inflightType}) — failing it and resuming the queue`);
  const p = pending.get(inflightId);
  if (p) { pending.delete(inflightId); p.resolve({ error: 'watchdog: worker response lost' }); }
  workerBusy = false;
  inflightSince = 0;
  drain();
}

/** Start the SQLite worker in this context. Idempotent. */
export async function startWorkerHost() {
  if (worker) return worker;
  worker = new Worker(new URL('../worker/sqlite-worker.js', import.meta.url), { type: 'module' });

  worker.onmessage = (e) => {
    const { __mid, ...rest } = e.data || {};
    // Unsolicited worker → UI notifications (progress, reload requests) carry no __mid.
    if (__mid == null) { onWorkerNotify(rest); return; }
    const p = pending.get(__mid);
    if (p) { pending.delete(__mid); p.resolve(rest); }
    workerBusy = false;
    inflightSince = 0;
    drain();
  };

  worker.onerror = (err) => {
    console.error('[heavy-host] worker error:', err?.message || err);
    // Fail EVERY pending caller — leaving them unresolved wedges the whole DB path.
    for (const [, p] of pending) p.resolve({ error: `worker error: ${err?.message || err}` });
    pending.clear();
    workerBusy = false;
    inflightSince = 0;
  };

  setInterval(checkWatchdog, 15000);
  return worker;
}

// DB ACCESSORS handed to p2p-node / compute-worker / sync-push via their `init(query, exec)`.
// They must route through the SAME queue as everything else — the worker owns the single SQLite
// connection, so a module holding its own direct channel would overlap dispatch and starve capture.
async function queryWorker(sql, params) {
  const r = await enqueue({ type: 'db:query', sql, params });
  if (r?.error) throw new Error(r.error);
  return r?.rows ?? [];
}

async function execWorker(sql, params) {
  const r = await enqueue({ type: 'db:exec', sql, params });
  if (r?.error) throw new Error(r.error);
  return r;
}

/** Queue one message for the SQLite worker and resolve with its reply. */
function enqueue(msg) {
  return new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, { resolve });
    queue.push({ id, msg });
    drain();
  });
}

/** Forward worker-initiated notifications to any listening UI. Best-effort by design. */
function onWorkerNotify(msg) {
  try {
    const api = (typeof browser !== 'undefined' && browser?.runtime) ? browser : chrome;
    api.runtime.sendMessage(msg).catch(() => {});
  } catch { /* no receiver — normal when no dashboard is open */ }
}

/**
 * Handle one heavy-work message. Same vocabulary as the offscreen port so nothing upstream branches.
 * `p2p:` / `compute:` / `sync:` are handled by their own modules (they need fetch/DOM, not the DB
 * worker); everything else goes to the SQLite worker.
 */
export async function handleMessage(msg) {
  if (!msg || !msg.type) return { error: 'bad message' };
  await startWorkerHost();

  // EVERY dynamically-imported module must be re-`init`ed with the DB accessors before use.
  // A dynamic import() can hand back a DIFFERENT module instance than the one boot() initialised,
  // whose queryWorker/execWorker are still null — the failure surfaces as "w is not a function"
  // deep inside the module rather than as a missing-import error. `init` is idempotent, so calling
  // it on every dispatch is correct and cheap. (Same fix the offscreen doc applies; do not drop it.)
  if (msg.type.startsWith('p2p:')) {
    const mod = await import('../offscreen/p2p-node.js');
    try { mod.init?.(queryWorker, execWorker); } catch {}
    return mod.handleMessage(msg);
  }
  if (msg.type.startsWith('compute:')) {
    const mod = await import('../offscreen/compute-worker.js');
    try { mod.init?.(queryWorker, execWorker); } catch {}
    if (msg.type === 'compute:tick') return mod.runComputeTick(msg.only || null);
    if (msg.type === 'compute:run-now') return mod.runComputeJobNow(msg.slug, msg.job);
    return { error: `unknown compute command: ${msg.type}` };
  }
  // sync-push exports NAMED operations, not a handleMessage — mirror the offscreen dispatch exactly.
  if (msg.type.startsWith('sync:')) {
    const mod = await import('../offscreen/sync-push.js');
    try { mod.init?.(queryWorker, execWorker); } catch {}
    if (msg.type === 'sync:push-run') return mod.runSyncPush(msg.remoteId ?? null);
    if (msg.type === 'sync:test') return mod.testRemote(msg.remoteId);
    if (msg.type === 'sync:test-login') return mod.testLoginSpec(msg.spec);
    if (msg.type === 'sync:gen-ddl') return mod.generateDDL(msg.spec);
    if (msg.type === 'sync:test-insert') return mod.testInsertSpec(msg.spec);
    return { error: `unknown sync command: ${msg.type}` };
  }

  // Everything else (db:*, snap:*, …) goes to the SQLite worker.
  return enqueue(msg);
}
