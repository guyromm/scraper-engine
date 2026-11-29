<script>
  // Apps screen — scraper git-seeds (NOT data seeds; those live in the Network tab).
  // Three sections:
  //   1. Local apps   — installed scrapers (the `scraper` registry), enable/disable.
  //   2. Remote apps  — git-seeds peers advertise (persisted, offline-visible), with
  //                     Clone / Clone-as-fork / Analyze actions.
  //   3. Relations    — genealogy of a local app vs a remote one, rendered as a mermaid
  //                     gitGraph (the git-seed analogue of the data-seed ids→analyze).
  // Each app is a git repo in the extension DB (the DB is its remote).
  import { query } from '../../db/api.js';
  import { onMount } from 'svelte';
  import mermaid from 'mermaid';
  import {
    getPeerScrapers, enableScraper, disableScraper,
    analyzeGenealogy, cloneScraper, setAutoInstall, getScrapers,
    mergeScraper, resolveMerge, pullPeerBranch,
    setAutoPull, getAutoPull,
    getTrustGroups, setTrustSecret, removeTrustSecret,
  } from '../lib/p2p.js';
  import { downloadExtensionZip, downloadDevEnv, downloadAppRepo } from '../lib/self-package.js';
  import { getHashParam, setHashParam } from '../lib/hashstate.js';

  let apps = $state([]);
  let engineRepo = $state(null);   // the 'engine' repo row (the RUNTIME, not an app)
  // The git sha the RUNNING extension was built from (_meta.running_build_sha, baked in at build
  // time by vite). Compared against the engine repo HEAD to detect a stale install.
  let runningSha = $state('');
  let showUpdateHelp = $state(false);
  let shareDisabled = $state(false);   // _meta.p2p_share_disabled_apps
  let peerScrapers = $state([]);
  let autoInstall = $state(true);
  let autoPull = $state([]);   // [{ peer_id, slug, enabled, ... }]
  // TRUST GROUPS (shared secrets): every peer holding one of these secrets is trusted peer-wide.
  let trustGroups = $state([]);   // [{ label, room, joined, peers[], secretHint }]
  let tgLabel = $state(''), tgSecret = $state(''), tgMsg = $state('');
  async function loadTrustGroups() { try { trustGroups = (await getTrustGroups())?.groups || []; } catch { trustGroups = []; } }
  async function addTrustGroup() {
    tgMsg = '';
    const r = await setTrustSecret(tgLabel.trim(), tgSecret);
    if (r?.error) { tgMsg = r.error; return; }
    tgLabel = ''; tgSecret = ''; await loadTrustGroups();
  }
  async function dropTrustGroup(label) { await removeTrustSecret(label); await loadTrustGroups(); }
  onMount(() => { loadTrustGroups(); const t = setInterval(loadTrustGroups, 15000); return () => clearInterval(t); });

  // PENDING UPDATES FROM UNTRUSTED SOURCES (#185 plan section 13, consent model). An untrusted peer's update is
  // downloaded only (refs/remotes/untrusted-*); nothing changes until the user decides here, on the effective delta.
  let updates = $state([]);        // cards from scraper:update-candidates {cards:true}
  let updMsg = $state('');
  let updOpen = $state({});        // ref -> show the file list
  async function updSend(msg) { const r = await chrome.runtime.sendMessage(msg); if (r?.error) throw new Error(r.error); return r?.result ?? r; }
  async function loadUpdates() {
    try { updates = (await updSend({ type: 'scraper:update-candidates', cards: true }))?.candidates || []; } catch (e) { updMsg = e.message; }
  }
  async function applyUpdate(u) {
    updMsg = '';
    try {
      const r = await updSend({ type: 'scraper:merge', slug: u.slug, bundle: { scraperId: u.scraperId, head: u.head, objects: [], refs: [] }, peerLabel: u.ref.split('/')[2], message: `Apply update ${u.head.slice(0, 8)} from ${u.ref.split('/')[2]} (user consent)` });
      updMsg = `${u.slug}: ${r?.status}${r?.relation ? ' (' + r.relation + ')' : ''}${r?.conflicts ? ', ' + r.conflicts.length + ' conflict(s): resolve below' : ''}`;
    } catch (e) { updMsg = e.message; }
    await loadUpdates();
  }
  async function keepUpdate(u) { try { await updSend({ type: 'scraper:update-keep', slug: u.slug, sha: u.head }); } catch (e) { updMsg = e.message; } await loadUpdates(); }
  async function purgeUpdate(u) { try { await updSend({ type: 'scraper:update-purge', slug: u.slug, ref: u.ref }); } catch (e) { updMsg = e.message; } await loadUpdates(); }
  const RELATION = { continuation: 'continues what you have', older: 'OLDER than what you have (a rollback)', diverged: 'a different line of changes (diverged)', unrelated: 'UNRELATED history: not a continuation of what you have' };
  onMount(() => { loadUpdates(); const t = setInterval(loadUpdates, 60000); return () => clearInterval(t); });
  let error = $state('');
  let loading = $state(true);
  let busy = $state('');               // slug currently acting on
  let analysis = $state(null);         // { relation, base, ours, theirs, commits, ... }
  let analyzingFor = $state(null);     // { peerId, slug, localSlug }
  let diagramSvg = $state('');
  let merging = $state(false);
  let conflicts = $state(null);        // [{ path, base, ours, theirs }] when diverged-with-conflicts
  let conflictBundle = $state(null);   // the peer bundle to finalize against
  let resolutions = $state({});        // path → 'ours' | 'theirs'
  let mergeMsg = $state('');           // status line after a merge
  let zipping = $state('');            // self-download progress label

  async function doDownloadSelf() {
    zipping = 'packaging…'; error = '';
    try {
      const r = await downloadExtensionZip(({ done, total }) => { zipping = `packaging ${done}/${total}…`; });
      const auto = r.bootstrapWarning ? '' : ' — will auto-pull this peer\'s enabled apps on first run';
      zipping = `downloaded ${r.name} (${(r.bytes / 1e6).toFixed(1)} MB, ${r.fileCount} files)${auto}`;
      if (r.skipped?.length) {
        error = `WARNING: ${r.skipped.length} file(s) could not be read and were skipped (zip may be incomplete): ${r.skipped.slice(0, 5).join(', ')}${r.skipped.length > 5 ? '…' : ''}. A rebuild (./build.sh) refreshes files.json.`;
      }
      if (r.bootstrapWarning) {
        error = `NOTE: ${r.bootstrapWarning}`;
      }
    } catch (e) { error = e.message; zipping = ''; }
  }

  // CONSUMER ZIP BUILDER (board #37 gap 1, #5006). Choose what a zip hands its recipient: which apps, which tables'
  // data, and whether it may carry this install's trust-group secrets (a CREDENTIAL: off by default, and never needed
  // for a zip that leaves your own machines; the recipient trusts this peer by its display name without it). The
  // zip carries no data itself: the recipient pulls the chosen apps and downloads the chosen tables over P2P.
  // The panel's open state is a URL key (zipb=1), so a refresh lands back on it.
  let zbOpen = $state(getHashParam('zipb') === '1');
  let zbByApp = $state([]);       // [{ app, tables[] }] from snap:tables
  let zbApps = $state({});        // slug -> chosen
  let zbTables = $state({});      // table -> chosen
  let zbTrust = $state(false);    // include trust-group secrets (credential)
  let zbLogs = $state(true);      // log readers' PUBLIC keys only; no secret
  let zbCollect = $state(false);  // scope.collect: a scoped consumer browses only unless this is set
  async function zbLoad() {
    try {
      const st = await chrome.runtime.sendMessage({ type: 'snap:tables' });
      zbByApp = (st?.byApp || []).map((g) => ({ app: g.app, tables: [...(g.tables || [])].sort() }));
    } catch { zbByApp = []; }
    const a = {}, t = {};
    for (const x of apps) a[x.id] = !!x.enabled;            // default: the apps enabled here
    for (const g of zbByApp) for (const tb of g.tables) t[tb] = true;
    zbApps = a; zbTables = t;
  }
  async function zbToggle() {
    zbOpen = !zbOpen;
    setHashParam('zipb', zbOpen ? '1' : '');
    if (zbOpen) await zbLoad();
  }
  const zbAppTables = (slug) => zbByApp.find((g) => g.app === slug)?.tables || [];
  const zbChosenApps = () => apps.filter((a) => zbApps[a.id]).map((a) => a.id);
  // Only tables of chosen apps, and only the ticked ones; always explicit, so an unticked table is never downloaded.
  const zbChosenTables = () => zbChosenApps().flatMap((slug) => zbAppTables(slug).filter((t) => zbTables[t]));
  async function doDownloadScoped() {
    const scope = { apps: zbChosenApps(), tables: zbChosenTables(), trustGroups: zbTrust === true, logShare: zbLogs, collect: zbCollect === true };
    if (!scope.apps.length) { error = 'Choose at least one app for the zip.'; return; }
    zipping = 'packaging…'; error = '';
    try {
      const r = await downloadExtensionZip(({ done, total }) => { zipping = `packaging ${done}/${total}…`; }, { scope });
      zipping = `downloaded ${r.name} (${(r.bytes / 1e6).toFixed(1)} MB): ${scope.apps.length} app(s), ${scope.tables.length} table(s)`
        + (scope.trustGroups ? ', WITH trust-group secrets (treat the file as a credential)' : ', no secrets');
      if (r.skipped?.length) error = `WARNING: ${r.skipped.length} file(s) could not be read and were skipped (zip may be incomplete): ${r.skipped.slice(0, 5).join(', ')}${r.skipped.length > 5 ? '…' : ''}. A rebuild (./build.sh) refreshes files.json.`;
      if (r.bootstrapWarning) error = `NOTE: ${r.bootstrapWarning}`;
    } catch (e) { error = e.message; zipping = ''; }
  }

  async function doDownloadDevEnv() {
    zipping = 'packaging dev env…'; error = '';
    try {
      const r = await downloadDevEnv(({ done, total, file }) => { zipping = `dev env ${done}/${total}… ${file || ''}`; });
      const apps = r.bundledApps?.length ? ` + apps: ${r.bundledApps.join(', ')}` : '';
      zipping = `downloaded ${r.name} (${(r.bytes / 1e6).toFixed(1)} MB)${apps} — unzip, then: git checkout -f HEAD`;
    } catch (e) { error = e.message; zipping = ''; }
  }

  async function doDownloadApp(slug) {
    busy = slug; error = '';
    try {
      const r = await downloadAppRepo(slug);
      zipping = `downloaded ${r.name} (${(r.bytes / 1e6).toFixed(2)} MB, ${r.fileCount} files) — unzip, it's a git repo`;
    } catch (e) { error = `download ${slug}: ${e.message}`; }
    finally { busy = ''; }
  }

  async function refresh() {
    error = '';
    try {
      const allRepos = (await query(`
        SELECT s.id, s.name, s.description, s.scraper_id, s.table_prefix,
               s.installed_sha, s.enabled, s.source_kind, s.source_ref,
               (SELECT COUNT(*) FROM scraper_git_object o WHERE o.scraper_id = s.scraper_id) AS objects,
               (SELECT COUNT(*) FROM scraper_git_ref r WHERE r.scraper_id = s.scraper_id) AS refs
        FROM scraper s ORDER BY s.id
      `)).rows;
      // 'engine' is the RUNTIME's own repo (autoupdate/genealogy), NOT an installable app —
      // it must NEVER show enable/disable/collect controls. Split it out of the app list.
      apps = allRepos.filter(r => r.id !== 'engine');
      engineRepo = allRepos.find(r => r.id === 'engine') || null;
      try {
        const rs = await query(`SELECT value FROM _meta WHERE key = 'running_build_sha'`);
        runningSha = rs?.rows?.[0]?.value || '';
      } catch { runningSha = ''; }
      try {
        const sd = await query(`SELECT value FROM _meta WHERE key = 'p2p_share_disabled_apps'`);
        shareDisabled = String(sd?.rows?.[0]?.value ?? '0') === '1';
      } catch { shareDisabled = false; }
      try {
        const ps = await getPeerScrapers();
        peerScrapers = ps?.peerScrapers || [];
        const gs = await getScrapers();
        if (gs?.autoInstall) autoInstall = !!gs.autoInstall.enabled;
        const ap = await getAutoPull();
        autoPull = ap?.rows || [];
      } catch { /* P2P offline — local apps still show */ }
    } catch (e) {
      error = e.message;
    } finally {
      loading = false;
    }
  }

  onMount(() => {
    mermaid.initialize({ startOnLoad: false, theme: 'default', securityLevel: 'loose', gitGraph: { showCommitLabel: true } });
    refresh().then(() => { if (zbOpen) zbLoad(); });   // panel restored from the URL (zipb=1) needs the app list first
  });

  const short = (sha) => (sha ? String(sha).slice(0, 10) : '—');
  const installedSlugs = $derived(new Set(apps.map(a => a.id)));
  const localByScraperId = $derived.by(() => {
    const m = new Map();
    for (const a of apps) if (!m.has(a.scraper_id)) m.set(a.scraper_id, a.id);
    return m;
  });

  async function doEnable(slug, on) {
    busy = slug;
    try { await (on ? enableScraper(slug) : disableScraper(slug)); await refresh(); }
    catch (e) { error = e.message; } finally { busy = ''; }
  }

  async function doClone(ps, fork) {
    const def = fork ? `${ps.slug}fork` : `${ps.slug}`;
    const asSlug = prompt(`Clone peer '${ps.slug}' as${fork ? ' a FORK (new repo identity)' : ''} — local name:`, def);
    if (!asSlug) return;
    busy = ps.peer_id + ps.slug;
    try {
      const r = await cloneScraper(ps.peer_id, ps.slug, asSlug, fork);
      if (r?.error) throw new Error(r.error);
      await refresh();
    } catch (e) { error = e.message; } finally { busy = ''; }
  }

  async function doPull(ps) {
    // Pull the peer's repo into our local install of the same repo as a tracking branch.
    busy = ps.peer_id + ps.slug;
    error = ''; mergeMsg = '';
    try {
      const localSlug = localByScraperId.get(ps.scraper_id);
      if (!localSlug) { error = `no local install of repo '${ps.scraper_id}' — Clone it first`; return; }
      const r = await pullPeerBranch(ps.peer_id, ps.slug, localSlug, ps.display_name || ps.peer_id.slice(0, 8));
      if (r?.error) throw new Error(r.error);
      mergeMsg = `pulled → ${r.ref} @${String(r.head).slice(0, 10)} (${r.objImported} new objects). Now local: git fetch / merge / analyze against it.`;
    } catch (e) { error = e.message; } finally { busy = ''; }
  }

  // Auto-pull whitelist helpers + toggles.
  // Match a whitelist row to a peer by peer_id OR peer_label==displayName — the SAME dual key
  // the pull logic uses (isPeerWideWhitelisted matches by label across peerId rotation). A
  // bootstrap row (from a downloaded consumer zip) is keyed by the generator's stable
  // displayName with a SYNTHETIC peer_id ('bootstrap:<label>'), so a peer_id-only match would
  // render the toggle OFF even though auto-pull is active — the exact "auto pull still disabled"
  // symptom. Resolve the peer's displayName from its scraper rows so we can label-match.
  const peerLabelOf = (peerId) => {
    const ps = peerScrapers.find(p => p.peer_id === peerId);
    return ps?.display_name || null;
  };
  const rowMatchesPeer = (r, peerId) => {
    if (r.peer_id === peerId) return true;
    const label = peerLabelOf(peerId);
    return !!(label && r.peer_label && r.peer_label === label);
  };
  const apOn = (peerId, slug) => autoPull.some(r => rowMatchesPeer(r, peerId) && r.slug === slug && r.enabled);
  const peerWideOn = (peerId) => apOn(peerId, '*');
  // Peer-wide ("all") is ONE grant per peer, not per repo — so its checkbox must render
  // once per peer, not on every peer-repo row. Mark the FIRST row of each peer.
  let firstRowForPeer = $derived.by(() => {
    const seen = new Set(), first = new Set();
    peerScrapers.forEach((ps, i) => { if (!seen.has(ps.peer_id)) { seen.add(ps.peer_id); first.add(i); } });
    return first;
  });
  async function toggleAutoPull(peerId, slug) {
    const now = apOn(peerId, slug);
    try { await setAutoPull(peerId, slug, !now); autoPull = (await getAutoPull())?.rows || []; }
    catch (e) { error = e.message; }
  }

  async function doAnalyze(ps) {
    busy = ps.peer_id + ps.slug;
    error = ''; analysis = null; diagramSvg = '';
    try {
      const localSlug = localByScraperId.get(ps.scraper_id) || null;
      const res = await analyzeGenealogy(ps.peer_id, ps.slug, localSlug);
      if (res?.error) throw new Error(res.error);
      analysis = res.analysis;
      analyzingFor = { peerId: ps.peer_id, slug: ps.slug, localSlug: res.localSlug };
      conflicts = null; conflictBundle = null; resolutions = {}; mergeMsg = '';
      await renderGenealogy();
    } catch (e) { error = e.message; } finally { busy = ''; }
  }

  // The merge action — context-aware on the analyzed relation. behind → fast-forward,
  // diverged → 3-way merge (may surface conflicts). same/ahead → nothing to pull.
  async function doMerge() {
    if (!analyzingFor || !analysis) return;
    const localApp = apps.find(a => a.id === analyzingFor.localSlug);
    if (localApp?.enabled) {
      if (!confirm(`'${analyzingFor.localSlug}' is ENABLED (running). Merging changes its live code/schema and re-instantiates it. Continue?`)) return;
    }
    merging = true; error = ''; mergeMsg = ''; conflicts = null;
    try {
      const r = await mergeScraper(analyzingFor.peerId, analyzingFor.slug, analyzingFor.localSlug);
      if (r?.error) throw new Error(r.error);
      if (r.status === 'conflicts') {
        conflicts = r.conflicts; conflictBundle = r.bundle;
        resolutions = Object.fromEntries(r.conflicts.map(c => [c.path, 'ours']));  // default keep-ours
        mergeMsg = `${r.conflicts.length} conflict(s) — resolve below`;
      } else if (r.status === 'refused') {
        mergeMsg = `refused: ${r.reason}`;
      } else {
        mergeMsg = r.status === 'noop' ? `nothing to merge (${r.relation})` : `${r.status} → ${String(r.head).slice(0,10)}`;
        await reanalyze();
      }
    } catch (e) { error = e.message; } finally { merging = false; }
  }

  async function completeMerge() {
    if (!conflicts || !conflictBundle) return;
    merging = true; error = '';
    try {
      const r = await resolveMerge(analyzingFor.localSlug, conflictBundle, resolutions);
      if (r?.error) throw new Error(r.error);
      mergeMsg = `merged (resolved ${r.resolved ?? conflicts.length}) → ${String(r.head).slice(0,10)}`;
      conflicts = null; conflictBundle = null; resolutions = {};
      await reanalyze();
    } catch (e) { error = e.message; } finally { merging = false; }
  }

  // Re-run analyze against the same peer after a merge (relation should become 'same'/'ahead').
  async function reanalyze() {
    const ps = peerScrapers.find(p => p.peer_id === analyzingFor.peerId && p.slug === analyzingFor.slug);
    await refresh();
    if (ps) await doAnalyze(ps);
  }

  const canMerge = $derived(analysis && (analysis.relation === 'behind' || analysis.relation === 'diverged'));
  const mergeVerb = $derived(analysis?.relation === 'behind' ? 'Fast-forward to peer' : 'Merge peer → local');

  // Build mermaid gitGraph syntax from the analysis. gitGraph models a linear timeline
  // with branches/merges, so we lay it out as: common base lineage on `main`, then a
  // `theirs` branch for their-only commits, returning to main for our-only commits.
  // Build mermaid gitGraph from the real parent topology (a.parents), not a flat list —
  // our histories contain merge commits (a diamond off the common base), and flattening
  // them reads as a misleading straight line. We render the set of commits at/after the
  // merge-base in commit-time order: each commit's FIRST parent continues its lane;
  // a SECOND parent makes it a merge. Commits the peer also has sit on `main`; commits
  // only we (or only they) have go on an `ours`/`theirs` branch.
  function buildGitGraph(a) {
    if (!a) return '';
    const C = a.commits || {}, P = a.parents || {};
    const lbl = (sha) => {
      const s = (C[sha]?.subject || '').replace(/["\n]/g, ' ').trim().slice(0, 26);
      return `${sha.slice(0, 7)}${s ? ' ' + s : ''}`;
    };
    // Display set = base + everything reachable-forward we care about (ours ∪ theirs ∪ base).
    const display = new Set([...(a.ours || []), ...(a.theirs || [])]);
    if (a.base) display.add(a.base);
    // Topological order (parents before children), tie-broken by commit time.
    const indeg = new Map(), kids = new Map();
    for (const sha of display) { indeg.set(sha, 0); kids.set(sha, []); }
    for (const sha of display) for (const p of (P[sha] || [])) if (display.has(p)) {
      indeg.set(sha, indeg.get(sha) + 1); kids.get(p).push(sha);
    }
    const ready = [...display].filter(s => indeg.get(s) === 0).sort((x, y) => (C[x]?.time || 0) - (C[y]?.time || 0));
    const order = [];
    while (ready.length) {
      ready.sort((x, y) => (C[x]?.time || 0) - (C[y]?.time || 0));
      const sha = ready.shift(); order.push(sha);
      for (const k of kids.get(sha)) { indeg.set(k, indeg.get(k) - 1); if (indeg.get(k) === 0) ready.push(k); }
    }
    if (!order.length) return '';

    // Lane assignment: base + commits we share with peer → 'main'; our-only → 'ours';
    // their-only → 'theirs'. gitGraph needs an explicit branch before committing on it.
    const ourSet = new Set(a.ours || []), theirSet = new Set(a.theirs || []);
    const laneOf = (sha) => sha === a.base ? 'main'
      : (ourSet.has(sha) && !theirSet.has(sha)) ? 'ours'
      : (theirSet.has(sha) && !ourSet.has(sha)) ? 'theirs' : 'main';

    const lines = ['gitGraph'];
    const branched = new Set(['main']);
    let cur = 'main';
    const checkout = (lane) => { if (cur !== lane) { lines.push(`  checkout ${lane}`); cur = lane; } };
    // New side-branches (ours/theirs) must fork from `main` (the base lineage), not from
    // whatever lane is current — else gitGraph roots them off the wrong commit.
    const ensureBranch = (lane) => {
      if (branched.has(lane)) return;
      if (lane !== 'main') checkout('main');
      lines.push(`  branch ${lane}`); branched.add(lane); cur = lane;
    };

    const headSha = a.ourHead;
    for (const sha of order) {
      const lane = laneOf(sha);
      const parents = (P[sha] || []).filter(p => display.has(p));
      const parentLanes = new Set(parents.map(laneOf));
      // Only draw a real gitGraph merge when the commit joins TWO DIFFERENT lanes
      // (ours↔theirs) — that's the cross-history merge the genealogy cares about. A
      // merge whose parents are on the same lane (e.g. our own internal merge) is just
      // shown as a normal commit; its internal diamond isn't part of the relation.
      const tag = sha === a.base ? ' tag: "base"' : (sha === headSha ? ' tag: "HEAD"' : '');
      if (parents.length >= 2 && parentLanes.size >= 2 && parentLanes.has(lane)) {
        ensureBranch(lane); checkout(lane);
        const otherLane = [...parentLanes].find(l => l !== lane);
        lines.push(`  merge ${otherLane} id: "${lbl(sha)}"${tag}`);
      } else {
        ensureBranch(lane); checkout(lane);
        lines.push(`  commit id: "${lbl(sha)}"${tag}`);
      }
    }
    return lines.join('\n');
  }

  async function renderGenealogy() {
    const src = buildGitGraph(analysis);
    if (!src) { diagramSvg = ''; return; }
    try {
      const { svg } = await mermaid.render('genealogy-' + Date.now(), src);
      diagramSvg = svg;
    } catch (e) { diagramSvg = ''; error = 'diagram render failed: ' + e.message; }
  }

  // SHARE DISABLED APPS' CODE WITH PEERS. Widens the P2P engine catalog (code repos only — never
  // data; that rides on the per-app data rooms, which this does not touch) so an app you hold but do
  // not run can still be seeded onward. Without it the app graph depends on who happens to be
  // collecting right now, and a fresh consumer can never receive an app nobody is running.
  // Received apps always arrive DISABLED, so this shares the ability to install, never to collect.
  async function toggleShareDisabled() {
    const next = shareDisabled ? '0' : '1';
    try {
      await query(`INSERT INTO _meta (key, value) VALUES ('p2p_share_disabled_apps', '${next}')
                   ON CONFLICT (key) DO UPDATE SET value = '${next}'`);
      shareDisabled = next === '1';
    } catch (e) { error = e.message; }
  }

  async function toggleAutoInstall() {
    try { const r = await setAutoInstall(!autoInstall); autoInstall = !!r?.config?.enabled; }
    catch (e) { error = e.message; }
  }

  // IS THE INSTALLED EXTENSION OUT OF DATE? Compare the sha the running code was BUILT from against
  // the engine repo's HEAD in this DB. A browser extension cannot update itself under MV3, so when
  // these differ the user MUST re-install by hand — and nothing else in the UI would tell them.
  // Deliberately conservative: only claim staleness when BOTH shas are known and differ. An unknown
  // running sha (a build made outside a git checkout) shows nothing rather than a false alarm.
  // installed_sha, NOT `head`: the scraper table has no head column (refs live in
  // scraper_git_ref). Reading a non-existent field yields undefined, which would silently
  // make engineStale ALWAYS false — a banner that can never fire is worse than none.
  const engineHead = $derived((engineRepo?.installed_sha || '').slice(0, 40));
  const engineStale = $derived(
    !!runningSha && runningSha !== 'unknown' && !!engineHead && !runningSha.startsWith(engineHead.slice(0, 12))
      && !engineHead.startsWith(runningSha.slice(0, 12))
  );

  const relLabel = { same: 'identical', ahead: 'we are ahead', behind: 'we are behind (clone/ff)', diverged: 'diverged', unrelated: 'unrelated' };
</script>

<div class="apps">
  <div class="header">
    <h2>Apps <span class="sub">scraper git-seeds — local & peer repos</span></h2>
    <div class="actions">
      <label class="ai"><input type="checkbox" checked={autoInstall} onchange={toggleAutoInstall} /> auto-install peer apps (disabled)</label>
      <label class="ai" title="Advertise app CODE to peers even for apps you have not enabled, so they can be seeded onward. Never shares collected data — that rides on the per-app data rooms, which this does not affect. Apps always arrive disabled at the other end."><input type="checkbox" checked={shareDisabled} onchange={toggleShareDisabled} /> seed disabled apps to peers</label>
      <button onclick={doDownloadSelf} disabled={!!zipping && zipping.startsWith('packaging')} title="Built, runnable extension (.zip) — unzip + Load unpacked. The consumer install. Carries no trust-group secrets.">⬇ Extension (.zip)</button>
      <button onclick={zbToggle} class:on={zbOpen} title="Choose the apps, tables and secrets a consumer zip hands its recipient">⚙ Build a consumer zip…</button>
      <button onclick={doDownloadDevEnv} disabled={!!zipping && zipping.startsWith('dev env')} title="Full engine dev env: a git repo with history + tools + tmux.sh. unzip → git checkout -f HEAD → npm install → ./build.sh">⬇ Dev env (.zip)</button>
      {#if zipping}<span class="zipmsg">{zipping}</span>{/if}
      <button onclick={refresh}>Refresh</button>
    </div>
  </div>

  {#if zbOpen}
    <div class="zipb">
      <h3>Build a consumer zip</h3>
      <p class="zb-sub">The recipient installs the extension, pulls the chosen apps from this peer and downloads only the
        chosen tables over P2P. Nothing else of this install travels with it.</p>
      {#each apps as a (a.id)}
        <div class="zb-app">
          <label><input type="checkbox" bind:checked={zbApps[a.id]} /> <strong>{a.name || a.id}</strong>
            {#if !a.enabled}<span class="zb-dim">(disabled here)</span>{/if}</label>
          {#if zbApps[a.id] && zbAppTables(a.id).length}
            <div class="zb-tables">
              {#each zbAppTables(a.id) as t (t)}
                <label><input type="checkbox" bind:checked={zbTables[t]} /> <code>{t}</code></label>
              {/each}
            </div>
          {/if}
        </div>
      {/each}
      <div class="zb-opts">
        <label title="Readers' PUBLIC keys only: the recipient can share its logs with this install's log readers. Carries no secret."><input type="checkbox" bind:checked={zbLogs} /> let the recipient share its logs with this install's log readers</label>
        <label title="Off: the recipient only browses the data it downloads, and the apps' capture targets are not seeded. On: it collects with the apps' own config, like this install."><input type="checkbox" bind:checked={zbCollect} /> the recipient collects too (seeds the apps' capture targets)</label>
        <label class="zb-warn"><input type="checkbox" bind:checked={zbTrust} /> include this install's trust-group secrets</label>
        {#if zbTrust}
          <div class="zb-warn-box">A trust-group secret is a CREDENTIAL: whoever holds the zip joins your trust groups and is
            trusted with every app and table by every member. Only for another install of your own; never for a zip that
            leaves your machines.</div>
        {/if}
      </div>
      <button onclick={doDownloadScoped} disabled={!!zipping && zipping.startsWith('packaging')}>⬇ Download this zip</button>
      {#if zipping}<span class="zipmsg">{zipping}</span>{/if}
    </div>
  {/if}

  <!-- ENGINE OUT OF DATE — the most important thing on this screen when it applies. MV3 forbids an
       extension updating itself, so a stale install stays stale FOREVER until the user re-installs by
       hand; without this banner nothing tells them, and they silently run old code (the exact case
       where a consumer zip shipped without the P2P switch and could not download apps at all). -->
  {#if engineStale}
    <div class="update-banner">
      <div class="ub-head">
        <span class="ub-badge">Update available</span>
        <strong>Your installed extension is out of date.</strong>
      </div>
      <p class="ub-body">
        Running <code>{runningSha.slice(0, 7)}</code> · available <code>{engineHead.slice(0, 7)}</code>.
        A browser extension cannot update itself, so this one has to be re-installed by hand — it
        takes about a minute and <strong>your database is not touched</strong>.
      </p>
      <div class="ub-actions">
        <button class="ub-cta" onclick={doDownloadSelf} disabled={!!zipping && zipping.startsWith('packaging')}>
          ⬇ Download the new version (.zip)
        </button>
        <button class="ub-link" onclick={() => (showUpdateHelp = !showUpdateHelp)}>
          {showUpdateHelp ? 'Hide' : 'How do I install it?'}
        </button>
        {#if zipping}<span class="zipmsg">{zipping}</span>{/if}
      </div>
      {#if showUpdateHelp}
        <ol class="ub-steps">
          <li><strong>Download</strong> the .zip above, then <strong>unzip</strong> it.</li>
          <li>Open <code>chrome://extensions</code> in a new tab.</li>
          <li>Turn on <strong>Developer mode</strong> (toggle, top-right).</li>
          <li><strong>Drag the unzipped folder</strong> onto that page — or use “Load unpacked” and pick it.</li>
          <li>Open the extension’s <strong>Details</strong> and enable <strong>Allow User Scripts</strong>.
              Collection cannot run without it.</li>
          <li>Reload this dashboard. This banner disappears once the new version is running.</li>
        </ol>
        <p class="ub-note">
          Your collected data lives in the browser’s storage for this extension, not in the .zip —
          re-installing over the top keeps every capture, snapshot and app.
        </p>
      {/if}
    </div>
  {/if}

  {#if error}<div class="err">Error: {error}</div>{/if}
  {#if loading}<p class="hint">Loading…</p>{/if}

  <!-- 1. LOCAL -->
  <section>
    <h3>Local</h3>
    {#if apps.length === 0}
      <p class="hint">No scrapers installed.</p>
    {:else}
      <table>
        <thead><tr><th></th><th>App</th><th>Repo / prefix</th><th class="num">Objects</th><th>HEAD</th><th>Source</th><th></th></tr></thead>
        <tbody>
          {#each apps as a (a.id)}
            <tr>
              <td><span class="dot" class:on={!!a.enabled} title={a.enabled ? 'enabled' : 'disabled'}></span></td>
              <td><div class="name">{a.name || a.id}</div><div class="slug">{a.id}</div></td>
              <td><code>{a.scraper_id}</code><div class="slug">{a.table_prefix}</div></td>
              <td class="num">{(a.objects ?? 0).toLocaleString()}</td>
              <td><code title={a.installed_sha || ''}>{short(a.installed_sha)}</code></td>
              <td class="src">{a.source_kind || '—'}</td>
              <td>
                {#if a.objects > 0}
                  <button disabled={busy === a.id} onclick={() => doEnable(a.id, !a.enabled)}>
                    {a.enabled ? 'Disable' : 'Enable'}
                  </button>
                  <button disabled={busy === a.id} onclick={() => doDownloadApp(a.id)}
                    title="Download this app's full git repo (working tree + .git history) as a .zip">⬇ .zip</button>
                {/if}
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    {/if}
  </section>

  <!-- PENDING UPDATES (consent model, #185 plan 13) -->
  {#if updates.length}
  <section>
    <h3>Updates waiting for your decision <span class="sub">from sources you don't trust; downloaded only, nothing changed yet</span></h3>
    {#if updMsg}<p class="hint">{updMsg}</p>{/if}
    {#each updates as u (u.ref + u.head)}
      <div class="upd">
        {#if u.error}
          <p><b>{u.slug}</b> from {u.ref?.split('/')[2]}: could not read this update ({u.error})</p>
        {:else}
          <p><b>{u.slug}</b> from <b>{u.ref.split('/')[2].replace(/^untrusted-/, '')}</b> (not a trusted source): {RELATION[u.relation] || u.relation}{#if u.kept} · kept for later{/if}</p>
          {#if u.allTrustedSigned}<p><b>All commits signed by trusted signers</b> ({[...new Set(u.commits.map((c) => c.signer))].join(', ')})</p>{:else if u.commits.some((c) => c.sigStatus === 'bad')}<p class="flags"><b>BAD SIGNATURE on at least one commit: review in detail before applying</b></p>{/if}
          <p class="hint">{u.filesChanged} file(s) changed, +{u.plus} / -{u.minus} lines · {u.commits.length}{u.commitsTruncated ? '+' : ''} commit(s)</p>
          {#if u.flags.length || u.newHosts.length}
            <ul class="flags">
              {#each u.flags as f}<li>{f}</li>{/each}
              {#if u.newHosts.length}<li>new network destinations in the code: {u.newHosts.join(', ')}</li>{/if}
            </ul>
          {/if}
          <details>
            <summary>Commits</summary>
            <ul>{#each u.commits as c}<li><code>{c.sha.slice(0, 8)}</code> {c.subject} <span class="sub">{c.author}{c.time ? ', ' + new Date(c.time * 1000).toISOString().slice(0, 16).replace('T', ' ') : ''} · {c.signed}</span></li>{/each}</ul>
          </details>
          <details open={!!updOpen[u.ref]} ontoggle={(e) => (updOpen = { ...updOpen, [u.ref]: e.currentTarget.open })}>
            <summary>Review in detail: files</summary>
            <ul>{#each u.files as f}<li><code>{f.path}</code> {f.status}{f.binary ? ' (binary)' : ` +${f.plus}/-${f.minus}`}</li>{/each}</ul>
          </details>
          <p>
            <button onclick={() => applyUpdate(u)}>Apply</button>
            <button onclick={() => keepUpdate(u)} disabled={u.kept}>Keep (decide later)</button>
            <button onclick={() => purgeUpdate(u)}>Purge (never offer this again)</button>
          </p>
        {/if}
      </div>
    {/each}
  </section>
  {/if}

  <!-- 2. REMOTE -->
  <section>
    <h3>Remote <span class="sub">advertised by peers (persists offline)</span></h3>
    {#if peerScrapers.length === 0}
      <p class="hint">No peer apps seen yet. (Connect in the Network tab; peers' apps appear here.)</p>
    {:else}
      <table>
        <thead><tr><th>Peer</th><th>App</th><th>Repo</th><th>HEAD</th><th class="num">Objects</th><th>Auto-pull</th><th></th></tr></thead>
        <tbody>
          {#each peerScrapers as ps, i (ps.peer_id + ps.slug)}
            <tr>
              <td class="src">{ps.display_name || ps.peer_id.slice(0, 8)}</td>
              <td><div class="name">{ps.slug}</div></td>
              <td><code>{ps.scraper_id || '—'}</code></td>
              <td><code>{short(ps.head)}</code></td>
              <td class="num">{(ps.object_count ?? 0).toLocaleString()}</td>
              <td class="autopull">
                {#if firstRowForPeer.has(i)}
                  <label title="auto-pull+merge EVERYTHING this peer offers (incl. new apps) — one grant per peer, for an instance you own"><input type="checkbox" checked={peerWideOn(ps.peer_id)} onchange={() => toggleAutoPull(ps.peer_id, '*')} /> all</label>
                {/if}
                <label title="auto-pull+merge just this app from this peer" class:implied={peerWideOn(ps.peer_id)}><input type="checkbox" checked={apOn(ps.peer_id, ps.slug) || peerWideOn(ps.peer_id)} disabled={peerWideOn(ps.peer_id)} onchange={() => toggleAutoPull(ps.peer_id, ps.slug)} /> this</label>
              </td>
              <td class="rowact">
                <button disabled={busy === ps.peer_id + ps.slug} onclick={() => doAnalyze(ps)}>Analyze</button>
                <button disabled={busy === ps.peer_id + ps.slug} onclick={() => doPull(ps)} title="pull into our local install as a remote-tracking branch (refs/remotes/<peer>/master) — then merge/analyze locally">Pull</button>
                <button disabled={busy === ps.peer_id + ps.slug} onclick={() => doClone(ps, false)} title="install as a separate local app (keeps origin repo identity)">Clone</button>
                <button disabled={busy === ps.peer_id + ps.slug} onclick={() => doClone(ps, true)} title="new independent repo identity">Fork</button>
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    {/if}
  </section>

  <!-- TRUST GROUPS -->
  <section>
    <h3>Trust groups <span class="sub">anyone holding the same secret is trusted peer-wide (app code + data), whatever identity it shows</span></h3>
    {#if trustGroups.filter((g) => !g.zip).length === 0}
      <p class="hint">No trust secrets. Add one below — every instance that holds the same secret trusts the others automatically.</p>
    {:else}
      <table>
        <thead><tr><th>Group</th><th>Secret</th><th>Room</th><th>Trusted peers now</th><th></th></tr></thead>
        <tbody>
          {#each trustGroups.filter((g) => !g.zip) as g (g.label)}
            <tr>
              <td><div class="name">{g.label}</div></td>
              <td><code title="first 2 characters … length">{g.secretHint}</code></td>
              <td><code>{g.room}</code>{#if !g.joined} <span class="sub">(not joined — P2P off?)</span>{/if}</td>
              <td>{g.peers.length ? g.peers.join(', ') : '—'}</td>
              <td class="rowact"><button onclick={() => dropTrustGroup(g.label)}>Remove</button></td>
            </tr>
          {/each}
        </tbody>
      </table>
    {/if}
    <form class="tg-add" onsubmit={(e) => { e.preventDefault(); addTrustGroup(); }}>
      <input placeholder="label (e.g. dev-fleet)" bind:value={tgLabel} />
      <input type="password" placeholder="shared secret (≥ 8 chars)" bind:value={tgSecret} autocomplete="off" />
      <button type="submit" disabled={!tgLabel.trim() || tgSecret.length < 8}>Add / replace</button>
      {#if tgMsg}<span class="err">{tgMsg}</span>{/if}
    </form>
  </section>

  <!-- CONSUMER ZIPS (#37 pyramid): one group per zip; parent = a zip built here, child = the zip this install came from -->
  {#if trustGroups.some((g) => g.zip)}
    <section>
      <h3>Consumer zips <span class="sub">each zip has its own secret: built here = it sends its data up to us; built elsewhere = we take code + data from that parent and send ours up</span></h3>
      <table>
        <thead><tr><th>Zip</th><th>Role</th><th>Apps</th><th>Parent</th><th>Members (depth)</th><th>Created</th><th></th></tr></thead>
        <tbody>
          {#each trustGroups.filter((g) => g.zip) as g (g.label)}
            <tr>
              <td><div class="name">{g.zip.zipId}</div>{#if g.zip.note}<div class="sub">{g.zip.note}</div>{/if}{#if !g.joined}<div class="sub">(room not joined: P2P off?)</div>{/if}</td>
              <td>{g.zip.role === 'parent' ? 'built here' : 'built by parent'}</td>
              <td>{g.zip.apps?.length ? g.zip.apps.join(', ') : 'all'}</td>
              <td>{g.zip.role === 'child' ? (g.zip.parentName || '—') : 'this install'}</td>
              <td>{#if g.zip.members?.length}{g.zip.members.map((m) => `${m.name} (${m.depth})`).join(', ')}{:else}—{/if}</td>
              <td>{g.zip.createdAt ? String(g.zip.createdAt).slice(0, 16).replace('T', ' ') : '—'}</td>
              <td class="rowact"><button title="Leave this zip's rooms and refuse its data from now on (its past rows stay, attributed; purge is a separate step, see docs/CONSUMER-EXTENSIONS.md)"
                onclick={() => { if (confirm(`Revoke zip ${g.zip.zipId}? Its rooms are left at once and nothing more is taken from it.`)) dropTrustGroup(g.label); }}>Revoke</button></td>
            </tr>
          {/each}
        </tbody>
      </table>
    </section>
  {/if}

  <!-- 3. RELATIONS -->
  {#if analysis}
    <section>
      <h3>Genealogy
        <span class="sub">{analyzingFor?.localSlug || '(no local install)'} ↔ peer {analyzingFor?.slug}</span>
      </h3>
      <div class="rel">
        <span class="badge rel-{analysis.relation}">{relLabel[analysis.relation] || analysis.relation}</span>
        <span class="counts">ours +{analysis.ahead} · theirs +{analysis.behind}</span>
        {#if analysis.base}<span class="counts">base <code>{short(analysis.base)}</code></span>{/if}
      </div>
      {#if diagramSvg}
        <div class="diagram">{@html diagramSvg}</div>
      {:else}
        <p class="hint">No diagram (identical or single-lineage).</p>
      {/if}

      <!-- Merge action — context-aware on the relation -->
      <div class="merge">
        {#if canMerge && analyzingFor?.localSlug}
          <button class="primary" disabled={merging || !!conflicts} onclick={doMerge}>
            {merging ? 'Merging…' : mergeVerb}
          </button>
        {:else if analysis.relation === 'same'}
          <span class="hint">In sync — nothing to merge.</span>
        {:else if analysis.relation === 'ahead'}
          <span class="hint">We're ahead — nothing to pull (peer could pull from us).</span>
        {:else if analysis.relation === 'unrelated'}
          <span class="hint">Unrelated histories — cannot merge.</span>
        {:else if !analyzingFor?.localSlug}
          <span class="hint">No local install of this repo — use Clone first.</span>
        {/if}
        {#if mergeMsg}<span class="merge-msg">{mergeMsg}</span>{/if}
      </div>

      <!-- Per-file conflict resolution (diverged merge with overlapping edits) -->
      {#if conflicts}
        <div class="conflicts">
          <h4>Resolve {conflicts.length} conflict(s)</h4>
          <table>
            <thead><tr><th>File</th><th>Keep</th></tr></thead>
            <tbody>
              {#each conflicts as c (c.path)}
                <tr>
                  <td><code>{c.path}</code>
                    <div class="slug">ours {short(c.ours) } · theirs {short(c.theirs)}{c.base ? ` · base ${short(c.base)}` : ' · (added both sides)'}</div>
                  </td>
                  <td>
                    <label><input type="radio" bind:group={resolutions[c.path]} value="ours" /> ours</label>
                    <label><input type="radio" bind:group={resolutions[c.path]} value="theirs" /> theirs</label>
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
          <button class="primary" disabled={merging} onclick={completeMerge}>
            {merging ? 'Completing…' : 'Complete merge'}
          </button>
          <button disabled={merging} onclick={() => { conflicts = null; conflictBundle = null; mergeMsg = 'merge cancelled'; }}>Cancel</button>
        </div>
      {/if}
    </section>
  {/if}

  <p class="hint footnote">
    Each app is a git repo in the extension DB. <b>Clone</b> keeps the origin repo identity
    (same repo, new local name). <b>Fork</b> mints a new independent identity. Cloned apps
    arrive <b>disabled</b> — enable to instantiate &amp; collect.
  </p>
</div>

<style>
  /* Engine-out-of-date banner. Deliberately the loudest element on the page: it is the only thing
     that tells a user their extension is stale, and MV3 means it stays stale until they act. */
  .update-banner { border: 1px solid #b0642a; border-left: 4px solid #d2802f; background: #fff8f0;
                   border-radius: 6px; padding: 12px 14px; margin: 12px 0 16px; }
  .ub-head { display: flex; align-items: center; gap: 9px; margin-bottom: 6px; }
  .ub-badge { background: #d2802f; color: #fff; font-size: 10.5px; font-weight: 700; letter-spacing: .04em;
              text-transform: uppercase; padding: 2px 7px; border-radius: 3px; }
  .ub-body { margin: 0 0 10px; font-size: 12.5px; color: #4a3a2a; line-height: 1.5; }
  .ub-body code, .ub-steps code { background: #f0e2d2; padding: 1px 5px; border-radius: 3px; font-size: 11.5px; }
  .ub-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .ub-cta { background: #d2802f; color: #fff; border: none; border-radius: 4px; padding: 7px 13px;
            font-size: 12.5px; font-weight: 600; cursor: pointer; }
  .ub-cta:disabled { opacity: .55; cursor: default; }
  .ub-link { background: none; border: none; color: #8a5a22; text-decoration: underline; cursor: pointer;
             font-size: 12px; padding: 0; }
  .ub-steps { margin: 12px 0 6px; padding-left: 22px; font-size: 12.5px; line-height: 1.75; color: #4a3a2a; }
  .ub-note { margin: 4px 0 0; font-size: 11.5px; color: #6b5a48; font-style: italic; }

  .apps { padding: 16px; max-width: 1100px; }
  .header { display: flex; align-items: baseline; justify-content: space-between; }
  .actions { display: flex; align-items: center; gap: 12px; }
  .ai { font-size: 12px; color: #666; }
  .zipmsg { font-size: 12px; color: #1a73e8; }
  .zipb { border: 1px solid #dadce0; border-radius: 6px; padding: 10px 14px; margin: 8px 0 14px; background: #fafbfc; }
  .zipb h3 { margin: 0 0 4px; font-size: 15px; }
  .zb-sub { margin: 0 0 8px; font-size: 12px; color: #5f6368; }
  .zb-app { margin: 4px 0; }
  .zb-tables { display: flex; flex-wrap: wrap; gap: 4px 14px; margin: 2px 0 6px 22px; font-size: 12px; }
  .zb-dim { color: #80868b; font-size: 12px; }
  .zb-opts { display: flex; flex-direction: column; gap: 4px; margin: 8px 0; font-size: 13px; }
  .zb-warn { color: #b3261e; }
  .zb-warn-box { background: #fce8e6; color: #b3261e; border-radius: 4px; padding: 6px 8px; font-size: 12px; }
  h2 { margin: 0 0 12px; } h3 { margin: 18px 0 8px; font-size: 14px; }
  .sub { font-size: 12px; font-weight: 400; color: #888; margin-left: 8px; }
  .upd { border: 1px solid #ccc; border-radius: 6px; padding: 8px 12px; margin: 8px 0; }
  .upd .flags li { color: #a40; }
  section { margin-bottom: 8px; }
  .err { color: #c00; padding: 8px; background: #fce8e6; border-radius: 4px; margin-bottom: 12px; }
  .hint { color: #888; font-size: 13px; }
  .footnote { margin-top: 18px; border-top: 1px solid #eee; padding-top: 10px; }
  table { border-collapse: collapse; width: 100%; font-size: 13px; }
  th, td { text-align: left; padding: 7px 10px; border-bottom: 1px solid #eee; vertical-align: top; }
  th { font-size: 11px; text-transform: uppercase; color: #888; font-weight: 600; }
  .num { text-align: right; font-variant-numeric: tabular-nums; }
  .name { font-weight: 600; } .slug { font-size: 11px; color: #888; font-family: monospace; }
  code { font-family: monospace; font-size: 12px; background: #f3f3f3; padding: 1px 4px; border-radius: 3px; }
  .dot { display: inline-block; width: 9px; height: 9px; border-radius: 50%; background: #ccc; }
  .dot.on { background: #0d904f; }
  .src { font-size: 12px; color: #666; }
  .rowact { white-space: nowrap; } .rowact button { margin-right: 4px; }
  .autopull { white-space: nowrap; font-size: 11px; }
  .autopull label { margin-right: 8px; color: #555; }
  .autopull label.implied { color: #aaa; }
  button { font-size: 12px; padding: 3px 9px; cursor: pointer; }
  button.primary { background: #1a73e8; color: #fff; border: 1px solid #1a73e8; border-radius: 3px; font-weight: 600; }
  button.primary:disabled { opacity: 0.5; cursor: default; }
  .merge { display: flex; align-items: center; gap: 12px; margin-top: 12px; }
  .merge-msg { font-size: 12px; color: #1a73e8; }
  .conflicts { margin-top: 12px; border: 1px solid #fde0a0; background: #fffbf0; border-radius: 4px; padding: 10px; }
  .conflicts h4 { margin: 0 0 8px; font-size: 13px; color: #b06000; }
  .conflicts label { margin-right: 10px; font-size: 12px; }
  .conflicts table { margin-bottom: 10px; }
  .rel { display: flex; align-items: center; gap: 12px; margin-bottom: 10px; }
  .counts { font-size: 12px; color: #666; }
  .badge { font-size: 11px; font-weight: 600; text-transform: uppercase; padding: 2px 8px; border-radius: 3px; }
  .rel-same { background: #eee; color: #666; }
  .rel-ahead { background: #e6f4ea; color: #0d904f; }
  .rel-behind { background: #e8f0fe; color: #1a73e8; }
  .rel-diverged { background: #fef7e0; color: #b06000; }
  .rel-unrelated { background: #fce8e6; color: #c00; }
  .diagram { overflow-x: auto; border: 1px solid #eee; border-radius: 4px; padding: 10px; background: #fafafa; }
  .tg-add { display: flex; gap: 6px; align-items: center; margin-top: 8px; flex-wrap: wrap; }
  .tg-add input { min-width: 180px; }
  .tg-add .err { color: #e66; }
</style>
