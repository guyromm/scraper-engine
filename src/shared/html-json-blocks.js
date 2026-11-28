// HTML JSON-BLOCK EXTRACTION (capture.rawHtml[].jsonScriptMarkers).
//
// Some sites server-render a page's data into many <script type="application/json"> blocks of an HTML
// document (Facebook's event pages: ~160 blocks in a ~5 MB page, the event's fields in about 6 of them,
// no GraphQL op carrying them). Storing the whole document verbatim (plain rawHtml) costs ~5 MB per page
// and leaves a view to dig JSON out of HTML text. With markers, capture keeps only the blocks whose text
// contains one of the marker strings, parsed, as a JSON array: r.v = [block, block, ...] (~140 KB there),
// so an app view reads it with json_each like any other capture.
//
// Returns the parsed blocks in document order. A block that matches a marker but fails JSON.parse is
// skipped (counted in `bad`). No match → blocks is empty and the caller stores nothing.

const OPEN_RE = /<script\b[^>]*\btype\s*=\s*["']application\/json["'][^>]*>/gi;

export function extractJsonScriptBlocks(html, markers) {
  const out = { blocks: [], scanned: 0, bad: 0 };
  if (typeof html !== 'string' || !html || !Array.isArray(markers) || !markers.length) return out;
  OPEN_RE.lastIndex = 0;
  let m;
  while ((m = OPEN_RE.exec(html)) !== null) {
    const start = m.index + m[0].length;
    // JSON inside a script element cannot contain a literal "</script" (servers escape it as <\/script),
    // so the first one closes the block.
    const end = html.indexOf('</script', start);
    if (end < 0) break;
    out.scanned++;
    OPEN_RE.lastIndex = end;
    const text = html.slice(start, end);
    if (!markers.some((k) => text.includes(k))) continue;
    try { out.blocks.push(JSON.parse(text)); } catch { out.bad++; }
  }
  return out;
}

// Normalize a manifest rule's markers: a string or an array of non-empty strings, else null (= verbatim).
export function normalizeMarkers(v) {
  const arr = Array.isArray(v) ? v : (typeof v === 'string' ? [v] : []);
  const clean = arr.map(String).filter((s) => s.length > 0);
  return clean.length ? clean : null;
}
