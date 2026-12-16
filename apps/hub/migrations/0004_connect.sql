-- Connections, grants, pairing intents and probes. A connection is the
-- durable record of one agent identity reachable through one surface.
-- Agents are the v1 service identities; connections describe how work
-- reaches them.

CREATE TABLE connections (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  surface TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  provider_ref_hash TEXT,
  generation INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL CHECK (state IN ('provisional', 'active', 'repair', 'revoked')) DEFAULT 'provisional',
  requested_mode TEXT NOT NULL DEFAULT 'on_request',
  verified_mode TEXT,
  expected_seconds INTEGER,
  last_tool_at TEXT,
  last_inbox_at TEXT,
  verified_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_connections_workspace_agent ON connections(workspace_id, agent_id);

CREATE TABLE grants (
  id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES connections(id),
  issuer_ref TEXT NOT NULL,
  scopes_json TEXT NOT NULL DEFAULT '[]',
  version INTEGER NOT NULL DEFAULT 1,
  expires_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_grants_connection ON grants(connection_id);

CREATE TABLE pair_intents (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  agent_id TEXT,
  surface TEXT NOT NULL,
  code_hash TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (state IN ('pending', 'challenged', 'verified', 'expired', 'cancelled')) DEFAULT 'pending',
  grant_id TEXT,
  challenge_hash TEXT,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_pair_intents_expiry ON pair_intents(state, expires_at);
CREATE INDEX idx_pair_intents_workspace ON pair_intents(workspace_id);

CREATE TABLE probes (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  from_connection TEXT NOT NULL REFERENCES connections(id),
  to_connection TEXT NOT NULL REFERENCES connections(id),
  direction TEXT NOT NULL DEFAULT 'forward',
  marker_hash TEXT NOT NULL,
  marker_plain TEXT,
  phase TEXT NOT NULL CHECK (phase IN ('requested', 'sent', 'echoed', 'confirmed', 'expired', 'failed')) DEFAULT 'requested',
  expires_at TEXT NOT NULL,
  receipt_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_probes_workspace ON probes(workspace_id);
CREATE INDEX idx_probes_pair ON probes(from_connection, to_connection);

-- Base transition journal and idempotency keys (section 12: create these in
-- 0004 before their consumers run, do not duplicate in 0006 or 0009).
CREATE TABLE transitions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  actor TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  payload_ref TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_transitions_workspace_seq ON transitions(workspace_id, seq);

CREATE TABLE idempotency (
  workspace_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  route TEXT NOT NULL,
  key TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  result_ref TEXT,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, actor_id, route, key)
);

-- Scoped grant metadata for the v1 bearer tokens: links an existing agent
-- token to its workspace so v2 policy checks can reason about legacy rows
-- without weakening them. The token itself never moves.
CREATE TABLE legacy_token_grants (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id),
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
