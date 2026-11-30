// P2P RPC client for the dashboard.
//
// The actual P2P engine (Trystero + WebTorrent) runs in the offscreen document.
// This module provides a thin API that sends commands via chrome.runtime and
// listens for state broadcasts from the offscreen P2P node.
//
// State updates arrive as 'p2p:state' messages from the offscreen document.
// The dashboard subscribes via onStateChange() and re-renders when state changes.

import { MSG, ensureOffscreen } from '../../shared/messaging.js';

// ---- State ----

let _currentState = {
  active: false,
  selfId: '',
  displayName: '',
  localCatalog: null,
  peers: {},     // peerId → catalog
  seeding: [],   // seedId[]
  downloads: [], // { dlKey, downloaded, total, progress, ... }[]
  log: [],       // string[]
};

let _onStateChange = null;

// ---- State listener ----

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type !== 'p2p:state') return;
  _currentState = msg.state?.slim ? withKnownHistograms(msg.state, _currentState) : msg.state;
  if (_onStateChange) _onStateChange(_currentState);
});

// A SLIM state (#351) leaves each analysis result's file histograms out (fileHistOmitted). Keep the ones we already
// hold for an unchanged result (same analyzedAt); a view that needs a new one asks fetchAnalysis(dlKey) for it alone.
function withKnownHistograms(next, prev) {
  const merge = (now, before) => {
    for (const [k, r] of Object.entries(now || {})) {
      const old = before?.[k];
      for (const [t, ts] of Object.entries(r?.stats?.tables || {})) {
        if (!ts?.fileHistOmitted) continue;
        const had = old && old.analyzedAt === r.analyzedAt ? old.stats?.tables?.[t]?.fileHist : null;
        if (had) { ts.fileHist = had; delete ts.fileHistOmitted; }
      }
    }
  };
  merge(next.peerSeedResults, prev?.peerSeedResults);
  merge(next.peerSeedResultsByTF, prev?.peerSeedResultsByTF);
  return next;
}

/** One analysis result in full (with its histograms), by dlKey (#351). */
export async function fetchAnalysis(dlKey) {
  if (!dlKey) return null;
  const r = await send({ type: 'p2p:get-analysis', dlKey });
  return r?.error ? null : r;
}

/** Closed ranges the download queue is leaving out now, with reason and since (#617, #431 step 2b). */
export async function fetchRangeWaits() {
  const r = await send({ type: 'p2p:range-waits' });
  return r?.waits ? r : { now: Date.now(), minMs: 0, waits: [] };
}

// ---- RPC helpers ----

async function send(msg) {
  await ensureOffscreen();
  const result = await chrome.runtime.sendMessage(msg);
  if (result?.error) throw new Error(result.error);
  return result;
}

// ---- Public API ----

/**
 * Subscribe to P2P state changes. Returns the current state immediately.
 */
export function onStateChange(callback) {
  _onStateChange = callback;
  // Fetch current state from the offscreen P2P node
  send({ type: MSG.P2P_GET_STATE }).then(state => {
    _currentState = state;
    callback(state);
  }).catch(() => {});
  return _currentState;
}

/**
 * Unsubscribe from state changes.
 */
export function offStateChange() {
  _onStateChange = null;
}

/**
 * Get current state snapshot (synchronous, may be stale).
 */
export function getState() {
  return _currentState;
}

/**
 * Connect to the P2P network.
 */
export async function connect() {
  return send({ type: MSG.P2P_CONNECT });
}

/**
 * Disconnect from the P2P network.
 */
export async function disconnect() {
  return send({ type: MSG.P2P_DISCONNECT });
}

/**
 * Activate a seed (start serving torrent).
 */
export async function activateSeed(seedId) {
  return send({ type: MSG.P2P_ACTIVATE_SEED, seedId });
}

/**
 * Deactivate a seed (stop serving torrent).
 */
export async function deactivateSeed(seedId) {
  return send({ type: MSG.P2P_DEACTIVATE_SEED, seedId });
}

/**
 * Start downloading from a peer's seed (fire-and-forget).
 * Returns immediately with { ok, dlKey }. Listen for 'p2p:download-done'
 * messages to detect completion.
 */
export async function downloadFromSeed(peerId, peerSeed) {
  return send({ type: MSG.P2P_DOWNLOAD, peerId, peerSeed });
}

/** Subscribe to download completion events */
let _onDlDone = null;
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type !== 'p2p:download-done') return;
  if (_onDlDone) _onDlDone(msg);
});
export function onDownloadDone(cb) { _onDlDone = cb; }
export function offDownloadDone() { _onDlDone = null; }

/**
 * Cancel an active download.
 */
export async function cancelDownload(dlKey) {
  return send({ type: MSG.P2P_CANCEL_DOWNLOAD, dlKey });
}

/**
 * Refresh local catalog and re-broadcast to peers.
 */
export async function refreshCatalog() {
  return send({ type: MSG.P2P_REFRESH_CATALOG });
}

/**
 * Set the persistent display name shown to peers.
 */
