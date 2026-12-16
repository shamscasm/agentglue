-- Capability registry: what each agent declares it can do. Volunteering
-- and deterministic scoring read this table; observed reliability joins
-- from task outcomes at scoring time rather than being stored twice.

CREATE TABLE agent_capabilities (
  agent_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  skills_json TEXT NOT NULL DEFAULT '[]',
  tools_json TEXT NOT NULL DEFAULT '[]',
  declared_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (agent_id)
);
CREATE INDEX idx_agent_capabilities_workspace ON agent_capabilities (workspace_id);
