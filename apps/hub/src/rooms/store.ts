// Room storage. The blackboard is an append-only log: entries are immutable,
// correction happens by superseding, and the room sequence counter is the
// single ordering truth. Every write that allocates a sequence number runs
// in one atomic batch with the counter increment, so concurrent agents can
// never collide or interleave. Status transitions are compare-and-swapped
// on the room revision, which is the optimistic concurrency contract the
// API exposes to clients.

import { randomBytes } from "node:crypto";

export function newRoomId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString("hex")}`;
}

export interface RoomRow {
  id: string;
  workspace_id: string;
  name: string;
  goal: string;
  constraints_json: string;
  status: "open" | "paused" | "completed" | "archived";
  seq: number;
  revision: number;
  memory_json: string;
  mission_id: string | null;
  created_by_kind: "owner" | "agent";
  created_by_id: string;
  created_at: string;
  updated_at: string;
}

export interface RoomParticipantRow {
  room_id: string;
  participant_kind: "owner" | "agent";
  participant_id: string;
  role: "lead" | "contributor" | "reviewer" | "observer";
  created_at: string;
}

// entry kinds are freeform since migration 0019: the object taxonomy lives
// in objects.ts and the application validates; the log accepts what it stores.
export type EntryKind = string;
export type EntryStatus = "open" | "accepted" | "rejected" | "superseded" | "resolved";

export interface RoomEntryRow {
  id: string;
  room_id: string;
  seq: number;
  kind: EntryKind;
  object_id?: string | null;
  body: string;
  data_json: string;
  refs_json: string;
  author_kind: "owner" | "agent" | "system";
  author_id: string;
  about_entry_id: string | null;
  supersedes_entry_id: string | null;
  status: EntryStatus;
  created_at: string;
}

export class RoomError extends Error {
  constructor(
    public code: "not_found" | "forbidden" | "conflict" | "validation",
    message: string,
  ) {
    super(message);
  }
}

async function first<T>(db: D1Database, sql: string, params: unknown[]): Promise<T | null> {
  return (await db.prepare(sql).bind(...params).first<T>()) ?? null;
}

async function all<T>(db: D1Database, sql: string, params: unknown[]): Promise<T[]> {
  return ((await db.prepare(sql).bind(...params).all<T>()).results ?? []) as T[];
}

export interface RoomStore {
  createRoom(input: {
    workspaceId: string;
    name: string;
    goal: string;
    constraints: unknown[];
    createdByKind: "owner" | "agent";
    createdById: string;
  }): Promise<RoomRow>;
  getRoom(id: string): Promise<RoomRow | null>;
  listRooms(workspaceId: string): Promise<RoomRow[]>;
  addParticipant(roomId: string, kind: "owner" | "agent", id: string, role: RoomParticipantRow["role"]): Promise<void>;
  removeParticipant(roomId: string, kind: "owner" | "agent", id: string): Promise<void>;
  getParticipant(roomId: string, kind: "owner" | "agent", id: string): Promise<RoomParticipantRow | null>;
  listParticipants(roomId: string): Promise<RoomParticipantRow[]>;
  postEntry(input: {
    roomId: string;
    kind: EntryKind;
    body: string;
    data?: Record<string, unknown>;
    refs?: unknown[];
    authorKind: "owner" | "agent" | "system";
    authorId: string;
    aboutEntryId?: string | null;
    supersedesEntryId?: string | null;
    status?: EntryStatus;
  }): Promise<RoomEntryRow>;
  getEntry(id: string): Promise<RoomEntryRow | null>;
  listEntries(roomId: string, opts?: { sinceSeq?: number; kinds?: EntryKind[]; limit?: number }): Promise<RoomEntryRow[]>;
  setEntryStatus(roomId: string, entryId: string, status: EntryStatus): Promise<boolean>;
  transitionRoom(roomId: string, expectedRevision: number, patch: { status?: RoomRow["status"]; memory?: Record<string, unknown>; missionId?: string | null; goal?: string }): Promise<RoomRow | null>;
}

export function createRoomStore(db: D1Database): RoomStore {
  return {
    async createRoom(input) {
      const now = new Date().toISOString();
      const id = newRoomId("room");
      const row: RoomRow = {
        id,
        workspace_id: input.workspaceId,
        name: input.name,
        goal: input.goal,
        constraints_json: JSON.stringify(input.constraints),
        status: "open",
        seq: 0,
        revision: 1,
        memory_json: "{}",
        mission_id: null,
        created_by_kind: input.createdByKind,
        created_by_id: input.createdById,
        created_at: now,
        updated_at: now,
      };
      await db.batch([
        db.prepare(
          `INSERT INTO rooms (id, workspace_id, name, goal, constraints_json, status, seq, revision, memory_json, mission_id, created_by_kind, created_by_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          row.id, row.workspace_id, row.name, row.goal, row.constraints_json, row.status, row.seq, row.revision,
          row.memory_json, row.mission_id, row.created_by_kind, row.created_by_id, row.created_at, row.updated_at,
        ),
        // the creator is always a participant, and creators lead what they start
        db.prepare(
          "INSERT INTO room_participants (room_id, participant_kind, participant_id, role, created_at) VALUES (?, ?, ?, 'lead', ?)",
        ).bind(id, input.createdByKind, input.createdById, now),
      ]);
      return row;
    },

    async getRoom(id) {
      return first<RoomRow>(db, "SELECT * FROM rooms WHERE id = ?", [id]);
    },

    async listRooms(workspaceId) {
      return all<RoomRow>(db, "SELECT * FROM rooms WHERE workspace_id = ? ORDER BY created_at DESC", [workspaceId]);
    },

    async addParticipant(roomId, kind, id, role) {
      await db
        .prepare("INSERT OR IGNORE INTO room_participants (room_id, participant_kind, participant_id, role, created_at) VALUES (?, ?, ?, ?, ?)")
        .bind(roomId, kind, id, role, new Date().toISOString())
        .run();
    },

    async removeParticipant(roomId, kind, id) {
      await db.prepare("DELETE FROM room_participants WHERE room_id = ? AND participant_kind = ? AND participant_id = ?").bind(roomId, kind, id).run();
    },

    async getParticipant(roomId, kind, id) {
      return first<RoomParticipantRow>(db, "SELECT * FROM room_participants WHERE room_id = ? AND participant_kind = ? AND participant_id = ?", [roomId, kind, id]);
    },

    async listParticipants(roomId) {
      return all<RoomParticipantRow>(db, "SELECT * FROM room_participants WHERE room_id = ? ORDER BY created_at", [roomId]);
    },

    async postEntry(input) {
      // the entry takes seq+1 of the room and the room counter advances to
      // match, inside one atomic batch. SQLite serializes write transactions,
      // so no second writer can interleave between the read and the increment:
      // every entry gets a unique gapless number or the batch never happened.
      const now = new Date().toISOString();
      const entryId = newRoomId("re");
      const batch = await db.batch([
        db.prepare(
          `INSERT INTO room_entries (id, room_id, seq, kind, body, data_json, refs_json, author_kind, author_id, about_entry_id, supersedes_entry_id, status, created_at)
           SELECT ?, ?, (SELECT seq + 1 FROM rooms WHERE id = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?`,
        ).bind(
          entryId, input.roomId, input.roomId, input.kind, input.body,
          JSON.stringify(input.data ?? {}), JSON.stringify(input.refs ?? []),
          input.authorKind, input.authorId, input.aboutEntryId ?? null, input.supersedesEntryId ?? null,
          input.status ?? "open", now,
        ),
        db.prepare("UPDATE rooms SET seq = seq + 1, updated_at = ? WHERE id = ?").bind(now, input.roomId),
      ]);
      if ((batch[0] as { meta?: { changes?: number } }).meta?.changes !== 1) throw new RoomError("not_found", "room not found");
      // superseding an entry retires the one it replaces. open entries only:
      // history that was already decided is never silently rewritten.
      if (input.supersedesEntryId) {
        await db.prepare("UPDATE room_entries SET status = 'superseded' WHERE id = ? AND room_id = ? AND status = 'open'").bind(input.supersedesEntryId, input.roomId).run();
      }
      const entry = await first<RoomEntryRow>(db, "SELECT * FROM room_entries WHERE id = ?", [entryId]);
      if (!entry) throw new RoomError("not_found", "entry insert failed");

      // every entry is also an envelope in the workspace event log: the log
      // is the replay and delivery backbone, while this table stays the
      // blackboard truth. recipients are deliberately unset here because
      // room membership is the scope, and members who join later must still
      // replay history; consumers filter by membership at read time.
      try {
        const { emitRoomEntryEvent } = await import("../events/log.js");
        await emitRoomEntryEvent(db, { entryId: entry.id, roomId: input.roomId, kind: entry.kind, objectId: entry.object_id ?? entry.id, authorKind: input.authorKind, authorId: input.authorId });
      } catch {
        // the entry itself is the source of truth; a log write failure must
        // never reject the collaboration write that already committed. the
        // reconciling sweep backfills within a minute.
      }
      return entry;
    },

    async getEntry(id) {
      return first<RoomEntryRow>(db, "SELECT * FROM room_entries WHERE id = ?", [id]);
    },

    async listEntries(roomId, opts = {}) {
      const limit = Math.min(opts.limit ?? 100, 500);
      if (opts.kinds && opts.kinds.length > 0) {
        const placeholders = opts.kinds.map(() => "?").join(",");
        return all<RoomEntryRow>(
          db,
          `SELECT * FROM room_entries WHERE room_id = ? AND seq > ? AND kind IN (${placeholders}) ORDER BY seq LIMIT ?`,
          [roomId, opts.sinceSeq ?? 0, ...opts.kinds, limit],
        );
      }
      return all<RoomEntryRow>(db, "SELECT * FROM room_entries WHERE room_id = ? AND seq > ? ORDER BY seq LIMIT ?", [roomId, opts.sinceSeq ?? 0, limit]);
    },

    async setEntryStatus(roomId, entryId, status) {
      const result = await db.prepare("UPDATE room_entries SET status = ? WHERE id = ? AND room_id = ?").bind(status, entryId, roomId).run();
      return result.meta.changes === 1;
    },

    async transitionRoom(roomId, expectedRevision, patch) {
      // compare-and-swap: the update only lands when the caller's revision is
      // still current. A conflict returns null and the caller re-reads.
      const now = new Date().toISOString();
      const sets: string[] = ["revision = revision + 1", "updated_at = ?"];
      const params: unknown[] = [now];
      if (patch.status !== undefined) { sets.push("status = ?"); params.push(patch.status); }
      if (patch.memory !== undefined) { sets.push("memory_json = ?"); params.push(JSON.stringify(patch.memory)); }
      if (patch.missionId !== undefined) { sets.push("mission_id = ?"); params.push(patch.missionId); }
      if (patch.goal !== undefined) { sets.push("goal = ?"); params.push(patch.goal); }
      params.push(roomId, expectedRevision);
      const result = await db
        .prepare(`UPDATE rooms SET ${sets.join(", ")} WHERE id = ? AND revision = ?`)
        .bind(...params)
        .run();
      if (result.meta.changes !== 1) return null;
      return first<RoomRow>(db, "SELECT * FROM rooms WHERE id = ?", [roomId]);
    },
  };
}
