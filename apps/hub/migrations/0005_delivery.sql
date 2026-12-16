-- Ticket 02/03 delivery substrate: durable work items, pickup receipts and
-- push delivery jobs. Work items are the authoritative exactly-once record
-- of who owes whom what; receipts are evidence, never state; delivery jobs
-- drive push transports while pull clients read the items directly.

CREATE TABLE work_items (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  recipient_id TEXT NOT NULL,
  connection_id TEXT,
  origin_id TEXT,
  origin_connection_id TEXT,
  thread_id TEXT,
  ref_kind TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  event_kind TEXT NOT NULL,
  payload_ref TEXT,
  dedupe_key TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'outstanding' CHECK (state IN ('outstanding', 'acknowledged', 'done', 'cancelled', 'expired')),
  created_at TEXT NOT NULL,
  expires_at TEXT
);

CREATE UNIQUE INDEX idx_work_items_dedupe ON work_items(workspace_id, recipient_id, dedupe_key);
CREATE INDEX idx_work_items_pull ON work_items(recipient_id, state, created_at, id);
CREATE INDEX idx_work_items_workspace ON work_items(workspace_id, state);

CREATE TABLE receipts (
  item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL,
  phase TEXT NOT NULL,
  at TEXT NOT NULL,
  proof_ref TEXT,
  PRIMARY KEY (item_id, connection_id, phase)
);

CREATE TABLE delivery_jobs (
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL,
  route TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'leased', 'delivered', 'failed', 'cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at TEXT NOT NULL,
  lease_id TEXT,
  lease_until TEXT,
  last_error_code TEXT,
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX idx_delivery_jobs_unique ON delivery_jobs(work_id, connection_id, route);
CREATE INDEX idx_delivery_jobs_due ON delivery_jobs(state, next_at);

-- Lease fields on both legacy send tables so a worker crash mid-dispatch is
-- recoverable, and generation counters on the outbox so a nudge is never
-- lost while another send for the same agent is in flight.
ALTER TABLE outbox ADD COLUMN lease_id TEXT;
ALTER TABLE outbox ADD COLUMN lease_until TEXT;
ALTER TABLE outbox ADD COLUMN requested_generation INTEGER NOT NULL DEFAULT 1;
ALTER TABLE outbox ADD COLUMN leased_generation INTEGER;
ALTER TABLE event_deliveries ADD COLUMN lease_id TEXT;
ALTER TABLE event_deliveries ADD COLUMN lease_until TEXT;
