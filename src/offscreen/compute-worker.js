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
  if (d.kind === 'parse-done') { const r = _runs.get(d.runId); if (r) { _runs.delete(d.runId); r.resolve(d.results); } return; }
  if (d.kind === 'call') {
    // Brokered service the sandbox asked us to perform.
    let out, err = null;
    try {
      if (d.fn === 'db.query') out = (await q(d.args.sql, d.args.params || []));
      else if (d.fn === 'db.exec') out = (await exec(d.args.sql, d.args.params || []));
      else if (d.fn === 'asset') { const sl = String(_loadedSlug).split('#')[0]; out = await getAssetB64(sl, _resolveAssetDecl(sl, d.args.key)); }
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
async function loadBundle(slug, kind = 'compute') {
  await ensureFrame();
  const res = await execWorker('scraper:compute-bundle', { slug, kind });   // relayed to the worker
  if (!res || res.error) throw new Error(res?.error || `no ${kind} bundle for '${slug}'`);
  const tag = kind === 'compute' ? slug : `${slug}#${kind}`;
  if (_loadedSlug === tag && _loadedSha === res.sha) return;          // already current
  _loadedSlug = tag; _loadedSha = res.sha;
  const ready = new Promise((resolve, reject) => { _frame._bundleResolve = resolve; _frame._bundleReject = reject; });
  _frame.contentWindow.postMessage({ __compute: true, kind: 'init', code: res.code, manifest: res.manifest }, '*');
  await ready;
  console.log(`[compute] loaded ${slug}@${String(res.sha).slice(0, 8)} ${kind} bundle`);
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

// ---- Registered parsers over r (docs/APP-AUTHORING.md 1b) --------------------------------------
//
// manifest.parsers = { entry, items: [{ name, ops, table, conflict, version, batch }] }. The app's parsers bundle assigns
// self.__parsers = { name: (row) => [ {col: value, ...}, ... ] }: a PURE function of ONE captured r row
// ({id, ts, url, s, op, v}). It gets no DB, no network and no clock, so the same r row always parses the same way.
// The ENGINE (not the app, never the collector):
//   - reads r rows of the declared ops above the parser's cursor (r_op_id_idx seek per op, oldest first, `batch` rows);
//   - runs parse() on each in the sandbox;
//   - upserts every returned object into <prefix><table> (only columns the table has; req_id = r.id and seen_at = r.ts
//     unless the parser sets them), ON CONFLICT <conflict> DO UPDATE, so a re-parse REPLACES the earlier output;
//   - advances the cursor (compute_job_state job 'parser:<name>', value '<version>:<r.id>') past every row it read.
// RE-PARSE = bump the parser's `version` in the manifest: the cursor no longer matches, restarts at 0, and every
// stored capture is parsed again (no re-visit). A row whose parse() throws is logged loudly (log + last_error) and
// skipped; it is re-parsed on the next version bump.
function parseInSandbox(fn, rows) {
  const runId = ++_runSeq;
  return new Promise((resolve, reject) => {
    _runs.set(runId, { resolve, reject });
    _frame.contentWindow.postMessage({ __compute: true, kind: 'parse', runId, fn, rows }, '*');
    setTimeout(() => { if (_runs.has(runId)) { _runs.delete(runId); reject(new Error(`parser '${fn}' timeout`)); } }, 120000);
  });
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const _tableCols = new Map();   // table -> Set(columns), per tick
async function tableCols(table) {
  if (_tableCols.has(table)) return _tableCols.get(table);
  const rows = await q(`SELECT name FROM pragma_table_info(?)`, [table]);
  const set = new Set(rows.map(r => r.name));
  _tableCols.set(table, set);
  return set;
}

// One parser, up to `maxBatches` batches. Returns { processed (r rows read), written (rows upserted), done }.
async function runParser(app, p, maxBatches = 4) {
  const job = `parser:${p.name}`;
  const table = app.prefix + p.table;
  if (!IDENT.test(table)) throw new Error(`parser '${p.name}': bad table name '${table}'`);
  const conflictCols = String(p.conflict).replace(/[()\s]/g, '').split(',').filter(Boolean);
  if (!conflictCols.length || !conflictCols.every(c => IDENT.test(c))) throw new Error(`parser '${p.name}': bad conflict '${p.conflict}'`);
  const cols = await tableCols(table);
  if (!cols.size) throw new Error(`parser '${p.name}': table ${table} does not exist`);
  const st = await getJobState(app.slug, job);
  const m = /^(.*):(\d+)$/.exec(String(st.cursor || ''));
  let cursor = m && m[1] === p.version ? Number(m[2]) : 0;   // another version (or none) = parse everything again
  let processed = 0, written = 0, done = false;
  for (let b = 0; b < maxBatches && !done; b++) {
    const t0 = Date.now();
    // Oldest rows first, ONE AT A TIME (one r_op_id_idx seek per op for the next id), until `batch` rows or
    // maxBatchBytes of v (the batch is copied into the sandbox; HTML/RSC rows can be several MB). Always >= 1 row.
    const batch = [];
    let bytes = 0, at = cursor;
    while (batch.length < p.batch && (batch.length === 0 || bytes < p.maxBatchBytes)) {
      let next = null;
      for (const op of p.ops) {
        const r1 = (await q(`SELECT id FROM r WHERE op = ? AND id > ? ORDER BY id LIMIT 1`, [op, at]))[0];
        if (r1 && (next == null || r1.id < next)) next = r1.id;
      }
      if (next == null) break;
      const row = (await q(`SELECT id, ts, url, s, op, v FROM r WHERE id = ?`, [next]))[0];
      at = next;
      if (!row) continue;
      bytes += row.v == null ? 0 : String(row.v).length;
      if (batch.length > 0 && bytes > p.maxBatchBytes) break;   // over the cap: this row starts the next batch
      batch.push(row);
    }
    if (!batch.length) { done = true; await saveJobOk(app.slug, job, `${p.version}:${cursor}`, 0, Date.now() - t0); break; }
    const results = await parseInSandbox(p.name, batch);
    const errs = [];
    for (let i = 0; i < batch.length; i++) {
      const row = batch[i], res = results?.[i] || {};
      if (res.error) { errs.push(`r.id ${row.id}: ${res.error}`); continue; }
      for (const o of (Array.isArray(res.rows) ? res.rows : [])) {
        if (!o || typeof o !== 'object') continue;
        const rec = { ...o };
        if (cols.has('req_id') && rec.req_id == null) rec.req_id = row.id;
        if (cols.has('seen_at') && rec.seen_at == null) rec.seen_at = row.ts;
        const keys = Object.keys(rec).filter(k => cols.has(k) && IDENT.test(k));
        if (!conflictCols.every(c => keys.includes(c))) { errs.push(`r.id ${row.id}: output lacks conflict column(s) ${p.conflict}`); continue; }
        const vals = keys.map(k => { const v = rec[k]; return v == null ? null : (typeof v === 'object' ? JSON.stringify(v) : v); });
        const upd = keys.filter(k => !conflictCols.includes(k)).map(k => `"${k}" = excluded."${k}"`);
        await exec(`INSERT INTO "${table}" (${keys.map(k => `"${k}"`).join(', ')}) VALUES (${keys.map(() => '?').join(', ')})
                    ON CONFLICT (${conflictCols.map(c => `"${c}"`).join(', ')}) DO ${upd.length ? `UPDATE SET ${upd.join(', ')}` : 'NOTHING'}`, vals);
        written++;
      }
    }
    cursor = batch[batch.length - 1].id;
    processed += batch.length;
    done = batch.length < p.batch && bytes <= p.maxBatchBytes;
    if (errs.length) {
      const msg = `parser ${app.slug}/${p.name}: ${errs.length} row(s) failed: ${errs.slice(0, 3).join(' | ')}`.slice(0, 900);
      console.warn(`[compute] ${msg}`);
      try { await exec(`INSERT INTO log (source, level, msg) VALUES (?, 'error', ?)`, [app.slug, msg]); } catch {}
      // CUMULATIVE failure record for this parser version, shown on the app's Data tab (ParsersPanel), so skipped
      // rows stay visible after the next clean batch clears last_error. Resets when the version changes.
      try {
        const k = `parser_errors:${app.slug}:${p.name}`;
        let rec = null;
        try { rec = JSON.parse((await q(`SELECT value FROM _meta WHERE key = ?`, [k]))[0]?.value || 'null'); } catch {}
        if (!rec || rec.version !== p.version) rec = { version: p.version, failed: 0, ids: [] };
        rec.failed += errs.length;
        rec.ids = rec.ids.concat(errs.map(e => Number((/^r\.id (\d+)/.exec(e) || [])[1]) || null).filter(Boolean)).slice(-20);
        rec.last = errs[0].slice(0, 300);
        rec.at = new Date().toISOString();
        await exec(`INSERT INTO _meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`, [k, JSON.stringify(rec)]);
      } catch {}
      await saveJobOk(app.slug, job, `${p.version}:${cursor}`, batch.length, Date.now() - t0);
      await saveJobErr(app.slug, job, msg, Date.now() - t0);
    } else {
      await saveJobOk(app.slug, job, `${p.version}:${cursor}`, batch.length, Date.now() - t0);
    }
  }
  return { processed, written, done };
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
      // Optional _meta enable gate (default ON if the app declares none). It gates the app's compute JOBS only;
      // registered parsers (below) are the app's data ingest and always run.
      let jobsOn = true;
      if (app.enabledKey) {
        const g = await q(`SELECT value FROM _meta WHERE key=?`, [app.enabledKey]);
        if (g.length && String(g[0].value) === '0') jobsOn = false;
      }
      _tableCols.clear();
      for (const p of (app.parsers || [])) {
        if (only && (only.slug !== app.slug || only.job !== `parser:${p.name}`)) continue;
        try {
          await loadBundle(app.slug, 'parsers');
          const r = await runParser(app, p);
          summary.jobs++; summary.processed += r.processed;
          if (r.processed > 0) console.log(`[compute] ${app.slug}/parser:${p.name}: ${r.processed} r rows -> ${r.written} rows (done=${r.done})`);
        } catch (err) {
          const msg = String(err && err.message || err);
          await saveJobErr(app.slug, `parser:${p.name}`, msg, 0);
          summary.errors.push(`${app.slug}/parser:${p.name}: ${msg}`);
          console.warn(`[compute] ${app.slug}/parser:${p.name} failed:`, String(err && err.stack || err));
        }
      }
      let bundleLoaded = false;
      for (const job of (jobsOn ? app.jobs : [])) {
        if (only && (only.slug !== app.slug || only.job !== job.name)) continue;
        try {
          if (!bundleLoaded) { await loadBundle(app.slug, 'compute'); bundleLoaded = true; }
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
