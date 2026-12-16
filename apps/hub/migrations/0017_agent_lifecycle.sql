-- Agent lifecycle beyond active and paused. The status column is contractually
-- frozen to active|paused because the v1 API depends on its CHECK constraint
-- and rebuilding the table cannot survive D1's foreign key enforcement. The
-- lifecycle column is the honest source of truth: active, paused,
-- disconnected (every credential and route dead, identity kept for
-- reconnection) and removed (out of the roster, attribution preserved). The
-- legacy status column mirrors into active|paused for v1 readers.
ALTER TABLE agents ADD COLUMN lifecycle TEXT;
UPDATE agents SET lifecycle = status WHERE lifecycle IS NULL;
