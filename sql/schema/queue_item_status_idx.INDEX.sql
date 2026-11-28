-- queue_item_status_idx (SQLite)
CREATE INDEX IF NOT EXISTS queue_item_status_idx /* a sender's claim (channel + queued, by seq) and the report scan */ ON queue_item (status, channel, seq);
