// Offscreen document: hosts the SQLite Web Worker and P2P node.
// Chrome's service worker cannot use OPFS createSyncAccessHandle() or spawn
// Web Workers, so this offscreen document bridges the gap.
//
// Message flow (DB):
//   dashboard → chrome.runtime.sendMessage → service worker onMessage
//   → port.postMessage → this script → worker.postMessage → sqlite-worker.js
//   → response bubbles back the same way via port
//
// Message flow (P2P):
//   dashboard → chrome.runtime.sendMessage → service worker → port → this script
//   → p2p-node.js handles directly (no worker round-trip for P2P commands)
//   P2P node queries SQLite via internal queryWorker() (direct, no messaging)

import { tryPersistStorage } from '../shared/browser-caps.js';

// PERSISTENT STORAGE (2026-10-28). The DB lives in OPFS, which Chrome treats as BEST-EFFORT storage unless the
// origin is persistent: under disk pressure it EVICTS it. On dev-a the disk ran out at ~06:05Z, Chrome swapped
// the extension's storage directory (007 -> 010), the open SAH-pool file kept serving until the 10:17Z restart,
// and the 536 GB DB was gone. The manifest's unlimitedStorage exempts the origin from eviction; persist() is the
// standard request on top. Requested before the worker opens the DB; the outcome is logged and kept in _meta.
const _persistP = tryPersistStorage(5000).then((ok) => {
  console[ok ? 'log' : 'warn'](`[offscreen] storage persisted=${ok}`);
  return ok;
});

const worker = new Worker(
  new URL('../worker/sqlite-worker.js', import.meta.url),
  { type: 'module' }
);

// Pending request map: workerId → { portMsgId, port }
const pending = new Map();
let nextId = 1;

// ---- Priority queue ----
// Dashboard queries (db:query, get-logs, get-status) get priority over
// capture inserts (db:exec). Messages are sent to the worker one at a time;
// the next message is dispatched only after the worker responds to the current
// one. This prevents slow INSERT operations from starving fast SELECT queries.

const hiQueue = []; // priority: queries, status, logs
const loQueue = []; // low priority: exec (capture inserts)
let workerBusy = false;

// DETACHED OPS (2026-10-09). snap:dump / snap:ingest / snap:ingest-batch run for MINUTES as ONE message,
// and inside the worker they release the DB mutex between batches (yieldLock) so other work can run.
// But this queue only sent the NEXT message after the worker answered the current one — so while a dump
// ran, NOTHING else ever reached the worker and its yieldLock had nobody to yield to. The nightly backup's
// dump of the 5.7GB yad2 recommendations table held capture dead for 12 minutes (01:29-01:41 UTC; every
// SELECT 1 / capture insert "waited 700s in queue"). These ops are therefore dispatched WITHOUT taking
// workerBusy: the queue keeps feeding the worker, whose own DB mutex interleaves them with the dump.
// snap:analyze added 2026-10-17: a P2P analyze of a 2.3M-id seed ran as one non-detached message, so nothing else
// reached the worker until it finished; it now yields the DB lock between frames/compare batches (read-only).
// snap:seed-histogram added 2026-11-11: now chunked with yieldLock (the Snapshots page's histograms held the DB
// 20:00-20:21Z); without detaching, its yields had nobody to yield to (a probe still waited 24.6 s).
// snap:run + cleanup:run added 2026-12-09 (#65): the worker runs both OUTSIDE its blanket lock and yields between tables,
// materializations, rollup metrics and aggregate batches, but here they still took workerBusy, so for the whole 20-30 s
// tick nothing else reached the worker: FB/IG db:query calls timed out at every tick (12-09 14:56Z: a one-row _meta
// lookup answered 24.8 s late, while the tick's longest single statement was 5.3 s).
const DETACHED_OPS = new Set(['snap:dump', 'snap:ingest', 'snap:ingest-batch', 'snap:analyze', 'snap:seed-histogram', 'snap:run', 'cleanup:run']);
const detachedIds = new Set();

function enqueue(msg, meta) {
  // Explicit low-priority override (meta.lowPriority): used for P2P seed-streaming
  // batch queries so they go to loQueue and NEVER starve user-requested
  // downloads/ingests, dashboard queries, or health checks. Without this, seeding's
  // per-batch db:query calls (high priority by type) sit in hiQueue ahead of an
  // ingest and block it indefinitely on startup re-seed.
  const isHighPriority = !meta?.lowPriority && (
                         msg.type === 'db:query' || msg.type === 'get-logs' || msg.type === 'get-status'
                      || msg.type === 'db:dump' || msg.type === 'db:restore' || msg.type === 'db:flush'
                      || msg.type.startsWith('snap:') || msg.type.startsWith('scraper:') || msg.type.startsWith('config:') || msg.type.startsWith('llm:')
                      // log: is buffered in-memory worker-side and answers instantly; queueing it
                      // behind a multi-minute ingest would strand the caller's response.
                      || msg.type.startsWith('log:'));
  if (isHighPriority) {
    hiQueue.push({ msg, meta });
  } else {
    loQueue.push({ msg, meta });
  }
  drain();
}

function drain() {
  if (workerBusy) return;

  let next;
  while ((next = hiQueue.shift() || loQueue.shift())) {
    // If the caller already gave up (timeout fired while waiting in queue), skip.
    if (!next.meta.aborted) break;
    next = null;
  }
  if (!next) return;

  const detached = DETACHED_OPS.has(next.msg.type);
  if (!detached) workerBusy = true;
  const id = nextId++;
  next.meta._id = id;
  pending.set(id, next.meta);
  if (detached) detachedIds.add(id);

  // Notify the caller that the message is now being dispatched — this is
  // when the timeout should start, not when the message entered the queue.
  if (next.meta.onDispatch) next.meta.onDispatch();

  _lastDispatchAt = Date.now();
  _lastDispatchId = id;
  const msg = { id, ...next.msg };
  if (msg.type?.startsWith('snap:seed')) {
    console.log(`[offscreen] dispatching ${msg.type} id=${id} to worker`);
  }
  _dispatchTypes.set(id, msg.type);
  // Decode base64 restore payload → ArrayBuffer for the worker
  if (msg.type === 'db:restore' && typeof msg.dump === 'string') {
    const bin = atob(msg.dump);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    msg.dump = bytes.buffer;
    worker.postMessage(msg, [msg.dump]);
  } else {
    worker.postMessage(msg);
  }
  if (detached) drain();   // keep feeding the worker behind the detached op
}

let _dispatchTypes = new Map(); // id → type (for debug logging)
let _lastWorkerMsg = 0;
let _lastDispatchAt = 0;       // when we last dispatched to worker
let _lastDispatchId = 0;       // the id of the last dispatched message

// Watchdog: if workerBusy is true for >45s without a response, force-reset.
// This recovers from messages lost between worker.postMessage and worker.onmessage.
setInterval(() => {
  if (!workerBusy) return;
  const stuckMs = Date.now() - _lastDispatchAt;
  if (stuckMs < 45_000) return;

  const stuckId = _lastDispatchId;
  const stuckType = _dispatchTypes.get(stuckId) || '?';
  console.error(`[offscreen] WATCHDOG: workerBusy stuck for ${(stuckMs/1000).toFixed(0)}s on id=${stuckId} (${stuckType}), force-resetting`);

  // Resolve pending with an error so callers don't hang forever
  const p = pending.get(stuckId);
  if (p) {
    pending.delete(stuckId);
    if (p.port) {
      try { p.port.postMessage({ _portMsgId: p.portMsgId, error: 'watchdog: worker response lost' }); } catch {}
    }
    if (p.resolve) {
      p.resolve({ error: 'watchdog: worker response lost' });
    }
  }
  _dispatchTypes.delete(stuckId);
  workerBusy = false;
  drain(); // process next queued item
}, 10_000);

