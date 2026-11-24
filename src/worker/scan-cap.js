// scan-cap.js — chunked ingest of a scan-capped, self-floored snapshot view (#269). No imports, so tools can test it.
// CHUNKED SCAN (2026-11-22, #269). With the scan floor, a caught-up self-floored view still parses every NEW capture of the
// tick in ONE statement: ig_post_images ~106 IG payloads (~60 MB of JSON) per tick, p50 1.2 s / max 3.1 s holding the
// single connection. A view that reads _meta 'scan_cap:<table>' as an upper bound on r.id (and 'scan_floor:<table>') is
// walked from its scan floor to scanTop in id windows instead, the lock released between windows, so no single INSERT
// holds it long. Each window is ONE complete pass over (floor, cap]: the view has no LIMIT (the scan-floor precondition),
// so afterwards every capture <= cap has been examined and scan_floor = cap is exact. The window is sized by measured
// INSERT time (AIMD, persisted per table as 'scan_window:<table>'), like the windowed path. The cap key is removed when
// the walk ends, so any other reader of the view sees it unbounded. Returns { chunked:false } when there is no floor yet
// (first run): the caller's one-pass loop then records it.
export async function scanCapIngest(db, { table, view, insCols, selVals, conflict, scanTop, yieldLock, deadline = Infinity, onWindow = () => {}, targetMs = 500 }) {
  const getMeta = async (k) => (await db.query(`SELECT value FROM _meta WHERE key = $1`, [k])).rows?.[0]?.value;
  const setMeta = (k, v) => db.query(`INSERT INTO _meta (key, value) VALUES ($1, $2)
                                      ON CONFLICT (key) DO UPDATE SET value = excluded.value`, [k, String(v)]);
  let floor = 0;
  try { floor = Number(await getMeta('scan_floor:' + table)) || 0; } catch {}
  if (!(floor > 0 && floor < scanTop)) return { chunked: false, added: 0, windows: 0 };
  const MIN_W = 50, MAX_W = 20000, WKEY = 'scan_window:' + table;
  let W = 500;
  try { const wv = Number(await getMeta(WKEY)); if (wv >= MIN_W && wv <= MAX_W) W = wv; } catch {}
  let added = 0, windows = 0, maxMs = 0;
  try {
    let lo = floor;
    while (lo < scanTop) {
      const cap = Math.min(lo + W, scanTop);
      await setMeta('scan_cap:' + table, cap);
      const t0 = Date.now();
      const insRes = await db.query(
        `INSERT INTO "${table}" (${insCols})
         SELECT ${selVals} FROM "${view}" WHERE 1=1
         ON CONFLICT ${conflict} DO NOTHING`
      );
      const ms = Date.now() - t0;
      maxMs = Math.max(maxMs, ms); windows++;
      added += Number(insRes.affectedRows ?? 0);
      await setMeta('scan_floor:' + table, cap);
      lo = cap;
      W = ms > targetMs ? Math.max(MIN_W, Math.floor(W / 2)) : Math.min(MAX_W, W + Math.max(50, Math.floor(W / 4)));
      if (Date.now() > deadline) break;                      // the floor is saved: resume next tick
      onWindow(added);
      if (lo < scanTop) await yieldLock();
    }
  } finally {
    try { await db.query(`DELETE FROM _meta WHERE key = $1`, ['scan_cap:' + table]); } catch {}
    try { await setMeta(WKEY, W); } catch {}
  }
  return { chunked: true, added, windows, maxMs };
}
