-- Public correlation ID per successful OAuth exchange, never a credential.
ALTER TABLE agents ADD COLUMN install_id TEXT;
ALTER TABLE agents ADD COLUMN install_owner TEXT;
ALTER TABLE agents ADD COLUMN install_surface TEXT;
ALTER TABLE agents ADD COLUMN install_verified INTEGER NOT NULL DEFAULT 0;

-- Any rotation invalidates evidence for the former credential.
CREATE TRIGGER clear_install_after_rotation AFTER UPDATE OF token_hash ON agents
WHEN OLD.token_hash <> NEW.token_hash
BEGIN
  UPDATE agents SET install_id=NULL, install_owner=NULL, install_surface=NULL, install_verified=0 WHERE id=NEW.id;
  UPDATE connections SET last_tool_at=NULL, last_inbox_at=NULL, verified_at=NULL, verified_mode=NULL
    WHERE agent_id=NEW.id AND state!='revoked';
END;