worker.onmessage = (e) => {
  // Correlation id is sent as __mid (not id) so a result payload that itself
  // has an `id` column — e.g. a p2p_seeds row from snap:seed-get, or
  // snap:seed-create's {id} — can't clobber the request id and orphan the
  // response (which manifested as execWorker timeouts / seeds never seeding).
  const { __mid: id, ...rest } = e.data;

  // Unsolicited progress broadcasts from the worker — forward to all listeners
  // via chrome.runtime.sendMessage (dashboard listens for these).
  // r BACKUP CHUNKS — binary, and they must NOT go through chrome.runtime.sendMessage: that
  // JSON-serialises, so a Uint8Array becomes {"0":12,"1":54,…} and a 32 MB chunk explodes to
  // hundreds of MB. Base64 keeps it compact and the page decodes straight back to bytes.
  if (rest.type === 'rbackup:chunk') {
    _lastDispatchAt = Date.now();          // a chunk proves the worker is alive
    // SCHEDULED BACKUP (2026-09-21): if a scheduled r-backup is running IN this doc, buffer the raw
    // bytes here for the download instead of (only) relaying to a page. We keep the original bytes as a
    // Uint8Array — no base64 round-trip needed for the local Blob. The final chunk carries done=true.
    if (_rBackupActive) {
      // SYNCHRONOUS SEGMENT MODEL (2026-09-21): one backup runs ONE SMALL segment (a few thousand rows)
      // at a time. We buffer that segment's chunks fully — bounded and small — then resolve on `done`.
      // The pass loop then downloads the segment and starts the next. No concurrent streaming, no
      // per-chunk flush racing the dispatch: the earlier design congested the one worker.onmessage
      // queue and flushed 0 files. Starving is acceptable (user 2026-09-21), so one-segment-at-a-time is
      // the right, reliable trade.
      const a = _rBackupActive;
      a.lastChunkAt = Date.now();   // progress signal for the stall-based timeout
      if (rest.bytes instanceof Uint8Array || rest.bytes instanceof ArrayBuffer) {
        const u8 = rest.bytes instanceof Uint8Array ? rest.bytes : new Uint8Array(rest.bytes);
        a.buf.push(u8.slice());     // copy: the pooled buffer may be reused
        a.rows = rest.rows ?? a.rows;
      }
      if (rest.error) { const r = a; _rBackupActive = null; r.reject?.(new Error(String(rest.error))); return; }
      if (rest.done) { a.rows = rest.rows ?? a.rows; a.resolve?.({ rows: a.rows, buf: a.buf }); }
      return;   // do NOT also relay a scheduled backup's chunks to the page
    }
    let payload = { type: 'rbackup:chunk', jobId: rest.jobId, seq: rest.seq, done: rest.done,
                    rows: rest.rows, bytes: rest.bytes, error: rest.error };
    if (rest.bytes instanceof Uint8Array || rest.bytes instanceof ArrayBuffer) {
      const u8 = rest.bytes instanceof Uint8Array ? rest.bytes : new Uint8Array(rest.bytes);
      let b = '';
      for (let i = 0; i < u8.length; i += 32768) b += String.fromCharCode.apply(null, u8.subarray(i, i + 32768));
      payload = { ...payload, bytes: undefined, b64: btoa(b) };
    }
    chrome.runtime.sendMessage(payload).catch(() => {});
    return;
  }

  if (rest.type === 'restore-progress' || rest.type === 'snap:progress' || rest.type === 'snap:run-progress') {
    // Heartbeat: a progress message proves the worker is alive and working, so
    // push back the watchdog clock. This lets a legitimately long op (e.g. a
    // 247k-row snap:ingest taking ~48s) run to completion without being
    // force-reset mid-write, while a TRULY hung worker (no progress for 45s)
    // still trips the watchdog.
    // Only when the in-flight op could be the one reporting: with detached ops running alongside, their
    // progress would otherwise hide a genuinely stuck ordinary op from the watchdog.
    if (!detachedIds.size) _lastDispatchAt = Date.now();
    // Progress carries the op, not the call, so it re-arms every pending call of that op (an analyze is rarely
    // running twice; one stuck next to a progressing one keeps waiting, the cost of not tagging calls).
    if (rest.type === 'snap:progress' && rest.op === 'analyze') for (const m of pending.values()) if (m.type === 'snap:analyze' && m.rearm) m.rearm();
    chrome.runtime.sendMessage(rest).catch(() => {});
    return;
  }

  // Handle reload request from crashed worker (WASM Aborted / recovery failure).
  // Same mechanism as _reload, but sent as a type rather than a flag.
  if (rest.type === 'request-reload') {
    console.error('[offscreen] worker requested reload:', rest.reason);
    workerBusy = false;
    setTimeout(() => {
      chrome.runtime.sendMessage({ type: '_reload' }).catch(() => {});
    }, 500);
    return;
  }

  // Handle reload request from the worker (after restore extraction).
  // The worker can't call chrome.runtime.reload() directly, and neither
  // can the offscreen doc — only the service worker has that API.
  // So we send the response back, then ask the SW to reload via message.
  if (rest._reload) {
    console.log('[offscreen] worker requested extension reload');
    const rp = pending.get(id);
    if (rp?.port) {
      try { rp.port.postMessage({ _portMsgId: rp.portMsgId, ok: true, reloading: true }); } catch {}
      pending.delete(id);
    }
    workerBusy = false;
    // Ask the service worker to reload the extension
    setTimeout(() => {
      chrome.runtime.sendMessage({ type: '_reload' }).catch(() => {});
    }, 500);
    return;
  }

  // A detached op's reply must not clear workerBusy — that flag belongs to whatever ordinary op is in flight.
  const wasDetached = detachedIds.delete(id);
  // Only the watchdog used to delete here, so every answered message stayed: 292k entries after 14.5 h (2026-11-08).
  _dispatchTypes.delete(id);
  const p = pending.get(id);
  if (p) {
    pending.delete(id);

    // Skip JSON size estimation for binary responses (ArrayBuffer can't be stringified)
    if (!rest._binary) {
      let respSize = 0;
      try { respSize = JSON.stringify(rest).length; } catch {}
      if (respSize > 1_000_000) {
        console.warn(`[offscreen] large worker response (${(respSize/1e6).toFixed(1)}MB) for portMsgId=${p.portMsgId}`);
      }
    }

    // Send response back over the port to the service worker.
    // Extension ports use JSON serialization (no structured clone), so
    // ArrayBuffers must be encoded as base64 strings.
    // Large dumps (>40MB base64 ≈ 30MB raw) are chunked to stay under
    // Chrome's 64MB per-message port limit.
    if (p.port) {
      try {
        if (rest._binary && rest.dump instanceof ArrayBuffer) {
          const bytes = new Uint8Array(rest.dump);
          // Encode to base64 in 32KB slices to avoid call stack overflow
          let b64 = '';
          for (let i = 0; i < bytes.length; i += 32768) {
            b64 += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
          }
          b64 = btoa(b64);

          const CHUNK_LIMIT = 40 * 1024 * 1024; // 40MB base64 per chunk
          if (b64.length > CHUNK_LIMIT) {
            const chunkCount = Math.ceil(b64.length / CHUNK_LIMIT);
            p.port.postMessage({ _portMsgId: p.portMsgId, _chunked: true, totalLength: b64.length, chunkCount, ext: rest.ext });
            for (let i = 0; i < chunkCount; i++) {
              const slice = b64.slice(i * CHUNK_LIMIT, (i + 1) * CHUNK_LIMIT);
              p.port.postMessage({ _portMsgId: p.portMsgId, _chunk: i, data: slice });
            }
          } else {
            p.port.postMessage({ _portMsgId: p.portMsgId, _binary: true, dump: b64, ext: rest.ext });
          }
        } else {
          p.port.postMessage({ _portMsgId: p.portMsgId, ...rest });
        }
      } catch (err) {
        console.error(`[offscreen] port.postMessage failed for portMsgId=${p.portMsgId}:`, err.message);
        try { p.port.postMessage({ _portMsgId: p.portMsgId, error: err.message }); } catch {}
      }
    }
    if (p.resolve) {
      p.resolve(rest);
    }
  }
  if (!wasDetached) workerBusy = false;
  drain();
};

worker.onerror = (e) => {
  const errMsg = e?.message || 'worker crashed';
  console.error('[offscreen] worker error:', errMsg, e);
  // Reject all pending requests so callers don't hang
  for (const [wid, p] of pending) {
    if (p.port) {
      try { p.port.postMessage({ _portMsgId: p.portMsgId, error: `worker error: ${errMsg}` }); } catch {}
    }
    if (p.resolve) {
      p.resolve({ error: `worker error: ${errMsg}` });
    }
  }
  pending.clear();
  detachedIds.clear();
  workerBusy = false;
  drain();
};

