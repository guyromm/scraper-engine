// Which app does a captured request belong to?
//
// SHARED BY BOTH CAPTURE BACKENDS (Chrome's CDP path and Firefox's webRequest path) on purpose. If
// the two engines attributed rows differently, `r.app` would mean different things depending on the
// browser — and every per-app view, the volume histogram and the backup/retire selection all key on
// it. One definition, one behaviour.
//
// Matched against the SAME host patterns capture used to accept the request. Returns 'unknown'
// (never null) when nothing matches, so "not yet backfilled" (NULL) stays distinguishable from
// "genuinely unattributable" — the backfill job needs that difference to know when it is done.
export function appForUrlWith(byApp, url, pageUrl) {
  const hay = String(pageUrl || url || '');
  for (const a of byApp) { try { if (a.re.test(hay)) return a.slug; } catch {} }
  const hay2 = String(url || '');
  for (const a of byApp) { try { if (a.re.test(hay2)) return a.slug; } catch {} }
  return 'unknown';
}

/** Compile [{slug, hostPattern}] capture configs into [{slug, re}] matchers, skipping bad patterns. */
export function compileAppMatchers(cfgs) {
  const out = [];
  for (const c of (cfgs || [])) {
    if (!c?.slug || !c?.hostPattern) continue;
    try { out.push({ slug: c.slug, re: new RegExp(c.hostPattern) }); } catch {}
  }
  return out;
}
