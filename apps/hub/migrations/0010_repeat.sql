-- Repeat: decision memory rules with owner-scoped expiry. Templates and
-- occurrences already exist in 0009. Transfer packets are immutable and
-- scoped: they carry the goal, last accepted output reference, decisions and
-- remaining work, never raw transcripts.

CREATE TABLE memory_rules (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  rule TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'project',
  readers TEXT NOT NULL DEFAULT '[]',
  source_artifact_id TEXT,
  created_by TEXT NOT NULL,
  expires_at TEXT,
  corrected_by TEXT,
  deleted_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE transfer_packets (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  mission_id TEXT REFERENCES missions(id),
  goal TEXT NOT NULL,
  packet_json TEXT NOT NULL,
  source_agent_id TEXT,
  target_agent_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('previewed', 'approved', 'completed', 'cancelled')) DEFAULT 'previewed',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- bridge devices: one row per paired device, revoked explicitly
CREATE TABLE bridge_devices (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  identity_json TEXT NOT NULL,
  revoked_at TEXT,
  last_seen_at TEXT,
  created_at TEXT NOT NULL
);