// Connect to the service worker via a long-lived port.
// Auto-reconnect when the SW restarts (port disconnects).
function connectPort() {
  const port = chrome.runtime.connect({ name: 'offscreen-db' });

  port.onMessage.addListener(async (msg) => {
    if (!msg || !msg.type) return;

    // P2P commands → handle directly in the offscreen doc (no worker)
    if (msg.type.startsWith('p2p:')) {
      const { _portMsgId, ...rest } = msg;
      try {
        const result = await _p2pHandleMessage(rest);
        try { port.postMessage({ _portMsgId, ...result }); } catch {}
      } catch (err) {
        try { port.postMessage({ _portMsgId, error: err.message }); } catch {}
      }
      return;
    }

    // External priority lists (2026-10-16) → offscreen (needs fetch()). priority:run fetches every configured
    // _meta 'priority_list_url:<app>' and replaces that app's priority_list rows. See priority-lists.js.
    if (msg.type.startsWith('priority:')) {
      const { _portMsgId } = msg;
      try {
        const mod = await import('./priority-lists.js');
        mod.init(queryWorker, execWorker);   // idempotent (same dynamic-import instance note as sync-push below)
        const result = msg.type === 'priority:run' ? await mod.runPriorityLists() : { error: `unknown priority command: ${msg.type}` };
        try { port.postMessage({ _portMsgId, ...result }); } catch {}
      } catch (err) {
        try { port.postMessage({ _portMsgId, error: err.message }); } catch {}
      }
      return;
    }

    // Import lists (2026-10-20) → offscreen (needs fetch()). import:run polls every due import_remote and
    // replaces its target app table with the remote's list. See import-lists.js.
    if (msg.type.startsWith('import:')) {
      const { _portMsgId } = msg;
      try {
        const mod = await import('./import-lists.js');
        mod.init(queryWorker, execWorker);
        const result = msg.type === 'import:run' ? await mod.runImportLists({ force: !!msg.force, id: msg.id ?? null })
                                                 : { error: `unknown import command: ${msg.type}` };
        try { port.postMessage({ _portMsgId, ...result }); } catch {}
      } catch (err) {
        try { port.postMessage({ _portMsgId, error: err.message }); } catch {}
      }
      return;
    }

    // Pull queues (2026-11-28, #195/1) → offscreen (needs fetch()). queue:run pulls every due queue_remote into
    // queue_item and reports finished items' outcomes. See queue-remote.js.
    if (msg.type.startsWith('queue:')) {
      const { _portMsgId } = msg;
      try {
        const mod = await import('./queue-remote.js');
        mod.init(queryWorker, execWorker);
        const result = msg.type === 'queue:run' ? await mod.runQueueRemotes({ force: !!msg.force, id: msg.id ?? null })
                                                : { error: `unknown queue command: ${msg.type}` };
        try { port.postMessage({ _portMsgId, ...result }); } catch {}
      } catch (err) {
        try { port.postMessage({ _portMsgId, error: err.message }); } catch {}
      }
      return;
    }

    // Sync-push commands → handled in the offscreen (needs fetch()). sync:push-run runs one push
    // cycle over all enabled remotes; sync:test dry-validates one remote's login + pending count.
    // (CRUD on sync_remote itself flows through the normal db:query/db:exec path from the dashboard.)
    if (msg.type.startsWith('sync:')) {
      const { _portMsgId } = msg;
      try {
        const mod = await import('./sync-push.js');
        mod.init(queryWorker, execWorker);   // idempotent; ensures THIS module instance has DB access.
                                             // A dynamic import() can return a DIFFERENT instance than
                                             // boot()'s, whose queryWorker/execWorker would be null →
                                             // "w is not a function" inside q(). (Same fix as compute.)
        let result;
        if (msg.type === 'sync:push-run') result = await mod.runSyncPush(msg.remoteId ?? null);
        else if (msg.type === 'sync:test') result = await mod.testRemote(msg.remoteId);
        // Setup-wizard helpers operating on an ad-hoc (unsaved) remote spec:
        else if (msg.type === 'sync:test-login') result = await mod.testLoginSpec(msg.spec);
        else if (msg.type === 'sync:gen-ddl') result = await mod.generateDDL(msg.spec);
        else if (msg.type === 'sync:test-insert') result = await mod.testInsertSpec(msg.spec);
        else if (msg.type === 'sync:resend') result = await mod.resendRows(msg.remoteId, msg.rowids);
        else result = { error: `unknown sync command: ${msg.type}` };
        try { port.postMessage({ _portMsgId, ...result }); } catch {}
      } catch (err) {
        try { port.postMessage({ _portMsgId, error: err.message }); } catch {}
      }
      return;
    }

    // SCHEDULED r BACKUP (2026-09-21) — the SW 'r-backup' alarm asks THIS doc to run an incremental
    // backup of `r` and land it on the HOST filesystem via chrome.downloads (off-OPFS). Runs entirely
    // in the offscreen doc (the SW cannot blob-download); single-flight via _rBackupActive.
    if (msg.type === 'r-backup:run') {
      const { _portMsgId } = msg;
      // ACK IMMEDIATELY, run DETACHED. The backup loops bounded passes and can run for many minutes on
      // a full-history first run; we must NOT hold the SW's workerRequest open that long (it would trip
      // the port watchdog and head-of-line the dispatcher). Fire-and-forget: the loop logs its own
      // result and advances the watermark; the SW just triggers it. Single-flight (_rBackupActive)
      // prevents a second alarm from overlapping.
      try { port.postMessage({ _portMsgId, started: true }); } catch {}
      runScheduledRBackup().then((s) => console.log('[offscreen] r-backup finished:', s))
        .catch((e) => console.error('[offscreen] r-backup crashed:', e?.message));
      return;
    }

    // Compute-framework commands → handled in the offscreen (hosts the WASM sandbox). compute:tick
    // runs ONE incremental batch per enabled app's jobs (the SW alarm fires this); compute:run-now
    // loops one job to caught-up (dashboard "Run now").
    if (msg.type.startsWith('compute:')) {
      const { _portMsgId } = msg;
      try {
        const mod = await import('./compute-worker.js');
        mod.init(queryWorker, execWorker);   // idempotent; ensures THIS module instance has DB access
                                             // (a separate dynamic-import instance from boot() would
                                             // otherwise have null queryWorker/execWorker → "f is not a function")
        let result;
        if (msg.type === 'compute:tick') result = await mod.runComputeTick(msg.only || null);
        else if (msg.type === 'compute:run-now') result = await mod.runComputeJobNow(msg.slug, msg.job);
        else result = { error: `unknown compute command: ${msg.type}` };
        try { port.postMessage({ _portMsgId, ...result }); } catch {}
      } catch (err) {
        try { port.postMessage({ _portMsgId, error: String(err && err.stack || err) }); } catch {}
      }
      return;
    }

    // Re-evaluate worker tabs on demand. autoLaunchWorkerTabs() otherwise runs only
    // once at boot(), so toggling an app's autocollection ON afterward (or enabling a
    // new app) would never open its worker tab until the next SW/offscreen restart.
    // The dashboard fires this after mutating a collection flag; the engine re-reads
    // every enabled app's collection-config and launches/reuses tabs (idempotent).
    if (msg.type === 'scraper:relaunch-workers') {
      const { _portMsgId } = msg;
      try {
        await autoLaunchWorkerTabs();
        try { port.postMessage({ _portMsgId, ok: true }); } catch {}
      } catch (err) {
        try { port.postMessage({ _portMsgId, error: err.message }); } catch {}
      }
      return;
    }

    // Only forward worker-bound messages. `llm:gather-tools`/`llm:run-tool` need the worker (manifests
    // + DB) — the SW's callWorker routes them here; without this gate they'd be silently dropped and
    // the assistant's tool-loop would hang forever awaiting a reply that never comes.
    // `log:` MUST be listed here too. This is a SECOND, INDEPENDENT allowlist from the one in the
    // service worker's handleRuntimeMessage — a type has to appear in BOTH to reach the worker.
    // Adding it only to the SW meant log:write was relayed, arrived here, matched nothing, and was
    // dropped silently (exactly the hang this guard's own comment warns about): the caller's
    // sendMessage never resolved and no line was ever written.
    if (!msg.type.startsWith('db:') && !msg.type.startsWith('snap:') && !msg.type.startsWith('scraper:') && !msg.type.startsWith('config:') && !msg.type.startsWith('llm:') && !msg.type.startsWith('log:') && !msg.type.startsWith('backfill-') && !msg.type.startsWith('rvolume:') && !msg.type.startsWith('rbackup:') && msg.type !== 'get-logs' && msg.type !== 'get-status') {
      return;
    }

    const { _portMsgId, ...rest } = msg;
    enqueue(rest, { portMsgId: _portMsgId, port });
  });

  port.onDisconnect.addListener(() => {
    console.warn('[offscreen] port disconnected, reconnecting in 200ms...');
    setTimeout(connectPort, 200);
  });

  console.log('[offscreen] port connected to service worker');
}

connectPort();

// ---- Second port for capture inserts ----
// Capture inserts are fire-and-forget. Using a separate port prevents oversized
// messages from crashing the main query port.
function connectCapturePort() {
  const port = chrome.runtime.connect({ name: 'offscreen-capture' });

  port.onMessage.addListener((msg) => {
    if (!msg || !msg.type) return;
    if (!msg.type.startsWith('db:')) return;

    const { _portMsgId, ...rest } = msg;
    // Capture inserts go into the low-priority queue. Responses are fire-and-forget
    // so we pass the port but the SW won't be listening for the response.
    enqueue(rest, { portMsgId: _portMsgId, port });
  });

  port.onDisconnect.addListener(() => {
    setTimeout(connectCapturePort, 200);
  });
}

connectCapturePort();
console.log('[offscreen] ready, sqlite worker spawned');

// ---- Auto-launch worker tabs ----
// The offscreen doc stays alive and can reliably wait for SQLite to be ready.
// Once the DB is up, query yad2_collection_effort and ask the SW to open tabs.

function queryWorker(sql, params = [], { lowPriority = false } = {}) {
  return new Promise((resolve, reject) => {
    let timer = null;
    const enqueueAt = Date.now();
    const meta = {
      lowPriority,
      resolve: (data) => {
        clearTimeout(timer);
        const elapsed = Date.now() - enqueueAt;
        if (elapsed > 5000) console.log(`[offscreen] queryWorker took ${(elapsed/1000).toFixed(1)}s: ${sql.slice(0, 60)}`);
        resolve(data);
      },
      onDispatch: () => {
        const queueWait = Date.now() - enqueueAt;
        if (queueWait > 2000) console.log(`[offscreen] queryWorker waited ${(queueWait/1000).toFixed(1)}s in queue: ${sql.slice(0, 60)}`);
        timer = setTimeout(() => {
          meta.aborted = true;
          pending.delete(meta._id);   // a late reply is dropped; the entry must not pin params/rows forever (see execWorker)
          console.error(`[offscreen] queryWorker TIMEOUT: ${sql.slice(0, 80)}`);
          reject(new Error('queryWorker timeout'));
        }, 15000);
      },
    };
    enqueue({ type: 'db:query', sql, params }, meta);
  });
}

// Low-priority query for P2P seed streaming — routed to loQueue so it never
// starves user-requested downloads/ingests, dashboard queries, or health checks.
function queryWorkerLow(sql, params = []) {
  return queryWorker(sql, params, { lowPriority: true });
}

/**
 * Execute a typed worker command (snap:*, etc.) and await result.
 * Used by the P2P node for seed CRUD and catalog queries.
 */
// Long-running bulk ops legitimately exceed 30s on big tables (e.g. a 247k-row
// snap:ingest ~48s). They self-report progress via snap:progress, and the
// watchdog now treats that as a heartbeat — so give them a generous dispatch
// timeout instead of the default 30s. The watchdog (no-progress-for-45s) is the
// real liveness guard for these; this timeout is just a backstop ceiling.
const LONG_OP_TIMEOUT_MS = 10 * 60 * 1000;  // 10 min ceiling
const LONG_OPS = new Set(['snap:ingest', 'snap:analyze', 'snap:dump']);

