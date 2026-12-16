-- Object heads: the materialized view and concurrency control point for the
-- versioned board. Each object has exactly one head row; updating an object
-- compare-and-swaps the revision in the same batch as the entry insert, so
-- concurrent writers can never both win and no update is ever silently lost.
CREATE TABLE room_object_heads (
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  object_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  latest_entry_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (room_id, object_id)
);

CREATE INDEX idx_room_object_heads_kind ON room_object_heads(room_id, kind, status);
