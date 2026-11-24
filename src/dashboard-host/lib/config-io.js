// Dashboard-host client for config export/import (engine + app configuration portability).
// Thin wrapper over the worker's config:* handlers (via chrome.runtime — the host is a real
// extension page). See src/worker/config-io.js for the model + JSON shape.

async function send(msg) {
  const r = await chrome.runtime.sendMessage(msg);
  if (r?.error) throw new Error(r.error);
  return r;
}

// { engine:[{id,label,key,count}], apps:{slug:{name,entities:[...]}} } — for the export selection UI.
export function listEntities() { return send({ type: 'config:list' }); }

// selection: { engine:[id...], apps:{slug:[id...]} } — omit for everything. Returns the export doc.
export async function exportConfig(selection = null) {
  const doc = await send({ type: 'config:export', selection });
  // Stamp the export time on the client (the worker can't use Date.now reliably in some contexts).
  try { doc.exportedAt = new Date().toISOString(); } catch {}
  return doc;
}

// Analyze an uploaded config doc vs local → per-entity/per-row/per-field diff (no DB writes).
export function analyze(imported) { return send({ type: 'config:analyze', imported }); }

// Apply the user's decisions: [{scope,slug,entityId,key,action:'insert'|'update',row,fields}].
export function apply(decisions) { return send({ type: 'config:apply', decisions }); }