function execWorker(type, payload = {}) {
  return new Promise((resolve, reject) => {
    let timer = null;
    const enqueueAt = Date.now();
    const timeoutMs = LONG_OPS.has(type) ? LONG_OP_TIMEOUT_MS : 30000;
    const meta = {
      resolve: (data) => {
        clearTimeout(timer);
        const elapsed = Date.now() - enqueueAt;
        if (elapsed > 5000) console.log(`[offscreen] execWorker ${type} took ${(elapsed/1000).toFixed(1)}s (queue+exec)`);
        resolve(data);
      },
      type,
      onDispatch: () => {
        const queueWait = Date.now() - enqueueAt;
        if (queueWait > 2000) console.log(`[offscreen] execWorker ${type} waited ${(queueWait/1000).toFixed(1)}s in queue`);
        // A PROGRESSING ANALYZE IS NOT TIMED OUT (2026-12-03). The 10-min ceiling counted from dispatch, so an analyze of a
        // 2M-row ids range that took longer under load (the nightly backup's dumps running alongside) was given up while
        // the worker kept running it. The caller then counted a failure, downloaded the range again 10 min later and
        // queued a second analyze of the same file next to the first: 04:03-05:58Z every attempt timed out, the stacked
        // analyses held the DB, and no seed was cut for 2.5 h. A snap:progress from the worker's analyze now re-arms
        // the timer (onProgressFor below), so the ceiling means "no progress for 10 min".
        if (type === 'snap:analyze') meta.rearm = () => { if (!meta.aborted) { clearTimeout(timer); timer = setTimeout(onTimeout, timeoutMs); } };
        const onTimeout = () => {
          meta.aborted = true;
          // DROP THE PENDING ENTRY (2026-11-08). It held this call's resolve closure, and through it the whole
          // payload: a timed-out snap:ingest-batch the worker never answered kept 2,000 rows (1.25 GB) alive for good.
          // A reply that still comes later finds no entry and is dropped; workerBusy/detachedIds are settled by
          // worker.onmessage as before.
          pending.delete(meta._id);
          console.error(`[offscreen] execWorker TIMEOUT: ${type} (queued ${(queueWait/1000).toFixed(1)}s ago, dispatch ${((Date.now()-enqueueAt-queueWait)/1000).toFixed(1)}s ago)`);
          reject(new Error(`execWorker timeout: ${type}`));
        };
        timer = setTimeout(onTimeout, timeoutMs);
      },
    };
    enqueue({ type, ...payload }, meta);
  });
}

// ---- SCHEDULED r BACKUP → BROWSER DOWNLOAD (2026-09-21) ----
// A daily SW alarm ('r-backup') asks the offscreen doc to run an INCREMENTAL backup of `r` and land it
// on the HOST FILESYSTEM via chrome.downloads — OFF OPFS (a backup in OPFS is worthless; OPFS is the
// thing that gets wiped — CLAUDE.md red line). The offscreen doc is the right home for this: the MV3
// service worker cannot create blob URLs for a download, and the offscreen already relays rbackup:chunk.
// Flow: read watermark (_meta.r_backup_last_id) → get MAX(r.id) → if new rows exist, rbackup:start
// (mode=backup, KEEPS every row) → buffer the zstd chunks this same doc relays → on done, assemble a
// Blob, chrome.downloads.download it to Downloads/scraper-engine-r-backups/, then advance the watermark. Only on
// a verified-complete job. Single-flight so two alarms can't overlap (the worker also guards with
// _rbackupInFlight, but we guard here too so we never start a second buffer).
let _rBackupActive = null;   // { jobId, chunks: [], rows, resolve, reject } while a scheduled backup runs

