// Engine-level LLM tools — the "sanctioned path" by which the assistant queries app data.
//
// Each enabled app MAY declare read-only SQL tools in its manifest (`tools: [{name, description,
// params, sql, returns}]`). This module gathers them across all enabled apps, exposes them to the
// LLM in OpenAI function-tool shape, and executes a called tool by binding its declared params and
// running the declared SELECT read-only. Apps declare WHAT is callable; the engine enforces HOW
// (read-only, parameterized, no interpolation) — so the model never runs arbitrary SQL.
//
// SAFETY MODEL (first cut — read-only only):
//   • A tool's `sql` MUST be a single SELECT (or WITH…SELECT). Reject `;`, and any leading keyword
//     other than SELECT/WITH. This is checked at GATHER time so a bad tool never reaches the model.
//   • Params are bound, never string-interpolated. The manifest SQL uses `:name` placeholders; we
//     rewrite them to the worker's `?` placeholders IN TEXT ORDER and build the positional args in
//     that same order (the worker binds `?`/`$N` BY TEXT POSITION — see sqlite-param memory).
//   • Tool names are namespaced `<slug>__<name>` so two apps can't collide.

import { resolveManifest } from './scraper-runtime.js';

// A declared tool's SQL must be a lone read-only SELECT. Returns true if safe.
function isReadOnlySelect(sql) {
  if (typeof sql !== 'string') return false;
  const s = sql.trim().replace(/\s+/g, ' ');
  if (!s) return false;
  // No statement terminator that could chain a second statement (allow a single trailing ';').
  const body = s.endsWith(';') ? s.slice(0, -1) : s;
  if (body.includes(';')) return false;
  return /^(select|with)\b/i.test(body);
}

// Rewrite `:name` placeholders → `?`, in text order, returning { sql, order:[name,...] }. A name may
// appear multiple times (e.g. `:chat_id IS NULL OR chat_id = :chat_id`) — each occurrence gets its
// own `?` and its own entry in `order`, so the positional args line up. `:name` inside a quoted
// string literal is left untouched.
function bindNamed(sql) {
  let out = '', inStr = false, order = [];
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'" && sql[i - 1] !== '\\') { inStr = !inStr; out += ch; continue; }
    if (!inStr && ch === ':' && /[a-zA-Z_]/.test(sql[i + 1] || '')) {
      let j = i + 1;
      while (j < sql.length && /[a-zA-Z0-9_]/.test(sql[j])) j++;
      order.push(sql.slice(i + 1, j));
      out += '?';
      i = j - 1;
    } else out += ch;
  }
  return { sql: out, order };
}

// Coerce a param value to the declared type; apply defaults; enforce required. Returns the value or
// throws. `limit` is additionally clamped to 1..500 by the caller's SQL, but we also cap numbers.
function coerceParam(spec, val) {
  const t = spec?.type || 'string';
  if (val === undefined || val === null || val === '') {
    if (spec?.required) throw new Error(`missing required param`);
    if ('default' in (spec || {})) return spec.default;
    return null;                       // bound as NULL — the SQL handles optional filters
  }
  if (t === 'number') { const n = Number(val); if (!Number.isFinite(n)) throw new Error('not a number'); return Math.min(Math.max(n, 0), 500); }
  return String(val);
}

// Gather declared tools from every enabled app. Returns:
//   { openaiTools:[{type:'function',function:{name,description,parameters}}], registry:{ fqName:{slug,tool} } }
export async function gatherLlmTools(db, execQuery) {
  const en = await execQuery(`SELECT id FROM scraper WHERE enabled = 1 AND COALESCE(user_disabled,0)=0 AND id <> 'engine' ORDER BY id`);
  const openaiTools = [];
  const registry = {};
  for (const row of (en.rows || [])) {
    const slug = row.id;
    let manifest = null;
    try { manifest = await resolveManifest(db, slug); } catch { continue; }
    const tools = manifest?.tools;
    if (!Array.isArray(tools)) continue;
    for (const tool of tools) {
      if (!tool?.name || !isReadOnlySelect(tool.sql)) continue;   // skip malformed / non-readonly
      const fq = `${slug}__${tool.name}`;
      // Build a JSON-schema `parameters` object from the declared params map.
      const props = {}, required = [];
      for (const [pname, spec] of Object.entries(tool.params || {})) {
        props[pname] = { type: spec.type === 'number' ? 'number' : 'string', description: spec.description || '' };
        if (spec.required) required.push(pname);
      }
      openaiTools.push({
        type: 'function',
        function: {
          name: fq,
          description: `[${manifest.name || slug}] ${tool.description || tool.name}`,
          parameters: { type: 'object', properties: props, required },
        },
      });
      registry[fq] = { slug, tool };
    }
  }
  return { openaiTools, registry };
}

// Execute a gathered tool by fq name with the model-supplied args. Read-only; returns
// { ok, columns, rows } or { ok:false, error }. `registry` is from gatherLlmTools.
export async function runLlmTool(execQuery, registry, fqName, args) {
  const entry = registry?.[fqName];
  if (!entry) return { ok: false, error: `unknown tool '${fqName}'` };
  const { tool } = entry;
  if (!isReadOnlySelect(tool.sql)) return { ok: false, error: 'tool sql is not read-only' };
  try {
    const { sql, order } = bindNamed(tool.sql);
    // Bind each `?` occurrence in text order from the (coerced) named args.
    const values = order.map((pname) => coerceParam(tool.params?.[pname], args?.[pname]));
    const res = await execQuery(sql, values);
    // Cap the payload handed back to the model so a huge result can't blow the context.
    const rows = (res.rows || []).slice(0, 200);
    return { ok: true, columns: res.columns || (rows[0] ? Object.keys(rows[0]) : []), rows, truncated: (res.rows || []).length > rows.length };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}
