# P2P Snapshot Exchange: Architecture Research

Research into decentralized, censorship-resistant data exchange between extension
instances for sharing snapshot dumps.

**Requirements:**
- Discovery of other users and what snapshots they offer
- Download snapshots from peers, offer your own for upload
- Resilient to takedown — no single point of failure
- Runs inside a Chrome MV3 extension (offscreen document + service worker)
- Transfers are large (100MB–1GB+ zstd-compressed JSONL files)

---
	
## Table of Contents

1. [Chrome MV3 Constraints](#1-chrome-mv3-constraints)
2. [Technology Survey](#2-technology-survey)
3. [Signaling & Peer Discovery](#3-signaling--peer-discovery)
4. [NAT Traversal](#4-nat-traversal)
5. [Architecture Candidates](#5-architecture-candidates)
6. [Resilience Analysis](#6-resilience-analysis)
7. [Recommended Architecture](#7-recommended-architecture)
8. [Open Questions & Risks](#8-open-questions--risks)
9. [Sources](#9-sources)

---

## 1. Chrome MV3 Constraints

All P2P architecture decisions are constrained by Chrome's Manifest V3 extension
model:

| Constraint                                   | Impact                                                                                 |
|----------------------------------------------|----------------------------------------------------------------------------------------|
| **No `RTCPeerConnection` in service worker** | WebRTC must run in an offscreen document or content script, not the background SW      |
| **Service worker killed after 5 min idle**   | Can't maintain persistent connections in the SW; must use offscreen doc                |
| **One offscreen document at a time**         | We already use one for PGlite — P2P must share it or use the same doc                  |
| **Offscreen doc lifetime (non-audio)**       | Currently no enforced limit — tested to survive 12+ hours. But Google may tighten this |
| **No raw TCP/UDP sockets**                   | Can't speak native BitTorrent protocol; limited to WebRTC, WebSocket, HTTP             |
| **`chrome.sockets` removed in MV3**          | The old `chrome.sockets.tcp/udp` APIs are gone; only web platform APIs remain          |
| **CORS restrictions**                        | Fetches from extension pages obey CORS unless `host_permissions` are declared          |

**Key implication:** The offscreen document is our execution environment. It already
hosts the PGlite web worker. WebRTC connections, WebSocket signaling, and torrent
logic would all need to run here (or in a dedicated web worker spawned from it).

---

## 2. Technology Survey

### 2.1 WebRTC Data Channels (Raw)

Direct browser-to-browser binary transfer over DTLS-encrypted data channels.

| Aspect              | Details                                                                              |
|---------------------|--------------------------------------------------------------------------------------|
| **Capacity**        | Reliable, ordered channels; Chrome limits individual messages to ~256KB (must chunk) |
| **Encryption**      | DTLS mandatory — all data encrypted in transit                                       |
| **NAT traversal**   | Requires STUN for ~80% of connections; TURN relay for the rest (~20%)                |
| **Signaling**       | Needs an out-of-band mechanism to exchange SDP offers/answers                        |
| **Persistence**     | Connection dies if either peer closes/reloads; no resumption                         |
| **Browser support** | Chrome, Firefox, Safari, Edge — universal                                            |

**Verdict:** Excellent transport layer. The question is how to discover peers and
exchange signaling data without a central server.

### 2.2 WebTorrent

BitTorrent protocol reimplemented over WebRTC data channels. The most mature
browser P2P file transfer library.

| Aspect               | Details                                                                                   |
|----------------------|-------------------------------------------------------------------------------------------|
| **Protocol**         | Standard BitTorrent wire protocol (pieces, have/bitfield, choke/unchoke) over WebRTC      |
| **Peer discovery**   | WebSocket-based trackers (wss://); DHT not available in browser                           |
| **Seeding**          | `client.seed(files)` creates a torrent and returns a magnet URI                           |
| **Downloading**      | `client.add(magnetURI)` joins the swarm and downloads                                     |
| **Chunking**         | Built-in piece-based transfer with integrity verification (SHA-1 per piece)               |
| **Resumption**       | Can resume partial downloads if the same torrent is re-added                              |
| **Hybrid**           | Desktop clients (qBittorrent/Deluge with libtorrent, Brave browser) can bridge WebRTC↔TCP |
| **Mutable torrents** | BEP 46 — update where a magnet link points using ed25519 keypair + DHT                    |
| **npm**              | `webtorrent` — 178 dependents, actively maintained (v3.0.16)                              |

**Verdict:** Best fit for large file transfers. Built-in integrity checking, chunked
transfer, swarm mechanics. The tracker dependency is the resilience weakness.

### 2.3 Trystero

Serverless WebRTC matchmaking library that piggybacks on existing decentralized
networks for signaling.

| Aspect                   | Details                                                                                   |
|--------------------------|-------------------------------------------------------------------------------------------|
| **Signaling strategies** | BitTorrent trackers, Nostr relays, MQTT brokers, IPFS, Supabase, Firebase, self-hosted WS |
| **API**                  | Room-based: `joinRoom(config, roomId)` → peers auto-discover each other                   |
| **Data**                 | Signaling only touches the strategy medium; actual data is direct WebRTC (E2E encrypted)  |
| **Redundancy**           | Configurable: connect to N relay endpoints simultaneously                                 |
| **Custom relays**        | Can specify your own tracker/relay/broker URLs                                            |
| **Scalability**          | Struggles with many simultaneous peers (WebRTC mesh = O(N^2) connections)                 |
| **npm**                  | `trystero` v0.23.0, MIT, works in Node/Deno/Bun too                                       |

**Verdict:** Ideal for peer discovery and signaling — especially the multi-strategy
redundancy. Not designed for large file transfer (no chunking/integrity), but
excellent as a discovery/catalog layer on top of WebTorrent for actual transfers.

### 2.4 libp2p (js-libp2p)

The networking stack behind IPFS. Modular protocol suite for P2P applications.

| Aspect             | Details                                                     |
|--------------------|-------------------------------------------------------------|
| **Transports**     | WebSocket, WebTransport, WebRTC (browser); TCP, QUIC (Node) |
| **Peer discovery** | DHT (Kademlia), mDNS, bootstrap nodes, pubsub-based         |
| **Encryption**     | Noise Protocol or TLS 1.3 on all connections                |
| **NAT traversal**  | AutoNAT, relay (Circuit Relay v2), hole punching            |
| **Pub/Sub**        | GossipSub — decentralized message broadcasting              |
| **Complexity**     | Heavy dependency tree; significant bundle size              |
| **npm**            | `libp2p` — actively maintained by Protocol Labs             |

**Verdict:** Most comprehensive P2P stack, but heavyweight. The bundle size and
complexity are concerns for a Chrome extension. Could be used selectively (e.g.,
just the GossipSub or DHT modules).

### 2.5 Nostr Protocol

"Notes and Other Stuff Transmitted by Relays" — decentralized event publishing
over WebSocket relays.

| Aspect                    | Details                                                                |
|---------------------------|------------------------------------------------------------------------|
| **Architecture**          | Client ↔ multiple relays (simple WebSocket JSON servers)               |
| **Identity**              | Ed25519 keypair; pubkey = identity, privkey signs all events           |
| **Events**                | JSON objects: `{id, pubkey, created_at, kind, tags, content, sig}`     |
| **Relay redundancy**      | Hundreds of active public relays; user connects to many simultaneously |
| **Censorship resistance** | Any relay can be run by anyone; losing one relay doesn't lose data     |
| **Data model**            | Events are append-only, signed, tamperproof                            |
| **Custom event kinds**    | Extensible — define your own event types (NIPs)                        |
| **Adoption**              | Backed by Jack Dorsey ($10M in 2025); Edward Snowden endorsement       |

**Verdict:** Excellent for a catalog/availability layer — publish "I have snapshots
X, Y, Z available" as signed Nostr events. Not suitable for bulk data transfer
(relays are not designed for large binary payloads).

### 2.6 GunDB

Decentralized, offline-first, real-time graph database with P2P sync.

| Aspect          | Details                                                                        |
|-----------------|--------------------------------------------------------------------------------|
| **Sync model**  | CRDT-based conflict resolution; multi-master replication                       |
| **Transport**   | WebSocket relay peers; browser peers sync through relays                       |
| **Encryption**  | SEA module (ECDSA signing, ECDH key exchange, AES-GCM encryption)              |
| **Persistence** | IndexedDB in browser, file system in Node                                      |
| **Limitations** | Relay-dependent for discovery; sync issues after long disconnections; no oplog |

**Verdict:** Interesting for metadata sync (catalog of available snapshots), but
not suitable for large file transfers. The relay dependency and sync reliability
issues are concerns.

### 2.7 Yjs + y-webrtc

CRDT framework with WebRTC provider for peer-to-peer state synchronization.

| Aspect         | Details                                                                 |
|----------------|-------------------------------------------------------------------------|
| **Data model** | Shared CRDT types (Map, Array, Text) with automatic conflict resolution |
| **Transport**  | y-webrtc for P2P; y-websocket for server-mediated                       |
| **Signaling**  | Public signaling servers available; encrypted signaling option          |
| **Use case**   | Real-time collaborative editing, not bulk file transfer                 |

**Verdict:** Overkill for our use case. Good for live collaborative state, not for
one-shot file transfers.

### 2.8 Kademlia DHT over WebRTC

Browser-native distributed hash table implementations.

| Aspect        | Details                                                                    |
|---------------|----------------------------------------------------------------------------|
| **Projects**  | kademlia-webrtc, webrtc-kademlia, WebDHT (IEEE paper)                      |
| **Maturity**  | Research/prototype stage; no production-grade browser DHT exists           |
| **Bootstrap** | Still needs initial seed nodes (WebSocket or hardcoded peers)              |
| **NAT**       | WebRTC handles NAT traversal, but DHT maintenance needs stable connections |

**Verdict:** Theoretically ideal for fully decentralized peer discovery, but no
production-ready browser implementation exists. The service worker lifecycle makes
maintaining a DHT routing table very difficult.

---

## 3. Signaling & Peer Discovery

The hardest problem: how do peers find each other without a central server?

### Options ranked by decentralization:

| Method | Centralization | Resilience | Complexity |
|---|---|---|---|
| **Custom WebSocket server** | Fully centralized | Single point of failure | Low |
| **Public WebTorrent trackers** | Semi-decentralized (multiple independent trackers) | Good — many exist, easy to add more | Low |
| **Nostr relays** | Highly decentralized (hundreds of relays, anyone can run one) | Excellent — losing relays doesn't matter | Medium |
| **MQTT public brokers** | Semi-decentralized | Moderate | Low |
| **BitTorrent DHT** | Fully decentralized | Excellent — millions of nodes | Not available in browser (no UDP) |
| **Browser Kademlia DHT** | Fully decentralized | Poor — fragile in browser env | High, immature |
| **Manual exchange** | N/A | N/A | Zero |

### Recommended: Multi-strategy signaling via Trystero

Trystero's multi-strategy approach provides the best resilience:

1. **Primary: Nostr relays** — hundreds of independent relays, anyone can run one,
   highly censorship-resistant. Trystero default.
2. **Fallback: BitTorrent trackers** — large number of public WebSocket trackers
   (openwebtorrent-tracker, etc.). Used by WebTorrent ecosystem.
3. **Fallback: MQTT brokers** — public MQTT brokers (HiveMQ, EMQX public instances).
4. **Escape hatch: Self-hosted WebSocket relay** — trivial to deploy (single
   Node.js process), can be moved to any hosting.

If any single strategy is blocked, the others continue to work. An attacker would
need to simultaneously block Nostr relays, BitTorrent trackers, AND MQTT brokers
to prevent peer discovery.

---

## 4. NAT Traversal

WebRTC handles NAT traversal via ICE (Interactive Connectivity Establishment):

| Component | Role | Decentralized? |
|---|---|---|
| **STUN server** | Discovers public IP/port; stateless, lightweight | Semi — Google operates free ones; easy to self-host |
| **TURN relay** | Relays traffic when direct connection fails (~20% of cases) | Centralized and expensive (bandwidth cost) |

### STUN options (free, public):
- `stun:stun.l.google.com:19302` (Google)
- `stun:stun.services.mozilla.com` (Mozilla)
- Multiple others listed at openrelayproject.org

### TURN options:
- **Open Relay Project** — 20GB/month free TURN on ports 80/443
- **Self-hosted coTURN** — open-source, deploy on any VPS
- **Metered.ca** — managed service with free tier

### Resilience consideration:
STUN servers are lightweight and easily self-hosted. TURN is the bigger dependency,
but is only needed for ~20% of connections (corporate NATs, symmetric NAT). For a
small user community where most peers are on residential connections, STUN alone
may suffice for 80%+ of connections.

---

## 5. Architecture Candidates

### Architecture A: WebTorrent-Only

```
Peer A                          Peer B
┌─────────────────┐             ┌─────────────────┐
│ Offscreen Doc    │             │ Offscreen Doc    │
│ ┌─────────────┐ │  WebRTC     │ ┌─────────────┐ │
│ │ WebTorrent  │◄├─────────────┤►│ WebTorrent  │ │
│ │ client      │ │  (data ch.) │ │ client      │ │
│ └──────┬──────┘ │             │ └──────┬──────┘ │
│        │ seed() │             │        │ add()  │
│        ▼        │             │        ▼        │
│   OPFS files    │             │   OPFS files    │
└─────────────────┘             └─────────────────┘
         │                               │
         └──────── WSS trackers ─────────┘
                  (signaling only)
```

- Peer A creates a torrent from OPFS dump files → gets magnet URI
- Shares magnet URI out-of-band (manual copy, or via a Nostr event)
- Peer B adds the magnet URI → WebTorrent downloads over WebRTC
- Tracker is only used for signaling (SDP exchange), not data

**Pros:** Simple, proven, integrity-checked (SHA-1 per piece), resumable.
**Cons:** No built-in peer/catalog discovery; magnet URI exchange is manual unless
combined with a catalog layer.

### Architecture B: Trystero Discovery + WebTorrent Transfer

```
                    ┌─────────────────────┐
                    │   Nostr / BT / MQTT  │
                    │   (signaling layer)  │
                    └──────────┬──────────┘
                               │
              Trystero rooms (catalog exchange)
                               │
         ┌─────────────────────┼─────────────────────┐
         ▼                     ▼                     ▼
    ┌─────────┐          ┌─────────┐          ┌─────────┐
    │ Peer A  │          │ Peer B  │          │ Peer C  │
    │         │          │         │          │         │
    │ catalog │◄────────►│ catalog │◄────────►│ catalog │
    │ {table, │ Trystero │ {table, │ Trystero │ {table, │
    │  magnet}│  (WebRTC)│  magnet}│  (WebRTC)│  magnet}│
    │         │          │         │          │         │
    │ WT seed │◄────────►│ WT add  │          │ WT seed │
    └─────────┘ WebRTC   └─────────┘          └─────────┘
                (bulk transfer via WebTorrent)
```

Two layers:
1. **Discovery layer (Trystero):** All peers join a known room. Each peer
   broadcasts a signed catalog of available snapshots (table name, row count,
   time range, magnet URI). Trystero handles peer discovery across Nostr/BT/MQTT.
2. **Transfer layer (WebTorrent):** When a peer wants a snapshot, it adds the
   magnet URI from the catalog. WebTorrent handles chunked, integrity-verified
   transfer over WebRTC data channels.

**Pros:** Fully decentralized discovery + proven bulk transfer. Multi-strategy
signaling for resilience. Catalog is just small JSON over Trystero's WebRTC
channels.
**Cons:** Two libraries to maintain. Trystero's WebRTC mesh doesn't scale past
~20-30 simultaneous peers (but for our use case this is likely fine).

### Architecture C: Nostr Catalog + WebTorrent Transfer

```
Nostr Relays (100s)                    WebTorrent Trackers
┌──────────────────┐                   ┌──────────────────┐
│ Event kind:30078 │                   │ WSS trackers     │
│ {                │                   │ (SDP signaling)  │
│   table,         │                   └────────┬─────────┘
│   rows,          │                            │
│   timeRange,     │                     WebRTC data channels
│   magnetURI,     │                            │
│   size           │              ┌─────────────┼─────────────┐
│ }                │              ▼             ▼             ▼
└────────┬─────────┘         ┌────────┐   ┌────────┐   ┌────────┐
         │                   │ Peer A │   │ Peer B │   │ Peer C │
    Subscribe to             │ seed   │   │ leech  │   │ seed   │
    events by tag            └────────┘   └────────┘   └────────┘
```

- Each peer has a Nostr keypair (ed25519)
- When a peer dumps snapshots, it publishes a Nostr event (replaceable, kind 30078)
  listing available tables + magnet URIs
- Other peers subscribe to these events and see what's available
- To download, they use the magnet URI with WebTorrent
- The Nostr identity also provides authentication — you can verify who published what

**Pros:** Nostr is purpose-built for this kind of signed, decentralized publishing.
Hundreds of relays. Events are cryptographically signed. Natural catalog/discovery
model. WebTorrent handles bulk transfer.
**Cons:** Requires a Nostr client library (lightweight — just WebSocket + JSON +
ed25519). Two separate systems to manage. Peer must be online and seeding for
WebTorrent to work.

### Architecture D: Pure WebRTC (Manual/QR Code Exchange)

The "zero infrastructure" option:
- Peer A generates an SDP offer, encodes it as a URL/QR code
- Peer B scans/pastes it, generates an SDP answer
- Direct WebRTC data channel established
- Transfer snapshot files over the channel

**Pros:** Zero server dependency. Truly peer-to-peer.
**Cons:** Terrible UX. No discovery. Requires manual SDP exchange. No NAT
traversal without STUN. Not practical for more than 2 users.

---

## 6. Resilience Analysis

Evaluating each architecture against takedown vectors:

| Threat | Arch A (WT only) | Arch B (Trystero+WT) | Arch C (Nostr+WT) |
|---|---|---|---|
| **Tracker/relay blocked** | Single point of failure | Multi-strategy: Nostr, BT, MQTT | Nostr has 100s of relays; WT trackers also redundant |
| **DNS seizure** | Trackers use WSS with domain names | Same, but multiple fallback strategies | Nostr relays at many domains; can use IP directly |
| **IP blocking** | Tracker IPs blocked = no signaling | Multiple strategy IPs harder to block all | Hundreds of relay IPs globally |
| **DPI (deep packet inspection)** | WSS looks like HTTPS (port 443) | Same — all signaling over WSS/HTTPS | Same |
| **Extension store removal** | All architectures affected equally | Same | Same |
| **Peer goes offline** | Torrent dies (no seeders) | Same — need at least 1 seeder | Same |
| **Protocol-level blocking** | WebRTC fingerprinting possible | Same | Same |
| **Legal/DMCA** | Tracker operators pressured | Nostr relays are ephemeral; BT trackers replaceable | Nostr events signed by pseudonymous keys |

### Key resilience features:

1. **Multi-strategy signaling** (Arch B, C) — hardest to block because you'd need
   to block Nostr AND BitTorrent AND MQTT simultaneously
2. **User-configurable relays** — if defaults are blocked, users can add their own
   relay/tracker/broker URLs
3. **No data on relays** — signaling networks only carry SDP offers and small
   catalog JSON; actual snapshot data is direct P2P over WebRTC
4. **Cryptographic identity** — Nostr keypairs or WebTorrent infohashes provide
   tamperproof content addressing
5. **Any peer can seed** — once a peer has downloaded a snapshot, they can re-seed
   it, creating swarm redundancy

---

## 7. Recommended Architecture

**Architecture B (Trystero + WebTorrent)** or **Architecture C (Nostr + WebTorrent)**,
depending on UX preference.

### Why Trystero + WebTorrent (recommended for simplicity):

```
┌─────────────────────────────────────────────────────────┐
│                    Offscreen Document                    │
│                                                         │
│  ┌──────────────┐    ┌──────────────┐                  │
│  │  Trystero     │    │  WebTorrent  │                  │
│  │  (discovery)  │    │  (transfer)  │                  │
│  │              │    │              │                  │
│  │  Join room   │    │  seed()      │                  │
│  │  Broadcast   │    │  add()       │                  │
│  │  catalog     │    │  on('done')  │                  │
│  └──────┬───────┘    └──────┬───────┘                  │
│         │                    │                          │
│         │ catalog JSON       │ file chunks              │
│         ▼                    ▼                          │
│  ┌──────────────────────────────────────┐              │
│  │         WebRTC Data Channels         │              │
│  └──────────────────────────────────────┘              │
│         │                    │                          │
│  ┌──────┴───────┐    ┌──────┴───────┐                  │
│  │ Nostr relays │    │ WT trackers  │                  │
│  │ BT trackers  │    │ (signaling)  │                  │
│  │ MQTT brokers │    │              │                  │
│  └──────────────┘    └──────────────┘                  │
│                                                         │
│  ┌──────────────────────────────────────┐              │
│  │          OPFS (snapshot files)        │              │
│  └──────────────────────────────────────┘              │
└─────────────────────────────────────────────────────────┘
```

### Implementation outline:

#### Phase 1: Catalog Exchange (Trystero)

1. Define a room ID derived from a shared secret or app identifier
   (e.g., `yad2-snap-v1`)
2. On entering the Snapshots tab, join the Trystero room
3. Broadcast your catalog: `{ peerId, tables: [{ name, rows, timeRange, size, magnetURI }] }`
4. Listen for other peers' catalogs
5. Display a "Network" view showing all discovered peers and their available snapshots

#### Phase 2: File Transfer (WebTorrent)

1. When user dumps snapshots, also `client.seed()` the output files → get magnet URIs
2. Include magnet URIs in the catalog broadcast
3. When user wants to download a peer's snapshot:
   - `client.add(magnetURI)` → WebTorrent handles peer connection, chunking, verification
   - Write received file to OPFS `snap-transfer/` directory
   - Proceed with existing analyze → ingest flow
4. User automatically becomes a seeder of anything they've downloaded

#### Phase 3: Persistence & Seeding

1. Keep WebTorrent client alive in the offscreen document
2. On extension startup, re-seed any previously-dumped snapshots
3. Store catalog in `chrome.storage.local` for fast startup
4. Periodically re-announce to Trystero room

### Dependencies:

| Package | Size (minified) | Purpose |
|---|---|---|
| `trystero` | ~15KB | Peer discovery, catalog exchange |
| `webtorrent` | ~350KB | Torrent-based file transfer |

Both are well-maintained, MIT-licensed, and browser-compatible.

### Configuration surface for users:

```js
// Exposed in settings UI
{
  // Trystero signaling
  nostrRelays: ['wss://relay.damus.io', 'wss://nos.lol', ...],
  btTrackers: ['wss://tracker.openwebtorrent.com', ...],
  mqttBrokers: ['wss://broker.hivemq.com:8884/mqtt'],

  // WebRTC
  stunServers: ['stun:stun.l.google.com:19302'],
  turnServers: [], // optional

  // Room
  roomId: 'yad2-snap-v1',  // or a shared secret
}
```

Users can add their own relays/trackers if defaults are blocked.

---

## 8. Open Questions & Risks

### Technical risks:

1. **Offscreen document stability** — Google may tighten lifetime restrictions
   in the future. If they enforce a timeout for `WORKERS` reason, P2P connections
   would be interrupted. Mitigation: keep-alive via periodic `chrome.runtime`
   messages.

2. **Seeding requires the extension to be open** — if no peers are seeding a
   snapshot, it's unavailable. Mitigation: bridge nodes (a VPS running
   webtorrent-hybrid that re-seeds popular snapshots over both WebRTC and TCP).

3. **WebRTC mesh scalability** — Trystero creates O(N^2) WebRTC connections
   for catalog exchange. Fine for <20 peers; problematic beyond that. For larger
   networks, would need to switch to a gossip protocol or hierarchical structure.

4. **Content addressability** — WebTorrent magnet URIs change when file content
   changes (different infohash). Mutable torrents (BEP 46) could help but add
   complexity.

### UX risks:

5. **Availability** — P2P only works when peers are online simultaneously.
   Unlike a server, there's no guarantee that a snapshot is available when you
   want it. Mitigation: super-seeders (bridge nodes), or a "request" mechanism
   where you signal interest and get notified when a seeder comes online.

6. **Trust** — How do you know a peer's snapshot is authentic? The data is
   self-describing (table names, timestamps), but there's no cryptographic proof
   of correctness. Nostr-signed catalogs at least prove who published them.

### Legal risks:

8. **Tracker/relay operators** — While our data is innocuous (real estate and
   vehicle listing metadata), using BitTorrent infrastructure could trigger
   automated legal systems. The data never touches the trackers (only SDP
   signaling does), but this is worth noting.

---

## 9. Sources

### WebRTC & Data Channels
- [MDN: Using WebRTC Data Channels](https://developer.mozilla.org/en-US/docs/Web/API/WebRTC_API/Using_data_channels)
- [web.dev: WebRTC Data Channels](https://web.dev/webrtc-datachannels/)
- [Chrome WebRTC Guide 2025](https://www.videosdk.live/developer-hub/webrtc/webrtc-chrome)

### WebTorrent
- [WebTorrent](https://webtorrent.io/) — [GitHub](https://github.com/webtorrent/webtorrent) — [FAQ](https://webtorrent.io/faq)
- [bittorrent-tracker](https://github.com/webtorrent/bittorrent-tracker)
- [libtorrent adds WebTorrent support](https://feross.org/libtorrent-webtorrent/)
- [Mutable WebTorrent (BEP 46)](https://github.com/RangerMauve/mutable-webtorrent)
- [Bitford: BitTorrent in Chrome](https://github.com/astro/bitford)

### Trystero
- [Trystero](https://trystero.dev/) — [GitHub](https://github.com/dmotz/trystero)
- [y-webrtc-trystero](https://github.com/WinstonFassett/y-webrtc-trystero)

### Decentralized Peer Discovery
- [Peer Exchange Protocol (PXP)](https://github.com/mappum/peer-exchange)
- [PeerSuite: WebRTC Mesh + DHT](https://dev.to/j3rryh0well/building-peersuite-webrtc-mesh-networks-and-zero-trust-architecture-4f0h)
- [WebRTC Swarms (MDPI 2025 paper)](https://www.mdpi.com/1999-5903/18/1/13)
- [WebRTC without a signaling server](https://blog.printf.net/articles/2013/05/17/webrtc-without-a-signaling-server/)

### Kademlia DHT in Browser
- [kademlia-webrtc](https://github.com/louismullie/kademlia-webrtc)
- [WebRTC-DHT (Jan 2026)](https://lakshyajeet.in/building-a-kademlia-dht-over-webrtc/)
- [WebDHT (IEEE)](https://ieeexplore.ieee.org/document/10013537/)

### libp2p
- [libp2p](https://libp2p.io/) — [js-libp2p](https://github.com/libp2p/js-libp2p)
- [WebPEER.js](https://webpeer.js.org/)

### Nostr
- [Nostr Protocol](https://nostr.com/) — [GitHub](https://github.com/nostr-protocol/nostr)
- [What is Nostr](https://nostr.how/en/what-is-nostr)

### GunDB
- [GunDB](https://gun.eco/) — [GitHub](https://github.com/amark/gun) — [npm](https://www.npmjs.com/package/gun)

### Yjs
- [Yjs](https://yjs.dev/) — [y-webrtc](https://github.com/yjs/y-webrtc)

### Chrome MV3 Constraints
- [chrome.offscreen API](https://developer.chrome.com/docs/extensions/reference/api/offscreen)
- [Offscreen Documents in MV3](https://developer.chrome.com/blog/Offscreen-Documents-in-Manifest-v3)
- [Service worker lifecycle issues](https://github.com/w3c/webextensions/issues/51)
- [Use cases not served by service workers](https://github.com/w3c/webextensions/issues/72)

### Hyperswarm
- [Hyperswarm](https://github.com/holepunchto/hyperswarm) — [HyperDHT](https://github.com/holepunchto/hyperdht)

### NAT Traversal
- [Free STUN/TURN servers](https://dev.to/aprogrammer22/list-of-free-stun-and-turn-servers-open-relay-project-3a70)
- [Open Relay Project](https://www.metered.ca/tools/openrelay/)
- [STUN vs TURN](https://getstream.io/resources/projects/webrtc/advanced/stun-turn/)
