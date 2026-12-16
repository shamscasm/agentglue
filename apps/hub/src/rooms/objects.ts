// Versioned board objects on top of the entry log. Every write is an
// immutable entry; the head row is the materialized current revision and the
// concurrency control point. Updates compare-and-swap the head revision in
// the same atomic batch as the entry insert, so two agents editing the same
// object can never both win, and conflict losers re-read instead of
// overwriting.

import { randomBytes } from "node:crypto";
import type { RoomEntryRow } from "./store.js";

export function newObjectId(): string {
  return `rob_${randomBytes(12).toString("hex")}`;
}

export const OBJECT_KINDS = [
  "goal", "subgoal", "constraint", "fact", "assumption", "question", "hypothesis",
  "proposal", "evidence", "objection", "decision", "task", "dependency", "artifact",
  "result", "approval", "blocker", "memory", "summary", "note", "message",
] as const;
export type ObjectKind = (typeof OBJECT_KINDS)[number];

export const EDGE_RELS = [
  "supports", "contradicts", "depends_on", "blocks", "supersedes",
  "derived_from", "assigned_to", "verified_by", "requires_approval", "resolves",
] as const;
export type EdgeRel = (typeof EDGE_RELS)[number];

export interface ObjectHead {
  room_id: string;
  object_id: string;
  kind: string;
  revision: number;
  latest_entry_id: string;
  status: string;
  created_at: string;
  updated_at: string;
}

export interface MaterializedObject {
  objectId: string;
  kind: string;
  revision: number;
  status: string;
  body: string;
  data: Record<string, unknown>;
  refs: unknown[];
  authorKind: string;
  authorId: string;
  createdAt: string;
  updatedAt: string;
  edges: { rel: string; toObject: string; fromObject: string }[];
}

async function first<T>(db: D1Database, sql: string, params: unknown[]): Promise<T | null> {
  return (await db.prepare(sql).bind(...params).first<T>()) ?? null;
}

async function all<T>(db: D1Database, sql: string, params: unknown[]): Promise<T[]> {
  return ((await db.prepare(sql).bind(...params).all<T>()).results ?? []) as T[];
}

export class ObjectError extends Error {
  constructor(
    public code: "not_found" | "conflict" | "validation" | "rate_limited",
    message: string,
  ) {
    super(message);
  }
}

