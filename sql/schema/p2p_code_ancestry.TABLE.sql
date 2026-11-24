-- p2p_code_ancestry (SQLite)
CREATE TABLE IF NOT EXISTS p2p_code_ancestry (  /* Cache of app commit ancestry for the P2P ancestry upsert (board #39
  part 4): one row per (app, commit, one of its ancestors incl. itself), filled from the app's git store the first time a
  peer row stamped with that commit arrives. Ingest replaces a local row's derived columns only when the local row's
  produced_by_app_sha is an ancestor of the incoming one (EXISTS on this table). An unknown commit gets only itself. */
  app  TEXT NOT NULL,   -- app slug
  sha  TEXT NOT NULL,   -- the incoming row's produced_by_app_sha
  anc  TEXT NOT NULL,   -- an ancestor of sha (sha itself included)
  PRIMARY KEY (app, sha, anc)
);
