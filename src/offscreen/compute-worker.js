// Engine per-app BACKGROUND COMPUTE framework (offscreen host side).
//
// Runs generic, incremental, throttled compute jobs (face detect/embed/cluster, etc.) defined
// PER-APP in the app manifest (manifest.compute), on the app's OWN data, entirely inside the shipped
// extension. Mirrors sync-push.js: init(queryWorker, execWorker) wires DB access; a SW `compute`
// alarm calls runComputeTick() which runs ONE incremental batch per enabled app's declared jobs.
//
// WHY a sandboxed iframe: ONNX Runtime Web (WASM) needs 'unsafe-eval'/'wasm-unsafe-eval' and blob:
// workers, which the offscreen's extension_pages CSP forbids but the manifest 'sandbox' CSP allows.
// So the app's compute CODE + ORT + models run in a hidden sandbox iframe (src/compute-host/
// sandbox.html) that this module hosts; we broker DB + model-asset bytes to it over postMessage
// (exactly like the dashboard host brokers chrome.runtime to its sandbox). The app bundle assigns
// self.__compute = { jobName: async (ctx, params) => ({processed, cursor, done}) }.
//
// INCREMENTAL BY CONTRACT (hard requirement — a job NEVER re-runs the whole set): the framework
// owns per-(app,job) cursor bookkeeping in compute_job_state. A tick hands the job its last cursor;
// the job processes only inputs past it, returns the advanced cursor + how many it processed +
// whether it's caught up (done). We persist the cursor ONLY on success; an error keeps the old
// cursor (the same batch retries next tick — inputs are never skipped) and is surfaced in last_error.
//
// ASSET CACHE (fetched-on-first-run): manifest.compute.models[] + .runtime declare {key,url,sha256}.
// On first use we fetch the URL (offscreen has connect-src *), verify sha256, and cache the bytes in
// _compute_asset; thereafter we serve from cache (offline). A sha256 mismatch is rejected.

let queryWorker = null;   // (sql, params) → { rows }
let execWorker = null;    // (type, payload) → result

export function init(_queryWorker, _execWorker) {
  queryWorker = _queryWorker;
  execWorker = _execWorker;
}

async function q(sql, params = []) {
  const r = await queryWorker(sql, params);
  if (r?.error) throw new Error(r.error);
  return r?.rows || [];
}
async function exec(sql, params = []) {
  const r = await execWorker('db:exec', { sql, params });
  if (r?.error) throw new Error(r.error);
  return r;
}

// ---- Asset cache (fetch-on-first-run, sha256-verified) --------------------------------------

function bytesToB64(u8) {
  // chunked to avoid arg-count blowups on large buffers
  let s = ''; const C = 0x8000;
  for (let i = 0; i < u8.length; i += C) s += String.fromCharCode.apply(null, u8.subarray(i, i + C));
  return btoa(s);
}
async function sha256Hex(u8) {
  const digest = await crypto.subtle.digest('SHA-256', u8);
  return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
}

// IN-MEMORY asset cache — keyed '<slug>/<key>'. Assets are ONNX models / WASM blobs of several MB,
// stored base64 (so ~1.33x that in TEXT). Re-reading one from SQLite pulls the whole blob through the
// SINGLE shared connection and holds the mutex for its entire duration: `SELECT data_b64 FROM
// _compute_asset` was measured at 33.2s under load, and every other caller (the collector's own
// queries, sync-push, snapshot, worker-tab launch) queues behind it. The bytes are immutable — the
// row is content-addressed by sha256 and only written on a cache MISS — so re-reading them per job
// tick is pure waste. Hold them in memory for the life of the offscreen document instead: the DB is
// touched once per asset per session, not once per tick.
const _assetMem = new Map();

