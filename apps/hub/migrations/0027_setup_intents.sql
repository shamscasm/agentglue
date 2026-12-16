-- Setup intents: a short-lived record of an owner starting connector setup
-- in the dashboard. When the OAuth consent page opens later in the same
-- browser, exactly one matching unexpired intent preselects the team and
-- agent, so the approval is one click instead of a scavenger hunt. Multiple
-- or missing matches fall back to explicit selection, never a guess.
CREATE TABLE setup_intents (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  agent_id TEXT,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_setup_intents_owner ON setup_intents(owner_id, provider, expires_at);
