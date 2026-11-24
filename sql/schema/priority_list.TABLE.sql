-- priority_list (SQLite)
CREATE TABLE IF NOT EXISTS priority_list (  /* EXTERNAL PRIORITY LISTS for liker/reactor collection (2026-10-16). An external system (e.g. the classifier) decides WHICH posts matter more and publishes them at a URL configured in _meta 'priority_list_url:<app>'. The offscreen fetches each URL every ~30 min and REPLACES that app's rows here; the app's liker/reactor claim joins this table: rows order by priority (strict tier, higher first), then expected yield x weight. A post not listed is priority 0, weight 1 (the normal yield order). Fetch status per app lives in _meta 'priority_list_status:<app>'. Rows are refreshed wholesale, never edited by hand. */
  app        TEXT NOT NULL,                  -- app slug the list applies to ('instagram', 'facebook')
  key        TEXT NOT NULL,                  -- the app's post key: IG post_pk (media id, as TEXT), FB feedback id / permalink
  priority   INTEGER NOT NULL DEFAULT 0,     -- strict tier; higher always goes first
  weight     REAL NOT NULL DEFAULT 1,        -- multiplier on the post's yield score within its tier
  rule       TEXT,                           -- free-text name of the rule that listed it (logged, shown)
  fetched_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,  -- UTC, when this row's list was fetched
  PRIMARY KEY (app, key)
);
