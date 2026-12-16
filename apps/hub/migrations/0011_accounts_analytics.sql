-- Account profiles, product analytics and platform administration.
-- Owner profiles carry what the identity provider verified, never
-- user-editable claims. Analytics events are append-only counters and
-- timestamps, never message contents.

ALTER TABLE owners ADD COLUMN email TEXT;
ALTER TABLE owners ADD COLUMN full_name TEXT;
ALTER TABLE owners ADD COLUMN picture TEXT;
ALTER TABLE owners ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0;
ALTER TABLE owners ADD COLUMN provider TEXT;
ALTER TABLE owners ADD COLUMN last_login_at TEXT;
ALTER TABLE owners ADD COLUMN last_active_at TEXT;
ALTER TABLE owners ADD COLUMN status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended'));
ALTER TABLE owners ADD COLUMN referrer TEXT;
ALTER TABLE owners ADD COLUMN utm_json TEXT;
ALTER TABLE owners ADD COLUMN suspended_at TEXT;
ALTER TABLE owners ADD COLUMN suspension_reason TEXT;

CREATE INDEX idx_owners_email ON owners(email);
CREATE INDEX idx_owners_created ON owners(created_at);
CREATE INDEX idx_owners_last_active ON owners(last_active_at);

-- UTM and referral context rides through the sign-in state so attribution
-- survives the round trip without trusting browser parameters afterwards.
ALTER TABLE oidc_states ADD COLUMN referrer TEXT;
ALTER TABLE oidc_states ADD COLUMN utm_json TEXT;

-- Append-only product analytics. Events carry counts and timestamps only:
-- no message bodies, no artifact contents, no tokens. Anonymous events
-- (landing visits) carry a random visitor id, never an IP address.
CREATE TABLE analytics_events (
  id TEXT PRIMARY KEY,
  owner_id TEXT,
  workspace_id TEXT,
  event TEXT NOT NULL,
  visitor_id TEXT,
  meta_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_analytics_event ON analytics_events(event, created_at);
CREATE INDEX idx_analytics_owner ON analytics_events(owner_id, created_at);
CREATE INDEX idx_analytics_workspace ON analytics_events(workspace_id, created_at);

-- Administrative actions are audited immutably. The audit log records who
-- did what to whom and when, never credentials or content.
CREATE TABLE admin_audit (
  id TEXT PRIMARY KEY,
  admin_owner_id TEXT NOT NULL,
  action TEXT NOT NULL,
  target_owner_id TEXT,
  detail_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_admin_audit_created ON admin_audit(created_at);
