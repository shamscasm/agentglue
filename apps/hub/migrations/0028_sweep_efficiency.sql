-- sweep bookkeeping: durable watermarks and throttle timestamps for the
-- per-minute cron jobs. one row per sweep, keyed by name.
CREATE TABLE sweep_state (
  name TEXT PRIMARY KEY,
  last_rowid INTEGER NOT NULL DEFAULT 0,
  last_run_at TEXT,
  updated_at TEXT NOT NULL
);

-- the retention purge deletes by created_at alone every hour; without a
-- leading created_at index each run scanned the whole table.
CREATE INDEX idx_analytics_created ON analytics_events(created_at);

-- the mission reconciler probes tasks by status and age every minute.
CREATE INDEX idx_tasks_status_updated ON tasks(status, updated_at);
