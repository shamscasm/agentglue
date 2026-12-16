-- Delivery tests: the only path to verified automatic delivery. A unique
-- single-use challenge travels through the exact transport under test and
-- nowhere else, so an echoed acknowledgment proves unattended activation in
-- a way temporal correlation never can. The plaintext is never stored, never
-- returned by any API, and never exposed through any pollable path.
CREATE TABLE delivery_tests (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  connection_id TEXT NOT NULL REFERENCES connections(id),
  route TEXT NOT NULL,
  challenge_hash TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (state IN ('created', 'pushed', 'acknowledged', 'expired', 'failed', 'no_route')) DEFAULT 'created',
  created_at TEXT NOT NULL,
  pushed_at TEXT,
  acknowledged_at TEXT,
  expires_at TEXT NOT NULL,
  error TEXT,
  stages_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX idx_delivery_tests_agent ON delivery_tests(agent_id, created_at);
