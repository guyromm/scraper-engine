// Self-packaging: zip the extension's OWN bundled files into an installable .zip and
// hand it to the user's Downloads, so any existing user can spread the extension to a
// new user (who installs it via chrome://extensions → Load unpacked, after unzipping).
//
// How: the build emits dist/files.json (every packaged file path). At runtime we fetch
// that list, fetch each file via chrome.runtime.getURL (the extension can always read
// its own package), and JSZip them. No `downloads` permission needed — an <a download>
// blob URL triggers the save from the dashboard page.
import JSZip from 'jszip';

// Fetch the packaged file manifest produced at build time.
async function fetchFileList() {
  const url = chrome.runtime.getURL('files.json');
  const resp = await fetch(url);
  if (!resp.ok) throw new Error('files.json not found — rebuild the extension');
  const data = await resp.json();
  if (!Array.isArray(data.files) || !data.files.length) throw new Error('files.json is empty');
  return data.files;
}

/**
 * Build the extension .zip in-browser and trigger a download.
 * @param onProgress optional ({done,total,file}) callback
 * @returns { fileCount, bytes }
 */
export async function downloadExtensionZip(onProgress = null, { scope = null, trigger = true } = {}) {
  const files = await fetchFileList();
  const zip = new JSZip();
  let done = 0;
  const skipped = [];
  for (const path of files) {
    // Resilient: a file listed in files.json but absent from the package (e.g. a stale
    // files.json vs a renamed hashed asset) makes fetch() THROW "Failed to fetch" — which
    // must NOT abort the whole zip. Skip it and report, so the download still succeeds and
    // the missing files are named (instead of an opaque failure).
    try {
      const resp = await fetch(chrome.runtime.getURL(path));
      if (!resp.ok) { skipped.push(`${path} (${resp.status})`); continue; }
      zip.file(path, await resp.arrayBuffer());
    } catch (e) {
      skipped.push(`${path} (${e.message})`);
      continue;
    }
    done++;
    if (onProgress) onProgress({ done, total: files.length, file: path, skipped: skipped.length });
  }
  if (done === 0) {
    throw new Error(`could not read ANY packaged file — ${skipped.length} failed. First: ${skipped[0] || 'unknown'}. Rebuild the extension (files.json may be stale).`);
  }
  // CRITICAL: include files.json ITSELF in the zip. The build's files.json manifest
  // EXCLUDES its own path, so it's never in `files` above — but the packaged extension
  // needs files.json present so the INSTALLED consumer can self-package in turn (otherwise
  // it hits GET files.json → net::ERR_FILE_NOT_FOUND, the exact bug this fixes).
  try {
    const fj = await fetch(chrome.runtime.getURL('files.json'));
    if (fj.ok) zip.file('files.json', await fj.arrayBuffer());
  } catch { /* our own files.json — if unreadable, the zip still works, just not re-packageable */ }

  // Bundle the ENABLED APPS by pre-seeding auto-pull from THIS peer. The zip carries no app
  // CODE: bootstrap.json tells the fresh install to trust this peer PEER-WIDE, so on first P2P
  // connect it auto-pulls + enables our apps and auto-downloads their DATA (see synthBootstrap).
  // Same builder as buildConsumerZipFromStore, so which button was pressed never changes what the
  // recipient gets. (This used to be an inline copy that referenced an undefined `trustSecrets`:
  // the ReferenceError was caught as "could not read peer identity" and the zip shipped with NO
  // bootstrap at all.)
  const { bootstrap, warning: bootstrapWarning } = await synthBootstrap(scope);
  if (bootstrap) zip.file('bootstrap.json', JSON.stringify(bootstrap, null, 2));

  // STORE-level (no recompress) — the JS/WASM payload is already minified; DEFLATE
  // would burn CPU for little gain on a 6-7MB bundle.
  const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });

  // Version-stamped filename from the extension manifest.
  let version = '0';
  try { version = (chrome.runtime.getManifest?.().version) || '0'; } catch {}
  const name = `yad2-intercept-v${version}.zip`;

  if (trigger) triggerDownload(blob, name);
  return { blob, fileCount: done, bytes: blob.size, name, skipped, bootstrapWarning };
}

