-- queue_remote (SQLite)
CREATE TABLE IF NOT EXISTS queue_remote (  /* Engine-level PULL QUEUES (2026-11-28, #195/1): work items a remote
     service hands this install to carry out (first user: a DM send queue for the Facebook/Instagram
     DM senders). Unlike import_remote (which REPLACES a list), a queue hands each item out ONCE: the engine
     POSTs pull_url {"_after": cursor, "_limit": n} -> {"items":[{id, seq, channel, ...}], "cursor": n},
     APPENDS the items to queue_item (by item id, so a repeat is a no-op), then saves the cursor. An app's
     sender claims its channel's queued items from queue_item and records each outcome there; the engine
     POSTs report_url {"_items":[{id, outcome, reason, at}]} until accepted (repeats are no-ops remotely).
     Auth: POST login_body_template (EMAIL/PASSWORD tokens) to login_url -> token, then Bearer. A 401/403
     logs in again once. enabled = 0 by default: a pull takes items from the remote whether or not a sender
     will run, so a queue is only switched on when its sender is. Status in _meta queue_remote_status:<id>,
     failures in app_log (queue.pull_failed / queue.report_failed). The password is stored locally only;
     never exported, backed up to a peer or logged. */
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  name                TEXT NOT NULL,                  -- human label
  pull_url            TEXT NOT NULL,                  -- POST {"_after", "_limit"} -> {"items", "cursor"}
  report_url          TEXT,                           -- POST {"_items":[{id, outcome, reason, at}]}; NULL = no reports
  login_url           TEXT,                           -- NULL = no auth
  email               TEXT,                           -- the login name
  password            TEXT,                           -- the login secret (local only)
  login_body_template TEXT,                           -- e.g. {"_login":EMAIL,"_secret":PASSWORD}
  cursor              INTEGER NOT NULL DEFAULT 0,     -- last seq taken; sent as _after
  pull_limit          INTEGER NOT NULL DEFAULT 20,    -- _limit per pull
  every_minutes       INTEGER NOT NULL DEFAULT 30,    -- pull interval
  enabled             INTEGER NOT NULL DEFAULT 0,
  created_at          TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
