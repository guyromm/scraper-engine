// CAPTURE CONTENT KEYS (2026-11-13, board #269/1).
// An app may declare, per op, which part of a response its views actually extract:
//   capture.contentKeys: [{ ops: ['<op>', ...], items: '<dot path to an array>', fields: ['<dot path in an item>', ...] }]
// At capture time (the one moment the parsed body is in hand) the engine reduces the response to the sorted list of
// those field tuples and hashes it. Two captures with the same key carry the same items, so a view that keeps only
// the FIRST sighting of each item can skip every later capture with that key without parsing its body.
// A hash of the whole body would not work: measured over 6,384 Instagram grid captures, 0 were byte-identical
// (counts, cursors and signed URLs change on every fetch) while 81% repeated an earlier capture's set of posts.
// Returns null when the response does not have the declared shape: such a capture is processed as before.

function at(obj, path) {
  let cur = obj;
  for (const k of String(path).split('.')) {
    if (cur == null) return undefined;
    cur = cur[k];
  }
  return cur;
}

// FNV-1a over the string, twice with different offset bases → 64 bits as 16 hex chars. Not cryptographic: a
// collision only makes one view skip one capture, and at 64 bits that is negligible for this volume.
function hash64(s) {
  let a = 0x811c9dc5, b = 0xcbf29ce4;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c, 0x01000193 ^ 0x5bd1e995) >>> 0;
  }
  return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0');
}

// spec: { items, fields } ; body: the parsed response object, or its text (a leading `for (;;);` guard is stripped).
export function contentKey(spec, body) {
  if (!spec || body == null) return null;
  let obj = body;
  if (typeof body === 'string') {
    try { obj = JSON.parse(body.startsWith('for (') ? body.slice(body.indexOf(';;);') + 4) : body); } catch { return null; }
  }
  const items = at(obj, spec.items);
  if (!Array.isArray(items)) return null;
  const tuples = items.map((it) => JSON.stringify((spec.fields || []).map((f) => at(it, f) ?? null))).sort();
  return `${items.length}:${hash64(tuples.join('\n'))}`;
}