// Return the cached base64 bytes for a declared asset, fetching+verifying+caching on first miss.
// `decl` = { key, url, sha256 } (sha256 optional but STRONGLY recommended). name = '<slug>/<key>'.
async function getAssetB64(slug, decl) {
  const name = `${slug}/${decl.key}`;
  const mem = _assetMem.get(name);
  if (mem !== undefined) return mem;                  // no DB touch at all on the hot path
  const hit = await q(`SELECT data_b64 FROM _compute_asset WHERE name = ?`, [name]);
  if (hit.length) { _assetMem.set(name, hit[0].data_b64); return hit[0].data_b64; }
  if (!decl.url) throw new Error(`asset '${name}' not cached and no url to fetch`);
  const resp = await fetch(decl.url);
  if (!resp.ok) throw new Error(`asset '${name}' fetch ${resp.status} from ${decl.url}`);
  const buf = new Uint8Array(await resp.arrayBuffer());
  const got = await sha256Hex(buf);
  if (decl.sha256 && got.toLowerCase() !== String(decl.sha256).toLowerCase()) {
    throw new Error(`asset '${name}' sha256 mismatch: expected ${decl.sha256}, got ${got}`);
  }
  const b64 = bytesToB64(buf);
  await exec(
    `INSERT INTO _compute_asset (name, url, sha256, content_type, size, data_b64)
       VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET url=excluded.url, sha256=excluded.sha256,
       content_type=excluded.content_type, size=excluded.size, data_b64=excluded.data_b64,
       fetched_at=datetime('now')`,
    [name, decl.url, got, resp.headers.get('content-type') || 'application/octet-stream', buf.length, b64]
  );
  _assetMem.set(name, b64);   // populate the in-memory cache so we never re-read this blob from SQLite
  console.log(`[compute] cached asset ${name} (${buf.length}B, sha256 ${got.slice(0, 12)}…)`);
  return b64;
}

// ---- Sandbox host (one hidden iframe, reused across ticks) -----------------------------------

let _frame = null;          // the hidden sandbox iframe element
let _frameReady = null;     // Promise<void> resolved on the sandbox's 'sandbox-ready'
let _loadedSlug = null;     // which app's compute bundle is currently eval'd in the sandbox
let _loadedSha = null;      // its sha (reload the bundle when it changes)
let _callSeq = 0;
const _calls = new Map();   // id → {resolve,reject}  (brokered service calls FROM the sandbox)
let _runSeq = 0;
const _runs = new Map();    // runId → {resolve,reject}
let _msgWired = false;

function ensureFrame() {
  if (_frame) return _frameReady;
  _frame = document.createElement('iframe');
  _frame.setAttribute('title', 'compute');
  _frame.style.cssText = 'position:absolute;width:0;height:0;border:0;left:-9999px;';
  // src is registered as a manifest 'sandbox' page → gets the eval-capable CSP.
  _frame.src = chrome.runtime.getURL('src/compute-host/sandbox.html');
  _frameReady = new Promise((resolve) => { _frame._readyResolve = resolve; });
  if (!_msgWired) { window.addEventListener('message', onSandboxMessage); _msgWired = true; }
  document.body.appendChild(_frame);
  return _frameReady;
}

async function onSandboxMessage(e) {
  const d = e.data;
  if (!d || !d.__compute || !_frame || e.source !== _frame.contentWindow) return;
  if (d.kind === 'sandbox-ready') { _loadedSlug = null; _loadedSha = null; _frame._readyResolve?.(); return; }
  if (d.kind === 'ready') { _frame._bundleResolve?.(d.jobs || []); return; }
  if (d.kind === 'error') { _frame._bundleReject?.(new Error(d.error)); return; }
  if (d.kind === 'run-done') { const r = _runs.get(d.runId); if (r) { _runs.delete(d.runId); r.resolve(d.result); } return; }
  if (d.kind === 'run-error') { const r = _runs.get(d.runId); if (r) { _runs.delete(d.runId); r.reject(new Error(d.error)); } return; }
  if (d.kind === 'call') {
    // Brokered service the sandbox asked us to perform.
    let out, err = null;
    try {
      if (d.fn === 'db.query') out = (await q(d.args.sql, d.args.params || []));
      else if (d.fn === 'db.exec') out = (await exec(d.args.sql, d.args.params || []));
      else if (d.fn === 'asset') out = await getAssetB64(_loadedSlug, _resolveAssetDecl(_loadedSlug, d.args.key));
      else if (d.fn === 'log') { console.log(`[compute:${_loadedSlug}]`, d.args.msg); out = true; }
      else throw new Error(`unknown brokered fn '${d.fn}'`);
    } catch (ex) { err = String(ex && ex.message || ex); }
    try { _frame.contentWindow.postMessage({ __compute: true, kind: 'response', id: d.id, result: out, error: err }, '*'); } catch {}
  }
}

