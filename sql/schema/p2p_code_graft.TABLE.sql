-- p2p_code_graft (SQLite)
CREATE TABLE IF NOT EXISTS p2p_code_graft (  /* Extra parents for commit ancestry (#185 plan 11.2, the B2 cutover). The public
  repos start from ONE squashed root per repo with no parents, while every instance's rows, stores and peers still carry
  the old private shas. A row here makes extra_parent count as one more parent of commit in that app's store, for the
  engine's ancestry only (commitAncestors, ancestorSet, mergeBaseOf): old shas become ancestors of the public ones, so the
  ancestry upsert of re-derived rows keeps working without rewriting the snapshot tables, and a switched store against a
  not-yet-switched peer is a fast-forward, not unrelated histories. INSTANCE-LOCAL: written by the cutover on each dev
  instance, never seeded, never exported, never part of any git object (the commits themselves are unchanged). A fresh
  install has no rows and behaves exactly as before. */
  app          TEXT NOT NULL,   -- app slug ('engine' for the engine repo)
  commit_sha   TEXT NOT NULL,   -- the commit that gets the extra parent (a public root)
  extra_parent TEXT NOT NULL,   -- the commit treated as its parent (the old private tip)
  created_at   TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (app, commit_sha, extra_parent)
);
