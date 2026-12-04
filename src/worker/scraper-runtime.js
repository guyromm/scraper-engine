// Scraper runtime resolution: get an enabled scraper's manifest + collector code so the
// engine can drive capture/collection FROM the package. The ONLY source is the
// DB-checked-out scraper package (#28/#29) — there is NO build-time glob fallback. The
// engine ships ZERO app code; an app must be present in the DB git store (pulled over P2P
// or seeded via `./app <slug> push`) before it can be instantiated. This is what keeps the
// engine truly app-agnostic — no apps/* is inlined into the bundle.

import { checkoutScraper } from '../db/scraper-git.js';

const dec = new TextDecoder();

// Normalize the on-disk manifest (scraper-engine/master schema) into the canonical internal
// shape the rest of the engine consumes. The manifest format is owned by the shared
// remote (engineApi/match/collector.file/snapshotMap/seeds); this adapter maps it to
// stable field names so engine code doesn't chase manifest renames. Tolerates both the
// scraper-engine layout and a couple of legacy aliases.
export function normalizeManifest(m) {
  if (!m) return null;
  const match = m.match || {};
  // hosts: userScript match patterns (also the capture host gate).
  const hosts = match.hosts || m.collector?.matches || [];
  // capture: scraper-engine uses match.capture[].urlRegex (the URL→__NEXT_DATA__ extraction).
  const captureRules = match.capture || [];
  const hostPattern = hosts.length
    // derive a host-substring regex from the match globs (strip scheme/path wildcards)
    ? hosts.map(h => h.replace(/^\*:\/\/\*?\.?/, '').replace(/\/.*$/, '').replace(/\./g, '\\.')).filter(Boolean).join('|')
    : 'yad2\\.co\\.il';
  return {
    raw: m,
    scraperId: m.scraperId || m.id,
    tablePrefix: m.tablePrefix || '',
    schemaDir: (m.schema?.dir || 'schema').replace(/\/$/, ''),
    configDir: (m.config?.dir || 'config').replace(/\/$/, ''),
    collector: {
      id: m.collector?.id || `${m.scraperId || m.id}-collector`,
      file: m.collector?.file || m.collector?.codeUrl || 'content/index.js',
      matches: hosts,
      runAt: m.collector?.runAt || 'document_idle',
      world: m.collector?.world || 'USER_SCRIPT',
    },
    capture: {
      hostPattern,
      bodyMimes: m.capture?.bodyMimes || ['json', 'html'],
      // Each match.capture[].urlRegex → a nextData extraction (scriptId implicit).
      nextData: captureRules.map(c => ({ urlPattern: c.urlRegex, scriptId: c.scriptId || '__NEXT_DATA__' }))
        .filter(n => n.urlPattern),
      // APP-DECLARED OP RULES (2026-09-07) — the generic capture-time op-tagging facility. Any app may
      // declare capture.opRules: [{ match: <regex src>, op: <name> }] (or match.opRules); the engine
      // threads them into extractOpName so the app's snapshot VIEWS match r.op (a covering seek via
      // r_op_id_idx) INSTEAD of url LIKE '%…%' (a forbidden full scan of the multi-GB r table that
      // wedges the connection). Not app-specific: FB/IG's built-ins are the same idea hardcoded.
      opRules: (m.capture?.opRules || match.opRules || [])
        .filter(o => o && o.match && o.op)
        .map(o => ({ match: String(o.match), op: String(o.op) })),
      // APP-DECLARED RAW-HTML CAPTURE (2026-09-09) — the generic "store the raw HTML document"
      // facility. By default the engine DROPS a top-level HTML response that has no extractable JSON
      // (no __NEXT_DATA__ island, not a JSON/graphql API) — it stores only parseable bodies. An app
      // whose data lives in server-rendered HTML PROSE (e.g. seloger's listing detail: DPE/GES,
      // heating, taxe foncière, amenities — none of which are in any JSON it serves) declares
      // capture.rawHtml: [{ urlRegex }]; a response whose URL matches is stored VERBATIM (r.v = the raw
      // HTML text, via the existing isRaw path), so an app view/compute job can parse those fields from
      // the captured document. Not app-specific — any HTML-scraping app can use it. Pair with an opRule
      // so views match r.op (indexed), never url LIKE.
      // With jsonScriptMarkers (a string or array, 2026-11-28) only the page's <script type="application/json">
      // blocks containing a marker are kept, parsed, as a JSON array (src/shared/html-json-blocks.js), instead of
      // the whole document: Facebook's event pages hold their fields in ~6 of ~160 such blocks (~140 KB of 5 MB).
      rawHtml: (m.capture?.rawHtml || match.rawHtml || [])
        .filter(o => o && o.urlRegex)
        .map(o => ({ urlPattern: String(o.urlRegex), ...(o.jsonScriptMarkers ? { jsonScriptMarkers: o.jsonScriptMarkers } : {}) })),
      // APP-DECLARED CONTENT KEYS (2026-11-13, #269/1): per op, the items + fields its views extract; the capture
      // path hashes them into r_content_key so a first-sighting view can skip repeat captures. See shared/content-key.js.
      contentKeys: (m.capture?.contentKeys || match.contentKeys || [])
        .filter(k => k && Array.isArray(k.ops) && k.ops.length && k.items)
        .map(k => ({ ops: k.ops.map(String), items: String(k.items), fields: (k.fields || []).map(String) })),
      maxBodyBytes: m.capture?.maxBodyBytes || 100 * 1024 * 1024,
    },
    snapshotMap: m.snapshotMap || m.snapshots?.tables || [],
    // Periodic derived-data jobs the snapshot cycle runs (resolveMaterialized / refreshRollups
    // read these off the normalized manifest). These were previously only present on .raw, so
    // reading rt.manifest.materialized returned undefined and the jobs silently did nothing —
    // surface them here so the engine's generic job runners actually see them.
    materialized: m.materialized || [],
    rollup: m.rollup || [],
    aggregates: m.aggregates || [],   // incremental batched aggregates (snapshot.js refreshAggregates)
    seeds: m.seeds || [],
    // Dashboard: the app's UI bundle path within its package (a single self-contained JS
    // string the sandboxed host evals). The engine ships no UI; the app carries it.
    dashboard: m.dashboard ? { entry: m.dashboard.entry || 'dashboard/bundle.js', ...m.dashboard } : null,
    // Active-collection config: which table holds the per-worker collection efforts, and
    // the base URL the orchestrator opens worker tabs on. Explicit manifest fields win;
    // else derived — effortTable from tablePrefix ('<pfx>collection_effort'), baseUrl from
    // the first match host glob ('*://*.yad2.co.il/...' → 'https://www.yad2.co.il'). This
    // keeps the engine's collection orchestrator app-agnostic.
    collection: (() => {
      const pfx = m.tablePrefix || '';
      const c = m.collection || {};
      let baseUrl = c.baseUrl;
      if (!baseUrl && hosts.length) {
        const host = hosts[0].replace(/^\*:\/\/\*?\.?/, '').replace(/\/.*$/, '');
        if (host) baseUrl = 'https://www.' + host.replace(/^www\./, '');
      }
      return {
        // effort-table mode (yad2): the orchestrator queries effortTable for per-worker rows.
        // self-drive mode (facebook): the orchestrator opens ONE worker tab at baseUrl#workerHash
        // and the collector navigates itself from its own target table. selfDrive picks the mode.
        effortTable: c.effortTable || (pfx + 'collection_effort'),
        baseUrl: baseUrl || null,
        selfDrive: !!c.selfDrive,
        workerHash: c.workerHash || null,          // hash marker the collector gates on (e.g. '_fbw')
        autocollectKey: c.autocollectKey || null,  // _meta key that toggles this app's autocollection
        workerCountKey: c.workerCountKey || null,  // _meta key holding the desired worker-tab count (default 1)
        // Longest silence (no diag mark) that is NORMAL for this collector. Apps that visit once an hour and sleep in
        // between (hulyo, lastminute) declare it so the SW's stale-collector check does not call them wedged.
        maxSilentMinutes: Number(c.maxSilentMinutes) > 0 ? Number(c.maxSilentMinutes) : null,
        // Every host the app's pages live on (match.hosts globs -> bare hosts, '*://*.yad2.co.il/*' -> 'yad2.co.il'), so the
        // SW counts a worker tab on ANY of them as on its own host, not only the baseUrl's (multi-site apps, 2026-12-04).
        hosts: [...new Set(hosts.map((g) => String(g).replace(/^[a-z*]+:\/\//i, '').replace(/^\*\./, '').replace(/[/:].*$/, '')).filter((h) => h && !h.includes('*')))],
      };
    })(),
  };
}

// Resolve a scraper's manifest from the DB scraper package (the only source). Returns the
// raw parsed manifest object or null. Use normalizeManifest() for the engine-canonical shape.
export async function resolveManifest(db, slug) {
  try {
    const co = await checkoutScraper(db, slug);
    if (co.manifest) return co.manifest;
  } catch { /* not in registry / no repo in the DB store yet */ }
  return null;  // DB is the only source — no build-time fallback (engine ships no apps)
}

// Resolve a scraper's collector JS string. collector.file is relative to the package
// root (e.g. 'content/index.js'). DB checkout first, build-glob fallback.
export async function resolveCollectorCode(db, slug, norm) {
  const file = norm?.collector?.file || 'content/index.js';
  try {
    const co = await checkoutScraper(db, slug);
    if (co.files.has(file)) return dec.decode(co.files.get(file));
  } catch { /* not in the DB store */ }
  return null;  // DB is the only source — no build-time fallback (engine ships no apps)
}

// Resolve an app's dashboard bundle (a self-contained JS string) from its DB package. The
// sandboxed host evals this to render the app's UI. Returns { code, slug, manifest } or
// null if the app declares/ships no dashboard.
export async function resolveDashboardBundle(db, slug) {
  const raw = await resolveManifest(db, slug);
  const norm = normalizeManifest(raw);
  const entry = norm?.dashboard?.entry;
  if (!entry) return null;
  try {
    const co = await checkoutScraper(db, slug);
    // Return co.sha so the host can hot-reload: it polls this app's installed_sha and re-fetches +
    // re-evals the bundle when the sha changes (a dev push+enable), without a page reload.
    if (co.files.has(entry)) return { code: dec.decode(co.files.get(entry)), slug, manifest: norm.raw, sha: co.sha };
  } catch { /* not in the DB store */ }
  return null;
}

// Pick the dashboard bundle from the first ENABLED app that ships one.
export async function resolveActiveDashboard(db) {
  const en = await db.query(`SELECT id FROM scraper WHERE enabled = 1 ORDER BY id`);
  for (const row of en.rows) {
    const b = await resolveDashboardBundle(db, row.id);
    if (b) return b;
  }
  return null;
}

// Resolve an app's COMPUTE bundle (a self-contained JS string the compute sandbox evals to assign
// self.__compute = { jobName: async fn(ctx, params) }). manifest.compute declares { entry, runtime:
// {mjs,wasm}, models:[{key,url,sha256,...}], jobs:[{name,alarmEveryMin,batch,...}] }. Returns
// { code, slug, manifest, sha } or null if the app ships no compute section. co.sha lets the
// framework hot-reload the bundle on a dev push (same pattern as the dashboard).
// kind 'parsers' resolves manifest.parsers.entry instead (the app's registered parsers over r, see
// computeAppsConfig and docs/APP-AUTHORING.md section 1b).
export async function resolveComputeBundle(db, slug, kind = 'compute') {
  const raw = await resolveManifest(db, slug);
  const compute = kind === 'parsers' ? raw?.parsers : raw?.compute;
  const entry = compute?.entry;
  if (!entry) return null;
  try {
    const co = await checkoutScraper(db, slug);
    if (co.files.has(entry)) return { code: dec.decode(co.files.get(entry)), slug, manifest: raw, compute, sha: co.sha };
  } catch { /* not in the DB store */ }
  return null;
}

// Every ENABLED app that declares a manifest.compute section, with its compute config (NOT the code —
// just enough for the framework to know what jobs exist + their cadence). The framework fetches the
// code lazily via resolveComputeBundle when a tick actually runs.
export async function computeAppsConfig(db) {
  const en = await db.query(`SELECT id FROM scraper WHERE enabled = 1 AND COALESCE(user_disabled,0)=0 ORDER BY id`);
  const out = [];
  for (const row of en.rows) {
    const raw = await resolveManifest(db, row.id);
    const hasJobs = !!(raw?.compute?.entry && Array.isArray(raw.compute.jobs) && raw.compute.jobs.length);
    // REGISTERED PARSERS (docs/APP-AUTHORING.md 1b): manifest.parsers = { entry, items: [{ name, ops, table,
    // conflict, version, batch }] }. The ENGINE reads r (op seek, above the parser's cursor), hands each row to the
    // app's pure parse function in the sandbox, and upserts the result into the declared table.
    const parsers = (raw?.parsers?.entry && Array.isArray(raw.parsers.items) ? raw.parsers.items : [])
      .filter(p => p && p.name && Array.isArray(p.ops) && p.ops.length && p.table && p.conflict)
      .map(p => ({ name: String(p.name), ops: p.ops.map(String), table: String(p.table), conflict: String(p.conflict),
                   version: String(p.version || '1'), batch: Math.max(1, Math.min(50, Number(p.batch) || 5)),
                   // bytes per batch (sum of length(v)): the batch is copied into the sandbox, and HTML/RSC rows can be MBs
                   maxBatchBytes: Math.max(256 * 1024, Math.min(32 * 1048576, Number(p.maxBatchBytes) || 8 * 1048576)) }));
    if (!hasJobs && !parsers.length) continue;
    out.push({
      slug: row.id,
      prefix: raw.tablePrefix || '',
      enabledKey: hasJobs ? (raw.compute.enabledKey || null) : null,   // optional _meta gate (default ON if absent)
      runtime: raw?.compute?.runtime || {},
      models: raw?.compute?.models || [],
      jobs: hasJobs ? raw.compute.jobs.map(j => ({
        name: j.name,
        alarmEveryMin: j.alarmEveryMin || 5,
        batch: j.batch || 20,
        params: j.params || {},
      })) : [],
      parsers,
    });
  }
  return out;
}

// All enabled scrapers' runtime descriptors (manifest + resolved collector code), for
// the SW to register collectors and configure capture. One round-trip, no per-scraper
// chatter across the worker boundary.
export async function enabledScraperRuntimes(db) {
  const en = await db.query(`SELECT id, installed_sha FROM scraper WHERE enabled = 1`);
  const out = [];
  for (const row of en.rows) {
    const raw = await resolveManifest(db, row.id);
    if (!raw) continue;
    // Only SCRAPER manifests drive capture/collection. The 'engine' repo is tracked in the
    // store (so the Apps view can show its HEAD) but its manifest.json is the Chrome
    // EXTENSION manifest (manifest_version/background/…) — no engineApi, no collector. Skip
    // those: without this guard normalizeManifest fabricates a bogus 'engine-collector' with
    // the yad2 hostPattern fallback, and the engine wrongly appears as a capture runtime.
    if (!raw.engineApi || !raw.collector) continue;
    const norm = normalizeManifest(raw);
    const code = await resolveCollectorCode(db, row.id, norm);
    // manifest = the normalized shape the SW consumes (collector{id,matches,runAt,world}, capture{...}).
    // installedSha = the app's git installed_sha — the CODE VERSION that produces this app's snapshot
    // rows. Carried so the snapshot catalog can advertise, per table, which app version made the data
    // (a receiving peer otherwise sees rows with no idea which collector version produced them).
    out.push({ slug: row.id, manifest: norm, collectorCode: code, installedSha: row.installed_sha || null });
  }
  return out;
}
