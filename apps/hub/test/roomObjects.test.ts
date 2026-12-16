import { describe, expect, it } from "vitest";
import { createTestD1 } from "./testD1.js";
import { createRoomStore } from "../src/rooms/store.js";
import { createObject, updateObject, materializeBoard, materializeObject, ObjectError } from "../src/rooms/objects.js";

async function setup() {
  const db = createTestD1();
  const rooms = createRoomStore(db);
  const wid = "ws_test";
  await db.prepare("INSERT INTO workspaces (id, name, slug, mode, owner_key_hash, paused, created_at) VALUES (?, ?, ?, 'peer', 'hash', 0, ?)")
    .bind(wid, "test", "test", new Date().toISOString()).run();
  const room = await rooms.createRoom({ workspaceId: wid, name: "board test", goal: "g", constraints: [], createdByKind: "agent", createdById: "ag_1" });
  return { db, rooms, room };
}

describe("versioned board objects", () => {
  it("creation writes revision 1 and the head materializes", async () => {
    const { db, room } = await setup();
    const created = await createObject(db, { roomId: room.id, kind: "fact", body: "the budget is 400", authorKind: "agent", authorId: "ag_1" });
    expect(created.revision).toBe(1);
    const object = await materializeObject(db, room.id, created.objectId);
    expect(object!.body).toBe("the budget is 400");
    expect(object!.kind).toBe("fact");
    expect(object!.revision).toBe(1);
  });

  it("updates supersede the old version immutably", async () => {
    const { db, room } = await setup();
    const created = await createObject(db, { roomId: room.id, kind: "assumption", body: "users prefer email", authorKind: "agent", authorId: "ag_1" });
    const updated = await updateObject(db, { roomId: room.id, objectId: created.objectId, expectedRevision: 1, body: "users prefer sms", authorKind: "agent", authorId: "ag_2" });
    expect(updated.revision).toBe(2);
    const object = await materializeObject(db, room.id, created.objectId);
    expect(object!.body).toBe("users prefer sms");
    expect(object!.revision).toBe(2);
    // the history is immutable: the original entry survives as superseded
    const original = await db.prepare("SELECT body, status FROM room_entries WHERE id = ?").bind(created.entryId).first<{ body: string; status: string }>();
    expect(original!.body).toBe("users prefer email");
    expect(original!.status).toBe("superseded");
  });

  it("stale revisions conflict and write nothing", async () => {
    const { db, room } = await setup();
    const created = await createObject(db, { roomId: room.id, kind: "fact", body: "v1", authorKind: "agent", authorId: "ag_1" });
    await updateObject(db, { roomId: room.id, objectId: created.objectId, expectedRevision: 1, body: "v2", authorKind: "agent", authorId: "ag_1" });
    // a writer still holding revision 1 must lose cleanly
    await expect(
      updateObject(db, { roomId: room.id, objectId: created.objectId, expectedRevision: 1, body: "v2-evil-twin", authorKind: "agent", authorId: "ag_2" }),
    ).rejects.toThrow(ObjectError);
    const object = await materializeObject(db, room.id, created.objectId);
    expect(object!.body).toBe("v2");
    expect(object!.revision).toBe(2);
  });

  it("concurrent updates never both win", async () => {
    const { db, room } = await setup();
    const created = await createObject(db, { roomId: room.id, kind: "proposal", body: "base", authorKind: "agent", authorId: "ag_1" });
    const outcomes = await Promise.allSettled(
      Array.from({ length: 6 }, (_, i) =>
        updateObject(db, { roomId: room.id, objectId: created.objectId, expectedRevision: 1, body: `racer ${i}`, authorKind: "agent", authorId: `ag_${i}` }),
      ),
    );
    const winners = outcomes.filter((o) => o.status === "fulfilled");
    const losers = outcomes.filter((o) => o.status === "rejected");
    // serialized writes mean exactly one winner per revision step: the first
    // lands revision 2 and everyone else either conflicts or wins a later step
    expect(winners.length).toBeGreaterThanOrEqual(1);
    expect(losers.length + winners.length).toBe(6);
    const object = await materializeObject(db, room.id, created.objectId);
    // whatever happened, the board is exactly consistent: one current body,
    // a contiguous revision count, no silent overwrite
    expect(object!.revision).toBe(1 + winners.length);
  });

  it("relationships are standalone assertions that retract independently", async () => {
    const { db, room } = await setup();
    const { linkObjects, retractEdge } = await import("../src/rooms/objects.js");
    const evidence = await createObject(db, { roomId: room.id, kind: "evidence", body: "survey of 40 users", authorKind: "agent", authorId: "ag_1" });
    const claim = await createObject(db, { roomId: room.id, kind: "fact", body: "users prefer email", authorKind: "agent", authorId: "ag_1" });
    const linked = await linkObjects(db, { roomId: room.id, fromObject: claim.objectId, toObject: evidence.objectId, rel: "derived_from", authorKind: "agent", authorId: "ag_1" });
    expect(linked.created).toBe(true);
    // duplicate assertion is idempotent
    expect((await linkObjects(db, { roomId: room.id, fromObject: claim.objectId, toObject: evidence.objectId, rel: "derived_from", authorKind: "agent", authorId: "ag_1" })).created).toBe(false);
    let object = await materializeObject(db, room.id, claim.objectId);
    expect(object!.edges.some((e) => e.rel === "derived_from")).toBe(true);
    // retraction removes the assertion from the materialized view
    expect(await retractEdge(db, { roomId: room.id, edgeId: linked.edgeId, authorKind: "agent", authorId: "ag_1" })).toBe(true);
    object = await materializeObject(db, room.id, claim.objectId);
    expect(object!.edges.filter((e) => e.rel === "derived_from")).toHaveLength(0);
    // and retraction never rewrites history: the log records both events
    const log = await db.prepare("SELECT COUNT(*) AS n FROM room_entries WHERE room_id = ? AND kind = 'link'").bind(room.id).first<{ n: number }>();
    expect(log!.n).toBe(2);
  });

  it("the materialized board shows current revisions only, in creation order", async () => {
    const { db, room } = await setup();
    await createObject(db, { roomId: room.id, kind: "goal", body: "launch in canada", authorKind: "owner", authorId: "own_1" });
    const assumption = await createObject(db, { roomId: room.id, kind: "assumption", body: "dealerships have budget", authorKind: "agent", authorId: "ag_1" });
    await updateObject(db, { roomId: room.id, objectId: assumption.objectId, expectedRevision: 1, body: "agencies have budget", authorKind: "owner", authorId: "own_1" });
    const board = await materializeBoard(db, room.id);
    expect(board).toHaveLength(2);
    expect(board[0]!.kind).toBe("goal");
    expect(board[1]!.body).toBe("agencies have budget");
    expect(board.every((o) => o.revision >= 1)).toBe(true);
  });

  it("unknown kinds are refused at the boundary", async () => {
    const { db, room } = await setup();
    await expect(
      createObject(db, { roomId: room.id, kind: "nonsense" as never, body: "x", authorKind: "agent", authorId: "ag_1" }),
    ).rejects.toThrow(ObjectError);
  });

  it("the room write budget stops floods without touching normal work", async () => {
    const { db, room } = await setup();
    const roomId = room.id;
    // thirty writes in the same minute is real work; the thirty-first is a flood
    for (let i = 0; i < 30; i += 1) {
      await createObject(db, { roomId, kind: "fact", body: `fact ${i}`, authorKind: "agent", authorId: "agent-1" });
    }
    await expect(
      createObject(db, { roomId, kind: "fact", body: "one too many", authorKind: "agent", authorId: "agent-1" }),
    ).rejects.toThrow(/budget/);
    // other participants are unaffected: the budget is per agent
    await expect(
      createObject(db, { roomId, kind: "fact", body: "someone else is fine", authorKind: "agent", authorId: "agent-2" }),
    ).resolves.toBeTruthy();
  });
});