// The declared asset (with url+sha256) for a key, looked up on the app's cached compute config.
let _cfgBySlug = new Map();   // slug → compute config (from scraper:compute-config)
function _resolveAssetDecl(slug, key) {
  const cfg = _cfgBySlug.get(slug);
  const all = [...(cfg?.models || []), ...runtimeDecls(cfg?.runtime)];
  const decl = all.find(a => a.key === key);
  if (!decl) throw new Error(`app '${slug}' declares no compute asset '${key}'`);
  return decl;
}
// The ORT 1.16.3 runtime = two fetched assets: the UMD .js (eval'd → self.ort) and the .wasm (loaded
// by fetch, never import). manifest.compute.runtime = { js:{key,url,sha256}, wasm:{key,url,sha256},
// wasmName } — the sandbox reads runtime.js/.wasm keys ('ort'/'ort-wasm' default) to know which asset
// to fetch. We surface both as fetchable asset decls under those keys.
function runtimeDecls(runtime) {
  if (!runtime) return [];
  const out = [];
  const js = runtime.js || {};
  const wasm = runtime.wasm || {};
  if (js.url) out.push({ key: runtime.jsKey || 'ort', url: js.url, sha256: js.sha256 });
  if (wasm.url) out.push({ key: runtime.wasmKey || 'ort-wasm', url: wasm.url, sha256: wasm.sha256 });
  return out;
}

// Load (or reload) the app's compute bundle into the sandbox. Reloads when the app's sha changes
// (dev hot-reload) — the sandbox re-evals fresh.
async function loadBundle(slug) {
  await ensureFrame();
  const res = await execWorker('scraper:compute-bundle', { slug });   // relayed to the worker
  if (!res || res.error) throw new Error(res?.error || `no compute bundle for '${slug}'`);
  if (_loadedSlug === slug && _loadedSha === res.sha) return;          // already current
  _loadedSlug = slug; _loadedSha = res.sha;
  const ready = new Promise((resolve, reject) => { _frame._bundleResolve = resolve; _frame._bundleReject = reject; });
  _frame.contentWindow.postMessage({ __compute: true, kind: 'init', code: res.code, manifest: res.manifest }, '*');
  await ready;
  console.log(`[compute] loaded ${slug}@${String(res.sha).slice(0, 8)} bundle`);
}

// Run ONE job's incremental batch in the sandbox. Returns the job's {processed, cursor, done}.
function runJobInSandbox(job, params) {
  const runId = ++_runSeq;
  return new Promise((resolve, reject) => {
    _runs.set(runId, { resolve, reject });
    _frame.contentWindow.postMessage({ __compute: true, kind: 'run', runId, job, params }, '*');
    setTimeout(() => { if (_runs.has(runId)) { _runs.delete(runId); reject(new Error(`compute job '${job}' timeout`)); } }, 120000);
  });
}

// ---- Job-state (incremental cursor) ---------------------------------------------------------

