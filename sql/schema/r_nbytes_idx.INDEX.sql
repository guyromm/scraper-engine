-- r_nbytes_idx (SQLite)
CREATE INDEX IF NOT EXISTS r_nbytes_idx ON r (app, ts, nbytes);
