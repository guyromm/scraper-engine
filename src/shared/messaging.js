// Message protocol between extension contexts.
// All DB operations route through the offscreen document to the SQLite worker.

// Message types
export const MSG = {
  // DB operations (any context → offscreen → worker)
  DB_QUERY:      'db:query',       // { sql, params } → { rows, columns }
  DB_EXEC:       'db:exec',        // { sql, params } → { changes }
  DB_EXEC_BATCH: 'db:exec-batch',  // { statements: [{sql, params}] } → { results }
  DB_RESULT:     'db:result',      // response from worker

  // Capture (background → offscreen for DB insert)
  CAPTURE:       'capture',        // { url, method, req_h, resp_h, s, v, page_url, tab_id, browser_ip }

  // Logs (worker → any requesting context)
  GET_LOGS:      'get-logs',       // {} → { entries }

  // Scheduler
  GET_STATUS:    'get-status',     // {} → { jobs, dbSize, ... }

  // Dump/restore (dashboard → worker, returns binary ArrayBuffer)
  DB_DUMP:       'db:dump',        // {} → { _binary, dump: ArrayBuffer }
  DB_RESTORE:    'db:restore',     // { dump: ArrayBuffer } → { ok: true }

  // Snapshot transfer (dashboard → worker)
  SNAP_DUMP:     'snap:dump',      // { tables, timeRange? } → { ready, files }
  SNAP_ANALYZE:  'snap:analyze',   // { table } → { summary }
  SNAP_INGEST:   'snap:ingest',    // { table, opts } → { inserted, skipped, total }
  SNAP_CATALOG:  'snap:catalog',   // {} → { tables: [{name, rows, minSeen, maxSeen}] }
  SNAP_DUMP_PREVIEW:   'snap:dump-preview',   // { tables, timeRange? } → { table: { count, minTs, maxTs, idsFile, dataFile } }
  SNAP_DUMP_HISTOGRAM: 'snap:dump-histogram', // { table, timeRange?, mode, buckets? } → { histRange, hist, ... }

  // Seed management (dashboard → worker)
  SNAP_SEED_CREATE:    'snap:seed-create',    // { table, flavor, timeFrom?, timeTo?, rangeLo?, rangeHi?, closed? } → { id, rowCount }
  SNAP_SEED_DELETE:    'snap:seed-delete',    // { seedId } → { ok }  (hard delete)
  SNAP_SEED_RETIRE:    'snap:seed-retire',    // { seedId } → { ok }  (keep row + counters)
  SNAP_SEED_LIST:      'snap:seed-list',      // {} → { seeds: [...] }  (live only)
  SNAP_SEED_GET:       'snap:seed-get',       // { seedId } → seed row
  SNAP_SEED_UPDATE_META: 'snap:seed-update-meta', // { seedId, infohash, byteSize, rowCount? } → { ok }
  SNAP_SEED_SET_RANGE: 'snap:seed-set-range',   // { seedId, rangeLo?, closed } → { ok }  (adopt / close a range seed)
  SNAP_SEED_HISTOGRAM: 'snap:seed-histogram', // { seedId, buckets? } → { buckets, seedTotal, localTotal }

  // P2P operations (dashboard → offscreen via service worker)
  P2P_GET_STATE:       'p2p:get-state',       // {} → state snapshot
  P2P_CONNECT:         'p2p:connect',          // {} → { ok }
  P2P_DISCONNECT:      'p2p:disconnect',       // {} → { ok }
  P2P_ACTIVATE_SEED:   'p2p:activate-seed',    // { seedId } → { ok }
  P2P_DEACTIVATE_SEED: 'p2p:deactivate-seed',  // { seedId } → { ok }
  P2P_DOWNLOAD:        'p2p:download',         // { peerId, peerSeed } → { name, size }
  P2P_CANCEL_DOWNLOAD: 'p2p:cancel-download',  // { dlKey } → { ok }
  P2P_REFRESH_CATALOG: 'p2p:refresh-catalog',  // {} → { ok }
  P2P_SET_DISPLAY_NAME: 'p2p:set-display-name', // { name } → { ok, displayName }
  P2P_SET_PEER_LABEL:  'p2p:set-peer-label',   // { peerId, label } → { ok }
  P2P_BOOST_DOWNLOAD:  'p2p:boost-download',   // { dlKey } → { ok }
  P2P_SET_AUTO_RESEED: 'p2p:set-auto-reseed',  // { enabled?, minRows?, minIntervalMs? } → { ok }
  P2P_SET_AUTO_DOWNLOAD: 'p2p:set-auto-download', // { config: { [table]: { enabled, flavors, minDiffRows, minIntervalMs } } } → { ok }
  P2P_GET_AUTO_DOWNLOAD: 'p2p:get-auto-download', // {} → { config }

  // Tab management (content → background)
  OPEN_TAB:      'open-tab',       // { url, closeAfterMs }
  LAUNCH_WORKER_TABS: 'launch-worker-tabs', // { workers: [{url, worker}] } → { launched, reused }

  // Badge (content → background)
  BADGE:         'badge',          // { text, color? }
};

// Send a message to the background/service worker and await response.
export function sendMessage(msg) {
  return chrome.runtime.sendMessage(msg);
}

// Ensure the offscreen document exists (Chrome only).
// Firefox uses a persistent background page instead.
let _offscreenCreating = null;
export async function ensureOffscreen() {
  if (typeof chrome.offscreen === 'undefined') return; // Firefox

  const existing = await chrome.offscreen.hasDocument?.();
  if (existing) return;

  if (_offscreenCreating) {
    await _offscreenCreating;
    return;
  }

  _offscreenCreating = chrome.offscreen.createDocument({
    url: 'src/offscreen/offscreen.html',
    reasons: ['WORKERS'],
    justification: 'SQLite WASM database requires a dedicated Web Worker',
  });

  await _offscreenCreating;
  _offscreenCreating = null;
}
