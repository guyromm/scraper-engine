// ANCESTRY UPSERT for P2P ingest (board #39 part 4, #38/#491).
//
// A peer that RE-DERIVED a snapshot row (newer app code re-ran the view over the same capture) sends the row with the
// same identity (key columns + observedAt) and a newer produced_by_app_sha. Plain ingest is ON CONFLICT DO NOTHING, so
// the improved values never replaced ours. Here a row whose identity already exists locally REPLACES the local derived
// columns only when the incoming app commit is a DESCENDANT of the commit that produced the local row:
//   incoming descendant of local      -> update (the peer ran newer code)
//   same commit / incoming older       -> keep local
//   diverged (parallel forks)          -> keep local (no basis to prefer either; counted)
//   local row unstamped (pre-10-20)    -> update (any stamped code is newer than unstamped rows)
//   incoming commit unknown to our git store -> keep local (cannot prove it is newer)
// NULL GUARD (2026-11-14, #20/4/2 part 3, agreed with agent-b #2521): an incoming NULL never blanks a non-NULL of
// ours (SET c = COALESCE(incoming, c)); the newer code's VALUES replace, its missing values don't erase.
// KEPT CASE (same): when the ancestry check keeps ours, our rederived_at is set to EXACTLY the peer's value if it is newer
// (values and produced_by_app_sha stay ours). Re-derived rows now travel as 'revised' in the ids flavor (rederived_at
// newer than ours); without this the same keys would read 'revised' on every hourly analysis and be re-pulled forever.
// Equal stamps on both sides end that, and a third peer still sees the true time of the newest re-derive.
// Never touched: the key columns, observedAt, the local ingest watermark (req_id, src_req_id) and the row's own
// import provenance (import_source / imported_at / import_peer_*).
//
// Ancestry comes from the app's git store via ancestorsOf(sha) -> Set of commit SHAs (the commit itself included), and
// is cached per (app, sha) in p2p_code_ancestry so the per-row check is one indexed EXISTS in SQL.

const NEVER_UPDATE = new Set(['req_id', 'src_req_id', 'import_source', 'imported_at', 'import_peer_id', 'import_peer_name']);
const qc = (c) => `"${String(c).replace(/"/g, '""')}"`;

// RE-DERIVED TABLES (board #20/4/2 part 3, 2026-11-14): _meta.rederived_tables is a JSON array of the snapshot tables
// that hold a row whose rederived_at was set here or by the re-derive pass. p2p-node retires an ids seed of such a table
// that was built BEFORE ids rows carried rederived_at (its pinned columns lack it), so it is re-cut once with the field.
// Ids seeds of every other table stay as they are. Idempotent; one _meta row.
export async function markRederivedTable(q, table) {
  await q(`INSERT INTO _meta (key, value) VALUES ('rederived_tables', json_array(?))
    ON CONFLICT(key) DO UPDATE SET value = CASE
      WHEN json_valid(_meta.value) AND EXISTS (SELECT 1 FROM json_each(_meta.value) AS j WHERE j.value = ?) THEN _meta.value
      WHEN json_valid(_meta.value) THEN json_insert(_meta.value, '$[#]', ?)
      ELSE json_array(?) END`, [table, table, table, table]);   // _meta.value qualified: json_each has its own 'value' column
}

export async function ensureAncestry(q, app, shas, ancestorsOf) {
  for (const sha of new Set(shas.filter(Boolean))) {
    const have = await q(`SELECT 1 FROM p2p_code_ancestry WHERE app = ? AND sha = ? LIMIT 1`, [app, sha]);
    if (have.rows?.length) continue;
    let anc;
    try { anc = await ancestorsOf(sha); } catch { anc = null; }
    // Unknown commit: record only itself, so nothing local is ever judged its ancestor (conservative: keep local).
    const list = anc && anc.size ? [...anc] : [sha];
    if (!list.includes(sha)) list.push(sha);
    for (let i = 0; i < list.length; i += 300) {
      const part = list.slice(i, i + 300);
      await q(`INSERT OR IGNORE INTO p2p_code_ancestry (app, sha, anc) VALUES ${part.map(() => '(?,?,?)').join(',')}`,
        part.flatMap((a) => [app, sha, a]));
    }
  }
}

/**
 * rows: incoming rows whose identity already exists locally (same key columns + observedAt).
 * Returns { updated, kept, stampSeen? } — kept = same/older/diverged/unknown, values left as they were; stampSeen = kept
 * rows whose rederived_at was advanced to the peer's (the loop guard above).
 */
export async function applyRederivedRows(q, tableName, rows, { keyCols, observedAt, app, ancestorsOf }) {
  const out = { updated: 0, kept: 0 };
  const cand = rows.filter((r) => r.produced_by_app_sha);
  out.kept += rows.length - cand.length;           // an unstamped incoming row carries no version: keep local
  if (!cand.length) return out;
  await ensureAncestry(q, app, cand.map((r) => r.produced_by_app_sha), ancestorsOf);
  const skip = new Set([...keyCols, observedAt, ...NEVER_UPDATE]);
  for (const row of cand) {
    const cols = Object.keys(row).filter((c) => !skip.has(c));
    if (!cols.length) { out.kept++; continue; }
    // `?` placeholders strictly in text order (this worker binds by position).
    const sql = `UPDATE ${qc(tableName)} SET ${cols.map((c) => `${qc(c)} = COALESCE(?, ${qc(c)})`).join(', ')}
      WHERE ${[...keyCols, observedAt].map((c) => `${qc(c)} = ?`).join(' AND ')}
        AND (produced_by_app_sha IS NULL
             OR (produced_by_app_sha <> ? AND EXISTS (SELECT 1 FROM p2p_code_ancestry a
                   WHERE a.app = ? AND a.sha = ? AND a.anc = ${qc(tableName)}.produced_by_app_sha)))`;
    const params = [...cols.map((c) => row[c]), ...[...keyCols, observedAt].map((c) => row[c]),
      row.produced_by_app_sha, app, row.produced_by_app_sha];
    const res = await q(sql, params);
    const n = Number(res.affectedRows ?? res.changes ?? 0);
    if (n > 0) { out.updated += n; continue; }
    out.kept++;
    if (row.rederived_at != null && 'rederived_at' in row) {
      const keyWhere = [...keyCols, observedAt].map((c) => `${qc(c)} = ?`).join(' AND ');
      const r2 = await q(`UPDATE ${qc(tableName)} SET rederived_at = ? WHERE ${keyWhere} AND (rederived_at IS NULL OR rederived_at < ?)`,
        [row.rederived_at, ...[...keyCols, observedAt].map((c) => row[c]), row.rederived_at]);
      if (Number(r2.affectedRows ?? r2.changes ?? 0) > 0) out.stampSeen = (out.stampSeen || 0) + 1;
    }
  }
  // Bookkeeping only: a failure here must never fail the ingest that applied the rows.
  if (out.updated || out.stampSeen) { try { await markRederivedTable(q, tableName); } catch {} }
  return out;
}