async function getJobState(slug, job) {
  const rows = await q(`SELECT cursor, processed_total FROM compute_job_state WHERE slug=? AND job=?`, [slug, job]);
  return rows[0] || { cursor: null, processed_total: 0 };
}
async function saveJobOk(slug, job, cursor, processed, ms) {
  await exec(
    `INSERT INTO compute_job_state (slug, job, cursor, running, processed_total, last_batch, last_ms, last_run_at, last_ok_at, last_error)
       VALUES (?, ?, ?, 0, ?, ?, ?, datetime('now'), datetime('now'), NULL)
     ON CONFLICT(slug, job) DO UPDATE SET cursor=excluded.cursor, running=0,
       processed_total=compute_job_state.processed_total+excluded.last_batch,
       last_batch=excluded.last_batch, last_ms=excluded.last_ms,
       last_run_at=excluded.last_run_at, last_ok_at=excluded.last_ok_at, last_error=NULL`,
    [slug, job, cursor, processed, processed, ms]
  );
}
async function saveJobErr(slug, job, errMsg, ms) {
  await exec(
    `INSERT INTO compute_job_state (slug, job, cursor, running, last_ms, last_run_at, last_error)
       VALUES (?, ?, NULL, 0, ?, datetime('now'), ?)
     ON CONFLICT(slug, job) DO UPDATE SET running=0, last_ms=excluded.last_ms,
       last_run_at=excluded.last_run_at, last_error=excluded.last_error`,
    [slug, job, ms, errMsg]
  );
}

// ---- Public entrypoints ---------------------------------------------------------------------

let _ticking = false;

// One compute tick: for each enabled app with a compute manifest, run each of its jobs' incremental
// batch. Cheap no-op when nothing is enabled or everything is caught up. Called by the SW `compute`
// alarm. `only` (optional) restricts to one {slug, job} for a manual/dashboard-triggered run.
export async function runComputeTick(only = null) {
  if (_ticking) return { skipped: 'already ticking' };
  _ticking = true;
  const summary = { apps: 0, jobs: 0, processed: 0, errors: [] };
  try {
    const cfgRes = await execWorker('scraper:compute-config', {});
    const apps = cfgRes?.apps || [];
    for (const app of apps) {
      _cfgBySlug.set(app.slug, app);
      // Optional _meta enable gate (default ON if the app declares none).
      if (app.enabledKey) {
        const g = await q(`SELECT value FROM _meta WHERE key=?`, [app.enabledKey]);
        if (g.length && String(g[0].value) === '0') continue;
      }
      let bundleLoaded = false;
      for (const job of app.jobs) {
        if (only && (only.slug !== app.slug || only.job !== job.name)) continue;
        try {
          if (!bundleLoaded) { await loadBundle(app.slug); bundleLoaded = true; }
          const st = await getJobState(app.slug, job.name);
          const t0 = Date.now();
          const r = await runJobInSandbox(job.name, { cursor: st.cursor, batch: job.batch, ...job.params });
          const ms = Date.now() - t0;
          const processed = Number(r?.processed || 0);
          await saveJobOk(app.slug, job.name, r?.cursor ?? st.cursor, processed, ms);
          summary.jobs++; summary.processed += processed;
          if (processed > 0) console.log(`[compute] ${app.slug}/${job.name}: +${processed} in ${ms}ms (done=${!!r?.done})`);
        } catch (err) {
          const msg = String(err && err.message || err);
          await saveJobErr(app.slug, job.name, msg, 0);
          summary.errors.push(`${app.slug}/${job.name}: ${msg}`);
          console.warn(`[compute] ${app.slug}/${job.name} failed:`, String(err && err.stack || err));
        }
      }
      summary.apps++;
    }
  } finally { _ticking = false; }
  return summary;
}

// Manual single-run (dashboard "Run now" button) — runs one job to caught-up (loops until done or a
// cap), so a user can kick a pipeline without waiting for the alarm cadence.
export async function runComputeJobNow(slug, job, maxTicks = 50) {
  let total = 0, ticks = 0, done = false;
  while (ticks < maxTicks && !done) {
    const s = await runComputeTick({ slug, job });
    ticks++;
    // A tick can return {skipped:'already ticking'} (no processed/errors) — treat as "come back later".
    if (s && s.skipped) { await new Promise(r => setTimeout(r, 250)); continue; }
    total += Number(s?.processed || 0);
    if (s?.errors && s.errors.length) return { error: s.errors[0], processed: total, ticks };
    if (Number(s?.processed || 0) === 0) done = true;   // caught up
  }
  return { processed: total, ticks, done };
}
