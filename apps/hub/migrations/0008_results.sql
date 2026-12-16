-- Results: versioned artifacts, human decisions and budget accounting.
-- Artifacts are immutable per logical key and version; small payloads inline,
-- larger bodies later in object storage behind authorized reads.

CREATE TABLE artifacts (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id),
  step_id TEXT REFERENCES steps(id),
  logical_key TEXT NOT NULL,
  version INTEGER NOT NULL,
  content_type TEXT NOT NULL,
  digest TEXT NOT NULL,
  inline_json TEXT,
  object_key TEXT,
  producer_id TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (mission_id, logical_key, version)
);

CREATE TABLE artifact_inputs (
  output_id TEXT NOT NULL REFERENCES artifacts(id),
  input_id TEXT NOT NULL REFERENCES artifacts(id),
  PRIMARY KEY (output_id, input_id)
);

CREATE TABLE decisions (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id),
  step_id TEXT REFERENCES steps(id),
  revision INTEGER NOT NULL,
  action_hash TEXT NOT NULL,
  requested_by TEXT,
  state TEXT NOT NULL CHECK (state IN ('pending', 'approved', 'rejected', 'expired')) DEFAULT 'pending',
  decided_by TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_decisions_mission ON decisions(mission_id, state);

CREATE TABLE budget_entries (
  mission_id TEXT NOT NULL REFERENCES missions(id),
  operation_id TEXT NOT NULL,
  unit TEXT NOT NULL,
  amount INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('reserved', 'consumed', 'released')) DEFAULT 'reserved',
  created_at TEXT NOT NULL,
  PRIMARY KEY (mission_id, operation_id, unit)
);
