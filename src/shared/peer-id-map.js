// PEER ID MAPPING (2026-11-23, board #12). req_id / r_id is the SOURCE machine's r.id. The ingest stores a peer's
// positive id as -ABS(id), so every MAX(req_id) cursor stays local (fitRowsToTable, 2026-09-30). Two gaps made rows
// that were already held look new and made the receiver keep copies of its own rows:
//   1. The analysis compared the RAW ids of a peer's .ids file. A peer-native row P was looked up as P while the
//      receiver holds it as -P, so every one of them classified 'new'. The whole seed was then pulled again
//      (fb_request_log: ~451k rows, twice a day), and the ingest skipped them all as 'same'.
//   2. A row that went A -> B -> A came home as -P, already negative, so it was never mapped. A stored it beside its
//      own P: an echo. dev-a held ~225k of them in fb_request_log_snapshot (451k rows vs dev-b's 225k).
// The rule, used by BOTH the ingest and the analysis, for a row that arrived from a peer:
//   positive id            -> -id   (the peer's own row, kept below every local id, as before);
//   negative id, origin us -> +id   (our own row coming home: it is the original, not a new row);
//   negative id, otherwise -> as is (a third peer's row the sender relayed; it is already mapped).
// "origin us" is the row's import_peer_name equal to this install's p2p_display_name. Provenance keeps the transitive
// origin (the sender does not rebrand a relayed row), so a row of ours relayed back still names us.
// TRUST: "origin us" believes the row's import_peer_name, which the sender wrote. That holds because data only moves
// between trusted peers (trust groups; the public room of #235 carries code, never data). A data path from an
// untrusted peer would need its own check: such a peer could name us as the origin and lift its rows above every
// local id, which is what the -ABS(id) mapping exists to prevent.
export const PEER_ID_COLS = ['req_id', 'r_id'];

export function mapPeerId(v, originName, selfName) {
  if (v == null || v === '') return v;
  const n = Number(v);
  if (!Number.isFinite(n) || n === 0) return v;
  if (n > 0) return -n;
  return selfName && originName === selfName ? -n : n;
}

// A table's key columns that carry a source-machine id (so the analysis maps them like the ingest does).
export function peerIdKeyCols(keyCols) {
  return keyCols.filter((c) => PEER_ID_COLS.includes(c));
}
