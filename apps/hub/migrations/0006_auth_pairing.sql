-- Owner authentication and agent authorization. OIDC transaction state is
-- single use and short lived. OAuth-lite grants let an agent's MCP client
-- obtain a scoped token only after explicit owner approval; a pairing code
-- alone never grants anything.

CREATE TABLE oidc_states (
  state_hash TEXT PRIMARY KEY,
  nonce TEXT NOT NULL,
  return_to TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_oidc_states_expiry ON oidc_states(expires_at);

-- OAuth-lite clients: self-registering MCP clients (RFC 7591 style dynamic
-- registration, minimal). Only hashes of secrets are ever stored.
CREATE TABLE oauth_clients (
  id TEXT PRIMARY KEY,
  client_name TEXT NOT NULL DEFAULT '',
  redirect_uris_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);

-- Authorization codes: bound to client, owner, workspace and scopes. Single
-- use, 90 second expiry, exchanged for agent-scoped access tokens.
CREATE TABLE oauth_codes (
  hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(id),
  owner_id TEXT NOT NULL REFERENCES owners(id),
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  agent_id TEXT REFERENCES agents(id),
  scopes_json TEXT NOT NULL DEFAULT '[]',
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_oauth_codes_workspace ON oauth_codes(workspace_id);

-- Pairing challenges: the second factor of confirm_pairing. Proving the code
-- is not enough; the client must echo a server challenge through a second
-- authenticated call so clipboard-copy alone never verifies a connection.
CREATE TABLE pair_challenges (
  id TEXT PRIMARY KEY,
  intent_id TEXT NOT NULL REFERENCES pair_intents(id),
  challenge_hash TEXT NOT NULL,
  grant_id TEXT,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_pair_challenges_intent ON pair_challenges(intent_id);

-- Provisioning gate: exactly one concurrent first login wins the right to
-- create the owner's default workspace. The row persists after creation, so
-- a workspace the owner deleted is never silently recreated.
CREATE TABLE owner_provisioning (
  owner_id TEXT PRIMARY KEY REFERENCES owners(id),
  created_at TEXT NOT NULL
);
