-- Workspace controls: archival state and execution budgets. Archive is a
-- terminal-but-reversible state distinct from pause: nothing in an archived
-- workspace accepts new work, but the data stays inspectable until the owner
-- deletes it deliberately. Budgets are ceilings, not metering: enforcement
-- compares live usage against them at decision points.

ALTER TABLE workspaces ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
ALTER TABLE workspaces ADD COLUMN archived_at TEXT;
ALTER TABLE workspaces ADD COLUMN max_delegation_depth INTEGER NOT NULL DEFAULT 5;
ALTER TABLE workspaces ADD COLUMN max_concurrent_tasks INTEGER NOT NULL DEFAULT 25;
ALTER TABLE workspaces ADD COLUMN max_room_writes_per_minute INTEGER NOT NULL DEFAULT 30;
