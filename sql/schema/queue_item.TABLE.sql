-- queue_item (SQLite)
CREATE TABLE IF NOT EXISTS queue_item (  /* Items taken from a queue_remote (see there). One row per remote item,
     written BEFORE any work is done, so a crash can never lead to a second attempt: a sender claims only
     status 'queued' rows, sets 'working' before it acts, and 'done' with an outcome after. A row left in
     'working' is never retried automatically; it is reported as failed 'interrupted'.
     Outcomes: sent | uncertain | failed | not_found (the remote's vocabulary), reason = free text. 'uncertain' =
     the send may have gone out but was not confirmed: never 'failed', which a remote may re-queue (a second message).
     message_id / thread_id: the platform's ids for a confirmed send (a remote may require message_id for sent).
     reported_at is set when report_url accepted the outcome. */
  remote_id    INTEGER NOT NULL,                      -- queue_remote.id
  item_id      TEXT NOT NULL,                         -- the remote's item id
  seq          INTEGER,                               -- the remote's order
  channel      TEXT,                                  -- e.g. 'ig', 'fb': which app's sender takes it
  recipient    TEXT,                                  -- channel-specific target (handle, profile URL)
  body         TEXT,                                  -- the text to send
  payload      TEXT,                                  -- the whole remote item as JSON (minus person names)
  status       TEXT NOT NULL DEFAULT 'queued',        -- queued | working | done
  outcome      TEXT,                                  -- sent | uncertain | failed | not_found
  reason       TEXT,
  message_id   TEXT,                                  -- platform message id of a sent item (reported as message_id)
  thread_id    TEXT,                                  -- platform thread/conversation id, when known
  sender_id    TEXT,                                  -- the account that acted (platform user id), reported as sender_id (#751)
  pulled_at    TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  attempted_at TEXT,
  done_at      TEXT,
  reported_at  TEXT,
  PRIMARY KEY (remote_id, item_id)
);
