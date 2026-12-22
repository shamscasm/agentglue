// The room-entry reconciler: correctness under a watermark scan. The shape of
// the query is the whole point here: the original anti-join scanned the whole
// event_log once per minute and consumed the production daily row budget with
// zero users. These tests pin the behavior the watermark design must keep.

import { describe, it, expect } from "vitest";
import { createTestD1 } from "./testD1.js";
import { createRoomStore } from "../src/rooms/store.js";
import { reconcileRoomEntries, emitRoomEntryEvent } from "../src/events/log.js";

async function setup() {
  const db = createTestD1();
  const rooms = createRoomStore(db);
  const wid = "ws_recon";
  await db.prepare("INSERT INTO workspaces (id, name, slug, mode, owner_key_hash, paused, created_at) VALUES (?, ?, ?, 'peer', 'hash', 0, ?)")
    .bind(wid, "recon test", "recon-test", new Date().toISOString()).run();
  await db.prepare("INSERT INTO agents (id, workspace_id, name, platform, role, wake_json, token_hash, status, lifecycle, created_at) VALUES ('ag_a', ?, 'alpha', 'openai', 'member', '{}', 'h', 'active', 'active', ?)")
    .bind(wid, new Date().toISOString()).run();
  const room = await rooms.createRoom({ workspaceId: wid, name: "recon", goal: "g", constraints: [], createdByKind: "agent", createdById: "ag_a" });
  return { db, rooms, room, wid };
}

async function eventCount(db: D1Database, entryId: string): Promise<number> {
  const row = await db.prepare("SELECT COUNT(*) AS n FROM event_log WHERE idempotency_key = ?").bind(`room-entry:${entryId}`).first<{ n: number }>();
  return row?.n ?? 0;
}

let seqCounter = 100;
async function insertRawEntry(db: D1Database, roomId: string, id: string): Promise<void> {
  // an entry written straight to the table, simulating one whose inline
  // emission failed. this is exactly what the sweep exists to catch.
  seqCounter += 1;
  await db.prepare(
    `INSERT INTO room_entries (id, room_id, seq, kind, body, data_json, refs_json, author_kind, author_id, created_at)
     VALUES (?, ?, ?, 'note', 'orphaned', '{}', '[]', 'agent', 'ag_a', ?)`,
  ).bind(id, roomId, seqCounter, new Date().toISOString()).run();
}

describe("room entry reconciliation", () => {
  it("backfills entries whose inline emission failed, exactly once", async () => {
    const { db, room } = await setup();
    await insertRawEntry(db, room.id, "re_orphan");

    const first = await reconcileRoomEntries(db);
    expect(first).toBe(1);
    expect(await eventCount(db, "re_orphan")).toBe(1);

    const second = await reconcileRoomEntries(db);
    expect(second).toBe(0);
    expect(await eventCount(db, "re_orphan")).toBe(1);
  });

  it("does not duplicate entries that already have their event", async () => {
    const { db, room } = await setup();
    await insertRawEntry(db, room.id, "re_emitted");
    await emitRoomEntryEvent(db, { entryId: "re_emitted", roomId: room.id, kind: "note", authorKind: "agent", authorId: "ag_a" });
    expect(await eventCount(db, "re_emitted")).toBe(1);

    const swept = await reconcileRoomEntries(db);
    expect(swept).toBe(0);
    expect(await eventCount(db, "re_emitted")).toBe(1);
  });

  it("still catches entries the overlap window covers after the watermark advances", async () => {
    const { db, room } = await setup();
    // advance the watermark past an entry that arrives "late" behind it:
    // write one entry, sweep, then insert behind and confirm the overlap
    // re-scan still sees anything without an event.
    await insertRawEntry(db, room.id, "re_first");
    await reconcileRoomEntries(db);
    await insertRawEntry(db, room.id, "re_second");
    const swept = await reconcileRoomEntries(db);
    expect(swept).toBe(1);
    expect(await eventCount(db, "re_second")).toBe(1);
  });

  it("persists the watermark so restarts do not rescan history", async () => {
    const { db, room } = await setup();
    await insertRawEntry(db, room.id, "re_a");
    await reconcileRoomEntries(db);
    const state = await db.prepare("SELECT last_rowid FROM sweep_state WHERE name = 'room_entries'").first<{ last_rowid: number }>();
    expect(state?.last_rowid ?? 0).toBeGreaterThan(0);
  });
});
