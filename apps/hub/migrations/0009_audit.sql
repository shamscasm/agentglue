-- Routines: versioned templates and occurrence fencing for ticket 09. The
-- transition journal and idempotency fence already exist in 0004 per the
-- plan's ordering rule, so this migration only adds what 0004 does not have.

CREATE TABLE templates (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  revision INTEGER NOT NULL DEFAULT 1,
  spec_json TEXT NOT NULL,
  timezone TEXT,
  next_at TEXT,
  paused INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE occurrences (
  template_id TEXT NOT NULL REFERENCES templates(id),
  scheduled_at TEXT NOT NULL,
  mission_id TEXT REFERENCES missions(id),
  PRIMARY KEY (template_id, scheduled_at)
);