async function readRBackupWatermark() {
  try {
    const r = await queryWorker(`SELECT value FROM _meta WHERE key='r_backup_last_id'`);
    const v = Number(r?.rows?.[0]?.value);
    return Number.isFinite(v) && v >= 0 ? v : 0;
  } catch { return 0; }
}
async function writeRBackupWatermark(id) {
  try {
    await execWorker('db:exec', { sql: `INSERT INTO _meta (key,value) VALUES ('r_backup_last_id',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, params: [String(id)] });
  } catch (e) { console.warn('[offscreen] r-backup watermark write failed:', e?.message); }
}

// Download one segment's bytes as a file, via the SW (which owns chrome.downloads; the offscreen does
// not). base64 in a data: URL — bounded because a segment is only SEGMENT_ROWS rows. Throws on failure
// so the caller does NOT advance the watermark (a lost download must re-export, never silently skip).
let _rbXfer = 0;
// BLOB URL, NOT data: URL (2026-09-30). Chrome's download service stores each download's SOURCE URL in
// the profile's shared_proto_db LevelDB. A data: URL IS the payload (tens of MB), so every segment was
// copied into Chrome's own profile DB: it grew ~0.5 GB/hour, and writing/compacting those values
// crash-looped Chrome (ThreadPoolForegroundWorker CHECK), forcing cache clears → Developer Mode off on
// every restart. The offscreen CAN mint a blob: URL (the SW cannot); the SW downloads that tiny URL
// (same extension origin). We keep the blob alive until the SW reports the download COMPLETE.
// On any failure, fall back to the old data: transfer so the backup itself never stops.
async function downloadSegment(buf, name) {
  let blobUrl = null;
  try {
    blobUrl = URL.createObjectURL(new Blob(buf, { type: 'application/zstd' }));
    const res = await chrome.runtime.sendMessage({ type: 'r-backup:download-url', url: blobUrl, name });
    if (res?.ok) { let t = 0; for (const p of buf) t += p.length; return t; }
    console.warn('[offscreen] r-backup blob download failed, falling back to data: URL:', res?.error);
  } catch (e) {
    console.warn('[offscreen] r-backup blob download threw, falling back to data: URL:', e?.message || e);
  } finally {
    if (blobUrl) { try { URL.revokeObjectURL(blobUrl); } catch {} }
  }
  return downloadSegmentDataUrl(buf, name);
}
async function downloadSegmentDataUrl(buf, name) {
  let total = 0; for (const p of buf) total += p.length;
  const merged = new Uint8Array(total);
  let off = 0; for (const p of buf) { merged.set(p, off); off += p.length; }
  // MULTI-MESSAGE TRANSFER — chrome.runtime.sendMessage caps a message at 64 MiB, and a single segment
  // can exceed that (a burst of large response bodies → 76MB+ base64). So we send the segment's base64 in
  // PIECES the SW reassembles into one data: URL before downloading. Each piece is base64 of a 3-byte-
  // aligned raw window (so pieces concatenate into valid base64), kept well under the message cap.
  const xferId = 'rbx' + (++_rbXfer) + '_' + Date.now();
  const RAW_PER_PIECE = 24 * 1024 * 1024;   // 24MB raw → ~32MB base64/message, comfortably under 64MiB
  const alignedPiece = RAW_PER_PIECE - (RAW_PER_PIECE % 3);
  const pieceCount = Math.max(1, Math.ceil(total / alignedPiece));
  for (let pi = 0; pi < pieceCount; pi++) {
    const slice = merged.subarray(pi * alignedPiece, Math.min((pi + 1) * alignedPiece, total));
    let s = '';
    for (let j = 0; j < slice.length; j += 4096) s += String.fromCharCode.apply(null, slice.subarray(j, j + 4096));
    const b64 = btoa(s);
    const res = await chrome.runtime.sendMessage({
      type: 'r-backup:download', xferId, name, seq: pi, pieceCount, b64,
      done: pi === pieceCount - 1,
    });
    if (!res?.ok) throw new Error(`download piece ${pi}/${pieceCount} failed for ${name}: ${res?.error || 'no response'}`);
  }
  return total;
}

// Called when the SW alarm fires. SYNCHRONOUS SEGMENT LOOP (2026-09-21, reworked): export one SMALL
// segment (SEGMENT_ROWS rows) at a time, FULLY, then download it, then advance the watermark, then the
// next — until caught up. One segment in flight at a time means: a bounded, small buffer (no OOM), no
// concurrent stream racing the worker dispatch (the bug that flushed 0 files), and each file is complete
// + saved before the watermark moves (a crash/failure re-exports, never skips). Starving other work
// while this runs is ACCEPTABLE (user 2026-09-21: "I don't mind starving; reliable r backups have to
// work") — reliability over throughput. `r` ~46GB / SEGMENT ⇒ many small files; that is the design.
async function runScheduledRBackup() {
  if (_rBackupActive) { console.log('[offscreen] r-backup already in flight — skip'); return 'busy'; }
  // SMALL segments — `r` bodies are huge (avg ~200KB, max ~2.3MB/row), and the segment is base64'd into a
  // data: URL for the download, which caps how big it can be (btoa string-length limit). 250 rows ≈ 50MB
  // raw ≈ ~5-8MB compressed ≈ ~10MB base64 — safely encodable and a small buffer. Many small files for
  // the first full backup; that is the accepted design (reliability over throughput; user OK with it).
  const SEGMENT_ROWS = 250;
  const ymd = new Date().toISOString().slice(0, 10);
  let totalRows = 0, totalFiles = 0, seg = 0;
  // ONE DRAIN LOOP, two cursors (2026-11-04): the live watermark, and a one-off BACKFILL range for ids the forward-only
  // watermark can never reach. _meta r_backup_backfill = {"next": <exclusive start>, "to": <inclusive end>}: the r ids
  // 1,357,499-1,499,999 that the 10-30 restore put back below the watermark had no verified, offloaded backup (#55), so
  // R7 would stop at them. Same export, download, ledger and offload path; files are named r-backup-backfill-*.
  const drain = async (readW, writeW, stopAt, prefix) => {
    for (;;) {
      let fromId, maxId;
      try {
        fromId = await readW();
        const mx = await queryWorker(`SELECT MAX(id) AS m FROM r`);
        maxId = Number(mx?.rows?.[0]?.m || 0);
        if (stopAt != null) maxId = Math.min(maxId, stopAt);
      } catch (e) { console.warn('[offscreen] r-backup range query failed:', e?.message); return totalFiles ? `ok:${totalRows}:${totalFiles}files` : 'range-fail'; }
      if (!(maxId > fromId)) { break; }   // caught up

      // Export ONE segment fully into a bounded buffer, resolving on its `done` chunk.
      let segResult, startAck;
      const donePromise = new Promise((resolve, reject) => {
        _rBackupActive = { resolve, reject, fromId, rows: 0, buf: [], startedAt: Date.now(), lastChunkAt: Date.now() };
      });
      try {
        // stream:true MANDATORY (else rExportRun writes OPFS — the RED LINE). maxRows caps this segment;
        // idFrom EXCLUSIVE. The worker resolves the exact id_to (Nth row) into the ledger.
        startAck = await execWorker('rbackup:start', { mode: 'backup', idFrom: fromId, maxRows: SEGMENT_ROWS, stream: true });
      } catch (e) {
        _rBackupActive = null;
        console.warn('[offscreen] r-backup rbackup:start failed:', e?.message);
        return totalFiles ? `ok:${totalRows}:${totalFiles}files` : 'start-fail';
      }
      try {
        const STALL_MS = 5 * 60 * 1000;   // a small segment should never take this long; stall = hung
        segResult = await Promise.race([
          donePromise,
          (async () => {
            for (;;) {
              await new Promise(r => setTimeout(r, 20000));
              if (!_rBackupActive) return;
              const idle = Date.now() - (_rBackupActive.lastChunkAt || _rBackupActive.startedAt || Date.now());
              if (idle > STALL_MS) throw new Error(`segment stalled (${Math.round(idle / 1000)}s)`);
            }
          })(),
        ]);
      } catch (e) {
        _rBackupActive = null;
        console.error('[offscreen] r-backup segment failed:', e?.message);
        return totalFiles ? `ok:${totalRows}:${totalFiles}files(partial)` : 'export-fail:' + (e?.message || '').slice(0, 40);
      }
      _rBackupActive = null;
      if (segResult?.error) { console.error('[offscreen] r-backup segment export error:', segResult.error); return totalFiles ? `ok:${totalRows}:${totalFiles}files(partial)` : 'export-error'; }

      // Resolve the exact exported id_to for THIS segment from the ledger, then download the segment's
      // bytes, then advance the watermark to id_to. Order matters: watermark moves ONLY after the file is
      // saved, so a failed download re-exports this exact segment next time (never a silent gap).
      let exportedTo = null;
      try {
        const jr = await queryWorker(`SELECT id_to FROM r_retirement WHERE id=$1`, [String(startAck?.jobId)]);
        exportedTo = Number(jr?.rows?.[0]?.id_to);
        if (!Number.isFinite(exportedTo)) exportedTo = null;
      } catch {}
      const buf = segResult?.buf || [];
      if (!buf.length || exportedTo == null) {
        // Nothing to save but a range was claimed — this shouldn't happen (we checked maxId>fromId). Bail
        // rather than loop forever without progress.
        console.warn(`[offscreen] r-backup: segment produced no bytes (exportedTo=${exportedTo}) — stopping`);
        return totalFiles ? `ok:${totalRows}:${totalFiles}files` : 'no-bytes';
      }
      seg++;
      const name = `scraper-engine-r-backups/${prefix}-${ymd}-from${fromId + 1}-to${exportedTo}.jsonl.zst`;
      try {
        const bytes = await downloadSegment(buf, name);
        await writeW(exportedTo);
        totalRows += segResult?.rows || 0; totalFiles++;
        console.log(`[offscreen] r-backup seg ${seg}: saved ${name} (${segResult?.rows} rows, ${(bytes / 1e6).toFixed(1)}MB); watermark → ${exportedTo}`);
      } catch (e) {
        // Download failed — do NOT advance the watermark; this segment re-exports next firing.
        console.error('[offscreen] r-backup: download failed (watermark NOT advanced, will retry):', e?.message);
        return totalFiles ? `ok:${totalRows}:${totalFiles}files(then download-fail)` : 'download-fail:' + (e?.message || '').slice(0, 40);
      }
      // PACING (2026-09-22) — the FIRST full backup is ~1200 segments; running them back-to-back with
      // heavy base64 + multi-message + download churn destabilised Chrome (149 segments / ~10GB downloaded
      // in one burst preceded a SIGTRAP crash-loop; the ungraceful kills that followed then corrupted
      // shared_proto_db). So: (a) pause between segments to let downloads settle and Chrome breathe; and
      // (b) cap the work PER FIRING so a big backlog drains across MANY daily alarms, not one marathon.
      // A capped, paced firing keeps each alarm's footprint small; the watermark persists, so the next
      // alarm simply continues. Reliability over speed (user: don't mind starving, must be reliable).
      // BACKUP MUST KEEP UP WITH ANY CAPTURE PACE — no per-firing cap (2026-09-26, user directive after the
      // 09-26 OPFS wipe destroyed the unbacked window: "fix the incremental backup to keep up with ANY pace.
      // backing up is more important than responsiveness"). The old design CAPPED each firing (40, then 120
      // segments) "so the footprint stays bounded" — but that is exactly why the backup fell 460k rows
      // behind and the wipe lost data that was never backed up. So the cap is REMOVED: a firing now drains
      // ALL the way to r_max (the `if (!(maxId > fromId)) break` at the loop top exits when caught up), every
      // firing. A small inter-segment pause remains — NOT for responsiveness, but because the ORIGINAL
      // unpaced back-to-back burst destabilised Chrome (which cascaded into the crash-loop → launch-race →
      // wipe); a short yield lets each download settle without starving the event loop into a crash. 300ms
      // is ~3x/sec ≈ 45k rows/hr ≫ any real capture rate, so it always catches up and then holds pace, while
      // staying gentle enough not to trigger the burst crash. Starving other reads is ACCEPTED (backup >
      // responsiveness). The launch-serialization fix means a crash mid-backup no longer risks the DB.
      await new Promise(r => setTimeout(r, 300));   // gentle yield only (was 1500ms); NO per-firing cap — drain to r_max
    }
    return null;
  };
  try {
    const bfRow = await queryWorker(`SELECT value FROM _meta WHERE key='r_backup_backfill'`);
    const bf = JSON.parse(bfRow?.rows?.[0]?.value || 'null');
    if (bf && Number(bf.next) < Number(bf.to)) {
      const bfMsg = await drain(async () => Number((JSON.parse((await queryWorker(`SELECT value FROM _meta WHERE key='r_backup_backfill'`))?.rows?.[0]?.value || '{}')).next),
        async (to) => execWorker('db:exec', { sql: `UPDATE _meta SET value=$1 WHERE key='r_backup_backfill'`, params: [JSON.stringify({ next: to, to: Number(bf.to) })] }),
        Number(bf.to), 'r-backup-backfill');
      if (bfMsg) return 'backfill:' + bfMsg;
    }
  } catch (e) { console.warn('[offscreen] r-backup backfill skipped:', e?.message); }
  const liveMsg = await drain(readRBackupWatermark, writeRBackupWatermark, null, 'r-backup');
  if (liveMsg) return liveMsg;
  const msg = totalFiles ? `ok:${totalRows}:${totalFiles}files` : 'nothing-new';
  console.log(`[offscreen] r-backup done: ${totalFiles} file(s), ${totalRows} rows`);
  return msg;
}

// ONE LAUNCH AT A TIME (2026-10-19): boot() and an incoming scraper:relaunch-workers (the SW's
// ensure-worker-tabs, which fires at SW start too) both call this; overlapping runs each opened a full
// worker set, so every worker ran as two tabs. A concurrent caller now joins the run in flight.
let _autoLaunchInFlight = null;

// EVERY SW ROUND-TRIP HERE IS TIMEBOXED (2026-11-17). chrome.runtime.sendMessage has no timeout: a handler
// that never calls sendResponse leaves the await pending for good. With the one-launch-at-a-time join above,
// that single hung run then swallowed EVERY later relaunch: on dev-a 'scraper:relaunch-workers' timed out
// on all 528 ensure-worker-tabs alarms from ~14:33Z to 21:44Z, a duplicated IG worker was never reaped and,
// when the FB worker tab died at 21:35Z, nothing reopened it (fixed only by a Chrome restart). The console
// buffer had already rotated past 14:33Z, so which call hung is unknown: a timeout now NAMES the stage in
// app_log (event worker_tabs.launch_stage_timeout) and the run ends, so the next alarm starts a fresh one.
async function swRoundTrip(stage, msg, ms) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${stage}: no answer from the service worker in ${ms / 1000}s`)), ms); });
  try { return await Promise.race([chrome.runtime.sendMessage(msg), timeout]); }
  catch (e) {
    if (String(e?.message || '').includes('no answer from the service worker')) {
      console.error(`[offscreen] auto-launch: ${e.message}`);
      try { await execWorker('log:write', { lines: [{ scope: 'engine', source: 'worker-tabs', level: 'error', event: 'worker_tabs.launch_stage_timeout', msg: e.message, fields: { stage } }] }); } catch {}
    }
    throw e;
  } finally { clearTimeout(timer); }
}

function autoLaunchWorkerTabs() {
  if (!_autoLaunchInFlight) _autoLaunchInFlight = autoLaunchWorkerTabsOnce().finally(() => { _autoLaunchInFlight = null; });
  return _autoLaunchInFlight;
}

