// P2P engine running in the offscreen document.
//
// This module manages the full P2P lifecycle (Trystero + WebTorrent) in the
// offscreen document so it persists across dashboard navigations and survives
// extension restarts. The dashboard communicates via chrome.runtime messages.
//
// DB queries go directly to the SQLite worker (via the injected queryWorker
// function) — no chrome.runtime round-trip needed for torrent data streaming.
//
// Auto-start: P2P connects immediately on init. For every snapshot table that
// has data, an "ids" seed is auto-created (if one doesn't exist) and activated.

// Node global shims — must run before WebTorrent loads
import '../shims/node-globals.js';

import { joinRoom, selfId, getRelaySockets } from 'trystero/nostr';
import WebTorrent from 'webtorrent';
import parseTorrent from 'parse-torrent';
import { zstdReady, zDecompress } from '../shared/zstd-codec.js';
zstdReady().catch((err) => console.error('[p2p] zstd codec init failed', err));
import { StreamDecoder } from '../shared/zstd-frames.js';
import { createVirtualTorrent, createPreloadedStore, createFileStore, createOnDemandStore, SNAPSHOT_TABLES, setSnapshotTables, WT_TRACKERS, regenerateFrame, sha1Hex } from '../shared/virtual-torrent.js';
import { selectRangeDownloads, rangeDiff, tableDiff, RANGE_DL_DEFAULTS, INGEST_RULE_VER, analysisStaleForRule2, verdictStaleForRule2 } from '../shared/range-download.js';
import { planTableRanges, isDeltaSeed, isLegacyDelta, planLegacyDelta, deltaFoldRows, deltaCarriesNewRows } from '../shared/seed-ranges.js';
import {
  normalizeTrustEntry, splitGates, isZipEntry, isZipLabel, zipHasApp, catalogForGate, engineCatalogForGate, isZipParent,
  zipDataInGrant, zipDataOutGrant, zipCodeInGrant, zipCodeOutAllowed, zipLabel,
} from '../shared/zip-groups.js';

// TURN relay for peers that can't establish direct ICE (e.g. same-LAN mDNS
// obfuscation, symmetric NAT).
// OpenRelay (metered.ca) provides free public TURN servers on ports 80/443.
// LAN coturn kept as first TURN option for same-network peers.
// TURN OVER TCP ONLY (2026-10-08). dev-a's NAT keeps colliding with its own stale UDP allocations on the
// dev-b coturn ("437 Allocation Mismatch" — ~7-13s of retries per allocation, re-accruing after every coturn
// restart), so its UDP relay candidates never arrived in time and every room join failed "after exchanging
// SDP". TCP allocations succeed instantly from both sides (each TCP connection gets its own NAT port, so the
// 5-tuple can't collide). The LAN-only TURN (192.168.x.y, dev-a's LAN) is unreachable from any other
// network and only added dead candidates, so it is dropped. STUN stays for direct paths when NATs allow.
// NO RELAY IN THE CODE (2026-10-21, board #43). The shipped code lists STUN only. A TURN relay is a credential for one
// operator's server, so it never lives in the bundle every zip carries (the dev-b coturn login used to be hard-coded
// here, and with it in every consumer zip handed out). An instance that should relay gets its servers at runtime from
// chrome.storage.local.p2p_ice_extra (a JSON array of RTCIceServer), which only 'ice:set' writes (the SW refuses it from
// app code); the dev instances set it from their gitignored .dev-instance.json (tools/p2p-trust-sync.mjs). A consumer
// zip carries no such value, so it runs STUN-only. NOT in _meta: app SQL (migrations) and app code can write _meta.
const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];
// Append this instance's configured extra ICE servers (TURN) before the first room or torrent is created: the room
// and WebTorrent configs hold a reference to ICE_SERVERS, so the entries take effect for every connection after this.
async function loadExtraIceServers() {
  try {
    const got = await chrome.runtime.sendMessage({ type: 'get-storage', keys: ['p2p_ice_extra'] });
    const list = got?.p2p_ice_extra || [];
    if (!Array.isArray(list)) return;
    let n = 0;
    for (const e of list) {
      const urls = [].concat(e?.urls || []).filter((u) => /^(stun|turns?):/i.test(String(u)));
      if (!urls.length || ICE_SERVERS.some((x) => [].concat(x.urls).join() === urls.join())) continue;
      ICE_SERVERS.push({ urls: urls.length === 1 ? urls[0] : urls,
        ...(e.username ? { username: String(e.username) } : {}), ...(e.credential ? { credential: String(e.credential) } : {}) });
      n++;
    }
    if (n) logMsg(`ICE: ${n} extra server(s) from this instance's config (p2p_ice_extra)`);
  } catch (e) { logMsg(`ICE: p2p_ice_extra unreadable (${e.message}) — STUN only`); }
  // The first version kept this in _meta, where app SQL could write it: drop that copy (it is never read any more).
  try { await _execWorker('db:exec', { sql: `DELETE FROM _meta WHERE key = 'p2p_ice_extra'`, params: [] }); } catch {}
}

// ICE FAILURE DIAGNOSTICS (2026-10-08). Trystero only says "could not connect after exchanging SDP" — no
// hint WHY. Log, per failed peer connection, which candidate kinds each side offered (host / srflx / relay,
// udp / tcp — taken from the exchanged SDPs, Trystero is non-trickle) so the next failure names its cause
// (e.g. "remote has no relay candidate", "only udp relays"). Read-only; never alters the connection.
// EVERY NEGOTIATED PEER CONNECTION IS TRACKED (2026-10-20, board #31) so the room watchdog can close them all.
// Trystero keeps ONE shared connection per (app, peer id) for all rooms and, when a fresh connection to the same peer
// arrives, DESTROYS the fresh one and reuses the shared one unless it is failed/closed. A shared connection that died
// without its state changing therefore swallows every reconnect ('PC closed before connect … srd=offer@stable') until
// either side gets a new peer id (a Chrome restart). Closing the connections makes those entries stale -> evicted.
// NOSTR RELAY PROBE (2026-10-20, board #31; design by agent-a). After a watchdog rejoin the main-appId rooms
// stayed silent while the trust room worked, and a fresh page always fixed it. Trystero's nostr strategy keeps
// page-level state a rejoin never resets: one signing key per page, and one REQ batch per relay URL whose subIds
// gate delivery (an EVENT whose subId isn't in the batch is dropped silently). To tell 'relays refuse us' from
// 'subscription missing' from 'events arrive but are dropped', every relay WebSocket is observed (read-only):
// topics we subscribed (outgoing REQ #x), EVENTs received per topic and whether their subId was one we asked for,
// and every NOTICE / OK-false. The watchdog persists a summary whenever it decides to rejoin.
const _relayProbe = { subscribed: new Map(), subIds: new Set(), events: new Map(), sent: new Map(), unknownSub: 0, refusals: [], since: Date.now() };
(() => {
  const WS = globalThis.WebSocket;
  if (!WS || WS.__relayProbe) return;
  const isRelay = (u) => /^wss:\/\/(?!.*(tracker|webtorrent))/i.test(String(u || ''));
  class ProbedWS extends WS {
    constructor(url, ...rest) {
      super(url, ...rest);
      if (!isRelay(url)) return;
      const host = String(url).replace(/^wss:\/\//, '').split('/')[0];
      const send = this.send.bind(this);
      this.send = (data) => {
        try {
          const m = JSON.parse(data);
          if (m[0] === 'REQ') { _relayProbe.subIds.add(m[1]); for (const t of (m[2]?.['#x'] || [])) _relayProbe.subscribed.set(t, Date.now()); }
          // outgoing EVENTs per topic (announces + our offers/answers): is Trystero even initiating during a wedge?
          if (m[0] === 'EVENT') { const topic = (m[1]?.tags || []).find((t) => t[0] === 'x')?.[1] || '?'; _relayProbe.sent.set(topic, (_relayProbe.sent.get(topic) || 0) + 1); }
        } catch {}
        return send(data);
      };
      this.addEventListener('message', (ev) => {
        try {
          const m = JSON.parse(ev.data);
          if (m[0] === 'EVENT') {
            const topic = (m[2]?.tags || []).find((t) => t[0] === 'x')?.[1] || '?';
            _relayProbe.events.set(topic, (_relayProbe.events.get(topic) || 0) + 1);
            if (!_relayProbe.subIds.has(m[1])) _relayProbe.unknownSub++;
          } else if (m[0] === 'NOTICE' || (m[0] === 'OK' && m[2] === false)) {
            _relayProbe.refusals.push(`${host}: ${String(m[0] === 'NOTICE' ? m[1] : m[3]).slice(0, 80)}`);
            if (_relayProbe.refusals.length > 20) _relayProbe.refusals.shift();
          }
        } catch {}
      });
    }
  }
  ProbedWS.__relayProbe = true;
  globalThis.WebSocket = ProbedWS;
})();
function relayProbeSummary() {
  const silent = [..._relayProbe.subscribed.keys()].filter((t) => !_relayProbe.events.get(t)).length;
  const s = `relay probe (${Math.round((Date.now() - _relayProbe.since) / 60e3)} min): ${_relayProbe.subscribed.size} topics subscribed, ` +
    `${silent} with 0 events, events in: ${[..._relayProbe.events.values()].reduce((a, b) => a + b, 0)}, ` +
    `dropped-unknown-subId: ${_relayProbe.unknownSub}, refusals: ${_relayProbe.refusals.length ? [...new Set(_relayProbe.refusals)].join(' | ') : 'none'}` +
    ` | per topic in/out: ${[...new Set([..._relayProbe.subscribed.keys(), ..._relayProbe.sent.keys()])].map((t) => `${t.slice(0, 6)}:${_relayProbe.events.get(t) || 0}/${_relayProbe.sent.get(t) || 0}`).join(' ')}`;
  _relayProbe.events.clear(); _relayProbe.sent.clear(); _relayProbe.unknownSub = 0; _relayProbe.refusals = []; _relayProbe.since = Date.now();
  return s;
}
// HANDSHAKE DIAGNOSTICS SURVIVE THE RESTART THAT ENDS A WEDGE (2026-10-20, agent-a): 'ICE FAILED' and 'PC closed
// before connect' went only to the in-memory log, which p2p-heal's Chrome restart wipes. Persist them, at most one per
// kind every 10 s. persistDiag is called from the prototype hooks below, so it must not throw.
const _diagLast = {};
function pcClosedLog(m) {
  logMsg(m);
  // Never-negotiated closes (ice=new, no age: WebTorrent tracker offers nobody answered, closed by simple-peer's
  // destroy) are frequent noise; persisting them used the 10 s slot and hid the real ones. The persisted line puts
  // the closer stack FIRST, because the 500-char cut used to fall before it (both sides' 'by Object.destroy (chrome-ext…').
  if (/ice=new gather=new/.test(m) && /age=\?ms/.test(m)) return;
  const by = m.lastIndexOf(' by '), loc = m.indexOf(' local[');
  const short = (x) => x.replace(/chrome-extension:\/\/[a-z]+\//g, '');
  persistDiag('pcclosed', by > 0 && loc > 0 ? short(m.slice(0, loc) + m.slice(by) + ' |' + m.slice(loc, by)) : short(m));
}
function persistDiag(kind, msg) {
  try {
    const now = Date.now();
    if (now - (_diagLast[kind] || 0) < 10_000) return;
    _diagLast[kind] = now;
    persistP2p('warn', msg.slice(0, 600));
  } catch {}
}
const _trackedPCs = new Set();
(() => {
  const P = globalThis.RTCPeerConnection && globalThis.RTCPeerConnection.prototype;
  if (!P || P.__pcTrack) return;
  P.__pcTrack = true;
  for (const fn of ['setLocalDescription', 'setRemoteDescription']) {
    const orig = P[fn];
    P[fn] = function (...a) { _trackedPCs.add(this); return orig.apply(this, a); };
  }
})();
function closeAllPeerConnections() {
  let n = 0;
  for (const pc of [..._trackedPCs]) {
    if (pc.connectionState === 'closed' || pc.signalingState === 'closed') { _trackedPCs.delete(pc); continue; }
    try { pc.close(); n++; } catch {}
    _trackedPCs.delete(pc);
  }
  return n;
}
(() => {
  const P = globalThis.RTCPeerConnection && globalThis.RTCPeerConnection.prototype;
  if (!P || P.__iceDiag) return;
  P.__iceDiag = true;
  const kinds = (sdp) => {
    const m = {}; for (const l of String(sdp || '').split(/\r?\n/)) {
      const c = l.match(/^a=candidate:\S+ \d+ (\w+) \d+ \S+ \d+ typ (\w+)/i);
      if (c) { const k = c[2] + '/' + c[1].toLowerCase(); m[k] = (m[k] || 0) + 1; }
    } return Object.entries(m).map(([k, v]) => k + '×' + v).join(' ') || 'none';
  };
  const addrClass = (ip) => !ip ? '?' : /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip) || /^fd7a:115c:a1e0:/i.test(ip) ? 'tailscale'
    : /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|f[cd])/i.test(ip) ? 'private' : /\.local$/.test(ip) ? 'mdns' : ip.includes(':') ? 'public6' : 'public4';
  const selectedPair = async (pc) => {
    // The transport's selectedCandidatePairId is authoritative; at 'connected' the pair is often not yet nominated
    // (the first version filtered on nominated+succeeded and logged '?' for every connection).
    const s = await pc.getStats(); let pair = null;
    s.forEach((r) => { if (r.type === 'transport' && r.selectedCandidatePairId && !pair) pair = s.get(r.selectedCandidatePairId) || null; });
    if (!pair) s.forEach((r) => { if (r.type === 'candidate-pair' && r.state === 'succeeded' && (!pair || r.bytesReceived > pair.bytesReceived)) pair = r; });
    if (!pair) return null;
    const l = s.get(pair.localCandidateId), r = s.get(pair.remoteCandidateId);
    const d = (c) => c ? `${c.candidateType}/${c.protocol}/${addrClass(c.address || c.ip)}${c.networkType ? '/' + c.networkType : ''}` : '?';
    return `local ${d(l)} -> remote ${d(r)}`;
  };
  const orig = P.setRemoteDescription;
  P.setRemoteDescription = function (...a) {
    if (!this.__iceDiagHooked) {
      this.__iceDiagHooked = true;
      this.addEventListener('iceconnectionstatechange', () => {
        // WHICH PATH CONNECTED, AND WHEN IT DROPPED (2026-10-30). dev-a<->dev-b works ~20 min after a restart, then
        // an ESTABLISHED connection goes ice=disconnected and no new one connects until a Chrome restart (10-29
        // 17:17Z, 10-30 10:38Z). Log the selected pair (type/protocol/address class, no addresses) on connect and on
        // a drop with its age, so the failing path is named instead of guessed.
        const st = this.iceConnectionState;
        if (st === 'connected' && !this.__pairLogged) { this.__pairLogged = true; this.__connAt = Date.now(); selectedPair(this).then((p) => { this.__pair = p; if (p) persistP2p('info', `ICE connected via ${p}`); }).catch(() => {}); }
        if ((st === 'disconnected' || st === 'failed') && this.__connAt && !this.__dropLogged) {
          this.__dropLogged = true;
          const age = Math.round((Date.now() - this.__connAt) / 1000);
          const say = (p) => persistP2p('warn', `ICE ${st} after ${age} s on an established connection via ${p || '?'}`);
          if (this.__pair) say(this.__pair); else selectedPair(this).then(say, () => say(null));
        }
        if (this.iceConnectionState !== 'failed') return;
        try { const m = `ICE FAILED — local[${kinds(this.localDescription && this.localDescription.sdp)}] remote[${kinds(this.remoteDescription && this.remoteDescription.sdp)}]`; logMsg(m); persistDiag('ice', m); } catch {}
      });
    }
    return orig.apply(this, a);
  };
  // EARLY-CLOSE DIAGNOSTIC (2026-10-09). The recurring "could not connect … after exchanging SDP" joinErrors
  // fire ~1s after joining with NO "ICE FAILED" line: Trystero reports it when the peer is CLOSED/ERRORS
  // right after the SDP exchange, not on ICE failure. Log who closes a connection that never connected,
  // with its states and the caller stack, so the culprit (offer-pool recycle, glare, remote close) is named.
  // Per-PC event TIMELINE (2026-10-09): pooled offers log srd=answer:ok yet close in have-local-offer with
  // gather=new — contradictory, so record every sLD/sRD and state change (ms since first sLD) and print the
  // last 30 on an early close.
  // Answerer-side failures (we sRD the peer's offer, sLD our answer, then gathering never starts): log the
  // SDP STRUCTURE (m-lines, bundle, ice-ufrag/options, setup, direction) of both descriptions — no addresses.
  const sdpShape = (sdp) => String(sdp || '').split(/\r?\n/)
    .filter(l => /^(m=|a=group:|a=ice-ufrag|a=ice-options|a=setup|a=(sendrecv|recvonly|sendonly|inactive)|a=sctp-port|a=mid)/.test(l))
    .map(l => l.replace(/^a=ice-ufrag:.*/, 'ufrag')).join(' ; ') || 'empty';
  const tl = (pc, s) => { try { (pc.__tl ||= []).push(`${pc.__bornAt ? Date.now() - pc.__bornAt : 0}:${s}`); if (pc.__tl.length > 30) pc.__tl.shift(); } catch {} };
  const origClose = P.close;
  P.close = function (...a) {
    try {
      if (this.__iceDiagHooked && !this.__everConnected) {
        const stack = String(new Error().stack || '').split('\n').slice(2, 7).map(s => s.trim().replace(/^at /, '')).join(' < ');
        pcClosedLog(`PC closed before connect — age=${this.__bornAt ? Date.now() - this.__bornAt : '?'}ms sig=${this.signalingState} ice=${this.iceConnectionState} gather=${this.iceGatheringState} conn=${this.connectionState} local[${kinds(this.localDescription && this.localDescription.sdp)}] remote[${kinds(this.remoteDescription && this.remoteDescription.sdp)}] srd=${this.__srd || 'never'} rd=${this.remoteDescription ? this.remoteDescription.type : 'null'} tl=[${(this.__tl || []).join(' ')}]${this.iceGatheringState === 'new' ? ` LSDP{${sdpShape(this.localDescription && this.localDescription.sdp)}} RSDP{${sdpShape(this.remoteDescription && this.remoteDescription.sdp)}}` : ''} by ${stack}`);
      }
    } catch {}
    return origClose.apply(this, a);
  };
  const origSetLocal = P.setLocalDescription;
  P.setLocalDescription = function (...a) {
    if (!this.__connHooked) {
      this.__connHooked = true;
      this.__bornAt = Date.now();
      this.addEventListener('connectionstatechange', () => {
        if (this.connectionState === 'connected') this.__everConnected = true;
        else if (this.connectionState === 'failed') { try { logMsg(`PC failed — ice=${this.iceConnectionState} sig=${this.signalingState}`); } catch {} }
        tl(this, 'conn=' + this.connectionState);
      });
      this.addEventListener('signalingstatechange', () => tl(this, 'sig=' + this.signalingState));
      this.addEventListener('icegatheringstatechange', () => tl(this, 'gather=' + this.iceGatheringState));
      this.addEventListener('iceconnectionstatechange', () => tl(this, 'ice=' + this.iceConnectionState));
    }
    tl(this, `sLD(${(a[0] && a[0].type) || 'implicit'})@${this.signalingState}`);
    return origSetLocal.apply(this, a).then(r => { tl(this, 'sLD:ok'); return r; }, err => { tl(this, 'sLD:ERR ' + (err && err.message)); throw err; });
  };
  // Pooled offers that were ANSWERED still close in have-local-offer (no remote description) — so either the
  // answer never reached setRemoteDescription or it was rejected (Trystero routes that to handlers.error,
  // which a recycled pool peer has as a noOp). Log the attempt + any rejection; the close line shows srd=.
  const origSetRemote = P.setRemoteDescription;
  P.setRemoteDescription = function (...a) {
    this.__srd = `${(a[0] && a[0].type) || '?'}@${this.signalingState}`;
    tl(this, 'sRD(' + this.__srd + ')');
    return origSetRemote.apply(this, a).then(r => { this.__srd += ':ok'; tl(this, 'sRD:ok sig=' + this.signalingState); return r; }, err => {
      tl(this, 'sRD:ERR');
      this.__srd += ':ERR';
      try { logMsg(`PC setRemoteDescription(${a[0] && a[0].type}) REJECTED in sig=${this.signalingState} age=${this.__bornAt ? Date.now() - this.__bornAt : '?'}ms: ${err && err.message}`); } catch {}
      throw err;
    });
  };
})();

// ANNOUNCE CADENCE (2026-10-07). Trystero's stock steady re-announce is every 5.333s in EVERY room on
// EVERY relay (~230 Nostr EVENTs/min here) — public relays banned/blocked us as spam and discovery died.
// Policy: announce once per 30 MINUTES, plus IMMEDIATELY when we publish a NEW seed (kickAnnounce).
// Joining a room still does Trystero's 4-shot warm-up burst, so a fresh node is found at once; already-
// connected peers get catalog/seed updates over the data channel, not the relays. Requires the
// trysteroAnnounceThrottlePlugin build patch (vite.config.js), which reads this global.
const ANNOUNCE_STEADY_MS = 30 * 60 * 1000;
globalThis.__TRYSTERO_ANNOUNCE_MS = ANNOUNCE_STEADY_MS;
let _kickTimer = null;
// P2P CONNECTION FAILURES → DB LOG (2026-10-08). Trystero's onJoinError (handshake/ICE failure with a
// specific peer) was only in the in-memory P2P log, so the dev-side p2p-heal worker could react only by
// polling peer presence every few minutes. Persist each failure (source='p2p', msg 'joinError …') so a
// watcher can act within seconds. Rate-limited per peer+room so a failing peer can't flood the table.
// DOWNLOAD OUTCOMES ARE PERSISTED (2026-10-19). A 5 GB download completed and then failed to land, and the only record
// was a 100-line in-memory ring that catalog chatter rotated away within minutes. Every completed / written / failed
// download now also goes to the log table (source='p2p'), so it can be diagnosed after the fact.
// A closed range's data file holding fewer rows than this share of its ids pair's count is SHORT (#393/3). The two are
// built from the same rowid range together, so they should match; 0.95 leaves room for nothing but noise.
const SHORT_DATA_RATIO = 0.95;
function persistP2p(level, msg) {
  try { if (_queryWorker) _queryWorker(`INSERT INTO log (source, level, msg) VALUES ('p2p',$1,$2)`, [level, String(msg).slice(0, 500)]).catch?.(() => {}); } catch {}
}
const _joinErrSeen = new Map();
function recordJoinError(where, details) {
  try {
    const err = String(details && details.error || details || '');
    const peerId = (err.match(/peer (\S+) after/) || err.match(/peer (\S+)/) || [])[1] || '';
    const k = where + ':' + peerId, now = Date.now();
    if (now - (_joinErrSeen.get(k) || 0) < 60_000) return;
    _joinErrSeen.set(k, now);
    let name = ''; try { name = peerDisplayName(peerId) || peerLabel(peerId) || ''; } catch {}
    const msg = `joinError ${where} peer=${peerId}${name ? ' name=' + name : ''}: ${err.slice(0, 300)}`;
    if (_queryWorker) _queryWorker(`INSERT INTO log (source, level, msg) VALUES ('p2p','warn',$1)`, [msg]).catch?.(() => {});
  } catch {}
}

function kickAnnounce(why) {
  if (_kickTimer) return;                         // coalesce a batch of new seeds into ONE announce
  _kickTimer = setTimeout(() => {
    _kickTimer = null;
    const hooks = globalThis.__trysteroRequeue || [];
    globalThis.__trysteroRequeue = hooks.filter((fn) => { try { return fn(); } catch { return false; } });
    logMsg(`re-announced in ${globalThis.__trysteroRequeue.length} room(s): ${why}`);
  }, 5000);
}

const ROOM_CONFIG = {
  appId: 'yad2-snap-v1',
  relayConfig: {
    urls: [
      // 'wss://relay.damus.io' dropped 2026-10-20: it answers our EVENTs with "banned: too many rate-limit
      // violations" (again; first seen 2026-10-07). The remaining relays are shared by every peer.
      'wss://nos.lol',
      // 'wss://relay.nostr.band' dropped 2026-10-20: CLOSED/CONNECTING through every relay snapshot and reset on both hosts.
      'wss://relay.snort.social',
      // 'wss://nostr-pub.wellorder.net' dropped 2026-10-22: since 15:04Z it answers our EVENTs with "blocked: spam
      // not permitted" (both hosts' relay probes). The discovery room's topic then got ~0 events in vs 36 out, every
      // peer fell out of disc-v1 minutes after each join while the data rooms stayed up, and the room watchdog
      // rejoined disc every few minutes (p2p-heal saw trusted peers as absent and restarted Chrome).
      // ADDED 2026-11-24 (dev-a, board #4229): from ~13:06Z dev-a's public IP could not open TCP to nos.lol (and
      // nostr.mom, same server) or relay.snort.social, on 443 and 80, IPv4 and IPv6, while ICMP to them answered and
      // other relays connected: the operators drop that IP. With only these two relays, dev-a and dev-b shared none,
      // and P2P between them stopped. Two more relays on other operators, so one blocked operator can't cut a peer off.
      'wss://relay.primal.net',
      'wss://offchain.pub',
      // ADDED 2026-12-01: from ~09:00Z one dev host shared NO working relay with the other. Probed from that host with a
      // signed ephemeral event (publish + read back): nos.lol unreachable, relay.snort.social HTTP 503, offchain.pub
      // "Policy violated and pubkey is not in our web of trust", relay.primal.net open but never answering. These two
      // accepted and echoed the event. Additive: peers on the old list still share its relays with peers on this one.
      'wss://relay.nostr.net',
      'wss://nostr.bitcoiner.social',
    ],
  },
  // Use rtcConfig (spreads onto RTCPeerConnection constructor) so both STUN
  // and TURN servers are available for Trystero's WebRTC connections.
  rtcConfig: { iceServers: ICE_SERVERS },
  // Trystero 0.26 (2026-11-09, board #1751, the maintainer: go) caps one incoming payload at 256 MiB by default. Our largest is a
  // sendbundle git bundle (engine ~50 MB); stated explicitly so a growing bundle fails loudly at a known limit.
  maxReceiveBytes: 256 * 1024 * 1024,
};
const WT_ANNOUNCE = WT_TRACKERS.flat();

// Shared WebTorrent rtcConfig so tracker-based and PEX connections also use TURN
const WT_RTC_CONFIG = { iceServers: ICE_SERVERS };

// ---- State ----
//
// TWO-CHANNEL P2P (per-app subscription). There is NO monolithic "catalog" anymore. Publication is
// split so a peer only ever sends/receives data for apps it has ENABLED:
//   • DISCOVERY room (namespace DISC_ROOM): carries the ENGINE catalog { displayName, scrapers[] } —
//     which app/engine CODE repos this peer offers. Everyone running P2P joins this. Lets a peer SEE
//     installable apps without receiving their DATA. Bundle/graph transfer actions live here too.
//   • Per-app DATA rooms (namespace data:<slug>:vN): each ENABLED app publishes ITS OWN seed data
//     { displayName, seeds[], tables[] } on ITS OWN room. A peer without app X enabled never JOINS
//     x's data room, so it is never advertised and never receives x's seeds — not filtered, never on
//     the wire. Joined on enable, left on disable. (Discovery gating; the BitTorrent swarm stays
//     global — see virtual-torrent.js. #72)
// ROOMS ARE GATED BY THE TRUST SECRET (2026-11-05, board #185, the maintainer: "layer (a) only, go"). Until now the discovery and
// data rooms had no password and fixed names (disc-v1, data-<app>-v1 on appId yad2-snap-v1), so anyone running this
// code could join them, get our seed catalogs with magnets, ask us to warm closed ranges and pull app bundles:
// 'trusted' only limited what WE pulled. Now both are joined only with a room key derived from the trust-group secret
// (Trystero encrypts the SDP with it and runs its challenge handshake: a peer without it cannot connect), under names
// derived from it too (so strangers don't even collide). No trust secret = no discovery/data rooms at all: the
// instance shares and receives nothing (a fresh public install). The secret itself never leaves this module; the
// key and the tag are one-way SHA-256 derivations. With several trust groups the FIRST by label is the rooms' group.
// Not a switch: there is no ungated mode. Old (v1) peers can't reach v2 peers, so both instances move in one window.
// ZIP GROUPS (#37 pyramid, 2026-11-29): a consumer zip carries its own secret (src/shared/zip-groups.js). The PRIMARY
// gate (the existing discovery + data rooms below) is still the first REAL trust group by label, so an install with real
// groups behaves exactly as before; only without one is a zip group primary (a consumer built from a zip). Every other
// zip group gets SIDE rooms of its own (a discovery room + one data room per zip app, _zipRooms), with the zip's policy.
let _roomGate = null;   // { key, tag, label, entry } or null when no trust secret is configured
let _sideGates = [];    // [{ key, tag, label, entry }] zip groups that are not the primary gate
async function deriveGate(entry) {
  const h = async (pfx) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pfx + entry.secret)))]
    .map((b) => b.toString(16).padStart(2, '0')).join('');
  return { key: await h('yad2-rooms-key-v2:'), tag: (await h('yad2-rooms-name-v2:')).slice(0, 12), label: entry.label, entry };
}
async function computeRoomGate() {
  const { primary, side } = splitGates(await loadTrustSecrets());
  _roomGate = primary ? await deriveGate(primary) : null;
  _sideGates = [];
  for (const e of side) _sideGates.push(await deriveGate(e));
  return _roomGate;
}
// The zip entry of a gate tag (primary or side), or null for a real group / unknown tag.
function zipEntryOfTag(tag) {
  if (_roomGate?.tag === tag) return isZipEntry(_roomGate.entry) ? _roomGate.entry : null;
  const g = _sideGates.find((x) => x.tag === tag);
  return g && isZipEntry(g.entry) ? g.entry : null;
}
// Re-derive the gate after the trust secrets change (UI, import, tools/p2p-trust-sync, a zip's bootstrap). If the
// rooms' group changed, leave every discovery/data room and join the new gated ones (or none without a secret).
async function regateRooms(why) {
  if (!wtClient) return;   // P2P not started
  const prev = _roomGate?.tag || null;
  await computeRoomGate();
  syncZipRooms().catch((e) => logMsg(`zip rooms: ${e?.message || e}`));   // side gates come and go on their own
  if ((_roomGate?.tag || null) === prev) return;
  persistP2p('warn', `P2P rooms re-gated (${why}): ${_roomGate ? `trust group '${_roomGate.label}'` : 'no trust group: gated rooms left, no data shared (the public code room is unaffected)'}`);
  for (const slug of [...dataRooms.keys()]) leaveDataRoom(slug);
  leaveZipRooms();
  try { discRoom?.leave(); } catch {}
  discRoom = null; _discCatalogAction = null;
  if (_roomGate) { joinDiscoveryRoom(); await syncDataRooms(); }
}
const roomCfg = () => ({ ...ROOM_CONFIG, password: _roomGate.key });
const discRoomName = () => `disc-v2-${_roomGate.tag}`;
const dataRoomName = (slug) => `data-${slug}-v2-${_roomGate.tag}`;

let wtClient = null;

// Discovery channel singletons + per-app data-channel maps (replace the old single `room`/catalog).
let discRoom = null;                        // the discovery Trystero room (null = P2P inactive)
let _discCatalogAction = null;              // engine-catalog action on discRoom
let localEngineCatalog = null;              // { displayName, scrapers[] } we advertise on discovery
const discPeers = new Map();                // peerId → { displayName, scrapers[], firstSeenAt, lastSeenAt }
const dataRooms = new Map();                // slug → Trystero room
const dataCatalogActions = new Map();       // slug → makeAction('seeds') on that data room
const dataWantActions = new Map();          // slug → makeAction('seedwant') on that data room (CL-9: warm a cold range)
let _reqLogsAction = null;                  // ask a peer for its encrypted operational logs
let _sendLogsAction = null;                 // reply with an encrypted log envelope
const localDataCatalogs = new Map();        // slug → { displayName, seeds[], tables[] } we advertise
const dataPeers = new Map();                // slug → Map<peerId, { displayName, seeds[], tables[], firstSeenAt, lastSeenAt }>
const tableToApp = new Map();               // table_name → slug (from snap:tables.byApp; routes seeds to their data room)

const activeTorrents = new Map(); // seedId → { torrent, file (OPFS seed-cache File), seedMeta }
// CLOSED RANGE SEEDS WE HOLD (docs/P2P-RANGE-SEEDS.md CL-5): seedId → p2p_seeds row of every live closed range, hot or
// cold. Synced from snap:seed-list (boot, every auto-reseed tick, after a range reconcile) so refreshDataCatalog can
// advertise rangeSeeds[] on the 30 s heartbeat without a DB query.
const closedRanges = new Map();
// OPEN DELTA SEEDS (#20 option B): seedId → p2p_seeds row. Served hot like a tail, but advertised ONLY in rangeSeeds[]
// (delta: true), never in the legacy seeds[]: an engine that predates the delta then still sees one open seed per
// table:flavor there, and its range selector takes the delta as one more small range (ingest is idempotent by key).
const deltaRanges = new Map();
function syncClosedRanges(seedRows) {
  closedRanges.clear();
  deltaRanges.clear();
  const live = (seedRows || []).filter((s) => !s.retired_at);
  for (const s of live) {
    if (s.range_lo != null && Number(s.range_closed) === 1) closedRanges.set(s.id, s);
    else if (isDeltaSeed(s, live)) deltaRanges.set(s.id, s);
  }
}
const seedStats = new Map();      // seedId → in-memory serve counters, flushed to p2p_seeds

// Per-seed in-memory serve counters. Flushed incrementally to the p2p_seeds
// columns (bytes_uploaded, peer_connections, downloads_completed, unique_peers)
// and the p2p_seed_peers dedup table by flushSeedStats(). "*Flushed" fields are
// the high-water marks already written, so each flush only adds the delta —
// which keeps the DB counters cumulative across extension restarts even though
// the in-memory/torrent values reset to zero on each reload.
function getSeedStat(seedId) {
  let s = seedStats.get(seedId);
  if (!s) {
    s = {
      wires: 0,                 // cumulative wire connections this session
      peerIds: new Set(),       // distinct wire peerIds seen this session
      peersFlushed: new Set(),  // peerIds already written to p2p_seed_peers
      bytesFlushed: 0,          // torrent.uploaded already persisted
      connsFlushed: 0,          // wires already persisted
      completed: 0,             // wires that pulled the full seed this session
      completedFlushed: 0,      // completed already persisted
    };
    seedStats.set(seedId, s);
  }
  return s;
}

// Write the per-seed serve deltas to the DB. Cheap no-op when nothing changed.
async function flushSeedStats(seedId) {
  const entry = activeTorrents.get(seedId);
  if (!entry || !entry.torrent || !_queryWorker) return;
  const t = entry.torrent;
  const st = getSeedStat(seedId);
  // Sweep currently-connected wires for new peerIds and completed serves
  // (a peer that has pulled >= the full seed size from us).
  const len = t.length || 0;
  for (const w of (t.wires || [])) {
    if (w.peerId) st.peerIds.add(w.peerId);
    if (len && w.uploaded >= len && !w._servedCounted) { w._servedCounted = true; st.completed++; }
  }
  const uploaded = t.uploaded || 0;
  const dBytes = Math.max(0, uploaded - st.bytesFlushed);
  const dConns = Math.max(0, st.wires - st.connsFlushed);
  const dCompleted = Math.max(0, st.completed - st.completedFlushed);
  const newPeers = [...st.peerIds].filter((p) => !st.peersFlushed.has(p));
  if (!dBytes && !dConns && !dCompleted && !newPeers.length) return;
  try {
    if (dBytes || dConns || dCompleted) {
      await _queryWorker(
        // `?` IN TEXT ORDER (2026-10-19). This was `bytes_uploaded + $2 ... WHERE id = $1` with [seedId, dBytes, ...]:
        // the worker binds $N by TEXT POSITION, so it ran `bytes_uploaded += seedId ... WHERE id = dCompleted` —
        // almost always `id = 0`, a silent no-op. Every seed's upload/connection/download counter was garbage
        // (bytes_uploaded = 0 everywhere), which read as "dev-b never downloaded" during the #14 investigation.
        `UPDATE p2p_seeds SET bytes_uploaded = bytes_uploaded + ?,
           peer_connections = peer_connections + ?,
           downloads_completed = downloads_completed + ? WHERE id = ?`,
        [dBytes, dConns, dCompleted, seedId]
      );
      st.bytesFlushed = uploaded;
      st.connsFlushed = st.wires;
      st.completedFlushed = st.completed;
    }
    for (const p of newPeers) {
      await _queryWorker(
        `INSERT INTO p2p_seed_peers (seed_id, peer_id) VALUES ($1, $2)
         ON CONFLICT (seed_id, peer_id) DO UPDATE SET last_seen = $3`,
        [seedId, p, new Date().toISOString()]
      );
      st.peersFlushed.add(p);
    }
    if (newPeers.length) {
      await _queryWorker(
        `UPDATE p2p_seeds SET unique_peers = (SELECT count(*) FROM p2p_seed_peers WHERE seed_id = $1) WHERE id = $1`,
        [seedId]
      );
    }
  } catch (err) {
    logMsg(`flushSeedStats #${seedId} failed: ${err.message}`);
  }
}

async function flushAllSeedStats() {
  for (const seedId of activeTorrents.keys()) {
    await flushSeedStats(seedId);
  }
}
const activeDownloads = new Map(); // dlKey → { torrent, phase }
let heartbeatTimer = null;
const HEARTBEAT_MS = 30_000;      // re-broadcast catalog every 30s (CHEAP — in-memory, no DB)
let reconcileTimer = null;
const RECONCILE_MS = 5 * 60_000;  // DB-heavy room reconcile + catalog rebuild — infrequent (5 min)
const PEER_STALE_MS = 120_000;    // prune peers silent for 2min
let displayName = '';              // persistent display name (stored in _meta)
const peerLabels = new Map();      // peerId → user-assigned label (from p2p_peer_names table)

// ---- Auto-download+analyze state ----
const DL_SLOTS = 1;                          // max concurrent downloads PER LANE (see DL_LANE_*)
// TWO LANES, NO HEAD-OF-LINE BLOCKING (2026-10-19, board #30). One global slot + largest-first put a 16.7 GB
// recs download in front of EVERY table for hours: from 16:20Z to 22:00Z only 2 tables got any peer data.
// Big seeds (>= DL_BIG_BYTES, or > DL_BIG_ROWS rows) take the 'big' lane;
// everything else the 'small' lane, so fresh small seeds keep flowing while a big one is in flight.
// ROWS DECIDE TOO, NOT ONLY BYTES (2026-10-29, board #1106). The analyze/ingest that follows a download costs per
// ROW, and ids files are tiny per row: an 881k-row ids seed is ~5 MB, a 1.42M-row likers data seed 122 MB, so both
// took the 'small' lane and held it for 10+ min (analyses hitting the 10-min ceiling, 8 times since 03:00Z), while
// dev-a's 142k-row FB timeline seed sat 10th in the queue and FB timelines stopped reaching classifier.
const DL_BIG_BYTES = 256 * 1024 * 1024;
const DL_BIG_ROWS = 250_000;
const dlLaneOf = (seed) => ((Number(seed?.size) || 0) >= DL_BIG_BYTES
  || (Number(seed?.rows) || 0) > DL_BIG_ROWS) ? 'big' : 'small';
// A NEW seed of a table (different infohash) whose previous seed was analysed/pulled successfully waits only this
// long, not the full minIntervalMs: that interval exists to stop re-downloading UNCHANGED data, but it was counted
// per table:flavor, so dev-a's fresh FB timeline seed #113 sat 2 h behind the analysis of the retired #99
// (board #1118, 2026-10-29). A failed last attempt keeps the full interval (no retry storm on a timing-out analysis).
const NEW_SEED_RETRY_MS = 20 * 60 * 1000;
// A SEED THAT SERVES NOTHING BACKS OFF (2026-11-20). dev-a advertised fb_marketplace_listings .data seed 5361 from 04:59Z
// but never sent a byte. Every attempt timed out at 0% and was re-picked after TRANSIENT_RETRY_MS (the 0-byte torrent was
// even registered as resumable once its metadata came), 452 times in 12 h. With DL_SLOTS = 1 it held the small lane nearly
// all the time: completed data downloads fell from ~5/h to 0-2/h and a downstream consumer got no Marketplace rows. Each
// attempt that gets no new bytes now doubles that infohash's wait (90 s, 3 min, 6 min ... capped at NO_DATA_BACKOFF_MAX_MS).
// Any byte or a finished download clears it. A manual (boosted) download ignores it.
const NO_DATA_BACKOFF_MAX_MS = 30 * 60 * 1000;
const noDataStreak = new Map();              // infohash -> { n: attempts in a row with no new bytes, until: ms }
const lastAttemptIH = new Map();             // table:flavor -> infohash of the last dispatched seed (in memory)
const TRANSIENT_RETRY_MS = 90 * 1000;        // retry a transiently-failed (watchdog, 0-progress)
                                             // download after this short delay — long enough for
                                             // the DB contention that tripped the watchdog to pass,
                                             // short enough that a stranded table recovers promptly.
const analyzeResults = new Map();            // dlKey → { stats, analyzedAt, fileName, idsInfohash?, error? }
// dlKey → infohash of the seed being downloaded, so an ids analysis can record WHICH seed content it describes.
// Peer ids rotate on every page load; the infohash of an unchanged seed does not (board #30, 2026-10-20).
const _dlInfohash = new Map();
const completedDlKeys = new Set();           // seeds fully downloaded+analyzed
const failedDlKeys = new Map();              // dlKey → error string
const transientDlKeys = new Set();           // dlKeys that failed transiently (e.g. watchdog
                                             // 'worker response lost' under DB contention) with ZERO
                                             // progress — RETRYABLE: NOT permanently skipped like
                                             // failedDlKeys; computeDownloadQueue re-picks them,
                                             // rate-limited by lastAttemptTF. Cleared on success.
let autoDlBusy = 0;                          // current # of auto-download slots in use (both lanes)
const autoDlLane = new Map();                 // dlKey -> 'big'|'small' for auto downloads holding a slot
const laneBusy = (lane) => [...autoDlLane.values()].filter((l) => l === lane).length;
function releaseAutoSlot(dlKey) {
  autoDlBusy = Math.max(0, autoDlBusy - 1);
  autoDlLane.delete(dlKey);
}
let initComplete = false;                    // gate: no auto-downloads until init finishes
let seedActivationDone = false;              // gate: heavy seed activation finished
const boostedDlKeys = new Set();             // dlKeys user wants downloaded first
// CLOSED-RANGE DOWNLOADER MEMORY (docs/P2P-RANGE-SEEDS.md D7, CL-6). rangeDone mirrors p2p_range_done: infohash →
// { verdict, app_sha }; a closed range's content is immutable, so one verdict per infohash is final ('partial' is retried
// once the local app rev changes, Q3). rangeDl: dlKey → the range a running download/analysis belongs to.
const rangeDone = new Map();
const rangeDl = new Map();
// Staged files whose analyze/ingest is running (see runAnalyze): fileName -> { dlKey, table, flavor, phase, since }.
const stagedInUse = new Map();   // staged fileName -> { dlKey, table, flavor, phase, since }
// Closed ranges downloaded and now waiting for / running their ingest (infohash). The download leaves activeDownloads
// when its file is staged, but the range is only recorded in rangeDone after the queued ingest finishes. A big range
// (18.5 GB yad2 recs) waits in the one-at-a-time ingest chain for longer than the 10-min attempted window, so it was
// re-picked and downloaded again from 0 (dev-b, 2026-10-20 09:25Z → 09:30Z). Treated as done by the selector meanwhile.
const rangeStaged = new Set();
const rangeAttempted = new Map();   // infohash (or peerId:seedId while unknown) → ms of the last download dispatch
const rangeWarmAsked = new Map();   // same key → ms of the last 'seedwant' (its own clock: the pull right after is not throttled)
let rangeWarmWanted = [];           // cold closed ranges the last queue pass wants served ([{peerId, seed}], CL-9)
// RANGE WAIT REPORT (#20, 2026-11-30). A closed range that the queue keeps leaving out (table busy, retry clock, cold,
// its ids pair not analysed, or queued behind full lanes) used to leave no trace, so a delta that landed 2 h late could
// not be explained from the downloader side. Each pass records why every waiting range waits; every RANGE_WAIT_LOG_MS
// one line per table names the ranges that have waited at least RANGE_WAIT_MIN_MS, with their reason and age.
const rangeWait = new Map();        // infohash (or peerId:seedId) → { peerId, table, flavor, lo, hi, since, reason }
const RANGE_WAIT_MIN_MS = 30 * 60 * 1000, RANGE_WAIT_LOG_MS = 10 * 60 * 1000;
let _rangeWaitLoggedAt = 0;
function noteRangeWaits(entries, now) {
  const live = new Set();
  for (const { peerId, seed: s, reason, detail = null } of entries) {
    // Only peers we auto-pull from: an untrusted peer's ranges wait by design (manual pull only).
    if (!isPeerWideWhitelisted(peerId) && !zipDataInFrom(peerId, tableToApp.get(s.table))) continue;
    const key = s.infohash || `${peerId}:${s.id}`;
    live.add(key);
    const w = rangeWait.get(key);
    if (w) { w.reason = reason; w.detail = detail; }
    else rangeWait.set(key, { peerId, table: s.table, flavor: s.flavor, lo: s.lo, hi: s.hi, since: now, reason, detail });
  }
  for (const k of rangeWait.keys()) if (!live.has(k)) rangeWait.delete(k);   // done, analysed, dispatched or gone
  if (now - _rangeWaitLoggedAt < RANGE_WAIT_LOG_MS) return;
  _rangeWaitLoggedAt = now;
  const byTable = new Map();
  for (const w of rangeWait.values()) if (now - w.since >= RANGE_WAIT_MIN_MS) {
    if (!byTable.has(w.table)) byTable.set(w.table, []);
    byTable.get(w.table).push(w);
  }
  for (const [table, ws] of byTable) {
    ws.sort((a, b) => a.since - b.since);
    const parts = ws.slice(0, 6).map((w) => `${w.flavor} [${w.lo}..${w.hi}] from ${peerLabel(w.peerId)}: ${w.reason}${w.detail ? ` (${w.detail})` : ''}, ${Math.round((now - w.since) / 60000)} min`);
    persistP2p('info', `range wait ${shortTable(table)}: ${ws.length} range(s) waiting >= ${RANGE_WAIT_MIN_MS / 60000} min; ${parts.join('; ')}${ws.length > 6 ? '; ...' : ''}`);
  }
}
const lastAttemptTF = new Map();             // table:flavor → ms of last auto-download dispatch.
                                             // Rate-limits retries INCLUDING failed/timed-out analyses,
                                             // and survives invalidateStalePeerAnalysis (which clears
                                             // failedDlKeys on peer re-seed). Without this, a large ids
                                             // file whose snap:analyze times out is re-downloaded every
                                             // tick → starves capture+snapshot. Persisted to _meta.

// STABILIZE MODE — temporary diagnostic kill switch (pair with scheduler.js).
// When true, autoCreateSeeds() is a no-op: NO seed dumps (snapshotDump SELECT *
// scans) run, so the DB isn't hammered by seed creation. Used to isolate the
// recurring ERRORDATA_STACK_SIZE/Aborted() crash. Re-enable (false) to restore
// P2P seeding once the trigger is fixed.
const STABILIZE_MODE = false;

// ---- Per-table auto-download config ----
// { [tableName]: { enabled, flavors: ['ids'|'data'], minDiffRows, minIntervalMs } }
// DATA TOO (2026-10-09, user: "we trust dev-b, we auto download everything dev-b offers"). The default was
// ['ids'] only: a trusted peer's tables were ANALYZED every 2h (e.g. 335k yad2 recs rows only it has) and
// never pulled — 0 data downloads ever. Auto-download is already limited to PEER-WIDE-TRUSTED peers
// (scheduleAutoDownloads), so the default now fetches 'data' as well; a data pull still requires an ids
// analysis showing >= minDiffRows new/newer rows (computeDownloadQueue), so it is never a blind full copy.
// A CODE default, not a _meta setting, so it survives a DB wipe by construction; _meta.p2p_auto_download
// can still narrow it per table.
const AUTO_DL_TABLE_DEFAULTS = { enabled: true, flavors: ['ids', 'data'], minDiffRows: 200, minIntervalMs: 120 * 60 * 1000 };
let autoDownloadConfig = {};  // populated from _meta on init

function getTableDlConfig(tableName) {
  const cfg = { ...AUTO_DL_TABLE_DEFAULTS, ...(autoDownloadConfig[tableName] || {}) };
  if (!tableInConsumerScope(tableName)) cfg.enabled = false;   // outside a scoped consumer's tables, from any peer
  return cfg;
}

// Injected by init()
let _queryWorker = null;   // (sql, params) → { rows, ... }
let _queryWorkerLow = null; // low-priority variant for seed streaming (won't starve downloads)
let _execWorker = null;    // run worker command (type, payload) → result

// Refresh the enabled-app view from the worker: which app slugs are enabled, their table prefixes, and
// the table_name → slug routing map. `snap:tables` runs refreshSnapshotTables first (driven by
// enabledScraperRuntimes → WHERE enabled=1), so byApp is EXACTLY the locally-enabled app set. This is
// the single source of truth for which data rooms to join and which room a seed belongs to. Returns
// [{ app, prefix, tables[] }]. Also (re)builds the module-level tableToApp map. Empty on error → callers
// treat as "unknown, stay conservative".
async function refreshEnabledApps() {
  try {
    const tr = await _execWorker('snap:tables', {});
    // Keep the seed-dump key metadata in sync (used by the transfer layer), same as the old refresh did.
    if (tr?.keyMeta) setSnapshotTables(tr.keyMeta);
    else if (tr?.tables) setSnapshotTables(tr.tables);
    const byApp = Array.isArray(tr?.byApp) ? tr.byApp : [];
    tableToApp.clear();
    for (const a of byApp) for (const t of (a.tables || [])) tableToApp.set(t, a.app);
    return byApp;
  } catch (e) {
    logMsg(`refreshEnabledApps failed: ${e.message}`);
    return [];
  }
}

// The set of app slugs we currently have a DATA room for.
function joinedDataSlugs() { return new Set(dataRooms.keys()); }

// peerId → signature of the last catalog we persisted via recordPeerScrapers. A peer re-broadcasts
// its FULL catalog every HEARTBEAT_MS (30s); without change-detection that fired N serial high-
// priority upserts every 30s per peer, re-writing IDENTICAL rows and starving capture+snapshot on
// the single SQLite connection (SELECT 1 timed out 15-26s in bursts). We now skip the write entirely
// when the advertised (slug, head, objectCount) set is unchanged — the common case.
const _recordedScraperSig = new Map();

// ---- Logging ----

const LOG_MAX = 500;
const logRing = [];        // [{ ts, msg, key }]
const _logKeyIndex = new Map();  // key → index into logRing (for in-place updates)

// logMsg(msg) — append a new log line.
// logMsg(msg, key) — UPDATE-IN-PLACE: if a prior line with the same key exists in
// the ring, replace its text instead of appending. Used for high-frequency
// progress lines ("360,000 / 950,000 rows streamed" → "365,000 / …") so they
// refresh one line in the dashboard log rather than flooding it. The console
// (browser devtools) can't rewrite a line, so it still logs each update there.
function logMsg(msg, key) {
  const ts = new Date().toLocaleTimeString('en-GB', { hour12: false });

  if (key && _logKeyIndex.has(key)) {
    // Find the existing entry by key and update it in place.
    const idx = logRing.findIndex(e => e.key === key);
    if (idx !== -1) {
      logRing[idx] = { ts, msg, key };
      console.log(`[p2p] ${msg}`);
      broadcastState();
      return;
    }
    // Stale index (entry rotated out of the ring) — fall through to append.
    _logKeyIndex.delete(key);
  }

  const entry = { ts, msg, key };
  logRing.push(entry);
  if (key) _logKeyIndex.set(key, true);
  while (logRing.length > LOG_MAX) {
    const dropped = logRing.shift();
    if (dropped?.key) _logKeyIndex.delete(dropped.key);
  }
  console.log(`[p2p] ${msg}`);
  broadcastState();
}

/** Resolve a Trystero peerId to its user label or display name, else truncated ID */
function peerLabel(peerId) {
  const dn = peerDisplayName(peerId);   // advertised on the discovery channel (else a data room's catalog)
  // Prefer user-assigned label (keyed by displayName), then displayName, then truncated ID
  if (dn && peerLabels.has(dn)) return peerLabels.get(dn);
  return dn || peerId.slice(0, 8);
}

/** Short human-readable table name: "yad2_vehicles_cars_results_all_snapshot" → "vehicles_cars_results" */
function shortTable(t) {
  if (!t) return '?';
  return t.replace(/_all_snapshot$/, '').replace(/_all$/, '');
}

// Parse a downloaded transfer filename → { table, flavor } | null.
// Handles the per-dlKey prefix added at download time: downloaded files are named
// "<sanitized-dlKey>__<table>.<flavor>.jsonl.zst" (unique per peer+seed to avoid
// concurrent-download collisions). Strips an optional "...__" prefix first, then
// matches "<table>.<ids|data>.".
function parseTransferName(fileName) {
  if (!fileName) return null;
  const base = fileName.includes('__') ? fileName.slice(fileName.lastIndexOf('__') + 2) : fileName;
  const m = base.match(/^([^.]+)\.(ids|data)\./);
  return m ? { table: m[1], flavor: m[2] } : null;
}

// ---- State broadcast ----

function getState() {
  const seeds = [];
  for (const [seedId, entry] of activeTorrents) {
    const m = entry.seedMeta;
    const stats = seedStats.get(seedId);
    seeds.push({
      id: seedId,
      table: m.table_name,
      flavor: m.flavor,
      rows: m.row_count,
      timeFrom: m.time_from,
      timeTo: m.time_to,
      createdAt: m.created_at,
      magnet: entry.torrent?.magnetURI || null,
      numPeers: entry.torrent?.numPeers || 0,
      uploaded: entry.torrent?.uploaded || 0,
      uploadSpeed: entry.torrent?.uploadSpeed || 0,
      size: entry.torrent?.length || 0,
      wires: stats?.wires || 0,
    });
  }

  const downloads = [];
  for (const [dlKey, info] of activeDownloads) {
    const torrent = info.torrent || info;  // backward compat if raw torrent
    downloads.push({
      dlKey,
      downloaded: torrent.downloaded,
      total: torrent.length,
      progress: torrent.progress,
      downloadSpeed: torrent.downloadSpeed,
      numPeers: torrent.numPeers,
      phase: info.phase || (torrent.downloaded > 0 ? 'downloading' : 'connecting'),
      table: info.table || '',
      flavor: info.flavor || '',
    });
  }
  // Finished downloads whose file is being analyzed/ingested (stagedInUse): still work in progress, so still listed.
  for (const [fileName, u] of stagedInUse) {
    if (activeDownloads.has(u.dlKey) || downloads.some((d) => d.dlKey === u.dlKey)) continue;   // one row per dlKey (the UI keys on it)
    downloads.push({ dlKey: u.dlKey, fileName, progress: 1, downloadSpeed: 0, numPeers: 0, phase: u.phase,
      since: u.since, table: u.table, flavor: u.flavor });
  }

  // Recompose the flat per-peer view the dashboard expects, from the split channels: engine info
  // (displayName, scrapers) from the DISCOVERY channel + seeds aggregated across every DATA room this
  // peer is in. A peer may be in discovery only (no shared data apps), a data room only (rare), or both.
  const peers = {};
  const ensurePeer = (peerId) => (peers[peerId] ||= { displayName: null, scrapers: [], seeds: [], tables: [], firstSeenAt: null, lastSeenAt: null });
  const bumpSeen = (p, entry) => {
    if (entry.firstSeenAt && (!p.firstSeenAt || entry.firstSeenAt < p.firstSeenAt)) p.firstSeenAt = entry.firstSeenAt;
    if (entry.lastSeenAt && (!p.lastSeenAt || entry.lastSeenAt > p.lastSeenAt)) p.lastSeenAt = entry.lastSeenAt;
  };
  for (const [peerId, entry] of discPeers) {
    const p = ensurePeer(peerId);
    p.displayName = entry.displayName || p.displayName;
    p.scrapers = entry.scrapers || [];
    bumpSeen(p, entry);
  }
  for (const [, peerMap] of dataPeers) {
    for (const [peerId, entry] of peerMap) {
      const p = ensurePeer(peerId);
      if (entry.displayName && !p.displayName) p.displayName = entry.displayName;
      if (entry.seeds?.length) p.seeds.push(...entry.seeds);
      if (entry.tables?.length) p.tables.push(...entry.tables);
      bumpSeen(p, entry);
    }
  }

  // Auto-download analysis results — indexed by dlKey and by table:flavor
  // ONLY PRESENT PEERS BY dlKey (2026-11-21). analyzeResults keeps the newest analysis of every content a departed peer
  // id ever seeded (compactAnalyzeResults), and dev-a's id rotates about hourly: 606 entries from 59 peer ids, 13 MB,
  // of which the 22 of the one present peer are all the dashboard can look up by dlKey. Shipping all of them made every
  // p2p:get-state and p2p:state broadcast 14 MB, and CDP readers (tools/peer-heads.mjs, so app-sync-monitor) failed on
  // the reply. Departed peers' results still count by content in computeDownloadQueue and in the table:flavor index.
  const present = new Set(discPeers.keys());
  for (const m of dataPeers.values()) for (const id of m.keys()) present.add(id);
  const peerSeedResults = {};
  const peerSeedResultsByTF = {};  // "table:flavor" → result (latest wins, peer-agnostic)
  for (const [dlKey, r] of analyzeResults) {
    if (present.has(dlKey.slice(0, dlKey.indexOf(':')))) peerSeedResults[dlKey] = r;
    // Extract table+flavor from fileName (e.g. "yad2_vehicles_cars_results_all_snapshot.ids.jsonl.zst")
    if (r.fileName) {
      const m = parseTransferName(r.fileName);
      if (m) {
        const tfKey = `${m.table}:${m.flavor}`;
        // Keep latest (by analyzedAt)
        const prev = peerSeedResultsByTF[tfKey];
        if (!prev || (r.analyzedAt && (!prev.analyzedAt || r.analyzedAt > prev.analyzedAt))) {
          peerSeedResultsByTF[tfKey] = r;
        }
      }
    }
  }

  // Download queue: pending candidates with their queue position
  const dlQueue = computeDownloadQueue().map((c, i) => ({
    dlKey: c.dlKey,
    position: i + 1,
    peerId: c.peerId,
    table: c.seed.table,
    flavor: c.seed.flavor,
    rows: c.rows,
    boosted: c.boosted,
  }));

  return {
    active: discRoom !== null || pubRoom !== null,   // a public-only install (no trust group) is active too
    publicCodeRoom: pubRoom !== null,
    selfId,
    displayName,
    localCatalog: localEngineCatalog,   // back-compat: engine catalog is our advertised identity now
    peers,
    // Resolve displayName-keyed labels to peerId-keyed for the dashboard (displayName is on discovery)
    peerLabels: (() => {
      const resolved = {};
      for (const [peerId, entry] of discPeers) {
        const dn = entry.displayName;
        if (dn && peerLabels.has(dn)) resolved[peerId] = peerLabels.get(dn);
      }
      return resolved;
    })(),
    seeds,
    seeding: [...activeTorrents.keys()],
    downloads,
    dlQueue,
    peerSeedResults,
    peerSeedResultsByTF,
    log: logRing.slice(-100).map(e => `[${e.ts}] ${e.msg}`),
    autoReseedConfig,
    autoDownloadConfig,
  };
}

// THE BROADCAST IS SLIM (2026-11-23, #351). Each analysis result carries a 500-bin file histogram per table, and with
// 861 results on dev-b that was 17.6 of the state's 19.1 MB. broadcastState() sent all of it to every extension page
// on each of its 60 triggers. Chrome's memory-infra heap profile then showed 3.8 GB of native malloc on the extension
// renderer's main thread in 199 blocks of ~19 MB (the state's size), growing ~70 MB/min until the renderer crashed
// (10:52Z and 12:42Z). Every state message (the broadcast AND p2p:get-state) now leaves the histograms out
// (fileHistOmitted marks where; each result carries its dlKey). A view that draws one asks p2p:get-analysis for that
// one result (~20 KB). Asking for the full state on every new result put the 19 MB straight back (rev 1, 14:50Z).
function slimState(st) {
  const keyOf = new Map(Object.entries(st.peerSeedResults || {}).map(([k, r]) => [r, k]));   // result -> its dlKey
  const slim = (results) => {
    const out = {};
    for (const [k, r0] of Object.entries(results || {})) {
      const r = r0 && typeof r0 === 'object' ? { ...r0, dlKey: keyOf.get(r0) ?? k } : r0;
      const tables = r?.stats?.tables;
      if (!tables) { out[k] = r; continue; }
      const t2 = {};
      for (const [t, ts] of Object.entries(tables)) {
        if (ts && ts.fileHist) { const { fileHist, ...rest } = ts; t2[t] = { ...rest, fileHistOmitted: true }; } else t2[t] = ts;
      }
      out[k] = { ...r, stats: { ...r.stats, tables: t2 } };
    }
    return out;
  };
  return { ...st, slim: true, peerSeedResults: slim(st.peerSeedResults), peerSeedResultsByTF: slim(st.peerSeedResultsByTF) };
}

let _broadcastPending = false;
function broadcastState() {
  if (_broadcastPending) return;
  _broadcastPending = true;
  setTimeout(() => {
    _broadcastPending = false;
    try {
      chrome.runtime.sendMessage({
        type: 'p2p:state',
        state: slimState(getState()),
      }).catch(() => {}); // No listeners = ok
    } catch {}
  }, 200);
}

// ---- Catalog ----

let _requestScraperRepo = null;  // (peerId, slug) → request a peer's scraper repo
let _requestPeerGraph = null;    // (peerId, slug) → Promise<graph>  (genealogy analyze)
const _graphWaiters = new Map(); // reqId → resolver
let _graphReqSeq = 1;
let requestBundleFrom = null;    // (peerId, slug) → Promise<bundle>  (clone transfer)
const _bundleWaiters = new Map();// "peerId:slug" → resolver (raw bundle for clone); .touch() re-arms its timeout
const _bundleServing = new Set();// "peerId:slug" bundles being sent right now (one at a time per pair)

// ENGINE (discovery) catalog: which app/engine CODE repos we offer. No data/seeds here. Advertised on
// the discovery room to EVERY peer. Only enabled apps + the engine repo (isEngine, for autoupdate/
// genealogy) are listed — a disabled app is invisible (neither code here nor data on any room).
let _lastCatalogSig = null;   // declared above its use: `let` is not hoisted (TDZ)
async function refreshEngineCatalog() {
  let scrapers = [];
  // SHARE DISABLED APPS' CODE TOO, WHEN ASKED (2026-08-04). `_meta.p2p_share_disabled_apps = '1'`
  // widens this catalog to every app repo, enabled or not.
  //
  // WHY THIS IS SAFE, AND WHY IT IS A SEPARATE FLAG FROM `enabled`:
  // this catalog carries CODE REPOS ONLY — no seeds, no rows, no data (see the comment above). A
  // peer's collected DATA rides on the per-app DATA ROOMS, which are built from refreshEnabledApps()
  // and are NOT touched by this flag, so a disabled app still shares nothing it has collected.
  // Widening this is therefore a distribution decision ("let peers install this app"), not a privacy
  // one ("let peers read what this app captured").
  //
  // The problem it solves: an app you have imported but not enabled is INVISIBLE to peers, so it
  // cannot be seeded onward — a fresh consumer could never receive an app that nobody happens to be
  // running right now. That makes the app graph depend on who is actively collecting, which is not
  // what distribution should mean.
  // DEFAULT OFF: absent key => old behaviour (enabled apps + engine only). Only an explicit '1' opts in.
  let shareDisabled = false;
  try {
    const r = await _queryWorker(`SELECT value FROM _meta WHERE key = 'p2p_share_disabled_apps'`, []);
    shareDisabled = String(r?.rows?.[0]?.value ?? '0') === '1';
  } catch { shareDisabled = false; }   // unreadable DB => keep the narrow, safe default
  try {
    const sres = await _execWorker('scraper:list-summaries', {});
    scrapers = (sres?.scrapers || []).filter(s => s.isEngine || s.enabled || shareDisabled);
  } catch { /* older worker / no scrapers — advertise none */ }
  // Log the count ONLY when it changes: this runs on every heartbeat, so logging unconditionally
  // would bury the log. A change here is exactly what you want to see after flipping the flag or
  // enabling/disabling an app — without it there is no way to confirm the catalog actually widened
  // (module scope means it cannot be probed from outside).
  const sig = scrapers.map(x => x.slug || x.id).sort().join(',');
  if (sig !== _lastCatalogSig) {
    _lastCatalogSig = sig;
    logMsg(`engine catalog now advertises ${scrapers.length}: ${sig || '(none)'}${shareDisabled ? ' [incl. disabled]' : ''}`);
  }
  localEngineCatalog = { displayName, scrapers };
}

// snap:catalog (all-tables stats: min/max/count) is EXPENSIVE — it must NOT run per-app per heartbeat.
// Cache it with a TTL; refreshDataCatalog reads the cache instead of re-querying. (Regression fixed:
// with N data rooms, calling snap:catalog inside each refreshDataCatalog every 30s queued up 15-22s
// waits that starved capture. Now it runs at most once per SNAP_CATALOG_TTL_MS across all apps.)
let _snapCatalogCache = null;         // { tables:[{name,rows,minSeen,maxSeen}], at:ms }
const SNAP_CATALOG_TTL_MS = 5 * 60 * 1000;
async function getSnapCatalogTables(force = false) {
  if (!force && _snapCatalogCache && (Date.now() - _snapCatalogCache.at) < SNAP_CATALOG_TTL_MS) return _snapCatalogCache.tables;
  if (!seedActivationDone) return _snapCatalogCache?.tables || [];        // skip during heavy activation
  try {
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('catalog query timed out (10s)')), 10_000));
    const result = await Promise.race([_execWorker('snap:catalog', {}), timeout]);
    _snapCatalogCache = { tables: (result.tables || []).map(t => ({ name: t.name, rows: t.rows, minSeen: t.minSeen, maxSeen: t.maxSeen, producedBySha: t.producedBySha || null, producedByEngineSha: t.producedByEngineSha || null })), at: Date.now() };
  } catch (err) { logMsg(`snap:catalog refresh error: ${err.message}`); }
  return _snapCatalogCache?.tables || [];
}

// PER-APP DATA catalog: the seed data for ONE app, advertised ONLY on that app's data room (so peers
// without the app enabled never see it). Builds from activeTorrents whose table routes to `slug` via
// tableToApp. `tables` are the app's snapshot rows (for the Network UI), read from the cached catalog.
// No cross-app data ever mixes. CHEAP: no DB query here — the seeds come from in-memory activeTorrents
// and the table stats from the TTL-cached snap:catalog.
async function refreshDataCatalog(slug) {
  const seeds = [];
  for (const [seedId, entry] of activeTorrents) {
    const m = entry.seedMeta;
    if (tableToApp.get(m.table_name) !== slug) continue;   // not this app's data
    // D6: a chunked table advertises only its open TAIL in the legacy seeds[] (old peers keep getting every new row
    // and see one seed per table:flavor). Closed ranges get their own field in CL-5.
    if (Number(m.range_closed) === 1 || deltaRanges.has(seedId)) continue;   // deltas go in rangeSeeds[] only (#20)
    seeds.push({
      id: seedId, table: m.table_name, flavor: m.flavor, rows: m.row_count,
      timeFrom: m.time_from, timeTo: m.time_to, createdAt: m.created_at,
      magnet: entry.torrent?.magnetURI || null, size: entry.torrent?.length || 0,
    });
  }
  const allTables = await getSnapCatalogTables();
  const tables = allTables.filter(t => tableToApp.get(t.name) === slug);
  localDataCatalogs.set(slug, { displayName, seeds, rangeSeeds: rangeSeedEntries(slug), tables });
}

// CATALOG v2 (CL-5): our CLOSED ranges for one app, in a field old-code peers ignore (D6). A hot range carries its
// magnet; a cold one only its stored infohash (null if it was never built) — a downloader that wants it asks with
// 'seedwant' (CL-9). pairInfohash = the other flavor of the same [lo..hi], so a downloader can match a data range to
// the analysis of ITS OWN ids range. In-memory only.
function rangeSeedEntries(slug) {
  const ihOf = (id, s) => activeTorrents.get(id)?.torrent?.infoHash || s.infohash || null;
  const out = [];
  for (const [id, s, delta] of [...[...closedRanges].map(([i, x]) => [i, x, false]), ...[...deltaRanges].map(([i, x]) => [i, x, true])]) {
    if (tableToApp.get(s.table_name) !== slug) continue;
    const hot = activeTorrents.get(id);
    if (delta && !hot) continue;   // a delta is only ever served hot; not built yet = nothing to offer
    if (!hot && s.row_count != null && Number(s.row_count) === 0) continue;   // an empty closed range: nothing to serve (#351)
    let pairInfohash = null;
    for (const [pid, p] of (delta ? deltaRanges : closedRanges)) {
      if (pid !== id && p.table_name === s.table_name && p.flavor !== s.flavor
          && Number(p.range_lo) === Number(s.range_lo) && Number(p.max_rowid) === Number(s.max_rowid)) { pairInfohash = ihOf(pid, p); break; }
    }
    out.push({
      id, table: s.table_name, flavor: s.flavor, lo: Number(s.range_lo), hi: Number(s.max_rowid), rows: s.row_count,
      createdAt: s.created_at, infohash: ihOf(id, s), pairInfohash,
      magnet: hot?.torrent?.magnetURI || null, size: hot?.torrent?.length || Number(s.byte_size) || 0, cold: !hot,
      ...(delta ? { delta: true } : {}),
    });
  }
  return out;
}

// Broadcast the engine catalog on discovery + each enabled app's data catalog on its data room.
// A missing room = silent no-advertise, so we log per-room seed counts for observability.
function broadcastAllCatalogs() {
  // gated + public code rooms; a zip room gets only the zip's apps + engine (#37)
  if (localEngineCatalog) for (const [kind, acts] of _codeRooms) acts.catalog.send(engineCatalogForGate(entryOfKind(kind), localEngineCatalog));
  const slugs = new Set(dataCatalogActions.keys());
  for (const [, z] of _zipRooms) for (const slug of z.data.keys()) slugs.add(slug);
  for (const slug of slugs) sendDataCatalog(slug);
}

// Rebuild + broadcast everything: engine catalog + every joined app's data catalog. Used by the
// heartbeat and after any enable/disable/receive that changes what we offer.
async function refreshAllCatalogs() {
  await refreshEngineCatalog();
  const slugs = new Set(dataRooms.keys());
  for (const [, z] of _zipRooms) for (const slug of z.data.keys()) slugs.add(slug);
  for (const slug of slugs) await refreshDataCatalog(slug);
}

// ---- Heartbeat: periodic re-broadcast + stale peer pruning ----

let _zipMembersUpAt = 0;
function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    // The HEARTBEAT must be CHEAP: just RE-BROADCAST the already-built catalogs (pure in-memory, no DB)
    // so peers know we're alive. The DB-heavy work — reconciling data rooms (snap:tables) and rebuilding
    // catalogs (scraper:list-summaries + snap:catalog) — runs on a MUCH slower reconcile timer (below),
    // NOT here. (Regression: doing syncDataRooms()+refreshAllCatalogs() every 30s fired 3 heavy worker
    // calls per heartbeat that couldn't drain in time and piled up to 40s+ queue waits, starving capture.
    // Room membership + scraper list change RARELY, and enable/disable already reconciles immediately.)
    broadcastAllCatalogs();

    // Prune peers that haven't sent an update in PEER_STALE_MS, across discovery + all data rooms.
    const now = Date.now();
    const stale = (m, label) => {
      const last = m.lastSeenAt ? new Date(m.lastSeenAt).getTime() : 0;
      return now - last > PEER_STALE_MS;
    };
    for (const [peerId, entry] of discPeers) {
      if (stale(entry)) { logMsg(`pruning stale disc peer ${peerLabel(peerId)}`); discPeers.delete(peerId); }
    }
    for (const [slug, peers] of dataPeers) {
      for (const [peerId, entry] of peers) {
        if (stale(entry)) { logMsg(`pruning stale ${slug} peer ${peerLabel(peerId)}`); peers.delete(peerId); }
      }
    }
    // Persist per-seed serve counters (bytes / connections / completes / peers)
    flushAllSeedStats().catch(() => {});
    broadcastState();

    // Cheap in-memory dispatch tick: re-drive the auto-download queue so a transiently-failed
    // download (watchdog, 0 progress) is re-picked after TRANSIENT_RETRY_MS without waiting for a
    // new catalog. computeDownloadQueue/scheduleAutoDownloads do NO DB work, so this is heartbeat-safe.
    scheduleAutoDownloads();
    // A child reports the members below it to its parent every ~10 min (one small read; #37 attribution).
    if (now - _zipMembersUpAt > 600_000) {
      _zipMembersUpAt = now;
      for (const e of _zipEntryByLabel.values()) if (e.role === 'child') sendZipMembersUp(e).catch(() => {});
    }
  }, HEARTBEAT_MS);
}

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

// SLOW reconcile (5 min): the DB-heavy work kept OUT of the 30s heartbeat. Reconciles data-room
// membership with currently-enabled apps (snap:tables) and rebuilds+broadcasts catalogs
// (scraper:list-summaries + cached snap:catalog). Also self-heals the boot case where startP2P ran
// while the DB was offline (no rooms joined). Guarded so a slow run can't overlap the next tick.
let _reconciling = false;
async function reconcileP2P() {
  if (_reconciling || !wtClient) return;   // P2P running (gated rooms, or only the public code room)
  _reconciling = true;
  try {
    await syncDataRooms();
    await refreshAllCatalogs();
    broadcastAllCatalogs();
    await loadRangeDone();   // picks up an app upgrade (a 'partial' range verdict is retried under a new app rev)
  } catch (e) { logMsg(`reconcile failed: ${e.message}`); }
  finally { _reconciling = false; }
}
function startReconcile() {
  stopReconcile();
  // Fire an EARLY reconcile ~20s after start so the boot case (DB was offline during startP2P → no rooms
  // joined) self-heals quickly, without the DB-heavy work landing right on the busy boot. Then settle to
  // the slow 5-min cadence.
  setTimeout(() => { reconcileP2P().catch(() => {}); }, 20_000);
  reconcileTimer = setInterval(() => {
    reconcileP2P().catch(() => {});
    refreshServeThrottle().catch(() => {});
    regateRooms('periodic check (secrets written outside this module)').catch(() => {});
    syncPublicCodeRoom().catch(() => {});
    sweepIdleSeedFiles().catch(() => {});
  }, RECONCILE_MS);
}
function stopReconcile() {
  if (reconcileTimer) { clearInterval(reconcileTimer); reconcileTimer = null; }
}

// ---- Core P2P lifecycle ----

async function startP2P() {
  if (discRoom || wtClient) return;   // already running (a public-only install has no discRoom, only wtClient + the public room)

  // P2P master gate: while collecting, don't join the swarm at all (see P2P_DISABLED). No room, no
  // WebTorrent client, no serving → the seed-dump scans that wedge capture never run. Non-destructive.
  if (await refreshP2pGate()) { logMsg('P2P DISABLED (user setting p2p_enabled != 1) — not joining swarm; capture keeps a clean DB. Seeds retained, re-serve when re-enabled.'); return; }

  logMsg('starting P2P...');
  await loadExtraIceServers();

  // 1. Create WebTorrent client
  try {
    wtClient = new WebTorrent({
      tracker: {
        announce: WT_ANNOUNCE, rtcConfig: WT_RTC_CONFIG,
        // ONE WebRTC offer per tracker per torrent per announce (2026-10-08). The websocket tracker client
        // pre-creates min(numwant, 5) RTCPeerConnections per announce, each gathering its own TURN/TCP
        // allocation: 2 trackers x 16 seeded torrents x 5 = 160 relay sessions per round, torn down after
        // 50 s and re-made on the next announce. dev-a held ~150 TURN TCP sessions on dev-b's coturn at all
        // times (dev-b saw them as stale allocations) while moving almost no data. Our swarms are a handful
        // of trusted peers, so one offer per tracker reaches them; a peer that wants more simply announces.
        getAnnounceOpts: () => ({ numwant: 1 }),
      },
    });
    wtClient.on('error', err => {
      logMsg(`WebTorrent error: ${err.message}`);
    });
    logMsg('WebTorrent client created');
    pruneDownloadPieceStores();   // orphaned download piece folders from earlier sessions (no download is active yet)
    setTimeout(() => recoverStagedDownloads(), 120_000);   // finished downloads a restart cut off before ingest
  } catch (err) {
    logMsg(`WebTorrent init failed: ${err.message}`);
    throw err;
  }

  // 2. Learn enabled apps + build the engine (discovery) catalog. Also seeds tableToApp so seeds route
  //    to the right data room.
  logMsg('fetching enabled apps + engine catalog...');
  const enabledApps = await refreshEnabledApps();
  await refreshEngineCatalog();
  logMsg(`engine catalog: ${localEngineCatalog?.scrapers?.length || 0} scrapers; enabled data apps: ${enabledApps.map(a => a.app).join(', ') || '(none)'}`);

  // 3+4. Discovery room (engine catalog + bundle/graph/log transfer) and trust groups: joinDiscoveryRoom().
  await computeRoomGate();
  if (!_roomGate) persistP2p('warn', 'P2P: no trust group configured, so no gated discovery/data rooms: no DATA is shared or received (add a trust secret for that). App code still goes through the public code room.');
  joinDiscoveryRoom();
  await joinPublicCodeRoom();   // 4e. public code room (no secret needed): code only

  // 5. Join a DATA room for each locally-enabled app (per-app subscription: a disabled/absent app's
  //    data room is never joined, so we never send OR receive its seeds).
  await syncDataRooms();

  // 6. Broadcast everything + start the (cheap) heartbeat and the (slow, DB-heavy) reconcile.
  await refreshAllCatalogs();
  broadcastAllCatalogs();
  startHeartbeat();
  startReconcile();
  startRoomWatchdog();
  logMsg(`connected as ${selfId.slice(0, 8)}, waiting for peers...`);
  broadcastState();
}

// Join a DATA room for `slug` (idempotent). The room carries only THIS app's seeds. Sets up its own
// catalog action, per-app onMessage (data-side consumers: invalidate-stale + auto-download), and peer
// lifecycle. A peer without the app never calls this, so it's never in the room and never receives the
// app's advertisements.
// ROOM WATCHDOG (2026-10-20, board #31). Two ways a room died and only a Chrome restart revived it:
//  (a) all rooms: dev-b applied dev-a's offer and closed the connection before answering (00:51-01:10Z), 0 peers
//      everywhere while WebTorrent still found dev-a;
//  (b) one room: dev-a's discovery room gave up after 4 handshake timeouts and never retried (01:26-01:45Z),
//      while the data rooms worked, so no engine catalog either way (rev discovery, p2p-heal blind).
// Trystero does not retry a room that failed its handshakes, and kickAnnounce only re-announces to the trackers.
// So every 60 s: a peer present in a data room but absent from discovery for 3 min -> leave + rejoin discovery;
// a peer once verified in a trust group but no longer -> rejoin the trust rooms; no peer in ANY room for 10 min
// while trust groups are configured -> rejoin every room. Each with its own backoff (doubling to 30 min).
const _trustVerifiedNames = new Set();   // display names that proved the secret this session
// ...and their peer ids. A peer usually proves the secret ~1 s after joining, BEFORE its catalog has told us its display
// name (11-10: dev-b verified 16:55:17Z with no name yet), so the name set alone stayed empty and the watchdog never
// saw a peer missing from the trust room (#20/2 forced trust-room test, 08:52Z: no rejoin in 20 min).
const _trustVerifiedIds = new Set();
let _roomWd = null;
const _rwApp = new Map();   // app slug -> { n: minutes a trusted peer is missing from that room, next: ms } (rule d)
const _rw = { disc: 0, trust: 0, data: 0, empty: 0, next: { disc: 0, trust: 0, data: 0, all: 0 }, back: { disc: 60e3, trust: 60e3, data: 120e3, all: 300e3 } };
function startRoomWatchdog() {
  if (_roomWd) return;
  _roomWd = setInterval(() => { try { roomWatchdogTick(); } catch (e) { logMsg(`room watchdog: ${e.message}`); } }, 60_000);
}
function stopRoomWatchdog() { if (_roomWd) { clearInterval(_roomWd); _roomWd = null; } }
function _rwFire(kind, why, fn) {
  const now = Date.now();
  if (now < _rw.next[kind]) return;
  try { persistP2p('warn', `room watchdog (${kind}): ${relayProbeSummary()}`); } catch {}
  persistP2p('warn', `room watchdog: rejoining ${kind} — ${why} (next allowed in ${Math.round(_rw.back[kind] / 60e3)} min)`);
  logMsg(`room watchdog: rejoining ${kind} — ${why}`);
  _rw.next[kind] = now + _rw.back[kind];
  _rw.back[kind] = Math.min(_rw.back[kind] * 2, 30 * 60e3);
  try { fn(); } catch (e) { persistP2p('error', `room watchdog: rejoin ${kind} failed — ${e.message}`); }
  // ANNOUNCE AFTER A REJOIN (2026-10-20 03:47Z): our throttle patch makes rooms re-announce only every 30 min, so a
  // rejoin whose join burst the other side missed stayed undiscovered (45 s capture after a rejoin: 0 Nostr EVENTs
  // sent). A forced announce found dev-a at once; do it twice, after the joins settle and a minute later.
  setTimeout(() => kickAnnounce(`room watchdog: after rejoin ${kind}`), 5_000);
  setTimeout(() => kickAnnounce(`room watchdog: after rejoin ${kind} (+60 s)`), 60_000);
}
function rejoinDiscoveryRoom() {
  try { discRoom?.leave(); } catch {}
  discRoom = null; _discCatalogAction = null;
  joinDiscoveryRoom();   // re-creates the room and every action/handler; catalogs go out on peer join
}
function rejoinTrustRooms() {
  leaveTrustRooms();
  syncTrustRooms().catch((e) => logMsg(`trust groups: ${e?.message || e}`));
}
function rejoinAllRooms() {
  // Rejoining the rooms alone did NOT recover failure (a): reproduced 02:17Z, every handshake still timed out with
  // 'PC closed before connect … srd=offer@stable'. The rooms share Trystero's nostr relay sockets, and a socket that
  // is half-open (never fires onclose) is never reconnected, so every room keeps signalling into it until a fresh
  // page (Chrome restart). Record their states, then CLOSE them all: makeSocket's onclose reconnects each with a
  // fresh WebSocket and re-subscribes on open.
  try {
    const socks = getRelaySockets();
    const st = Object.entries(socks).map(([url, ws]) => `${url.replace(/^wss:\/\//, '')}=${ws ? ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'][ws.readyState] : 'null'}`);
    persistP2p('warn', `room watchdog: relay sockets before reset: ${st.join(' ')}`);
    for (const [, ws] of Object.entries(socks)) { try { ws?.close(); } catch {} }
  } catch (e) { logMsg(`relay socket reset failed: ${e.message}`); }
  // The relay reset alone did not recover either (reproduced 02:41Z): the dead link is Trystero's shared peer
  // connection (see _trackedPCs). Close every connection; WebTorrent wires reconnect, Trystero renegotiates.
  persistP2p('warn', `room watchdog: closed ${closeAllPeerConnections()} peer connection(s) (stale shared peers get evicted)`);
  for (const slug of [...dataRooms.keys()]) leaveDataRoom(slug);
  leaveZipRooms();
  rejoinDiscoveryRoom();   // also re-syncs the trust rooms
  syncDataRooms().catch((e) => logMsg(`data rooms: ${e?.message || e}`));
}
function roomWatchdogTick() {
  // _trackedPCs holds strong refs (review by agent-a): drop closed connections every tick so the set only
  // ever holds live ones, instead of growing with every WebTorrent wire on a day the all-rooms rejoin never runs.
  for (const pc of _trackedPCs) if (pc.connectionState === 'closed' || pc.signalingState === 'closed') _trackedPCs.delete(pc);
  if (!discRoom || !wtClient) return;
  const now = Date.now();
  const fresh = (iso) => !!iso && now - Date.parse(iso) < 120_000;
  const inData = new Map();   // peerId -> displayName, seen in any data room in the last 2 min
  for (const [, m] of dataPeers) for (const [pid, e] of m) if (fresh(e?.lastSeenAt)) inData.set(pid, e?.displayName || null);
  const discFresh = (pid) => fresh(discPeers.get(pid)?.lastSeenAt);
  // (b) discovery dead while data rooms work
  const noDisc = [...inData.keys()].filter((pid) => !discFresh(pid));
  _rw.disc = noDisc.length ? _rw.disc + 1 : 0;
  if (!noDisc.length) _rw.back.disc = 60e3;
  // NO ESCALATION TO THE ALL-ROOMS RESET HERE (tried 946e456/aeca97a 10-29, reverted 10-30). Both peers run this
  // watchdog, and the all-rooms path closes every RTCPeerConnection, so one side's reset is the other side's
  // "established connection dropped" (Chrome logs PEER_REPORTED User-Initiated Abort) and its watchdog then resets
  // back: dev-a<->dev-b lost every link at 10-29 17:20Z (cutting #114 mid-transfer) and 10-30 10:38Z and 10:51Z.
  // A peer missing from discovery only gets a discovery rejoin; why its discovery handshakes fail is still open.
  if (_rw.disc >= 3) { _rwFire('disc', `${noDisc.map(peerLabel).join(', ')} in data rooms but no engine catalog for ${_rw.disc} min`, rejoinDiscoveryRoom); _rw.disc = 0; }
  // trust room dead for a peer that should be in it
  if (_trustRooms.size) {
    // Expected in the trust room: verified earlier this session, OR trusted peer-wide BY NAME (the dev trust file's
    // p2p_auto_pull rows) - after a restart nothing is "verified earlier", which is exactly dev-a's 01:26Z case.
    // Matched on the row itself, NOT autoPullRowMatchesPeer: that only accepts a label row for a peer that is already
    // in the trust room (isTrustGroupPeer), so it could never report a peer that had dropped out of it.
    const byName = (pid) => { const dn = peerDisplayName(pid); return _autoPull.rows.some((row) => row.slug === '*' && row.enabled && (row.peer_id === pid || (!!dn && row.peer_label === dn))); };
    const lost = [...inData.entries()].filter(([pid, dn]) => !_trustGroupPeers.has(pid) && (_trustVerifiedIds.has(pid) || (dn && _trustVerifiedNames.has(dn)) || byName(pid))).map(([pid]) => pid);
    _rw.trust = lost.length ? _rw.trust + 1 : 0;
    if (!lost.length) _rw.back.trust = 60e3;
    if (_rw.trust >= 3) { _rwFire('trust', `${lost.map(peerLabel).join(', ')} verified earlier but not in the trust room for ${_rw.trust} min`, rejoinTrustRooms); _rw.trust = 0; }
  }
  // (c) a trusted peer reachable in the trust room but in NO data room (2026-10-20 14:45-14:57Z on dev-b: dev-a was
  // verified in the trust room twice and sent its engine catalog, while every data-room handshake died with
  // ice=connected/conn=connecting at 25 s; rule (a) never fired because the peer WAS present elsewhere). Rejoining
  // rooms alone does not clear a stale shared connection, so this takes the all-rooms path (close every PC + rejoin).
  // ONE SIDE RESETS, NOT BOTH (2026-11-01). Both peers run this rule, and the all-rooms path closes every connection,
  // including the trust-room one and whatever handshake the OTHER side is in the middle of. After the 11-01 21:01Z dev-b
  // DB freeze both sides fired it every few minutes out of phase (dev-a 21:33:47Z, dev-b 21:28:17/21:31:17Z), so
  // neither data-room handshake ever survived: peer-b stayed out of every data room for 30+ min while verifying in
  // the trust room every few minutes. Same mutual-reset shape as the reverted 946e456 escalation. Tie-break on the
  // session ids both sides can see: only the peer whose selfId sorts LOWER resets; the other waits 3x as long (a
  // fallback in case the lower side runs an old build without this rule) before resetting itself.
  const noData = [..._trustGroupPeers.keys()].filter((pid) => isTrustGroupPeer(pid) && !inData.has(pid));
  _rw.data = noData.length && dataRooms.size ? _rw.data + 1 : 0;
  if (!noData.length) _rw.back.data = 120e3;
  const iReset = noData.some((pid) => selfId < pid);
  if (_rw.data >= (iReset ? 3 : 9)) { _rwFire('data', `${noData.map(peerLabel).join(', ')} in the trust room but in no data room for ${_rw.data} min${iReset ? '' : ' (the lower-id side did not reset)'}`, rejoinAllRooms); _rw.data = 0; }
  // (d) ONE APP ROOM DEAD (2026-11-05). After dev-a's 08:07Z restart dev-b was back in the engine data room and the
  // trust room within ~10 min, but the yad2/instagram/facebook/hulyo/lastminute rooms never re-formed (handshakes timed
  // out at 08:16-08:17Z). (c) didn't fire because the peer WAS in a data room (engine), and (a) didn't because a peer was
  // present. So for 50+ min each side advertised '0 seeds' to the other: P2P data sync down, every monitor green.
  // Now: a trusted peer fresh in some data room but absent from app room X for 3 min (9 for the higher-id side, as
  // in (c)) -> leave and rejoin room X only. No connection is closed, so it can't tear down the other side's rooms.
  // ONLY ROOMS THE PEER RUNS (2026-11-14). A peer joins data rooms for its enabled apps only, so a consumer scoped to
  // facebook (#57) is never in yad2/instagram/hulyo/lastminute. (d) took that for four dead rooms and rejoined them
  // every ~6 min while dev-a's scoped test consumers were up (22 rejoins 02:49-04:17Z 11-14). With the peer's engine
  // catalog in hand, it is expected only in rooms for the apps that catalog advertises as enabled; with no catalog
  // (discovery down too, the 11-05 case) it is expected everywhere, as before.
  const runsApp = (pid, slug) => {
    const cat = discPeers.get(pid);
    if (!cat || !Array.isArray(cat.scrapers)) return true;
    return cat.scrapers.some((x) => (x.slug || x.id) === slug && (x.isEngine || x.enabled !== false));
  };
  for (const slug of dataRooms.keys()) {
    const here = dataPeers.get(slug) || new Map();
    const missing = [...inData.keys()].filter((pid) => isTrustGroupPeer(pid) && runsApp(pid, slug) && !fresh(here.get(pid)?.lastSeenAt));
    const st = _rwApp.get(slug) || { n: 0, next: 0 };
    st.n = missing.length ? st.n + 1 : 0;
    const iFirst = missing.some((pid) => selfId < pid);
    if (st.n >= (iFirst ? 3 : 9) && now >= st.next) {
      persistP2p('warn', `room watchdog: rejoining data(${slug}): ${missing.map(peerLabel).join(', ')} in other data rooms but not in ${slug} for ${st.n} min`);
      try { leaveDataRoom(slug); joinDataRoom(slug); } catch (e) { logMsg(`rejoin data(${slug}): ${e.message}`); }
      st.n = 0; st.next = now + 5 * 60e3;
    }
    _rwApp.set(slug, st);
  }
  // (a) nothing in any room while trusted peers are expected. A peer present in the trust room counts as present:
  // that case is (c)'s, with its tie-break; (a) firing on top of it was dev-b's 21:34:17Z reset.
  const anyPeer = inData.size > 0 || [...discPeers.keys()].some(discFresh) || [..._trustGroupPeers.keys()].some(isTrustGroupPeer);
  _rw.empty = anyPeer ? 0 : _rw.empty + 1;
  if (anyPeer) _rw.back.all = 300e3;
  if (_rw.empty >= 10 && _trustRooms.size) { _rwFire('all', `no peer in any room for ${_rw.empty} min`, rejoinAllRooms); _rw.empty = 0; }
}

// DISCOVERY ROOM JOIN, callable again by the room watchdog (board #31): the room + every action/handler on it.
function joinDiscoveryRoom() {
  // 3. Join the DISCOVERY room (engine catalog + bundle/graph transfer). Everyone running P2P joins it.
  if (!_roomGate) { logMsg('discovery: no trust group configured, so no gated rooms: no data is shared (code goes through the public code room)'); return; }
  logMsg(`joining discovery room "${discRoomName()}"...`);
  // ROOM LIFECYCLE IS PERSISTED (2026-10-20, #5). The in-memory log keeps ~100 lines, mostly tracker announces,
  // so by the time a room was found silently not working its join lines were gone (twice on 10-20). The log
  // table now records joins, trust verification and engine-catalog arrivals (rate-limited, see below).
  persistP2p('info', `discovery: joining gated room (trust group '${_roomGate.label}')`);
  discRoom = joinRoom(roomCfg(), discRoomName(), {
    onJoinError: (details) => {
      logMsg(`discovery joinError: ${details.error} (appId=${details.appId}, room=${details.roomId})`);
      recordJoinError('discovery', details);
    },
  });

  // Log relay socket states after a short delay
  setTimeout(() => {
    try {
      const sockets = getRelaySockets();
      const entries = Object.entries(sockets);
      logMsg(`relay sockets: ${entries.length} relays`);
      for (const [url, ws] of entries) {
        const state = ws ? ['CONNECTING','OPEN','CLOSING','CLOSED'][ws.readyState] || ws.readyState : 'null';
        logMsg(`  ${url}: ${state}`);
      }
    } catch (e) {
      logMsg(`relay socket check failed: ${e.message}`);
    }
  }, 5000);

  const room = discRoom;   // bundle/graph/discovery actions below are created on the discovery room
  syncTrustRooms().catch((e) => logMsg(`trust groups: ${e?.message || e}`));

  // 4 / 4b / 4d. Engine catalog + code transfer (bundles, commit graphs): the same wiring as the public code room.
  wireCodeRoom(room, 'disc');
  if (isZipEntry(_roomGate.entry)) wireZipMembers(room, _roomGate.entry);   // the primary gate is a zip (#37)

  // 4c. ENCRYPTED OPERATIONAL LOG EXCHANGE.
  // Deliberately a REQUEST/RESPONSE pair on the DISCOVERY room, not a data room: engine logs are not
  // owned by any app, and a peer that shares no apps with us can still be worth comparing logs with
  // (that is the whole point — finding failures common across installs we cannot reach).
  //
  // The payload is ALWAYS an encrypted envelope. A peer without the master secret receives ciphertext
  // it cannot read — so gating on a flag alone is not what protects this, the encryption is.
  _reqLogsAction = room.makeAction('reqlogs');
  _sendLogsAction = room.makeAction('sendlogs');

  _reqLogsAction.onMessage = async (req, context) => {
    const peerId = context.peerId;
    try {
      // Refuse unless the USER turned sharing on here. Never infer consent from the fact that
      // someone asked, and never from us holding a key.
      const st = await _execWorker('log:share-state', {});
      if (!st?.enabled) return;
      const res = await _execWorker('log:export', {
        scope: req?.scope || '*',   // '*' = engine + every installed app (see log:export)
        sinceId: Number(req?.sinceId) || 0,
        limit: Math.min(Number(req?.limit) || 2000, 5000),
      });
      if (res?.error || !res?.envelope) return;
      _sendLogsAction.send({ envelope: res.envelope, count: res.count, maxId: res.maxId }, { target: peerId });
      logMsg(`sent ${res.count} encrypted log line(s) to ${peerLabel(peerId)}`);
    } catch (e) { logMsg(`log request from ${peerLabel(peerId)} failed: ${e.message}`); }
  };

  _sendLogsAction.onMessage = async (payload, context) => {
    const peerId = context.peerId;
    if (!payload?.envelope) return;
    try {
      const res = await _execWorker('log:import', { envelope: payload.envelope, peer: peerLabel(peerId) || peerId, peerId });
      if (res?.error) { logMsg(`log import from ${peerLabel(peerId)} REJECTED: ${res.error}`); return; }
      logMsg(`imported ${res.inserted || 0} log line(s) from ${peerLabel(peerId)}`);
    } catch (e) { logMsg(`log import from ${peerLabel(peerId)} failed: ${e.message}`); }
  };

  // DISCOVERY room peer lifecycle: on join, send our engine catalog to the newcomer.
  // Joins/leaves are PERSISTED (2026-10-22): disc-v1 flapped all afternoon (a peer's catalog once at join, then silence
  // until the watchdog rejoined) and the in-memory log had already rotated, so it was not possible to tell whether the
  // peer LEFT (its connection closed) or stayed but went silent.
  room.onPeerJoin = (peerId) => {
    logMsg(`disc peer ${peerLabel(peerId)} joined`);
    persistP2p('info', `discovery: peer ${peerLabel(peerId)} (${String(peerId).slice(0, 8)}) joined`);
    if (localEngineCatalog) _codeRooms.get('disc')?.catalog.send(engineCatalogForGate(_roomGate?.entry, localEngineCatalog), { target: peerId });
    broadcastState();
  };
  room.onPeerLeave = (peerId) => {
    logMsg(`disc peer ${peerLabel(peerId)} left`);
    const was = discPeers.get(peerId);
    persistP2p('info', `discovery: peer ${peerLabel(peerId)} (${String(peerId).slice(0, 8)}) left — last catalog ${was?.lastSeenAt || 'never'}`);
    discPeers.delete(peerId);
    broadcastState();
  };

}

// CODE-TRANSFER WIRING, shared by the gated discovery room ('disc') and the PUBLIC CODE ROOM ('pub', #185, the maintainer 11-23).
// Both carry the engine catalog and the code transfers (git bundles, commit graphs). Only 'disc' also carries the
// encrypted log exchange; data and seeds live in the gated data rooms. On 'pub': serving needs p2p_public_code (on
// unless '0') and goes through a one-at-a-time queue; a received bundle is taken only if we asked that peer for it;
// a stranger's catalog never triggers a download of an app we don't have.
function wireCodeRoom(room, kind) {
  const acts = {
    room,
    catalog: room.makeAction('engine'),
    reqBundle: room.makeAction('reqbundle'),
    sendBundle: room.makeAction('sendbundle'),
    reqGraph: room.makeAction('reqgraph'),
    sendGraph: room.makeAction('sendgraph'),
  };
  _codeRooms.set(kind, acts);
  if (kind === 'disc') _discCatalogAction = acts.catalog;
  // ZIP ROOMS (#37): the primary 'disc' room when the primary gate is a zip, or a side zip room ('zdisc:<tag>'). In a zip
  // room a PARENT serves only the zip's apps + engine, public line only (like the public code room), to members; it takes
  // no code from children. A CHILD's code from its parent goes through shouldAutoPull (zipCodeInFrom).
  const zent = () => entryOfKind(kind);
  const zipRoom = () => isZipEntry(zent());
  const zipParentRoom = () => zipRoom() && zent().role === 'parent';
  const zipMember = (peerId) => zipEntriesOfPeer(peerId).some((e) => e.zipId === zent()?.zipId);

  const serveBundle = async (req, peerId) => {
    const slug = req.slug;
    // ONE BUNDLE PER (PEER, APP) AT A TIME (2026-11-17, review #131). A requester that timed out asks again on its next
    // catalog (~30 s), and every ask queued another whole copy here: a 48 MB facebook bundle re-requested every minute held
    // ~30 pending copies (1.5 GB of encoded buffers + 1.4 GB of hex) in the offscreen heap. A repeat ask while one is
    // still going out is dropped; the copy in flight answers it.
    const serveKey = `${peerId}:${slug}`;
    if (_bundleServing.has(serveKey)) { logMsg(`bundle '${slug}' for ${peerLabel(peerId)}: one already being sent, repeat request dropped`); return; }
    _bundleServing.add(serveKey);
    try { await serveBundleNow(req, peerId, slug); } finally { _bundleServing.delete(serveKey); }
  };
  const serveBundleNow = async (req, peerId, slug) => {
    if (Number(req?.v) >= 2) {
      // v2: only the objects the asker lacks, in parts of <= BUNDLE_PART_BYTES; refs only in the last part. Parts go
      // one at a time (each send awaited), so neither side ever holds more than one part in memory.
      const tag = `bundle v2 '${slug}' for ${peerLabel(peerId)}`;
      try {
        // The public code room serves only the public line of a repo (scraper-git.js publicExportSet); trust rooms get all.
        const plan = await _execWorker('scraper:export-plan', { slug, have: Array.isArray(req.have) ? req.have : [], publicOnly: kind === 'pub' || zipRoom() });
        if (plan?.error || !Array.isArray(plan?.parts)) throw new Error(plan?.error || 'export plan failed');
        const n = Math.max(1, plan.parts.length);
        const head = { slug: plan.slug, scraperId: plan.scraperId, tablePrefix: plan.tablePrefix, v: 2, parts: n };
        logMsg(`${tag}: ${plan.parts.reduce((a, p) => a + p.length, 0)} of ${plan.totalObjects} objects missing (${(plan.missingBytes / 1e6).toFixed(1)} MB) in ${n} part(s)`);
        for (let i = 0; i < n; i++) {
          const shas = plan.parts[i] || [];
          const objects = shas.length ? ((await _execWorker('scraper:export-objects', { scraperId: plan.scraperId, shas }))?.objects || []) : [];
          const msg = i < n - 1 ? { ...head, part: i, objects } : { ...head, part: i, head: plan.head, refs: plan.refs, objects };
          await acts.sendBundle.send(msg, { target: peerId });
        }
        if (n > 1 || plan.missingBytes > 0) persistP2p('info', `${tag}: sent ${n} part(s), ${(plan.missingBytes / 1e6).toFixed(1)} MB`);
      } catch (e) {
        logMsg(`${tag} failed: ${e.message}`);
        persistP2p('warn', `${tag} failed: ${String(e.message).slice(0, 220)}`);
        try { acts.sendBundle.send({ slug, error: String(e.message).slice(0, 300) }, { target: peerId }); } catch {}
      }
      return;
    }
    try {
      const bundle = await _execWorker('scraper:export-bundle', { slug, publicOnly: kind === 'pub' || zipRoom() });
      if (bundle?.error || !Array.isArray(bundle?.objects)) throw new Error(bundle?.error || 'export returned no objects');
      logMsg(`sending bundle '${slug}'@${String(bundle.head).slice(0,8)} (${bundle.objects.length} objects) to ${peerLabel(peerId)}`);
      await acts.sendBundle.send(bundle, { target: peerId });   // awaited: the serve slot is held until it has gone out
    } catch (e) {
      logMsg(`bundle export '${slug}' for ${peerLabel(peerId)} failed: ${e.message}`);
      persistP2p('warn', `bundle export '${slug}' for ${peerLabel(peerId)} failed: ${String(e.message).slice(0, 220)}`);
      // Tell the requester, so its wait ends with the reason instead of a silent timeout.
      try { acts.sendBundle.send({ slug, error: String(e.message).slice(0, 300) }, { target: peerId }); } catch {}
    }
  };

  acts.reqBundle.onMessage = async (req, context) => {
    const peerId = context.peerId;
    const slug = req?.slug;
    if (!slug) return;
    if (kind === 'pub') {
      // PUBLIC CODE ROOM (#185, the maintainer 11-23: "all apps code are P2P shared by default, data is not"): anyone may ask for
      // our code repos. One public transfer at a time, at most PUB_SERVE_QUEUE waiting and one per asker, so strangers
      // can't pile exports onto the single DB connection.
      if (!(await publicCodeOn())) return;
      // Only what we advertise: a repo that is not in our engine catalog (a disabled or never-published app) is not served.
      if (!localEngineCatalog?.scrapers?.some((x) => x?.slug === slug)) { logMsg(`public code room: '${String(slug).slice(0, 40)}' is not in our catalog, not served`); return; }
      if (!queuePublicServe(peerId, () => serveBundle(req, peerId))) logMsg(`public code room: bundle '${slug}' for ${peerLabel(peerId)} not queued (busy)`);
      return;
    }
    if (zipRoom() && !isTrustGroupPeer(peerId)) {
      // A zip room: a parent serves the zip's apps + engine to a verified member; a child serves no code there.
      if (!zipParentRoom() || !zipMember(peerId) || !zipCodeOutAllowed(zent(), slug)) { logMsg(`zip room: bundle '${String(slug).slice(0, 40)}' for ${peerLabel(peerId)} not served (outside the zip or not a member)`); return; }
      return serveBundle(req, peerId);
    }
    // Belt and braces (#185): the room is gated by the trust secret, but code is served only to a peer that ALSO
    // verified in a trust room this session. An unverified asker retries after its trust handshake.
    // PUBLIC CODE (#185 plan section 12 E / 13): with _meta.p2p_public_code = '1' an install serves its CODE repos (apps
    // and engine; never data, which goes through the data rooms' own trust rules) to any peer that asks, so a stranger
    // can download what we published and decide on it under the consent model. On by default (_meta.p2p_public_code absent = on); '0' turns it off.
    if (!isTrustGroupPeer(peerId) && !(await publicCodeOn())) { logMsg(`bundle '${slug}' for ${peerLabel(peerId)}: not trust-verified yet, not served`); return; }
    return serveBundle(req, peerId);
  };


  acts.sendBundle.onMessage = async (bundle, context) => {
    const peerId = context.peerId;
    // H2 (#185 plan 13.1): on the public room, take only a bundle we asked THIS peer for (a request or a waiter).
    // A parent's zip room: nothing is taken from a child (we never ask a child for code).
    if (zipParentRoom() && !isTrustGroupPeer(peerId)) { logMsg(`zip room: bundle '${String(bundle?.slug).slice(0, 40)}' from child ${peerLabel(peerId)} ignored (no code from children)`); return; }
    if (kind === 'pub' && !bundleWasAsked(peerId, bundle?.slug)) { logMsg(`public code room: unsolicited bundle '${String(bundle?.slug).slice(0, 40)}' from ${peerLabel(peerId)} ignored`); return; }
    if (bundle?.error) {   // the peer refused (e.g. store too big for one message): say so, never import
      persistP2p('warn', `peer ${peerLabel(peerId)} could not send '${bundle.slug}': ${String(bundle.error).slice(0, 220)}`);
      return;
    }
    // v2 non-final part: store its objects and wait for the rest; the last part carries the refs and takes the normal
    // import path below (which checks the head is complete). A clone never asks v2, so no waiter sees parts.
    if (Number(bundle?.v) >= 2 && Number(bundle.parts) > 1 && Number(bundle.part) < Number(bundle.parts) - 1) {
      try {
        const r = await _execWorker('scraper:import-objects', { scraperId: bundle.scraperId, objects: bundle.objects || [] });
        if (r?.error) throw new Error(r.error);
        logMsg(`bundle '${bundle.slug}' from ${peerLabel(peerId)}: part ${Number(bundle.part) + 1}/${bundle.parts} stored (${r.objImported} new objects)`);
        _bundleWaiters.get(`${peerId}:${bundle.slug}`)?.touch?.();   // a part arrived: the request is progressing
      } catch (e) {
        persistP2p('warn', `bundle '${bundle?.slug}' part ${bundle?.part} from ${peerLabel(peerId)} failed: ${String(e.message).slice(0, 200)}`);
      }
      return;
    }
    // If a clone() is awaiting this exact bundle, hand it the raw bundle (it decides
    // the slug/identity) instead of auto-importing under the origin id.
    const waitKey = `${peerId}:${bundle?.slug}`;
    const w = _bundleWaiters.get(waitKey);
    if (w) { _bundleWaiters.delete(waitKey); w(bundle); return; }
    // Otherwise this is an auto-install / direct receive → import under origin id, disabled.
    try {
      const r = await _execWorker('scraper:import-bundle', { bundle, peerId });
      logMsg(`received scraper '${r.slug}'@${String(r.head).slice(0,8)} from ${peerLabel(peerId)}: ${r.objImported} new objects${r.newlyRegistered ? ' (registered, disabled — awaiting consent)' : ''}`);
      _installedSlugs.add(r.slug);   // have it now → stop re-requesting + advertise it
      // AUTO-ENABLE IS BOOTSTRAP-ONLY. Flipping enabled=1 runs peer-supplied code + starts collection —
      // a LOCAL-USER-ONLY decision, EXCEPT during a fresh instance's one-time bootstrap from its
      // full-trust producer (p2p_bootstrap_pending=1, set by applyBootstrapConfig). Outside that window
      // we STORE the code (done above) but NEVER enable it — enabling is opt-IN via the Apps UI. This
      // closes the hole where ANY peer-wide-trusted peer auto-enabled a never-touched app (yad2 got
      // silently enabled on an established instance because it was user_disabled=0). The engine repo is
      // always store-only. NOTE: user_disabled=1 blocks auto-enable even during bootstrap.
      let ud = 0;
      try { const q = await _queryWorker(`SELECT user_disabled FROM scraper WHERE id=$1`, [r.slug]); ud = q?.rows?.[0]?.user_disabled || 0; } catch {}
      if (r.slug === 'engine') {
        // TRUNCATED-BUNDLE RETRY (2026-09-28): importBundle now refuses to advance installed_sha when the
        // head commit's objects didn't all arrive (r.headTruncated) — otherwise the DB row points at a
        // head the store can't resolve and the autoupdater loops forever. But _pulledHeads was set
        // optimistically at request time, so without clearing it the next sweep would NOT re-request the
        // missing objects. Clear it so autoPullSweep/maybeAutoPullMerge re-pull until a COMPLETE bundle
        // lands (each retry is incremental — importObjectsAndRefs ON CONFLICT DO NOTHING keeps prior
        // objects, so we only transfer the still-missing closure).
        if (r.headTruncated) {
          _pulledHeads.delete(`${peerId}:engine`);
          logMsg(`engine bundle from ${peerLabel(peerId)} was TRUNCATED (head not fully received) — will re-request on next sweep to complete the transfer`);
        } else {
          logMsg(`received engine repo from ${peerLabel(peerId)} — stored for autoupdate/genealogy, NOT enabled as an app`);
        }
      } else if (r.headTruncated) {
        // Same guard for app repos: don't leave a half-received head marked as pulled.
        _pulledHeads.delete(`${peerId}:${r.slug}`);
        logMsg(`'${r.slug}' bundle from ${peerLabel(peerId)} TRUNCATED — will re-request on next sweep`);
      } else if (!ud && isPeerWideWhitelisted(peerId) && shouldAutoPull(peerId, r.slug) && (await bootstrapPending())) {
        try {
          logMsg(`bootstrap auto-enable: '${r.slug}' from ${peerLabel(peerId)} (fresh-instance provisioning) — instantiate + collect`);
          await _execWorker('scraper:enable', { slug: r.slug });
        } catch (e) { logMsg(`bootstrap auto-enable '${r.slug}' failed: ${e.message}`); }
      } else {
        logMsg(`received '${r.slug}' from ${peerLabel(peerId)} — stored (NOT enabled; enabling is a local user action)`);
      }
      await refreshInstalledSlugs();
      // A newly-received (and possibly auto-enabled) app changes what we offer: refresh the engine
      // catalog and, if it got enabled, join its data room.
      await refreshEnabledApps();
      await refreshEngineCatalog();
      await syncDataRooms();
      await refreshAllCatalogs();
      broadcastAllCatalogs();
      broadcastState();
    } catch (e) {
      logMsg(`bundle import from ${peerLabel(peerId)} failed: ${e.message}`);
    }
  };

  // Public hook (dashboard / auto-install) to pull a peer's scraper repo.
  // v2 (#20/2 item 4b): send the object ids we already hold, so the peer sends only what is missing, in bounded parts.
  // An old peer ignores 'v'/'have' and answers with its one-message bundle (or its size refusal), as before.
  _requestScraperRepo = async (peerId, slug) => {
    let have = [];
    try { have = (await _execWorker('scraper:object-index', { slug }))?.shas || []; } catch {}
    logMsg(`requesting scraper '${slug}' from ${peerLabel(peerId)} (v2, have ${have.length} objects)`);
    markBundleAsked(peerId, slug);
    codeActsFor(peerId)?.reqBundle.send({ slug, v: 2, have }, { target: peerId });
  };

  // 4c. Genealogy analysis (the git-seed "ids → analyze" phase): exchange the cheap
  // commit-DAG skeleton (no objects) so we can classify ahead/behind/diverged BEFORE
  // deciding to clone/merge. Replies are correlated by a request id.
  acts.reqGraph.onMessage = async (req, context) => {
    const peerId = context.peerId;
    if (!req?.slug) return;
    if (kind === 'pub' && (!(await publicCodeOn()) || !localEngineCatalog?.scrapers?.some((x) => x?.slug === req.slug))) return;
    if (zipRoom() && !isTrustGroupPeer(peerId) && (!zipParentRoom() || !zipMember(peerId) || !zipCodeOutAllowed(zent(), req.slug))) return;
    try {
      const graph = await _execWorker('scraper:export-graph', { slug: req.slug, publicOnly: kind === 'pub' || zipRoom() });
      acts.sendGraph.send({ reqId: req.reqId, slug: req.slug, graph }, { target: peerId });
    } catch (e) {
      acts.sendGraph.send({ reqId: req.reqId, slug: req.slug, error: e.message }, { target: peerId });
    }
  };

  acts.sendGraph.onMessage = (msg, context) => {
    const w = _graphWaiters.get(msg.reqId);
    if (w) { _graphWaiters.delete(msg.reqId); w(msg); }
  };

  // Public hook: request a peer's commit graph for slug, resolve with { graph } or error.
  _requestPeerGraph = (peerId, slug, timeoutMs = 10000) => new Promise((resolve, reject) => {
    const reqId = `${peerId}:${slug}:${_graphReqSeq++}`;
    const timer = setTimeout(() => { _graphWaiters.delete(reqId); reject(new Error('graph request timed out')); }, timeoutMs);
    _graphWaiters.set(reqId, (m) => { clearTimeout(timer); m.error ? reject(new Error(m.error)) : resolve(m.graph); });
    codeActsFor(peerId)?.reqGraph.send({ reqId, slug }, { target: peerId });
  });

  // Request a peer's full bundle and RETURN it (for clone — caller picks the identity),
  // bypassing the auto-import path. Correlated via _bundleWaiters keyed peerId:slug.
  // INCREMENTAL FOR AN APP WE HAVE (2026-11-17, review #131): `haveSlug` (our install of the same repo) makes it a v2
  // request with our object ids, so the peer sends only what we lack, in bounded parts; non-final parts are stored as they
  // arrive (the sendBundle handler) and the final part, with head + refs, resolves here. Auto-pull used to ask v1 for
  // every update: a 4-object facebook change shipped the whole 48 MB store, which outlived the 30 s timeout, so it was
  // asked again every catalog. Without `haveSlug` (clone: the caller picks the identity) it is the one-message v1 bundle,
  // as before. The timeout restarts on every part, so a long multi-part transfer that is progressing is not abandoned.
  requestBundleFrom = async (peerId, slug, timeoutMs = 30000, { haveSlug = null } = {}) => {
    let have = null;
    if (haveSlug) { try { have = (await _execWorker('scraper:object-index', { slug: haveSlug }))?.shas || null; } catch { have = null; } }
    return new Promise((resolve, reject) => {
      const key = `${peerId}:${slug}`;
      let timer = null;
      const arm = () => { clearTimeout(timer); timer = setTimeout(() => { _bundleWaiters.delete(key); reject(new Error('bundle request timed out')); }, timeoutMs); };
      const waiter = (bundle) => { clearTimeout(timer); resolve(bundle); };
      waiter.touch = arm;
      arm();
      _bundleWaiters.set(key, waiter);
      markBundleAsked(peerId, slug);
      codeActsFor(peerId)?.reqBundle.send(have ? { slug, v: 2, have } : { slug }, { target: peerId });
    });
  };

  // DISCOVERY consumer: an engine catalog { displayName, scrapers[] } — code-repo discovery only, NO
  // data. Feeds the engine-side consumers (persist peer scrapers, maybe auto-install, maybe pull+merge).
  acts.catalog.onMessage = (engineCatalog, context) => {
    const peerId = context.peerId;
    // A peer that is also in the gated room (a trust-group peer) is handled there; the public copy is a duplicate.
    if (kind === 'pub' && (isTrustGroupPeer(peerId) || inCodeRoom('disc', peerId))) return;
    const now = new Date().toISOString();
    logMsg(`received engine-catalog from ${peerLabel(peerId)} (${engineCatalog.scrapers?.length || 0} scrapers)`);
    const existing = discPeers.get(peerId);
    // Persist only the FIRST catalog from a peer and a return after a gap (> 2 min), not the 30 s refreshes.
    if (!existing || Date.now() - Date.parse(existing.lastSeenAt || 0) > 120_000) {
      persistP2p('info', `${kind === 'pub' ? 'public code room' : 'discovery'}: engine catalog from ${engineCatalog.displayName || peerLabel(peerId)} (${peerId.slice(0, 8)}, ${engineCatalog.scrapers?.length || 0} scrapers)${existing ? ' — after a gap' : ''}`);
    }
    discPeers.set(peerId, {
      displayName: engineCatalog.displayName || null,
      scrapers: engineCatalog.scrapers || [],
      firstSeenAt: existing?.firstSeenAt || now,
      lastSeenAt: now,
      public: kind === 'pub',
    });
    broadcastState();
    // Engine-code concerns (never touch data/seeds): a catalog carries `.scrapers` shaped as the old
    // path expected, so these helpers work unchanged.
    recordPeerScrapers(peerId, engineCatalog);
    // Unsolicited apps are never downloaded from a stranger (plan 13.1): a public peer's apps are listed (recorded above)
    // for the user to install from the Apps page, and updates to repos we already have arrive download-only.
    // A child's catalog in our zip room (we are the parent): recorded, never acted on (no code from children, not even
    // as an update candidate). Its name keeps zip_member current.
    if (zipRoom() && !isTrustGroupPeer(peerId)) {
      if (engineCatalog.displayName) for (const e of zipEntriesOfPeer(peerId)) recordZipMember(e, peerId, engineCatalog.displayName, 0, null);
      if (zipParentRoom()) return;
      // A child's zip room: siblings hold the same secret; act only on the parent's catalog.
      if (!isZipParent(zent(), engineCatalog.displayName || peerDisplayName(peerId)) && !isPeerWideWhitelisted(peerId)) return;
    }
    if (kind === 'disc') maybeAutoInstall(peerId, engineCatalog);
    maybeAutoPullMerge(peerId, engineCatalog);   // #52: auto-pull+merge from whitelisted peers
  };
}

// ---- Public code room (#185 plan 12 E, the maintainer 11-23: "ALL APPS CODE ARE P2P SHARED BY DEFAULT!!! DATA IS NOT") ----
// Every install joins ONE public room, no trust secret: the engine catalog and the code transfers only (wireCodeRoom).
// Data rooms, seeds and the log exchange stay behind the trust group (A1). A fresh install can therefore find and fetch
// app code with no setup; what it fetches from a stranger lands disabled or as a download-only update candidate, and
// the user decides (plan 13). _meta.p2p_public_code = '0' keeps an instance out of the room (our dev instances until
// the cutover: their repos still carry the private history). Checked every reconcile.
const PUBLIC_CODE_ROOM = 'code-v1-public';
const _codeRooms = new Map();   // 'disc' | 'pub' | 'zdisc:<tag>' -> { room, catalog, reqBundle, sendBundle, reqGraph, sendGraph }
// The trust entry behind a code room: 'disc' = the primary gate's, 'zdisc:<tag>' = that zip's, 'pub' = none.
function entryOfKind(kind) {
  if (kind === 'disc') return _roomGate?.entry || null;
  if (typeof kind === 'string' && kind.startsWith('zdisc:')) return zipEntryOfTag(kind.slice(6));
  return null;
}
let pubRoom = null;
function inCodeRoom(kind, peerId) {
  try { return !!_codeRooms.get(kind)?.room?.getPeers?.()?.[peerId]; } catch { return false; }
}
// The room to reach a peer on: the gated room when the peer is there, else the public one.
function codeActsFor(peerId) {
  if (inCodeRoom('disc', peerId)) return _codeRooms.get('disc');
  for (const k of _codeRooms.keys()) if (k.startsWith('zdisc:') && inCodeRoom(k, peerId)) return _codeRooms.get(k);   // a zip side room (#37)
  if (inCodeRoom('pub', peerId)) return _codeRooms.get('pub');
  return _codeRooms.get('disc') || _codeRooms.get('pub') || null;
}
const _bundleAsked = new Map();   // "peerId:slug" -> ms we asked (H2 on the public room)
const BUNDLE_ASK_TTL_MS = 30 * 60_000;
function markBundleAsked(peerId, slug) { _bundleAsked.set(`${peerId}:${slug}`, Date.now()); }
function bundleWasAsked(peerId, slug) {
  const k = `${peerId}:${slug}`;
  if (_bundleWaiters.has(k)) return true;
  const at = _bundleAsked.get(k);
  return !!at && Date.now() - at < BUNDLE_ASK_TTL_MS;
}
const PUB_SERVE_QUEUE = 8;
const _pubServeQ = [];
let _pubServeBusy = false;
function queuePublicServe(peerId, fn) {
  if (_pubServeQ.length >= PUB_SERVE_QUEUE || _pubServeQ.some((j) => j.peerId === peerId)) return false;
  _pubServeQ.push({ peerId, fn });
  drainPublicServe();
  return true;
}
async function drainPublicServe() {
  if (_pubServeBusy) return;
  const job = _pubServeQ.shift();
  if (!job) return;
  _pubServeBusy = true;
  try { await job.fn(); } catch (e) { logMsg(`public code room: serving ${peerLabel(job.peerId)} failed: ${e.message}`); }
  finally { _pubServeBusy = false; drainPublicServe(); }
}
async function joinPublicCodeRoom() {
  if (pubRoom || !wtClient) return;
  if (!(await publicCodeOn())) return;
  persistP2p('info', `public code room: joining "${PUBLIC_CODE_ROOM}" (code only: catalog, bundles, commit graphs; no data, seeds or logs)`);
  pubRoom = joinRoom({ ...ROOM_CONFIG }, PUBLIC_CODE_ROOM, {
    onJoinError: (details) => { logMsg(`public code room joinError: ${details.error}`); recordJoinError('public-code', details); },
  });
  wireCodeRoom(pubRoom, 'pub');
  pubRoom.onPeerJoin = (peerId) => {
    logMsg(`public code room: peer ${peerLabel(peerId)} joined`);
    if (localEngineCatalog) _codeRooms.get('pub')?.catalog.send(localEngineCatalog, { target: peerId });
    broadcastState();
  };
  pubRoom.onPeerLeave = (peerId) => {
    if (discPeers.get(peerId)?.public) discPeers.delete(peerId);
    broadcastState();
  };
}
function leavePublicCodeRoom(why) {
  if (!pubRoom) return;
  persistP2p('info', `public code room: leaving (${why})`);
  try { pubRoom.leave(); } catch {}
  pubRoom = null;
  _codeRooms.delete('pub');
  _pubServeQ.length = 0;
  for (const [id, e] of discPeers) if (e.public) discPeers.delete(id);
}
async function syncPublicCodeRoom() {
  if (!wtClient) return;
  if (await publicCodeOn()) await joinPublicCodeRoom(); else leavePublicCodeRoom('_meta.p2p_public_code = 0');
}

function joinDataRoom(slug) {
  if (!discRoom) return;                 // P2P not active
  if (dataRooms.has(slug)) return;       // already joined
  if (!_roomGate) return;
  const roomName = dataRoomName(slug);
  logMsg(`joining data room "${roomName}" (app ${slug})`);
  const droom = joinRoom(roomCfg(), roomName, {
    onJoinError: (details) => { logMsg(`data(${slug}) joinError: ${details.error}`); recordJoinError(`data(${slug})`, details); },
  });
  dataRooms.set(slug, droom);
  if (!dataPeers.has(slug)) dataPeers.set(slug, new Map());
  const action = droom.makeAction('seeds');
  dataCatalogActions.set(slug, action);
  // CL-9: a peer asks us to serve one of our COLD closed ranges (it saw it in rangeSeeds[] without a magnet).
  const want = droom.makeAction('seedwant');
  dataWantActions.set(slug, want);
  want.onMessage = (msg, context) => { handleSeedWant(slug, msg, context.peerId).catch((e) => logMsg(`seedwant failed: ${e.message}`)); };

  droom.onPeerJoin = (peerId) => { sendDataCatalog(slug, peerId); };
  droom.onPeerLeave = (peerId) => {
    peerDisplayName(peerId);   // remember its name before the entry goes (lastKnownPeerName)
    dataPeers.get(slug)?.delete(peerId);
    broadcastState();
  };
  action.onMessage = (dataCatalog, context) => onDataCatalog(slug, dataCatalog, context.peerId, _roomGate?.entry || null);
  // Advertise our seeds for this app to whoever's already here.
  refreshDataCatalog(slug).then(() => sendDataCatalog(slug)).catch(() => {});
}

// A peer's data catalog for `slug`, from the primary data room or a zip side room (`entry` = that room's zip entry, or
// null/real group). Every room feeds the same per-app peer map, so the download queue sees them all; WHO may be
// downloaded from is decided in scheduleAutoDownloads (dataInAllowed).
function onDataCatalog(slug, dataCatalog, peerId, entry) {
  {
    // A child's zip room: siblings hold the same secret. Their catalogs are not taken in (we never download from them).
    if (isZipEntry(entry) && entry.role === 'child' && !isTrustGroupPeer(peerId) && !isPeerWideWhitelisted(peerId)
        && !isZipParent(entry, dataCatalog?.displayName || peerDisplayName(peerId))) return;
    if (isZipEntry(entry) && dataCatalog?.displayName) recordZipMember(entry, peerId, dataCatalog.displayName, 0, null);
    const now = new Date().toISOString();
    logMsg(`received data-catalog(${slug}) from ${peerLabel(peerId)} (${dataCatalog.seeds?.length || 0} seeds, ${dataCatalog.rangeSeeds?.length || 0} closed ranges)`);
    let peers = dataPeers.get(slug);
    if (!peers) { peers = new Map(); dataPeers.set(slug, peers); }   // a slug only a zip side room carries
    const existing = peers.get(peerId);
    peers.set(peerId, {
      displayName: dataCatalog.displayName || null,
      seeds: dataCatalog.seeds || [],
      rangeSeeds: Array.isArray(dataCatalog.rangeSeeds) ? dataCatalog.rangeSeeds : [],   // catalog v2 (CL-5); [] from old peers
      tables: dataCatalog.tables || [],
      firstSeenAt: existing?.firstSeenAt || now,
      lastSeenAt: now,
    });
    // Data-side consumers. invalidateStalePeerAnalysis reads catalog.seeds; pass a seeds-shaped object.
    invalidateStalePeerAnalysis(peerId, { seeds: dataCatalog.seeds || [] });
    broadcastState();
    scheduleAutoDownloads();
  }
}

// SEND OUR DATA CATALOG for `slug` (to one peer, or everyone) on every room it belongs to: the primary data room and
// each zip side room that carries the app, each scoped by its gate (src/shared/zip-groups.js catalogForGate). A real
// trust group gets the catalog as before. In a CHILD-role zip room it goes only to the parent (siblings are there too).
function sendDataCatalog(slug, target = null) {
  const cat = localDataCatalogs.get(slug);
  if (!cat) return;
  sendCatalogVia(dataCatalogActions.get(slug), dataRooms.get(slug), _roomGate?.entry || null, slug, cat, target);
  for (const [, z] of _zipRooms) { const d = z.data.get(slug); if (d) sendCatalogVia(d.action, d.room, z.gate.entry, slug, cat, target); }
}
function childMaySendTo(entry, peerId) { return isPeerWideWhitelisted(peerId) || isZipParent(entry, peerDisplayName(peerId)); }
function sendCatalogVia(action, room, entry, slug, cat, target) {
  if (!action) return;
  if (!isZipEntry(entry)) { if (target) action.send(cat, { target }); else action.send(cat); return; }   // real group: as before
  const scoped = catalogForGate(entry, slug, cat);
  if (!scoped) return;
  let peers = {};
  try { peers = room?.getPeers?.() || {}; } catch {}
  const ids = target ? (peers[target] ? [target] : []) : Object.keys(peers);
  if (entry.role === 'child') { for (const pid of ids) if (childMaySendTo(entry, pid)) action.send(scoped, { target: pid }); return; }
  if (target) { if (ids.length) action.send(scoped, { target }); return; }
  action.send(scoped);
}

// Leave the DATA room for `slug`: stop advertising/receiving its seeds, drop its peer state.
function leaveDataRoom(slug) {
  const droom = dataRooms.get(slug);
  if (droom) { try { droom.leave(); } catch {} }
  dataRooms.delete(slug);
  dataCatalogActions.delete(slug);
  dataWantActions.delete(slug);
  localDataCatalogs.delete(slug);
  dataPeers.delete(slug);
  logMsg(`left data room for app ${slug}`);
}

// Reconcile joined data rooms with the currently-enabled apps: join newly-enabled, leave newly-disabled.
async function syncDataRooms() {
  if (!discRoom) return;
  const enabled = await refreshEnabledApps();
  const want = new Set(enabled.map(a => a.app));
  for (const slug of want) joinDataRoom(slug);
  for (const slug of [...dataRooms.keys()]) if (!want.has(slug)) leaveDataRoom(slug);
  await syncZipRooms(enabled);
}

// ---- ZIP SIDE ROOMS (#37 pyramid) ----
// One discovery room + one data room per zip app for every zip group that is not the primary gate (typically: each zip
// this install BUILT, on an install whose primary gate is a real trust group). Same room names and keys as the other
// side derives from the zip's secret, so the child (for which the zip is usually its primary gate) meets us there.
const _zipRooms = new Map();   // gate tag -> { gate, disc, data: Map<slug, { room, action, want }> }
async function syncZipRooms(enabledApps = null) {
  if (!discRoom || !wtClient) { leaveZipRooms(); return; }
  const want = new Map(_sideGates.map((g) => [g.tag, g]));
  for (const tag of [..._zipRooms.keys()]) if (!want.has(tag)) leaveZipRoom(tag, 'zip removed');
  const enabled = enabledApps || await refreshEnabledApps();
  for (const [tag, gate] of want) {
    let z = _zipRooms.get(tag);
    if (!z) z = joinZipDisc(gate);
    const slugs = new Set(enabled.map((a) => a.app).filter((slug) => zipHasApp(gate.entry, slug)));
    for (const slug of slugs) if (!z.data.has(slug)) joinZipData(z, slug);
    for (const slug of [...z.data.keys()]) if (!slugs.has(slug)) { try { z.data.get(slug).room.leave(); } catch {} z.data.delete(slug); }
  }
}
function joinZipDisc(gate) {
  const e = gate.entry;
  persistP2p('info', `zip ${e.zipId}: joining its rooms (we are the ${e.role}; apps ${e.apps.join(',') || 'all'})`);
  const cfg = { ...ROOM_CONFIG, password: gate.key };
  const disc = joinRoom(cfg, `disc-v2-${gate.tag}`, {
    onJoinError: (d) => { logMsg(`zip ${e.zipId} discovery joinError: ${d.error}`); recordJoinError(`zip(${e.zipId})`, d); },
  });
  const kind = 'zdisc:' + gate.tag;
  wireCodeRoom(disc, kind);
  wireZipMembers(disc, e);
  disc.onPeerJoin = (peerId) => {
    logMsg(`zip ${e.zipId}: peer ${peerLabel(peerId)} joined its discovery room`);
    if (localEngineCatalog) _codeRooms.get(kind)?.catalog.send(engineCatalogForGate(e, localEngineCatalog), { target: peerId });
    broadcastState();
  };
  disc.onPeerLeave = (peerId) => { peerDisplayName(peerId); broadcastState(); };
  const z = { gate, disc, data: new Map() };
  _zipRooms.set(gate.tag, z);
  return z;
}
function joinZipData(z, slug) {
  const e = z.gate.entry;
  const room = joinRoom({ ...ROOM_CONFIG, password: z.gate.key }, `data-${slug}-v2-${z.gate.tag}`, {
    onJoinError: (d) => { logMsg(`zip ${e.zipId} data(${slug}) joinError: ${d.error}`); recordJoinError(`zip(${e.zipId}):data(${slug})`, d); },
  });
  const action = room.makeAction('seeds');
  const want = room.makeAction('seedwant');
  want.onMessage = (msg, context) => { handleSeedWant(slug, msg, context.peerId).catch((err) => logMsg(`seedwant failed: ${err.message}`)); };
  action.onMessage = (cat, context) => onDataCatalog(slug, cat, context.peerId, e);
  room.onPeerJoin = (peerId) => { sendDataCatalog(slug, peerId); };
  room.onPeerLeave = (peerId) => { peerDisplayName(peerId); if (!dataRooms.get(slug)?.getPeers?.()?.[peerId]) dataPeers.get(slug)?.delete(peerId); broadcastState(); };
  z.data.set(slug, { room, action, want });
  refreshDataCatalog(slug).then(() => sendDataCatalog(slug)).catch(() => {});
}
function leaveZipRoom(tag, why) {
  const z = _zipRooms.get(tag);
  if (!z) return;
  for (const [, d] of z.data) { try { d.room.leave(); } catch {} }
  try { z.disc.leave(); } catch {}
  _codeRooms.delete('zdisc:' + tag);
  _zipRooms.delete(tag);
  persistP2p('info', `zip ${z.gate.entry.zipId}: left its rooms (${why})`);
}
function leaveZipRooms() { for (const tag of [..._zipRooms.keys()]) leaveZipRoom(tag, 'P2P rooms reset'); }
// The want action to reach `peerId` for `slug`: the primary data room when the peer is there, else a zip side room.
function wantActionFor(peerId, slug) {
  try { if (dataRooms.get(slug)?.getPeers?.()?.[peerId]) return dataWantActions.get(slug); } catch {}
  for (const [, z] of _zipRooms) { const d = z.data.get(slug); try { if (d?.room?.getPeers?.()?.[peerId]) return d.want; } catch {} }
  return dataWantActions.get(slug) || null;
}

// ---- ZIP MEMBERS (attribution, the maintainer #5391) ----
// Every peer id met in a zip room goes into zip_member (all ids: a peer gets a new one per page load). A CHILD also
// reports up the members of ITS OWN zips (its descendants), so the top of the tree can attribute a relayed row's
// origin to the branch it came through. A row from zip Z = import_peer_id in zip_member(zip_id = Z).
const _zipMemberSeen = new Map();   // `${zipId}:${peerId}` -> { at, named } of the last write (one per 10 min per member)
function recordZipMember(entry, peerId, name, depth, via) {
  if (!isZipEntry(entry) || !peerId) return;
  const k = `${entry.zipId}:${peerId}`, now = Date.now();
  const last = _zipMemberSeen.get(k);
  // First sight, a name we did not have yet, or a refresh of last_seen at most every 10 min.
  if (last && now - last.at < 600_000 && (last.named || !name)) return;
  _zipMemberSeen.set(k, { at: now, named: !!name || !!last?.named });
  _execWorker('db:exec', {
    sql: `INSERT INTO zip_member (zip_id, peer_id, peer_name, role, depth, via_peer_id) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(zip_id, peer_id) DO UPDATE SET peer_name = COALESCE(excluded.peer_name, zip_member.peer_name),
            depth = MIN(zip_member.depth, excluded.depth),
            via_peer_id = CASE WHEN excluded.depth < zip_member.depth THEN excluded.via_peer_id ELSE zip_member.via_peer_id END,
            last_seen = CURRENT_TIMESTAMP`,
    params: [entry.zipId, String(peerId), name ? String(name).slice(0, 80) : null, entry.role, Number(depth) || 0, via ? String(via) : null],
  }).catch((e) => logMsg(`zip_member write failed: ${e.message}`));
}
const _zipMemberActions = new Map();   // zipId -> makeAction('zipmembers') on that zip's discovery room
function wireZipMembers(room, entry) {
  const act = room.makeAction('zipmembers');
  _zipMemberActions.set(entry.zipId, act);
  act.onMessage = (msg, context) => {
    // We are the PARENT of this zip and a verified member reports the members below it.
    const peerId = context.peerId;
    if (entry.role !== 'parent' || !zipEntriesOfPeer(peerId).some((x) => x.zipId === entry.zipId)) return;
    const list = Array.isArray(msg?.members) ? msg.members.slice(0, 2000) : [];
    for (const m of list) {
      if (!m?.peer_id || String(m.peer_id) === String(peerId)) continue;
      recordZipMember(entry, String(m.peer_id).slice(0, 64), m.peer_name || null, (Number(m.depth) || 0) + 1, peerId);
    }
    if (list.length) logMsg(`zip ${entry.zipId}: ${peerLabel(peerId)} reported ${list.length} member(s) below it`);
  };
}
// As a CHILD of zip `entry`: send the parent every member of the zips WE built (our subtree), so it can attribute rows
// we relay up. Sent on joining and on the heartbeat (zipMembersHeartbeat).
async function sendZipMembersUp(entry) {
  if (!isZipEntry(entry) || entry.role !== 'child') return;
  const act = _zipMemberActions.get(entry.zipId);
  if (!act) return;
  let rows = [];
  try {
    const r = await _queryWorker(`SELECT peer_id, peer_name, depth FROM zip_member WHERE role = 'parent' ORDER BY last_seen DESC LIMIT 2000`, []);
    rows = r?.rows || [];
  } catch { return; }
  if (!rows.length) return;
  const room = _roomGate?.entry?.zipId === entry.zipId ? discRoom : [..._zipRooms.values()].find((z) => z.gate.entry.zipId === entry.zipId)?.disc;
  let peers = {};
  try { peers = room?.getPeers?.() || {}; } catch {}
  for (const pid of Object.keys(peers)) if (childMaySendTo(entry, pid)) act.send({ members: rows }, { target: pid });
}

// A peer's advertised display name — now on the DISCOVERY channel (engine catalog).
// A peer's name comes from its discovery catalog, ELSE from the catalog it sends in any data room it is live in
// (2026-10-23). Trust by name (a zip's producer, .dev-instance trustedPeers) used to read discovery only, so while the
// discovery room flapped a producer still serving in the data room was untrusted: dev-c's consumer had peer-x's
// cold-range magnet from 06:37 but auto-downloaded nothing until peer-x's next discovery catalog at 07:26.
// Same self-advertised name in both rooms, so this widens nothing.
// A PEER'S NAME OUTLIVES ITS PRESENCE (2026-11-13, #37/2 (c)). The name came only from the live room maps, and a peer
// is deleted from them when it leaves or goes stale. A download/analyze/ingest that finished after its peer left (a
// Chrome restart on the sender gives it a new Trystero id mid-run) then fell back to the 8-char id: dev-a's
// p2p_ingest_history has ~40 rows labelled 'AeCfhGoX', 'UZpifxzN', ... (peer-b sessions) and those rows' snapshot
// import_peer_name got the id too (the consumer run credited '7LdngmFD' instead of peer-b). Every leave/prune path
// logs peerLabel() before deleting, so remembering each name seen here keeps it for the rest of the session.
const lastKnownPeerName = new Map();   // peerId -> displayName; one entry per peer session id met (small)
function peerDisplayName(peerId) {
  let dn = discPeers.get(peerId)?.displayName || null;
  if (!dn) for (const peers of dataPeers.values()) { const d = peers.get(peerId)?.displayName; if (d) { dn = d; break; } }
  if (dn) { lastKnownPeerName.set(peerId, dn); return dn; }
  return lastKnownPeerName.get(peerId) || null;
}

// Rebuild + broadcast all catalogs (engine + each app's data). Convenience for the many post-mutation
// call sites that used to do refreshCatalog()+broadcastCatalog().
async function refreshAndBroadcast() {
  await refreshAllCatalogs();
  broadcastAllCatalogs();
}

function stopP2P() {
  stopRoomWatchdog();
  logMsg('stopping P2P...');

  stopHeartbeat();
  stopReconcile();

  // Leave every data room, then the discovery room.
  for (const slug of [...dataRooms.keys()]) leaveDataRoom(slug);
  leaveZipRooms();
  leaveTrustRooms();
  if (discRoom) { try { discRoom.leave(); } catch {} discRoom = null; }
  _discCatalogAction = null;
  _codeRooms.delete('disc');
  leavePublicCodeRoom('P2P stopped');
  localEngineCatalog = null;
  discPeers.clear();

  for (const [, entry] of activeTorrents) {
    entry.torrent.destroy();
  }
  activeTorrents.clear();

  for (const [, entry] of activeDownloads) {
    const torrent = entry.torrent || entry;
    // Keep the pieces of an unfinished download: it resumes when the seed is offered again (board #30).
    const unfinished = !(torrent.progress >= 1);
    if (unfinished && torrent.infoHash) torrent.destroy();
    else torrent.destroy({ destroyStore: true });
  }
  activeDownloads.clear();

  if (wtClient) {
    wtClient.destroy();
    wtClient = null;
  }

  broadcastState();
}

// ---- Seed activation ----

// SEED BUILD CACHE (2026-10-09). Every Chrome start re-streamed EVERY seed's whole table through the single
// DB connection to rebuild its torrent (~50 rows/s on wide rows: fb_profile_timeline 108k rows ≈ 36 min, the
// 1.67M-row yad2 recs ≈ 9 h), one seed at a time — so after each restart the data seeds were offline for
// hours (dev-b saw only our ids seeds) and auto-reseed, gated on activation, never got to run. A seed's content
// is FROZEN at creation (max_rowid cutoff, append-only tables), so its built file + .torrent never change:
// cache them in OPFS and reload instantly. This is a REGENERABLE CACHE of derived bytes, not a backup (the
// DB is the source; a missing/corrupt entry is just rebuilt). Written .zst first, .torrent last — an entry
// counts only when both exist. Deleted when the seed is retired; orphans pruned after boot activation.
// P2P DOWNLOAD PIECE STORES (2026-10-17, user-approved cleanup). WebTorrent keeps each download's pieces in an
// OPFS folder named '<file name> - <first 8 hex of the infohash>'. downloads were destroyed WITHOUT
// destroyStore, so every finished, failed or restart-abandoned download left its folder behind: ~100 folders,
// ~65G (12 for fb_reactions ids alone), on a disk at 95%. Downloads now destroy their store; this prunes the
// orphans at P2P start. It removes ONLY top-level folders matching exactly that pattern for our seed files —
// never .opfs-sahpool (the DB), snap-transfer, p2p-seed-cache or anything else.
const PIECE_STORE_RE = /^[A-Za-z0-9_]+\.(ids|data)\.jsonl\.zst - [0-9a-f]{8}$/;
// RESUMABLE DOWNLOADS (2026-10-19, board #30). An interrupted download (Chrome restart/build, P2P stop, the seeder
// restarting -> no-progress timeout) used to delete its pieces, and the boot prune deleted any that survived, so the
// 16.7 GB recs download restarted from 0 five times in one day. Now an unfinished download's folder is kept and
// registered here by INFOHASH (peer ids rotate on restart; the folder name '<file> - <infohash8>' does not). When the
// same seed is offered again WebTorrent re-adds into the same folder and re-verifies the pieces it already holds.
// Entries expire after RESUME_KEEP_MS (a seed re-cut by its peer gets a new infohash, so its old folder is dead).
const RESUME_META_KEY = 'p2p_dl_resumable';
const RESUME_KEEP_MS = 24 * 3600 * 1000;
let _resumable = null;   // infoHash -> { folder, table, flavor, at }
// A FAILED READ IS NOT AN EMPTY REGISTRY (2026-10-19). At boot the DB can be unready; the first version cached
// that as "nothing resumable", so the boot prune deleted the kept 403 MB likers folder and the next save
// overwrote the stored registry. Now a failed load returns null and is retried by the next caller; the prune
// deletes nothing and saves are skipped while the registry is unknown.
async function resumableLoad() {
  if (_resumable) return _resumable;
  try {
    // _queryWorker answers { rows: [...] } (as loadCompletedDlKeys reads it). Reading it as a bare array made
    // every boot load an EMPTY registry without an error, so the boot prune deleted every kept folder and resume
    // only ever worked within one session (2026-10-19, the 770 MB recs folder).
    const result = await _queryWorker(`SELECT value FROM _meta WHERE key = $1`, [RESUME_META_KEY]);
    if (!result || !Array.isArray(result.rows)) throw new Error('unexpected _meta read result');
    const obj = JSON.parse(result.rows[0]?.value || '{}');
    const m = new Map();
    for (const [ih, e] of Object.entries(obj)) if (e && Date.now() - (e.at || 0) < RESUME_KEEP_MS) m.set(ih, e);
    _resumable = m;
  } catch (e) { logMsg(`resumable registry unreadable (${e.message}) — keeping every piece folder for now`); return null; }
  return _resumable;
}
async function resumableSave() {
  if (!_resumable) return;   // never overwrite a registry we could not read
  try {
    await _queryWorker(`INSERT INTO _meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2`,
      [RESUME_META_KEY, JSON.stringify(Object.fromEntries(_resumable || []))]);
  } catch (e) { logMsg(`resumable save failed: ${e.message}`); }
}
// SUPERSEDED PARTIALS (2026-10-21): a peer re-seeding a whole table mints a new infohash, so its earlier partial
// download can never finish, yet it stayed registered (and in-session the 24 h expiry never ran: the registry is
// loaded once). dev-a held three yad2_realestate_results .data partials (4.1 + 6.6 + 5.5 GB) at 4% free disk.
// Registering a download now drops every other partial of the same table + flavor + range, folder included.
async function resumableRemember(torrent, table, flavor, range = null) {
  if (!torrent?.infoHash || !torrent?.name) return;
  const m = await resumableLoad();
  if (!m) return;
  const live = new Set([...activeDownloads.values()].map((e) => (e.torrent || e)?.infoHash).filter(Boolean));
  const stale = [...m].filter(([ih, e]) => ih !== torrent.infoHash && !live.has(ih)
    && e?.table === table && e?.flavor === flavor && (e.range || null) === range);
  m.set(torrent.infoHash, { folder: `${torrent.name} - ${String(torrent.infoHash).slice(0, 8)}`, table, flavor, range, at: Date.now() });
  for (const [ih] of stale) m.delete(ih);
  await resumableSave();
  if (!stale.length) return;
  const root = await navigator.storage.getDirectory();
  for (const [, e] of stale) {
    if (!e?.folder || !PIECE_STORE_RE.test(e.folder)) continue;
    try {
      await root.removeEntry(e.folder, { recursive: true });
      persistP2p('info', `dropped superseded partial download '${e.folder}' (${shortTable(table)}.${flavor}: the peer now offers ${String(torrent.infoHash).slice(0, 8)})`);
    } catch (err) { logMsg(`superseded piece folder '${e.folder}' not removed: ${err.message}`); }
  }
}
async function resumableForget(infoHash) {
  if (!infoHash) return;
  const m = await resumableLoad();
  if (m && m.delete(infoHash)) await resumableSave();
}
// Infohashes of the torrents this node seeds (lowercase hex).
const ownSeedInfoHashes = () => new Set([...activeTorrents.values()].map((e) => e.torrent?.infoHash?.toLowerCase()).filter(Boolean));
const magnetInfoHash = (magnet) => (String(magnet || '').match(/xt=urn:btih:([0-9a-fA-F]{40})/) || [])[1]?.toLowerCase() || null;
async function pruneDownloadPieceStores() {
  try {
    const root = await navigator.storage.getDirectory();
    const active = new Set();
    for (const [, e] of activeDownloads) { const t = e.torrent || e; if (t?.name && t?.infoHash) active.add(`${t.name} - ${String(t.infoHash).slice(0, 8)}`); }
    let kept = 0;
    const reg = await resumableLoad();
    if (!reg) { setTimeout(() => pruneDownloadPieceStores(), 60_000); return; }   // registry unknown (DB not ready): delete nothing, retry
    let expired = 0;
    for (const [ih, e] of [...reg]) if (Date.now() - (e?.at || 0) >= RESUME_KEEP_MS) { reg.delete(ih); expired++; }
    if (expired) await resumableSave();
    for (const [, e] of reg) if (e?.folder) { active.add(e.folder); kept++; }   // resumable: keep
    if (kept) logMsg(`keeping ${kept} resumable P2P download folder(s)`);
    const victims = [];
    for await (const [name, h] of root) if (h.kind === 'directory' && PIECE_STORE_RE.test(name) && !active.has(name)) victims.push(name);
    let n = 0;
    for (const name of victims) { try { await root.removeEntry(name, { recursive: true }); n++; } catch {} }
    if (victims.length) logMsg(`pruned ${n}/${victims.length} orphaned P2P download piece folder(s)`);
  } catch (e) { logMsg(`piece-store prune failed: ${e.message}`); }
}

// ORPHANED STAGED DOWNLOADS (2026-10-20). A finished download is written to snap-transfer/ as
// '<peerId>_<seedId>__<table>.<flavor>.jsonl.zst' and then analyzed/ingested; a Chrome restart in between dropped
// it on the floor: nothing re-reads snap-transfer at boot, and only an export or that file's own ingest deletes it.
// Observed: dev-a's 3.45M-row yad2_realestate_results .data (8.3 GB) downloaded 17:42Z, never ingested, still on
// disk at 00:20Z. After boot settles, a .data file is ingested through the normal path (runAnalyze: ingest with
// the file's peer as provenance; rows dedupe on insert), one at a time; a stale .ids file is just deleted (an ids
// analysis is cheap to redo and only meaningful against the peer's current seed).
const STAGED_RE = /^([A-Za-z0-9]{20})_(\d+)__([A-Za-z0-9_]+)\.(data|ids)\.jsonl\.zst$/;
// RANGE CONTEXT FOR A LEFTOVER (2026-12-01, board #5936). A leftover .data file used to be ingested as a legacy
// whole-table file: rangeDl is memory-only, so after a restart the ingest knew no range, set no rangeStaged and wrote no
// p2p_range_done verdict. The selector then pulled the same range again, and the next restart left that copy behind as
// another leftover (a dev peer 11-30: data #5835, 1.94M rows, ingested twice, 74 min each, all 'same'). Now the leftover is
// matched to the seed its peer still advertises, and its rinfo is rebuilt so the ingest records the verdict.
// Peer ids change on every restart (theirs and ours), so the match is by (seedId, table, flavor) across all peers, the
// file's own peer id first; two seeders whose seed ids collide make it ambiguous, and then no range is assumed.
const STAGED_RECOVER_WAIT_MS = 30 * 60_000;   // how long a leftover waits for a catalog that says which seed it is
let _stagedRecoverStart = 0, _stagedRecovering = false;
function advertisedSeedFor(f) {
  const hits = [];
  for (const [, peerMap] of dataPeers) for (const [peerId, entry] of peerMap) {
    for (const s of [...(entry.rangeSeeds || []), ...(entry.seeds || [])]) {
      if (s && String(s.id) === String(f.seedId) && s.table === f.table && s.flavor === f.flavor) hits.push({ peerId, s });
    }
  }
  const own = hits.find((h) => h.peerId === f.peerId);
  if (own) return own.s;
  const contents = new Set(hits.map((h) => h.s.infohash || `legacy:${h.peerId}`));
  return hits.length && contents.size === 1 ? hits[0].s : null;
}
async function recoverStagedDownloads() {
  if (_stagedRecovering) return;
  _stagedRecovering = true;
  if (!_stagedRecoverStart) _stagedRecoverStart = Date.now();
  let again = false;
  try {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('snap-transfer', { create: true });
    const found = [];
    for await (const [name, h] of dir) {
      if (h.kind === 'file' && name.endsWith('.part') && ![...activeDownloads.keys()].some((k) => name.startsWith(k.replace(/[^A-Za-z0-9]/g, '_') + '__'))) {
        try { await dir.removeEntry(name); } catch {}
        logMsg(`staged ${name}: half-written staging file from before a restart removed (its pieces were already moved; the seed downloads again)`);
        continue;
      }
      const m = h.kind === 'file' && name.match(STAGED_RE);
      if (!m) continue;
      let mtime = 0;
      try { mtime = (await h.getFile()).lastModified || 0; } catch {}
      found.push({ name, peerId: m[1], seedId: m[2], table: m[3], flavor: m[4], mtime });
    }
    const busy = (f) => [...activeDownloads.keys()].some((k) => k.endsWith(':' + f.seedId)) || stagedInUse.has(f.name);
    const drop = async (f, why) => {
      try { await dir.removeEntry(f.name); } catch {}
      logMsg(`staged ${f.name}: ${why}`);
      persistP2p('info', `staged ${f.name}: ${why}`);
    };
    // Stale ids files: an ids analysis is cheap to redo and only meaningful against the peer's current seed.
    for (const f of found) if (f.flavor === 'ids' && !busy(f)) { try { await dir.removeEntry(f.name); } catch {} logMsg(`staged ${f.name}: stale ids file removed`); }
    // ONE COPY PER SEED: a restart that cut a download off leaves a file under that session's peer id; the next session
    // pulled the seed again under a new peer id. Keep the newest copy of each (table, seedId), drop the rest.
    const bySeed = new Map();
    for (const f of found) if (f.flavor === 'data') {
      const k = `${f.table}|${f.seedId}`;
      if (!bySeed.has(k)) bySeed.set(k, []);
      bySeed.get(k).push(f);
    }
    const keep = [];
    for (const fs of bySeed.values()) {
      fs.sort((a, b) => b.mtime - a.mtime);
      keep.push(fs[0]);
      for (const f of fs.slice(1)) if (!busy(f)) await drop(f, `duplicate staged copy of seed ${f.seedId} removed (kept ${fs[0].name})`);
    }
    const seenIH = new Set();
    for (const f of keep) {
      if (busy(f)) continue;
      const seed = advertisedSeedFor(f);
      if (!seed && Date.now() - _stagedRecoverStart < STAGED_RECOVER_WAIT_MS) { again = true; continue; }   // catalogs not in yet
      const dlKey = `${f.peerId}:${f.seedId}`;
      let ctx = 'no peer advertises its seed any more: ingested as a whole-table file, no range verdict';
      if (seed && seed.lo != null && seed.hi != null) {
        const ih = seed.infohash || null;
        if (ih && rangeDone.has(ih)) { await drop(f, `range [${seed.lo}..${seed.hi}] already settled (${rangeDone.get(ih)?.verdict || 'done'}): leftover removed, not ingested`); continue; }
        if (ih && (seenIH.has(ih) || rangeStaged.has(ih))) { await drop(f, `range [${seed.lo}..${seed.hi}] is already staged from another copy: leftover removed`); continue; }
        if (ih) seenIH.add(ih);
        rangeDl.set(dlKey, { infohash: ih, pairInfohash: seed.pairInfohash || null, table: seed.table, flavor: seed.flavor,
          lo: seed.lo, hi: seed.hi, seedId: seed.id });
        ctx = `range [${seed.lo}..${seed.hi}]: its verdict will be recorded`;
      } else if (seed) ctx = 'a whole-table seed';
      logMsg(`staged ${f.name}: left over from before a restart, ingesting it now (${ctx})`);
      persistP2p('info', `staged ${f.name}: left over from before a restart, ingesting it now (${ctx})`);
      // No size guard here: this is the same ingest the normal download->ingest path runs (it yields the DB lock
      // between chunks); deferring a big file to "the normal path" only meant downloading it again.
      await runAnalyze(dlKey, f.name);
    }
  } catch (e) { logMsg(`staged-download recovery failed: ${e.message}`); }
  finally {
    _stagedRecovering = false;
    if (again) setTimeout(() => recoverStagedDownloads(), 120_000);
  }
}

const SEED_CACHE_DIR = 'p2p-seed-cache';
const seedCacheBase = (seedId, maxRowid) => `seed-${seedId}-${maxRowid}`;
async function seedCacheDir() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(SEED_CACHE_DIR, { create: true });
}
async function seedCacheLoad(seedId, maxRowid) {
  if (maxRowid == null) return null;
  try {
    const dir = await seedCacheDir();
    const base = seedCacheBase(seedId, maxRowid);
    let tf = null;
    try { tf = await (await dir.getFileHandle(base + '.torrent')).getFile(); } catch {}
    // ON-DEMAND SEED (board #36 step 4): the .zst copy was deleted once the seed served from the DB; only the small
    // .torrent is kept. The activation serves it through the on-demand store (or retires it if it no longer can).
    let df = null;
    try { df = await (await dir.getFileHandle(base + '.zst')).getFile(); } catch {}
    if (!df && tf && tf.size) return { torrentBuf: new Uint8Array(await tf.arrayBuffer()), file: null, totalBytes: null, onDemandOnly: true };
    if (!df || !df.size) return null;
    // SIZE GUARD (2026-11-25, #20/4/2). A kept file must be exactly as long as the seed's recipe says. A seed served
    // for weeks from a 102 MB cut of its 503 MB range, and a peer recorded the short file as fully ingested (48,750 of
    // 220,118 rows). The cut came from a stream the extension's restart broke off mid-way: Chrome landed the bytes
    // written so far as the .zst, with no .torrent marker, and the next activation hashed it as "complete". A file
    // whose size differs from the recipe is stale: drop it (and its marker) and rebuild, never hash or serve it.
    // Without a recipe a marker-less file can't be checked, so it is rebuilt as well.
    const rec = await _queryWorker(`SELECT total_bytes FROM p2p_seed_recipe WHERE seed_id = $1`, [seedId]).catch(() => null);
    const want = rec?.rows?.[0]?.total_bytes;
    const noMarker = !tf || !tf.size;
    if ((want != null && Number(want) !== df.size) || (want == null && noMarker)) {
      persistP2p('warn', `seed #${seedId}: kept file is ${df.size.toLocaleString()} bytes, its recipe says ` +
        `${want == null ? 'nothing (no recipe)' : Number(want).toLocaleString()}${noMarker ? ', no .torrent marker' : ''}: ` +
        `dropping it and rebuilding (a short file is never hashed or served)`);
      try { await dir.removeEntry(base + '.zst'); } catch {}
      try { await dir.removeEntry(base + '.torrent'); } catch {}
      return null;
    }
    // .zst present, size matches the recipe, but no .torrent marker = the stream completed and Chrome stopped before
    // the marker was written: re-hash this file, never re-stream the table (2026-10-19).
    if (noMarker) return { torrentBuf: null, file: df, totalBytes: df.size, needsTorrent: true };
    return { torrentBuf: new Uint8Array(await tf.arrayBuffer()), file: df, totalBytes: df.size };   // File, NOT bytes in memory
  } catch { return null; }   // NotFoundError = not cached yet
}
// The .zst is written by the stream itself (createVirtualTorrent opts.writable); only the .torrent — the
// "entry complete" marker — is written here, after it.
async function seedCacheSaveTorrent(seedId, maxRowid, torrentBuf) {
  try {
    const dir = await seedCacheDir();
    const w = await (await dir.getFileHandle(seedCacheBase(seedId, maxRowid) + '.torrent', { create: true })).createWritable();
    await w.write(torrentBuf); await w.close();
  } catch (e) { logMsg(`seed cache: save #${seedId} torrent failed — ${e.message} (will rebuild next start)`); }
}
// ORPHANED SWAP FILES (2026-10-16). A createWritable stream cut off by a Chrome restart/crash leaves its
// <name>.crswap behind; nothing ever removed them — 8.5 GB of them sat in snap-transfer on a 95%-full disk.
// At P2P init no write of ours can be in progress, so sweep both OPFS staging dirs.
async function sweepOrphanSwapFiles() {
  try {
    const root = await navigator.storage.getDirectory();
    let freed = 0, n = 0;
    for (const dn of ['p2p-seed-cache', 'snap-transfer']) {
      let dir; try { dir = await root.getDirectoryHandle(dn); } catch { continue; }
      for await (const [name, h] of dir) {
        // .zst.part: a seed file whose stream never finished (see activateSeed), never a usable copy
        if (h.kind === 'file' && (name.endsWith('.crswap') || (dn === 'p2p-seed-cache' && name.endsWith('.zst.part')))) {
          try { freed += (await h.getFile()).size; await dir.removeEntry(name); n++; } catch {}
        }
      }
    }
    if (n) logMsg(`swept ${n} orphaned .crswap file(s) (${(freed / 1e9).toFixed(1)} GB) from OPFS staging dirs`);
  } catch {}
}

// ---- Seed recipe / frame index (board #36, docs/P2P-SEED-SERVING.md) ----
const SEED_CODEC = 'libzstd@bokuweb-0.0.27:L3:4MB-frames';
// See the ids-seed retirement in the seed builder (#20/4/2 part 3). True only for an ids seed of a table listed in
// _meta.rederived_tables that was already built without the rederived_at column: its recipe's pinned columns lack it,
// or (no recipe) it has an infohash, i.e. bytes cut by an older build. A never-built seed is cut fresh with the field.
async function idsSeedPredatesRederived(seedId, table, seedMeta) {
  let list = [];
  try { list = JSON.parse((await metaValue('rederived_tables')) || '[]'); } catch { list = []; }
  if (!Array.isArray(list) || !list.includes(table)) return false;
  const rec = await _queryWorker(`SELECT cols_json FROM p2p_seed_recipe WHERE seed_id = $1`, [seedId]).catch(() => []);
  const row = Array.isArray(rec) ? rec[0] : rec?.rows?.[0];
  if (row?.cols_json) { try { return !JSON.parse(row.cols_json).includes('rederived_at'); } catch { return false; } }
  return !!seedMeta?.infohash;
}

async function saveSeedRecipe(seedId, table, flavor, cols, frames, totalBytes) {
  const shas = await Promise.all(frames.map((f) => f.sha));
  await _queryWorker(`INSERT OR REPLACE INTO p2p_seed_recipe (seed_id, table_name, flavor, cols_json, codec, frame_count, total_bytes) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [seedId, table, flavor, JSON.stringify(cols), SEED_CODEC, frames.length, totalBytes]);
  await _queryWorker(`DELETE FROM p2p_seed_frames WHERE seed_id = $1`, [seedId]);
  for (let i = 0; i < frames.length; i += 200) {   // batched: one statement per 200 frames
    const part = frames.slice(i, i + 200);
    const vals = part.map((f, j) => `(${Number(seedId)},${f.no},${Number(f.lo)},${Number(f.hi)},${f.off},${f.len},'${shas[i + j]}')`).join(',');
    await _queryWorker(`INSERT INTO p2p_seed_frames (seed_id, frame_no, rowid_lo, rowid_hi, byte_offset, byte_len, sha1) VALUES ${vals}`);
  }
}
// Rebuild every frame of a seed from the DB and check it against the stored SHA-1 and, when the cache file exists,
// against the file's bytes at that offset. The prototype's proof that a seed can be served without its file copy.
async function verifySeedFrames(seedId, maxFrames) {
  const rec = (await _queryWorker(`SELECT * FROM p2p_seed_recipe WHERE seed_id = $1`, [seedId]))?.rows?.[0];
  if (!rec) return { error: `seed #${seedId} has no recipe (built before the frame index, or not rowid-paged)` };
  const frames = (await _queryWorker(`SELECT * FROM p2p_seed_frames WHERE seed_id = $1 ORDER BY frame_no`, [seedId]))?.rows || [];
  const cols = JSON.parse(rec.cols_json);
  const a = activeTorrents.get(Number(seedId)) || activeTorrents.get(String(seedId));
  const file = a?.file || null;
  const out = { seedId, table: rec.table_name, flavor: rec.flavor, frames: frames.length, checked: 0, hashOk: 0, fileOk: 0, fileChecked: 0, mismatches: [], ms: 0 };
  const t0 = Date.now();
  for (const f of frames.slice(0, maxFrames || frames.length)) {
    const bytes = await regenerateFrame(_queryWorkerLow, rec.table_name, { ridLo: f.rowid_lo, ridHi: f.rowid_hi, cols, flavor: rec.flavor });
    const h = await sha1Hex(bytes); out.checked++;
    if (h === f.sha1 && bytes.byteLength === Number(f.byte_len)) out.hashOk++;
    else if (out.mismatches.length < 5) out.mismatches.push({ frame: f.frame_no, want: f.sha1, got: h, wantLen: f.byte_len, gotLen: bytes.byteLength });
    if (file) {
      const slice = new Uint8Array(await file.slice(Number(f.byte_offset), Number(f.byte_offset) + Number(f.byte_len)).arrayBuffer());
      out.fileChecked++; if (await sha1Hex(slice) === h) out.fileOk++;
    }
    await new Promise((r) => setTimeout(r, 50));   // yield the connection between frames
  }
  out.ms = Date.now() - t0;
  return out;
}

async function onDemandStoreFor(seedId, pieceLength, totalBytes, seedLabel) {
  try {
    const rec = (await _queryWorker(`SELECT * FROM p2p_seed_recipe WHERE seed_id = $1`, [seedId]))?.rows?.[0];
    if (!rec || Number(rec.total_bytes) !== Number(totalBytes) || rec.codec !== SEED_CODEC) return null;
    const frames = (await _queryWorker(`SELECT frame_no, rowid_lo, rowid_hi, byte_offset, byte_len, sha1 FROM p2p_seed_frames WHERE seed_id = $1 ORDER BY frame_no`, [seedId]))?.rows || [];
    if (frames.length !== Number(rec.frame_count)) return null;
    const cols = JSON.parse(rec.cols_json);
    logMsg(`${seedLabel}: serving ON DEMAND from the DB (${frames.length} frames, recipe verified per piece)`);
    return createOnDemandStore(pieceLength, {
      length: Number(totalBytes), frames,
      regen: (f) => throttledRegen(() => regenerateFrame(_queryWorkerLow, rec.table_name, { ridLo: f.rowid_lo, ridHi: f.rowid_hi, cols, flavor: rec.flavor }), `${seedLabel} frame ${f.frame_no}`),
      onMismatch: (f) => {
        persistP2p('warn', `seed #${seedId} (${rec.table_name}.${rec.flavor}) frame ${f.frame_no} no longer matches its hash: retiring the seed so it is re-cut`);
        try { if (activeTorrents.has(seedId)) deactivateSeed(seedId); } catch {}
        _execWorker('snap:seed-retire', { seedId }).catch(() => {});
        seedCacheDropSeed(seedId).catch(() => {});
      },
    });
  } catch (e) { persistP2p('warn', `seed #${seedId}: on-demand store unavailable (${e.message}); serving from the cache file`); return null; }
}

// SERVING THROTTLE (2026-11-04, the maintainer: "the ext is slowing down my system"). Measured on dev-a: the extension process
// read 24 GB from disk in 34 min (~12 MB/s) while dev-b pulled ranges; every on-demand piece re-reads its frame's rows
// from the DB and several seeds regenerated at once. Now: ONE frame regenerates at a time across all seeds, and after
// each one we pause for SERVE_PAUSE_FACTOR x its duration, so serving uses at most ~1/(1+factor) of the DB connection
// (default 2 -> about a third). Sync gets slower; the machine and capture stay responsive.
// _meta p2p_serve_pause_factor tunes it (0 = no pause, never an off switch).
let _regenChain = Promise.resolve();
let _servePauseFactor = 2;
// SLOW PIECES ARE LOGGED (#37/5, 2026-11-21). WebTorrent drops a wire whose piece request gets no answer within 30 s
// (PIECE_TIMEOUT). 11-21 07:08Z an on-demand wire for fb_comments #239 dropped at 57% after ~45 s without progress,
// while this host built another seed. One line per piece answered after more than 10 s says which part it was.
// ANSWER FIRST, THEN PAUSE (#37/5, 2026-11-21). The pause used to sit inside the promise the asking peer waits on, so a
// piece took queue + regen + 2 x regen: 11-21 12:12:45Z frame 47 of #239 regenerated in 13 s and was answered after
// 38 s (26 s of it pause), past the 30 s timeout. The piece is now answered as soon as its regen finishes, and the pause
// is a gap in the chain before the NEXT regen starts: the DB is paced exactly as before, the peer no longer waits for it.
function throttledRegen(fn, label) {
  const tq = Date.now();
  let pause = 0;
  const run = _regenChain.then(async () => {
    const t0 = Date.now();
    try { return await fn(); }
    finally {
      const ms = Date.now() - t0;
      pause = _servePauseFactor > 0 ? ms * _servePauseFactor : 0;
      const total = (t0 - tq) + ms;
      if (total > 10_000) persistP2p('warn', `${label || 'on-demand piece'}: answered after ${Math.round(total / 1000)} s (queued ${Math.round((t0 - tq) / 1000)} s, regen ${Math.round(ms / 1000)} s; the next regen waits ${Math.round(pause / 1000)} s); a peer drops the wire at 30 s`);
    }
  });
  const gap = () => (pause > 0 ? new Promise((r) => setTimeout(r, pause)) : undefined);
  _regenChain = run.then(gap, gap);
  return run;
}
async function refreshServeThrottle() {
  const v = await metaValue('p2p_serve_pause_factor');
  _servePauseFactor = v != null && Number(v) >= 0 ? Number(v) : 2;
}

// SERVED-SEED FILE SWEEP (2026-11-04). A seed served from its .zst file reads the disk once per byte served, not the DB
// rows behind it (~10x the bytes, plus recompression). So a built file is now KEPT while the seed is in use and
// dropped once nobody has been connected to it for SEED_FILE_IDLE_MS (the on-demand recipe still serves it later).
// That trades a bounded amount of disk (compressed, only for seeds peers are pulling) for the repeated DB reads.
const SEED_FILE_IDLE_MS = 6 * 60 * 60 * 1000;
const _seedLastWireAt = new Map();   // seedId -> ms a peer was last connected
// HARD CAP (2026-11-04, agent-b #1477): kept files total at most _meta p2p_seed_file_cap_bytes (default 10 GB); over
// it, the least-recently-used files are dropped first, in use or not. This is the bounded exception the maintainer approved on
// 11-04 ("yes, do 1 and 2") to the no-full-copies rule (P2P-SEED-SERVING): never an unbounded cache again.
const SEED_FILE_CAP_DEFAULT = 10e9;
async function sweepIdleSeedFiles() {
  const now = Date.now();
  for (const [id, e] of activeTorrents) if ((e.torrent?.wires?.length || 0) > 0) _seedLastWireAt.set(id, now);
  const capRaw = await metaValue('p2p_seed_file_cap_bytes');
  const cap = capRaw != null && Number(capRaw) >= 0 ? Number(capRaw) : SEED_FILE_CAP_DEFAULT;
  const kept = [...activeTorrents].filter(([, e]) => e.file && e.recipeOk)
    .map(([id, e]) => ({ id, e, last: _seedLastWireAt.get(id) || e.activatedAt || now, size: Number(e.file.size) || 0 }))
    .sort((a, b) => a.last - b.last);
  let total = kept.reduce((n, k) => n + k.size, 0);
  const overCap = new Set();
  for (const k of kept) { if (total <= cap) break; overCap.add(k.id); total -= k.size; }
  for (const [id, e] of activeTorrents) {
    if (!e.file || !e.recipeOk) continue;
    const last = _seedLastWireAt.get(id) || e.activatedAt || now;
    if (now - last < SEED_FILE_IDLE_MS && !overCap.has(id)) continue;
    // switch it to on-demand: stop and re-activate (the recipe serves it), then the file is dropped
    // A closed range goes cold (warmed on demand, CL-9); anything else (open tails, legacy seeds) is re-activated at
    // once: with its .torrent kept and no .zst, activateSeed serves it from the recipe without re-streaming.
    try { deactivateSeed(id); const freed = await seedCacheDropZst(id, e.seedMeta?.max_rowid);
      persistP2p('info', `seed #${id} ${overCap.has(id) ? 'over the kept-file cap' : 'idle ' + Math.round((now - last) / 3600e3) + ' h'}: dropped its ${(freed / 1e6).toFixed(1)} MB file; it serves on demand when asked`);
      if (!closedRanges.has(id)) await activateSeed(id);
    } catch {}
  }
}

// Delete only a seed's .zst copy (keep its .torrent); returns the bytes freed (0 if there was none).
async function seedCacheDropZst(seedId, maxRowid) {
  try {
    const dir = await seedCacheDir();
    const name = seedCacheBase(seedId, maxRowid) + '.zst';
    let size = 0; try { size = (await (await dir.getFileHandle(name)).getFile()).size; } catch { return 0; }
    await dir.removeEntry(name);
    return size;
  } catch { return 0; }
}

async function seedCacheDropSeed(seedId) {
  try {
    const dir = await seedCacheDir();
    for await (const name of dir.keys()) if (name.startsWith(`seed-${seedId}-`)) await dir.removeEntry(name).catch(() => {});
  } catch {}
}
async function seedCachePrune(keepSeedIds) {
  try {
    const dir = await seedCacheDir();
    const keep = new Set([...keepSeedIds].map(String));
    for await (const name of dir.keys()) {
      const m = name.match(/^seed-(\d+)-/);
      if (m && !keep.has(m[1])) await dir.removeEntry(name).catch(() => {});
    }
  } catch {}
}

// IN-FLIGHT GUARD (2026-10-16). activeTorrents is set only AFTER the (minutes-long) build, so a second activateSeed
// for the same seed during the build passed the check and streamed the whole table AGAIN into the same cache file
// (fb_reactions data streamed twice at once: 25,626 and 15,517 of 583,406). Second callers await the first build.
const _activating = new Map();   // seedId → Promise of the in-progress activation
async function activateSeed(seedId, prefetchedMeta, opts = {}) {
  if (activeTorrents.has(seedId)) {
    logMsg(`↑ seed #${seedId} already active`);
    return;
  }
  if (_activating.has(seedId)) { logMsg(`↑ seed #${seedId} already activating — joining that build`); return _activating.get(seedId); }
  const p = activateSeedInner(seedId, prefetchedMeta, opts);
  _activating.set(seedId, p);
  try { return await p; } finally {
    _activating.delete(seedId);
    // RETIRED WHILE ACTIVATING = A ZOMBIE (2026-11-20, dev-b #3249). The planner may retire a seed whose build is in
    // flight (a duplicate cut, or a re-cut of a stale pair). deactivateSeed() then finds nothing in activeTorrents,
    // the build finishes, and the torrent goes live for a retired seed. It stays advertised while serving nothing
    // (dev-a's marketplace delta 5361: 471 peer connections, 0 useful bytes, dev-b's only small download lane
    // stuck 12 h). Re-read the row once the build is done and tear it down if it was retired meanwhile.
    if (activeTorrents.has(seedId)) {
      try {
        const m = await _execWorker('snap:seed-get', { seedId });
        if (m?.retired_at || m?.seed?.retired_at) { logMsg(`↓ seed #${seedId} was retired during its build — not serving it`); deactivateSeed(seedId); }
      } catch {}
    }
  }
}
async function activateSeedInner(seedId, prefetchedMeta, opts = {}) {
  if (!wtClient) throw new Error('P2P not started');

  // Use prefetched metadata if provided, otherwise fetch from DB
  let seedMeta = prefetchedMeta;
  // A pre-max_rowid seed: snap:seed-get pins its row cutoff, so streaming it stays index-served.
  if (!seedMeta || seedMeta.max_rowid == null) {
    seedMeta = await _execWorker('snap:seed-get', { seedId });
    if (seedMeta?.error) throw new Error(seedMeta.error);
  }

  const table = seedMeta.table_name;
  const flavor = seedMeta.flavor;
  const timeRange = {};
  if (seedMeta.time_from) timeRange.from = seedMeta.time_from;
  if (seedMeta.time_to) timeRange.to = seedMeta.time_to;

  const seedLabel = `↑ #${seedId} ${shortTable(table)}.${flavor}`;
  // ids SEEDS CUT BEFORE ids ROWS CARRIED rederived_at (board #20/4/2 part 3, 2026-11-14, agreed with agent-b #2518).
  // Such a seed's pinned columns lack rederived_at, so its frames regenerate the old bytes forever: a re-derived row
  // never shows as 'revised' to a peer, and a closed range is never re-cut on its own. For a table that HAS re-derived
  // rows (_meta.rederived_tables, kept by the re-derive pass and the ingest upsert) such a seed is retired once and
  // re-cut with the field. Every other table's ids seeds are left alone.
  if (flavor === 'ids' && await idsSeedPredatesRederived(seedId, table, seedMeta)) {
    persistP2p('info', `seed #${seedId} (${table}.ids): cut before ids rows carried rederived_at, and the table has re-derived rows: retiring it so it is re-cut with the field`);
    await _execWorker('snap:seed-retire', { seedId }).catch(() => {});
    seedCacheDropSeed(seedId).catch(() => {});
    return;
  }
  logMsg(`${seedLabel}: creating torrent (#${seedId})...`);

  // Create virtual torrent with cutoff and flavor — from the build cache when this frozen seed was built before
  const seedTotal = seedMeta.row_count || 0;
  let cached = await seedCacheLoad(seedId, seedMeta.max_rowid);
  // WARM BUILDS THE FILE ONCE (2026-11-05, agent-b #1503/#1505). A closed range warmed for a peer used to serve from
  // its recipe: every piece regenerated from the DB on the low-priority queue. With the DB busy (the weekly full
  // snapshot dump, 11-05 03-05Z) pieces came slower than the downloader's 90 s no-progress timeout and two pulls
  // stalled for hours. A warm now streams the range ONCE into its .zst (same bytes, same infohash: the frames are
  // deterministic and checked against the recipe) and serves from the file, held under the kept-file cap
  // (p2p_seed_file_cap_bytes) and dropped after 6 h idle. Over the cap it keeps serving from the recipe.
  if (opts.buildFile && cached?.onDemandOnly) {
    const capRaw = await metaValue('p2p_seed_file_cap_bytes');
    const cap = capRaw != null && Number(capRaw) >= 0 ? Number(capRaw) : SEED_FILE_CAP_DEFAULT;
    let kept = 0; for (const [, e] of activeTorrents) if (e.file) kept += Number(e.file.size) || 0;
    if (kept + (Number(seedMeta.byte_size) || 0) <= cap) { cached = null; logMsg(`${seedLabel}: warm: building its file once (no per-piece DB regeneration)`); }
  }
  if (cached?.needsTorrent) {
    logMsg(`${seedLabel}: seed cache file complete but unhashed (${(cached.totalBytes / 1e6).toFixed(1)}MB) — hashing it, no DB stream`);
    try {
      cached = await createVirtualTorrent(_queryWorkerLow, table, null, () => {}, { flavor, existingFile: cached.file });
      await seedCacheSaveTorrent(seedId, seedMeta.max_rowid, cached.torrentBuf);
    } catch (e) { logMsg(`${seedLabel}: re-hash of cached file failed — ${e.message}; rebuilding`); cached = null; }
  } else if (cached) logMsg(`${seedLabel}: loaded from seed cache (${(cached.totalBytes / 1e6).toFixed(1)}MB, no DB stream)`);
  // Not cached: stream straight into the cache's .zst file (no whole-seed buffer in memory).
  let streamOpts = {};
  if (!cached) {
    // Seeds compress with libzstd level 3 (zstd-write.js / zstd-codec.js, phase C-B 2026-10-21). The interim raw-seed
    // rule and the >8 GB re-seed pause (b8ddb9c, after zstdify's level-3 leak OOM'd the offscreen) are gone: libzstd
    // runs ~1 GB/s with no memory growth, and the yad2 recs/results copies come back ~20x smaller.
    const dir = await seedCacheDir();
    // Streamed under a .part name and moved to .zst only once the stream has closed (2026-11-25, #20/4/2): a stream the
    // extension's restart cut off can land as a short file, and a .zst must only ever be a whole one. sweepOrphanSwapFiles
    // removes leftover .part files at init, when no writer of ours can be running.
    const base = seedCacheBase(seedId, seedMeta.max_rowid);
    try { await dir.removeEntry(base + '.zst'); } catch {}   // a stale copy must not outlive the rebuild
    const zh = await dir.getFileHandle(base + '.zst.part', { create: true });
    streamOpts = { ...streamOpts, writable: await zh.createWritable(), getFile: async () => { await zh.move(base + '.zst'); return zh.getFile(); } };
  }
  // FRAME INDEX (board #36): every frame a fresh build emits, with its offset in the file and its SHA-1, so the seed can
  // later be served by regenerating pieces from the DB (docs/P2P-SEED-SERVING.md). Stored after a successful build.
  const frameIdx = []; let frameOff = 0; let frameCols = null;
  const onFrame = (f) => {
    frameCols = frameCols || f.cols;
    frameIdx.push({ no: frameIdx.length, lo: f.ridLo, hi: f.ridHi, off: frameOff, len: f.bytes.byteLength, sha: sha1Hex(f.bytes) });
    frameOff += f.bytes.byteLength;
  };
  let built;
  try { built = cached || await createVirtualTorrent(
    _queryWorkerLow,  // seed streaming is low-priority — must not starve downloads/ingests
    table,
    Object.keys(timeRange).length > 0 ? timeRange : null,
    // Progress: show "X / total" and update the SAME log line in place (keyed by
    // this seed) instead of appending a new line every batch.
    (rows) => logMsg(
      `${seedLabel}: ${rows.toLocaleString()}${seedTotal ? ' / ' + seedTotal.toLocaleString() : ''} rows streamed`,
      `stream:${seedId}`
    ),
    { importedAtCutoff: seedMeta.imported_at_cutoff, maxRowid: seedMeta.max_rowid, minRowid: seedMeta.range_lo ?? null, flavor, ...streamOpts, onFrame,
      // STREAM PROFILE (board #36): one persisted line per built seed — where the time went.
      onStats: (x) => {
        const mb = x.rawBytes / 1e6, s = x.wallMs / 1e3;
        persistP2p('info', `seed stream stats ${seedLabel}: ${x.rows.toLocaleString()} rows, ${mb.toFixed(1)} MB raw -> ${(x.zBytes / 1e6).toFixed(1)} MB, ` +
          `${s.toFixed(1)} s wall (${(mb / Math.max(s, 0.001)).toFixed(2)} MB/s raw); query ${(x.queryMs / 1e3).toFixed(1)} s over ${x.batches} batches, ` +
          `encode ${(x.encodeMs / 1e3).toFixed(1)} s, compress ${(x.compressMs / 1e3).toFixed(1)} s, pause ${(x.pauseMs / 1e3).toFixed(1)} s`);
      } }
  ); } catch (e) { try { await streamOpts.writable?.abort(); } catch {} throw e; }
  const { torrentBuf, file } = built;
  let totalBytes = built.totalBytes;
  if (totalBytes == null) totalBytes = (await parseTorrent(torrentBuf)).length;   // on-demand-only entry: no file to size

  logMsg(`${seedLabel}: torrent ready (${(totalBytes / 1e6).toFixed(1)}MB${file ? '' : ', no file: on demand'})`);
  if (!cached) await seedCacheSaveTorrent(seedId, seedMeta.max_rowid, torrentBuf);
  if (!cached && frameIdx.length && frameCols && frameOff === totalBytes) {
    // awaited: the store choice below reads the recipe back
    await saveSeedRecipe(seedId, table, flavor, frameCols, frameIdx, totalBytes)
      .then(() => logMsg(`${seedLabel}: frame index stored (${frameIdx.length} frames)`))
      .catch((e) => persistP2p('warn', `seed #${seedId} frame index not stored: ${e.message}`));
  }

  // Parse torrent to get piece length and infohash
  const parsed = await parseTorrent(torrentBuf);
  // Record what this seed actually is (infohash, bytes, exact rows) on the seed row — the range planner needs bytes/row,
  // and a cold closed range is advertised from its stored infohash (docs/P2P-RANGE-SEEDS.md CL-2). Cheap PK update.
  _execWorker('snap:seed-update-meta', { seedId, infohash: parsed.infoHash, byteSize: totalBytes,
    rowCount: built.rows ?? null }).catch(() => {});
  const cr = closedRanges.get(seedId);
  if (cr) { cr.infohash = parsed.infoHash; cr.byte_size = totalBytes; if (built.rows != null) cr.row_count = built.rows; }

  // ON-DEMAND SERVING (board #36, docs/P2P-SEED-SERVING.md §3). A seed with a recipe whose size matches this torrent
  // serves its pieces by regenerating frames from the DB (low-priority queue) and checking each frame's SHA-1; a
  // mismatch retires the seed (it is re-cut), never served. Seeds without a recipe (built before the frame index, or not
  // rowid-paged) keep serving from their cache file. The cache file is still written for now: removing it is migration
  // step 4, once on-demand serving has been seen working live.
  const onDemand = await onDemandStoreFor(seedId, parsed.pieceLength, totalBytes, seedLabel);
  if (!onDemand && !file) {
    // no recipe (or it no longer matches) and no file left: this seed can't be served at all: retire it so it is re-cut
    persistP2p('warn', `seed #${seedId} (${table}.${flavor}): no cache file and no usable recipe: retiring it so it is re-cut`);
    await _execWorker('snap:seed-retire', { seedId }).catch(() => {});
    seedCacheDropSeed(seedId).catch(() => {});
    return;
  }
  // A file, when there is one, serves cheaper than regenerating every piece from the DB (2026-11-04): keep it while the
  // seed is in use; sweepIdleSeedFiles drops it after SEED_FILE_IDLE_MS without peers, and the recipe serves it after
  // that. (Until 11-04 the file was deleted right here, so every download, and every retry, re-read the DB.)
  const store = file ? createFileStore(parsed.pieceLength, file) : onDemand;

  // Seed the torrent — skip cache wrapper (data is already in memory)
  const torrent = wtClient.add(torrentBuf, {
    skipVerify: true,
    preloadedStore: store,
    storeCacheSlots: 0,
    announce: WT_ANNOUNCE,
  });

  activeTorrents.set(seedId, { torrent, file: file || null, seedMeta, recipeOk: !!onDemand, activatedAt: Date.now() });

  torrent.on('upload', () => {
    broadcastState();
  });

  torrent.on('error', err => {
    logMsg(`${seedLabel}: error — ${err.message}`);
  });

  torrent.on('trackerAnnounce', () => {
    logMsg(`${seedLabel}: tracker announced (${torrent.numPeers} peers)`);
  });

  torrent.on('warning', err => {
    logMsg(`${seedLabel}: warning — ${err.message || err}`);
  });

  torrent.on('wire', (wire) => {
    // A peer's visit counts for the kept-file sweep at connect AND at disconnect. The sweep only sampled
    // wires.length every 5 min, so a whole download between two samples (17 s for this 58.7 MB seed) left no trace:
    // seed #1722 served two fresh consumers at 02:45 and 02:50Z (11-14) and its file was dropped as "idle 6 h" at
    // 02:59Z. The next consumer got it served on demand from the DB, ~20 min instead of ~20 s (#37/2 (b)).
    _seedLastWireAt.set(seedId, Date.now());
    wire.on('close', () => _seedLastWireAt.set(seedId, Date.now()));
    const stats = getSeedStat(seedId);
    stats.wires++;
    if (wire.peerId) stats.peerIds.add(wire.peerId);
    // ON-DEMAND WIRES ARE PERSISTED (#37/4, 2026-11-17): consumer 9334 sat at 0 peers on on-demand seed #3488 for 9 min
    // while this side showed a wire with 0 bytes sent, and the in-memory lines named only table.flavor, so which seed a
    // wire belonged to, how long it lived and what it carried was unrecoverable. One line per wire, on-demand seeds only.
    const onDemandWire = !file;
    const wireT0 = Date.now();
    const peerTag = String(wire.peerId || '?').slice(-8);   // the TAIL: every WebTorrent id starts '-WW0' (hex 2d575730)
    let everInterested = false; wire.once('interested', () => { everInterested = true; });
    (onDemandWire ? (m) => persistP2p('info', m) : logMsg)(`${seedLabel}: peer ${peerTag} connected${onDemandWire ? ' (served on demand)' : ''}`);
    wire.on('close', () => {
      // Count a completed serve if this peer pulled the whole seed from us.
      if (torrent.length && wire.uploaded >= torrent.length && !wire._servedCounted) {
        wire._servedCounted = true;
        stats.completed++;
      }
      (onDemandWire ? (m) => persistP2p('info', m) : logMsg)(`${seedLabel}: peer ${peerTag} disconnected after ${Math.round((Date.now() - wireT0) / 1000)} s (sent ${(wire.uploaded / 1024).toFixed(0)}KB to this peer${everInterested ? '' : ', peer never sent interested'})`);
      flushSeedStats(seedId).catch(() => {});
    });
  });

  // Persist active seeds (fire-and-forget — don't block activation)
  saveActiveSeeds().catch(() => {});

  // Refresh catalogs with new magnet and broadcast (non-blocking —
  // don't let slow catalog queries delay the next seed activation)
  refreshAndBroadcast().then(() => broadcastState()).catch(() => {});

  broadcastState();
  logMsg(`seeding #${seedId} — magnet: ${(torrent.magnetURI || '(pending)').slice(0, 40)}...`);
}

function deactivateSeed(seedId) {
  const entry = activeTorrents.get(seedId);
  if (!entry) return;

  // Persist final serve stats before teardown (synchronous reads of
  // torrent.uploaded/wires happen before the first await, so the numbers are
  // captured even though destroy() runs immediately after).
  flushSeedStats(seedId).catch(() => {});

  entry.torrent.destroy();
  activeTorrents.delete(seedId);

  // Persist active seeds
  saveActiveSeeds().catch(() => {});

  // Refresh catalogs to remove magnet
  refreshAndBroadcast().then(() => broadcastState()).catch(() => {});

  logMsg(`stopped seeding #${seedId}`);
}

// ---- Cold closed ranges, warmed on demand (docs/P2P-RANGE-SEEDS.md D8, CL-9) ----
// A closed range is not served at boot (it would cost a torrent + tracker/TURN slot per range forever). A downloader
// that wants one sends 'seedwant' {seedId}; we activate it, keep at most p2p_range_warm_cap (default 4) closed ranges
// warm (least-recently-wanted one without connected wires is stopped first), and re-broadcast the catalog so its
// magnet appears. Requests are rate-limited per (peer, seed) and run one at a time (an activation that has no cache
// streams its whole range through the DB). A range never built (no infohash ⇒ no cache) needs disk: R3 guard.
const RANGE_WARM_CAP_DEFAULT = 4;
const SEEDWANT_PEER_MIN_MS = 60_000;
const warmClosed = new Map();          // seedId → ms of the last want (LRU of warm closed ranges)
const _seedWantSeen = new Map();       // `${peerId}:${seedId}` → ms (per-peer rate limit)
let _warmChain = Promise.resolve();
async function handleSeedWant(slug, msg, peerId) {
  const seedId = Number(msg?.seedId);
  const s = closedRanges.get(seedId);
  if (!s || tableToApp.get(s.table_name) !== slug) return;   // not ours / not a closed range of this app
  // #185: warm ranges only for a trust-verified peer (rooms are gated too); a zip member only for what the zip shares.
  if (!isTrustGroupPeer(peerId) && !zipDataOutTo(peerId, slug, s.table_name)) return;
  const k = `${peerId}:${seedId}`, now = Date.now();
  if (now - (_seedWantSeen.get(k) || 0) < SEEDWANT_PEER_MIN_MS) return;
  _seedWantSeen.set(k, now);
  warmClosed.set(seedId, now);
  if (activeTorrents.has(seedId)) {   // already warm: just make sure the asker has the magnet
    const cat = localDataCatalogs.get(slug);
    if (cat) sendDataCatalog(slug, peerId);
    return;
  }
  _warmChain = _warmChain.then(async () => {
    if (activeTorrents.has(seedId) || !closedRanges.has(seedId)) return;
    if (!s.infohash) {
      // AN EMPTY CLOSED RANGE (2026-11-23, #351). A range whose rows are all gone (dev-b's ig_post_likers has no rowid in
      // 26,648,877..34,322,818, so #2596-#2598 hold nothing) was still advertised with its planned row_count (2,000,000,
      // the range width). Every warm streamed 0 rows, the build failed into the unpersisted log, and dev-a re-asked
      // every 10 min for 19 days without ever getting a magnet. A rowid probe is one PK seek: when it finds nothing,
      // record the range as empty (row_count 0), say so, and stop advertising it (rangeSeedEntries skips it).
      const probe = await _queryWorker(`SELECT 1 AS x FROM "${s.table_name}" WHERE rowid BETWEEN $1 AND $2 LIMIT 1`,
        [Number(s.range_lo), Number(s.max_rowid)]).catch(() => null);
      if (probe && !probe.rows?.length) {
        s.row_count = 0;
        await _execWorker('snap:seed-update-meta', { seedId, infohash: null, byteSize: 0, rowCount: 0 }).catch(() => {});
        persistP2p('info', `↑ closed range #${seedId} ${shortTable(s.table_name)}.${s.flavor} [${s.range_lo}..${s.max_rowid}] is EMPTY (no rows left in it): recorded as 0 rows, no longer advertised (asked by ${peerLabel(peerId)})`);
        await refreshDataCatalog(slug);
        const cat = localDataCatalogs.get(slug);
        if (cat) sendDataCatalog(slug);
        return;
      }
      const floorRaw = await metaValue('p2p_range_min_headroom_bytes');
      const floor = floorRaw != null ? Number(floorRaw) : 10e9;
      const head = await storageHeadroom();
      if (head != null && head < floor) {
        persistP2p('warn', `RANGE GUARD: not building cold range #${seedId} (${shortTable(s.table_name)}.${s.flavor}) for ${peerLabel(peerId)} — storage headroom ${(head / 1e9).toFixed(1)} GB < ${(floor / 1e9).toFixed(1)} GB`);
        return;
      }
    }
    // PERSISTED (2026-10-23): a consumer on dev-c waited ~2 h for a cold range that had never been built, and neither
    // side's log table said so — the build (67 min behind other seed streams) and the hand-over were invisible.
    const warmT0 = Date.now();
    persistP2p('info', `↑ warming closed range #${seedId} ${shortTable(s.table_name)}.${s.flavor} [${s.range_lo}..${s.max_rowid}] for ${peerLabel(peerId)}${s.infohash ? '' : ' (never built: streaming it from the DB first)'}`);
    await activateSeed(seedId, undefined, { buildFile: true });
    persistP2p('info', `↑ closed range #${seedId} ${shortTable(s.table_name)}.${s.flavor} warm after ${Math.round((Date.now() - warmT0) / 1000)} s — magnet sent to the data room (asked by ${peerLabel(peerId)})`);
    // LRU cap: stop the least-recently-wanted warm ranges beyond the cap — never one a peer is connected to.
    const capRaw = await metaValue('p2p_range_warm_cap');
    const cap = capRaw != null && Number(capRaw) > 0 ? Number(capRaw) : RANGE_WARM_CAP_DEFAULT;
    for (const id of [...warmClosed.keys()]) if (!activeTorrents.has(id)) warmClosed.delete(id);
    const lru = [...warmClosed].sort((a, b) => a[1] - b[1]).map(([id]) => id);
    let over = lru.length - cap;
    for (const id of lru) {
      if (over <= 0 || id === seedId) continue;
      if ((activeTorrents.get(id)?.torrent?.wires?.length || 0) > 0) continue;
      deactivateSeed(id); warmClosed.delete(id); over--;
    }
    await refreshDataCatalog(slug);
    const cat = localDataCatalogs.get(slug);
    if (cat) sendDataCatalog(slug);
    broadcastState();
  }).catch((e) => persistP2p('warn', `warm closed range #${seedId} failed: ${e.message}`));   // persisted: a failing warm was invisible for 19 days (#351)
}

// Downloader side: ask the seeders of cold closed ranges we want to serve them (at most 2 asks per pass; each range is
// re-asked at most every retryMs via rangeWarmAsked).
// A RANGE THAT NEVER GETS A MAGNET BACKS OFF AND ALARMS (2026-11-23, #12 / thread #3880). dev-a asked dev-b for three
// cold ig_post_likers ranges every 10 min from 11-04 to 11-23 (~8,000 asks). They were empty on dev-b (no rowids in the
// span) but still advertised as 2M-row ranges, so every ask made dev-b stream an empty range, the warm failed, and no
// magnet ever came. Nothing said so for 19 days. Now each unanswered ask doubles the wait for that range (10 min, 20,
// 40 ... up to 24 h), and the WARM_MISS_ALARM-th one logs a warning naming the range and the seeder. A magnet for it
// clears the count (computeDownloadQueue). Keyed by the seeder's label, not its peer id, so a seeder restart (new peer
// id) does not reset the back-off. In memory: a restart starts the range at 10 min again.
const _warmMiss = new Map();   // "label:table:seedId" -> { n, first, next }
const WARM_MISS_BASE_MS = 10 * 60_000;
const WARM_MISS_MAX_MS = 24 * 3600_000;
const WARM_MISS_ALARM = 6;     // asks with no magnet before the warning (~5 h at the back-off above)
const warmMissKey = (peerId, seed) => `${peerLabel(peerId) || peerId}:${seed.table}:${seed.id}`;
function requestWarmRanges() {
  let n = 0;
  const now = Date.now();
  for (const { peerId, seed } of rangeWarmWanted) {
    if (n >= 2) break;
    if (!isPeerWideWhitelisted(peerId) && !zipDataInFrom(peerId, tableToApp.get(seed.table))) continue;
    const mk = warmMissKey(peerId, seed);
    const miss = _warmMiss.get(mk);
    if (miss && now < miss.next) continue;   // backed off: this range was asked before and no magnet came
    const want = wantActionFor(peerId, tableToApp.get(seed.table));   // the room that peer is in (primary or a zip's)
    if (!want) continue;
    try { want.send({ seedId: seed.id }, { target: peerId }); } catch { continue; }
    rangeWarmAsked.set(seed.infohash || `${peerId}:${seed.id}`, now);
    const m = miss || { n: 0, first: new Date(now).toISOString() };
    m.n++;
    m.next = now + Math.min(WARM_MISS_MAX_MS, WARM_MISS_BASE_MS * 2 ** (m.n - 1));
    _warmMiss.set(mk, m);
    // Persisted (each range is re-asked at most every retryMs): while the seeder builds the range the consumer has no
    // download and no error, so this line is the only record of what it is waiting for.
    persistP2p('info', `↓ ${peerLabel(peerId)}/${shortTable(seed.table)}.${seed.flavor}: asked to serve cold range #${seed.id} [${seed.lo}..${seed.hi}] — waiting for its magnet${m.n > 1 ? ` (ask ${m.n}; next in ${Math.round((m.next - now) / 60_000)} min)` : ''}`);
    if (m.n === WARM_MISS_ALARM) {
      persistP2p('warn', `↓ ${peerLabel(peerId)}/${shortTable(seed.table)}.${seed.flavor}: cold range #${seed.id} [${seed.lo}..${seed.hi}] asked ${m.n} times since ${m.first} and never served (no magnet): the seeder is not building it. Backing off to ${Math.round((m.next - now) / 3600_000)} h between asks; check the seeder's log for that range.`);
      try { _execWorker('log:write', { lines: [{ scope: 'engine', source: 'p2p', level: 'warn', event: 'p2p.range_warm_unserved', msg: `cold range #${seed.id} of ${seed.table}.${seed.flavor} from ${peerLabel(peerId)} never served after ${m.n} asks`, fields: { seedId: seed.id, table: seed.table, flavor: seed.flavor, lo: seed.lo, hi: seed.hi, peer: peerLabel(peerId), asks: m.n, since: m.first } }] }).catch?.(() => {}); } catch {}
    }
    n++;
  }
}

// ---- Downloads ----
//
// Downloads are fire-and-forget: startDownload() returns immediately after
// adding the torrent. Completion/failure is broadcast via chrome.runtime so
// the dashboard can react regardless of service-worker lifecycle.

function startDownload(peerId, peerSeed) {
  if (!wtClient) throw new Error('P2P not started');
  const dlKey = `${peerId}:${peerSeed.id}`;
  if (activeDownloads.has(dlKey)) throw new Error(`already downloading ${shortTable(peerSeed.table)} from ${peerLabel(peerId)}`);
  if (!peerSeed.magnet) throw new Error(`peer seed ${shortTable(peerSeed.table)} from ${peerLabel(peerId)} has no magnet`);
  if (ownSeedInfoHashes().has(magnetInfoHash(peerSeed.magnet))) throw new Error(`${shortTable(peerSeed.table)}.${peerSeed.flavor} from ${peerLabel(peerId)} is identical to our own seed — nothing to download`);

  // DEDUP across peers: if a download of the SAME table+flavor is already in
  // flight from ANY peer, skip this one. Peers seed identical data, so ingesting
  // yad2_realestate_results.data from 4 peers at once is pure redundant work that
  // saturates the single DB worker (each is a ~236k-row ingest). One peer's
  // download+ingest suffices; the data dedupes via ON CONFLICT anyway.
  for (const [k, e] of activeDownloads) {
    if (e.table === peerSeed.table && e.flavor === peerSeed.flavor) {
      throw new Error(`already downloading ${shortTable(peerSeed.table)}.${peerSeed.flavor} from another peer (${peerLabel(k.split(':')[0])})`);
    }
  }

  // Fresh download request (incl. a user-initiated RETRY of a failed/partial
  // seed): clear any prior failed/completed/analysis state for this seed so the
  // attempt isn't suppressed and the UI reflects the new attempt, not the old
  // verdict.
  failedDlKeys.delete(dlKey);
  completedDlKeys.delete(dlKey);
  transientDlKeys.delete(dlKey);   // fresh attempt — clear the retryable-transient marker
  analyzeResults.delete(dlKey);
  // A CLOSED range (catalog v2 rangeSeeds[]): remember which, so runAnalyze records its verdict by infohash.
  if (peerSeed.lo != null && peerSeed.hi != null) {
    rangeDl.set(dlKey, { infohash: peerSeed.infohash || null, pairInfohash: peerSeed.pairInfohash || null,
      table: peerSeed.table, flavor: peerSeed.flavor, lo: peerSeed.lo, hi: peerSeed.hi, seedId: peerSeed.id });
  } else rangeDl.delete(dlKey);

  const dlLabel = `↓ ${peerLabel(peerId)}/${shortTable(peerSeed.table)}.${peerSeed.flavor}`;
  logMsg(`${dlLabel}: starting download (${(peerSeed.rows || 0).toLocaleString()} rows)...`);

  // STALE TORRENT OBJECT (2026-10-20, the 'Cannot add duplicate torrent' retries): a download that ended through a
  // path that didn't remove its torrent from the client left the infohash registered, so every retry failed at
  // once ('Cannot add duplicate torrent d8bca3bc…', fb_marketplace ids, every ~90 s). If the client still holds
  // this infohash and it is neither an active download nor one of our seeds, destroy that object first (its
  // pieces stay on disk, so the add below resumes from them).
  try {
    const ih = magnetInfoHash(peerSeed.magnet);
    const stale = ih && wtClient.torrents.find((t) => t.infoHash === ih);
    const ours = stale && ([...activeDownloads.values()].some((e) => (e.torrent || e) === stale)
      || [...activeTorrents.values()].some((e) => e.torrent === stale));
    if (stale && !ours) { logMsg(`${dlLabel}: removing a stale torrent object for ${ih.slice(0, 8)} before re-adding`); stale.destroy(); }
    // The SAME content is already one of ours (2026-10-20: yad2_vehicles_cars_results.ids f330e0f0 failed with
    // 'Cannot add duplicate torrent' every ~90 s for 6+ min). Adding it again can only fail, so say which object holds
    // it and stop; the table+flavor dedup above misses it when that object is filed under another key/table name.
    if (stale && ours) {
      const dl = [...activeDownloads.entries()].find(([, e]) => (e.torrent || e) === stale);
      const sd = [...activeTorrents.entries()].find(([, e]) => e.torrent === stale);
      const holder = dl ? `active download ${dl[0]} (${dl[1].table}.${dl[1].flavor})` : `our own seed ${sd ? sd[0] : '?'}`;
      persistP2p('warn', `${dlLabel}: infohash ${ih.slice(0, 8)} is already held by ${holder}; not adding a duplicate`);
      throw new Error(`${shortTable(peerSeed.table)}.${peerSeed.flavor}: same content already held by ${holder}`);
    }
  } catch (e) { if (/already held by/.test(e?.message || '')) throw e; }

  try { const ih = magnetInfoHash(peerSeed.magnet); if (ih) _dlInfohash.set(dlKey, ih); } catch {}
  const torrent = wtClient.add(peerSeed.magnet, {
    announce: WT_ANNOUNCE,
  });

  const dlEntry = { torrent, phase: 'connecting', table: peerSeed.table, flavor: peerSeed.flavor };
  activeDownloads.set(dlKey, dlEntry);
  // ONE ATTEMPT MUST NEVER END ANOTHER (2026-10-21, #30). The 'duplicate torrent' loop: a torrent from an EARLIER attempt
  // of this same dlKey fired its error late, after the scheduler had started the next attempt; its handler then deleted
  // the NEWER attempt's activeDownloads entry and reported the download failed, orphaning the new torrent in the client,
  // and every later retry collided with it ('held by: download <this same key>', 10-21 20:52-20:55Z). Each completion
  // path below only touches the registry (and reports) if the entry is still this attempt's own.
  const isMine = () => activeDownloads.get(dlKey) === dlEntry;
  broadcastState();

  // ---- Lifecycle logging ----
  torrent.on('infoHash', () => {
    logMsg(`${dlLabel}: infohash resolved, looking for peers...`);
    const _ri = rangeDl.get(dlKey); if (_ri && !_ri.infohash) _ri.infohash = torrent.infoHash;
    broadcastState();
  });

  torrent.on('metadata', () => {
    logMsg(`${dlLabel}: metadata received`);
    dlEntry.phase = 'metadata';
    resumableRemember(torrent, peerSeed.table, peerSeed.flavor,
      peerSeed.lo != null && peerSeed.hi != null ? `${peerSeed.lo}..${peerSeed.hi}` : null).catch(() => {});
    broadcastState();
  });
  // 'ready' fires after WebTorrent verified whatever pieces the folder already held (a resumed download).
  let baseBytes = 0;   // verified bytes this attempt started from (a resumed folder): progress = beyond this
  torrent.on('ready', () => {
    const have = torrent.downloaded || 0;
    baseBytes = have;
    if (have > 0) {
      logMsg(`${dlLabel}: RESUMED — ${(have / 1e6).toFixed(0)}MB already on disk and verified (${(torrent.progress * 100).toFixed(1)}%)`);
      persistP2p('info', `download ${dlLabel}: resumed at ${(torrent.progress * 100).toFixed(1)}% (${(have / 1e6).toFixed(0)}MB verified from the kept piece folder)`);
    }
  });

  torrent.on('wire', (wire) => {
    logMsg(`${dlLabel}: BitTorrent wire connected`);
    dlEntry.phase = 'downloading';
    broadcastState();
    wire.on('have', (index) => {
      if (index === 0) logMsg(`${dlLabel}: peer has piece 0 (first have)`);
    });
    wire.on('bitfield', () => {
      logMsg(`${dlLabel}: peer bitfield received`);
    });
    wire.on('unchoke', () => {
      logMsg(`${dlLabel}: peer unchoked us`);
    });
    wire.on('download', (bytes) => {
      if (torrent.downloaded < 100000 || torrent.downloaded % 500000 < 20000) {
        // In-place: refresh one "downloaded X / Y MB" line per download.
        logMsg(`${dlLabel}: downloaded ${(torrent.downloaded / 1e6).toFixed(2)}MB / ${(torrent.length / 1e6).toFixed(2)}MB`, `dl:${dlKey}`);
      }
    });
  });

  torrent.on('noPeers', (announceType) => {
    logMsg(`${dlLabel}: no peers found (${announceType})`);
    broadcastState();
  });

  torrent.on('warning', (msg) => {
    logMsg(`${dlLabel}: warning: ${msg}`);
  });

  torrent.on('download', () => {
    dlEntry.phase = 'downloading';
    broadcastState();
  });

  // ---- Timeout: cancel if no progress for 90s ----
  const DL_TIMEOUT_MS = 90_000;
  let lastProgress = Date.now();
  let lastDownloaded = 0;
  const timeoutTimer = setInterval(() => {
    if (!activeDownloads.has(dlKey)) { clearInterval(timeoutTimer); return; }
    const now = Date.now();
    if (torrent.downloaded > lastDownloaded) {
      lastDownloaded = torrent.downloaded;
      lastProgress = now;
    }
    if (torrent.length > 0 && !done) refreshDlHeadroom().then((head) => {
      if (head == null || head >= _dlFloor || done || !activeDownloads.has(dlKey)) return;
      clearInterval(timeoutTimer);
      done = true;   // torrent.destroy() fires 'close': it must not report this attempt a second time
      const msg = `DISK GUARD: stopped ${dlLabel} at ${(torrent.progress * 100).toFixed(1)}% — storage headroom ${(head / 1e9).toFixed(1)} GB is below the ${(_dlFloor / 1e9).toFixed(1)} GB floor; pieces kept, resumes when there is room`;
      dlGuardRefuse(`${peerSeed.table}:${peerSeed.flavor}`, msg);
      logMsg(msg);
      torrent.destroy();   // keep the store: resumable
      if (isMine()) activeDownloads.delete(dlKey);
      broadcastDlResult(dlKey, null, 'stopped by the disk guard (not enough storage headroom)');
      broadcastState();
    }).catch(() => {});
    if (now - lastProgress > DL_TIMEOUT_MS) {
      clearInterval(timeoutTimer);
      // ONE report per attempt (2026-11-02): torrent.destroy() below fires 'close', whose handler reported the same
      // timeout again. The first report re-dispatched the retry; the second released the retry's lane slot while it
      // ran, so a second big download ran beside it, and the retry stayed "transient", so it was pulled again while
      // its file was being ingested (dev-b #502, 435 MB, 20:39-21:03Z).
      done = true;
      logMsg(`${dlLabel}: timed out — no progress for ${DL_TIMEOUT_MS / 1000}s`);
      // Persisted too (2026-11-10): a 706 MB fb_rgq download stalled every ~30 min and only the "resumed at" lines
      // reached the log table, so why each attempt stopped was gone with the in-memory log.
      persistP2p('warn', `download ${dlLabel}: timed out at ${(torrent.progress * 100).toFixed(1)}% — no progress for ${DL_TIMEOUT_MS / 1000}s (pieces kept, resumes on the next offer)`);
      // KEEP the pieces: a timeout is usually the seeder restarting; the next offer resumes (board #30).
      // pruneDownloadPieceStores drops the folder once its resumable entry expires.
      noteNoDataAttempt(torrent.infoHash, (torrent.downloaded || 0) > baseBytes, dlLabel);
      torrent.destroy();
      if (isMine()) activeDownloads.delete(dlKey);
      broadcastDlResult(dlKey, null, `download timed out (no progress for ${DL_TIMEOUT_MS / 1000}s)`);
      broadcastState();
    }
  }, 5_000);

  let done = false;

  torrent.on('done', async () => {
    if (done) return;
    done = true;
    clearInterval(timeoutTimer);
    noDataStreak.delete(torrent.infoHash);
    try {
      const file = torrent.files[0];
      if (!file) throw new Error('torrent has no files');

      // The torrent's file name is the TABLE name (e.g.
      // yad2_realestate_results_all_snapshot.data.jsonl.zst) — IDENTICAL across all
      // peers seeding the same table. Writing every peer's download to that shared
      // OPFS name made concurrent downloads from different peers (tanj, calm-cod,
      // light-hound) RACE: one ingest reads while another overwrites → "0 ok/0
      // failed" empty ingests and "file not found". Prefix the OPFS file with the
      // sanitized dlKey so each peer+seed download has its OWN file. The suffix is
      // preserved so the .ids/.data flavor regex (and _table from row content)
      // still parse correctly.
      const origName = file.name;
      const fileName = `${dlKey.replace(/[^A-Za-z0-9]/g, '_')}__${origName}`;
      logMsg(`${dlLabel}: complete (${(file.length / 1e6).toFixed(1)}MB)`);
      persistP2p('info', `download ${dlLabel}: complete (${(file.length / 1e6).toFixed(1)}MB)`);

      // STREAM THE FILE INTO OPFS — NEVER file.blob() (2026-10-19). WebTorrent's blob() allocates ONE
      // Uint8Array(file.length) first; for a multi-GB data seed that allocation throws (browser buffer limit ~2-4 GB),
      // the catch below destroys the downloaded pieces, and the next attempt starts from zero. So every data seed
      // larger than that — fb_profile_timeline_posts (5 GB), ig_profile_posts, yad2 realestate/recommendations
      // (16.7 GB) — had NEVER been ingested from dev-a, while every smaller table synced fine.
      // MOVE, DON'T COPY (2026-10-21): streaming the whole file out and only then dropping the piece folder held TWO
      // full copies at the peak — a 41 GB yad2 recs seed needed 41 GB free on top of its pieces, at 4% free disk.
      // The pieces are the folder's numbered chunk files (fsa-chunk-store, single-file torrent), so each chunk is
      // appended to the staging file and deleted right after: the peak is one copy plus one chunk. The staging file
      // carries '.part' until it is complete, so recoverStagedDownloads never ingests a half-written one.
      logMsg(`${dlLabel}: moving pieces into the staging file...`);
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle('snap-transfer', { create: true });
      const folder = `${torrent.name} - ${String(torrent.infoHash).slice(0, 8)}`;
      const nChunks = torrent.pieces.length, total = torrent.length;
      await new Promise((res) => torrent.destroy({}, () => res()));   // close the store; its chunk files stay
      const chunks = await root.getDirectoryHandle(folder);
      const part = await dir.getFileHandle(fileName + '.part', { create: true });
      const writable = await part.createWritable();
      let written = 0;
      try {
        for (let i = 0; i < nChunks; i++) {
          const blob = await (await chunks.getFileHandle(String(i))).getFile();
          await writable.write(blob);
          written += blob.size;
          await chunks.removeEntry(String(i));
        }
        if (written !== total) throw new Error(`staged ${written} of ${total} bytes`);
        await writable.close();
      } catch (e) { try { await writable.abort(); } catch {} throw e; }
      await part.move(fileName);
      try { await root.removeEntry(folder, { recursive: true }); } catch {}
      resumableForget(torrent.infoHash).catch(() => {});
      if (isMine()) activeDownloads.delete(dlKey);

      logMsg(`${dlLabel}: ready for analyze`);
      persistP2p('info', `download ${dlLabel}: written to OPFS, ready for analyze`);
      broadcastDlResult(dlKey, { name: fileName, size: file.length }, null);
      broadcastState();
    } catch (err) {
      logMsg(`${dlLabel}: post-download step FAILED — ${err.message}`);
      persistP2p('error', `download ${dlLabel}: post-download step FAILED — ${err.message}`);
      torrent.destroy({ destroyStore: true });
      resumableForget(torrent.infoHash).catch(() => {});
      if (isMine()) activeDownloads.delete(dlKey);
      if (activeDownloads.has(dlKey) && !isMine()) { logMsg(`${dlLabel}: stale attempt's error ignored (a newer attempt is running)`); return; }
    broadcastDlResult(dlKey, null, err.message);
      broadcastState();
    }
  });

  torrent.on('error', (err) => {
    if (done) return;
    done = true;
    clearInterval(timeoutTimer);
    logMsg(`${dlLabel}: error — ${err.message}`);
    // DUPLICATE (2026-10-20, recurring on several ids seeds despite the pre-add check): name every client torrent
    // holding this infohash and what it belongs to, so the holder is finally visible. And never destroyStore here:
    // both torrents share ONE piece store (same infohash), so wiping it would delete the live holder's pieces too.
    const dup = /duplicate torrent/i.test(err.message || '');
    let holders = '';
    if (dup) {
      try {
        holders = wtClient.torrents.filter((t) => t !== torrent && t.infoHash === torrent.infoHash).map((t) => {
          const dl = [...activeDownloads.entries()].find(([, e]) => (e.torrent || e) === t);
          const sd = [...activeTorrents.entries()].find(([, e]) => e.torrent === t);
          return dl ? `download ${dl[0]}` : sd ? `seed ${sd[0]}` : `untracked(progress=${(t.progress * 100).toFixed(0)}% peers=${t.numPeers} done=${t.done})`;
        }).join(', ') || 'none-left';
      } catch (e) { holders = `? (${e.message})`; }
    }
    persistP2p('error', `download ${dlLabel}: torrent error — ${err.message}${dup ? ` — held by: ${holders}` : ''}`);
    try { torrent.destroy(dup ? {} : { destroyStore: true }); } catch {}
    if (!dup) resumableForget(torrent.infoHash).catch(() => {});
    if (isMine()) activeDownloads.delete(dlKey);
    if (activeDownloads.has(dlKey) && !isMine()) { logMsg(`${dlLabel}: stale attempt's error ignored (a newer attempt is running)`); return; }
    broadcastDlResult(dlKey, null, err.message);
    broadcastState();
  });

  torrent.on('close', () => {
    if (done) return;
    done = true;
    clearInterval(timeoutTimer);
    if (isMine()) activeDownloads.delete(dlKey);
    persistP2p('warn', `download ${dlLabel}: closed without completing — timed out (no progress for ${DL_TIMEOUT_MS / 1000}s) or torrent dropped`);
    broadcastDlResult(dlKey, null, `download timed out (no progress for ${DL_TIMEOUT_MS / 1000}s)`);
    broadcastState();
  });

  // Return immediately — the caller doesn't wait for download to finish
  return { ok: true, dlKey };
}

/** Broadcast download result so the dashboard can react regardless of SW state */
function broadcastDlResult(dlKey, result, error) {
  try {
    chrome.runtime.sendMessage({
      type: 'p2p:download-done',
      dlKey,
      result,  // { name, size } or null
      error,   // string or null
    }).catch(() => {});
  } catch {}

  // Feed into auto-download pipeline
  // A late failure report for an attempt that was already replaced must not touch the NEW attempt's slot or flags.
  if (error && activeDownloads.has(dlKey)) {
    logMsg(`↓ ${peerLabel(dlKey.split(':')[0])}: stale failure report for ${dlKey} ignored (a newer attempt is running) — ${error}`);
    return;
  }
  if (error) {
    failedDlKeys.set(dlKey, error);
    // A download-TRANSFER failure (torrent made no progress → 'download timed out') is TRANSIENT:
    // the WebTorrent swarm was just slow to form wires (public trackers/WebRTC can take minutes to
    // punch through — observed: posts.data connected only after ~4 min while reactions/comments
    // were still at 0 peers). Marking it permanently-failed strands the table forever even though
    // the seed is still there. Treat it like a transient ingest failure: retryable, rate-limited.
    // (Genuine hard failures — a torrent 'error' event — also flow here; retrying them is harmless
    // because they're gated by lastAttemptTF and simply re-fail if truly dead.)
    transientDlKeys.add(dlKey);
    completedDlKeys.delete(dlKey);
    releaseAutoSlot(dlKey);
    logMsg(`↓ ${peerLabel(dlKey.split(':')[0])}: download failed — ${error} (transient, will retry)`);
    // PERSISTED (2026-10-21, #41): a timed-out or failed transfer was visible only in the 100-line ring, which catalog
    // chatter overwrites in minutes; dev-c's consumer saw a 90 % range transfer die only because it was polling.
    persistP2p('warn', `download ${dlKey} (${peerLabel(dlKey.split(':')[0])}) failed: ${String(error).slice(0, 200)} — transient, will retry`);
    broadcastState();
    scheduleAutoDownloads();
  } else if (result?.name) {
    // Download succeeded — run analyze in the worker
    runAnalyze(dlKey, result.name);
  }
}

// BATCHED P2P INGEST (2026-10-16). snap:ingest read, decompressed and JSON-parsed the WHOLE downloaded file INSIDE
// the SQLite worker before inserting — the worker is single-threaded, so for the length of that parse no query
// could run: a 274 MB yad2 computer-components download held the DB ~5 min (PROBE-FAIL, capture stalled,
// 17:16-17:21). Now the offscreen streams the file from OPFS in 8 MB slices, decompresses frame by frame, parses
// lines here, and sends INGEST_BATCH_ROWS-row batches through snap:ingest-batch (which yields the DB mutex per
// batch) — same filtering/dedupe/provenance rules, same result shape as snap:ingest.
const INGEST_BATCH_ROWS = 2000;
// BATCHES ARE CAPPED BY BYTES TOO (2026-11-08). fb_rgq_snapshot rows carry a whole group-feed response in `v`
// (~625 KB each), so 2,000 of them were ONE 1.25 GB message: the worker never answered it, execWorker timed out
// after 30 s and the offscreen kept the batch alive in `pending` (1,249.6 MB of the 1,347 MB live heap at 11:00Z,
// heap snapshot) — the offscreen V8 OOMs on dev-a and dev-b. A batch now flushes at 2,000 rows OR ~16 MB of lines.
const INGEST_BATCH_BYTES = 16 * 1024 * 1024;
const _ZSTD = [0x28, 0xB5, 0x2F, 0xFD];
function _zstdFrameStarts(buf, from) {
  const out = [];
  for (let i = from; i <= buf.length - 4; i++) if (buf[i] === _ZSTD[0] && buf[i + 1] === _ZSTD[1] && buf[i + 2] === _ZSTD[2] && buf[i + 3] === _ZSTD[3]) out.push(i);
  return out;
}
// ONE DATA INGEST AT A TIME (2026-10-20). The worker refuses a second concurrent batched ingest ('an ingest is
// already in progress'); with two download lanes plus the boot recovery, finished downloads collided and were
// marked failed (6x since 01:17Z), each costing a re-download. Ingests now wait their turn in one chain. A file
// that is already gone when its turn comes was ingested (and removed) by another path - e.g. the boot recovery
// racing a download that finished in the same minutes - so it is a no-op, not an error.
// TWO INGEST LANES (#20, 2026-12-02). A download holds its lane slot until its ingest ends, and one chain served both
// lanes, so a rule-2 bulk (yad2 recs, 883,712 and then 359,496 rows) ingesting 16:35-19:19Z on 12-01 stopped EVERY table:
// the small lane's next file waited in the chain holding the small slot. No ingest landed for 67 min, then only the next
// bulk; IG/FB new rows reached dev-b with p95 6-12 h against the 2-3 h target. Each download lane now has its own chain
// (the worker allows two batched sessions). Two files of the same table never ingest at once: a small-lane file of the
// table the big lane is ingesting waits for that ingest. A file with no lane (manual, boot recovery) takes the big one.
const _ingestChains = { big: Promise.resolve(), small: Promise.resolve() };
const _ingestTable = { big: null, small: null };   // table each lane is ingesting right now
// INGEST DISK GUARD (2026-10-28). The download guard below stops pieces arriving, but a file that already finished
// was still written into the DB at full size: on dev-a, 825k IG liker rows and 602k yad2 rows were queued while the
// disk ran out, OPFS was evicted and the DB lost. An ingest now waits while the headroom is under the same floor
// (_meta p2p_dl_min_headroom_bytes) and proceeds once space is back. The file stays in snap-transfer, nothing is
// dropped; logged loudly once per wait.
async function waitForIngestHeadroom(fileName) {
  let logged = false;
  for (;;) {
    await refreshDlFloor();
    _dlHeadroomAt = 0;   // force a fresh estimate
    const head = await refreshDlHeadroom();
    if (head == null || head >= _dlFloor) {
      if (logged) persistP2p('info', `DISK GUARD: ingest of ${fileName} resumes — headroom ${(head / 1e9).toFixed(1)} GB`);
      return;
    }
    if (!logged) {
      logged = true;
      persistP2p('warn', `DISK GUARD: holding ingest of ${fileName} — storage headroom ${(head / 1e9).toFixed(1)} GB is below the ${(_dlFloor / 1e9).toFixed(1)} GB floor; the file is kept and ingested when there is room`);
    }
    await new Promise((r) => setTimeout(r, 60_000));
  }
}
// PROVENANCE FOR AN INGEST (#37, the maintainer #5391). From a real trust group peer (or anyone not our zip child): { peerId,
// peerName }, as before. From a CONSUMER ZIP CHILD: also zipId + the ids of that zip's subtree (zip_member), so the
// worker keeps a relayed row's origin only when it is inside the subtree, attributes everything else to the sender,
// and refuses rows claiming to originate here (src/shared/zip-groups.js zipRowProvenance). Every stored row from zip
// Z then has import_peer_id in zip_member(zip_id = Z).
async function ingestProvenance(peerId, peerName) {
  let z = zipChildOf(peerId);
  if (!z && !isTrustGroupPeer(peerId)) {
    // Not in a zip room right now (e.g. a staged file ingested after a restart, the sender's session gone): the DB still
    // knows the id if it was ever met as one of our zip children.
    try {
      const r = await _queryWorker(`SELECT zip_id FROM zip_member WHERE peer_id = ? AND role = 'parent' LIMIT 1`, [String(peerId)]);
      const zid = r?.rows?.[0]?.zip_id;
      if (zid) z = { zipId: zid, role: 'parent', kind: 'zip', label: zipLabel(zid) };
    } catch {}
  }
  if (!z) return { peerId, peerName };
  // A REVOKED zip (its secret removed): nothing more is taken from it, not even a file that finished downloading before.
  if (!_zipEntryByLabel.has(z.label)) throw new Error(`zip ${z.zipId} was revoked: its data is no longer taken`);
  recordZipMember(z, peerId, peerName, 0, null);
  let ids = [String(peerId)];
  try {
    const r = await _queryWorker(`SELECT peer_id FROM zip_member WHERE zip_id = ? LIMIT 5000`, [z.zipId]);
    ids = [...new Set([...ids, ...(r?.rows || []).map((x) => String(x.peer_id))])];
  } catch {}
  return { peerId, peerName, zipId: z.zipId, zipPeerIds: ids };
}

function queuedIngest(fileName, provenance, lane = 'big') {
  if (lane !== 'small') lane = 'big';
  const other = lane === 'big' ? 'small' : 'big';
  const table = parseTransferName(fileName)?.table || fileName;
  const run = async () => {
    // same table in the other lane: wait for it, so one table is never ingested twice at once
    while (_ingestTable[other] === table) await _ingestChains[other].catch(() => {});
    _ingestTable[lane] = table;
    try { return await runOne(); } finally { _ingestTable[lane] = null; }
  };
  const runOne = async () => {
    try {
      const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('snap-transfer');
      await dir.getFileHandle(fileName);
    } catch {
      logMsg(`${fileName}: already ingested by another path (file gone) — skipping`);
      return { inserted: 0, failed: 0, skipped: 0, total: 0, alreadyDone: true };
    }
    await waitForIngestHeadroom(fileName);
    await refreshRule2Floor();
    // rule 2 (allow-listed per-sighting tables) keeps missing sightings only while the free-space guard is up; the
    // flag goes back with the result, so a range verdict says which rule this ingest really ran under
    const missingSightings = rule2SpaceOk();
    const res = await ingestFileBatched(fileName, { includeOlder: false, includeSame: false, missingSightings }, provenance);
    return res && typeof res === 'object' ? { ...res, missingSightings } : res;
  };
  const p = _ingestChains[lane].then(run, run);
  _ingestChains[lane] = p.catch(() => {});
  return p;
}

async function ingestFileBatched(fileName, opts, provenance) {
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle('snap-transfer', { create: false });
  const file = await (await dir.getFileHandle(fileName, { create: false })).getFile();
  const sessionId = `p2p-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const begin = await _execWorker('snap:ingest-batch-begin', { sessionId, opts, provenance });
  if (begin?.error) throw new Error(begin.error);
  const dec = new TextDecoder();
  let tail = '', rows = [], rowBytes = 0;
  // INGEST TIMING (board #37/6, 2026-11-21): one line per ingest saying where the wall time went. A fresh consumer
  // took ~21 min for a 57.6 MB fb_comments file and nothing said why. Logging only.
  const tStart = Date.now();
  const tw = { worker: 0, pause: 0, batches: 0, slowestMs: 0, slowestRows: 0 };
  // CAPTURE FIRST (2026-10-20, board #30; the analyze side is dev-a's 6146f96): after each batch, stay OFF
  // the connection as long as the batch held it (cap 5 s), so capture inserts queued behind it run in between.
  const flush = async () => {
    if (!rows.length) return;
    const t0 = Date.now();
    const n = rows.length;
    const r = await _execWorker('snap:ingest-batch', { sessionId, rows });
    rows = []; rowBytes = 0;
    if (r?.error) throw new Error(r.error);
    const ms = Date.now() - t0;
    tw.worker += ms; tw.batches++;
    if (ms > tw.slowestMs) { tw.slowestMs = ms; tw.slowestRows = n; }
    const pause = Math.min(ms, 5000);
    tw.pause += pause;
    await new Promise((res) => setTimeout(res, pause));
  };
  const onText = async (text) => {
    const parts = (tail + text).split('\n');
    tail = parts.pop() ?? '';
    for (const line of parts) {
      if (!line.trim()) continue;
      try { rows.push(JSON.parse(line)); rowBytes += line.length; } catch {}
      if (rows.length >= INGEST_BATCH_ROWS || rowBytes >= INGEST_BATCH_BYTES) await flush();
    }
  };
  try {
    // STREAMING decompression (2026-10-20). The frame-splitting loop buffered everything up to the next zstd frame
    // boundary and re-copied that growing buffer on every 8 MB slice; a seed written as huge frames (dev-a's 8.3 GB
    // yad2_realestate_results .data: 2 frame markers in its first 64 MB) therefore pulled the whole file into memory,
    // decoded nothing for minutes and starved capture (00:19Z). fzstd decodes incrementally whatever the frame size;
    // the TextDecoder runs in stream mode so a multi-byte character split across chunks stays intact. The event loop
    // gets a turn after every slice, so relayed capture messages are not held behind decompression.
    if (file.size >= 4) {
      const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
      if (!(head[0] === 0x28 && head[1] === 0xB5 && head[2] === 0x2F && head[3] === 0xFD)) throw new Error(`${fileName}: not a zstd stream`);
    }
    // StreamDecoder (2026-10-21, board #36) replaces fzstd, which rejects zstdify's COMPRESSED blocks ("invalid zstd
    // data"): every writer used level 0 (raw blocks) only because of that. Frames are decoded whole by zstdify;
    // a multi-GB raw-only frame from an older writer still streams through without a frame-sized buffer.
    const out = [];
    await zstdReady();   // libzstd WASM (zstdify's decoder rejects valid libzstd frames, zstd-codec.js)
    const zs = new StreamDecoder((chunk) => { out.push(chunk); }, { decompress: zDecompress });
    const SLICE = 8 * 1024 * 1024;
    for (let off = 0; off < file.size; off += SLICE) {
      const end = Math.min(off + SLICE, file.size);
      zs.push(new Uint8Array(await file.slice(off, end).arrayBuffer()));
      for (const c of out.splice(0)) await onText(dec.decode(c, { stream: true }));
      await new Promise((res) => setTimeout(res, 0));
    }
    zs.end();
    await onText(dec.decode());
    if (tail.trim()) { try { rows.push(JSON.parse(tail)); } catch {} tail = ''; }
    await flush();
    const end = await _execWorker('snap:ingest-batch-end', { sessionId });
    if (end?.error) throw new Error(end.error);
    try {
      const total = Date.now() - tStart;
      const s_ = (ms) => `${Math.round(ms / 1000)} s`;
      const wt = end.timing || {};
      // worker = time the offscreen waited on snap:ingest-batch answers (includes queueing behind other worker messages);
      // inside it: lookups = the dedup SELECTs, insert = the INSERTs, lock wait = re-queued behind other DB work.
      const line = `ingest timing ${fileName}: ${s_(total)} total for ${end.total ?? '?'} rows in ${tw.batches} batches`
        + ` | read+decompress+parse ${s_(Math.max(0, total - tw.worker - tw.pause))}, worker ${s_(tw.worker)}, capture-first pause ${s_(tw.pause)}`
        + ` | in worker: lookups ${s_(wt.lookup || 0)}, insert ${s_(wt.insert || 0)} (of it bind-build ${s_(wt.bind || 0)}), rederive ${s_(wt.rederive || 0)}, fit ${s_(wt.fit || 0)}, group ${s_(wt.group || 0)}, lock wait ${s_(wt.lockWait || 0)} over ${wt.chunks ?? '?'} chunks`
        + ` | slowest batch ${s_(tw.slowestMs)} (${tw.slowestRows} rows), slowest chunk ${s_(wt.slowestChunkMs || 0)} (${wt.slowestChunkRows || 0} rows)`;
      persistP2p(total > 60_000 ? 'warn' : 'info', line);
    } catch {}
    // Remove the downloaded file once ingested — snapshotIngest did (removeEntry), the batched path did not, and
    // GBs of already-ingested downloads accumulated in snap-transfer on a 97%-full disk (2026-10-16).
    try { await dir.removeEntry(fileName); } catch {}
    return end;
  } catch (e) {
    try { await _execWorker('snap:ingest-batch-abort', { sessionId }); } catch {}
    throw e;
  }
}

// STAGED FILES IN USE (board #37/2 (b), 2026-11-14). A finished download leaves activeDownloads the moment its file is
// staged, but its analyze/ingest runs for seconds to many minutes after that. Two things went wrong in that window:
// (1) p2p:get-state listed no download at all while a multi-minute ingest ran (the "invisible download" of dev-c's #43
// v3 run), and (2) recoverStagedDownloads, which runs 2 min after boot and only skipped files in activeDownloads,
// took a file whose ingest was already running for a leftover from a restart and ingested it a second time
// (seen on a fresh consumer 11-14 04:46: posts .data "ingesting..." at :11, then "left over ... ingesting it now" at :39).
// Every analyze/ingest registers its file here for its whole run: get-state reports it (phase analyzing/ingesting),
// and neither the recovery sweep nor a second caller starts the same file again.
async function runAnalyze(dlKey, fileName) {
  if (stagedInUse.has(fileName)) { logMsg(`staged ${fileName}: already being ${stagedInUse.get(fileName).phase} — not started twice`); return; }
  const fm = parseTransferName(fileName);
  const isData = fileName.endsWith('.data.jsonl.zst');
  stagedInUse.set(fileName, { dlKey, table: fm?.table || '', flavor: fm?.flavor || (isData ? 'data' : 'ids'), phase: isData ? 'ingesting' : 'analyzing', since: Date.now() });
  broadcastState();
  try { await runAnalyzeOnce(dlKey, fileName); }
  finally { stagedInUse.delete(fileName); broadcastState(); }
}

async function runAnalyzeOnce(dlKey, fileName) {
  const isData = fileName.endsWith('.data.jsonl.zst');
  const peerId = dlKey.split(':')[0];
  const peerName = peerDisplayName(peerId) || peerLabel(peerId);
  // Extract table+flavor from filename for readable logs
  const fm = parseTransferName(fileName);
  const dlTag = `↓ ${peerName}/${fm ? shortTable(fm.table) + '.' + fm.flavor : fileName}`;
  const rinfo = rangeDl.get(dlKey) || null;   // a CLOSED range download (CL-6) — verdicts recorded by infohash
  if (rinfo?.infohash) rangeStaged.add(rinfo.infohash);
  const rangeRow = (over) => ({ table: rinfo.table, flavor: rinfo.flavor, peerName, seedId: rinfo.seedId,
    lo: rinfo.lo, hi: rinfo.hi, infohash: rinfo.infohash, ...over });
  try {
    if (isData) {
      // ---- .data files: ingest directly, NO analyze ----
      // Analyzing .data is redundant and times out on large tables (e.g.
      // yad2_realestate_results .data is ~177k full-payload rows → snap:analyze blows
      // the 30s execWorker timeout / 45s watchdog → "failed"). The new/newer
      // decision is already known from the .ids analysis, and snap:ingest
      // self-filters older/same rows (includeOlder/includeSame=false) and dedupes
      // via ON CONFLICT — so a pre-ingest analyze adds nothing. Go straight to ingest.
      logMsg(`${dlTag}: ingesting...`);
      let ingestResult = null;
      let ingestError = null;
      try {
        ingestResult = await queuedIngest(fileName, await ingestProvenance(peerId, peerName), autoDlLane.get(dlKey));
      } catch (err) {
        // Whole-call failure (e.g. timeout). snap:ingest is best-effort internally,
        // so a thrown error here means the call itself failed before returning
        // chunk stats — treat all rows as failed for reporting.
        ingestError = err.message;
        logMsg(`${dlTag}: ingest call failed — ${err.message}`);
      }

      // Precise outcome (best-effort chunked ingest reports inserted/failed/errors).
      const inserted = ingestResult?.inserted || 0;
      const failed = ingestResult?.failed || (ingestError ? (ingestResult?.total || 0) : 0);
      const skipped = ingestResult?.skipped || 0;
      const errors = ingestResult?.errors || (ingestError ? [{ error: ingestError }] : []);
      const partial = failed > 0 || !!ingestError;
      logMsg(`${dlTag}: ingest done — ${inserted.toLocaleString()} ok, ${failed.toLocaleString()} failed, ${skipped.toLocaleString()} skipped${partial ? ' (PARTIAL)' : ''}`);
      // Where every row of the file went, persisted (#20/4/2): 'skipped' alone mixes rows we already held, older rows a
      // one-row-per-key table refuses and conflicts at insert, and re-derived rows were counted nowhere. A missing
      // sighting that is skipped must be visible as one of these.
      if (ingestResult && !ingestError) {
        const n = (v) => Number(v || 0).toLocaleString();
        persistP2p('info', `${dlTag}: ingest breakdown — ${n(ingestResult.total)} rows: ${n(inserted)} inserted, `
          + `${n(ingestResult.skippedSame)} same, ${n(ingestResult.skippedOlder)} older (one row per key), `
          + `${n(ingestResult.alreadyExist)} conflict at insert, ${n(ingestResult.rederived)} re-derived, `
          + `${n(ingestResult.skippedNullKey)} null key, ${n(failed)} failed${ingestResult.missingSightings === true ? ' (rule 2)' : ''}`);
      }

      // A WHOLE-CALL failure with ZERO progress (ingestError set AND nothing inserted) is a
      // TRANSIENT error — typically 'watchdog: worker response lost' when a big concurrent ingest
      // (e.g. 131k reactions) saturates the single worker connection and this call exceeds the
      // watchdog. The data is still available at the seed, so this MUST be retryable: do NOT add it
      // to completedDlKeys (which permanently excludes it) — mark it failed so lastAttemptTF
      // rate-limits the retry, and let computeDownloadQueue re-pick it after minIntervalMs. Without
      // this, comments (or whichever table lost the race) silently stayed at 0 rows forever while
      // posts+reactions synced — the exact bug the consumer-sync E2E caught.
      // 2026-09-30: ALSO retryable when the call returned but EVERY row failed (failed>0, inserted 0).
      // snap:ingest catches per-chunk errors and reports them as `failed` instead of throwing, so a
      // batch where every chunk hit e.g. "no column named post_feedback_id" used to fall into the
      // "genuine outcome" branch below and be marked COMPLETE — excluded from retry forever, even
      // after the schema was fixed. Still throttled by minIntervalMs, so a permanently bad seed
      // cannot spin.
      const transientWholeCallFailure = (!!ingestError || failed > 0) && inserted === 0;
      // SHORT DATA FILE (2026-12-09, #393/3). A closed range's data file must hold every row its ids pair listed (same
      // rowid range, built together). A peer built 6+ data seeds without frames (11-22..12-03) whose files held 3-60% of
      // the rows; the receiver ingested what was there, recorded the range 'ingested' for good, and the rest never came
      // over (12-02: ids 58,208 rows, data 6,204). Now: when the file holds clearly fewer rows than its ids analysis counted,
      // the range is recorded 'short' (settled: pulling the same file again cannot help; the seeder's re-cut comes under
      // a new infohash) and an error goes to the log (source p2p, 'SHORT DATA FILE'), which the dev p2p-heal worker
      // escalates. Ranges with no ids analysis in memory are not judged.
      let shortFile = null;
      if (rinfo && !transientWholeCallFailure) {
        let idsRows = null;
        for (const r of analyzeResults.values()) {
          if (r.rangeInfohash && r.rangeInfohash === rinfo.pairInfohash) { idsRows = Number(r.stats?.totalFileRows) || null; break; }
        }
        const dataRows = Number(ingestResult?.total) || (inserted + failed + skipped);
        if (idsRows && dataRows < idsRows * SHORT_DATA_RATIO) {
          shortFile = { idsRows, dataRows };
          persistP2p('error', `SHORT DATA FILE ${fm?.table || '?'} [${rinfo.lo}..${rinfo.hi}] from ${peerLabel(dlKey.split(':')[0])}: `
            + `data ${dataRows} rows vs ids ${idsRows} (inserted ${inserted}); range recorded 'short', the seeder must re-cut it`);
          logMsg(`${dlTag}: SHORT data file — ${dataRows.toLocaleString()} rows vs ${idsRows.toLocaleString()} listed by its ids pair`);
        }
      }
      if (transientWholeCallFailure) {
        // Show it as failed in the UI, but mark it RETRYABLE (transientDlKeys) — NOT completed,
        // NOT permanently failed. computeDownloadQueue re-picks transient keys after minIntervalMs.
        failedDlKeys.set(dlKey, `transient (will retry): ${(ingestError || 'unknown').slice(0, 120)}`);
        transientDlKeys.add(dlKey);
        completedDlKeys.delete(dlKey);   // clear any stale completed marker from a prior attempt
        logMsg(`${dlTag}: transient ingest failure — will retry (not marking complete)`);
      } else {
        // Genuine outcome (rows landed, or a clean 0-row no-op). Mark complete.
        transientDlKeys.delete(dlKey);
        completedDlKeys.add(dlKey);
        // A closed range is now resolved for good — both its data infohash and its ids pair (no need to re-analyse).
        if (rinfo) {
          const verdict = shortFile ? 'short' : partial && failed > 0 ? 'partial' : 'ingested';
          const rule2Space = ingestResult?.missingSightings === true;
          recordRangeDone([
            rangeRow({ verdict, inserted, failed, rule2Space }),
            rangeRow({ infohash: rinfo.pairInfohash, flavor: 'ids', verdict: shortFile ? 'short' : 'ingested', rule2Space }),
          ]).catch(() => {});
        }
        if (partial && failed > 0) {
          // Surface partial state in the peer-seeds Data cell.
          failedDlKeys.set(dlKey, `partial: ${inserted.toLocaleString()} ok / ${failed.toLocaleString()} failed — ${(errors[0]?.error || ingestError || 'unknown').slice(0, 120)}`);
        } else {
          failedDlKeys.delete(dlKey);
        }
      }
      analyzeResults.set(dlKey, {
        stats: ingestResult || {},
        analyzedAt: new Date().toISOString(),
        fileName,
        ingested: inserted > 0,
        inserted,
        failed,
        skipped,
        partial,
        errors,
      });
      // Durable audit row for this ingest.
      recordIngestHistory({
        peerId: dlKey.split(':')[0], peerLabel: peerLabel(dlKey.split(':')[0]),
        table: fm?.table, flavor: fm?.flavor || 'data', fileName,
        event: partial ? 'error' : 'ingest',
        inserted, failed, skipped,
        error: partial ? (errors[0]?.error || ingestError || 'partial') : null,
      }).catch(() => {});

      // Invalidate the stale ids analysis for this table after import so the UI
      // stops showing the old "N new/newer" verdict. CRITICAL: only DELETE the
      // stale entry — do NOT re-analyze the ids file here. Re-analyzing re-creates
      // the same high new/newer count (the ids diff baseline doesn't reflect the
      // just-ingested data the way ingest's dedup does), which re-arms
      // computeDownloadQueue's minDiffRows check → infinite re-download/re-ingest
      // loop. The ids will be freshly analyzed on its next legitimate download.
      if (fm) {
        const tableName = fm.table;
        for (const [dk, r] of [...analyzeResults]) {
          // A range ingest invalidates only ITS OWN ids pair's analysis; a legacy ingest leaves range analyses alone
          // (closed content is immutable; its verdict is settled by its own data pull).
          if (rinfo ? r.rangeInfohash !== rinfo.pairInfohash || !rinfo.pairInfohash : !!r.rangeInfohash) continue;
          if (r.fileName) {
            const rm = parseTransferName(r.fileName);
            if (rm && rm.flavor === 'ids' && rm.table === tableName) {
              analyzeResults.delete(dk);
              completedDlKeys.delete(dk);
              logMsg(`${dlTag}: invalidated stale ids analysis (${shortTable(tableName)}.ids)`);
            }
          }
        }

        // Re-create seeds so this node can seed the newly-ingested data — ONLY if
        // rows actually landed. A 0-inserted ingest (everything already present)
        // must not trigger any follow-on work.
        if (inserted > 0) {
          try {
            const newIds = await autoCreateSeeds();
            // Smallest first, like boot activation: each build streams its whole table, so a 7M-row yad2 seed
            // must not hold back the small FB/IG ones (2026-10-29: the timeline re-cut waited 3+ h).
            const rowsOf = new Map();
            try {
              const lr = await _execWorker('snap:seed-list', {});
              for (const s of (Array.isArray(lr?.seeds) ? lr.seeds : [])) rowsOf.set(s.id, Number(s.row_count) || 0);
            } catch {}
            newIds.sort((a, b) => (rowsOf.get(a) ?? Infinity) - (rowsOf.get(b) ?? Infinity));
            for (const id of newIds) {
              if (!activeTorrents.has(id)) {
                try { await activateSeed(id); } catch (e) { logMsg(`↑ failed to activate seed #${id}: ${e.message}`); }
              }
            }
          } catch (e) {
            logMsg(`${dlTag}: post-ingest seed creation failed: ${e.message}`);
          }
        }
      }

      saveAnalyzeResults().catch(() => {});
      saveCompletedDlKeys().catch(() => {});
      releaseAutoSlot(dlKey);
      broadcastState();
      // Only re-evaluate the download queue when rows actually landed. A
      // 0-inserted ingest changed nothing, so re-scheduling would just re-pick
      // the same seed → loop. (Other code paths still call scheduleAutoDownloads
      // on genuine state changes like new catalogs.)
      rangeDl.delete(dlKey);
      if (rinfo?.infohash) rangeStaged.delete(rinfo.infohash);
      if (inserted > 0) scheduleAutoDownloads();
      return;
    } else {
      // ---- .ids files: analyze (cheap — token+timestamp diff) ----
      // This is the new/newer probe that drives auto-download decisions.
      logMsg(`${dlTag}: analyzing...`);
      // A closed range is analysed compareOnly (CL-8): key classification only, no whole-table COUNT/histogram scans.
      const analyzeResult = await _execWorker('snap:analyze', { filenames: [fileName], keepFiles: false, compareOnly: !!rinfo, fromPeer: true });   // fromPeer: ids mapped as the ingest stores them (#12)
      if (analyzeResult?.error) throw new Error(analyzeResult.error);
      completedDlKeys.add(dlKey);
      analyzeResults.set(dlKey, {
        stats: analyzeResult,
        analyzedAt: new Date().toISOString(),
        fileName,
        idsInfohash: _dlInfohash.get(dlKey) || null,
        // A closed range's analysis is keyed by its infohash: its data range (pairInfohash) is gated on THIS one.
        ...(rinfo ? { rangeInfohash: rinfo.infohash, pairInfohash: rinfo.pairInfohash, range: [rinfo.lo, rinfo.hi] } : {}),
      });
      if (rinfo) {
        const diff = rangeDiff(analyzeResult);
        if (diff != null && diff < RANGE_DL_DEFAULTS.closedMinDiffRows) {
          // Nothing new in this range: it, and its data pair, are settled — neither is fetched again. Final under rule 2
          // too when the analysis counted the missing sightings (and found none).
          const rule2Space = Object.values(analyzeResult.tables || {})[0]?.missingSightingsCounted === true;
          recordRangeDone([
            rangeRow({ verdict: 'nothing-new', diff, rule2Space }),
            rangeRow({ infohash: rinfo.pairInfohash, flavor: 'data', verdict: 'nothing-new', diff, rule2Space }),
          ]).catch(() => {});
        }
      }
      // Durable audit row for this analysis (the new/newer/older/same/middle breakdown
      // lives per-table under analyzeResult.tables — take the first/only table).
      const aT = Object.values(analyzeResult.tables || {})[0] || {};
      recordIngestHistory({
        peerId: dlKey.split(':')[0], peerLabel: peerLabel(dlKey.split(':')[0]),
        table: fm?.table, flavor: fm?.flavor || 'ids', fileName, event: 'analyze',
        rowsTotal: analyzeResult.totalFileRows ?? null,
        newCount: aT.newTokenCount, newerCount: aT.newerCount, olderCount: aT.olderCount,
        sameCount: aT.sameCount, middleCount: aT.middleCount,
      }).catch(() => {});
      logMsg(`${dlTag}: analyzed — ${(analyzeResult.totalFileRows || 0).toLocaleString()} rows`);
    }
  } catch (err) {
    failedDlKeys.set(dlKey, `analyze: ${err.message}`);
    analyzeResults.set(dlKey, { error: err.message, analyzedAt: new Date().toISOString(), fileName });
    const efm = parseTransferName(fileName);
    recordIngestHistory({
      peerId: dlKey.split(':')[0], peerLabel: peerLabel(dlKey.split(':')[0]),
      table: efm?.table, flavor: efm?.flavor, fileName, event: 'error', error: err.message,
    }).catch(() => {});
    logMsg(`${dlTag}: analyze failed — ${err.message}`);
  }
  rangeDl.delete(dlKey);
  if (rinfo?.infohash) rangeStaged.delete(rinfo.infohash);   // now in rangeDone, or failed and retryable
  // Persist both maps after each analyze (fire-and-forget)
  saveAnalyzeResults().catch(() => {});
  saveCompletedDlKeys().catch(() => {});
  releaseAutoSlot(dlKey);
  broadcastState();
  scheduleAutoDownloads();
}

/**
 * When a peer re-seeds a table (new seed ID), invalidate our stale analysis
 * results for the OLD seed so the new seed gets downloaded and analyzed.
 *
 * For each seed in the peer's new catalog, check if we have a completed
 * analysis for the same peer + same table:flavor but a DIFFERENT seedId.
 * If so, delete the old analysis — unless the old seed has an active
 * download in progress (grace: let it finish).
 */
function invalidateStalePeerAnalysis(peerId, catalog) {
  const seeds = catalog?.seeds || [];
  if (seeds.length === 0) return;

  // Build table:flavor → seedId map from the NEW catalog
  const currentSeedByTF = new Map();
  for (const s of seeds) {
    if (!s.id || !s.table || !s.flavor) continue;
    const tfKey = `${s.table}:${s.flavor}`;
    // If multiple seeds per TF (unlikely), keep the one with highest id (newest)
    const existing = currentSeedByTF.get(tfKey);
    if (!existing || s.id > existing) currentSeedByTF.set(tfKey, s.id);
  }

  // Scan our completed analyses for this peer — find stale ones
  const staleKeys = [];
  for (const [dlKey, result] of analyzeResults) {
    // dlKey format: "peerId:seedId"
    const colonIdx = dlKey.indexOf(':');
    if (colonIdx < 0) continue;
    const dlPeerId = dlKey.slice(0, colonIdx);
    if (dlPeerId !== peerId) continue;  // not from this peer
    const dlSeedId = parseInt(dlKey.slice(colonIdx + 1), 10);
    if (isNaN(dlSeedId)) continue;

    // Closed-range analyses are keyed by infohash, not by the peer's current tail seed id — never "stale" here.
    if (result.rangeInfohash) continue;
    // Determine table:flavor from the analysis result's fileName
    if (!result.fileName) continue;
    const m = parseTransferName(result.fileName);
    if (!m) continue;
    const tfKey = `${m.table}:${m.flavor}`;

    // Does the peer's current catalog have a DIFFERENT seed for this TF?
    const currentId = currentSeedByTF.get(tfKey);
    if (currentId === undefined) continue;  // peer no longer seeds this TF
    if (currentId === dlSeedId) continue;   // same seed — still valid

    // Stale! But check for active download grace period
    if (activeDownloads.has(dlKey)) continue;  // let in-progress download finish

    staleKeys.push({ dlKey, tfKey, oldSeedId: dlSeedId, newSeedId: currentId, fileName: result.fileName });
  }

  if (staleKeys.length === 0) return;

  // Invalidate stale entries
  let changed = false;
  for (const { dlKey, tfKey, oldSeedId, newSeedId, fileName } of staleKeys) {
    analyzeResults.delete(dlKey);
    completedDlKeys.delete(dlKey);
    failedDlKeys.delete(dlKey);  // also clear failures so retry is possible
    changed = true;
    logMsg(`invalidated stale analysis for ${peerLabel(peerId)}/${shortTable(tfKey.split(':')[0])}.${tfKey.split(':')[1]} (seed #${oldSeedId} → #${newSeedId})`);
  }

  if (changed) {
    // Persist both maps (fire-and-forget)
    saveAnalyzeResults().catch(() => {});
    saveCompletedDlKeys().catch(() => {});
  }
}

/**
 * Compute the sorted download candidate queue. Shared by getState() (for UI
 * display) and scheduleAutoDownloads() (for actual dispatch).
 * Returns candidates sorted by: boosted first, then largest-first.
 */
function computeDownloadQueue() {
  // Build set of table:flavor combos already completed (any peer)
  const completedTF = new Set();
  // Track latest completion time per table:flavor
  const completedTFTime = new Map();
  for (const dlKey of completedDlKeys) {
    const r = analyzeResults.get(dlKey);
    if (r?.rangeInfohash || rangeDl.has(dlKey)) continue;   // closed ranges never gate the whole-table/tail seeds
    if (r?.fileName) {
      const m = parseTransferName(r.fileName);
      if (m) {
        const tfKey = `${m.table}:${m.flavor}`;
        completedTF.add(tfKey);
        if (r.analyzedAt) {
          const t = new Date(r.analyzedAt).getTime();
          const prev = completedTFTime.get(tfKey) || 0;
          if (t > prev) completedTFTime.set(tfKey, t);
        }
      }
    }
  }

  const now = Date.now();
  const candidates = [];
  // Iterate the DATA-room peers across all locally-enabled apps. A disabled/absent app has no data
  // room, so its seeds never appear here — download candidates are structurally scoped to our apps.
  // A peer seed whose infohash equals one WE seed is byte-identical to our own file: nothing to pull, and
  // wtClient.add() rejects it as a duplicate torrent, which re-queued it every TRANSIENT_RETRY_MS (2026-10-20:
  // dev-b's ig_post_tags.ids and yad2 scooters.ids, ~60 errors/h). Skip it; a re-seed on either side changes the hash.
  const ownIH = ownSeedInfoHashes();
  for (const [, peerMap] of dataPeers) {
    for (const [peerId, entry] of peerMap) {
      const seeds = entry.seeds || [];
      for (const s of seeds) {
      if (!s.magnet) continue;
      if (ownIH.has(magnetInfoHash(s.magnet))) continue;
      const dlKey = `${peerId}:${s.id}`;
      if (completedDlKeys.has(dlKey)) continue;
      // A transiently-failed key (watchdog 'worker response lost' with 0 progress) IS in
      // failedDlKeys for UI display, but is RETRYABLE — don't let the failed gate skip it; it
      // falls through to the lastAttemptTF rate-limit below (so retries are throttled, not spammed).
      if (failedDlKeys.has(dlKey) && !transientDlKeys.has(dlKey)) continue;
      if (activeDownloads.has(dlKey)) continue;
      // Still holding its slot = downloaded and now analysing/ingesting: re-picking it would pull the same file again.
      if (autoDlLane.has(dlKey)) continue;
      // Cross-peer dedup: skip if the same table+flavor is already downloading
      // from ANY peer (peers have identical data — one ingest suffices).
      let tfInFlight = false;
      for (const [, e] of activeDownloads) {
        if (e.table === s.table && e.flavor === s.flavor) { tfInFlight = true; break; }
      }
      if (tfInFlight) continue;

      const tableCfg = getTableDlConfig(s.table);

      // Per-table enabled check
      if (!tableCfg.enabled) continue;

      // Per-table flavor check
      if (!tableCfg.flavors.includes(s.flavor)) continue;

      const tfKey = `${s.table}:${s.flavor}`;
      const boosted = boostedDlKeys.has(dlKey);  // manual boost bypasses rate limits

      // Rate-limit ALL retries per table:flavor (incl. failed/timed-out analyses).
      // The completedTF gate below only covers SUCCESSFUL analyses; a large ids file
      // whose snap:analyze times out never reaches completedTF, so without this it
      // gets re-downloaded every tick (~4×/min), starving capture+snapshot. lastAttemptTF
      // is stamped at dispatch and is NOT cleared by invalidateStalePeerAnalysis.
      // A transiently-failed key (watchdog with 0 progress) retries on a SHORT interval — the
      // normal minIntervalMs (default 2h) rate-limits re-downloads of UNCHANGED data, but a
      // transient failure fetched NOTHING, so waiting 2h would strand the table (comments stayed
      // at 0 for the whole E2E window). Use TRANSIENT_RETRY_MS instead so it recovers promptly
      // once the DB contention that caused the watchdog has passed.
      // A RESUMABLE seed (its pieces are kept on disk, board #30) also retries on the short interval: the restart
      // or timeout that interrupted it cleared transientDlKeys (in-memory, keyed by the rotating peer id), and
      // waiting the full minIntervalMs would sit on hundreds of MB of verified pieces for hours.
      const resumableSeed = !!(_resumable && _resumable.has(magnetInfoHash(s.magnet)));
      const seedIH = magnetInfoHash(s.magnet);
      const newSeed = lastAttemptIH.has(tfKey) && lastAttemptIH.get(tfKey) !== seedIH
        && (completedTFTime.get(tfKey) || 0) >= (lastAttemptTF.get(tfKey) || 0);
      const effectiveInterval = ((transientDlKeys.has(dlKey) || resumableSeed) && !completedDlKeys.has(dlKey))
        ? Math.min(TRANSIENT_RETRY_MS, tableCfg.minIntervalMs)
        : newSeed ? Math.min(NEW_SEED_RETRY_MS, tableCfg.minIntervalMs) : tableCfg.minIntervalMs;
      if (!boosted) {
        const lastAttempt = lastAttemptTF.get(tfKey) || 0;
        if (now - lastAttempt < effectiveInterval) continue;
      }

      // Skip if we already completed this table:flavor from another peer
      // UNLESS enough time has elapsed (minIntervalMs) for a re-download
      if (!boosted && completedTF.has(tfKey)) {
        const lastTime = completedTFTime.get(tfKey) || 0;
        if (now - lastTime < (newSeed ? Math.min(NEW_SEED_RETRY_MS, tableCfg.minIntervalMs) : tableCfg.minIntervalMs)) continue;
      }

      // minDiffRows: is THIS seed worth pulling? An ids analysis describes only the seed it analysed. The old gate took
      // the best diff of ANY ids analysis of the table, from any peer id and any seed. A stale analysis therefore
      // vetoed every later seed of the table: a 0-diff analysis of dev-b's ig_search_posts seed #1148 (10-16) blocked
      // #1507 and #1619 for 4 days. Its key held a peer id dev-b no longer had (ids rotate on every page load), so
      // invalidateStalePeerAnalysis never matched it. dev-a held 4,281 search posts, dev-b 28,279.
      //  - ids: always allowed (rate-limited above). Downloading it IS the analysis; completedDlKeys skips a seed
      //    already analysed.
      //  - data: needs an analysis of this peer's CURRENT ids seed for the table showing >= minDiffRows new or newer
      //    rows. With no analysis yet, wait for the ids pass, so a first pass never copies multi-million-row tables blind.
      if (tableCfg.minDiffRows > 0 && s.flavor === 'data') {
        const idsSeed = seeds.find((x) => x.table === s.table && x.flavor === 'ids');
        // PEER-ID ROTATION (2026-10-20, board #30): keyed only by `${peerId}:${seedId}`, every restart of either side
        // threw the analysis away (dev-a's id changed 5 times on 10-20), and the ids re-download then waited out the
        // 2 h minIntervalMs, so dev-b pulled no fb_marketplace_listings data all day while its ids analysis showed
        // 10,852 new + 77,375 newer rows. An analysis of the SAME ids seed content (same infohash) counts whatever
        // peer id it was taken under.
        let r = idsSeed ? analyzeResults.get(`${peerId}:${idsSeed.id}`) : null;
        if (!r && idsSeed) {
          const idsIh = magnetInfoHash(idsSeed.magnet);
          if (idsIh) for (const v of analyzeResults.values()) if (v && !v.error && v.idsInfohash === idsIh) { r = v; break; }
        }
        const t = r && !r.error ? Object.values(r.stats?.tables || {})[0] : null;
        if (!t) continue;
        // A seed smaller than minDiffRows can never show that many rows of diff, so the gate held its rows back for
        // good: a 1-row fb_marketplace_listing_details seed was analysed as new=1 every few hours for days and never
        // pulled. Copying a seed that small is cheap, so any diff is worth it.
        const minDiff = s.rows > 0 ? Math.min(tableCfg.minDiffRows, s.rows) : tableCfg.minDiffRows;
        if (tableDiff(t, { missing: rule2SpaceOk() }) < minDiff) continue;   // new + ingestable newer (keepsOneRowPerKey) + missing sightings (rule 2)
      }

      if (_dlHeadroom != null && _dlHeadroom < _dlFloor) {
        dlGuardRefuse(tfKey, `DISK GUARD: not downloading ${shortTable(s.table)}.${s.flavor} from ${peerLabel(peerId)} — storage headroom ${(_dlHeadroom / 1e9).toFixed(1)} GB is below the ${(_dlFloor / 1e9).toFixed(1)} GB floor`);
        continue;
      }
      candidates.push({ peerId, seed: s, dlKey, rows: s.rows || 0, boosted: boostedDlKeys.has(dlKey),
                        resumable: !!(_resumable && _resumable.has(magnetInfoHash(s.magnet))) });
      }
    }
  }

  // Sort: boosted first, then largest-first within each group
  candidates.sort((a, b) => {
    if (a.boosted !== b.boosted) return a.boosted ? -1 : 1;
    if (a.resumable !== b.resumable) return a.resumable ? -1 : 1;   // pieces already on disk: finish those first
    return b.rows - a.rows;
  });

  // CLOSED RANGES (catalog v2, CL-7) go AFTER the legacy whole-table/tail candidates: tails carry the newest rows.
  // Selection is pure (src/shared/range-download.js): keyed by infohash, done ranges skipped, a data range gated on
  // its OWN ids pair's analysis, unlocked data before ids, smallest then newest range first. Cold ones are collected for 'seedwant' (CL-9).
  const pairAnalysis = new Map();
  // WHY A STORED ANALYSIS IS NOT A PAIR (2026-12-01, board #5938): a dev peer's data ranges waited 160+ min as
  // 'ids-pair-unanalysed' while ids analyses of the same spans were stored. Every analysis is also indexed by
  // table|lo|hi, so a waiting data range can say which case holds: none stored, dropped as rule-2 stale, or stored
  // under another infohash than the data range's pairInfohash.
  const analysisBySpan = new Map();   // `${table}|${lo}|${hi}` -> { ih, why: 'stale-rule2' | 'ok', at }
  for (const [, r] of analyzeResults) {
    if (!r?.rangeInfohash || r.error) continue;
    const tName = Object.keys(r.stats?.tables || {})[0];
    const span = tName && Array.isArray(r.range) ? `${tName}|${r.range[0]}|${r.range[1]}` : null;
    // An analysis of a per-sighting table taken under an older ingest rule did not count the sightings we lack
    // (#20/4/2): forget it, so the ids range is analysed again under the current rule.
    if (analysisStaleForRule2(r.stats, isRule2Table)) { if (span) analysisBySpan.set(span, { ih: r.rangeInfohash, why: 'stale-rule2', at: r.analyzedAt }); continue; }
    const t = Object.values(r.stats?.tables || {})[0];
    pairAnalysis.set(r.rangeInfohash, { diff: t ? tableDiff(t, { missing: rule2SpaceOk() }) : 0 });
    if (span) analysisBySpan.set(span, { ih: r.rangeInfohash, why: 'ok', at: r.analyzedAt });
  }
  const inFlightTF = new Set([...activeDownloads.values()].map((e) => `${e.table}:${e.flavor}`));
  const rangePeers = [];
  for (const [, peerMap] of dataPeers) for (const [peerId, entry] of peerMap) {
    if (entry.rangeSeeds?.length) rangePeers.push({ peerId, rangeSeeds: entry.rangeSeeds });
  }
  // A range that now has a magnet was served: its warm back-off (requestWarmRanges) starts over.
  // Logged once per asked range (2026-11-30): without this line the consumer could not tell "the magnet never came"
  // from "it came and the download waits for a lane" — dev-a's log said it warmed ranges that dev-b's log kept asking for.
  if (_warmMiss.size) for (const { peerId, rangeSeeds } of rangePeers) for (const s of rangeSeeds) {
    if (!s?.magnet) continue;
    const mk = warmMissKey(peerId, s);
    const miss = _warmMiss.get(mk);
    if (!miss) continue;
    _warmMiss.delete(mk);
    persistP2p('info', `↓ ${peerLabel(peerId)}/${shortTable(s.table)}.${s.flavor}: magnet arrived for cold range #${s.id} after ${miss.n} ask(s) since ${miss.first}`);
  }
  const doneOrStaged = { has: (ih) => rangeDone.has(ih) || rangeStaged.has(ih) };
  const sel = selectRangeDownloads({ peers: rangePeers, rangeDone: doneOrStaged, pairAnalysis, inFlightTF,
    attempted: rangeAttempted, warmAsked: rangeWarmAsked, resumable: new Set(_resumable ? _resumable.keys() : []),
    tableCfg: getTableDlConfig, nowMs: now, pairSettledNothingNew: (ih) => rangeDone.get(ih)?.verdict === 'nothing-new' });
  rangeWarmWanted = sel.warm;
  const backedOff = (c) => !c.boosted && (noDataStreak.get(String(c.seed.infohash || magnetInfoHash(c.seed.magnet) || '').toLowerCase())?.until || 0) > now;
  // Why each closed range is not starting now (the selector's skips, then the filters below). A range that passes all of
  // them is 'queued': it starts unless both lanes are full, so one still waiting a pass later is held by the lanes.
  const isDownloading = (peerId, seed) => activeDownloads.has(`${peerId}:${seed.id}`) || autoDlLane.has(`${peerId}:${seed.id}`);
  const waits = (sel.skipped || []).filter((w) => !isDownloading(w.peerId, w.seed));   // a running pull is on the retry clock, not waiting
  // Detail for a data range held on its ids pair (see analysisBySpan above): the range-wait report and its log line carry it.
  const peerRanges = new Map();   // peerId -> every range it advertises (one dataPeers entry per app room, so merge them)
  for (const p of rangePeers) peerRanges.set(p.peerId, [...(peerRanges.get(p.peerId) || []), ...p.rangeSeeds]);
  for (const w of waits) {
    if (w.reason !== 'ids-pair-unanalysed') continue;
    const s = w.seed;
    const a = analysisBySpan.get(`${s.table}|${s.lo}|${s.hi}`);
    const idsSeed = (peerRanges.get(w.peerId) || []).find((x) => x?.flavor === 'ids' && x.infohash && x.infohash === s.pairInfohash);
    const idsState = !s.pairInfohash ? 'the data range names no ids pair'
      : !idsSeed ? 'its ids pair is not advertised by this peer'
      : rangeDone.has(s.pairInfohash) ? `its ids pair is marked done (${rangeDone.get(s.pairInfohash)?.verdict}) but this data range is not`
      : rangeStaged.has(s.pairInfohash) ? 'its ids pair is being analysed now'
      : 'its ids pair is not analysed yet';
    w.detail = !a ? `no stored analysis of [${s.lo}..${s.hi}]; ${idsState}`
      : a.why === 'stale-rule2' ? `a stored analysis (${a.at || '?'}) was dropped as stale for rule 2 (it did not count missing sightings); ${idsState}`
      : a.ih !== s.pairInfohash ? `a stored analysis (${a.at || '?'}) is keyed to ids infohash ${String(a.ih).slice(0, 8)}, but this data range's pair is ${String(s.pairInfohash).slice(0, 8)}; ${idsState}`
      : `a stored analysis matches its pair; ${idsState}`;
  }
  const rangeCands = sel.candidates.filter((c) => {
    const ih = String(c.seed.infohash || magnetInfoHash(c.seed.magnet) || '').toLowerCase();
    const why = isDownloading(c.peerId, c.seed) ? 'downloading'
      : ownIH.has(ih) ? 'own-seed' : backedOff(c) ? 'no-data-backoff' : null;
    if (why !== 'downloading' && why !== 'own-seed') waits.push({ peerId: c.peerId, seed: c.seed, reason: why || 'queued' });
    return !why;
  });
  noteRangeWaits(waits, now);
  return candidates.filter((c) => !backedOff(c)).concat(rangeCands);
}

// One timed-out attempt: no new bytes grows the infohash's backoff, any progress clears it (see NO_DATA_BACKOFF_MAX_MS).
function noteNoDataAttempt(infoHash, progressed, dlLabel) {
  const ih = String(infoHash || '').toLowerCase();
  if (!ih) return;
  if (progressed) { noDataStreak.delete(ih); return; }
  const n = (noDataStreak.get(ih)?.n || 0) + 1;
  const waitMs = Math.min(TRANSIENT_RETRY_MS * 2 ** (n - 1), NO_DATA_BACKOFF_MAX_MS);
  noDataStreak.set(ih, { n, until: Date.now() + waitMs });
  if (n >= 3 && (n === 3 || waitMs === NO_DATA_BACKOFF_MAX_MS)) {
    persistP2p('warn', `download ${dlLabel}: the peer advertises it but sent no data in ${n} attempts in a row; next try in ${Math.round(waitMs / 60000)} min so other seeds get the lane`);
  }
}

let _autoDlDisabledLogged = false;
let _autoDlSkipUntrustedLogged = false;
function scheduleAutoDownloads() {
  if (!wtClient || !discRoom || !initComplete) return;
  // Emergency master kill-switch (default OFF). AUTO_DOWNLOAD_DISABLED was previously a BLANKET off — it
  // stopped ALL auto-download because the pull-diff scans wedged the single-connection DB during capture.
  // That's now scoped instead of blanket: auto-download runs ONLY for PEER-WIDE-TRUSTED peers (below), and
  // the DB-contention root causes are fixed (per-app data rooms → candidates are enabled-app-only; cheap
  // heartbeat; the permalink/ftid indexes). A downloaded consumer zip trusts its PRODUCER peer-wide (the
  // bootstrap slug='*' whitelist), so it auto-pulls that producer's apps AND data hands-off. Manual
  // downloads (dashboard 'p2p:download') always bypass every gate here.
  if (AUTO_DOWNLOAD_DISABLED) {
    if (!_autoDlDisabledLogged) { _autoDlDisabledLogged = true; logMsg('auto-download master kill-switch ON — no automatic seed downloads'); }
    return;
  }

  if (!_resumable) resumableLoad().catch(() => {});   // so resumable seeds are recognised even if the boot read failed
  if (Date.now() - _dlHeadroomAt >= 30_000) {   // the queue is synchronous: refresh the guard's inputs and come back
    Promise.all([refreshDlHeadroom(), refreshDlFloor(), refreshRule2Floor()]).then(() => scheduleAutoDownloads()).catch(() => {});
    return;
  }
  const candidates = computeDownloadQueue();
  requestWarmRanges();   // cold closed ranges the queue wants (CL-9)
  if (candidates.length === 0) return;

  // Fill available slots — but only with candidates from PEER-WIDE-TRUSTED peers. A seed from an
  // untrusted peer is discovered/advertised (visible in the dashboard for a MANUAL pull) but never
  // auto-pulled. isPeerWideWhitelisted matches by displayName across peerId rotation, so it recognises
  // the bootstrap producer even though its live peerId differs from the synthetic bootstrap id.
  // Fill each lane independently: candidates stay largest-first, but a big seed only takes the big lane.
  while (candidates.length > 0 && (laneBusy('big') < DL_SLOTS || laneBusy('small') < DL_SLOTS)) {
    const c = candidates.shift();
    const lane = dlLaneOf(c.seed);
    if (laneBusy(lane) >= DL_SLOTS) continue;   // that lane is full; a candidate for the other lane may follow
    // A CONSUMER ZIP (#37): a parent takes a child's data for the zip's apps (treated as our own, #5388 (b)); a child
    // takes its parent's. Everyone else needs peer-wide trust as before.
    if (!isPeerWideWhitelisted(c.peerId) && !zipDataInFrom(c.peerId, tableToApp.get(c.seed.table))) {
      if (!_autoDlSkipUntrustedLogged) { _autoDlSkipUntrustedLogged = true; logMsg(`↓ skip auto-download from ${peerLabel(c.peerId)} — not peer-wide-trusted (available for manual pull)`); }
      continue;
    }
    try {
      logMsg(`↓ ${peerLabel(c.peerId)}/${shortTable(c.seed.table)}.${c.seed.flavor}: auto-download (trusted peer, ${(c.rows || 0).toLocaleString()} rows)${c.boosted ? ' [boosted]' : ''}`);
      startDownload(c.peerId, c.seed);
      autoDlBusy++;
      autoDlLane.set(c.dlKey, lane);
      if (c.range) {
        // A closed range is throttled by its own infohash, never by the table:flavor clock the tails use.
        rangeAttempted.set(c.seed.infohash || `${c.peerId}:${c.seed.id}`, Date.now());
      } else {
        // Stamp dispatch time per table:flavor so a failing/timed-out analyze can't be
        // re-issued before minIntervalMs elapses (the gate in computeDownloadQueue).
        lastAttemptTF.set(`${c.seed.table}:${c.seed.flavor}`, Date.now());
        if (c.seed.magnet) lastAttemptIH.set(`${c.seed.table}:${c.seed.flavor}`, magnetInfoHash(c.seed.magnet));
        saveLastAttemptTF().catch(() => {});
      }
      boostedDlKeys.delete(c.dlKey);  // consumed
    } catch (err) {
      failedDlKeys.set(c.dlKey, err.message);
      logMsg(`↓ ${peerLabel(c.peerId)}/${shortTable(c.seed.table)}.${c.seed.flavor}: failed to start — ${err.message}`);
    }
  }
}

function cancelDownload(dlKey) {
  const entry = activeDownloads.get(dlKey);
  if (!entry) return;
  const torrent = entry.torrent || entry;
  torrent.destroy({ destroyStore: true });
  resumableForget(torrent.infoHash).catch(() => {});
  activeDownloads.delete(dlKey);
  broadcastState();
  logMsg(`cancelled download ${dlKey}`);
}

// ---- Display name persistence ----
// Stored in _meta table (key='p2p_display_name'). Generated once on first run.

const ADJECTIVES = [
  'bold','brave','bright','calm','cool','crisp','deft','eager','fair','fast',
  'fierce','fond','free','fresh','glad','grand','green','gruff','happy','hardy',
  'harsh','keen','kind','lax','lean','light','lithe','loud','lucid','meek',
  'mild','neat','noble','odd','pale','prime','proud','pure','quick','quiet',
  'rapid','rare','raw','red','rich','rigid','rough','royal','rust','sage',
  'sharp','shy','sleek','slim','slow','sly','snug','soft','solid','spare',
  'stark','steep','stern','still','stout','swift','tall','tame','tan','tart',
  'terse','thick','thin','tidy','tight','tiny','tough','trim','true','vain',
  'vast','vivid','warm','wary','wee','wet','wide','wild','wise','witty',
  'young','zany','zeal','zen','zinc','azure','blaze','cedar','dusk','elm',
];
const NOUNS = [
  'ant','ape','asp','bat','bear','bee','bird','boar','buck','bull',
  'calf','cat','clam','cod','colt','coon','crab','crane','crow','cub',
  'deer','dog','dove','drum','duck','eagle','eel','elk','fawn','finch',
  'fish','fly','fox','frog','gnat','goat','goose','grub','gull','hare',
  'hawk','hen','hog','horse','hound','jay','kite','lamb','lark','lion',
  'lynx','mare','mink','mole','moth','mouse','mule','newt','osprey','otter',
  'owl','ox','panda','perch','pig','pike','pony','quail','ram','rat',
  'raven','robin','rook','seal','shark','sheep','shrew','skunk','slug','snail',
  'snake','squid','stag','stork','swan','teal','tern','toad','trout','viper',
  'vole','wasp','whale','wolf','wren','yak','zebra','bass','coral','dingo',
];

function generateName() {
  const buf = new Uint16Array(2);
  crypto.getRandomValues(buf);
  const adj = ADJECTIVES[buf[0] % ADJECTIVES.length];
  const noun = NOUNS[buf[1] % NOUNS.length];
  return `${adj}-${noun}`;
}

async function loadDisplayName() {
  try {
    const result = await _queryWorker(
      `SELECT value FROM _meta WHERE key = 'p2p_display_name'`, []
    );
    if (result?.rows?.[0]?.value) {
      return result.rows[0].value;
    }
  } catch (err) {
    logMsg(`loadDisplayName failed: ${err.message}`);
  }
  return null;
}

async function saveDisplayName(name) {
  try {
    await _queryWorker(
      `INSERT INTO _meta (key, value) VALUES ('p2p_display_name', $1)
       ON CONFLICT (key) DO UPDATE SET value = $1`,
      [name]
    );
    // Reload from DB so external changes take effect
    const fresh = await loadDisplayName();
    if (fresh) displayName = fresh;
  } catch (err) {
    logMsg(`saveDisplayName failed: ${err.message}`);
  }
}

async function ensureDisplayName() {
  let name = await loadDisplayName();
  // Regenerate if missing or still in old hex format (no hyphen = old style)
  if (!name || !name.includes('-')) {
    name = generateName();
    await saveDisplayName(name);
    logMsg(`generated display name: ${name}`);
  }
  displayName = name;
}

// ---- Persistence: active seed IDs survive extension restart ----
// Stored in _meta table (key='p2p_active_seeds', value=JSON array of ids)
// since chrome.storage.local is not available in the offscreen document.
// Best-effort: failures must not throw (that would abort activation), and
// restart-resume also works without it since autoCreateIdsSeeds re-activates
// every boot.
async function saveActiveSeeds() {
  const ids = [...activeTorrents.keys()];
  const json = JSON.stringify(ids);
  try {
    await _queryWorker(
      `INSERT INTO _meta (key, value) VALUES ('p2p_active_seeds', $1)
       ON CONFLICT (key) DO UPDATE SET value = $1`,
      [json]
    );
  } catch (err) {
    logMsg(`saveActiveSeeds failed: ${err.message}`);
  }
}

async function loadActiveSeeds() {
  try {
    const result = await _queryWorker(
      `SELECT value FROM _meta WHERE key = 'p2p_active_seeds'`, []
    );
    if (result?.rows?.[0]?.value) {
      return JSON.parse(result.rows[0].value);
    }
  } catch (err) {
    logMsg(`loadActiveSeeds failed: ${err.message}`);
  }
  return [];
}

// ---- Persistence: analyze results + completed download keys ----
// Stored in _meta so they survive extension reload (build-stamp auto-reload).

// Append-only inbound P2P audit trail → p2p_ingest_history (engine table). Unlike the
// p2p_analyze_results _meta blob (live state, overwritten/deleted per dlKey), this is a
// durable log: one row per analyze / ingest / error, never overwritten — survives SW
// respawns so "what did I download/ingest from peers, and when?" is always answerable.
// Best-effort: a logging failure must never break the transfer path.
// RULE 2 (#20/4/2, review #128): a per-sighting table on _meta.p2p_ingest_rule2_tables also ingests the older / in-between
// sightings it lacks. The worker decides membership (snap:tables carries rule2); this side adds the FREE-SPACE GUARD:
// a missing-sightings backfill is pulled and ingested only while Chrome reports headroom >= _meta.p2p_rule2_min_headroom_bytes
// (default 9 GB; Chrome caps the reported headroom near 10 GiB, so this means "not low", never "how much fits"). Below
// it those rows neither justify a pull nor are kept, and a verdict made then stays rule 1, so the range reopens later.
const isRule2Table = (table) => SNAPSHOT_TABLES[table]?.rule2 === true;
const RULE2_FLOOR_DEFAULT = 9e9;
let _rule2Floor = RULE2_FLOOR_DEFAULT;
async function refreshRule2Floor() {
  const v = await metaValue('p2p_rule2_min_headroom_bytes');
  _rule2Floor = v != null && Number(v) >= 0 ? Number(v) : RULE2_FLOOR_DEFAULT;
}
// The guard is not silent (review #128 nit): one line when it starts holding rule-2 sightings back, one when it lifts.
let _rule2Held = false;
function rule2SpaceOk() {
  const ok = _dlHeadroom != null && _dlHeadroom >= _rule2Floor;
  if (ok === _rule2Held && _dlHeadroom != null) {
    _rule2Held = !ok;
    persistP2p(ok ? 'info' : 'warn', ok
      ? `rule 2: storage headroom ${(_dlHeadroom / 1e9).toFixed(1)} GB is back above ${(_rule2Floor / 1e9).toFixed(1)} GB — missing sightings are pulled again`
      : `rule 2: storage headroom ${(_dlHeadroom / 1e9).toFixed(1)} GB < ${(_rule2Floor / 1e9).toFixed(1)} GB (p2p_rule2_min_headroom_bytes) — missing sightings are held back; their ranges stay open (rule 1 verdicts)`);
  }
  return ok;
}
// p2p_range_done → rangeDone (tiny table, PK rows). A 'partial' verdict made under another app rev is left out, so the
// range is pulled again with the current code (Q3). Re-run on the 5-min reconcile so an app upgrade takes effect live.
// A verdict on a per-sighting table made under an older ingest rule (rule_ver) is left out the same way (#20/4/2).
async function loadRangeDone() {
  try {
    const sha = new Map();
    const sr = await _queryWorker('SELECT id, installed_sha FROM scraper', []);
    for (const r of sr?.rows || []) sha.set(r.id, r.installed_sha);
    const r = await _queryWorker('SELECT infohash, table_name, verdict, app_sha, rule_ver FROM p2p_range_done', []);
    rangeDone.clear();
    for (const row of r?.rows || []) {
      if (row.verdict === 'partial' && row.app_sha !== (sha.get(tableToApp.get(row.table_name)) ?? row.app_sha)) continue;
      if (verdictStaleForRule2(row, isRule2Table)) continue;
      rangeDone.set(row.infohash, { verdict: row.verdict, app_sha: row.app_sha });
    }
  } catch (err) { logMsg(`loadRangeDone failed: ${err.message}`); }
}
// Record final verdicts for closed ranges (one row per infohash; a re-resolve replaces it).
async function recordRangeDone(rows) {
  for (const row of rows) {
    if (!row?.infohash) continue;
    try {
      const app = tableToApp.get(row.table);
      const sr = app ? await _queryWorker('SELECT installed_sha FROM scraper WHERE id = ?', [app]) : null;
      const appSha = sr?.rows?.[0]?.installed_sha ?? null;
      await _queryWorker(
        `INSERT OR REPLACE INTO p2p_range_done
           (infohash, table_name, flavor, peer_name, seed_id, range_lo, range_hi, verdict, diff_rows, inserted, failed, app_sha, rule_ver, done_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
        [row.infohash, row.table, row.flavor, row.peerName ?? null, row.seedId ?? null, row.lo ?? null, row.hi ?? null,
         row.verdict, row.diff ?? null, row.inserted ?? null, row.failed ?? null, appSha,
         isRule2Table(row.table) && row.rule2Space === true ? INGEST_RULE_VER : 1]);
      rangeDone.set(row.infohash, { verdict: row.verdict, app_sha: appSha });
    } catch (err) { logMsg(`recordRangeDone failed: ${err.message}`); }
  }
}

async function recordIngestHistory(row) {
  try {
    await _queryWorker(
      `INSERT INTO p2p_ingest_history
         (peer_id, peer_label, table_name, flavor, file_name, event,
          rows_total, new_count, newer_count, older_count, same_count, middle_count,
          inserted, failed, skipped, error)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [
        row.peerId ?? null, row.peerLabel ?? null, row.table ?? null, row.flavor ?? null,
        row.fileName ?? null, row.event,
        row.rowsTotal ?? null, row.newCount ?? null, row.newerCount ?? null,
        row.olderCount ?? null, row.sameCount ?? null, row.middleCount ?? null,
        row.inserted ?? null, row.failed ?? null, row.skipped ?? null, row.error ?? null,
      ]
    );
  } catch (err) {
    logMsg(`recordIngestHistory failed: ${err.message}`);
  }
}

// COMPACT BEFORE PERSISTING (2026-10-30). dlKeys are `${peerId}:${seedId}` and peer ids rotate on every restart, so the
// map only ever grew: 353 entries from 79 peer ids back to 10-08, 3.5 MB rewritten + re-read on every save (124 of them
// ~27 KB analyses of just 44 distinct contents), and too big for one CDP reply (broke the 10-30 config backup).
// Old-peer entries are still read by CONTENT (idsInfohash / rangeInfohash, see computeDownloadQueue), so for a peer id
// that is no longer present: keep the newest analysis of each content, drop superseded copies, and drop entries with
// no content hash after ANALYZE_KEEP_MS (only `${peerId}:…` lookups reach those, and that peer id never returns).
// Since #320 hashed entries of departed peers expire after ANALYZE_KEEP_MS too.
const ANALYZE_KEEP_MS = 2 * 24 * 3600 * 1000;   // 7 d until #320; at 7 d the blob was still 552 entries, 13 MB (2 d: ~200)
function compactAnalyzeResults() {
  const present = new Set(discPeers.keys());
  for (const m of dataPeers.values()) for (const id of m.keys()) present.add(id);
  const newestByIh = new Map();
  for (const [dk, r] of analyzeResults) {
    const ih = r?.rangeInfohash || r?.idsInfohash;
    if (!ih) continue;
    const cur = newestByIh.get(ih);
    if (!cur || (r.analyzedAt || '') > (analyzeResults.get(cur)?.analyzedAt || '')) newestByIh.set(ih, dk);
  }
  const cutoff = new Date(Date.now() - ANALYZE_KEEP_MS).toISOString();
  let dropped = 0;
  for (const [dk, r] of [...analyzeResults]) {
    if (present.has(dk.slice(0, dk.indexOf(':')))) continue;
    const ih = r?.rangeInfohash || r?.idsInfohash;
    // A departed peer's analysis expires after ANALYZE_KEEP_MS even when it has a content hash (#320): every re-seed
    // mints a new hash, so "newest per hash" alone kept 771 entries (721 hashes) back to 10-31. Losing one only
    // means a re-analysis if a peer ever offers that same content again.
    if ((r?.analyzedAt || '') < cutoff || (ih && newestByIh.get(ih) !== dk)) { analyzeResults.delete(dk); dropped++; }
  }
  if (dropped) logMsg(`analyze results: dropped ${dropped} superseded/expired entries of departed peer ids (${analyzeResults.size} kept)`);
}

async function saveAnalyzeResults() {
  compactAnalyzeResults();
  const obj = Object.fromEntries(analyzeResults);
  const json = JSON.stringify(obj);
  try {
    await _queryWorker(
      `INSERT INTO _meta (key, value) VALUES ('p2p_analyze_results', $1)
       ON CONFLICT (key) DO UPDATE SET value = $1`,
      [json]
    );
  } catch (err) {
    logMsg(`saveAnalyzeResults failed: ${err.message}`);
  }
  // Reload from DB so external changes (manual SQL fixes) take effect
  await reloadAnalyzeResults();
}

async function reloadAnalyzeResults() {
  try {
    const result = await _queryWorker(
      `SELECT value FROM _meta WHERE key = 'p2p_analyze_results'`, []
    );
    if (result?.rows?.[0]?.value) {
      const obj = JSON.parse(result.rows[0].value);
      analyzeResults.clear();
      for (const [k, v] of Object.entries(obj)) {
        analyzeResults.set(k, v);
      }
    }
  } catch {}
}

async function loadAnalyzeResults() {
  try {
    const result = await _queryWorker(
      `SELECT value FROM _meta WHERE key = 'p2p_analyze_results'`, []
    );
    if (result?.rows?.[0]?.value) {
      const obj = JSON.parse(result.rows[0].value);
      for (const [k, v] of Object.entries(obj)) {
        analyzeResults.set(k, v);
      }
      logMsg(`loaded ${analyzeResults.size} persisted analyze results`);
    }
  } catch (err) {
    logMsg(`loadAnalyzeResults failed: ${err.message}`);
  }
}

async function saveCompletedDlKeys() {
  const arr = [...completedDlKeys];
  const json = JSON.stringify(arr);
  try {
    await _queryWorker(
      `INSERT INTO _meta (key, value) VALUES ('p2p_completed_dl_keys', $1)
       ON CONFLICT (key) DO UPDATE SET value = $1`,
      [json]
    );
  } catch (err) {
    logMsg(`saveCompletedDlKeys failed: ${err.message}`);
  }
  // Reload from DB so external changes (manual SQL fixes) take effect
  await reloadCompletedDlKeys();
}

async function reloadCompletedDlKeys() {
  try {
    const result = await _queryWorker(
      `SELECT value FROM _meta WHERE key = 'p2p_completed_dl_keys'`, []
    );
    if (result?.rows?.[0]?.value) {
      const arr = JSON.parse(result.rows[0].value);
      completedDlKeys.clear();
      for (const k of arr) completedDlKeys.add(k);
    }
  } catch {}
}

async function loadCompletedDlKeys() {
  try {
    const result = await _queryWorker(
      `SELECT value FROM _meta WHERE key = 'p2p_completed_dl_keys'`, []
    );
    if (result?.rows?.[0]?.value) {
      const arr = JSON.parse(result.rows[0].value);
      for (const k of arr) completedDlKeys.add(k);
      logMsg(`loaded ${completedDlKeys.size} persisted completed download keys`);
    }
  } catch (err) {
    logMsg(`loadCompletedDlKeys failed: ${err.message}`);
  }
}

// ---- Persistence: per-table:flavor last auto-download attempt (retry rate-limit) ----
async function saveLastAttemptTF() {
  try {
    await _queryWorker(
      `INSERT INTO _meta (key, value) VALUES ('p2p_last_attempt_tf', $1)
       ON CONFLICT (key) DO UPDATE SET value = $1`,
      [JSON.stringify(Object.fromEntries(lastAttemptTF))]
    );
  } catch (err) {
    logMsg(`saveLastAttemptTF failed: ${err.message}`);
  }
}

async function loadLastAttemptTF() {
  try {
    const result = await _queryWorker(
      `SELECT value FROM _meta WHERE key = 'p2p_last_attempt_tf'`, []
    );
    if (result?.rows?.[0]?.value) {
      const obj = JSON.parse(result.rows[0].value);
      for (const [k, v] of Object.entries(obj)) lastAttemptTF.set(k, Number(v) || 0);
      logMsg(`loaded ${lastAttemptTF.size} auto-download attempt timestamps`);
    }
  } catch (err) {
    logMsg(`loadLastAttemptTF failed: ${err.message}`);
  }
}

// ---- Persistence: peer labels (user-assigned names for remote peers) ----
// Keyed by displayName (e.g. "wary-otter") rather than peerId, because peerId
// changes every Trystero session while displayName persists across restarts.
// Stored in p2p_peer_names table (peer_id column holds the displayName key).

async function loadPeerLabels() {
  try {
    const result = await _queryWorker(
      `SELECT peer_id, label FROM p2p_peer_names`, []
    );
    if (result?.rows) {
      for (const row of result.rows) {
        peerLabels.set(row.peer_id, row.label);
      }
      if (peerLabels.size > 0) logMsg(`loaded ${peerLabels.size} peer labels`);
    }
  } catch (err) {
    logMsg(`loadPeerLabels failed: ${err.message}`);
  }
}

async function savePeerLabel(displayNameKey, label) {
  try {
    if (label) {
      await _queryWorker(
        `INSERT INTO p2p_peer_names (peer_id, label) VALUES ($1, $2)
         ON CONFLICT (peer_id) DO UPDATE SET label = $2, updated_at = $3`,
        [displayNameKey, label, new Date().toISOString()]
      );
    } else {
      await _queryWorker(`DELETE FROM p2p_peer_names WHERE peer_id = $1`, [displayNameKey]);
    }
    // Reload from DB
    await reloadPeerLabels();
  } catch (err) {
    logMsg(`savePeerLabel failed: ${err.message}`);
  }
}

async function reloadPeerLabels() {
  try {
    const result = await _queryWorker(`SELECT peer_id, label FROM p2p_peer_names`, []);
    if (result?.rows) {
      peerLabels.clear();
      for (const row of result.rows) peerLabels.set(row.peer_id, row.label);
    }
  } catch {}
}

// ---- Auto-reseed: periodically recreate seeds when enough new data exists ----

const AUTO_RESEED_CHECK_MS = 5 * 60 * 1000; // check every 5min
// KILL-SWITCH (TEMP): the auto-reseed poller runs `SELECT COUNT(*) FROM <seed table> WHERE
// imported_at > <old cutoff>` per seed; over the 757k-row yad2 snapshot tables with a stale cutoff
// that counts most rows (~10-15s each) and WEDGED the single SQLite connection (repeated DB-slow /
// SELECT 1 timeouts). Disabled until the reseed count is made cheap (index-friendly recent cutoff /
// running count) — tracked in #97. RE-CONFIRMED 2026-07-17: even with the recordPeerScrapers burst
// fixed, the seed/dedup path still ran `SELECT token,seen_at FROM yad2_realestate_recommendations`
// keyset scans taking ~54s that starved live FB capture on the single connection. The whole seed/
// reseed-vs-capture contention needs re-architecting (index the (token,seen_at) lookups + low-priority
// queue, or gate reseed to collector-idle windows) — until then this stays DISABLED so capture keeps
// a clean DB. Does NOT affect FB capture or snapshots; only pauses re-advertising grown yad2 seeds.
// RE-ENABLED 2026-10-09. This "TEMP" switch stayed on for ~3 months: every seed offered to peers froze at
// whatever was seeded last (2026-10-06 on both dev-a and dev-b), so P2P shared nothing collected since —
// a silently paused core function. The wedge it guarded against was the per-seed COUNT(*) WHERE imported_at
// > cutoff (10-54 s on big tables). The growth check is now MAX(rowid) - seed.max_rowid (p2p_seeds.max_rowid,
// c234b72): one index lookup per table, no scan. Re-seeds are also limited to ONE per check tick, so the
// re-streams of big tables never pile onto the single DB connection at once.
const AUTO_RESEED_DISABLED = false;

// P2P MASTER kill-switch — the decisive gate. Disabling reseed AND download still left the DB wedged:
// the offscreen logs showed the SERVE/UPLOAD path is the live cause — 339 active yad2 seeds are served
// to peers, and each peer request re-dumps the 691k-row yad2 table via `SELECT token,seen_at` scans
// (17-54s) that starve FB capture on the single SQLite connection. Reseed/download flags are the pull
// side; they don't touch serving. Rather than whack-a-mole each P2P sub-path, this LEAVES THE P2P
// SWARM ENTIRELY while the FB collector is the active workload: startP2P() bails, so no room join, no
// WebTorrent client, no peer catalogs, no seed serving, no seed scans — capture gets a fully clean DB.
// RE-ENABLED 2026-07-18: P2P connectivity is CORE (the Network tab shows swarm membership); leaving
// this on shipped a disconnected extension to every user, which is unacceptable. The DB-slow that
// justified it is the same class we now fix by indexing the hot lookup (indexing permalink_url took
// the comments-view wedge from 26s→2ms); the remaining seed-SERVE dumps are index-fixable the same
// way if they resurface. So the master swarm gate is BACK ON; only the heavy PULL paths
// (AUTO_RESEED_DISABLED / AUTO_DOWNLOAD_DISABLED) stay off until their (token,seen_at) scans are
// index-bounded. NON-DESTRUCTIVE toggle: no seeds are deleted; flip true only to fully leave the swarm.
// 2026-07-26 — temporarily forced TRUE, then RESTORED TO FALSE once the root cause was fixed.
//
// WHAT HAPPENED: P2P starved the single SQLite connection so badly that a trivial
// `SELECT value FROM _meta WHERE key=?` waited **25.7s** (later 125s) in the queue. That is the FIRST
// query autoLaunchWorkerTabs() makes, so it alone blew the caller's 30s budget:
// `scraper:relaunch-workers` timed out on every ensure-worker-tabs alarm and NO worker tabs were ever
// launched — the collector was completely dead for over an hour while autocollect was ON and the DB
// was otherwise healthy (which reads from outside exactly like "autocollect is off").
//
// THE ROOT CAUSE (now fixed in seedCreate, snapshot-transfer.js): autoCreateSeeds() runs at P2P
// startup for EVERY snapshot table x 2 flavors, and each seedCreate() did a COUNT(*) with an
// `imported_at` predicate that NO index can serve → a full table SCAN holding the DB mutex the whole
// time (1968ms on a 204k-row table; far worse on the 691k-row yad2 ones). When there is no time
// window that predicate matches every row, so it now uses a bare COUNT(*) an index can serve (147ms,
// 13x faster). Verified equivalent on tables with 0%, partial and 100% imported rows.
//
// RESULT OF RE-ENABLING (measured, same day): the seedCreate fix HELPED but was NOT SUFFICIENT.
// Worker tabs now launch in ~90s with P2P on (they never launched at all before the fix), so the
// tab-launch path is no longer blocked. BUT a trivial `SELECT COUNT(*) FROM _meta` still measured
// 9s → 15s → **64s** with P2P running, versus a steady ~160ms with P2P off. So a DIFFERENT P2P path
// is still monopolising the single SQLite connection — the remaining suspects are the seed-SERVE
// dumps and the auto-reseed/pull diff scans (AUTO_RESEED_DISABLED / AUTO_DOWNLOAD_DISABLED cover
// some of these), not seedCreate's COUNT.
// ⇒ P2P is DISABLED again to protect collection (the #1 metric; it was running 93-97% NEW reactors).
// NEXT: profile which P2P query holds the mutex (watch the offscreen `queryWorker/execWorker took Ns`
// log with P2P on), index or chunk THAT, then re-test with this same COUNT-latency probe.
//
// NOW A USER SETTING, NOT A BUILD-TIME CONSTANT (2026-08-03). This was a hardcoded const, so the
// only way to turn P2P on was to edit source and rebuild — impossible for someone who installed the
// shipped extension (they have no repo, no shell). A consumer zip therefore could never download
// apps: P2P was off and nothing in the UI could change that. It lives in `_meta.p2p_enabled` and is
// read at RUNTIME so the dashboard toggle takes effect on the next init without a rebuild.
//
// DEFAULT IS ON (2026-10-06): P2P is enabled by default for EVERY extension — dev, consumer, any —
// because the line of defense against unwanted sharing is PER-PEER, PER-SEED and PER-APP PERMISSIONS,
// not a global off-switch. An absent key therefore means ENABLED; only an explicit '0' disables it.
// (Previously default-OFF opt-in, added 2026-08-03 because some P2P path monopolised the single SQLite
// connection — a trivial COUNT measured 9s->64s with P2P on vs ~160ms off, starving capture. That cost
// is a REAL bug to fix in the serve/reseed path, NOT a reason to ship P2P off: a consumer install with
// P2P off can never receive apps, which defeats distribution. If serve-side contention resurfaces, fix
// the holder — do not revert the default.)
// NON-DESTRUCTIVE either way: seeds are retained regardless; peers are simply not served when off.
const P2P_ENABLED_KEY = 'p2p_enabled';
let _p2pDisabled = false;         // effective gate; refreshed from _meta before each use (default ON)
async function refreshP2pGate() {
  try {
    const r = await _queryWorker(`SELECT value FROM _meta WHERE key = '${P2P_ENABLED_KEY}'`, []);
    // Absent key => ENABLED (default on). Only an explicit '0' disables it.
    _p2pDisabled = String(r?.rows?.[0]?.value ?? '1') === '0';
  } catch (err) {
    // Unreadable DB => stay OFF for THIS cycle only. This is a fail-safe for DB HEALTH (never join the
    // swarm on a path that could starve an already-struggling connection), NOT the enable policy — a
    // healthy DB with no key is ENABLED per the default above. Say so, since it is transient.
    _p2pDisabled = true;
    logMsg('P2P gate: could not read _meta.' + P2P_ENABLED_KEY + ' (' + String(err && err.message || err).slice(0, 60) + ') — DISABLED this cycle (DB unreadable; default is ON when readable)');
  }
  return _p2pDisabled;
}
// Persist the user's choice. Literal values (not bound params): this worker binds placeholders BY
// TEXT POSITION, and the ON CONFLICT clause repeats the value — a repeated $1 would consume a second
// slot and bind wrong. '1'/'0' are our own constants, never user input, so inlining them is safe.
async function setP2pEnabled(on) {
  const v = on ? '1' : '0';
  try {
    await _queryWorker(
      `INSERT INTO _meta (key, value) VALUES ('${P2P_ENABLED_KEY}', '${v}')
       ON CONFLICT (key) DO UPDATE SET value = '${v}'`, []);
    _p2pDisabled = !on;
    logMsg('P2P ' + (on ? 'ENABLED' : 'DISABLED') + ' by user (persisted to _meta.' + P2P_ENABLED_KEY + ')');
  } catch (err) {
    logMsg('P2P: FAILED to persist setting — ' + String(err && err.message || err).slice(0, 60));
  }
}

// AUTO-DOWNLOAD master kill-switch — now an EMERGENCY off, default FALSE. It WAS a blanket true (the
// pull-diff scans over 757k-row yad2 tables wedged the DB during capture), but that also stopped a
// downloaded consumer from ever getting its producer's DATA. Fixed properly: auto-download is now SCOPED
// to PEER-WIDE-TRUSTED peers in scheduleAutoDownloads() (a consumer zip trusts its producer via the
// bootstrap slug='*' whitelist → auto-pulls that producer's apps AND data), and the DB-contention root
// causes are fixed (per-app data rooms → candidates are enabled-app-only; cheap heartbeat; the
// permalink/ftid indexes). Flip this true only as an emergency to stop ALL auto-download. Manual pulls
// (dashboard 'p2p:download') bypass it either way.
const AUTO_DOWNLOAD_DISABLED = false;

const AUTO_RESEED_DEFAULTS = { enabled: true, minRows: 200, minIntervalMs: 2 * 60 * 60 * 1000 };
let autoReseedConfig = { ...AUTO_RESEED_DEFAULTS };
let autoReseedTimer = null;

async function loadAutoReseedConfig() {
  try {
    const result = await _queryWorker(
      `SELECT value FROM _meta WHERE key = 'p2p_auto_reseed'`, []
    );
    if (result?.rows?.[0]?.value) {
      const parsed = JSON.parse(result.rows[0].value);
      autoReseedConfig = { ...AUTO_RESEED_DEFAULTS, ...parsed };
    }
  } catch {}
}

async function saveAutoReseedConfig() {
  try {
    const json = JSON.stringify(autoReseedConfig);
    await _queryWorker(
      `INSERT INTO _meta (key, value) VALUES ('p2p_auto_reseed', $1)
       ON CONFLICT (key) DO UPDATE SET value = $1`,
      [json]
    );
  } catch (err) {
    logMsg(`saveAutoReseedConfig failed: ${err.message}`);
  }
}

// ---- Auto-install (scraper repos) — #31 ----
// Policy: when a peer advertises a scraper repo we don't have, request its git bundle.
// The import lands DISABLED (importBundle), so this only ever stages code locally — it
// NEVER runs peer code. Enabling (→ instantiate + register collector + collect) is a
// deliberate consent action via enableScraper(), not automatic. Default ON for the
// fetch; the run boundary is the user's.
const AUTO_INSTALL_DEFAULTS = { enabled: true };
let autoInstallConfig = { ...AUTO_INSTALL_DEFAULTS };
const _installedSlugs = new Set();    // scrapers we already have a repo for
const _requestedBundles = new Set();  // "peerId:slug" already requested this session (don't spam the 30s heartbeat)

async function loadAutoInstallConfig() {
  try {
    const result = await _queryWorker(`SELECT value FROM _meta WHERE key = 'p2p_auto_install'`, []);
    if (result?.rows?.[0]?.value) autoInstallConfig = { ...AUTO_INSTALL_DEFAULTS, ...JSON.parse(result.rows[0].value) };
  } catch {}
  await refreshInstalledSlugs();
}

async function refreshInstalledSlugs() {
  try {
    const r = await _queryWorker(`SELECT id FROM scraper`, []);
    _installedSlugs.clear();
    for (const row of (r.rows || [])) _installedSlugs.add(row.id);
  } catch {}
}

// Find a local install whose scraper_id matches (for genealogy: compare a peer's repo
// against the local install of the same canonical repo, even under a different slug).
async function findLocalSlugForScraperId(scraperId) {
  if (!scraperId) return null;
  try {
    const r = await _queryWorker(`SELECT id FROM scraper WHERE scraper_id = $1 ORDER BY enabled DESC LIMIT 1`, [scraperId]);
    return r?.rows?.[0]?.id || null;
  } catch { return null; }
}

// Persist a peer's advertised git seeds so they survive disconnect (Apps screen shows
// offline peers; clone/genealogy can target a remembered head). Upsert per (peer, slug).
async function recordPeerScrapers(peerId, catalog) {
  const scrapers = (catalog?.scrapers || []).filter(s => s?.slug);
  const dn = catalog?.displayName || null;
  if (!scrapers.length) return;

  // (1) CHANGE-DETECTION: a peer re-broadcasts its full catalog every 30s. Persisting is pure
  // bookkeeping (survive-disconnect for the Apps screen); re-writing identical rows every 30s is
  // wasted work that starves the single DB connection. Build a signature of what we'd write and skip
  // if it hasn't changed since we last recorded this peer. (last_seen in this table then reflects the
  // last CATALOG CHANGE, not the last heartbeat — live presence comes from the room/peerCatalogs map
  // via broadcastState, so this table doesn't need a 30s last_seen bump to know who's online.)
  const sig = dn + '|' + scrapers
    .map(s => `${s.slug}:${s.head || ''}:${s.objectCount ?? ''}:${s.scraperId || ''}`)
    .sort().join(';');
  if (_recordedScraperSig.get(peerId) === sig) return;   // identical catalog → nothing to write
  _recordedScraperSig.set(peerId, sig);

  // (2) BATCH: one multi-row upsert instead of N serial round-trips. (3) LOW-PRIORITY: route through
  // the low-priority queue so this background bookkeeping never starves capture/snapshot on the
  // single connection. A low-priority db:query runs writes fine (same db.query under the hood).
  // Use ? placeholders (not $N): this worker's pgParams() rewrites ? → $N by TEXT POSITION and the
  // driver binds positionally, so ? is the reliable idiom here (see the param-binding rule).
  const values = [];
  const params = [];
  for (const s of scrapers) {
    values.push(`(?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`);
    params.push(peerId, s.slug, s.scraperId || null, s.head || null, s.objectCount ?? null, dn);
  }
  try {
    await (_queryWorkerLow || _queryWorker)(
      `INSERT INTO p2p_peer_scrapers (peer_id, slug, scraper_id, head, object_count, display_name, first_seen, last_seen)
       VALUES ${values.join(', ')}
       ON CONFLICT (peer_id, slug) DO UPDATE SET
         scraper_id = excluded.scraper_id, head = excluded.head,
         object_count = excluded.object_count, display_name = excluded.display_name,
         last_seen = CURRENT_TIMESTAMP`,
      params,
    );
  } catch { _recordedScraperSig.delete(peerId); /* best-effort; allow retry next catalog */ }
}

// On a peer catalog: request any advertised scraper we don't already have.
function maybeAutoInstall(peerId, catalog) {
  if (!autoInstallConfig.enabled) return;
  const scrapers = catalog?.scrapers || [];
  for (const s of scrapers) {
    if (!s?.slug || _installedSlugs.has(s.slug)) continue;
    // NEVER auto-install the peer's ENGINE repo as an app. It's the runtime's own code (advertised only
    // for autoupdate/genealogy), not a collectable app — installing+enabling it as an app has no valid
    // schema/prefix and corrupts instantiation. (maybeAutoPullMerge already excludes it; so must this.)
    if (s.isEngine || s.slug === 'engine') continue;
    if (isDeniedForPeer(peerId, s.slug)) continue;
    const key = `${peerId}:${s.slug}`;
    if (_requestedBundles.has(key)) continue;
    _requestedBundles.add(key);
    logMsg(`auto-install: peer ${peerLabel(peerId)} has '${s.slug}'@${String(s.head).slice(0,8)} (${s.objectCount} objs) — requesting bundle (will import disabled)`);
    if (_requestScraperRepo) _requestScraperRepo(peerId, s.slug);
  }
}

// Enable a received scraper (the consent step): instantiate its package (#28 — apply
// schema/config) and mark enabled so the collector registers (#29) and collection +
// bidirectional seeding begin. This is what a user/dashboard calls AFTER reviewing a
// peer-installed scraper — never triggered automatically by receiving a bundle.
async function enableScraper(slug) {
  logMsg(`enabling scraper '${slug}' (consent → instantiate → collect)`);
  const r = await _execWorker('scraper:enable', { slug });
  await refreshInstalledSlugs();
  await syncDataRooms();          // JOIN this app's data room (now enabled → publish+subscribe its data)
  await refreshAndBroadcast();    // re-advertise: engine catalog + this app's data
  broadcastState();
  return r;
}

// ---- TRUST GROUPS: shared secrets (2026-10-09) ----
// "Anyone who holds the secret trusts everyone else who holds it" — regardless of display name or peer id,
// which a DB wipe re-mints. Each secret = one Trystero room joined WITH that secret as the room PASSWORD:
// Trystero encrypts the SDP with it and runs a challenge-response handshake (handshake.mjs), so a peer
// without the secret cannot connect there. Every peer we meet in a trust room is therefore a holder; its
// CURRENT session id (Trystero selfId is per page, shared across rooms) is trusted PEER-WIDE — app code
// (auto-pull) and data (auto-download) — for as long as it is present. Multiple secrets per instance.
// Room name = hash of the secret (never the secret). Secrets: _meta.p2p_trust_secrets = [{label, secret}],
// set from the UI, config import/backup, .dev-instance.json (tools/p2p-trust-sync.mjs), or a downloaded zip.
const _trustRooms = new Map();        // roomName → { room, label }
const _trustGroupPeers = new Map();   // peerId → Set(label)

async function trustRoomName(secret) {
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('yad2-trust-v1:' + secret));
  return 'trust-v1-' + [...new Uint8Array(h)].slice(0, 12).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function loadTrustSecrets() {
  try {
    const r = await _queryWorker(`SELECT value FROM _meta WHERE key='p2p_trust_secrets'`, []);
    const v = JSON.parse(r?.rows?.[0]?.value || '[]');
    // Zip entries keep their extra fields (kind, zipId, role, apps, tables, parentName); see src/shared/zip-groups.js.
    return (Array.isArray(v) ? v : []).map(normalizeTrustEntry).filter(Boolean);
  } catch { return []; }
}

async function saveTrustSecrets(list) {
  await _execWorker('db:exec', {
    sql: `INSERT INTO _meta (key, value) VALUES ('p2p_trust_secrets', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
    params: [JSON.stringify(list)],
  });
}

// A REAL trust group member: full peer-wide trust, as before. A peer met only in a consumer zip's trust room is NOT
// (zip labels are 'zip:<id>'); what it may do is decided per zip by the policy in src/shared/zip-groups.js.
function isTrustGroupPeer(peerId) {
  const set = _trustGroupPeers.get(peerId);
  if (!set) return false;
  for (const l of set) if (!isZipLabel(l)) return true;
  return false;
}
// The zip entries whose trust room this peer verified in (it holds that zip's secret).
let _zipEntryByLabel = new Map();   // 'zip:<id>' -> entry, refreshed by syncTrustRooms
function zipEntriesOfPeer(peerId) {
  const out = [];
  for (const l of _trustGroupPeers.get(peerId) || []) { const e = _zipEntryByLabel.get(l); if (e) out.push(e); }
  return out;
}
function zipPeerName(peerId) { return peerDisplayName(peerId) || null; }
// Policy wrappers (null = not granted by any zip). A real trust group peer is handled by the existing checks.
function zipDataInFrom(peerId, slug) { return zipDataInGrant(zipEntriesOfPeer(peerId), zipPeerName(peerId), slug); }
function zipDataOutTo(peerId, slug, table) { return zipDataOutGrant(zipEntriesOfPeer(peerId), zipPeerName(peerId), slug, table); }
function zipCodeInFrom(peerId, slug) { return zipCodeInGrant(zipEntriesOfPeer(peerId), zipPeerName(peerId), slug); }
// The zip in which this peer is OUR CHILD (we are the parent), for ingest provenance. A real group peer: null.
function zipChildOf(peerId) {
  if (isTrustGroupPeer(peerId)) return null;
  for (const e of zipEntriesOfPeer(peerId)) if (e.role === 'parent') return e;
  return null;
}

function _trustPeerLeft(peerId, label) {
  const set = _trustGroupPeers.get(peerId);
  if (!set) return;
  set.delete(label);
  if (!set.size) _trustGroupPeers.delete(peerId);
}

// Join a room for every configured secret, leave rooms whose secret was removed. Idempotent.
async function syncTrustRooms() {
  if (!discRoom) return;   // P2P inactive
  const want = new Map();
  const all = await loadTrustSecrets();
  _zipEntryByLabel = new Map(all.filter(isZipEntry).map((e) => [e.label, e]));
  for (const t of all) want.set(await trustRoomName(t.secret), t);
  for (const [name, t] of [..._trustRooms]) {
    if (want.has(name)) continue;
    try { t.room.leave(); } catch {}
    _trustRooms.delete(name);
    for (const pid of [..._trustGroupPeers.keys()]) _trustPeerLeft(pid, t.label);
    logMsg(`trust group '${t.label}': left (secret removed)`);
  }
  for (const [name, t] of want) {
    if (_trustRooms.has(name)) continue;
    let joinErrs = 0;
    // OWN appId (2026-10-20, #31): Trystero keeps ONE shared connection per (appId, peer id) for all rooms. With the
    // trust room on the main appId it ended up owning the connection to dev-a (03:47Z: trust verified, discovery +
    // data handshakes failing, no zombie PC), so the password-less rooms could neither attach nor open their own.
    // A separate appId gives the trust room its own connection. Every peer must run this for trust groups to work.
    const room = joinRoom({ ...ROOM_CONFIG, appId: ROOM_CONFIG.appId + '-trust', password: t.secret }, name, {
      onJoinError: (d) => {
        const msg = `trust group '${t.label}' joinError: ${String(d?.error || d).slice(0, 160)}`;
        logMsg(msg);
        if (joinErrs++ % 10 === 0) persistP2p('warn', `${msg} (#${joinErrs})`);   // first, then every 10th
      },
    });
    // This Trystero build exposes peer events as ASSIGNABLE properties (as on the discovery/data rooms).
    room.onPeerJoin = (peerId) => {
      if (!_trustGroupPeers.has(peerId)) _trustGroupPeers.set(peerId, new Set());
      _trustGroupPeers.get(peerId).add(t.label);
      if (isZipEntry(t)) {
        // A ZIP MEMBER, not a peer-wide trust: recorded for attribution (zip_member), its rights come from the zip policy.
        logMsg(`zip ${t.zipId} (${t.role === 'parent' ? 'we built it' : 'we were built from it'}): ${peerLabel(peerId)} holds its secret`);
        recordZipMember(t, peerId, peerDisplayName(peerId), 0, null);
        setTimeout(() => sendZipMembersUp(t), 5_000);   // a child tells its parent who is below it (descendants)
      } else
      logMsg(`trust group '${t.label}': ${peerLabel(peerId)} holds the secret → trusted peer-wide`);
      persistP2p('info', `trust group '${t.label}': ${peerLabel(peerId)} (${String(peerId).slice(0, 8)}) verified`);
      _trustVerifiedIds.add(peerId); const dn = peerDisplayName(peerId); if (dn) _trustVerifiedNames.add(dn);
      try { scheduleAutoDownloads(); } catch {}
      broadcastState();
    };
    room.onPeerLeave = (peerId) => { _trustPeerLeft(peerId, t.label); broadcastState(); };
    _trustRooms.set(name, { room, label: t.label });
    logMsg(`trust group '${t.label}': joined (${name})`);
    persistP2p('info', `trust group '${t.label}': joined`);
  }
}

function leaveTrustRooms() {
  for (const [, t] of _trustRooms) { try { t.room.leave(); } catch {} }
  _trustRooms.clear();
  _trustGroupPeers.clear();
}

// ---- Auto-pull + merge apps from whitelisted peers (#51/#52) ----
// Whitelist in p2p_auto_pull(peer_id, slug|'*'). When a whitelisted peer advertises an
// app whose head differs from our local install's, pull the bundle and merge it:
// behind→fast-forward, diverged-clean→merge commit, both RE-INSTANTIATE the app if it's
// enabled (= reload to the latest running). diverged-with-conflicts halts (manual). A
// disabled app is updated but NEVER auto-enabled.
const _autoPull = { rows: [] };            // cached whitelist rows
const _pulledHeads = new Map();            // "peerId:slug" → last head we acted on (dedup)

async function loadAutoPullConfig() {
  try {
    const r = await _queryWorker(`SELECT peer_id, slug, enabled, last_head, peer_label FROM p2p_auto_pull`, []);
    _autoPull.rows = r?.rows || [];
  } catch { _autoPull.rows = []; }
  await loadConsumerScope();
}

// CONSUMER SCOPE (board #37/2, PM #2529, 2026-11-14). A scoped consumer zip (synthBootstrap scope: apps, tables) used
// to limit only what came from its PRODUCER: the deny rows and autoDownload entries are keyed to the producer's label.
// A peer met through the zip's trust group is trusted peer-wide by the secret alone, so a fresh consumer scoped to
// facebook + its posts table pulled instagram/daka90/tiktok/hulyo/lastminute code from peer-b and ingested
// daka90_deals_snapshot. applyBootstrapConfig now stores the scope in _meta.p2p_consumer_scope, and it applies to
// EVERY peer: an app outside scope.apps is never pulled or installed, and a table outside scope.tables (or, with no
// table list, outside the in-scope apps' table prefixes) is never auto-downloaded. No scope = no limit (dev
// instances and unscoped zips are unchanged). The engine repo is not an app and is never limited by it.
const _consumerScope = { apps: null, tables: null, prefixes: [], allPrefixes: [] };
async function loadConsumerScope() {
  try {
    const r = await _queryWorker(`SELECT value FROM _meta WHERE key = 'p2p_consumer_scope'`, []);
    const v = r?.rows?.[0]?.value ? JSON.parse(r.rows[0].value) : null;
    _consumerScope.apps = Array.isArray(v?.apps) ? v.apps.filter((x) => typeof x === 'string' && x) : null;
    _consumerScope.tables = Array.isArray(v?.tables) ? v.tables.filter((x) => typeof x === 'string' && x) : null;
    _consumerScope.prefixes = []; _consumerScope.allPrefixes = [];
    if (_consumerScope.apps?.length && !_consumerScope.tables) {
      const p = await _queryWorker(`SELECT id, table_prefix FROM scraper WHERE id <> 'engine'`, []);
      const rows = (p?.rows || []).filter((x) => x.table_prefix);
      _consumerScope.prefixes = rows.filter((x) => _consumerScope.apps.includes(x.id)).map((x) => x.table_prefix);
      _consumerScope.allPrefixes = rows.map((x) => x.table_prefix);
    }
  } catch { /* keep the last loaded scope: a failed read must not widen it */ }
}
function appInConsumerScope(slug) {
  if (!_consumerScope.apps || slug === 'engine') return true;
  return _consumerScope.apps.includes(slug);
}
function tableInConsumerScope(table) {
  if (_consumerScope.tables) return _consumerScope.tables.includes(table);
  if (_consumerScope.apps) {
    const t = String(table);
    if (_consumerScope.prefixes.some((pfx) => t.startsWith(pfx))) return true;
    // A table no installed app owns (engine-owned, prefix '') is not an app's data: an apps-only scope keeps it.
    // (A not-yet-installed app's tables also land here, but an out-of-scope app is never installed, so it has none.)
    return !_consumerScope.allPrefixes.some((pfx) => t.startsWith(pfx));
  }
  return true;
}

// A peer's STABLE identity is its displayName (persisted in _meta, survives restarts);
// its peer_id ROTATES on every profile restart. A whitelist row matches the live peer if
// EITHER its peer_id equals the current id OR its peer_label equals the peer's current
// displayName — so the whitelist keeps working across the peer's id rotation.
// A DISPLAY NAME IS SELF-DECLARED (#56, 2026-10-31): any peer can announce 'peer-b' in its catalog, so a name match
// alone would hand an impersonator peer-wide trust (app-code auto-merge + data auto-download), and the label rewrite
// after a pull would then pin the row to the impersonator's id. A name-matched ALLOW row therefore counts only for a
// peer that proved the trust secret this session (verified in a trust room). A DENY row (enabled=0) matches by name
// for anyone: restricting is always safe. An instance with no trust secrets (a consumer zip without trust groups)
// has nothing else to identify its producer by, so it keeps the plain name match.
function autoPullRowMatchesPeer(row, peerId) {
  if (row.peer_id === peerId) return true;
  if (!row.peer_label) return false;
  const dn = peerDisplayName(peerId);
  if (!dn || row.peer_label !== dn) return false;
  // A CONSUMER ZIP'S PARENT (#37, found by the e2e 11-29): the zip's bootstrap row names the parent, but a zip child
  // always has a trust room (its zip's), and the parent is not a real trust-group peer, so the row never matched: the
  // child pulled the engine (zipCodeInFrom) yet never installed or enabled the zip's apps. The row matches when the peer
  // verified in OUR child zip's room under that parent name; appInConsumerScope still limits which apps.
  return !row.enabled || isTrustGroupPeer(peerId) || _trustRooms.size === 0
    || zipEntriesOfPeer(peerId).some((e) => e.role === 'child' && isZipParent(e, dn));
}

// _meta.p2p_public_code: on unless '0' = join the public code room and serve code repos to untrusted peers. Cached 60 s.
let _publicCode = { at: 0, on: false };
async function publicCodeOn() {
  if (Date.now() - _publicCode.at < 60000) return _publicCode.on;
  let on = false;
  // Absent key = ON (the maintainer 11-23: code is shared by default); only '0' turns it off. An unreadable DB = off this cycle.
  try { const r = await _queryWorker(`SELECT value FROM _meta WHERE key = 'p2p_public_code'`, []); on = String(r?.rows?.[0]?.value ?? '1') !== '0'; } catch {}
  _publicCode = { at: Date.now(), on };
  return on;
}

// UNTRUSTED SOURCES ARE DOWNLOAD-ONLY (#185 plan section 13.1, 2026-11-13). A peer we don't trust (not in a trust room,
// no auto-pull row) that advertises a different head of a repo WE ALREADY HAVE gets its update stored as a candidate:
// objects + refs/remotes/untrusted-<label>/master (fetchPeerAsBranch, like git fetch). Nothing is merged, instantiated or
// enabled, not even on a fast-forward; the user decides on the effective delta (13.2-13.4). Repos we don't have are
// never fetched from an untrusted peer (no unsolicited apps). Bundle size is capped by the sender (BUNDLE_MAX_BYTES).
async function maybeFetchUntrustedUpdate(peerId, s) {
  if (isDeniedForPeer(peerId, s.slug) || !appInConsumerScope(s.slug)) return;
  const key = `${peerId}:${s.slug}:untrusted`;
  if (_pulledHeads.get(key) === s.head) return;
  const localSlug = await findLocalSlugForScraperId(s.scraperId) || (_installedSlugs.has(s.slug) ? s.slug : null) || (s.slug === 'engine' ? 'engine' : null);
  if (!localSlug) return;
  let localHead = null, already = false;
  try {
    const r = await _queryWorker(`SELECT installed_sha FROM scraper WHERE id=$1`, [localSlug]); localHead = r?.rows?.[0]?.installed_sha || null;
    const h = await _queryWorker(`SELECT 1 FROM scraper_git_ref WHERE sha = $1 LIMIT 1`, [s.head]); already = !!h?.rows?.length;
  } catch { return; }
  if (!localHead || localHead === s.head || already) { _pulledHeads.set(key, s.head); return; }
  try { if ((await _execWorker('scraper:update-ignored', { slug: localSlug, sha: s.head }))?.ignored) { _pulledHeads.set(key, s.head); return; } } catch {}
  _pulledHeads.set(key, s.head);
  const remoteName = ('untrusted-' + String(peerLabel(peerId) || peerId)).replace(/[^A-Za-z0-9 ._-]/g, '-').slice(0, 48);
  try {
    const bundle = await requestBundleFrom(peerId, s.slug, undefined, { haveSlug: localSlug });
    if (bundle?.error) throw new Error(bundle.error);
    // A candidate is the peer's master too (#20/5 part 1), whatever an older engine advertised.
    const theirMaster = localSlug !== 'engine' && (bundle?.refs || []).find((x) => x?.ref === 'refs/heads/master')?.sha;
    if (theirMaster && /^[0-9a-f]{40,64}$/.test(theirMaster)) bundle.head = theirMaster;
    const r = await _execWorker('scraper:fetch-peer-branch', { localSlug, bundle, remoteName, peerId });
    if (r?.error) throw new Error(r.error);
    // DEFAULT TRUSTED SIGNERS APPLY BY THEMSELVES (the maintainer 11-13, plan 13.6 e2): when every commit the update brings is
    // signed by a key in the shipped signers/allowed_signers and it continues what is installed (a fast-forward), it is
    // merged without asking. Anything else (unsigned, unknown key, bad signature, diverged, older, unrelated) waits on
    // the Apps page for the user.
    let card = null;
    try { card = await _execWorker('scraper:update-card', { slug: localSlug, ref: r.ref }); } catch {}
    if (card && !card.error && card.allTrustedSigned && card.relation === 'continuation' && localSlug !== 'engine') {
      const m = await _execWorker('scraper:merge', { slug: localSlug, bundle: { scraperId: card.scraperId, head: card.head, objects: [], refs: [] }, peerId, peerLabel: remoteName, message: null, branch: 'refs/heads/master' });
      persistP2p('info', `update from ${peerLabel(peerId)} APPLIED (all ${card.commits.length} commit(s) signed by trusted signers: ${[...new Set(card.commits.map((c) => c.signer))].join(', ')}): '${localSlug}' ${m?.status} -> ${String(card.head).slice(0, 8)}`);
      await refreshInstalledSlugs(); await refreshAndBroadcast(); broadcastState();
      return;
    }
    persistP2p('info', `update candidate (untrusted, NOT applied): '${localSlug}'@${String(s.head).slice(0, 8)} from ${peerLabel(peerId)} -> ${r.ref} (${r.objImported} new objects)${card?.allTrustedSigned ? ' [trusted-signed but ' + card.relation + ': needs the user]' : ''}`);
    broadcastState();
  } catch (e) {
    logMsg(`untrusted update '${s.slug}' from ${peerLabel(peerId)} not fetched: ${e.message}`);
  }
}

// Most-specific-wins: exact (peer,slug) beats (peer,'*') beats off.
function shouldAutoPull(peerId, slug) {
  if (!appInConsumerScope(slug)) return false;   // a scoped consumer takes no other app, from any peer
  let exact = null, wide = null;
  for (const row of _autoPull.rows) {
    if (!autoPullRowMatchesPeer(row, peerId)) continue;
    if (row.slug === slug) exact = row;
    else if (row.slug === '*') wide = row;
  }
  const m = exact || wide;
  if (m) return !!m.enabled;            // an explicit row (incl. a disabling one) wins
  if (isTrustGroupPeer(peerId)) return true;   // else: holding a shared trust secret = peer-wide trust
  return !!zipCodeInFrom(peerId, slug);  // a consumer zip's parent, for the zip's apps (#37); never a child
}

// Has the user/bootstrap explicitly DENIED this app from this peer (an exact (peer, slug) row with
// enabled=0)? A scoped consumer zip writes these for every producer app outside its scope.
function isDeniedForPeer(peerId, slug) {
  for (const row of _autoPull.rows) if (autoPullRowMatchesPeer(row, peerId) && row.slug === slug) return !row.enabled;
  return false;
}

// Is the peer trusted PEER-WIDE (slug='*' enabled)? → a NEW app it advertises should be
// auto-installed (not just merged-if-present). A per-app row alone doesn't grant this.
function isPeerWideWhitelisted(peerId) {
  for (const row of _autoPull.rows) if (autoPullRowMatchesPeer(row, peerId) && row.slug === '*') return !!row.enabled;
  return isTrustGroupPeer(peerId);       // a shared-trust-secret holder is peer-wide trusted
}

// Is this peer the one a bootstrap (or the user) named explicitly as peer-wide (an enabled (peer, '*') auto-pull row)?
// Unlike isPeerWideWhitelisted, holding a shared trust secret alone does not count: every fresh consumer in the trust
// group holds it too.
function isBootstrapProducer(peerId) {
  for (const row of _autoPull.rows) if (autoPullRowMatchesPeer(row, peerId) && row.slug === '*') return !!row.enabled;
  return false;
}

// Is the ONE-TIME bootstrap auto-enable window open? Set by applyBootstrapConfig on a fresh
// instance provisioned from its full-trust producer; the ONLY condition under which P2P may
// auto-enable an app. Any other peer sync into an established instance must NEVER auto-enable —
// enabling is a local-user action. Cleared by clearBootstrapPending() after the first bootstrap sync.
async function bootstrapPending() {
  try {
    const r = await _queryWorker(`SELECT value FROM _meta WHERE key='p2p_bootstrap_pending'`, []);
    return r?.rows?.[0]?.value === '1';
  } catch { return false; }
}
async function clearBootstrapPending() {
  try {
    await _execWorker('db:exec', { sql: `DELETE FROM _meta WHERE key='p2p_bootstrap_pending'`, params: [] });
    logMsg('bootstrap auto-enable window CLOSED (first bootstrap sync done — no further auto-enable)');
  } catch {}
}

// On a whitelisted peer's catalog: for each advertised app whose head moved, pull+merge.
async function maybeAutoPullMerge(peerId, catalog) {
  const scrapers = catalog?.scrapers || [];
  for (const s of scrapers) {
    if (!s?.slug || !s.head) continue;
    // The ENGINE repo is NEVER installed/enabled/merged as an APP (no app schema/prefix; MV3 can't
    // hot-run it). BUT a peer-wide-trusted peer's engine SHOULD be PULLED into our DB store so we
    // hold its git objects + built dist — that's what makes buildless engine self-update possible
    // (scraper:package-consumer-zip sources dist from the store) and lets host-side engine-autoupdate
    // see a newer db_head. So: request the engine bundle when a trusted peer advertises a HEAD we
    // don't have yet, then STOP (no merge/enable — the receive handler stores it disabled and Part B's
    // importBundle advances engine installed_sha). Without this, a consumer never receives the engine
    // at all (its scraper table has no engine row), so it can neither self-update nor re-advertise it.
    if (s.isEngine || s.slug === 'engine') {
      if (isPeerWideWhitelisted(peerId) || zipCodeInFrom(peerId, 'engine')) {
        let engHead = null;
        try { const r = await _queryWorker(`SELECT installed_sha FROM scraper WHERE id='engine'`, []); engHead = r?.rows?.[0]?.installed_sha || null; } catch {}
        const ekey = `${peerId}:engine`;
        if (engHead !== s.head && _pulledHeads.get(ekey) !== s.head) {
          _pulledHeads.set(ekey, s.head);
          logMsg(`auto-pull engine repo @${String(s.head).slice(0, 8)} from ${peerLabel(peerId)} (store only — not enabled as an app)`);
          try { if (_requestScraperRepo) _requestScraperRepo(peerId, 'engine'); }
          catch (e) { logMsg(`engine-pull request failed: ${e.message}`); _pulledHeads.delete(ekey); }
        }
      }
      continue;
    }
    if (!shouldAutoPull(peerId, s.slug)) { await maybeFetchUntrustedUpdate(peerId, s); continue; }
    const key = `${peerId}:${s.slug}`;
    if (_pulledHeads.get(key) === s.head) continue;     // already acted on this head
    // Do we have a local install of the same repo?
    const localSlug = await findLocalSlugForScraperId(s.scraperId) || (_installedSlugs.has(s.slug) ? s.slug : null);
    if (!localSlug) {
      // NEW app we don't have. If the peer is whitelisted PEER-WIDE, auto-install it
      // (clone → then AUTO-ENABLE in the import handler, since peer-wide is the "anything
      // from this peer" trust grant). A per-app-only whitelist for an app we lack does
      // nothing (you can't pre-trust a specific app you've never seen).
      if (isPeerWideWhitelisted(peerId)) {
        _pulledHeads.set(key, s.head);
        logMsg(`auto-install (peer-wide): new app '${s.slug}'@${String(s.head).slice(0,8)} from ${peerLabel(peerId)} — cloning STORE-ONLY (NOT enabled; enabling is a local user action)`);
        try { if (_requestScraperRepo) _requestScraperRepo(peerId, s.slug); }
        catch (e) { logMsg(`auto-install '${s.slug}' failed: ${e.message}`); _pulledHeads.delete(key); }
      }
      continue;
    }
    // localHead is OUR MASTER (#20/5 part 3): the peer's master is compared with and merged into our master, not into what
    // is installed (a host iterating on dev). A store without a master falls back to the installed sha.
    let localHead = null, localEnabled = null, localUserDisabled = null;
    try {
      const r = await _queryWorker(`SELECT s.installed_sha, s.enabled, s.user_disabled,
          (SELECT g.sha FROM scraper_git_ref g WHERE g.scraper_id = COALESCE(s.scraper_id, s.id) AND g.ref = 'refs/heads/master') AS master
        FROM scraper s WHERE s.id=$1`, [localSlug]);
      const row = r?.rows?.[0];
      localHead = (/^[0-9a-f]{40,64}$/.test(row?.master || '') ? row.master : row?.installed_sha) || null;
      localEnabled = row?.enabled; localUserDisabled = row?.user_disabled;
    } catch {}
    // Installed-but-DISABLED → auto-enable ONLY during the one-time fresh-instance bootstrap window
    // (p2p_bootstrap_pending=1). This is the fresh-DB self-heal for a trusted producer's apps. It is
    // NOT a general "re-enable disabled apps" path — doing that on an established instance is exactly
    // the bug that re-enabled yad2 every catalog cycle. Outside bootstrap: leave it disabled, always.
    // user_disabled=1 blocks it even during bootstrap.
    if (!localEnabled && !localUserDisabled && isPeerWideWhitelisted(peerId) && (await bootstrapPending())) {
      try {
        logMsg(`bootstrap auto-enable: installed-but-disabled '${localSlug}' (fresh-instance provisioning) — instantiate + collect`);
        await _execWorker('scraper:enable', { slug: localSlug });
        await refreshInstalledSlugs(); await syncDataRooms(); await refreshAndBroadcast(); broadcastState();
      } catch (e) { logMsg(`bootstrap auto-enable '${localSlug}' failed: ${e.message}`); }
    }
    if (localHead === s.head) {
      _pulledHeads.set(key, s.head);
      // EQUAL HEADS CAN STILL HIDE A HOLE (board #381, 2026-10-19): a merge whose peer parent never arrived (the
      // pre-c635e2e merge bug) leaves our head pointing at commits we lack, and equal heads never fetch a bundle, so it
      // stayed broken ('git fetch p2p://local/<slug>': did not send all necessary objects). Once per head per session,
      // check the commit closure; if anything is missing, pull this peer's bundle — the no-op merge backfills it.
      try {
        const mc = await _execWorker('scraper:missing-commits', { slug: localSlug });
        if (mc?.missing?.length) {
          persistP2p('warn', `app '${localSlug}' head ${String(s.head).slice(0, 8)} is missing ${mc.missing.length} commit(s) (e.g. ${mc.missing[0].slice(0, 8)}) — fetching ${peerLabel(peerId)}'s bundle to backfill`);
          const bundle = await requestBundleFrom(peerId, s.slug, undefined, { haveSlug: localSlug });
          const r = await _execWorker('scraper:merge', { slug: localSlug, bundle, peerId, peerLabel: peerLabel(peerId), auto: true, branch: 'refs/heads/master' });
          logMsg(`backfill '${localSlug}' from ${peerLabel(peerId)}: ${r?.status} (${r?.backfilled || 0} object(s) stored)`);
        }
      } catch (e) { logMsg(`closure check '${localSlug}' failed: ${e.message}`); }
      continue;
    }
    // WE ARE AHEAD: the peer's head is already in our history (review #131). Nothing to fetch.
    try {
      if ((await _execWorker('scraper:head-contains', { slug: localSlug, sha: s.head }))?.contains) {
        _pulledHeads.set(key, s.head);
        logMsg(`auto-pull '${localSlug}' from ${peerLabel(peerId)}: its head ${String(s.head).slice(0, 8)} is already in ours — nothing to fetch`);
        continue;
      }
    } catch {}
    _pulledHeads.set(key, s.head);
    try {
      const bundle = await requestBundleFrom(peerId, s.slug, undefined, { haveSlug: localSlug });
      // ONLY THE PEER'S MASTER IS MERGED (board #20/5 part 1). A peer on this engine advertises its master, but one on an
      // older engine still advertises (and its bundle's head is) whatever it has installed, e.g. app-dev auto-commits.
      // The bundle carries the peer's refs, so merge its refs/heads/master; a store without one is not pulled.
      const theirMaster = (bundle?.refs || []).find((x) => x?.ref === 'refs/heads/master')?.sha;
      if (!/^[0-9a-f]{40,64}$/.test(theirMaster || '')) {
        persistP2p('warn', `auto-pull '${localSlug}' from ${peerLabel(peerId)}: the peer's store has no refs/heads/master — not merged (only a peer's master is pulled, #20/5)`);
        continue;
      }
      if (theirMaster !== bundle.head) logMsg(`auto-pull '${localSlug}' from ${peerLabel(peerId)}: peer advertised ${String(bundle.head).slice(0, 8)}, merging its master ${theirMaster.slice(0, 8)} instead`);
      bundle.head = theirMaster;
      if (theirMaster === localHead) continue;
      const r = await _execWorker('scraper:merge', { slug: localSlug, bundle, peerId, peerLabel: peerLabel(peerId), auto: true, branch: 'refs/heads/master' });
      if (r.status === 'conflicts') {
        logMsg(`auto-pull '${localSlug}' from ${peerLabel(peerId)}: DIVERGED with ${r.conflicts.length} conflict(s) — halting, manual merge needed`);
      } else if (r.status === 'refused') {
        logMsg(`auto-pull '${localSlug}' from ${peerLabel(peerId)}: refused (${r.reason})`);
      } else {
        logMsg(`auto-pull '${localSlug}' from ${peerLabel(peerId)}: ${r.status}${r.relation?' ('+r.relation+')':''}${r.head?' → '+String(r.head).slice(0,8):''}${r.status!=='noop'?' (re-instantiated if enabled)':''}`);
        // SELF-HEAL the whitelist across peer_id rotation: a row may have matched by
        // peer_label (its stored peer_id is a now-dead incarnation of this peer). Rewrite
        // peer_id to the LIVE id (and refresh peer_label) so future exact-id matches work
        // and the row points at the current peer. Match the row by current id OR label.
        const dn = peerDisplayName(peerId) || peerLabel(peerId) || null;
        // Two rows can match one peer: the label-keyed 'label:<name>' row (re-asserted every cycle by the dev tool
        // p2p-trust-sync) and an id-keyed row of the same label. Rewriting BOTH to the live id broke UNIQUE(peer_id, slug),
        // so the whole UPDATE failed and nothing was recorded (dev-a 11-24: 6 errors). Label-keyed rows keep their
        // peer_id (the label IS their key) and only get the pull stamp; id-keyed rows move to the live id with OR IGNORE,
        // so a row that would collide with one already on the live id is left as it is instead of failing the statement.
        await _queryWorker(
          `UPDATE p2p_auto_pull SET last_pull=CURRENT_TIMESTAMP, last_head=?, peer_label=COALESCE(?, peer_label)
             WHERE peer_id LIKE 'label:%' AND peer_label IS NOT NULL AND peer_label=? AND (slug=? OR slug='*')`,
          [s.head, dn, dn, s.slug]);   // ? in text order: the worker binds by order of appearance, so $1/$3/$4 would bind peerId into $3
        await _queryWorker(
          `UPDATE OR IGNORE p2p_auto_pull SET last_pull=CURRENT_TIMESTAMP, last_head=$1, peer_id=$2, peer_label=COALESCE($3, peer_label)
             WHERE peer_id NOT LIKE 'label:%' AND (peer_id=$2 OR (peer_label IS NOT NULL AND peer_label=$3)) AND (slug=$4 OR slug='*')`,
          [s.head, peerId, dn, s.slug]);
        await loadAutoPullConfig();
        await refreshInstalledSlugs(); await syncDataRooms(); await refreshAndBroadcast(); broadcastState();
      }
    } catch (e) {
      logMsg(`auto-pull '${s.slug}' from ${peerLabel(peerId)} failed: ${e.message}`);
      _pulledHeads.delete(key);   // allow retry on next catalog/sweep
    }
  }
  // BOOTSTRAP is one-time: once we've processed a peer-wide-trusted producer's full catalog (which is
  // what a fresh instance provisions from), CLOSE the auto-enable window so no later peer sync can
  // ever auto-enable an app. Only clears if it was open AND this was a bootstrap-eligible peer.
  // Close it only once every app of this producer that we may pull is installed AND enabled here: the
  // first catalog only REQUESTS new apps, and their bundles land seconds later. Closing on that first
  // catalog (as this did) left a fresh consumer with its producer's apps stored but never enabled.
  // ONLY THE BOOTSTRAP'S OWN PRODUCER closes it (#37/3, 2026-11-16): the bootstrap writes an explicit (producer, '*')
  // auto-pull row; a trust-group peer without one is trusted but is not the producer. Before this, ANY peer-wide-trusted
  // peer closed the window, and a peer advertising no in-scope app has nothing missing: on the #37/2 run a second fresh
  // consumer (0 apps) closed both consumers' windows within a second of joining, so the producer's facebook landed
  // disabled and was never auto-enabled.
  if (isBootstrapProducer(peerId) && (await bootstrapPending())) {
    const want = scrapers.filter(s => s?.slug && !s.isEngine && s.slug !== 'engine' && shouldAutoPull(peerId, s.slug)).map(s => s.slug);
    let missing = want;
    if (want.length) {
      try {
        const r = await _queryWorker(`SELECT id FROM scraper WHERE (enabled = 1 OR user_disabled = 1) AND id IN (${want.map(() => '?').join(',')})`, want);
        const ok = new Set((r?.rows || []).map(x => x.id));
        missing = want.filter(x => !ok.has(x));
      } catch { /* keep the window open; retried on the next catalog */ }
    }
    if (!missing.length) await clearBootstrapPending();
  }
}

// ---- Auto-download config persistence ----

async function loadAutoDownloadConfig() {
  try {
    const result = await _queryWorker(
      `SELECT value FROM _meta WHERE key = 'p2p_auto_download'`, []
    );
    if (result?.rows?.[0]?.value) {
      const parsed = JSON.parse(result.rows[0].value);
      autoDownloadConfig = parsed;
    }
  } catch {}
}

async function saveAutoDownloadConfig() {
  try {
    const json = JSON.stringify(autoDownloadConfig);
    await _queryWorker(
      `INSERT INTO _meta (key, value) VALUES ('p2p_auto_download', $1)
       ON CONFLICT (key) DO UPDATE SET value = $1`,
      [json]
    );
  } catch (err) {
    logMsg(`saveAutoDownloadConfig failed: ${err.message}`);
  }
}

// SQLite datetime('now') text ("2026-10-09 13:59:27") is UTC with NO zone marker; new Date() reads that as
// LOCAL time, so on an IDT host every seed looked 3 h older than it was and EVERY restart re-cut EVERY seed
// (2026-10-09: seeds cut 13:59 judged stale at 14:25 against a 2 h interval). Parse it as UTC.
function dbUtcMs(ts) {
  const t = String(ts || '');
  return new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(t) ? t : t.replace(' ', 'T') + 'Z').getTime();
}

// PROPORTIONAL RE-CUT (2026-10-16). A flat minRows (200) re-cut the 2M-row yad2 recs seed every 2 h on ~2% growth:
// each re-cut streams the whole table and writes ~8 GB. Re-cut only when the table grew by >= 5% of the seed
// (and >= minRows): small tables still refresh every interval, big ones every several hours.
const RESEED_GROWTH_FRACTION = 0.05;
// AGE CAP (2026-10-30, board #1179): the 5% rule alone froze dev-a's FB timeline seed for 29 h. The restore took
// the table to 207k rows, so a re-cut needed 10.4k new rows while it grows ~4k/day: flights' account-a posts never
// reached dev-b. A seed whose re-cut is cheap (table's data seed < RESEED_CHEAP_BYTES) re-cuts on minRows growth once
// it is RESEED_MAX_STALE_MS old; only the multi-GB tables keep the proportional rule.
const RESEED_MAX_STALE_MS = 6 * 60 * 60 * 1000;
const RESEED_CHEAP_BYTES = 1e9;
// BIG TABLES TOO, ONCE A DAY (2026-10-30, board #1182): with only the cheap cap, dev-b's ig_post_likers seed (1.4 GB,
// 36.9M rows after the 10-23 growth) needed 1.84M new rows to re-cut while it grows ~150k/day: 1M likers sat unoffered
// for 7 days, and fb_comments (1.4 GB) for 10. A day-old seed of any size re-cuts on minRows growth: one table stream a day.
const RESEED_MAX_STALE_BIG_MS = 24 * 60 * 60 * 1000;
// FOLD BY SIZE WHILE A DELTA PAIR IS LIVE (#20, 2026-11-28). The age caps exist because rows past the whole seed were in
// no seed. Since #20/6 the legacy delta pair carries them, so with a live one the whole seed re-cuts when the delta
// reaches deltaFoldRows, not every 6 h / 24 h by age (dev-b re-cut riding, motorcycles, scooters, ... ~4x a day).
// A delta that stopped re-cutting gives the age caps back (deltaCarriesNewRows).
function legacyDeltaCarries(tableSeeds, maxRowid) {
  const live = (tableSeeds || []).filter((s) => !s.retired_at);
  const ds = live.filter((s) => isLegacyDelta(s, live));
  const di = ds.find((s) => s.flavor === 'ids'), dd = ds.find((s) => s.flavor === 'data');
  if (!di || !dd || Number(di.max_rowid) !== Number(dd.max_rowid)) return false;
  return deltaCarriesNewRows(dd.max_rowid, Math.max(dbUtcMs(di.created_at) || 0, dbUtcMs(dd.created_at) || 0), maxRowid, Date.now());
}
function reseedDue(seed, newRows, dataBytes = Infinity, tableSeeds = [], maxRowid = 0) {
  const minRows = autoReseedConfig.minRows;
  if (newRows >= Math.max(minRows, Math.ceil((Number(seed.row_count) || 0) * RESEED_GROWTH_FRACTION))) return true;
  const ageMs = Date.now() - dbUtcMs(seed.created_at);
  if (legacyDeltaCarries(tableSeeds, maxRowid)) return newRows >= deltaFoldRows(newRows, ageMs, seed.row_count, { minRows });
  const cap = Number(dataBytes) < RESEED_CHEAP_BYTES ? RESEED_MAX_STALE_MS : RESEED_MAX_STALE_BIG_MS;
  return ageMs >= cap && newRows >= minRows;
}

// ---- CHUNKED ROWID-RANGE SEEDS (docs/P2P-RANGE-SEEDS.md, board task #12) ----
// A big table is split into rowid ranges: closed ranges are built once and never rebuilt; only the open tail re-cuts,
// on its own growth. The pure planner (src/shared/seed-ranges.js) decides; this executes it through the worker.
async function metaValue(key) {
  try { const r = await _queryWorker('SELECT value FROM _meta WHERE key = ?', [key]); return r?.rows?.[0]?.value ?? null; }
  catch { return null; }
}
async function rangePlannerCfg() {
  const v = await metaValue('p2p_range_chunk_min_bytes');   // tuning knob (e2e sets it tiny), never an on/off switch
  // splitFactor 1.5 (2026-11-02, #12): adopted [1..N] monoliths are re-cut into range_rows-sized closed ranges, so a
  // downloader's first analyze is <= ~2M ids, not the 11M full-table compare that timed out on dev-b.
  return v != null && Number(v) > 0 ? { chunkMinBytes: Number(v), splitFactor: 1.5 } : { splitFactor: 1.5 };
}
// R3 DISK GUARD. A shipped extension cannot read host free disk; Chrome's quota headroom (quota - usage) is the
// in-extension proxy. On a disk shared with other tenants the dev df monitors remain the real backstop.
async function storageHeadroom() {
  try { const e = await navigator.storage.estimate(); return Math.max(0, (e.quota || 0) - (e.usage || 0)); } catch { return null; }
}
// DOWNLOAD DISK GUARD (2026-10-21). dev-a at 4% free was pulling a 29 GB and a 41 GB yad2 seed; a full disk evicts
// OPFS (= DB wipe). Chrome reports headroom (quota - usage) CAPPED at 10 GiB (measured: 10.737 GB at both 37 and 43 GB
// free), so it cannot say whether a big seed fits — only when space is genuinely low. So the guard keeps a floor of
// headroom free: below it no download starts and a running one stops (pieces kept, resumable) and resumes once the
// headroom is back. 'done' moves pieces into the staging file chunk by chunk, so a download needs only its remaining
// bytes. Logged loudly; the floor is a tuning knob, never an off switch.
let _dlHeadroom = null, _dlHeadroomAt = 0;
async function refreshDlHeadroom() {
  if (Date.now() - _dlHeadroomAt < 30_000) return _dlHeadroom;
  _dlHeadroomAt = Date.now();
  _dlHeadroom = await storageHeadroom();
  return _dlHeadroom;
}
const DL_FLOOR_DEFAULT = 3e9;   // the maintainer 2026-10-28: below 3 GB, P2P pauses. Setting: _meta p2p_dl_min_headroom_bytes
let _dlFloor = DL_FLOOR_DEFAULT;
async function refreshDlFloor() {
  const v = await metaValue('p2p_dl_min_headroom_bytes');
  _dlFloor = v != null && Number(v) >= 0 ? Number(v) : DL_FLOOR_DEFAULT;
}
const _dlGuardMsg = new Map();   // table:flavor -> when its refusal was last persisted (headroom moves: once an hour)
function dlGuardRefuse(tf, msg) {
  if (Date.now() - (_dlGuardMsg.get(tf) || 0) < 3600_000) return;
  _dlGuardMsg.set(tf, Date.now());
  persistP2p('warn', msg);
}
const _rangeGuardMsg = new Map();   // table → last refusal (logged once per distinct message)

// WHO IS PULLING A SEED (#20, 2026-11-30). The tail/delta planners defer a re-cut while a peer is downloading the seed.
// That used to be "the torrent has any wire": on 11-28 ig_search_posts delta #10846 was held 2 h (16:33 -> 18:36Z, the
// deltaMaxBusyDeferMs cap) by a wire that was not a download — the peer had pulled it in 16 s and destroyed its torrent, and
// no other peer had IG tables. A wire is a download only while the peer is interested AND still lacks a piece; a peer
// that holds every piece (seeding back, HaveAll) or never asked for anything does not freeze the cut.
function wireIsPulling(wire, torrent) {
  if (!wire || !wire.peerInterested) return false;
  const n = torrent?.pieces?.length || 0;
  const pp = wire.peerPieces;
  if (!n || typeof pp?.get !== 'function') return true;   // unknown piece map: keep the old, safe answer
  for (let i = 0; i < n; i++) if (!pp.get(i)) return true;
  return false;
}
function seedPullers(seedId) {
  const t = activeTorrents.get(seedId)?.torrent;
  return (t?.wires || []).filter((w) => wireIsPulling(w, t)).map((w) => String(w.peerId || '?').slice(-8));
}
function busySeeds(tableSeeds) {
  const m = new Map();
  for (const s of tableSeeds) { const p = seedPullers(s.id); if (p.length) m.set(s.id, p); }
  return m;
}
// A deferral is persisted once per distinct (note, pullers), so which peer held a cut back is readable afterwards.
const _deferMsg = new Map();   // table → last persisted deferral line
function logPlanNotes(kind, table, notes, busy) {
  const deferred = [];
  for (const n of notes || []) {
    if (!/deferred: a peer is downloading/.test(n)) { logMsg(`${kind} ${shortTable(table)}: ${n}`); continue; }
    const id = Number((n.match(/#(\d+)/) || [])[1]);
    const ids = [...busy.keys()].filter((k) => k === id || Math.abs(k - id) === 1);   // the ids/data pair
    const peers = [...new Set(ids.flatMap((k) => busy.get(k) || []))];
    deferred.push(`${n} (pulling: ${peers.join(', ') || '?'})`);
  }
  const msg = deferred.length ? `${kind} ${shortTable(table)}: ${deferred.join('; ')}` : null;
  if (msg && _deferMsg.get(table) !== msg) persistP2p('info', msg);
  if (msg) _deferMsg.set(table, msg); else _deferMsg.delete(table);
}
// A legacy table's delta pair (#20/6) is open range seeds, but it does not make the table chunked.
const isTableChunkedOrEligible = (seeds, chunkMinBytes) =>
  seeds.some((s) => s.range_lo != null && !isLegacyDelta(s, seeds))
  || seeds.some((s) => s.flavor === 'data' && s.range_lo == null && !s.time_from && !s.time_to && Number(s.byte_size) >= chunkMinBytes);

// UN-CHUNK (2026-10-19 interim): while chunking is off (chunkMinBytes not finite), a table that was already adopted
// goes back to the legacy single-seed path — its closed range #1 is the old full seed (same id, cache, infohash), so it
// is simply re-labelled whole-table and re-activated; tails and any other range seeds are retired. No rebuild.
async function unchunkTable(table, tableSeeds) {
  const ranged = tableSeeds.filter((s) => s.range_lo != null && !s.retired_at);
  const keep = ranged.filter((s) => Number(s.range_lo) === 1 && Number(s.range_closed) === 1);
  for (const s of ranged) {
    if (keep.includes(s)) continue;
    if (activeTorrents.has(s.id)) deactivateSeed(s.id);
    await _execWorker('snap:seed-retire', { seedId: s.id });
    seedCacheDropSeed(s.id).catch(() => {});
  }
  const ids = [];
  for (const s of keep) {
    await _queryWorker('UPDATE p2p_seeds SET range_lo = NULL, range_closed = 0 WHERE id = ?', [s.id]);
    ids.push(s.id);
  }
  logMsg(`range ${shortTable(table)}: UN-CHUNKED (chunking off until CL-5..9) — #${ids.join(', #') || 'none'} serve as whole-table seeds again, ${ranged.length - keep.length} range seed(s) retired`);
  try { const lr = await _execWorker('snap:seed-list', {}); if (Array.isArray(lr?.seeds)) syncClosedRanges(lr.seeds); } catch {}
  return ids;
}

// Returns null for a table that stays on the legacy single-seed path; else { hot: open-tail ids to serve, created }.
async function reconcileTableRanges(table, tableSeeds) {
  const _cfg = await rangePlannerCfg();
  if (!(Number.isFinite(_cfg.chunkMinBytes ?? Infinity)) && tableSeeds.some((s) => s.range_lo != null && !s.retired_at)) {
    const ids = await unchunkTable(table, tableSeeds);
    if (discRoom) for (const id of ids) { try { await activateSeed(id); } catch (e) { logMsg(`un-chunk: activate #${id} failed — ${e.message}`); } }
    return null;   // legacy from here on
  }
  const mx = Number((await _queryWorker(`SELECT MAX(rowid) AS m FROM "${table}"`, []))?.rows?.[0]?.m || 0);
  const rrRaw = await metaValue(`p2p_range_rows:${table}`);
  const busy = busySeeds(tableSeeds);
  const plan = planTableRanges({
    maxRowid: mx, rangeRows: rrRaw != null ? Number(rrRaw) : null, nowMs: Date.now(),
    live: tableSeeds.map((s) => ({ ...s, created_ms: dbUtcMs(s.created_at) })),
    activating: new Set(_activating.keys()), cfg: await rangePlannerCfg(),
    busy: new Set(busy.keys()),
  });
  if (plan.mode === 'legacy') return null;
  const hotOf = (list) => list.filter((s) => s.range_lo != null && Number(s.range_closed) !== 1 && !s.retired_at).map((s) => s.id);
  const actions = plan.actions || [];
  if (!actions.length) return { hot: hotOf(tableSeeds), created: [] };

  // Only a TAIL is built now; a closed range is a row in p2p_seeds until a peer asks for it (CL-9), and the warm path
  // runs its own disk guard then. Counting closed creates here blocked the 11-02 splits of big adopted ranges.
  const builds = actions.filter((a) => a.op === 'create' && !a.closed);
  if (builds.length) {
    const d = tableSeeds.find((s) => s.flavor === 'data' && Number(s.byte_size) > 0 && Number(s.row_count) > 0);
    const perRow = d ? Number(d.byte_size) / Number(d.row_count) : 1000;
    const est = builds.reduce((n, a) => n + (a.hi - a.lo + 1) * (a.flavor === 'ids' ? perRow * 0.05 : perRow), 0);
    const floorRaw = await metaValue('p2p_range_min_headroom_bytes');
    const floor = floorRaw != null ? Number(floorRaw) : 10e9;
    const head = await storageHeadroom();
    if (head != null && head < Math.max(3 * est, floor)) {
      const msg = `RANGE GUARD: ${shortTable(table)} — NOT building ${builds.length} range seed(s) (~${(est / 1e9).toFixed(1)} GB): `
        + `storage headroom ${(head / 1e9).toFixed(1)} GB < ${(Math.max(3 * est, floor) / 1e9).toFixed(1)} GB. Free disk; the plan re-runs every tick.`;
      if (_rangeGuardMsg.get(table) !== msg) { logMsg(msg); _rangeGuardMsg.set(table, msg); }
      return { hot: hotOf(tableSeeds), created: [] };
    }
    _rangeGuardMsg.delete(table);
  }
  if (plan.rangeRows && String(plan.rangeRows) !== String(rrRaw)) {
    await _queryWorker('INSERT INTO _meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      [`p2p_range_rows:${table}`, String(plan.rangeRows)]);
  }
  logPlanNotes('range', table, plan.notes, busy);
  const created = [];
  let heavy = false;   // anything but delta cuts (#20): tails, closed ranges. The tick does one heavy table at a time.
  for (const a of actions) {
    try {
      if (a.op === 'retire') {
        if (activeTorrents.has(a.seedId)) deactivateSeed(a.seedId);
        await _execWorker('snap:seed-retire', { seedId: a.seedId });
        seedCacheDropSeed(a.seedId).catch(() => {});
        logMsg(`range ${shortTable(table)}: retired #${a.seedId} (${a.why})`);
      } else if (a.op === 'adopt' || a.op === 'close') {
        const ids = a.op === 'adopt' ? [a.seedId] : a.seedIds;
        for (const id of ids) {
          await _execWorker('snap:seed-set-range', { seedId: id, rangeLo: a.op === 'adopt' ? a.lo : null, closed: true });
          if (activeTorrents.has(id)) deactivateSeed(id);   // closed ranges are COLD: served on demand (CL-9), cache kept
        }
        logMsg(`range ${shortTable(table)}: ${a.op === 'adopt' ? 'adopted' : 'closed'} [${a.lo}..${a.hi}] (#${ids.join(', #')}) — no rebuild`);
      } else if (a.op === 'create') {
        const r = await _execWorker('snap:seed-create', { table, flavor: a.flavor, rangeLo: a.lo, rangeHi: a.hi, closed: !!a.closed });
        if (r?.error) { logMsg(`range ${shortTable(table)}: create ${a.flavor} [${a.lo}..${a.hi}] failed — ${r.error}`); continue; }
        created.push(r.id);
        if (!a.delta) heavy = true;
        // #20 ask 3: every delta cut is persisted with its rows; the build's 'seed stream stats' line adds query ms + bytes.
        if (a.delta) persistP2p('info', `range ${shortTable(table)}: created delta ${a.flavor} #${r.id} [${a.lo}..${a.hi}] (${(a.hi - a.lo + 1).toLocaleString()} rows)`);
        else logMsg(`range ${shortTable(table)}: created ${a.closed ? 'closed' : 'tail'} ${a.flavor} #${r.id} [${a.lo}..${a.hi}]`);
      } else if (a.op === 'reset') {
        logMsg(`RANGE RESET ${shortTable(table)}: ${a.why} — every range seed retired, ranges re-planned from scratch`);
        await _queryWorker('DELETE FROM _meta WHERE key = ?', [`p2p_range_rows:${table}`]);
      }
    } catch (e) { logMsg(`range ${shortTable(table)}: ${a.op} failed — ${e.message}`); }
  }
  kickAnnounce(`range plan ${shortTable(table)}`);
  const after = await _execWorker('snap:seed-list', {});
  if (Array.isArray(after?.seeds)) syncClosedRanges(after.seeds);
  const list = (Array.isArray(after?.seeds) ? after.seeds : []).filter((s) => s.table_name === table);
  return { hot: hotOf(list), created, heavy };
}

// DELTA PAIR FOR A LEGACY (unchunked) TABLE (#20/6): small tables only travelled as whole-table re-seeds every ~6 h,
// so their new rows missed #20's 1 h target. planLegacyDelta (pure) cuts an open ids+data pair over the rows past the
// whole seeds; it is served hot and advertised only in rangeSeeds[] (delta: true), like a chunked table's delta.
// Returns the created seed ids (activated here).
async function reconcileLegacyDelta(table, tableSeeds) {
  const mx = Number((await _queryWorker(`SELECT MAX(rowid) AS m FROM "${table}"`, []))?.rows?.[0]?.m || 0);
  const busy = busySeeds(tableSeeds);
  const plan = planLegacyDelta({
    maxRowid: mx, nowMs: Date.now(), cfg: await rangePlannerCfg(),
    live: tableSeeds.map((s) => ({ ...s, created_ms: dbUtcMs(s.created_at) })),
    activating: new Set(_activating.keys()),
    busy: new Set(busy.keys()),
  });
  logPlanNotes('delta', table, plan.notes, busy);
  if (!plan.actions.length) return [];
  const created = [];
  for (const a of plan.actions) {
    try {
      if (a.op === 'retire') {
        if (activeTorrents.has(a.seedId)) deactivateSeed(a.seedId);
        await _execWorker('snap:seed-retire', { seedId: a.seedId });
        seedCacheDropSeed(a.seedId).catch(() => {});
        logMsg(`delta ${shortTable(table)}: retired #${a.seedId} (${a.why})`);
      } else if (a.op === 'create') {
        const r = await _execWorker('snap:seed-create', { table, flavor: a.flavor, rangeLo: a.lo, rangeHi: a.hi, closed: false });
        if (r?.error) { logMsg(`delta ${shortTable(table)}: create ${a.flavor} [${a.lo}..${a.hi}] failed — ${r.error}`); continue; }
        created.push(r.id);
        persistP2p('info', `delta ${shortTable(table)}: created legacy delta ${a.flavor} #${r.id} [${a.lo}..${a.hi}] (${(a.hi - a.lo + 1).toLocaleString()} rows)`);
      }
    } catch (e) { logMsg(`delta ${shortTable(table)}: ${a.op} failed — ${e.message}`); }
  }
  const after = await _execWorker('snap:seed-list', {});
  if (Array.isArray(after?.seeds)) syncClosedRanges(after.seeds);
  if (discRoom) for (const id of created) {
    try { await activateSeed(id); } catch (e) { logMsg(`delta: activate #${id} failed — ${e.message}`); }
  }
  kickAnnounce(`legacy delta ${shortTable(table)}`);
  return created;
}

// ONE SEED-PLANNING PASS AT A TIME (2026-11-20, dev-b #3249). autoReseedCheck (5-min timer) and autoCreateSeeds
// (boot, and after EVERY ingest that inserted rows) both run the range planner over the same seed list. Overlapping,
// each saw the same stale state and cut the same pair: dev-a's fb_marketplace_listings got duplicate ids+data pairs
// 4-20 s apart at 04:59, 11:29, 15:00 and 16:00Z on 11-20, and one of each duplicate pair was retired mid-build.
// Both entry points now queue on one chain, so a pass always starts from the previous pass's result.
let _seedPlanChain = Promise.resolve();
function serializeSeedPlan(fn) {
  const run = _seedPlanChain.then(fn, fn);
  _seedPlanChain = run.catch(() => {});
  return run;
}
function autoReseedCheck() { return serializeSeedPlan(autoReseedCheckInner); }
async function autoReseedCheckInner() {
  if (AUTO_RESEED_DISABLED) return;   // kill-switch: skip the per-seed COUNT that wedged the DB (#97)
  if (!autoReseedConfig.enabled || !initComplete || !seedActivationDone) return;

  try {
    // Get all existing seeds
    const seedResult = await _execWorker('snap:seed-list', {});
    if (seedResult?.error) return;
    const allSeeds = Array.isArray(seedResult?.seeds) ? seedResult.seeds
      : Array.isArray(seedResult) ? seedResult : [];
    syncClosedRanges(allSeeds);
    // A TABLE THAT GOT ITS FIRST ROWS AFTER P2P STARTED HAD NO SEED UNTIL A RESTART (#37 e2e, 2026-11-29). First seeds were
    // cut only at P2P start (autoCreateSeeds) or after a P2P ingest, and this check only refreshes EXISTING seeds. So a
    // fresh consumer's own collection (or any table first filled by the snapshot tick) was never offered, and in the
    // pyramid a new child's data never went up until its Chrome restarted. One cheap EXISTS per unseeded table, then the
    // same seed pass + activation as after an ingest.
    {
      const seeded = new Set(allSeeds.map((s) => s.table_name));
      let unseededWithRows = false;
      for (const t of Object.keys(SNAPSHOT_TABLES)) {
        if (seeded.has(t) || t === 'app_log') continue;   // app_log: autoCreateSeeds applies its own sharing rule
        const ex = await _queryWorker(`SELECT 1 AS ok FROM "${t}" LIMIT 1`, []).catch(() => null);
        if (ex?.rows?.length) { unseededWithRows = true; break; }
      }
      if (unseededWithRows && !_activating.size) {
        // autoCreateSeedsINNER: this check already runs inside serializeSeedPlan; autoCreateSeeds() would queue behind
        // itself on the same chain and deadlock every later seed plan (caught by the e2e, 11-29).
        const newIds = await autoCreateSeedsInner();
        for (const id of newIds) {
          if (!activeTorrents.has(id)) { try { await activateSeed(id); } catch (e) { logMsg(`↑ failed to activate seed #${id}: ${e.message}`); } }
        }
        // Return only when a seed was actually cut: a table the pass cannot (or will not) seed would otherwise make every
        // tick return here and starve the refresh of every existing seed below.
        if (newIds.length) { await refreshAndBroadcast(); broadcastState(); return; }
      }
    }
    if (allSeeds.length === 0) return;

    const now = Date.now();

    // CHUNKED / CHUNK-ELIGIBLE TABLES go through the range planner (docs/P2P-RANGE-SEEDS.md); one table's range
    // work per tick, like the legacy re-seed below. They never take the legacy full-table re-cut.
    const { chunkMinBytes = Infinity } = await rangePlannerCfg();
    const byTable = new Map();
    for (const s of allSeeds) { if (!byTable.has(s.table_name)) byTable.set(s.table_name, []); byTable.get(s.table_name).push(s); }
    const rangeTables = new Set([...byTable].filter(([, ss]) => isTableChunkedOrEligible(ss, chunkMinBytes)).map(([t]) => t));
    for (const t of rangeTables) {
      const rec = await reconcileTableRanges(t, byTable.get(t));
      if (rec?.created?.length) {
        if (discRoom) for (const id of rec.created) {
          if (!rec.hot.includes(id)) continue;   // a created CLOSED range stays cold until a peer asks (CL-9)
          try { await activateSeed(id); } catch (err) { logMsg(`range: activate #${id} failed — ${err.message}`); }
        }
        await refreshAndBroadcast(); broadcastState();
        // ONE table's heavy range work per tick. Delta cuts (#20) are O(rows since the tail) and every range table wants
        // one each ~30 min (10+ tables vs 6 ticks), so they do not end the tick.
        if (rec.heavy) return;
      }
    }
    // LEGACY TABLES' DELTA PAIRS (#20/6): O(rows since the whole seed's cut), so like chunked deltas they don't end the tick.
    // Not while a seed is building (ONE STREAM AT A TIME, below): a delta's build is small, but it is still a stream.
    let deltaCut = false;
    for (const [t, ss] of byTable) {
      if (_activating.size) break;
      if (rangeTables.has(t) || !ss.some((s) => s.range_lo == null && !s.time_from && !s.time_to)) continue;
      if ((await reconcileLegacyDelta(t, ss)).length) deltaCut = true;
    }
    if (deltaCut) { await refreshAndBroadcast(); broadcastState(); }

    // Group seeds by table+flavor, keep the latest per group
    const latestSeed = new Map();
    for (const s of allSeeds) {
      if (s.range_lo != null || rangeTables.has(s.table_name)) continue;   // range-managed above
      const key = `${s.table_name}:${s.flavor}`;
      const existing = latestSeed.get(key);
      if (!existing || dbUtcMs(s.created_at) > dbUtcMs(existing.created_at)) {
        latestSeed.set(key, s);
      }
    }

    // ONE STREAM AT A TIME (2026-10-31): the age caps made every cheap seed stale at once, and this tick (5 min) re-cut
    // one per tick while each re-cut's stream ran 10-30 min, so 15 re-cuts in 70 min overlapped on the single DB
    // connection (04:29-05:39Z) and the 05:40Z snapshot pass blew the 115 s probe (PROBE-FAIL). Wait for the build.
    if (_activating.size) return;
    for (const [tfKey, seed] of latestSeed) {
      // Check age
      const seedAge = now - dbUtcMs(seed.created_at);
      if (seedAge < autoReseedConfig.minIntervalMs) continue;

      // Growth since the seed was cut: snapshot tables are append-only and the seed pinned MAX(rowid) at
      // creation (max_rowid), so MAX(rowid) now minus that = rows added — an O(log n) lookup, never a scan.
      // (The old COUNT(*) WHERE imported_at > cutoff took 10-54 s per big table and is why this was off.)
      if (seed.max_rowid == null) continue;   // pinned on its first serve (seedGet); check next tick
      const maxResult = await _queryWorker(`SELECT MAX(rowid) AS m FROM "${seed.table_name}"`, []);
      const tableMax = maxResult?.rows?.[0]?.m || 0;
      const newRows = tableMax - seed.max_rowid;
      const dataSeed = latestSeed.get(`${seed.table_name}:data`);
      if (!reseedDue(seed, newRows, dataSeed?.byte_size ?? Infinity, byTable.get(seed.table_name), tableMax)) continue;
      // NEVER RETIRE A SEED STILL BUILDING (2026-10-16): seed #142 (2M rows) was retired at 89% of its stream; the
      // stream ran on for a dead seed and the replacement re-streamed the whole table (~8 GB of writes per cycle).
      if (_activating.has(seed.id)) continue;

      // Recreate: RETIRE old seed (keep its row + counters), create new one
      logMsg(`auto-reseed: ${shortTable(seed.table_name)}.${seed.flavor} — ${newRows} new rows since ${String(seed.created_at).slice(0, 16)} UTC`);

      const wasActive = activeTorrents.has(seed.id);
      if (wasActive) deactivateSeed(seed.id);

      await _execWorker('snap:seed-retire', { seedId: seed.id });
      seedCacheDropSeed(seed.id).catch(() => {});

      const createResult = await _execWorker('snap:seed-create', {
        table: seed.table_name,
        flavor: seed.flavor,
      });
      if (createResult?.error) {
        logMsg(`auto-reseed: create failed for ${tfKey} — ${createResult.error}`);
        continue;
      }

      logMsg(`auto-reseed: created seed #${createResult.id} (${createResult.rowCount} rows)`);
      kickAnnounce(`re-seeded #${createResult.id} ${tfKey}`);

      if (wasActive || discRoom) {
        try {
          await activateSeed(createResult.id);
        } catch (err) {
          logMsg(`auto-reseed: activate failed — ${err.message}`);
        }
      }
      break;   // ONE re-seed per tick: each re-streams its whole table; never stack several on the DB
    }

    // Refresh catalogs after any recreations
    await refreshAndBroadcast();
    broadcastState();
  } catch (err) {
    logMsg(`auto-reseed check failed: ${err.message}`);
  }
}

function startAutoReseed() {
  stopAutoReseed();
  if (AUTO_RESEED_DISABLED) { logMsg('auto-reseed DISABLED (kill-switch #97) — timer not started'); return; }
  autoReseedTimer = setInterval(autoReseedCheck, AUTO_RESEED_CHECK_MS);
}

// Periodic auto-pull sweep — re-check whitelisted peers' last-known catalogs (catches
// catalog broadcasts we missed, and offline→online drift). Catalog-event-driven pulls
// (maybeAutoPullMerge in onMessage) handle the live case; this is the safety net.
let autoPullSweepTimer = null;
const AUTO_PULL_SWEEP_MS = 5 * 60 * 1000;
async function autoPullSweep() {
  try {
    await loadAutoPullConfig();   // pick up whitelist changes
    // Auto-pull is an ENGINE-code concern → iterate discovery peers (they carry .scrapers).
    for (const [peerId, entry] of discPeers) {
      if (entry?.scrapers?.length) await maybeAutoPullMerge(peerId, entry);
    }
  } catch (e) { logMsg(`auto-pull sweep failed: ${e.message}`); }
}
function startAutoPullSweep() { stopAutoPullSweep(); autoPullSweepTimer = setInterval(autoPullSweep, AUTO_PULL_SWEEP_MS); }
function stopAutoPullSweep() { if (autoPullSweepTimer) { clearInterval(autoPullSweepTimer); autoPullSweepTimer = null; } }

function stopAutoReseed() {
  if (autoReseedTimer) {
    clearInterval(autoReseedTimer);
    autoReseedTimer = null;
  }
}

// ---- Auto-seed: create "ids" seeds for all tables with data ----

function autoCreateSeeds() { return serializeSeedPlan(autoCreateSeedsInner); }
async function autoCreateSeedsInner() {
  if (STABILIZE_MODE) {
    logMsg('STABILIZE_MODE: autoCreateSeeds disabled (no seed dumps) — diagnostic');
    return [];
  }
  logMsg('auto-creating seeds for all tables with data...');

  // List existing seeds
  let existingSeeds = [];
  try {
    const existing = await _execWorker('snap:seed-list', {});
    if (existing?.error) {
      logMsg(`  seed-list error: ${existing.error}`);
    } else {
      existingSeeds = Array.isArray(existing?.seeds) ? existing.seeds
        : Array.isArray(existing) ? existing : [];
    }
  } catch (err) {
    logMsg(`  seed-list failed: ${err.message}`);
  }

  // RETIRE SUPERSEDED FULL SEEDS (2026-10-11). seedRetire was a silent no-op (reversed $N binding), so
  // every re-seed left the previous FULL copy live: 13-14 per table/flavor, all activated, each with an
  // OPFS cache — the OPFS growth behind dev-b's disk alarm. Keep only the NEWEST full seed per
  // table+flavor (seedList is newest-first); retire the rest and drop their caches. Self-heals any
  // instance carrying the backlog; a no-op once it is clean.
  {
    const seen = new Set();
    const keep = [];
    let retired = 0;
    for (const s of existingSeeds) {
      if (s.time_from || s.time_to) { keep.push(s); continue; }   // windowed seeds are not superseded
      // RANGE SEEDS are never "superseded" by each other: a chunked table legitimately has many live seeds per
      // flavor (closed ranges + one tail). The range planner owns their consistency (docs/P2P-RANGE-SEEDS.md).
      if (s.range_lo != null) { keep.push(s); continue; }
      const k = s.table_name + ':' + s.flavor;
      if (!seen.has(k)) { seen.add(k); keep.push(s); continue; }
      try {
        if (activeTorrents.has(s.id)) deactivateSeed(s.id);
        await _execWorker('snap:seed-retire', { seedId: s.id });
        seedCacheDropSeed(s.id).catch(() => {});
        retired++;
      } catch (err) { logMsg(`  retire superseded seed #${s.id} failed: ${err.message}`); keep.push(s); }
    }
    if (retired) logMsg(`  retired ${retired} superseded full seed(s) — kept the newest per table/flavor`);
    existingSeeds = keep;
  }

  const existingByTable = new Map();
  for (const s of existingSeeds) {
    if (!existingByTable.has(s.table_name)) existingByTable.set(s.table_name, []);
    existingByTable.get(s.table_name).push(s);
  }

  // APP_LOG IS NOT SHARED BY DEFAULT (the maintainer, 2026-10-22, board #661 / #589 bug 5). The activity log keeps being written
  // locally as before, but it is seeded to peers only when _meta 'p2p_share_app_log' = '1'. A consumer zip seeded its
  // own app_log (ids + data) to the public trackers at startup although its bootstrap disabled downloading it. With
  // sharing off, any live app_log seed is retired here (and its cache dropped), so an instance that seeded it before
  // stops at its next boot or seed pass. Asked-for log pulls (p2p:pull-logs, encrypted) are a separate path.
  let shareAppLog = false;
  try {
    const r = await _queryWorker(`SELECT value FROM _meta WHERE key = 'p2p_share_app_log'`, []);
    shareAppLog = String(r?.rows?.[0]?.value ?? '0') === '1';
  } catch { shareAppLog = false; }
  if (!shareAppLog) {
    for (const s of existingSeeds.filter((x) => x.table_name === 'app_log')) {
      try {
        if (activeTorrents.has(s.id)) deactivateSeed(s.id);
        await _execWorker('snap:seed-retire', { seedId: s.id });
        seedCacheDropSeed(s.id).catch(() => {});
        logMsg(`  app_log: sharing off (p2p_share_app_log) — retired seed #${s.id} (${s.flavor})`);
      } catch (err) { logMsg(`  app_log: retire seed #${s.id} failed: ${err.message}`); }
    }
    existingSeeds = existingSeeds.filter((x) => x.table_name !== 'app_log');
  }

  const newSeedIds = [];
  let recutThisPass = false;

  for (const table of Object.keys(SNAPSHOT_TABLES)) {
    if (table === 'app_log' && !shareAppLog) continue;
    try {
      // Check if this table has data (use EXISTS, not COUNT — much faster)
      const existsResult = await _queryWorker(
        `SELECT 1 AS ok FROM "${table}" LIMIT 1`, []
      );
      if (existsResult?.error) {
        logMsg(`  ${table}: exists check error: ${existsResult.error}`);
        continue;
      }
      if (!existsResult.rows || existsResult.rows.length === 0) {
        logMsg(`  ${table}: no data, skipping`);
        continue;
      }

      // CHUNKED / CHUNK-ELIGIBLE TABLE → the range planner (adopt / tail / repair); only open tails are served hot.
      {
        const tseeds = existingByTable.get(table) || [];
        const { chunkMinBytes = Infinity } = await rangePlannerCfg();
        if (isTableChunkedOrEligible(tseeds, chunkMinBytes)) {
          const rec = await reconcileTableRanges(table, tseeds);
          if (rec) { newSeedIds.push(...rec.hot); logMsg(`  ↑ ${shortTable(table)}: range-managed — ${rec.hot.length} open tail seed(s) to serve`); continue; }
        }
      }

      // Create both ids and data seeds for each table
      for (const flavor of ['ids', 'data']) {
        // range_lo NULL: a legacy table's delta pair (#20/6) is a range seed, never the whole-table seed.
        const has = (existingByTable.get(table) || []).some(
          s => s.flavor === flavor && !s.time_from && !s.time_to && s.range_lo == null
        );
        if (has) {
          const ex = (existingByTable.get(table) || []).find(
            s => s.flavor === flavor && !s.time_from && !s.time_to && s.range_lo == null
          );
          // REFRESH A STALE SEED AT BOOT (2026-10-09): re-seed BEFORE activation, so a restart never spends
          // hours streaming a frozen old copy that the periodic re-seed would retire right after. Same
          // cheap growth test as autoReseedCheck (MAX(rowid) - max_rowid).
          let stale = false;
          // At most ONE stale re-cut per pass, and none while a seed is building: this pass runs after every ingest,
          // and with the age caps it re-cut 10 tables within 6 s (22:34Z 10-30), all streaming at once. The rest
          // wait for autoReseedCheck, which paces them one build at a time.
          if (autoReseedConfig.enabled && ex.max_rowid != null && !recutThisPass && !_activating.size
              && Date.now() - dbUtcMs(ex.created_at) >= autoReseedConfig.minIntervalMs) {
            const mx = await _queryWorker(`SELECT MAX(rowid) AS m FROM "${table}"`, []);
            const exData = (existingByTable.get(table) || []).find(s => s.flavor === 'data' && !s.time_from && !s.time_to && s.range_lo == null);
            const tableMax = mx?.rows?.[0]?.m || 0;
            stale = reseedDue(ex, tableMax - ex.max_rowid, exData?.byte_size ?? Infinity, existingByTable.get(table), tableMax);
          }
          if (!stale) {
            logMsg(`  ↑ ${shortTable(table)}.${flavor}: seed #${ex.id} already exists`);
            newSeedIds.push(ex.id);
            continue;
          }
          // STOP SERVING IT TOO (2026-10-29), as autoReseedCheck does. This also runs after every ingest that lands
          // rows; it retired dev-a's timeline seeds #99/#100 at 11:20Z but left them active, so the catalog kept
          // advertising the 06:05Z cut for 3+ h while the replacement waited in the build queue, and dev-b queued
          // the superseded seed.
          if (activeTorrents.has(ex.id)) deactivateSeed(ex.id);
          await _execWorker('snap:seed-retire', { seedId: ex.id });
          seedCacheDropSeed(ex.id).catch(() => {});
          logMsg(`  ↑ ${shortTable(table)}.${flavor}: seed #${ex.id} (${String(ex.created_at).slice(0, 16)}) is stale — retired, re-seeding`);
          recutThisPass = true;
        }

        const result = await _execWorker('snap:seed-create', {
          table, flavor,
        });
        if (result?.error) {
          logMsg(`  ↑ ${shortTable(table)}.${flavor}: failed to create — ${result.error}`);
          continue;
        }
        logMsg(`  ↑ ${shortTable(table)}.${flavor}: created seed #${result.id} (${result.rowCount} rows)`);
        newSeedIds.push(result.id);
        kickAnnounce(`new seed #${result.id} ${shortTable(table)}.${flavor}`);
      }
      // A legacy table's live delta pair (#20/6) is served hot again after a restart; autoReseedCheck re-cuts it.
      const tseeds = existingByTable.get(table) || [];
      for (const s of tseeds) if (isLegacyDelta(s, tseeds)) newSeedIds.push(s.id);
    } catch (err) {
      logMsg(`  ${table}: error: ${err.message}`);
    }
  }

  logMsg(`auto-create done: ${newSeedIds.length} seed(s)`);
  return newSeedIds;
}

// ---- Message handler (called from offscreen index.js) ----

async function handleMessage(msg) {
  switch (msg.type) {
    case 'p2p:get-state':
      return slimState(getState());   // slim too (#351): the full state carried 17.6 MB of histograms

    // ONE analysis result in full, histograms included (#351): the Snapshots view asks when a row is expanded.
    case 'p2p:get-analysis': {
      const r = analyzeResults.get(String(msg.dlKey || ''));
      return r ? { ...r, dlKey: msg.dlKey } : { error: 'no such analysis' };
    }
    // The range-wait report (#617) for the P2P screen (#431 step 2b): every closed range the queue is leaving out right
    // now, with why and since when. In memory, from the last queue pass; no DB query.
    case 'p2p:range-waits': {
      const waits = [...rangeWait.values()].map((w) => ({ peer: peerLabel(w.peerId) || String(w.peerId).slice(0, 8),
        table: w.table, flavor: w.flavor, lo: w.lo, hi: w.hi, since: w.since, reason: w.reason, detail: w.detail || null }));
      waits.sort((a, b) => a.since - b.since);
      return { now: Date.now(), minMs: RANGE_WAIT_MIN_MS, waits };
    }

    // LEAN PEERS VIEW (2026-10-19). p2p:get-state is ~2.4 MB (every past analysis with histograms); a dashboard that
    // only needs "who is connected and what do they seed" was pulling all of it through the scraper.scraper-engine relay.
    // ON-DEMAND SEED PROTOTYPE (board #36): regenerate a seed's frames from the DB and check them (msg.maxFrames to sample).
    case 'p2p:seed-verify-frames':
      return verifySeedFrames(msg.seedId, msg.maxFrames);

    case 'p2p:peers': {
      const st = getState();
      const peers = {};
      for (const [pid, p] of Object.entries(st.peers || {})) {
        peers[pid] = { displayName: p.displayName || null, lastSeenAt: p.lastSeenAt || null,
          seeds: (p.seeds || []).map((x) => ({ id: x.id, table: x.table, flavor: x.flavor, rows: x.rows, size: x.size || 0 })) };
      }
      return { active: !!st.active, displayName: st.displayName, peers,
        downloads: (st.downloads || []).map((d) => ({ dlKey: d.dlKey, table: d.table, flavor: d.flavor, downloaded: d.downloaded, total: d.total, phase: d.phase })) };
    }

    // PULL PEER LOGS on demand. Asks every connected discovery peer for lines newer than the highest
    // we already hold FROM THAT PEER, so a repeat pull is incremental rather than a re-download.
    // Requires a master secret locally: without one we could not decrypt any reply, so asking would
    // only generate traffic.
    case 'p2p:pull-logs': {
      const st = await _execWorker('log:share-state', {});
      if (!st?.hasSecret) return { error: 'no log master secret here — enable log sharing (or import a secret) first' };
      if (!_reqLogsAction || !discRoom) return { error: 'P2P not started' };
      const peers = Object.keys(discRoom.getPeers() || {});
      if (!peers.length) return { ok: true, asked: 0, note: 'no peers connected' };
      // '*' by default: engine AND every app the peer has installed, including ones installed after
      // its zip was built. The requester never needs to know which apps the consumer runs.
      const scope = msg.scope || '*';
      for (const peerId of peers) {
        // INCREMENTAL PER PEER. Their app_log ids are unrelated to ours, so the watermark is the
        // highest of THEIR ids we already stored — kept in fields.__peer_id at import time. Without
        // this every pull would re-download the peer's whole log.
        let sinceId = 0;
        try {
          const r = await _queryWorker(
            `SELECT COALESCE(MAX(CAST(json_extract(fields, '$.__peer_id') AS INTEGER)), 0) AS m
               FROM app_log WHERE origin = ?`, [peerLabel(peerId) || peerId]);
          sinceId = Number(r?.[0]?.m ?? r?.rows?.[0]?.m) || 0;
        } catch {}
        try { _reqLogsAction.send({ scope, sinceId, limit: 2000 }, { target: peerId }); } catch {}
      }
      logMsg(`requested '${scope}' logs from ${peers.length} peer(s)`);
      return { ok: true, asked: peers.length };
    }

    // CONNECT/DISCONNECT ARE THE USER'S P2P SWITCH (2026-08-03) — they PERSIST the choice to
    // `_meta.p2p_enabled`, not just act on this session. Previously the master gate was a build-time
    // const, so a user who installed the shipped extension could never turn P2P on: a consumer zip
    // came up with P2P off and no way to download apps. Writing the setting here means the existing
    // Network-view buttons are the control, and the choice survives reload/restart.
    case 'p2p:connect':
      await setP2pEnabled(true);
      await startP2P();
      return { ok: true };

    case 'p2p:disconnect':
      await setP2pEnabled(false);
      stopP2P();
      return { ok: true };

    case 'p2p:activate-seed':
      await activateSeed(msg.seedId);
      return { ok: true };

    case 'p2p:deactivate-seed':
      deactivateSeed(msg.seedId);
      return { ok: true };

    case 'p2p:download':
      return startDownload(msg.peerId, msg.peerSeed);

    case 'p2p:cancel-download':
      cancelDownload(msg.dlKey);
      return { ok: true };

    case 'p2p:boost-download':
      if (msg.dlKey) {
        boostedDlKeys.add(msg.dlKey);
        logMsg(`boost: ${msg.dlKey} moved to front of queue`);
        broadcastState();
      }
      return { ok: true };

    case 'p2p:refresh-catalog':
      await refreshAndBroadcast();
      broadcastState();
      return { ok: true };

    case 'p2p:set-display-name':
      if (!msg.name || typeof msg.name !== 'string') {
        return { error: 'name is required' };
      }
      displayName = msg.name.trim().slice(0, 32);
      await saveDisplayName(displayName);
      logMsg(`display name set to: ${displayName}`);
      // Rebuild catalogs (displayName rides on every one) and broadcast so peers see the new name.
      await refreshAndBroadcast();
      broadcastState();
      return { ok: true, displayName };

    case 'p2p:set-peer-label': {
      if (!msg.peerId || typeof msg.peerId !== 'string') {
        return { error: 'peerId is required' };
      }
      // Resolve peerId → displayName for storage (labels persist across peer ID changes)
      const peerDn = peerDisplayName(msg.peerId);
      if (!peerDn) {
        return { error: `peer ${msg.peerId.slice(0, 8)} has no displayName — cannot label` };
      }
      await savePeerLabel(peerDn, (msg.label || '').trim().slice(0, 64) || null);
      broadcastState();
      return { ok: true };
    }

    case 'p2p:set-auto-reseed':
      if (typeof msg.enabled === 'boolean') autoReseedConfig.enabled = msg.enabled;
      if (typeof msg.minRows === 'number') autoReseedConfig.minRows = msg.minRows;
      if (typeof msg.minIntervalMs === 'number') autoReseedConfig.minIntervalMs = msg.minIntervalMs;
      await saveAutoReseedConfig();
      logMsg(`auto-reseed config updated: enabled=${autoReseedConfig.enabled}, minRows=${autoReseedConfig.minRows}, interval=${Math.round(autoReseedConfig.minIntervalMs / 60000)}min`);
      broadcastState();
      return { ok: true };

    // TRUST GROUPS (shared secrets). The secret itself is never returned — only labels, room ids and who is
    // currently trusted through each group.
    case 'p2p:get-trust-groups': {
      // zip_member summary for the Apps page's Consumer zips list: distinct names (a peer gets a new id per page load).
      async function zipMembersSummary(zipId) {
        try {
          const r = await _queryWorker(`SELECT COALESCE(peer_name, substr(peer_id, 1, 8)) AS name, COUNT(*) AS ids, MIN(depth) AS depth,
                                               MAX(last_seen) AS last_seen FROM zip_member WHERE zip_id = ? GROUP BY 1 ORDER BY 3, 4 DESC LIMIT 200`, [zipId]);
          return r?.rows || [];
        } catch { return []; }
      }
      const list = await loadTrustSecrets();
      const groups = [];
      for (const t of list) {
        const name = await trustRoomName(t.secret);
        const peers = [..._trustGroupPeers.entries()].filter(([, set]) => set.has(t.label)).map(([pid]) => peerLabel(pid));
        groups.push({ label: t.label, room: name, joined: _trustRooms.has(name), peers, secretHint: t.secret.slice(0, 2) + '…' + t.secret.length,
          ...(isZipEntry(t) ? { zip: { zipId: t.zipId, role: t.role, apps: t.apps, tables: t.tables, parentName: t.parentName, note: t.note, createdAt: t.createdAt,
            members: await zipMembersSummary(t.zipId) } } : {}) });
      }
      return { groups };
    }
    case 'p2p:export-trust-secrets': {   // FULL secrets — only for packaging a zip (self-package.js)
      // REAL trust groups only: a zip's own secret goes only into that zip (p2p:zip-create), never into another one.
      return { secrets: (await loadTrustSecrets()).filter((t) => !isZipEntry(t)) };
    }
    // CONSUMER ZIP GROUP (#37 pyramid, the maintainer 11-29: zips pre-trust the instance that generated them and share data back to
    // it). Mints a fresh secret for ONE zip, stores the parent entry here and returns what the zip's bootstrap carries.
    // { apps?: [slug], tables?: { slug: [table] } | [table], note? } -> { zipId, secret, apps, tables, parentName }
    case 'p2p:zip-create': {
      if (!displayName) return { error: 'this install has no P2P display name yet (connect P2P once): the child could not recognise its parent' };
      const bytes = crypto.getRandomValues(new Uint8Array(32));
      const secret = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
      const zipId = [...crypto.getRandomValues(new Uint8Array(6))].map((b) => b.toString(16).padStart(2, '0')).join('');
      const apps = Array.isArray(msg.apps) ? msg.apps.map(String).filter(Boolean) : [];
      let tables = null;
      if (Array.isArray(msg.tables) && msg.tables.length) {
        // a flat table list (the builder panel's form): group by app
        tables = {};
        for (const t of msg.tables) { const slug = tableToApp.get(t); if (slug) (tables[slug] ||= []).push(String(t)); }
      } else if (msg.tables && typeof msg.tables === 'object') tables = msg.tables;
      const entry = normalizeTrustEntry({ kind: 'zip', zipId, role: 'parent', secret, apps, tables, parentName: displayName,
        note: msg.note || null, createdAt: new Date().toISOString() });
      const list = await loadTrustSecrets();
      list.push(entry);
      await saveTrustSecrets(list);
      await regateRooms(`zip ${zipId} created`);
      await syncTrustRooms();
      persistP2p('info', `zip ${zipId}: created (apps ${apps.join(',') || 'all'}${tables ? ', scoped tables' : ''}${entry.note ? ', for ' + entry.note : ''}); its rooms are joined, its secret is only in the zip`);
      broadcastState();
      return { zipId, secret, apps: entry.apps, tables: entry.tables, parentName: displayName };
    }
    case 'p2p:zip-members': {   // { zipId } -> the peers recorded for one zip (attribution)
      try {
        const r = await _queryWorker(`SELECT peer_id, peer_name, role, depth, via_peer_id, first_seen, last_seen FROM zip_member WHERE zip_id = ? ORDER BY depth, last_seen DESC LIMIT 1000`, [String(msg.zipId || '')]);
        return { members: r?.rows || [] };
      } catch (e) { return { error: e.message }; }
    }
    // Re-read this instance's extra ICE servers after the SW stored them ('ice:set'). Urls only in the reply.
    case 'p2p:reload-ice': {
      await loadExtraIceServers();
      return { ok: true, urls: ICE_SERVERS.map((x) => [].concat(x.urls).join(',')) };
    }
    case 'p2p:get-ice-urls': return { urls: ICE_SERVERS.map((x) => [].concat(x.urls).join(',')) };
    case 'p2p:set-trust-secret': {   // { label, secret } — adds, or replaces the secret of an existing label
      const label = String(msg.label || '').trim().slice(0, 40), secret = String(msg.secret || '');
      if (!label) return { error: 'label required' };
      if (isZipLabel(label)) return { error: "labels starting with 'zip:' are consumer zips (made by the zip builder)" };
      if (secret.length < 8) return { error: 'secret must be at least 8 characters' };
      const list = (await loadTrustSecrets()).filter(t => t.label !== label);
      list.push({ label, secret });
      await saveTrustSecrets(list);
      await regateRooms(`trust group '${label}' set`);
      await syncTrustRooms();
      logMsg(`trust group '${label}' set (${list.length} group(s))`);
      broadcastState();
      return { ok: true, groups: list.length };
    }
    case 'p2p:remove-trust-secret': {   // { label }
      const list = await loadTrustSecrets();
      const next = list.filter(t => t.label !== msg.label);
      if (next.length === list.length) return { error: 'no such group' };
      await saveTrustSecrets(next);
      if (isZipLabel(msg.label)) {
        // REVOKE ONE ZIP (#37): its rooms are left below; rows it sent stay, attributed (zip_member). The marker keeps
        // a consumer's bootstrap.json from re-adding the group on its next boot. Purging its rows is a separate,
        // explicit DELETE (docs/CONSUMER-EXTENSIONS.md).
        await _execWorker('db:exec', { sql: `INSERT INTO _meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
          params: ['p2p_zip_revoked:' + String(msg.label).slice(4), new Date().toISOString()] });
        persistP2p('warn', `zip ${String(msg.label).slice(4)}: REVOKED — its rooms are left and nothing more is taken from it`);
      }
      await regateRooms(`trust group '${msg.label}' removed`);
      await syncTrustRooms();
      broadcastState();
      return { ok: true, groups: next.length };
    }
    case 'p2p:set-auto-download': {
      // Merge partial config: { [tableName]: { enabled?, flavors?, minDiffRows?, minIntervalMs? } }
      const incoming = msg.config;
      if (!incoming || typeof incoming !== 'object') {
        return { error: 'config object required' };
      }
      for (const [table, tableOpts] of Object.entries(incoming)) {
        const prev = autoDownloadConfig[table] || {};
        autoDownloadConfig[table] = { ...prev, ...tableOpts };
      }
      await saveAutoDownloadConfig();
      logMsg(`auto-download config updated: ${Object.keys(incoming).map(t => shortTable(t)).join(', ')}`);
      // Re-evaluate queue with new config
      scheduleAutoDownloads();
      broadcastState();
      return { ok: true };
    }

    case 'p2p:get-auto-download':
      return { config: autoDownloadConfig };

    // ---- Scraper distribution / consent (#31) ----
    case 'p2p:enable-scraper': {
      // Consent: enable a received scraper → instantiate + collect (runs its code).
      if (!msg.slug) return { error: 'slug required' };
      try { return await enableScraper(msg.slug); }
      catch (e) { return { error: e.message }; }
    }

    case 'p2p:disable-scraper': {
      if (!msg.slug) return { error: 'slug required' };
      try {
        const r = await _execWorker('scraper:disable', { slug: msg.slug });
        // Tell the SW to close the disabled app's worker tabs + refresh its runtime cache,
        // so disabling an app actually STOPS its collection (tabs closed, capture patterns
        // dropped) instead of leaving orphaned tabs that self-heal keeps reloading.
        try { await chrome.runtime.sendMessage({ type: 'scraper-disabled', slug: msg.slug }); } catch {}
        // LEAVE the app's data room NOW so we stop publishing/receiving its data immediately, and
        // rebuild the engine catalog so the disabled app's CODE drops out of discovery too — not on
        // the next periodic tick. syncDataRooms leaves any room whose app is no longer enabled.
        await refreshInstalledSlugs();
        await syncDataRooms();          // → leaveDataRoom(msg.slug)
        await refreshAndBroadcast();
        broadcastState();
        return r;
      } catch (e) { return { error: e.message }; }
    }

    case 'p2p:set-auto-install':
      if (typeof msg.enabled === 'boolean') autoInstallConfig.enabled = msg.enabled;
      try {
        await _queryWorker(
          `INSERT INTO _meta (key, value) VALUES ('p2p_auto_install', $1)
           ON CONFLICT (key) DO UPDATE SET value = $1`,
          [JSON.stringify(autoInstallConfig)]
        );
      } catch (e) { return { error: e.message }; }
      logMsg(`auto-install ${autoInstallConfig.enabled ? 'ENABLED' : 'disabled'}`);
      broadcastState();
      return { ok: true, config: autoInstallConfig };

    case 'p2p:get-scrapers': {
      // Installed scrapers (for the consent UI) + which peers advertise others.
      try {
        const local = await _execWorker('scraper:list-summaries', {});
        return { installed: local.scrapers || [], autoInstall: autoInstallConfig };
      } catch (e) { return { error: e.message }; }
    }

    case 'p2p:leave-room': {
      // Reproduce a dead room (board #31 test): leave it silently, with no rejoin, and let the room watchdog
      // notice and recover. room = 'discovery' | 'trust' | a data-room app slug.
      const which = String(msg.room || '');
      if (which === 'discovery') { try { discRoom?.leave(); } catch {} }   // discRoom kept non-null: a silent dead room
      else if (which === 'trust') { for (const [, t] of _trustRooms) { try { t.room.leave(); } catch {} } _trustGroupPeers.clear(); }
      else if (dataRooms.has(which)) { try { dataRooms.get(which).leave?.(); } catch {} }
      else return { error: `unknown room '${which}'` };
      persistP2p('warn', `p2p:leave-room ${which} (test: room left without rejoin)`);
      return { ok: true };
    }

    case 'p2p:reannounce': {
      // Re-announce NOW in every joined room (dev-side p2p-heal calls this right after clearing a TURN
      // fault, so the retry doesn't wait out the 30-minute announce cadence).
      kickAnnounce(msg.why || 'requested');
      return { ok: true };
    }

    case 'p2p:set-auto-pull': {
      // Whitelist (or un-whitelist) auto-pull+merge for a peer (+optional app). slug
      // omitted/'*' = peer-wide ("anything from this peer"). enabled=false removes it.
      if (!msg.peerId) return { error: 'peerId required' };
      const slug = msg.slug || '*';
      const enabled = msg.enabled !== false;
      try {
        if (enabled) {
          // Capture the peer's STABLE displayName so the whitelist survives peer_id
          // rotation (see autoPullRowMatchesPeer). Falls back to the user label if no
          // catalog displayName is known yet.
          // msg.peerLabel (2026-10-08): grant trust by DISPLAY NAME alone, with no live peer id — what the
          // dev instance's persistent trust file (tools/p2p-trust-sync.mjs) re-asserts after a DB wipe or
          // id rotation. The row's peer_id is then just a placeholder; matching is by label.
          const label = msg.peerLabel || peerDisplayName(msg.peerId) || peerLabel(msg.peerId) || null;
          await _queryWorker(
            `INSERT INTO p2p_auto_pull (peer_id, slug, enabled, peer_label) VALUES ($1, $2, 1, $3)
             ON CONFLICT (peer_id, slug) DO UPDATE SET enabled = 1, peer_label = excluded.peer_label`, [msg.peerId, slug, label]);
        } else {
          await _queryWorker(`DELETE FROM p2p_auto_pull WHERE peer_id=$1 AND slug=$2`, [msg.peerId, slug]);
        }
        await loadAutoPullConfig();
        // Act immediately on the peer's current catalog if it's connected. Clear the
        // per-head dedup for this peer so a freshly-whitelisted peer is re-evaluated.
        for (const k of [..._pulledHeads.keys()]) if (k.startsWith(msg.peerId + ':')) _pulledHeads.delete(k);
        // The peer(s) to act on now: the given id, plus — for a label-only grant — every connected peer
        // currently presenting that display name.
        const targets = new Set([msg.peerId]);
        if (msg.peerLabel) for (const id of discPeers.keys()) if (peerDisplayName(id) === msg.peerLabel) targets.add(id);
        for (const pid of targets) {
          const entry = discPeers.get(pid);   // engine catalog (.scrapers) for the pull check
          if (!enabled || !entry) continue;
          for (const k of [..._pulledHeads.keys()]) if (k.startsWith(pid + ':')) _pulledHeads.delete(k);
          try { await maybeAutoPullMerge(pid, entry); }
          catch (e) { logMsg(`auto-pull immediate check failed: ${e.message}`); }
        }
        broadcastState();
        return { ok: true, peerId: msg.peerId, slug, enabled };
      } catch (e) { return { error: e.message }; }
    }

    case 'p2p:get-auto-pull':
      await loadAutoPullConfig();
      return { rows: _autoPull.rows };

    case 'p2p:get-peer-scrapers':
      // Persisted peer git seeds (offline-visible) for the Apps screen.
      try { return await _execWorker('scraper:list-peer-scrapers', {}); }
      catch (e) { return { error: e.message }; }

    case 'p2p:analyze-genealogy': {
      // Analyze phase: fetch the peer's cheap commit graph, analyze vs a local scraper.
      // localSlug optional — defaults to a local install sharing the remote's scraperId.
      if (!msg.peerId || !msg.slug) return { error: 'peerId and slug required' };
      try {
        const graph = await _requestPeerGraph(msg.peerId, msg.slug);
        const localSlug = msg.localSlug || await findLocalSlugForScraperId(graph.scraperId) || msg.slug;
        const analysis = await _execWorker('scraper:analyze-genealogy', { slug: localSlug, remoteGraph: graph });
        return { ok: true, localSlug, peerId: msg.peerId, slug: msg.slug, analysis };
      } catch (e) { return { error: e.message }; }
    }

    case 'p2p:clone-scraper': {
      // Clone (full transfer): request the peer's bundle, then install as `asSlug`.
      // fork=false keeps origin identity (same repo, new name); fork=true = new repo.
      if (!msg.peerId || !msg.slug || !msg.asSlug) return { error: 'peerId, slug, asSlug required' };
      try {
        const bundle = await requestBundleFrom(msg.peerId, msg.slug);
        const r = await _execWorker('scraper:clone', {
          bundle, asSlug: msg.asSlug, fork: !!msg.fork, sourceKind: 'peer', sourceRef: msg.peerId,
        });
        await refreshInstalledSlugs(); await syncDataRooms(); await refreshAndBroadcast(); broadcastState();
        return { ok: true, ...r };
      } catch (e) { return { error: e.message }; }
    }

    case 'p2p:merge-scraper': {
      // Merge a peer's repo into our local install (localSlug, defaulting to the install
      // of the same scraperId). Fetches the peer's full bundle, runs the merge → returns
      // a completed merge OR a conflict set the caller resolves via p2p:resolve-merge.
      // We KEEP the bundle around (returned to caller) so resolve can reuse it.
      if (!msg.peerId || !msg.slug) return { error: 'peerId and slug required' };
      try {
        const bundle = await requestBundleFrom(msg.peerId, msg.slug);
        const localSlug = msg.localSlug || await findLocalSlugForScraperId(bundle.scraperId) || msg.slug;
        const r = await _execWorker('scraper:merge', { slug: localSlug, bundle, message: msg.message || null });
        await refreshInstalledSlugs(); await syncDataRooms(); await refreshAndBroadcast(); broadcastState();
        // On conflicts, hand the bundle back so the UI can resolve against the same inputs.
        return { ok: true, localSlug, ...r, bundle: r.status === 'conflicts' ? bundle : undefined };
      } catch (e) { return { error: e.message }; }
    }

    case 'p2p:pull-peer-branch': {
      // Pull a peer's repo into our local store as a remote-tracking branch. The ONLY
      // P2P moment (a bounded bundle fetch); afterward git/genealogy/merge are local.
      if (!msg.peerId || !msg.slug) return { error: 'peerId and slug required' };
      try {
        const bundle = await requestBundleFrom(msg.peerId, msg.slug);
        const localSlug = msg.localSlug || await findLocalSlugForScraperId(bundle.scraperId) || msg.slug;
        const remoteName = msg.remoteName || peerLabel(msg.peerId);
        const r = await _execWorker('scraper:fetch-peer-branch', { localSlug, bundle, remoteName });
        broadcastState();
        return { ok: true, ...r };
      } catch (e) { return { error: e.message }; }
    }

    case 'p2p:resolve-merge': {
      // Finalize a conflicted merge. The caller passes back the bundle + resolutions.
      if (!msg.localSlug || !msg.bundle || !msg.resolutions) return { error: 'localSlug, bundle, resolutions required' };
      try {
        const r = await _execWorker('scraper:resolve-merge', { slug: msg.localSlug, bundle: msg.bundle, resolutions: msg.resolutions, message: msg.message || null });
        await refreshInstalledSlugs(); await syncDataRooms(); await refreshAndBroadcast(); broadcastState();
        return { ok: true, ...r };
      } catch (e) { return { error: e.message }; }
    }

    default:
      return { error: `unknown p2p command: ${msg.type}` };
  }
}

// ---- Initialization ----

/**
 * Initialize the P2P node. Called once from offscreen/index.js after the DB
 * is ready.
 *
 * @param {function} queryWorker — (sql, params) → { rows, ... }
 * @param {function} execWorker — (type, payload) → result
 */
async function init(queryWorker, execWorker, queryWorkerLow) {
  _queryWorker = queryWorker;
  _execWorker = execWorker;
  // Low-priority query fn for seed streaming (falls back to normal if not given).
  _queryWorkerLow = typeof queryWorkerLow === 'function' ? queryWorkerLow : queryWorker;

  logMsg('P2P node initializing...');

  // 0. Load or generate persistent display name + peer labels + auto-reseed config
  await ensureDisplayName();
  logMsg(`display name: ${displayName}`);
  await loadPeerLabels();
  await loadAutoReseedConfig();
  await loadAutoDownloadConfig();
  await loadAutoInstallConfig();
  await loadAutoPullConfig();

  // 1. Start P2P (connect to Trystero room + create WebTorrent client)
  await startP2P();

  // P2P master gate (see P2P_DISABLED): startP2P() already skipped the room join, but the seed
  // AUTO-CREATE + ACTIVATION below (steps 2-6) is what actually runs the 691k-row `token,seen_at`
  // dump scans that wedge capture — activateSeed streams every row through the DB to build a torrent.
  // So bail BEFORE it: mark init complete (so p2p:connect from the dashboard can still re-enable) and
  // return, leaving ZERO P2P DB work. No seeds are created/activated → no serve scans → clean DB.
  if (await refreshP2pGate()) {
    initComplete = true;
    seedActivationDone = true;
    logMsg('P2P DISABLED (user setting ' + P2P_ENABLED_KEY + ' != 1) — skipped seed auto-create/activation; capture keeps a clean DB.');
    return;
  }

  await sweepOrphanSwapFiles();   // before any seed/dump writer starts

  // 2. Auto-create seeds (ids + data) for all tables with data
  let seedIds = [];
  try {
    seedIds = await autoCreateSeeds();
  } catch (err) {
    logMsg(`auto-create seeds failed: ${err.message}`);
  }

  // 3. Merge with previously active seeds
  let prevActive = [];
  try {
    prevActive = await loadActiveSeeds();
  } catch (err) {
    logMsg(`load active seeds failed: ${err.message}`);
  }

  const allToActivate = [...new Set([...seedIds, ...prevActive])];

  // PRUNE RETIRED SEEDS' CACHES BEFORE ACTIVATION, not only after it (2026-10-22). The keep-set (every live seed) is
  // known now; activation re-streams freshly re-cut seeds smallest-first and can take hours, and until it ended the
  // caches of retired seeds stayed on disk — 47 GB of old uncompressed seed copies on dev-a at 7% free. The
  // post-activation prune below stays (seeds retired during activation).
  try {
    const lr = await _execWorker('snap:seed-list', {});
    const liveIds = (Array.isArray(lr?.seeds) ? lr.seeds : []).map((s) => s.id);
    if (liveIds.length) await seedCachePrune(liveIds);
  } catch {}

  // 4. Load persisted analyze results + completed download keys BEFORE
  //    activating seeds (worker queue is idle now — avoids timeout).
  try {
    await loadAnalyzeResults();
    await loadCompletedDlKeys();
    await loadLastAttemptTF();
    await loadRangeDone();
  } catch (err) {
    logMsg(`load persisted P2P state failed: ${err.message}`);
  }

  // Mark init complete and start auto-reseed BEFORE heavy seed activation,
  // so the periodic check can run while torrents are still being created.
  initComplete = true;
  startAutoReseed();
  startAutoPullSweep();

  // 5. Pre-fetch all seed metadata in one pass (while the worker queue is
  //    idle) to avoid snap:seed-get timeout during heavy torrent creation.
  const seedMetaMap = new Map();
  for (const id of allToActivate) {
    try {
      const meta = await _execWorker('snap:seed-get', { seedId: id });
      if (meta?.error) { logMsg(`↑ seed #${id} metadata error: ${meta.error}`); continue; }
      seedMetaMap.set(id, meta);
    } catch (err) {
      logMsg(`↑ seed #${id} metadata fetch failed: ${err.message}`);
    }
  }

  // 6. Activate seeds one at a time (torrent creation streams all rows through
  //    PGlite — concurrent activations or interleaved queries cause WASM stack
  //    overflow: ERRORDATA_STACK_SIZE exceeded).
  // GATE by ENABLED APP: only serve seeds whose table belongs to a currently-enabled scraper.
  // p2p_active_seeds (loadActiveSeeds) persists seed ids from when an app WAS enabled — so a DISABLED
  // app's old seeds (e.g. yad2 after the user disabled it) were still being activated and SERVED,
  // re-dumping its 691k-row tables to peers and starving FB capture.
  // Fetch the enabled-app table set AUTHORITATIVELY from the worker (snap:tables → refreshSnapshotTables
  // via enabledScraperRuntimes), NOT the imported SNAPSHOT_TABLES constant — that constant is populated
  // asynchronously and was still EMPTY here on boot (activation races the worker's refresh), so keying
  // the gate on it went permissive and served yad2 anyway. Only go permissive if the worker genuinely
  // reports zero enabled tables (no app loaded). A disabled app's seeds simply aren't served until it's
  // re-enabled; they're retained, not deleted.
  let enabledTableSet = null;
  try {
    const tr = await _execWorker('snap:tables', {});
    const names = tr?.tables || (tr?.keyMeta || []).map(k => k.name) || [];
    if (names.length > 0) enabledTableSet = new Set(names);
    logMsg(`seed-serve gate: ${enabledTableSet ? enabledTableSet.size + ' enabled-app tables' : 'no enabled tables (permissive)'}`);
  } catch (e) { logMsg(`seed-serve gate: snap:tables failed (${e.message}) — permissive`); }
  let _gatedSeeds = 0;
  // SMALLEST TABLES FIRST (dev-b, 2026-10-09). Activation runs one seed at a time; a seed with no build-cache
  // entry (first start after a wipe, a freshly re-cut seed) streams its WHOLE table. In id order the 4.7M/
  // 3.9M-row yad2 seeds went first, so the IG/FB seeds (incl. IG likers) waited hours behind them — 7 of 30
  // served for days. Ascending row count serves most tables within minutes; the giants come last.
  allToActivate.sort((a, b) => (seedMetaMap.get(a)?.row_count ?? Infinity) - (seedMetaMap.get(b)?.row_count ?? Infinity));
  let _coldRanges = 0;
  for (const id of allToActivate) {
    const meta = seedMetaMap.get(id);
    if (!meta) continue;
    // CLOSED RANGE SEEDS ARE COLD (docs/P2P-RANGE-SEEDS.md D8): their cache is kept, but they are not activated at
    // boot (p2p_active_seeds may still list one that used to be the tail). Served on demand once CL-9 lands.
    if (Number(meta.range_closed) === 1) { _coldRanges++; continue; }
    if (meta.retired_at) continue;   // re-seeded at boot (autoCreateSeeds) — p2p_active_seeds still lists it
    if (enabledTableSet && meta.table_name && !enabledTableSet.has(meta.table_name)) {
      _gatedSeeds++;
      if (_gatedSeeds <= 3) logMsg(`↑ seed #${id} (${meta.table_name}) belongs to a DISABLED app — not serving`);
      continue;
    }
    try {
      await activateSeed(id, meta);
    } catch (err) {
      logMsg(`↑ failed to activate seed #${id}: ${err.message}`);
    }
    // Brief yield between seeds — lets queued heartbeat/catalog messages drain
    // and avoids sustained WASM stack pressure.
    await new Promise(r => setTimeout(r, 100));
  }

  seedActivationDone = true;
  // Prune caches of seeds that no longer EXIST (retired/deleted) — keep-set = every LIVE seed, not just the activated
  // ones: closed range seeds are live but cold, and their caches are what makes them cheap to serve later.
  try {
    const lr = await _execWorker('snap:seed-list', {});
    if (Array.isArray(lr?.seeds)) syncClosedRanges(lr.seeds);
    const liveIds = (Array.isArray(lr?.seeds) ? lr.seeds : []).map((s) => s.id);
    if (liveIds.length) seedCachePrune(liveIds).catch(() => {});
  } catch {}
  if (_coldRanges) logMsg(`range seeds: ${_coldRanges} closed range(s) kept cold (cache retained)`);
  if (_gatedSeeds > 0) logMsg(`seed-serve gate: skipped ${_gatedSeeds} seed(s) of disabled apps (not served)`);
  logMsg(`P2P node ready: ${activeTorrents.size} seeds active, ${analyzeResults.size} prior results, ${completedDlKeys.size} completed keys`);
  // Now that all seeds are active, schedule any pending auto-downloads
  scheduleAutoDownloads();
  // Run first auto-reseed check now that the worker queue is free
  autoReseedCheck().catch(err => logMsg(`auto-reseed initial check failed: ${err.message}`));
}

export { init, handleMessage, getState };
