-- Room object versioning. The entry log stays append-only and immutable;
-- object_id groups the versions of one logical board object, so the latest
-- entry for an object is its materialized view and the full chain is its
-- audit history. kind widens to plain TEXT because the taxonomy will keep
-- growing with the collaboration model; the application validates values.
-- The table rebuild is safe now because no production rows exist yet and
-- nothing references room_entries from the outside.
--
-- relationships are asserted by specific entry versions: when a version is
-- superseded its assertions die with it, so queries over current state never
-- need invalidation logic.

CREATE TABLE room_entries_new (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  object_id TEXT,
  body TEXT NOT NULL,
  data_json TEXT NOT NULL DEFAULT '{}',
  refs_json TEXT NOT NULL DEFAULT '[]',
  author_kind TEXT NOT NULL CHECK (author_kind IN ('owner', 'agent', 'system')),
  author_id TEXT NOT NULL,
  about_entry_id TEXT,
  supersedes_entry_id TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'accepted', 'rejected', 'superseded', 'resolved')),
  created_at TEXT NOT NULL,
  UNIQUE (room_id, seq)
);

INSERT INTO room_entries_new (id, room_id, seq, kind, object_id, body, data_json, refs_json, author_kind, author_id, about_entry_id, supersedes_entry_id, status, created_at)
SELECT id, room_id, seq, kind, NULL, body, data_json, refs_json, author_kind, author_id, about_entry_id, supersedes_entry_id, status, created_at FROM room_entries;

DROP TABLE room_entries;
ALTER TABLE room_entries_new RENAME TO room_entries;

CREATE INDEX idx_room_entries_room ON room_entries(room_id, seq);
CREATE INDEX idx_room_entries_kind ON room_entries(room_id, kind, status);
CREATE INDEX idx_room_entries_object ON room_entries(room_id, object_id, seq);

CREATE TABLE room_edges (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  entry_id TEXT NOT NULL REFERENCES room_entries(id) ON DELETE CASCADE,
  from_object TEXT NOT NULL,
  to_object TEXT NOT NULL,
  rel TEXT NOT NULL,
  author_kind TEXT NOT NULL,
  author_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_room_edges_objects ON room_edges(room_id, from_object, to_object);
