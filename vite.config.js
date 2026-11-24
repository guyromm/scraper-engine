import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import webExtension from 'vite-plugin-web-extension';
import { writeFileSync, renameSync, rmSync, mkdirSync, existsSync, readFileSync, readdirSync, statSync } from 'fs';
import { join, resolve } from 'path';
import { execSync } from 'child_process';

const ROOT = resolve(import.meta.dirname || '.');
const DIST = join(ROOT, 'dist');
const DIST_TMP = join(ROOT, 'dist._tmp');

// ONE build stamp per build, computed at config load. Shared by (a) build-stamp.txt (the
// auto-reload poller) and (b) a `define`d constant baked into the code, so the running worker
// can write its OWN build id to _meta (readable via ./psql — the reliable "which revision is
// live" signal, no CDP). Both use the SAME value so file-stamp and code-stamp always agree.
const BUILD_STAMP = Date.now().toString();

// THE GIT SHA THIS BUILD WAS MADE FROM (2026-08-04). BUILD_STAMP is a timestamp — it says WHEN the
// running code was built but not WHAT it was built from, so it cannot be compared against the engine
// repo's HEAD. Without that comparison a user has no way to know their installed extension is behind
// the engine they are syncing from; the Apps view can only show the repo head, never "yours is old".
// Baked in as a `define` so the running SW can report it with no git, no shell, no CDP.
// Falls back to 'unknown' outside a git checkout (e.g. a consumer building from an unzipped dist).
const BUILD_SHA = (() => {
  try {
    return execSync('git rev-parse HEAD', { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString().trim().slice(0, 40) || 'unknown';
  } catch { return 'unknown'; }
})();

// WebTorrent and its dependencies mark many modules as `false` in their
// package.json "browser" field (bittorrent-dht, load-ip-set, mse.js, etc.).
// Vite replaces these with __vite-browser-external which breaks named imports.
// This plugin scans all relevant packages, collects browser-false mappings,
// and intercepts resolution to provide a proper empty module.
// WebTorrent and its dependencies require Node builtins (events, path) and
// mark several modules as `false` in their package.json "browser" field.
// This plugin handles both: (a) browser-false shimming and (b) scoped Node
// builtin polyfills — ONLY for WebTorrent's dependency tree, so PGlite and
// other packages are unaffected.
const BROWSER_FALSE_ID = '\0browser-false-shim';
// All packages in the WebTorrent/Trystero dependency tree that may import
// Node builtins.  Used to scope polyfill resolution so PGlite is unaffected.
const WT_PACKAGES = [
  'webtorrent', 'bittorrent-protocol', 'bittorrent-tracker', 'torrent-discovery',
  'bittorrent-dht', 'bittorrent-lsd', 'bittorrent-peerid', 'create-torrent',
  'parse-torrent', 'torrent-piece', 'ut_metadata', 'ut_pex', 'lt_donthave',
  '@thaunknown/simple-peer', '@thaunknown/simple-websocket', 'k-rpc',
  'k-rpc-socket', 'compact2string', 'chrome-dgram', 'chrome-dns', 'chrome-net',
  'load-ip-set', 'fs-chunk-store', '@silentbot1/nat-api', 'cpus',
  '@webtorrent/http-node', 'block-iterator', 'cache-chunk-store',
  'chunk-store-iterator', 'fsa-chunk-store', 'immediate-chunk-store',
  'memory-chunk-store', 'random-iterate', 'uint8-util', 'bencode',
  'trystero', '@trystero',
];
// Resolved paths to Node builtin polyfills (computed once at config time).
const EVENTS_PATH = join(ROOT, 'node_modules/events/events.js');
const PATH_BROWSERIFY_PATH = join(ROOT, 'node_modules/path-browserify/index.js');
function browserFalseShimPlugin() {
  // Map of package dir (in node_modules) → set of specifiers marked false
  const browserFalse = new Map();

  function scanPackage(pkgName) {
    try {
      const pkgJson = JSON.parse(
        readFileSync(join(ROOT, 'node_modules', pkgName, 'package.json'), 'utf8')
      );
      if (pkgJson.browser && typeof pkgJson.browser === 'object') {
        const falseEntries = new Set();
        for (const [key, val] of Object.entries(pkgJson.browser)) {
          if (val === false) falseEntries.add(key);
        }
        if (falseEntries.size > 0) browserFalse.set(pkgName, falseEntries);
      }
    } catch {}
  }

  // Check if an importer is within the WebTorrent dependency tree
  function isWtImporter(importer) {
    if (!importer) return false;
    for (const pkg of WT_PACKAGES) {
      if (importer.includes(`node_modules/${pkg}/`)) return true;
    }
    // Also match trystero
    if (importer.includes('node_modules/trystero/') || importer.includes('node_modules/@trystero')) return true;
    return false;
  }

  return {
    name: 'browser-false-shim',
    enforce: 'pre',

    buildStart() {
      for (const pkg of WT_PACKAGES) scanPackage(pkg);
    },

    resolveId(source, importer) {
      if (!importer) return;
      // (a) Browser-false shimming for WebTorrent packages
      for (const [pkg, specifiers] of browserFalse) {
        if (importer.includes(`node_modules/${pkg}/`) && specifiers.has(source)) {
          return BROWSER_FALSE_ID;
        }
      }
      // (b) Node builtin polyfills — only for WebTorrent's dep tree
      if (isWtImporter(importer)) {
        if (source === 'events') return EVENTS_PATH;
        if (source === 'path') return PATH_BROWSERIFY_PATH;
      }
    },

    load(id) {
      if (id === BROWSER_FALSE_ID) {
        // Provide a safe empty module. The default export is a Proxy that
        // returns no-op functions for any property access (handles cases
        // like `os.tmpdir()`, `crypto.randomBytes()`, etc.).
        return [
          'const noop = () => "";',
          'const handler = { get: (_, prop) => prop === "default" ? proxy : noop };',
          'const proxy = new Proxy({}, handler);',
          'export default proxy;',
          'export const Client = undefined;',
          'export const Server = undefined;',
          'export const nativeRC4 = false;',
          'export const MessageStreamEncryptor = undefined;',
        ].join('\n');
      }
    },
  };
}

// Chrome MV3 rejects filenames starting with "_" (reserved by the system).
// Rollup's commonjs plugin emits _commonjsHelpers.js; this plugin renames
// any such files in every build step's generateBundle hook.
function stripUnderscorePlugin() {
  return {
    name: 'strip-underscore-prefix',
    generateBundle(_, bundle) {
      // Collect renames: old path → new path
      const renames = [];
      for (const fileName of Object.keys(bundle)) {
        // Check if the basename (last path segment) starts with '_'
        const lastSlash = fileName.lastIndexOf('/');
        const basename = lastSlash >= 0 ? fileName.slice(lastSlash + 1) : fileName;
        if (!basename.startsWith('_')) continue;
        const safeName = basename.replace(/^_+/, 'x');
        const safe = lastSlash >= 0 ? fileName.slice(0, lastSlash + 1) + safeName : safeName;
        renames.push([fileName, safe]);
      }
      // Apply renames
      for (const [oldName, newName] of renames) {
        const chunk = bundle[oldName];
        chunk.fileName = newName;
        bundle[newName] = chunk;
        delete bundle[oldName];
      }
      // Rewrite imports/refs in all chunks and assets pointing to old names
      if (renames.length > 0) {
        for (const other of Object.values(bundle)) {
          if (other.type === 'chunk' && other.code) {
            for (const [oldName, newName] of renames) {
              other.code = other.code.replaceAll(oldName, newName);
            }
          }
          if (other.type === 'asset') {
            if (typeof other.source === 'string') {
              for (const [oldName, newName] of renames) {
                other.source = other.source.replaceAll(oldName, newName);
              }
            } else if (other.source instanceof Uint8Array) {
              let text = new TextDecoder().decode(other.source);
              let changed = false;
              for (const [oldName, newName] of renames) {
                if (text.includes(oldName)) {
                  text = text.replaceAll(oldName, newName);
                  changed = true;
                }
              }
              if (changed) other.source = new TextEncoder().encode(text);
            }
          }
        }
      }
    },
    // Post-write fixup: catch underscore refs that survived in worker assets
    // (Vite's worker sub-build finalizes code before the main generateBundle)
    writeBundle(options) {
      const outDir = options.dir || DIST_TMP;

      function walkFix(dir) {
        for (const entry of readdirSync(dir)) {
          const full = join(dir, entry);
          if (statSync(full).isDirectory()) { walkFix(full); continue; }
          if (!entry.endsWith('.js')) continue;
          const code = readFileSync(full, 'utf8');
          const fixed = code.replaceAll('__vite-browser-external', 'xvite-browser-external');
          if (fixed !== code) writeFileSync(full, fixed, 'utf8');
        }
      }
      walkFix(outDir);

      function walkRename(dir) {
        for (const entry of readdirSync(dir)) {
          const full = join(dir, entry);
          if (statSync(full).isDirectory()) { walkRename(full); continue; }
          if (entry.startsWith('_')) {
            renameSync(full, join(dir, entry.replace(/^_+/, 'x')));
          }
        }
      }
      walkRename(outDir);
    },
  };
}

// Build to a temp directory, then atomic-swap into dist/ so the running
// extension never sees a half-built state.  The final plugin in the chain
// writes the build stamp and performs the swap.
function atomicSwapPlugin() {
  let isLastStep = false;
  return {
    name: 'atomic-swap',
    // vite-plugin-web-extension calls multiple build steps.
    // writeBundle fires after each step writes its output.
    // We only swap on the very last step (manifest.json is written last).
    writeBundle(options, bundle) {
      // Detect final step: manifest.json appears in the bundle
      if (bundle['manifest.json']) {
        isLastStep = true;
      }
      if (!isLastStep) return;

      const outDir = options.dir || DIST_TMP;
      // Write the build stamp into the temp output (same value as the __BUILD_STAMP__ define).
      writeFileSync(join(outDir, 'build-stamp.txt'), BUILD_STAMP);

      // Atomic swap: dist → dist._old, dist._tmp → dist, rm dist._old
      const DIST_OLD = join(ROOT, 'dist._old');
      try { rmSync(DIST_OLD, { recursive: true, force: true }); } catch {}
      try {
        if (existsSync(DIST)) renameSync(DIST, DIST_OLD);
        renameSync(outDir, DIST);
        try { rmSync(DIST_OLD, { recursive: true, force: true }); } catch {}
        // Emit files.json: a recursive manifest of every packaged file, so the running
        // extension can enumerate + zip ITSELF for the "Download extension (.zip)"
        // self-distribution feature. Written into the final dist/ after the swap.
        try {
          const list = [];
          const walk = (dir, rel) => {
            for (const name of readdirSync(dir)) {
              const abs = join(dir, name), r = rel ? `${rel}/${name}` : name;
              if (statSync(abs).isDirectory()) walk(abs, r);
              else if (r !== 'files.json') list.push(r);
            }
          };
          walk(DIST, '');
          list.sort();
          writeFileSync(join(DIST, 'files.json'), JSON.stringify({ files: list, builtAt: Date.now() }));
        } catch (e) { console.warn('[files.json] emit failed:', e.message); }
      } catch (e) {
        console.error('[atomic-swap] swap failed:', e.message);
        // Attempt recovery: if dist doesn't exist, try renaming tmp back
        if (!existsSync(DIST) && existsSync(outDir)) {
          renameSync(outDir, DIST);
        }
      }
    },
  };
}


// TRYSTERO ANNOUNCE THROTTLE (2026-10-07). Trystero re-announces in EVERY joined room on EVERY relay
// every 5.333s (a hard-coded constant, no room option). With ~10 rooms x 5 relays that was ~230 Nostr
// EVENTs/minute — relay.damus.io BANNED us ("too many rate-limit violations") and nostr-pub.wellorder.net
// BLOCKED us ("spam not permitted"), so peers could no longer discover each other and P2P sync stopped.
// This patch (build-time, guarded) makes the steady interval configurable via
// globalThis.__TRYSTERO_ANNOUNCE_MS (p2p-node sets 30 min) and exposes each room's requeueAnnounce via
// globalThis.__trysteroRequeue so we re-announce IMMEDIATELY when we publish a new seed. The join-time
// warm-up burst (233/533/1333 ms) is untouched, so a freshly joined node is still found at once.
// If a Trystero upgrade changes these lines the build FAILS here rather than silently re-spamming.
function trysteroAnnounceThrottlePlugin() {
  // Trystero 0.26: the steady interval comes from announceScheduleIntervals (0.25: ctx.announceIntervals).
  const A = 'const currentInterval = announceScheduleIntervals[i] ?? announceIntervalMs;';
  const B = 'ctx.requeueAnnounce = () => {';
  return {
    name: 'trystero-announce-throttle',
    transform(code, id) {
      if (!/@trystero-p2p[\\/]core[\\/]dist[\\/]strategy\.mjs$/.test(id)) return null;
      if (!code.includes(A) || !code.includes(B)) {
        throw new Error('trystero-announce-throttle: strategy.mjs changed — re-verify the announce throttle patch');
      }
      return code
        // Our setting must WIN: Trystero pre-fills ctx.announceIntervals with its 5333ms default for every
        // relay at room start, so a `?? global` fallback never fired (first attempt — no effect at all).
        .replace(A, 'const currentInterval = globalThis.__TRYSTERO_ANNOUNCE_MS || (announceScheduleIntervals[i] ?? announceIntervalMs);')
        .replace(B, '(globalThis.__trysteroRequeue ||= []).push(() => { if (didLeaveRoom) return false; ctx.requeueAnnounce?.(); return true; });\n\t\t\t' + B);
    },
  };
}

// TRYSTERO OFFER RACE (2026-10-09). Recycling a pooled offer runs createOffer(true): rollback, then
// pc.restartIce(), then setLocalDescription(createOffer({iceRestart:true})). restartIce() makes Chrome fire
// negotiationneeded, whose handler starts a SECOND createOffer(false) with no makingOffer guard — the two
// offers race, gathering of the sent offer never starts, and once the peer's answer is applied
// (signaling → stable) the still-pending restart flag fires negotiationneeded AGAIN, replacing it with a fresh
// local offer nobody answers. Measured on dev-a (per-PC timeline in p2p-node.js): every pooled offer that
// dev-b answered died this way → "could not connect … after exchanging SDP" for hours. The explicit
// {iceRestart:true} offer already restarts ICE, so drop restartIce(), and ignore negotiationneeded while an
// offer is being made.
function trysteroOfferRacePlugin() {
  const A = 'if (typeof pc.restartIce === "function") pc.restartIce();';
  const B = 'pc.onnegotiationneeded = async () => createOffer(false);';
  return {
    name: 'trystero-offer-race',
    transform(code, id) {
      if (!/@trystero-p2p[\\/]core[\\/]dist[\\/]peer\.mjs$/.test(id)) return null;
      if (!code.includes(A) || !code.includes(B)) {
        throw new Error('trystero-offer-race: peer.mjs changed — re-verify the offer race patch');
      }
      return code
        .replace(A, '/* restartIce() dropped: createOffer({iceRestart:true}) below restarts ICE (trystero-offer-race) */')
        // + ignore it once a remote answer is applied (dev-b 2026-10-09 10:33, per-PC timeline): the restart's
        // queued negotiation-needed flag fired AFTER sRD(answer) — makingOffer already false — and an implicit
        // offer replaced the answered one in the same millisecond (sRD:ok → sLD(implicit)@stable). A data-only
        // PC with a remote description has nothing to renegotiate.
        .replace(B, 'pc.onnegotiationneeded = async () => { if (makingOffer || pc.currentRemoteDescription) return; return createOffer(false); };');
    },
  };
}

// TRYSTERO OFFER RECYCLE / STALE OFFER patches (2026-10-09) were REMOVED with the Trystero 0.26.0 upgrade
// (2026-11-09, board #1751): 0.26 has no prewarmed offer pool any more (offer-pool.mjs is gone, offers are made on
// demand and strategy.mjs no longer asks a pooled peer for an ICE-restart offer), so neither target exists.

export default defineConfig({
  // Bake the build stamp into the code so the worker can report the RUNNING revision to _meta
  // (readable via ./psql, no CDP). Same value as build-stamp.txt.
  define: {
    __BUILD_STAMP__: JSON.stringify(BUILD_STAMP),
    // The git sha this build came from — lets the running code compare itself to the engine
    // repo HEAD and tell the user their installed extension is out of date.
    __BUILD_SHA__: JSON.stringify(BUILD_SHA),
  },
  plugins: [
    trysteroAnnounceThrottlePlugin(),
    trysteroOfferRacePlugin(),
    browserFalseShimPlugin(),
    stripUnderscorePlugin(),
    svelte(),
    webExtension({
      manifest: 'manifest.json',
      additionalInputs: [
        // App-agnostic dashboard host: opens the enabled app's dashboard bundle (from its
        // DB package) inside the sandboxed iframe. The engine ships NO app UI — the old
        // src/dashboard/ (the yad2 UI) moved to apps/yad2/dashboard/ and travels in the
        // app's DB package as a single eval'd bundle.
        'src/dashboard-host/host.html',
        'src/dashboard-host/sandbox.html',
        // Per-app COMPUTE sandbox: the offscreen hosts this hidden iframe to run ORT (WASM) + the
        // app's compute bundle under the eval-capable 'sandbox' CSP (extension_pages can't). See
        // src/offscreen/compute-worker.js.
        'src/compute-host/sandbox.html',
        'src/offscreen/offscreen.html',
        // NOTE: app collectors (apps/<slug>/content/index.js) are NOT build inputs.
        // Apps propagate peer→peer as DB-store scraper repos and are instantiated from
        // the DB at runtime — the collector code is fetched via checkoutScraper(db,slug)
        // and registered through chrome.userScripts. It must NEVER be a compile-time
        // dependency: a peer that received an app purely over P2P has no apps/<slug>/ on
        // disk, and a hard input here (as apps/yad2/content/index.js once was) made the
        // engine build FAIL on such a peer. src/worker/scraper-runtime.js keeps an
        // import.meta.glob('../../apps/*/content/index.js') as a build-time FALLBACK only,
        // which tolerates zero matches — so the engine builds with or without apps/ present.
      ],
      skipManifestValidation: true,
      // Don't let the plugin auto-launch a browser via web-ext-run. Chrome is started
      // separately by the `chrome` tmux worker against dist/. The auto-launch is not only
      // redundant — in dev (watch) mode its closeBundle openBrowser races our atomicSwap:
      // the swap renames dist._tmp → dist first, then web-ext-run reads dist._tmp/
      // manifest.json and crashes with ENOENT, killing the vite worker.
      disableAutoLaunch: true,
    }),
    atomicSwapPlugin(),
  ],
  build: {
    outDir: DIST_TMP,
    emptyOutDir: true,
    // PGlite WASM files need to be handled as assets
    assetsInlineLimit: 0,
  },
  worker: {
    format: 'es',
    plugins: () => [stripUnderscorePlugin()],
  },
  // No global resolve.alias for events/path — those are scoped to the
  // WebTorrent dependency tree inside browserFalseShimPlugin's resolveId.
});
