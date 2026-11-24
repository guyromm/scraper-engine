// Small SQL-builder helpers for SQLite ports of Postgres patterns that have no
// direct SQLite equivalent. Used by the worker's transfer/ingest/snapshot code.

// Build an IN-list of N positional placeholders starting at $startIdx.
//   inPlaceholders(['a','b'], 1) → '$1, $2'
// Caller appends the values to the params array in the same order.
export function inPlaceholders(values, startIdx) {
  return values.map((_, i) => `$${startIdx + i}`).join(', ');
}

// ---- Timestamp format ----
// The `r` table's `ts` column defaults to CURRENT_TIMESTAMP, which SQLite renders
// as 'YYYY-MM-DD HH:MM:SS' (space separator, UTC, no 'T'/'Z'). All snapshot
// seen_at values derive from r.ts, so the WHOLE DB stores timestamps in THIS
// format. Any JS-generated timestamp used in a seen_at/ts comparison MUST match it
// — a `new Date().toISOString()` ('...T...Z') compares WRONG lexically against the
// space format (' ' 0x20 < 'T' 0x54), which silently breaks keyset/watermark range
// scans (e.g. the snapshot watermark matched zero rows and stuck at 1000).

// Current UTC time in SQLite CURRENT_TIMESTAMP format: 'YYYY-MM-DD HH:MM:SS'.
export function sqliteNow() {
  return new Date().toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
}

// Convert any Date/ISO/epoch-ms to the SQLite timestamp format.
export function toSqliteTs(d) {
  const date = d instanceof Date ? d : new Date(d);
  return date.toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
}

// Build a row-value tuple IN-list for (token, seen_at) membership tests:
//   tupleInPlaceholders(2, 1) → 'VALUES ($1,$2),($3,$4)'  (for 2 pairs)
// Replaces PG's `INNER JOIN (VALUES ...) AS v(token,seen_at)` exact-match join with
// `WHERE (token, seen_at) IN (VALUES ...)`. Caller pushes token,seen_at pairs in
// order into the params array.
export function tupleValues(pairCount, startIdx) {
  const rows = [];
  let p = startIdx;
  for (let i = 0; i < pairCount; i++) {
    rows.push(`($${p},$${p + 1})`);
    p += 2;
  }
  return 'VALUES ' + rows.join(',');
}
