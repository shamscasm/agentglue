-- Execution budgets: the structural loop-prevention layer. Delegation depth
-- rides on the task itself because the chain matters regardless of which
-- thread or surface each hop used. Room writes are budgeted per minute so
-- two agents can never talk each other into an infinite exchange.

ALTER TABLE tasks ADD COLUMN depth INTEGER NOT NULL DEFAULT 0;

CREATE TABLE room_write_windows (
  room_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  window_start TEXT NOT NULL,
  writes INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (room_id, agent_id, window_start)
);
