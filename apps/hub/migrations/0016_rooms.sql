-- Rooms: persistent collaborative containers using blackboard architecture.
-- A room holds a goal and its constraints, the participants allowed to work
-- on it, and an append-only entry log that is the shared whiteboard: facts,
-- assumptions, proposals, objections, evidence, decisions and notes. Missions
-- execute inside rooms; the v1 task and delivery infrastructure carries the
-- work. Concurrency is honest: the sequence counter is atomic per room and
-- status transitions are compare-and-swapped.

CREATE TABLE rooms (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  name TEXT NOT NULL,
  goal TEXT NOT NULL,
  constraints_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK (status IN ('open', 'paused', 'completed', 'archived')) DEFAULT 'open',
  seq INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1,
  memory_json TEXT NOT NULL DEFAULT '{}',
  mission_id TEXT,
  created_by_kind TEXT NOT NULL CHECK (created_by_kind IN ('owner', 'agent')),
  created_by_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_rooms_workspace ON rooms(workspace_id, status);

CREATE TABLE room_participants (
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  participant_kind TEXT NOT NULL CHECK (participant_kind IN ('owner', 'agent')),
  participant_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('lead', 'contributor', 'reviewer', 'observer')) DEFAULT 'contributor',
  created_at TEXT NOT NULL,
  PRIMARY KEY (room_id, participant_kind, participant_id)
);

CREATE INDEX idx_room_participants_agent ON room_participants(participant_kind, participant_id);

-- The whiteboard. Entries are immutable once written; correction happens by
-- superseding, never by editing, so the decision history of the room is
-- always reconstructible exactly as it happened.
CREATE TABLE room_entries (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('fact', 'assumption', 'proposal', 'objection', 'evidence', 'decision', 'note', 'task_link', 'status')),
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

CREATE INDEX idx_room_entries_room ON room_entries(room_id, seq);
CREATE INDEX idx_room_entries_kind ON room_entries(room_id, kind, status);
