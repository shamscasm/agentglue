-- Cloud identity: human owners, memberships, sessions and onboarding state.
-- Hosted owners are verified sign-in identities (issuer + subject), never
-- display names or unverified browser parameters.

CREATE TABLE owners (
  id TEXT PRIMARY KEY,
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_workspace_id TEXT
);

CREATE UNIQUE INDEX idx_owners_issuer_subject ON owners(issuer, subject);

CREATE TABLE memberships (
  owner_id TEXT NOT NULL REFERENCES owners(id),
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  role TEXT NOT NULL CHECK (role IN ('owner')) DEFAULT 'owner',
  status TEXT NOT NULL CHECK (status IN ('active', 'archived')) DEFAULT 'active',
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  PRIMARY KEY (owner_id, workspace_id)
);

CREATE INDEX idx_memberships_workspace ON memberships(workspace_id);

CREATE TABLE owner_sessions (
  hash TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  absolute_expires_at TEXT NOT NULL,
  last_used_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE INDEX idx_owner_sessions_owner ON owner_sessions(owner_id);

-- Single-use tickets for websocket attachment and other short-lived
-- browser-to-hub proofs. Consumed once, expire fast.
CREATE TABLE ws_tickets (
  hash TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  session_ref TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT
);

CREATE INDEX idx_ws_tickets_workspace ON ws_tickets(workspace_id);

-- Server-side onboarding state machine record, one per owner per workspace
-- per flow version. The next step is computed from live evidence, never
-- from this row alone.
CREATE TABLE onboarding_progress (
  user_id TEXT NOT NULL REFERENCES owners(id),
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  flow_version TEXT NOT NULL,
  pending_intent_id TEXT,
  dismissed_at TEXT,
  completed_at TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, workspace_id, flow_version)
);

-- Autosaved objective drafts with conditional-write revision fencing.
CREATE TABLE objective_drafts (
  user_id TEXT NOT NULL REFERENCES owners(id),
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  revision INTEGER NOT NULL DEFAULT 0,
  body TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, workspace_id)
);
