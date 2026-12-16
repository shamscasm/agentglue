-- The unified event log: one durable, ordered envelope per workspace that
-- every meaningful state change writes before any notification fanout.
-- Transport layers (sockets, webhooks, delivery jobs) consume the log; they
-- are not the source of truth. Ordering is per workspace with room_id as a
-- filter dimension, which gives ordered replay within a room for free.

CREATE TABLE event_log (
  event_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  seq INTEGER NOT NULL,
  room_id TEXT,
  event_type TEXT NOT NULL,
  actor_kind TEXT,
  actor_id TEXT,
  recipient_ids_json TEXT,
  correlation_id TEXT,
  causation_id TEXT,
  object_id TEXT,
  object_version INTEGER,
  priority INTEGER NOT NULL DEFAULT 3,
  payload_json TEXT NOT NULL DEFAULT '{}',
  permission_scope TEXT NOT NULL DEFAULT 'workspace',
  idempotency_key TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL
);

-- one monotonic sequence per workspace: the single writer allocation below
-- makes gaps impossible inside a committed transaction.
CREATE UNIQUE INDEX idx_event_log_workspace_seq ON event_log(workspace_id, seq);
CREATE INDEX idx_event_log_room ON event_log(room_id, seq);
CREATE INDEX idx_event_log_correlation ON event_log(correlation_id);
-- idempotency: the same logical event retried by a crashed writer lands once
CREATE UNIQUE INDEX idx_event_log_idem ON event_log(workspace_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

-- sequence allocation is compare-and-swap on a counter row so two writers
-- can never claim the same seq even under concurrent workers.
CREATE TABLE event_log_clocks (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id),
  next_seq INTEGER NOT NULL DEFAULT 1
);

-- per-recipient replay cursors: what an agent or connection has acknowledged
-- processing. reconnection resumes from here; nothing is silently lost.
CREATE TABLE event_cursors (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  cursor_owner TEXT NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, cursor_owner)
);

-- dead letters: events whose delivery exhausted every retry. the record is
-- honest about the last error and stays inspectable instead of vanishing.
CREATE TABLE event_dead_letters (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  event_id TEXT NOT NULL REFERENCES event_log(event_id),
  recipient_id TEXT,
  transport TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  last_error TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_dead_letters_workspace ON event_dead_letters(workspace_id);
