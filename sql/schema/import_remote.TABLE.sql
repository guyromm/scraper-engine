-- import_remote (SQLite)
CREATE TABLE IF NOT EXISTS import_remote (  /* Engine-level HTTPS IMPORT lists: the counterpart of sync_remote
     (push). Each row polls ONE remote JSON-array endpoint (e.g. a PostgREST view) on a schedule and
     REPLACES the rows of ONE app table with the response, in one transaction, so a list is never
     half-applied. Auth (optional): POST login_body_template (EMAIL/PASSWORD tokens, default
     {"email":EMAIL,"password":PASSWORD}) to login_url -> JWT (field token/jwt/access_token), then GET
     get_url with Authorization: Bearer <jwt>. Only response keys that are columns of target_table are
     written; if target_table has a `rank` column and a row carries none, its position (1-based) is used;
     a `fetched_at` column is stamped. A failed poll keeps the last good rows. Status per remote in _meta
     'import_remote_status:<id>' and every failure in app_log (event import.fetch_failed).
     First user (2026-10-20): the classifier's client-a follow-candidate list -> ig_follow_candidate.
     The password is stored locally only; never exported, backed up to a peer or logged. */
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  name                TEXT NOT NULL,                  -- human label
  get_url             TEXT NOT NULL,                  -- GET here; must answer a JSON array of objects
  target_table        TEXT NOT NULL,                  -- prefixed app table whose rows the list replaces
  login_url           TEXT,                           -- NULL = unauthenticated GET
  email               TEXT,
  password            TEXT,
  login_body_template TEXT,                           -- e.g. {"em":EMAIL,"ps":PASSWORD}
  every_minutes       INTEGER NOT NULL DEFAULT 360,   -- poll interval
  max_rows            INTEGER NOT NULL DEFAULT 20000, -- refuse a larger response (misconfigured URL)
  enabled             INTEGER NOT NULL DEFAULT 1,
  created_at          TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
, auth_remote_id INTEGER                            -- sync_remote id whose token authenticates this import instead of
                                                    -- login_url (2026-11-16, #2883: a consumer service issues one static collector
                                                    -- token, held by its push remote). Sent ONLY when get_url has the same
                                                    -- origin as that remote's post_url: a token never goes to another host.
, method TEXT NOT NULL DEFAULT 'GET'               -- GET, or POST (a PostgREST /rpc/ function; the body is {})
);
