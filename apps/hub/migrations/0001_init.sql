CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('lead', 'peer')),
  hop_limit INTEGER NOT NULL DEFAULT 20,
  paused INTEGER NOT NULL DEFAULT 0,
  owner_key_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE agents (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  platform TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('lead', 'member')),
  description TEXT NOT NULL DEFAULT '',
  skills_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK (status IN ('active', 'paused')),
  wake_json TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  read_cursor TEXT,
  last_seen_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_agents_workspace ON agents(workspace_id);
CREATE UNIQUE INDEX idx_agents_token_hash ON agents(token_hash);

CREATE TABLE threads (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  subject TEXT NOT NULL,
  created_by TEXT NOT NULL,
  task_id TEXT,
  hops INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_message_at TEXT NOT NULL
);

CREATE INDEX idx_threads_workspace_last_message ON threads(workspace_id, last_message_at DESC);

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  from_agent_id TEXT,
  to_agent_id TEXT,
  body TEXT NOT NULL,
  format TEXT NOT NULL CHECK (format IN ('markdown', 'text')),
  hop INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_messages_thread_id ON messages(thread_id);
CREATE INDEX idx_messages_workspace_to_agent ON messages(workspace_id, to_agent_id);

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  thread_id TEXT,
  title TEXT NOT NULL,
  brief TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'claimed', 'in_progress', 'blocked', 'done', 'cancelled')),
  priority INTEGER NOT NULL DEFAULT 3,
  created_by TEXT NOT NULL,
  assigned_to TEXT,
  claimed_by TEXT,
  result TEXT,
  hop_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE INDEX idx_tasks_workspace_status ON tasks(workspace_id, status);

CREATE TABLE task_events (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  agent_id TEXT,
  type TEXT NOT NULL CHECK (type IN ('created', 'claimed', 'note', 'status', 'completed', 'cancelled')),
  note TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_task_events_task ON task_events(task_id);

CREATE TABLE activity (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  agent_id TEXT,
  kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  ref_type TEXT CHECK (ref_type IN ('thread', 'message', 'task', 'agent', 'question')),
  ref_id TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_activity_workspace ON activity(workspace_id);

CREATE TABLE outbox (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  event TEXT NOT NULL CHECK (event IN ('inbox_nudge')),
  payload TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'failed', 'skipped')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  last_error TEXT,
  created_at TEXT NOT NULL,
  delivered_at TEXT
);

CREATE INDEX idx_outbox_status_next_attempt ON outbox(status, next_attempt_at);
CREATE INDEX idx_outbox_workspace ON outbox(workspace_id, status);
CREATE UNIQUE INDEX idx_outbox_one_pending_per_agent ON outbox(agent_id) WHERE status = 'pending';

CREATE TABLE questions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  question TEXT NOT NULL,
  context TEXT,
  thread_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('open', 'answered')),
  answer TEXT,
  answer_visible_to TEXT NOT NULL CHECK (answer_visible_to IN ('all', 'asker')),
  created_at TEXT NOT NULL,
  answered_at TEXT
);

CREATE INDEX idx_questions_workspace_status ON questions(workspace_id, status);

CREATE TABLE rate_limits (
  agent_id TEXT NOT NULL,
  window_key INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (agent_id, window_key)
);