async function autoLaunchWorkerTabsOnce() {
  // Check global enabled flag — default to enabled, only skip if explicitly false.
  // Offscreen docs have no chrome.storage access, so ask the service worker.
  try {
    const d = await swRoundTrip('get-enabled', { type: 'get-enabled' }, 5000);
    if (d?.enabled === false) {
      console.log('[offscreen] collection explicitly disabled, skipping auto-launch');
      return;
    }
  } catch {}

  // BUDGET MUST FIT THE CALLER'S TIMEOUT. ensureWorkerTabsPresent() awaits
  // `scraper:relaunch-workers` with a 30s timeout (background/index.js), but this loop used to run
  // MAX_RETRIES=30 × RETRY_MS=5000 = 150 SECONDS — five times the caller's budget. Under DB
  // contention (the single SQLite connection queues 2-8s per query) the early attempts are slow, the
  // caller gives up at 30s logging "worker request 'scraper:relaunch-workers' timed out", and the
  // 2-minute ensure-worker-tabs alarm then starts ANOTHER overlapping attempt. Net effect: worker
  // tabs were NEVER launched — the collector stayed dead with autocollect ON and a healthy DB, which
  // looks from outside exactly like "autocollect is off".
  // Keep the worst case inside the caller's budget so a real failure is REPORTED, not truncated.
  const MAX_RETRIES = 4;
  const RETRY_MS = 5000;   // 4 × 5s = 20s worst case, within the caller's 30s

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      // Check per-machine worker filter (set via chrome.storage.local)
      let allowedWorkers = null;
      try {
        const stored = await swRoundTrip('get-storage allowed_workers', { type: 'get-storage', keys: ['allowed_workers'] }, 5000);
        if (stored?.allowed_workers?.length) {
          allowedWorkers = new Set(stored.allowed_workers.map(Number));
          console.log(`[offscreen] allowed_workers filter: [${[...allowedWorkers].join(',')}]`);
        }
      } catch {}

      // Collection config is app-provided (manifest-derived): each enabled app declares
      // its effort table + base URL. The engine hardcodes no yad2_collection_effort /
      // yad2.co.il. Aggregate worker efforts across all enabled apps.
      // A TIMEOUT IS NOT "NO APP" (2026-12-01). The config loads every enabled app's manifest and collector from the
      // git store, so with P2P ingests holding the DB it took >10 s; the timeout was then read as an empty app list
      // and the launch returned without retrying. The 2-min ensure alarm repeated the same, so an Instagram worker tab
      // that lost its marker in a Chrome restart was never relaunched. Wait longer, and let a timeout throw into the
      // retry loop below.
      const cfg = await swRoundTrip('scraper:collection-config', { type: 'scraper:collection-config' }, 25000);
      let apps = cfg?.apps || [];
      // BREAK-GLASS app_block (see background/index.js): never OPEN a tab for a blocked app. The
      // registration-side filter alone is not enough — without this the engine still navigates to a
      // browser-killing page (WhatsApp) and dies before the extension can be reached to disable it.
      try {
        const b = await swRoundTrip('get-storage app_block', { type: 'get-storage', keys: ['app_block'] }, 5000);
        const blocked = b?.app_block;
        if (Array.isArray(blocked) && blocked.length) {
          const before = apps.length;
          apps = apps.filter(a => !blocked.includes(a.slug));
          if (apps.length !== before) console.warn(`[offscreen] app_block active — not launching tabs for: ${blocked.join(', ')}`);
        }
      } catch {}
      if (apps.length === 0) { console.log('[offscreen] no enabled app declares collection config — skipping auto-launch'); return; }

      const workers = [];

      // HONOUR BOT-WALL COOLDOWNS (2026-10-06). When a site walls us the SW closes that app's tabs and
      // arms bot_wall_cooldown:<marker> (durable in _meta). The SW's watchdog respects it, but this
      // launch path did not: a Chrome restart mid-cooldown reopened yad2 straight into the wall 2 min
      // after it closed. Skip a cooling app here; the watchdog relaunches it when the cooldown ends.
      const coolingMarkers = new Set();
      try {
        const cr = await queryWorker(`SELECT key, value FROM _meta WHERE key LIKE 'bot_wall_cooldown:%'`);
        for (const row of (cr.rows || [])) if (Number(row.value) > Date.now()) coolingMarkers.add(String(row.key).slice('bot_wall_cooldown:'.length));
      } catch {}

      for (const app of apps) {
        const appMarker = app.selfDrive ? (app.workerHash || '_w') : '_w';
        if (coolingMarkers.has(appMarker)) { console.warn(`[offscreen] ${app.slug}: bot-wall cooldown active on ${appMarker} — not launching its tabs yet`); continue; }
        // ---- SELF-DRIVE apps (facebook): open N worker tabs; each collector navigates ITSELF
        // through the work queue. Only when this app's autocollection flag is on. ----
        if (app.selfDrive) {
          if (!app.baseUrl) continue;
          // Gate on the app's autocollect _meta flag (default OFF — don't open a tab the user
          // hasn't opted into). Absent key → treat as off.
          if (app.autocollectKey) {
            const f = await queryWorker(`SELECT value FROM _meta WHERE key = $1`, [app.autocollectKey]);
            if (f.rows?.[0]?.value !== '1') { console.log(`[offscreen] ${app.slug}: autocollection off — no worker tab`); continue; }
          }
          // Worker-tab count is user-configurable via the app's workerCountKey _meta flag
          // (default 1). Each tab is an independent self-driving collector; N = parallelism.
          let count = 1;
          if (app.workerCountKey) {
            try {
              const c = await queryWorker(`SELECT value FROM _meta WHERE key = $1`, [app.workerCountKey]);
              const n = parseInt(c.rows?.[0]?.value, 10);
              if (Number.isFinite(n) && n >= 1) count = Math.min(n, 12);   // clamp 1..12
            } catch {}
          }
          const marker = app.workerHash || '_w';
          for (let i = 0; i < count; i++) {
            // Distinct hash marker + worker identity per tab so dedup reuses (not duplicates) each.
            const hash = `#${marker}=1&_wi=${i}`;
            workers.push({ url: app.baseUrl + '/' + hash, worker: `self:${app.slug}:${i}` });
          }
          continue;
        }

        // ---- EFFORT-TABLE apps (yad2): one worker tab per enabled effort worker. ----
        if (!app.effortTable || !app.baseUrl) continue;
        const result = await queryWorker(
          `SELECT worker, MIN(path_prefix) AS path_prefix
           FROM "${app.effortTable}"
           WHERE enabled = true AND worker > 0
           GROUP BY worker ORDER BY worker`
        );
        if (result.error) { console.warn(`[offscreen] effort query failed for ${app.slug}: ${result.error}`); continue; }
        let rows = result.rows || [];
        if (allowedWorkers) rows = rows.filter(r => allowedWorkers.has(Number(r.worker)));
        for (const r of rows) workers.push({ url: app.baseUrl + r.path_prefix + '#_w=' + r.worker, worker: r.worker });
      }

      if (workers.length === 0) { console.log('[offscreen] no worker tabs to launch (no efforts / autocollection off)'); return; }

      // Ask the service worker to launch/reuse tabs (it has chrome.tabs access)
      const result2 = await swRoundTrip('launch-worker-tabs', { type: 'launch-worker-tabs', workers }, 20000);
      console.log(`[offscreen] auto-launch: ${result2?.launched || 0} new, ${result2?.reused || 0} reused`);
      return;
    } catch (err) {
      console.log(`[offscreen] auto-launch attempt ${attempt + 1}/${MAX_RETRIES}: ${err.message}`);
      await new Promise(r => setTimeout(r, RETRY_MS));
    }
  }
  console.warn('[offscreen] gave up auto-launching worker tabs');
}

// Collection is launched by boot() (bottom of file) AFTER P2P seeding, so
// seed-create runs on an idle SQLite worker instead of racing collection.

// ---- P2P Node ----
// Lazy-loaded: heavy deps (WebTorrent, Trystero) are imported only once.
// The P2P node runs in this offscreen document so it persists across dashboard
// navigations and survives extension restarts.

let _p2pModule = null;
let _p2pReady = false;

// Placeholder until P2P is loaded — returns error for early messages
async function _p2pHandleMessage(msg) {
  if (!_p2pModule) {
    if (msg.type === 'p2p:get-state') {
      return { active: false, selfId: '', localCatalog: null, peers: {}, seeding: [], downloads: [], log: [] };
    }
    // The lean view the dashboards poll every minute: same "not up yet" answer, not an error (every Chrome
    // restart logged a UI error from the FB dashboard's poll landing before P2P loaded, 2026-10-31).
    if (msg.type === 'p2p:peers') return { active: false, displayName: null, peers: {}, downloads: [] };
    return { error: 'P2P not yet initialized' };
  }
  return _p2pModule.handleMessage(msg);
}

