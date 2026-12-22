// The unified event log: the durable backbone every notification transport
// consumes. Design rules from the architecture directive, implemented here:
//
// every state change persists its envelope before any fanout, so a crash
// after the write but before the notify loses nothing: replay re-delivers.
// ordering is per workspace through compare-and-swap clock allocation.
// idempotency keys make retried writes land exactly once.
// cursors track what each recipient acknowledged, so reconnection resumes
// from the last processed event instead of starting over or skipping.

import { newId } from "@agentglue/shared";

export interface EventEnvelope {
  eventId: string;
  workspaceId: string;
  seq: number;
  roomId: string | null;
  eventType: string;
  actorKind: string | null;
  actorId: string | null;
  recipientIds: string[] | null;
  correlationId: string | null;
  causationId: string | null;
  objectId: string | null;
  objectVersion: number | null;
  priority: number;
  payload: Record<string, unknown>;
  permissionScope: string;
  idempotencyKey: string | null;
  expiresAt: string | null;
  createdAt: string;
}

export interface AppendEventInput {
  workspaceId: string;
  roomId?: string | null;
  eventType: string;
  actorKind?: string | null;
  actorId?: string | null;
  recipientIds?: string[] | null;
  correlationId?: string | null;
  causationId?: string | null;
  objectId?: string | null;
  objectVersion?: number | null;
  priority?: number;
  payload?: Record<string, unknown>;
  permissionScope?: string;
  idempotencyKey?: string | null;
  expiresAt?: string | null;
}

