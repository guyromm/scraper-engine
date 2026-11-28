-- queue_item (SQLite)
CREATE TABLE IF NOT EXISTS queue_item (  /* Items taken from a queue_remote (see there). One row per remote item,
     written BEFORE any work is done, so a crash can never lead to a second attempt: a sender claims only
     status 'queued' rows, sets 'working' before it acts, and 'done' with an outcome after. A row left in
     'working' is never retried automatically; it is reported as failed 'interrupted'.
     Outcomes: sent | failed | not_found (the remote's vocabulary), reason = free text.
     reported_at is set when report_url accepted the outcome. */
  remote_id    INTEGER NOT NULL,                      -- queue_remote.id
  item_id      TEXT NOT NULL,                         -- the remote's item id
  seq          INTEGER,                               -- the remote's order
  channel      TEXT,                                  -- e.g. 'ig', 'fb': which app's sender takes it
  recipient    TEXT,                                  -- channel-specific target (handle, profile URL)
  body         TEXT,                                  -- the text to send
  payload      TEXT,                                  -- the whole remote item as JSON (minus person names)
  status       TEXT NOT NULL DEFAULT 'queued',        -- queued | working | done
  outcome      TEXT,                                  -- sent | failed | not_found
  reason       TEXT,
  pulled_at    TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  attempted_at TEXT,
  done_at      TEXT,
  reported_at  TEXT,
  PRIMARY KEY (remote_id, item_id)
);