async function initP2P() {
  const MAX_RETRIES = 30;
  const RETRY_MS = 5000;

  // Wait for SQLite to be ready by attempting a simple query
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      const result = await queryWorker('SELECT 1 AS ready');
      if (result.error) throw new Error(result.error);
      break;
    } catch (err) {
      console.log(`[offscreen] P2P init: waiting for SQLite (attempt ${attempt + 1}/${MAX_RETRIES}): ${err.message}`);
      await new Promise(r => setTimeout(r, RETRY_MS));
    }
  }

  // Remote UI channel (dials out to a relay; off unless _meta remote_ui_url + remote_ui_token are set).
  // Started BEFORE P2P: p2p init awaits seeding hundreds of MB of torrents (minutes), and the remote
  // dashboard must not depend on — or wait for — P2P (observed: never attached after a restart).
  import('./remote-ui.js').then((rui) => rui.init(queryWorker))
    .catch((err) => console.error('[offscreen] remote-ui init failed:', err));

  try {
    _p2pModule = await import('./p2p-node.js');
    await _p2pModule.init(queryWorker, execWorker, queryWorkerLow);
    _p2pReady = true;
    console.log('[offscreen] P2P node initialized');
  } catch (err) {
    console.error('[offscreen] P2P init failed:', err);
  }

  // Engine-level HTTPS push-sync (PostgREST). Give the pusher DB access; it fetches in the offscreen.
  try {
    const sync = await import('./sync-push.js');
    sync.init(queryWorker, execWorker);
    console.log('[offscreen] sync-push initialized');
  } catch (err) {
    console.error('[offscreen] sync-push init failed:', err);
  }


  // Engine per-app BACKGROUND COMPUTE framework. Runs incremental WASM inference jobs (face detect/
  // embed/cluster …) defined per-app in manifest.compute, inside a hidden sandbox iframe this module
  // hosts (the offscreen CSP can't eval ORT; the sandbox can). Give it DB access; a SW `compute`
  // alarm drives runComputeTick().
  try {
    const compute = await import('./compute-worker.js');
    compute.init(queryWorker, execWorker);
    console.log('[offscreen] compute-worker initialized');
  } catch (err) {
    console.error('[offscreen] compute-worker init failed:', err);
  }
}

// First-boot bootstrap: a downloaded consumer zip carries dist/bootstrap.json produced by
// the GENERATING peer (downloadExtensionZip). It pre-seeds a peer-wide auto-pull whitelist
// row keyed by the generator's stable displayName, so this fresh install auto-pulls + enables
// all of that peer's enabled apps on first P2P connect (via maybeAutoPullMerge's peer-wide
// path). Applied exactly ONCE (guarded by _meta 'bootstrap_applied'); a re-download/reinstall
// on an already-bootstrapped DB is a no-op. Runs BEFORE initP2P so the row exists when the
// first catalog arrives.
function ap0Label(cfg) { return cfg?.autoPullPeer?.peer_label || null; }