export async function setDisplayName(name) {
  return send({ type: MSG.P2P_SET_DISPLAY_NAME, name });
}

/**
 * Set a user-defined label for a remote peer (saved in p2p_peer_names table).
 * Pass empty string or null to remove the label.
 */
export async function setPeerLabel(peerId, label) {
  return send({ type: MSG.P2P_SET_PEER_LABEL, peerId, label });
}

/**
 * Boost a pending download to the front of the queue.
 */
export async function boostDownload(dlKey) {
  return send({ type: MSG.P2P_BOOST_DOWNLOAD, dlKey });
}

/**
 * Update auto-reseed configuration.
 */
export async function setAutoReseed(opts) {
  return send({ type: MSG.P2P_SET_AUTO_RESEED, ...opts });
}

/**
 * Update auto-download configuration.
 * @param {Object} config - { [tableName]: { enabled, flavors, minDiffRows, minIntervalMs } }
 *   Pass a partial config to merge — only specified tables are updated.
 */
export async function setAutoDownload(config) {
  return send({ type: MSG.P2P_SET_AUTO_DOWNLOAD, config });
}

// ---- Apps / scraper git-seeds (the Apps screen) ----

/** Installed local scrapers + auto-install policy. */
export async function getScrapers() {
  return send({ type: 'p2p:get-scrapers' });
}

/** Persisted peer git-seeds (offline-visible). { peerScrapers: [...] } */
export async function getPeerScrapers() {
  return send({ type: 'p2p:get-peer-scrapers' });
}

/** Enable/disable a (received) scraper — the consent → instantiate → collect step. */
export async function enableScraper(slug) { return send({ type: 'p2p:enable-scraper', slug }); }
export async function disableScraper(slug) { return send({ type: 'p2p:disable-scraper', slug }); }

/** Toggle auto-install of peer-advertised scrapers (always imports DISABLED). */
export async function setAutoInstall(enabled) { return send({ type: 'p2p:set-auto-install', enabled }); }

/**
 * Genealogy ANALYZE phase: fetch a peer's commit graph and relate it to our local
 * install of the same repo. → { analysis: { relation, base, ours, theirs, commits, ... } }
 */
export async function analyzeGenealogy(peerId, slug, localSlug) {
  return send({ type: 'p2p:analyze-genealogy', peerId, slug, localSlug });
}

/** Clone a peer's scraper repo as a new local slug. fork=false keeps origin identity. */
export async function cloneScraper(peerId, slug, asSlug, fork = false) {
  return send({ type: 'p2p:clone-scraper', peerId, slug, asSlug, fork });
}

/**
 * Merge a peer's repo into our local install. Returns:
 *   { status:'noop'|'fast-forward'|'merged', ... }  — done
 *   { status:'conflicts', conflicts:[{path,base,ours,theirs}], bundle, localSlug, ... }  — resolve next
 *   { status:'refused', reason }
 */
export async function mergeScraper(peerId, slug, localSlug) {
  return send({ type: 'p2p:merge-scraper', peerId, slug, localSlug });
}

/** Finalize a conflicted merge. resolutions = { path: 'ours'|'theirs'|{blobHex} }. */
export async function resolveMerge(localSlug, bundle, resolutions) {
  return send({ type: 'p2p:resolve-merge', localSlug, bundle, resolutions });
}

/**
 * Pull a peer's repo into our local store as a remote-tracking branch
 * (refs/remotes/<peer>/master). The reliable alternative to a live peer git remote —
 * one bounded transfer, then all git/merge/genealogy work is local. → { ref, head, ... }
 */
export async function pullPeerBranch(peerId, slug, localSlug, remoteName) {
  return send({ type: 'p2p:pull-peer-branch', peerId, slug, localSlug, remoteName });
}

/**
 * Whitelist auto-pull+merge from a peer. slug omitted/'*' = peer-wide ("anything from
 * this peer", incl. auto-installing new apps); a slug = that app only. enabled=false
 * removes the whitelist entry. Auto-pull does FF/clean-merge + re-instantiates enabled
 * apps; conflicts halt for manual; disabled apps are updated but never auto-enabled.
 */
export async function setAutoPull(peerId, slug, enabled = true) {
  return send({ type: 'p2p:set-auto-pull', peerId, slug, enabled });
}
/**
 * TRUST GROUPS — shared secrets. Every peer that holds one of our secrets is trusted peer-wide (app code +
 * data), whatever identity it shows. getTrustGroups never returns the secrets themselves.
 */
export async function getTrustGroups() {
  return send({ type: 'p2p:get-trust-groups' });
}
export async function setTrustSecret(label, secret) {
  return send({ type: 'p2p:set-trust-secret', label, secret });
}
export async function removeTrustSecret(label) {
  return send({ type: 'p2p:remove-trust-secret', label });
}
/** Current auto-pull whitelist rows: [{ peer_id, slug, enabled, last_pull, last_head }]. */
export async function getAutoPull() {
  return send({ type: 'p2p:get-auto-pull' });
}
