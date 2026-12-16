import { describe, expect, it } from "vitest";
import { createTestD1 } from "./testD1.js";
import { createRoomStore } from "../src/rooms/store.js";

async function setup() {
  const db = createTestD1();
  const rooms = createRoomStore(db);
  // minimal workspace + agents, straight sql to avoid pulling the whole store
  const wid = "ws_test";
  await db.prepare("INSERT INTO workspaces (id, name, slug, mode, owner_key_hash, paused, created_at) VALUES (?, ?, ?, 'peer', 'hash', 0, ?)")
    .bind(wid, "test", "test", new Date().toISOString()).run();
  return { db, rooms, wid };
}

describe("room lifecycle", () => {
  it("creates a room with the creator as lead participant", async () => {
    const { rooms, wid } = await setup();
    const room = await rooms.createRoom({ workspaceId: wid, name: "Launch plan", goal: "Ship the launch", constraints: ["no fridays"], createdByKind: "agent", createdById: "ag_1" });
    expect(room.id).toMatch(/^room_/);
    expect(room.seq).toBe(0);
    expect(room.revision).toBe(1);
    const participants = await rooms.listParticipants(room.id);
    expect(participants).toHaveLength(1);
    expect(participants[0]!.role).toBe("lead");
    expect(participants[0]!.participant_id).toBe("ag_1");
  });

  it("entries allocate gapless unique sequence numbers under concurrency", async () => {
    const { rooms, wid } = await setup();
    const room = await rooms.createRoom({ workspaceId: wid, name: "race", goal: "g", constraints: [], createdByKind: "agent", createdById: "ag_1" });
    const posted = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        rooms.postEntry({ roomId: room.id, kind: "note", body: `note ${i}`, authorKind: "agent", authorId: "ag_1" }),
      ),
    );
    const seqs = posted.map((e) => e.seq).sort((a, b) => a - b);
    expect(seqs).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    const after = await rooms.getRoom(room.id);
    expect(after!.seq).toBe(20);
  });

  it("incremental retrieval returns only what is new", async () => {
    const { rooms, wid } = await setup();
    const room = await rooms.createRoom({ workspaceId: wid, name: "incr", goal: "g", constraints: [], createdByKind: "agent", createdById: "ag_1" });
    for (let i = 0; i < 5; i += 1) {
      await rooms.postEntry({ roomId: room.id, kind: "fact", body: `fact ${i}`, authorKind: "agent", authorId: "ag_1" });
    }
    const since3 = await rooms.listEntries(room.id, { sinceSeq: 3 });
    expect(since3).toHaveLength(2);
    expect(since3[0]!.seq).toBe(4);
    const kinds = await rooms.listEntries(room.id, { kinds: ["decision"] });
    expect(kinds).toHaveLength(0);
  });

  it("superseding retires the replaced entry and never rewrites decided history", async () => {
    const { rooms, wid } = await setup();
    const room = await rooms.createRoom({ workspaceId: wid, name: "sup", goal: "g", constraints: [], createdByKind: "agent", createdById: "ag_1" });
    const original = await rooms.postEntry({ roomId: room.id, kind: "fact", body: "the budget is 400", authorKind: "agent", authorId: "ag_1" });
    const correction = await rooms.postEntry({ roomId: room.id, kind: "fact", body: "the budget is 500", authorKind: "agent", authorId: "ag_2", supersedesEntryId: original.id });
    expect(correction.seq).toBe(original.seq + 1);
    const retired = await rooms.getEntry(original.id);
    expect(retired!.status).toBe("superseded");
    // the original text is immutable: correction lives in the new entry only
    expect(retired!.body).toBe("the budget is 400");
  });

  it("optimistic concurrency: a stale revision cannot transition the room", async () => {
    const { rooms, wid } = await setup();
    const room = await rooms.createRoom({ workspaceId: wid, name: "occ", goal: "g", constraints: [], createdByKind: "agent", createdById: "ag_1" });
    const first = await rooms.transitionRoom(room.id, 1, { status: "paused" });
    expect(first).not.toBeNull();
    expect(first!.revision).toBe(2);
    // a concurrent writer still holding revision 1 loses the race cleanly
    const stale = await rooms.transitionRoom(room.id, 1, { status: "completed" });
    expect(stale).toBeNull();
    const current = await rooms.getRoom(room.id);
    expect(current!.status).toBe("paused");
    expect(current!.revision).toBe(2);
  });

  it("participants join with roles and duplicates are idempotent", async () => {
    const { rooms, wid } = await setup();
    const room = await rooms.createRoom({ workspaceId: wid, name: "roles", goal: "g", constraints: [], createdByKind: "agent", createdById: "ag_1" });
    await rooms.addParticipant(room.id, "agent", "ag_2", "reviewer");
    await rooms.addParticipant(room.id, "agent", "ag_2", "reviewer");
    await rooms.addParticipant(room.id, "owner", "own_1", "contributor");
    const participants = await rooms.listParticipants(room.id);
    expect(participants).toHaveLength(3);
    const reviewer = await rooms.getParticipant(room.id, "agent", "ag_2");
    expect(reviewer!.role).toBe("reviewer");
    await rooms.removeParticipant(room.id, "agent", "ag_2");
    expect(await rooms.getParticipant(room.id, "agent", "ag_2")).toBeNull();
  });
});