// Create a new object: entry seq allocation, object head creation and edge
// assertions happen in one atomic batch. Returns the object id and revision 1.
export async function createObject(
  db: D1Database,
  input: {
    roomId: string;
    kind: ObjectKind;
    body: string;
    data?: Record<string, unknown>;
    refs?: unknown[];
    authorKind: "owner" | "agent" | "system";
    authorId: string;
    edges?: { rel: EdgeRel; toObject: string }[];
  },
): Promise<{ objectId: string; revision: number; entryId: string }> {
  if (!OBJECT_KINDS.includes(input.kind)) throw new ObjectError("validation", `unknown object kind: ${input.kind}`);
  // conversation loop prevention: one participant can never flood a room,
  // so two agents cannot talk each other into an unbounded exchange. the
  // window is a fixed minute; the budget generous enough that real work
  // never notices it.
  if (input.authorKind === "agent") {
    const windowStart = new Date().toISOString().slice(0, 16);
    await db
      .prepare("INSERT INTO room_write_windows (room_id, agent_id, window_start, writes) VALUES (?, ?, ?, 1) ON CONFLICT (room_id, agent_id, window_start) DO UPDATE SET writes = writes + 1")
      .bind(input.roomId, input.authorId, windowStart)
      .run();
    const count = await db
      .prepare("SELECT writes FROM room_write_windows WHERE room_id = ? AND agent_id = ? AND window_start = ?")
      .bind(input.roomId, input.authorId, windowStart)
      .first<{ writes: number }>();
    // the ceiling is workspace policy, not a hub constant: owners tune it
    // per workspace within the schema bounds.
    const roomRow = await db.prepare("SELECT workspace_id FROM rooms WHERE id = ?").bind(input.roomId).first<{ workspace_id: string }>();
    const wsRow = roomRow
      ? await db.prepare("SELECT max_room_writes_per_minute FROM workspaces WHERE id = ?").bind(roomRow.workspace_id).first<{ max_room_writes_per_minute: number | null }>()
      : null;
    const ROOM_WRITE_BUDGET_PER_MINUTE = wsRow?.max_room_writes_per_minute ?? 30;
    if ((count?.writes ?? 0) > ROOM_WRITE_BUDGET_PER_MINUTE) {
      throw new ObjectError("rate_limited", `room write budget exhausted (${ROOM_WRITE_BUDGET_PER_MINUTE}/minute); slow down and consolidate instead of streaming`);
    }
  }
  const now = new Date().toISOString();
  const objectId = newObjectId();
  const entryId = `re_${randomBytes(12).toString("hex")}`;
  const statements = [
    db.prepare(
      `INSERT INTO room_entries (id, room_id, seq, kind, object_id, body, data_json, refs_json, author_kind, author_id, about_entry_id, supersedes_entry_id, status, created_at)
       SELECT ?, ?, (SELECT seq + 1 FROM rooms WHERE id = ?), ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'open', ?`,
    ).bind(
      entryId, input.roomId, input.roomId, input.kind, objectId, input.body,
      JSON.stringify(input.data ?? {}), JSON.stringify(input.refs ?? []),
      input.authorKind, input.authorId, now,
    ),
    db.prepare("UPDATE rooms SET seq = seq + 1, updated_at = ? WHERE id = ?").bind(now, input.roomId),
    db.prepare(
      "INSERT INTO room_object_heads (room_id, object_id, kind, revision, latest_entry_id, status, created_at, updated_at) VALUES (?, ?, ?, 1, ?, 'open', ?, ?)",
    ).bind(input.roomId, objectId, input.kind, entryId, now, now),
  ];
  for (const edge of input.edges ?? []) {
    if (!EDGE_RELS.includes(edge.rel)) throw new ObjectError("validation", `unknown relationship: ${edge.rel}`);
    statements.push(
      db.prepare("INSERT INTO room_edges (id, room_id, entry_id, from_object, to_object, rel, author_kind, author_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(`redge_${randomBytes(9).toString("hex")}`, input.roomId, entryId, objectId, edge.toObject, edge.rel, input.authorKind, input.authorId, now),
    );
  }
  await db.batch(statements);
  try {
    const { emitRoomEntryEvent } = await import("../events/log.js");
    await emitRoomEntryEvent(db, { entryId, roomId: input.roomId, kind: input.kind, objectId, authorKind: input.authorKind, authorId: input.authorId });
  } catch {
    // the sweep reconciles anything the inline write-through misses
  }
  return { objectId, revision: 1, entryId };
}

// Update an object with optimistic concurrency. The caller states which
// revision they based their change on; if the head has moved the update
// fails cleanly and nothing is written. The head swap and the entry insert
// are one atomic batch, so a crash can never leave the log and the materialized
// view disagreeing.
export async function updateObject(
  db: D1Database,
  input: {
    roomId: string;
    objectId: string;
    expectedRevision: number;
    body: string;
    data?: Record<string, unknown>;
    refs?: unknown[];
    authorKind: "owner" | "agent" | "system";
    authorId: string;
    status?: string;
    edges?: { rel: EdgeRel; toObject: string }[];
  },
): Promise<{ revision: number; entryId: string }> {
  const head = await first<ObjectHead>(db, "SELECT * FROM room_object_heads WHERE room_id = ? AND object_id = ?", [input.roomId, input.objectId]);
  if (!head) throw new ObjectError("not_found", "object not found");
  if (head.revision !== input.expectedRevision) {
    throw new ObjectError("conflict", `object is at revision ${head.revision}, not ${input.expectedRevision}; re-read and merge before writing`);
  }
  const now = new Date().toISOString();
  const entryId = `re_${randomBytes(12).toString("hex")}`;
  const statements = [
    db.prepare(
      `INSERT INTO room_entries (id, room_id, seq, kind, object_id, body, data_json, refs_json, author_kind, author_id, about_entry_id, supersedes_entry_id, status, created_at)
       SELECT ?, ?, (SELECT seq + 1 FROM rooms WHERE id = ?), ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'open', ?`,
    ).bind(
      entryId, input.roomId, input.roomId, head.kind, input.objectId, input.body,
      JSON.stringify(input.data ?? {}), JSON.stringify(input.refs ?? []),
      input.authorKind, input.authorId, head.latest_entry_id, now,
    ),
    db.prepare("UPDATE rooms SET seq = seq + 1, updated_at = ? WHERE id = ?").bind(now, input.roomId),
    db.prepare("UPDATE room_object_heads SET revision = revision + 1, latest_entry_id = ?, status = ?, updated_at = ? WHERE room_id = ? AND object_id = ? AND revision = ?")
      .bind(entryId, input.status ?? head.status, now, input.roomId, input.objectId, input.expectedRevision),
    // the superseded version is retired in the log, so reconstruction always
    // shows exactly one current revision per object
    db.prepare("UPDATE room_entries SET status = 'superseded' WHERE id = ?").bind(head.latest_entry_id),
  ];
  for (const edge of input.edges ?? []) {
    statements.push(
      db.prepare("INSERT INTO room_edges (id, room_id, entry_id, from_object, to_object, rel, author_kind, author_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(`redge_${randomBytes(9).toString("hex")}`, input.roomId, entryId, input.objectId, edge.toObject, edge.rel, input.authorKind, input.authorId, now),
    );
  }
  const results = await db.batch(statements);
  const headUpdate = results[2] as { meta?: { changes?: number } };
  if (headUpdate.meta?.changes !== 1) {
    // unreachable in serialized sqlite, but the contract is explicit
    throw new ObjectError("conflict", "the object changed underneath this write");
  }
  try {
    const { emitRoomEntryEvent } = await import("../events/log.js");
    await emitRoomEntryEvent(db, { entryId, roomId: input.roomId, kind: head.kind, objectId: input.objectId, authorKind: input.authorKind, authorId: input.authorId });
  } catch {
    // the sweep reconciles anything the inline write-through misses
  }
  return { revision: input.expectedRevision + 1, entryId };
}

// The materialized board: current revision of every object, with its live
// edges (asserted by current revisions only, since superseded versions take
// their assertions with them).
export async function materializeBoard(db: D1Database, roomId: string): Promise<MaterializedObject[]> {
  const heads = await all<ObjectHead & { body: string; data_json: string; refs_json: string; author_kind: string; author_id: string }>(
    db,
    `SELECT h.*, e.body, e.data_json, e.refs_json, e.author_kind, e.author_id
     FROM room_object_heads h JOIN room_entries e ON e.id = h.latest_entry_id
     WHERE h.room_id = ? ORDER BY h.rowid`,
    [roomId],
  );
  const edges = await all<{ from_object: string; to_object: string; rel: string }>(
    db,
    "SELECT from_object, to_object, rel FROM room_edges WHERE room_id = ? AND retracted_at IS NULL",
    [roomId],
  );
  return heads.map((head) => ({
    objectId: head.object_id,
    kind: head.kind,
    revision: head.revision,
    status: head.status,
    body: head.body,
    data: JSON.parse(head.data_json) as Record<string, unknown>,
    refs: JSON.parse(head.refs_json) as unknown[],
    authorKind: head.author_kind,
    authorId: head.author_id,
    createdAt: head.created_at,
    updatedAt: head.updated_at,
    edges: edges.filter((edge) => edge.from_object === head.object_id || edge.to_object === head.object_id).map((edge) => ({
      rel: edge.rel,
      fromObject: edge.from_object,
      toObject: edge.to_object,
    })),
  }));
}

export async function materializeObject(db: D1Database, roomId: string, objectId: string): Promise<MaterializedObject | null> {
  const board = await materializeBoard(db, roomId);
  return board.find((object) => object.objectId === objectId) ?? null;
}


// Assert a relationship between two objects. Recorded both as a standalone
// edge row and as a log entry, so the board state and the audit trail never
// diverge. Duplicate assertions are idempotent: the same triple twice is one
// edge, not two.
export async function linkObjects(
  db: D1Database,
  input: {
    roomId: string;
    fromObject: string;
    toObject: string;
    rel: EdgeRel;
    authorKind: "owner" | "agent" | "system";
    authorId: string;
  },
): Promise<{ edgeId: string; created: boolean }> {
  if (!EDGE_RELS.includes(input.rel)) throw new ObjectError("validation", `unknown relationship: ${input.rel}`);
  if (input.fromObject === input.toObject) throw new ObjectError("validation", "an object cannot relate to itself");
  const now = new Date().toISOString();
  const existing = await first<{ id: string }>(
    db,
    "SELECT id FROM room_edges WHERE room_id = ? AND from_object = ? AND to_object = ? AND rel = ? AND retracted_at IS NULL",
    [input.roomId, input.fromObject, input.toObject, input.rel],
  );
  if (existing) return { edgeId: existing.id, created: false };
  const edgeId = `redge_${randomBytes(9).toString("hex")}`;
  const entryId = `re_${randomBytes(12).toString("hex")}`;
  await db.batch([
    db.prepare(
      `INSERT INTO room_entries (id, room_id, seq, kind, object_id, body, data_json, refs_json, author_kind, author_id, about_entry_id, supersedes_entry_id, status, created_at)
       SELECT ?, ?, (SELECT seq + 1 FROM rooms WHERE id = ?), 'link', NULL, ?, '{}', '[]', ?, ?, NULL, NULL, 'open', ?`,
    ).bind(
      entryId, input.roomId, input.roomId,
      `${input.authorId} linked objects: ${input.rel}`,
      input.authorKind, input.authorId, now,
    ),
    db.prepare("UPDATE rooms SET seq = seq + 1, updated_at = ? WHERE id = ?").bind(now, input.roomId),
    db.prepare("INSERT INTO room_edges (id, room_id, entry_id, from_object, to_object, rel, author_kind, author_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(edgeId, input.roomId, entryId, input.fromObject, input.toObject, input.rel, input.authorKind, input.authorId, now),
  ]);
  return { edgeId, created: true };
}

// Retract a relationship that turned out wrong. The row stays as history;
// only its standing changes. Retraction is itself a logged board event.
export async function retractEdge(
  db: D1Database,
  input: { roomId: string; edgeId: string; authorKind: "owner" | "agent" | "system"; authorId: string },
): Promise<boolean> {
  const now = new Date().toISOString();
  const entryId = `re_${randomBytes(12).toString("hex")}`;
  const results = await db.batch([
    db.prepare("UPDATE room_edges SET retracted_at = ? WHERE id = ? AND room_id = ? AND retracted_at IS NULL").bind(now, input.edgeId, input.roomId),
    db.prepare(
      `INSERT INTO room_entries (id, room_id, seq, kind, object_id, body, data_json, refs_json, author_kind, author_id, about_entry_id, supersedes_entry_id, status, created_at)
       SELECT ?, ?, (SELECT seq + 1 FROM rooms WHERE id = ?), 'link', NULL, ?, '{}', '[]', ?, ?, NULL, NULL, 'open', ?`,
    ).bind(entryId, input.roomId, input.roomId, `${input.authorId} retracted a relationship`, input.authorKind, input.authorId, now),
    db.prepare("UPDATE rooms SET seq = seq + 1, updated_at = ? WHERE id = ?").bind(now, input.roomId),
  ]);
  return ((results[0] as { meta?: { changes?: number } }).meta?.changes ?? 0) === 1;
}