function triggerDownload(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

/**
 * Synthesize the consumer bootstrap.json: pre-seed peer-wide trust of THIS instance so a fresh
 * install auto-pulls+enables our apps AND downloads our data on first P2P connect. Shared by
 * downloadExtensionZip (running dist) and buildConsumerZipFromStore (DB-store engine dist).
 *
 * scope (optional) narrows what the consumer takes, for a viewer-only install (board #35):
 *   { apps: ['facebook'], tables: ['fb_profile_timeline_posts_snapshot'], trustGroups: false }
 * - apps: every OTHER app this peer has gets a disabled auto-pull row (autoPullDeny), which beats the
 *   peer-wide '*' row (most-specific wins), so only the listed apps are installed.
 * - tables: every other seeded table is written as { enabled: false } in autoDownload, since the code
 *   default auto-downloads every table of an enabled app from a trusted peer.
 * - pyramid: by DEFAULT (the maintainer 11-29, #37) every zip gets a NEW secret of its own (p2p:zip-create): the recipient trusts
 *   THIS install for code + data of the zip's apps and shares its own collected data back up to it; this install serves
 *   it only the zip's apps/tables and never takes code from it. Revocable per zip (Apps page). pyramid: false = no zip
 *   group (the recipient then trusts this peer by display name only and gets code, not data).
 * - trustGroups: the trust-group secrets go into the zip ONLY with trustGroups: true (board #37, #5006). Default: none,
 *   so the consumer trusts only this peer by display name. A secret is a credential; a zip that leaves this install
 *   must never carry it unless its builder explicitly asked for that (e.g. a zip for another install of their own).
 * Returns { bootstrap|null, warning|null }.
 */
async function synthBootstrap(scope = null) {
  try {
    // TRUST GROUPS: OPT-IN ONLY (board #37, #5006, 2026-11-27). With scope.trustGroups === true the zip carries this
    // install's shared trust secrets, so the recipient trusts (and is trusted by) every holder automatically. It used
    // to be opt-OUT, so the plain 'Download extension' button shipped every trust-group secret to whoever got the zip.
    // Read FIRST: they work even without a display name.
    let trustSecrets = [];
    if (scope?.trustGroups === true) {
      try { trustSecrets = (await chrome.runtime.sendMessage({ type: 'p2p:export-trust-secrets' }))?.secrets || []; } catch {}
    }
    const id = await chrome.runtime.sendMessage({ type: 'scraper:self-identity' });
    const label = id?.displayName;
    if (!label) {
      if (trustSecrets.length) return { bootstrap: { trustSecrets, generatedAt: Date.now(), note: 'Carries TRUST GROUP SECRETS — treat this file as a credential.' }, warning: null };
      return { bootstrap: null, warning: 'this peer has no P2P display name yet (P2P not connected) — zip will NOT auto-pull apps; connect P2P once, then re-download.' };
    }
    let autoDownload = {};
    try {
      const st = await chrome.runtime.sendMessage({ type: 'snap:tables' });
      for (const t of (st?.tables || [])) {
        autoDownload[t] = (!scope?.tables || scope.tables.includes(t)) ? { flavors: ['ids', 'data'] } : { enabled: false };
      }
      for (const t of (scope?.tables || [])) if (!autoDownload[t]) autoDownload[t] = { flavors: ['ids', 'data'] };
    } catch { /* no seeded tables / older worker — apps still auto-pull, data uses defaults */ }
    let autoPullDeny = [];
    if (scope?.apps) {
      const r = await chrome.runtime.sendMessage({ type: 'db:query', sql: `SELECT id FROM scraper WHERE id <> 'engine'`, params: [] });
      if (r?.error) throw new Error(`app list: ${r.error}`);
      autoPullDeny = (r?.rows || []).map(x => x.id).filter(slug => !scope.apps.includes(slug));
    }
    // LOG MASTER SECRET — pre-seeded ONLY when log sharing is enabled on THIS install.
    //
    // This is what makes the requirement work: one master secret in the zip, and per-scope keys are
    // DERIVED from it (HKDF, see shared/log-crypto.js), so apps installed on the recipient LATER —
    // apps that did not exist when this zip was built — are covered with no re-provisioning.
    //
    // TREAT A ZIP CARRYING THIS AS A CREDENTIAL. Anyone holding the file can decrypt logs from every
    // install that shares this secret. That is inherent to pre-seeding it so a fresh install works
    // unattended, and it is exactly why rotation exists (log:rotate-secret) and why a zip built with
    // sharing OFF carries no secret at all.
    // ALWAYS provision, regardless of whether sharing is enabled on THIS install.
    // The secret exists so the machine that BUILT the zip can read the resulting consumer's logs.
    // Gating it on the producer's own log_share_enabled conflated two unrelated things — whether we
    // publish OUR logs, versus whether we can read a consumer's — and silently produced undiagnosable
    // installs whenever that toggle happened to be off. log:export-secret mints one on demand.
    // scope.logShare === false (board #43, a zip for an OUTSIDE user): carry no log secret. The master secret is one per
    // distribution, shared by every zip built from this install, so an outsider holding it could pull and decrypt the
    // logs of every other consumer of this producer that shares logs. Without it his logs can't be pulled remotely either.
    // V2 (#308/6, doc:service-credentials, the maintainer 2026-11-20): a zip carries NO log secret any more, only the log
    // READERS' PUBLIC keys (log:export-readers). The consumer encrypts to those readers and signs with a key it
    // generates itself, so holding a zip lets nobody read anyone's logs, and each consumer is attributed and
    // revocable on its own (reader-side log_share_consumer). With no readers configured the zip carries nothing,
    // and log sharing stays off on that consumer.
    let logShare = null;
    if (scope?.logShare !== false) try {
      const rd = await chrome.runtime.sendMessage({ type: 'log:export-readers' });
      if (Array.isArray(rd?.readers) && rd.readers.length) logShare = { readers: rd.readers.map((r) => ({ id: r.id, publicJwk: r.publicJwk })) };
    } catch { /* older worker without log sharing — zip simply carries no log config */ }

    // ZIP GROUP (#37 pyramid, default on): a fresh secret for THIS zip only. The parent entry is stored here by
    // p2p:zip-create; the zip carries the child side. The secret is a credential of this one zip: the zip itself is.
    let zipGroup = null;
    if (scope?.pyramid !== false) {
      const z = await chrome.runtime.sendMessage({ type: 'p2p:zip-create', apps: scope?.apps || [], tables: scope?.tables || null, note: scope?.zipNote || null });
      if (z?.error || !z?.secret) throw new Error(`zip group: ${z?.error || 'no secret returned'}`);
      zipGroup = { zipId: z.zipId, secret: z.secret, apps: z.apps, tables: z.tables, parentName: z.parentName };
    }

    const bootstrap = {
      autoPullPeer: { peer_label: label, slug: '*', enabled: 1 },
      ...(zipGroup ? { zipGroup } : {}),
      // scope.peers: more producers' display names to trust the same way (board #43: a public-IP peer for a NATed user).
      ...(Array.isArray(scope?.peers) && scope.peers.length
        ? { extraPullPeers: scope.peers.filter(p => typeof p === 'string' && p && p !== label).map(p => ({ peer_label: p, slug: '*', enabled: 1 })) }
        : {}),
      autoDownload,
      ...(autoPullDeny.length ? { autoPullDeny } : {}),
      ...(scope ? { scope } : {}),
      // scope.view (board #44): per-app DEFAULT VIEW, e.g. {facebook: {label: '7 targets', pages: [urls]}}. Data from the zip
      // (never hard-coded in an app); the consumer stores it once at first boot and the app opens on it.
      ...(scope?.view && typeof scope.view === 'object' ? { view: scope.view } : {}),
      ...(logShare ? { logShare } : {}),
      ...(trustSecrets.length ? { trustSecrets } : {}),
      generatedAt: Date.now(),
      note: 'Fresh install auto-pulls + enables all enabled apps AND downloads all data from this peer on first P2P connect.'
          + (logShare ? ' Carries a LOG MASTER SECRET — treat this file as a credential.' : '')
          + (trustSecrets.length ? ' Carries TRUST GROUP SECRETS — treat this file as a credential.' : '')
          + (zipGroup ? ` Carries this zip's own share secret (zip ${zipGroup.zipId}): it shares data with ${label} both ways; revocable on its Apps page.` : ''),
    };
    return { bootstrap, warning: null };
  } catch (e) {
    return { bootstrap: null, warning: `could not read peer identity (${e.message}) — zip will not auto-pull apps.` };
  }
}

/**
 * BUILDLESS updated-engine consumer zip. Unlike downloadExtensionZip (which zips the CURRENTLY-
 * RUNNING dist via chrome.runtime.getURL), this sources the extension's built files from the
 * DB-STORE engine repo's committed dist/ at its current HEAD (scraper:package-consumer-zip →
 * checkoutScraper). So a peer that RECEIVED a newer engine over P2P can produce a loadable zip
 * carrying that NEW engine with NO build step — the whole point of committing dist into the engine
 * repo. The recipient loads it unpacked (dist contents are at the zip root) and runs the new code
 * WITHOUT losing OPFS data (a same-id unpacked reload preserves storage).
 *
 * @param {{ trigger?: boolean }} opts  trigger=true saves via <a download> (UI); false returns the blob (CDP/test).
 * @returns {{ blob, sha, fileCount, name, bootstrapWarning }}
 */
export async function buildConsumerZipFromStore({ trigger = true, scope = null } = {}) {
  const res = await chrome.runtime.sendMessage({ type: 'scraper:package-consumer-zip', slug: 'engine' });
  if (res?.error) throw new Error(res.error);
  if (!res?.files?.length) throw new Error('engine repo has no dist/ in the DB store — the producer must commit built dist into the engine repo and ./app engine push it');
  const zip = new JSZip();
  let hasFilesJson = false;
  for (const f of res.files) {
    zip.file(f.path, hexToBytes(f.hex));
    if (f.path === 'files.json') hasFilesJson = true;
  }
  if (!hasFilesJson) {
    // The committed dist should include files.json; if an older engine dist lacks it, the recipient
    // just can't re-package in turn — not fatal for loading. Warn via the return, don't abort.
  }
  const { bootstrap, warning } = await synthBootstrap(scope);
  if (bootstrap) zip.file('bootstrap.json', JSON.stringify(bootstrap, null, 2));

  const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
  const name = `yad2-intercept-engine-${String(res.sha).slice(0, 8)}.zip`;
  if (trigger) triggerDownload(blob, name);
  return { blob, sha: res.sha, fileCount: res.files.length, name, bootstrapWarning: warning };
}

const _H2B = (() => { const m = {}; for (let i = 0; i < 256; i++) m[i.toString(16).padStart(2, '0')] = i; return m; })();
function hexToBytes(hex) {
  const n = hex.length >> 1, out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = _H2B[hex.substr(i * 2, 2)];
  return out;
}

/**
 * Download the ENGINE DEV ENV as a .zip — a real git clone (working tree + .git/ history)
 * checked out from the DB git store (slug 'engine'). The recipient unzips → it's a git
 * repo → `npm install && ./build.sh` → a runnable extension + the full CLI dev harness.
 * The developer counterpart to downloadExtensionZip() (which ships the built consumer dist).
 */
export async function downloadDevEnv(onProgress = null) {
  const res = await chrome.runtime.sendMessage({ type: 'scraper:export-devenv', slug: 'engine' });
  if (res?.error) throw new Error(res.error);
  if (!res?.files?.length) throw new Error("engine repo not in the store — push it first (./app engine push .)");
  const zip = new JSZip();
  let done = 0;
  for (const f of res.files) {
    zip.file(f.path, hexToBytes(f.hex));   // .git/* only — git rebuilds the working tree
    done++;
    if (onProgress) onProgress({ done, total: res.files.length, file: f.path });
  }

  // Pre-populate apps/<slug>/ with each ENABLED app's full git repo (working tree + .git),
  // so the recipient gets real, ready-to-hack repos — not "pull them over P2P" (#74). Each
  // app is exported via the same scraper:export-devenv path as the engine, then written under
  // apps/<slug>/. Best-effort per app: one app failing to export must not sink the whole zip.
  const bundledApps = [];
  try {
    const en = await chrome.runtime.sendMessage({ type: 'scraper:list-enabled' });
    for (const app of (en?.apps || [])) {
      try {
        const a = await chrome.runtime.sendMessage({ type: 'scraper:export-devenv', slug: app.slug });
        if (a?.error || !a?.files?.length) { continue; }
        for (const f of a.files) zip.file(`apps/${app.slug}/${f.path}`, hexToBytes(f.hex));
        bundledApps.push(app.slug);
        if (onProgress) onProgress({ done, total: res.files.length, file: `apps/${app.slug}/ (${a.files.length} files)` });
      } catch { /* skip this app, keep the rest */ }
    }
  } catch { /* no app list — engine-only dev env, same as before */ }

  // The zip is a .git-only repo; one command materializes the full dev env.
  const appsLine = bundledApps.length
    ? `Enabled apps included as git repos under apps/: ${bundledApps.join(', ')}.\n` +
      '  In each app dir: git checkout -f HEAD   # materialize its working tree\n'
    : 'apps/ are not included — pull them over P2P.\n';
  zip.file('SETUP.txt',
    'yad2-intercept engine dev env (a git repo).\n\n' +
    '  1. unzip\n' +
    '  2. git checkout -f HEAD     # materialize the working tree from history\n' +
    '  3. npm install\n' +
    '  4. ./build.sh               # produce dist/ (the loadable extension)\n' +
    '  5. load dist/ unpacked at chrome://extensions (Developer Mode on)\n\n' +
    'Full git history is present (git log). ' + appsLine);
  const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
  const name = `yad2-intercept-devenv-${String(res.sha).slice(0, 8)}.zip`;
  triggerDownload(blob, name);
  return { fileCount: res.files.length, bytes: blob.size, name, sha: res.sha, bundledApps };
}

/**
 * Download ONE app's git repo as a .zip — the full repo (working tree at HEAD + reconstructed
 * .git/ history) checked out from the DB git store for that slug. The recipient unzips → a real
 * git repo (git log / git clone work). Uses the same scraper:export-devenv path the engine dev
 * env uses; the worker's checkoutScraperWithGit now materializes BOTH the working tree and .git/.
 *
 * @param {string} slug   the app to export (e.g. 'whatsapp', 'facebook')
 * @param {(p:{done,total,file})=>void} onProgress
 * @returns {{ fileCount, bytes, name, sha }}
 */
export async function downloadAppRepo(slug, onProgress = null) {
  const res = await chrome.runtime.sendMessage({ type: 'scraper:export-devenv', slug });
  if (res?.error) throw new Error(res.error);
  if (!res?.files?.length) throw new Error(`app '${slug}' not in the store (push it first)`);
  const zip = new JSZip();
  let done = 0;
  for (const f of res.files) {
    zip.file(f.path, hexToBytes(f.hex));
    done++;
    if (onProgress) onProgress({ done, total: res.files.length, file: f.path });
  }
  zip.file('SETUP.txt',
    `${slug} app — a git repo (working tree + full .git history), checked out at HEAD.\n\n` +
    '  git status         # clean out of the box (only SETUP.txt is untracked)\n' +
    '  git log            # browse history\n\n' +
    'If an older export shows every file as "deleted" (missing .git/index), run\n' +
    '`git reset` once — it rebuilds the staging area from HEAD and the tree goes clean.\n');
  const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
  const name = `${slug}-${String(res.sha).slice(0, 8)}.zip`;
  triggerDownload(blob, name);
  return { fileCount: res.files.length, bytes: blob.size, name, sha: res.sha };
}