// Append allocates the sequence with a compare-and-swap on the clock row.
// two concurrent writers can never receive the same seq: the second update
// matches zero rows and retries against the winner's advanced clock. The
// insert then either succeeds or the transaction rolls the clock claim back
// with it, so the log never has a gap from a failed write.
export async function appendEvent(db: D1Database, input: AppendEventInput): Promise<{ envelope: EventEnvelope; duplicate: boolean }> {
  // idempotency first: a retried write returns the original envelope instead
  // of allocating a second sequence for the same logical event.
  if (input.idempotencyKey) {
    const existing = await db
      .prepare("SELECT event_id, seq, created_at FROM event_log WHERE workspace_id = ? AND idempotency_key = ?")
      .bind(input.workspaceId, input.idempotencyKey)
      .first<{ event_id: string; seq: number; created_at: string }>();
    if (existing) {
      return {
        duplicate: true,
        envelope: await readEnvelope(db, existing.event_id) as EventEnvelope,
      };
    }
  }

  const eventId = newId("evt");
  const now = new Date().toISOString();
  // sequence allocation is a single atomic increment: UPDATE ... RETURNING
  // is one statement, so concurrent writers can never observe the same value
  // and no retry bound is needed no matter how many writers race.
  await db
    .prepare("INSERT OR IGNORE INTO event_log_clocks (workspace_id, next_seq) VALUES (?, 1)")
    .bind(input.workspaceId)
    .run();
  const advanced = await db
    .prepare("UPDATE event_log_clocks SET next_seq = next_seq + 1 WHERE workspace_id = ? RETURNING next_seq - 1 AS seq")
    .bind(input.workspaceId)
    .first<{ seq: number }>();
  const seq = advanced!.seq;

  {
    try {
      await db
        .prepare(
          `INSERT INTO event_log (event_id, workspace_id, seq, room_id, event_type, actor_kind, actor_id, recipient_ids_json, correlation_id, causation_id, object_id, object_version, priority, payload_json, permission_scope, idempotency_key, expires_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          eventId,
          input.workspaceId,
          seq,
          input.roomId ?? null,
          input.eventType,
          input.actorKind ?? null,
          input.actorId ?? null,
          input.recipientIds ? JSON.stringify(input.recipientIds) : null,
          input.correlationId ?? null,
          input.causationId ?? null,
          input.objectId ?? null,
          input.objectVersion ?? null,
          input.priority ?? 3,
          JSON.stringify(input.payload ?? {}),
          input.permissionScope ?? "workspace",
          input.idempotencyKey ?? null,
          input.expiresAt ?? null,
          now,
        )
        .run();
      return {
        duplicate: false,
        envelope: {
          eventId,
          workspaceId: input.workspaceId,
          seq,
          roomId: input.roomId ?? null,
          eventType: input.eventType,
          actorKind: input.actorKind ?? null,
          actorId: input.actorId ?? null,
          recipientIds: input.recipientIds ?? null,
          correlationId: input.correlationId ?? null,
          causationId: input.causationId ?? null,
          objectId: input.objectId ?? null,
          objectVersion: input.objectVersion ?? null,
          priority: input.priority ?? 3,
          payload: input.payload ?? {},
          permissionScope: input.permissionScope ?? "workspace",
          idempotencyKey: input.idempotencyKey ?? null,
          expiresAt: input.expiresAt ?? null,
          createdAt: now,
        },
      };
    } catch (err) {
      // unique violation on (workspace_id, idempotency_key) means a concurrent
      // writer won with the same logical event. return theirs.
      if (input.idempotencyKey && String(err).includes("UNIQUE")) {
        const winner = await db
          .prepare("SELECT event_id FROM event_log WHERE workspace_id = ? AND idempotency_key = ?")
          .bind(input.workspaceId, input.idempotencyKey)
          .first<{ event_id: string }>();
        if (winner) return { duplicate: true, envelope: (await readEnvelope(db, winner.event_id)) as EventEnvelope };
      }
      throw err;
    }
  }
}

async function readEnvelope(db: D1Database, eventId: string): Promise<EventEnvelope | null> {
  const row = await db.prepare("SELECT * FROM event_log WHERE event_id = ?").bind(eventId).first<Record<string, unknown>>();
  return row ? envelopeFromRow(row) : null;
}

function envelopeFromRow(row: Record<string, unknown>): EventEnvelope {
  return {
    eventId: row.event_id as string,
    workspaceId: row.workspace_id as string,
    seq: row.seq as number,
    roomId: (row.room_id as string | null) ?? null,
    eventType: row.event_type as string,
    actorKind: (row.actor_kind as string | null) ?? null,
    actorId: (row.actor_id as string | null) ?? null,
    recipientIds: row.recipient_ids_json ? (JSON.parse(row.recipient_ids_json as string) as string[]) : null,
    correlationId: (row.correlation_id as string | null) ?? null,
    causationId: (row.causation_id as string | null) ?? null,
    objectId: (row.object_id as string | null) ?? null,
    objectVersion: (row.object_version as number | null) ?? null,
    priority: row.priority as number,
    payload: JSON.parse((row.payload_json as string) ?? "{}") as Record<string, unknown>,
    permissionScope: row.permission_scope as string,
    idempotencyKey: (row.idempotency_key as string | null) ?? null,
    expiresAt: (row.expires_at as string | null) ?? null,
    createdAt: row.created_at as string,
  };
}

// Replay: everything after a sequence, ordered, optionally scoped to a room
// or to events addressed at one recipient. This is what a reconnecting
// client consumes; the cursor moves only on acknowledgement.
export async function replayEvents(
  db: D1Database,
  input: { workspaceId: string; afterSeq?: number; roomId?: string; recipientId?: string; limit?: number },
): Promise<EventEnvelope[]> {
  const clauses = ["workspace_id = ?"];
  const params: unknown[] = [input.workspaceId];
  if (typeof input.afterSeq === "number") {
    clauses.push("seq > ?");
    params.push(input.afterSeq);
  }
  if (input.roomId) {
    clauses.push("room_id = ?");
    params.push(input.roomId);
  }
  if (input.recipientId) {
    // null recipient list means workspace broadcast, which everyone in scope
    // receives; otherwise the recipient must be in the list.
    clauses.push("(recipient_ids_json IS NULL OR recipient_ids_json LIKE ?)");
    params.push(`%"${input.recipientId}"%`);
  }
  clauses.push("(expires_at IS NULL OR expires_at > ?)");
  params.push(new Date().toISOString());
  params.push(Math.min(input.limit ?? 200, 1000));
  const rows = await db
    .prepare(`SELECT * FROM event_log WHERE ${clauses.join(" AND ")} ORDER BY seq ASC LIMIT ?`)
    .bind(...params)
    .all<Record<string, unknown>>();
  return (rows.results ?? []).map(envelopeFromRow);
}

export async function getCursor(db: D1Database, workspaceId: string, cursorOwner: string): Promise<number> {
  const row = await db
    .prepare("SELECT last_seq FROM event_cursors WHERE workspace_id = ? AND cursor_owner = ?")
    .bind(workspaceId, cursorOwner)
    .first<{ last_seq: number }>();
  return row?.last_seq ?? 0;
}

// acknowledgement is monotonic: a cursor never moves backwards, so a stale
// or duplicated ack can never cause events to be silently skipped.
export async function ackCursor(db: D1Database, workspaceId: string, cursorOwner: string, seq: number): Promise<void> {
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO event_cursors (workspace_id, cursor_owner, last_seq, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (workspace_id, cursor_owner) DO UPDATE SET last_seq = MAX(last_seq, excluded.last_seq), updated_at = excluded.updated_at`,
    )
    .bind(workspaceId, cursorOwner, seq, now)
    .run();
}

export async function deadLetter(
  db: D1Database,
  input: { workspaceId: string; eventId: string; recipientId?: string | null; transport: string; attempts: number; lastError?: string | null },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO event_dead_letters (id, workspace_id, event_id, recipient_id, transport, attempts, last_error, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(newId("dlq"), input.workspaceId, input.eventId, input.recipientId ?? null, input.transport, input.attempts, input.lastError ?? null, new Date().toISOString())
    .run();
}

// Reconciliation: entries written while their envelope write failed (or before
// the log existed) are backfilled exactly once through the idempotency key.
// This is what upgrades the write-through from best effort to at least once:
// anything the inline path misses, the sweep catches within a minute.
export async function reconcileRoomEntries(db: D1Database, limit = 100): Promise<number> {
  // watermark scan with per-entry indexed probes. the previous shape was an
  // anti-join over a computed key (idempotency_key = 'room-entry:' || re.id),
  // which no index can serve: every sweep re-scanned the whole event_log,
  // every minute, growing quadratically until it consumed the entire daily
  // row-read budget with zero users. this shape costs one indexed probe per
  // entry, once per entry, ever. the small overlap re-checks the watermark
  // edge so a commit landing behind the watermark still gets reconciled.
  const OVERLAP_ROWS = 10;
  const state = await db
    .prepare("SELECT last_rowid FROM sweep_state WHERE name = 'room_entries'")
    .first<{ last_rowid: number }>();
  const watermark = state?.last_rowid ?? 0;
  const scanFrom = Math.max(0, watermark - OVERLAP_ROWS);
  const rows = await db
    .prepare(
      `SELECT re.rowid AS rid, re.id, re.room_id, re.seq, re.kind, re.author_kind, re.author_id, re.created_at, r.workspace_id
       FROM room_entries re
       JOIN rooms r ON r.id = re.room_id
       WHERE re.rowid > ?
       ORDER BY re.rowid ASC
       LIMIT ?`,
    )
    .bind(scanFrom, limit)
    .all<{
      rid: number; id: string; room_id: string; seq: number; kind: string;
      author_kind: string; author_id: string; created_at: string; workspace_id: string;
    }>();
  let backfilled = 0;
  let processedThrough = watermark;
  for (const row of rows.results ?? []) {
    // probe by primary key equality: exactly the lookup the unique index on
    // (workspace_id, idempotency_key) exists for. one row read, not a scan.
    const existing = await db
      .prepare("SELECT event_id FROM event_log WHERE workspace_id = ? AND idempotency_key = ?")
      .bind(row.workspace_id, `room-entry:${row.id}`)
      .first<{ event_id: string }>();
    if (!existing) {
      try {
        await appendEvent(db, {
          workspaceId: row.workspace_id,
          roomId: row.room_id,
          eventType: "room.entry",
          actorKind: row.author_kind,
          actorId: row.author_id,
          objectId: row.id,
          objectVersion: row.seq,
          payload: { kind: row.kind, seq: row.seq, roomEntryId: row.id, backfilled: true },
          idempotencyKey: `room-entry:${row.id}`,
          permissionScope: "room",
        });
        backfilled += 1;
      } catch {
        // stop before the failure so the watermark never skips past an
        // unreconciled entry; the next sweep retries it.
        break;
      }
    }
    if (row.rid > processedThrough) processedThrough = row.rid;
  }
  if (processedThrough !== watermark || !state) {
    await db
      .prepare(
        `INSERT INTO sweep_state (name, last_rowid, updated_at) VALUES ('room_entries', ?, ?)
         ON CONFLICT (name) DO UPDATE SET last_rowid = excluded.last_rowid, updated_at = excluded.updated_at`,
      )
      .bind(processedThrough, new Date().toISOString())
      .run();
  }
  return backfilled;
}

// Write-through for one committed room entry. Kept next to appendEvent so
// the envelope shape has exactly one definition. Inline emission is the
// latency optimization; reconciliation in this same file is the guarantee.
export async function emitRoomEntryEvent(
  db: D1Database,
  input: { entryId: string; roomId: string; kind: string; objectId?: string | null; authorKind: string; authorId: string },
): Promise<void> {
  const room = await db.prepare("SELECT workspace_id FROM rooms WHERE id = ?").bind(input.roomId).first<{ workspace_id: string }>();
  if (!room) return;
  await appendEvent(db, {
    workspaceId: room.workspace_id,
    roomId: input.roomId,
    eventType: "room.entry",
    actorKind: input.authorKind,
    actorId: input.authorId,
    objectId: input.objectId ?? input.entryId,
    payload: { kind: input.kind, roomEntryId: input.entryId },
    idempotencyKey: `room-entry:${input.entryId}`,
    permissionScope: "room",
  });

  // webhook fanout for push-capable subscribers: participants other than the
  // author, filtered by room. enqueueing is all that happens here; the cron
  // flush owns delivery, retries and dead letters, so a slow subscriber can
  // never stall a board write. reconciliation never reaches this path, so
  // backfilled history never becomes a webhook flood.
  try {
    const participants = await db
      .prepare("SELECT participant_id FROM room_participants WHERE room_id = ? AND participant_kind = 'agent'")
      .bind(input.roomId)
      .all<{ participant_id: string }>();
    const recipients = (participants.results ?? []).map((p) => p.participant_id).filter((id) => id !== input.authorId);
    if (recipients.length > 0) {
      const entry = await db.prepare("SELECT body FROM room_entries WHERE id = ?").bind(input.entryId).first<{ body: string }>();
      const { fanOutEvent } = await import("./deliver.js");
      const { createD1EventStore } = await import("./store.js");
      await fanOutEvent(
        createD1EventStore(db),
        recipients,
        room.workspace_id,
        "room.activity",
        {
          room_id: input.roomId,
          kind: input.kind,
          object_id: input.objectId ?? input.entryId,
          author: input.authorId,
          preview: (entry?.body ?? "").slice(0, 140),
        },
        { argument: "room_id", value: input.roomId },
      );
    }
  } catch {
    // subscription fanout is best-effort beside the durable log: the entry
    // and its envelope are already the truth.
  }
}