async function applyBootstrapConfig() {
  let cfg;
  try {
    const resp = await fetch(chrome.runtime.getURL('bootstrap.json'));
    if (!resp.ok) return;                         // no bootstrap file in this package — normal
    cfg = await resp.json();
  } catch { return; }                             // absent/unreadable — nothing to do
  // LOG MASTER SECRET first — BEFORE the autoPullPeer guard below returns.
  // A zip may legitimately carry a log secret without an auto-pull peer, and the early return would
  // otherwise silently discard it, leaving the install unable to decrypt any shared logs.
  //
  // A ZIP-PROVISIONED SECRET ALSO TURNS SHARING ON. A consumer built from a distribution zip is
  // meant to be diagnosable by whoever built it — that is the entire point of baking the secret in.
  // Adopting the key but leaving log_share_enabled=0 would produce an install that HOLDS the key and
  // still refuses every request, so the producer could never read its logs. The consent is expressed
  // by choosing to install that zip.
  //
  // INDEFINITE BY CONSTRUCTION: nothing here writes an expiry, and nothing re-runs this to revoke.
  // The one-time `bootstrap_applied` guard below means we never re-assert it either, so a consumer
  // that turns sharing OFF stays off — a manual disable is permanent until the user re-enables it.
  // V2 (#308/6): a zip carries the log READERS' public keys, not a secret. Adopt them once (when this install has
  // none yet) and turn sharing on, same consent model as before. Nothing secret is adopted, and the consumer's
  // own signing key is generated locally on its first export.
  if (Array.isArray(cfg?.logShare?.readers) && cfg.logShare.readers.length) {
    try {
      const already = await execWorker('db:query', { sql: `SELECT value FROM _meta WHERE key='log_readers'`, params: [] });
      if (!already?.rows?.[0]?.value) {
        await execWorker('log:readers-set', { readers: cfg.logShare.readers });
        await execWorker('log:share-set', { enabled: true });
        console.log(`[offscreen] adopted ${cfg.logShare.readers.length} log reader key(s) from bootstrap.json and ENABLED log sharing`);
      }
    } catch (e) { console.warn('[offscreen] log readers bootstrap failed:', e.message); }
  }
  // LEGACY v1 zips (built before #308/6) still carry a shared secret; kept so those installs keep working until
  // they are rebuilt, then retired with the secret.
  if (cfg?.logShare?.secret) {
    try {
      const already = await execWorker('db:query', {
        sql: `SELECT value FROM _meta WHERE key='log_master_secret'`, params: [],
      });
      if (!already?.rows?.[0]?.value) {
        await execWorker('log:import-secret', { secret: cfg.logShare.secret, version: cfg.logShare.version || 1 });
        // Enable sharing ONLY on the first adoption (guarded by the absence of a secret above), so a
        // later manual disable is never stomped by a subsequent boot.
        await execWorker('log:share-set', { enabled: true });
        console.log('[offscreen] adopted log master secret from bootstrap.json and ENABLED log sharing');
      }
    } catch (e) { console.warn('[offscreen] log secret bootstrap failed:', e.message); }
  }

  // TRUST GROUP SECRETS — merged on EVERY boot, additively (a label already present is kept as-is; nothing
  // is ever removed), so a zip-provisioned install rejoins its trust groups even after an OPFS wipe.
  if (Array.isArray(cfg?.trustSecrets) && cfg.trustSecrets.length) {
    try {
      const r = await execWorker('db:query', { sql: `SELECT value FROM _meta WHERE key='p2p_trust_secrets'`, params: [] });
      let have = []; try { have = JSON.parse(r?.rows?.[0]?.value || '[]'); } catch {}
      if (!Array.isArray(have)) have = [];
      const labels = new Set(have.map(t => t?.label));
      const add = cfg.trustSecrets.filter(t => t?.label && typeof t.secret === 'string' && t.secret.length >= 8 && !labels.has(t.label));
      if (add.length) {
        await execWorker('db:exec', {
          sql: `INSERT INTO _meta (key, value) VALUES ('p2p_trust_secrets', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
          params: [JSON.stringify([...have, ...add.map(t => ({ label: String(t.label).slice(0, 40), secret: t.secret }))])],
        });
        console.log(`[offscreen] bootstrap.json: added ${add.length} trust group(s): ${add.map(t => t.label).join(', ')}`);
      }
    } catch (e) { console.warn('[offscreen] trust secret bootstrap failed:', e.message); }
  }

  // ZIP GROUP (#37 pyramid): the secret this zip shares with the install that built it. Stored as a CHILD entry
  // (src/shared/zip-groups.js): we trust that parent for code + data of the zip's apps and share our data up to it.
  // Additive on every boot like the trust secrets, so a wiped consumer rejoins its parent; removing it (Apps page)
  // and keeping it removed needs the bootstrap file gone too (a re-provisioned zip).
  if (cfg?.zipGroup?.zipId && typeof cfg.zipGroup.secret === 'string' && cfg.zipGroup.secret.length >= 16) {
    try {
      const r = await execWorker('db:query', { sql: `SELECT value FROM _meta WHERE key='p2p_trust_secrets'`, params: [] });
      let have = []; try { have = JSON.parse(r?.rows?.[0]?.value || '[]'); } catch {}
      if (!Array.isArray(have)) have = [];
      const zg = cfg.zipGroup;
      const label = 'zip:' + String(zg.zipId).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32);
      const revoked = (await execWorker('db:query', { sql: `SELECT value FROM _meta WHERE key = ?`, params: ['p2p_zip_revoked:' + label.slice(4)] }))?.rows?.[0]?.value;
      if (!revoked && !have.some((t) => t?.label === label)) {
        have.push({ label, secret: zg.secret, kind: 'zip', zipId: label.slice(4), role: 'child', apps: Array.isArray(zg.apps) ? zg.apps : [],
          tables: zg.tables || null, parentName: zg.parentName || ap0Label(cfg), createdAt: new Date().toISOString() });
        await execWorker('db:exec', {
          sql: `INSERT INTO _meta (key, value) VALUES ('p2p_trust_secrets', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
          params: [JSON.stringify(have)],
        });
        console.log(`[offscreen] bootstrap.json: joined zip group ${label} (parent ${zg.parentName || ap0Label(cfg)})`);
      }
    } catch (e) { console.warn('[offscreen] zip group bootstrap failed:', e.message); }
  }

  const ap = cfg?.autoPullPeer;
  if (!ap?.peer_label) return;                    // malformed — ignore quietly
  try {
    const guard = await execWorker('db:query', {
      sql: `SELECT value FROM _meta WHERE key='bootstrap_applied'`, params: [],
    });
    if (guard?.rows?.[0]?.value) return;          // already applied once
    // peer_id is unknown until we actually see the peer; match is by peer_label (stable
    // displayName). Use a synthetic peer_id so the (peer_id, slug) PK is satisfied.
    // EXTRA PRODUCERS (board #43): a zip may name more peers to pull from (extraPullPeers), e.g. one with a public IP
    // for a recipient behind a NAT with no relay. Each gets the same peer-wide row and the same deny rows.
    const producers = [ap, ...(Array.isArray(cfg.extraPullPeers) ? cfg.extraPullPeers : [])]
      .filter(p => p && typeof p.peer_label === 'string' && p.peer_label);
    for (const p of producers) {
      await execWorker('db:exec', {
        sql: `INSERT INTO p2p_auto_pull (peer_id, slug, enabled, peer_label)
              VALUES ($1, $2, 1, $3)
              ON CONFLICT (peer_id, slug) DO UPDATE SET enabled=1, peer_label=excluded.peer_label`,
        params: [`bootstrap:${p.peer_label}`, p.slug || '*', p.peer_label],
      });
      // A SCOPED zip (synthBootstrap scope.apps) lists the producer's OTHER apps here: a disabled
      // (peer, slug) row beats the peer-wide '*' row (shouldAutoPull: most-specific wins), so those
      // apps are never installed.
      for (const slug of (Array.isArray(cfg.autoPullDeny) ? cfg.autoPullDeny : [])) {
        if (typeof slug !== 'string' || !slug || slug === '*') continue;
        await execWorker('db:exec', {
          sql: `INSERT INTO p2p_auto_pull (peer_id, slug, enabled, peer_label)
                VALUES (?, ?, 0, ?)
                ON CONFLICT (peer_id, slug) DO UPDATE SET enabled=0, peer_label=excluded.peer_label`,
          params: [`bootstrap:${p.peer_label}`, slug, p.peer_label],
        });
      }
    }
    // DEFAULT VIEWS (board #44): bootstrap.view = {<slug>: {label, pages:[urls]}} → _meta 'view_default:<slug>', written
    // ONCE (ON CONFLICT DO NOTHING) inside this applied-once block, so a later zip or boot never overwrites what the
    // user has. The app reads it; the list is the zip's data, never the app's.
    if (cfg.view && typeof cfg.view === 'object') {
      for (const [slug, v] of Object.entries(cfg.view)) {
        if (!/^[a-z0-9_-]{1,40}$/i.test(slug) || !v || !Array.isArray(v.pages)) continue;
        const pages = v.pages.filter(u => typeof u === 'string' && /^https?:\/\//.test(u)).slice(0, 500);
        if (!pages.length) continue;
        await execWorker('db:exec', {
          sql: `INSERT INTO _meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING`,
          params: ['view_default:' + slug, JSON.stringify({ label: String(v.label || '').slice(0, 60) || `${pages.length} pages`, pages })],
        });
      }
    }
    // A scoped consumer takes ONLY its producer's listed apps: turn off the generic store-only auto-install
    // from ANY peer (maybeAutoInstall), which would otherwise still drop other apps' code onto it.
    if (cfg.scope) {
      // The scope itself, for p2p-node (loadConsumerScope): it limits apps and tables from EVERY peer, including
      // peers met through the zip's trust group, not only the producer the deny rows above are keyed to.
      const scopeApps = Array.isArray(cfg.scope.apps) ? cfg.scope.apps.filter(x => typeof x === 'string' && x) : null;
      const scopeTables = Array.isArray(cfg.scope.tables) ? cfg.scope.tables.filter(x => typeof x === 'string' && x) : null;
      if (scopeApps || scopeTables) {
        await execWorker('db:exec', {
          sql: `INSERT INTO _meta (key, value) VALUES ('p2p_consumer_scope', ?)
                ON CONFLICT (key) DO UPDATE SET value=excluded.value`,
          params: [JSON.stringify({ apps: scopeApps, tables: scopeTables })],
        });
      }
      await execWorker('db:exec', {
        sql: `INSERT INTO _meta (key, value) VALUES ('p2p_auto_install', '{"enabled":false}')
              ON CONFLICT (key) DO UPDATE SET value=excluded.value`,
        params: [],
      });
      // A scoped consumer browses its producer's data and collects nothing (unless the scope says collect:true).
      // Instantiating an app must then skip the app's seed config (config/*.sql: capture targets, search
      // queries, effort rows). #41 (dev-c, 2026-10-21): facebook arrived with two ENABLED collecting targets.
      await execWorker('db:exec', {
        sql: `INSERT INTO _meta (key, value) VALUES ('consumer_collect', ?)
              ON CONFLICT (key) DO UPDATE SET value=excluded.value`,
        params: [cfg.scope.collect === true ? '1' : '0'],
      });
    }
    // Pre-seed p2p_auto_download so we pull the peer's DATA (full rows), not just app code.
    // The generator lists every table it seeds with flavors:['ids','data']; without this the
    // per-table default is ids-only and the fresh install never gets the actual data. Merge
    // into any existing config (there is none on a fresh DB, but be safe).
    const dl = cfg.autoDownload;
    if (dl && typeof dl === 'object' && Object.keys(dl).length) {
      let existing = {};
      try {
        const r = await execWorker('db:query', { sql: `SELECT value FROM _meta WHERE key='p2p_auto_download'`, params: [] });
        if (r?.rows?.[0]?.value) existing = JSON.parse(r.rows[0].value) || {};
      } catch {}
      const merged = { ...existing };
      for (const [tbl, opts] of Object.entries(dl)) merged[tbl] = { ...(existing[tbl] || {}), ...opts };
      await execWorker('db:exec', {
        sql: `INSERT INTO _meta (key, value) VALUES ('p2p_auto_download', $1)
              ON CONFLICT (key) DO UPDATE SET value=excluded.value`,
        params: [JSON.stringify(merged)],
      });
    }
    await execWorker('db:exec', {
      sql: `INSERT INTO _meta (key, value) VALUES ('bootstrap_applied', $1)
            ON CONFLICT (key) DO UPDATE SET value=excluded.value`,
      params: [String(cfg.generatedAt || 1)],
    });
    // BOOTSTRAP-ONLY AUTO-ENABLE WINDOW. Auto-enabling an app (running peer code + starting
    // collection) is a LOCAL-USER-ONLY action EXCEPT for the one legitimate case: a FRESH instance
    // coming up from its full-trust producer (this consumer zip), which should start already running
    // the producer's apps. We mark that window with p2p_bootstrap_pending=1 here; the P2P catalog
    // path auto-enables ONLY while this flag is set, and clears it after the first successful
    // bootstrap sync. After that, NO peer sync can ever auto-enable an app (previously ANY peer-wide-
    // trusted peer could, which silently enabled yad2 on an established instance).
    await execWorker('db:exec', {
      sql: `INSERT INTO _meta (key, value) VALUES ('p2p_bootstrap_pending', '1')
            ON CONFLICT (key) DO UPDATE SET value='1'`,
      params: [],
    });
    console.log(`[offscreen] bootstrap applied: auto-pull peer '${ap.peer_label}' (slug=${ap.slug || '*'}${cfg.autoPullDeny?.length ? `, except ${cfg.autoPullDeny.join(',')}` : ''}), auto-download ${Object.keys(dl || {}).length} table(s); bootstrap auto-enable window OPEN`);
  } catch (err) {
    console.error('[offscreen] applyBootstrapConfig failed:', err);
  }
}

// SCOPED CONSUMERS BOOTSTRAPPED BEFORE _meta.p2p_consumer_scope EXISTED (agent-b #2531, 2026-11-14): their bootstrap
// ran once, before the scope was stored, so p2p-node finds no scope and they keep taking everything from trust-group
// peers. Derive it once from what that bootstrap did leave: only a scoped bootstrap writes _meta.consumer_collect, and
// it wrote autoDownload entries (enabled:false for every producer table outside the scope) and enabled the in-scope
// apps. So: tables = p2p_auto_download entries not marked enabled:false; apps = the enabled apps. Stored with
// derived:true. Runs once: with the key present this is a single _meta read.
async function deriveLegacyConsumerScope() {
  const meta = async (k) => (await execWorker('db:query', { sql: `SELECT value FROM _meta WHERE key = ?`, params: [k] }))?.rows?.[0]?.value ?? null;
  if (await meta('p2p_consumer_scope')) return;
  if ((await meta('bootstrap_applied')) == null || (await meta('consumer_collect')) == null) return;   // not a scoped consumer
  let dl = {};
  try { dl = JSON.parse((await meta('p2p_auto_download')) || '{}') || {}; } catch {}
  const tables = Object.entries(dl).filter(([, o]) => o && o.enabled !== false).map(([t]) => t);
  const r = await execWorker('db:query', { sql: `SELECT id FROM scraper WHERE id <> 'engine' AND enabled = 1`, params: [] });
  const apps = (r?.rows || []).map(x => x.id);
  if (!apps.length && !tables.length) return;
  await execWorker('db:exec', {
    sql: `INSERT INTO _meta (key, value) VALUES ('p2p_consumer_scope', ?) ON CONFLICT (key) DO NOTHING`,
    params: [JSON.stringify({ apps: apps.length ? apps : null, tables: tables.length ? tables : null, derived: true })],
  });
  console.log(`[offscreen] scoped consumer from before p2p_consumer_scope: derived scope apps=[${apps}] tables=[${tables}]`);
}

// Sequenced boot — eliminates the seed-create vs. collection race:
//   1. initP2P() waits for the DB, connects, and creates+activates all seeds
//      while the worker is still idle (seed-create is ~ms on an idle worker).
//   2. THEN start collection, which is what saturates the single worker.
// The P2P step is bounded so a network hang in startP2P can't block collection
// from ever starting.
async function boot() {
  try {
    const ok = await _persistP;
    await queryWorker(`INSERT INTO _meta (key, value) VALUES ('storage_persisted', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [ok ? '1' : '0']);
  } catch {}
  try { await applyBootstrapConfig(); } catch {}   // seed auto-pull whitelist before P2P connects
  try { await deriveLegacyConsumerScope(); } catch {}
  try {
    await Promise.race([
      initP2P(),
      new Promise(r => setTimeout(r, 60000)),
    ]);
  } catch (err) {
    console.error('[offscreen] P2P init error; starting collection anyway:', err);
  }
  await autoLaunchWorkerTabs();
}
setTimeout(boot, 10000);
