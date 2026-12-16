-- Missions: deterministic coordination graphs. Plans are immutable revisions;
-- steps materialize one linked v1 task per attempt. The hub advances on
-- committed events, never on sleeping loops.

CREATE TABLE missions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  thread_id TEXT,
  goal TEXT NOT NULL,
  origin_connection_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('draft', 'proposed', 'waiting', 'ready', 'running', 'awaiting_review', 'blocked', 'accepted', 'failed', 'cancelled')) DEFAULT 'draft',
  revision INTEGER NOT NULL DEFAULT 1,
  starter TEXT,
  limits_json TEXT NOT NULL,
  deadline TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_missions_workspace ON missions(workspace_id, status);

CREATE TABLE plans (
  mission_id TEXT NOT NULL REFERENCES missions(id),
  revision INTEGER NOT NULL,
  spec_json TEXT NOT NULL,
  spec_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (mission_id, revision)
);

CREATE TABLE steps (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id),
  revision INTEGER NOT NULL,
  step_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('waiting', 'ready', 'assigned', 'claimed', 'running', 'blocked', 'awaiting_review', 'submitted', 'accepted', 'failed', 'cancelled', 'superseded')) DEFAULT 'waiting',
  attempt INTEGER NOT NULL DEFAULT 0,
  input_hash TEXT,
  agent_id TEXT,
  connection_id TEXT,
  lease_generation INTEGER NOT NULL DEFAULT 0,
  lease_until TEXT,
  output_id TEXT,
  reason TEXT,
  spec_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (mission_id, revision, step_key)
);

CREATE INDEX idx_steps_mission ON steps(mission_id, status);

CREATE TABLE edges (
  parent_id TEXT NOT NULL REFERENCES steps(id),
  child_id TEXT NOT NULL REFERENCES steps(id),
  PRIMARY KEY (parent_id, child_id)
);

CREATE TABLE attempts (
  step_id TEXT NOT NULL REFERENCES steps(id),
  number INTEGER NOT NULL,
  task_id TEXT UNIQUE,
  operation_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('assigned', 'claimed', 'running', 'submitted', 'accepted', 'failed', 'cancelled', 'expired')) DEFAULT 'assigned',
  started_at TEXT,
  ended_at TEXT,
  PRIMARY KEY (step_id, number)
);

CREATE INDEX idx_attempts_task ON attempts(task_id);
