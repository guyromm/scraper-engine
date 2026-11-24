-- compute_job_state (SQLite)
CREATE TABLE IF NOT EXISTS compute_job_state (  /* Engine-generic per-(app,job) INCREMENTAL cursor for
     background compute workers. The whole point of the compute framework is that a job NEVER re-runs
     over the entire set (hard requirement): each tick processes only inputs past its watermark, then
     advances it. `cursor` is that watermark — its meaning is job-defined (a max rowid, a max ts, an
     opaque JSON string) — the framework only stores/compares it as opaque TEXT. `last_run_at`/
     `last_ok_at` give the dashboard a heartbeat; `processed_total` is cumulative throughput;
     `last_batch`/`last_ms` describe the most recent tick; `last_error` surfaces a wedged job without
     a retry loop (a job that errors keeps its cursor, so the next tick retries the same batch — it
     does NOT skip inputs). `running` is a soft in-tick guard (reset on boot) so overlapping alarm
     ticks don't double-process. One row per (slug, job). NOT app data; NOT seeded; NOT dumped. */
  slug            TEXT NOT NULL,                     -- app slug (→ scraper.id)
  job             TEXT NOT NULL,                     -- job name from manifest.compute.jobs[].name
  cursor          TEXT,                              -- opaque incremental watermark (job-defined)
  running         INTEGER NOT NULL DEFAULT 0,        -- 1 while a tick is mid-flight (reset on boot)
  processed_total INTEGER NOT NULL DEFAULT 0,        -- cumulative inputs processed across all ticks
  last_batch      INTEGER NOT NULL DEFAULT 0,        -- inputs processed in the most recent tick
  last_ms         INTEGER NOT NULL DEFAULT 0,        -- wall-time of the most recent tick (ms)
  last_run_at     TEXT,                              -- when the most recent tick started
  last_ok_at      TEXT,                              -- when a tick last completed without error
  last_error      TEXT,                              -- last error (NULL when healthy)
  PRIMARY KEY (slug, job)
);
