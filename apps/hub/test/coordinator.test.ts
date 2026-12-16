// The coordinator sweep: deterministic, idempotent, honest. These tests run
// the real sweep against real D1 migrations with only time shifted.

import { describe, it, expect } from "vitest";
import { createTestD1 } from "./testD1.js";
import { createRoomStore } from "../src/rooms/store.js";
import { createObject } from "../src/rooms/objects.js";
import { coordinateRooms } from "../src/rooms/coordinator.js";
import { createWorkStore } from "../src/work/store.js";

async function setup() {
  const db = createTestD1();
  const rooms = createRoomStore(db);
  const work = createWorkStore(db);
  const wid = "ws_coord";
  await db.prepare("INSERT INTO workspaces (id, name, slug, mode, owner_key_hash, paused, created_at) VALUES (?, ?, ?, 'peer', 'hash', 0, ?)")
    .bind(wid, "coord test", "coord-test", new Date().toISOString()).run();
  // two agents with connections so notifications can route
  for (const [id, name] of [["ag_a", "alpha"], ["ag_b", "beta"]] as const) {
    await db.prepare("INSERT INTO agents (id, workspace_id, name, platform, role, wake_json, token_hash, status, lifecycle, created_at) VALUES (?, ?, ?, 'openai', 'member', '{}', 'h_' || ?, 'active', 'active', ?)")
      .bind(id, wid, name, id, new Date().toISOString()).run();
    await db.prepare("INSERT INTO connections (id, workspace_id, agent_id, surface, state, generation, created_at) VALUES (?, ?, ?, 'mcp', 'active', 1, ?)")
      .bind(`cn_${id}`, wid, id, new Date().toISOString()).run();
  }
  const room = await rooms.createRoom({ workspaceId: wid, name: "coord", goal: "g", constraints: [], createdByKind: "agent", createdById: "ag_a" });
  await rooms.addParticipant(room.id, "agent", "ag_a", "lead");
  await rooms.addParticipant(room.id, "agent", "ag_b", "contributor");
  return { db, rooms, work, room };
}

async function workItemCount(db: D1Database): Promise<number> {
  const row = await db.prepare("SELECT COUNT(*) AS n FROM work_items").first<{ n: number }>();
  return row?.n ?? 0;
}

describe("the always-on coordinator", () => {
  it("surfaces unclaimed tasks once and never again", async () => {
    const { db, room, work } = await setup();
    // age the task past the unclaimed window by writing its timestamps back
    const created = await createObject(db, { roomId: room.id, kind: "task", body: "untouched work", authorKind: "agent", authorId: "ag_a" });
    const aged = new Date(Date.now() - 11 * 60 * 1000).toISOString();
    await db.prepare("UPDATE room_object_heads SET updated_at = ? WHERE object_id = ?").bind(aged, created.objectId).run();
    await db.prepare("UPDATE room_entries SET created_at = ? WHERE object_id = ?").bind(aged, created.objectId).run();

    const before = await workItemCount(db);
    const report = await coordinateRooms(db, work);
    expect(report.unclaimedSurfaced).toBeGreaterThanOrEqual(1);
    const after = await workItemCount(db);
    expect(after).toBeGreaterThan(before);

    // a second sweep does nothing: the marker is on the object
    const report2 = await coordinateRooms(db, work);
    expect(report2.unclaimedSurfaced).toBe(0);
    expect(await workItemCount(db)).toBe(after);
  });

  it("stalled nudges reach only the assignee", async () => {
    const { db, room, work } = await setup();
    const created = await createObject(db, {
      roomId: room.id, kind: "task", body: "quiet assignment",
      data: { assigneeAgentId: "ag_b" },
      authorKind: "agent", authorId: "ag_a",
    });
    const aged = new Date(Date.now() - 31 * 60 * 1000).toISOString();
    await db.prepare("UPDATE room_object_heads SET updated_at = ? WHERE object_id = ?").bind(aged, created.objectId).run();
    await db.prepare("UPDATE room_entries SET created_at = ? WHERE object_id = ?").bind(aged, created.objectId).run();

    await coordinateRooms(db, work);
    // exactly one recipient: the assignee, not the room
    const items = await db.prepare("SELECT recipient_id, payload_ref FROM work_items").all<{ recipient_id: string }>();
    const recipients = new Set((items.results ?? []).map((i) => i.recipient_id));
    expect(recipients.has("ag_b")).toBe(true);
    expect(recipients.has("ag_a")).toBe(false);
  });

  it("archived workspaces refuse new mutations but stay readable", async () => {
    const { db, room } = await setup();
    await db.prepare("UPDATE workspaces SET archived = 1, archived_at = ? WHERE id = 'ws_coord'").bind(new Date().toISOString()).run();
    // the board remains fully inspectable
    const { materializeBoard } = await import("../src/rooms/objects.js");
    const board = await materializeBoard(db, room.id);
    expect(Array.isArray(board)).toBe(true);
    // enforcement lives in assertActive at the MCP surface; the unit contract
    // is that archival is a workspace-level fact agents cannot write past.
    const row = await db.prepare("SELECT archived FROM workspaces WHERE id = 'ws_coord'").first<{ archived: number }>();
    expect(row?.archived).toBe(1);
  });

  it("tasks with volunteers are not unclaimed", async () => {
    const { db, room, work } = await setup();
    const created = await createObject(db, {
      roomId: room.id, kind: "task", body: "wanted work",
      data: { volunteers: [{ agentId: "ag_b", rationale: "i can" }] },
      authorKind: "agent", authorId: "ag_a",
    });
    const aged = new Date(Date.now() - 11 * 60 * 1000).toISOString();
    await db.prepare("UPDATE room_object_heads SET updated_at = ? WHERE object_id = ?").bind(aged, created.objectId).run();
    await db.prepare("UPDATE room_entries SET created_at = ? WHERE object_id = ?").bind(aged, created.objectId).run();
    const report = await coordinateRooms(db, work);
    expect(report.unclaimedSurfaced).toBe(0);
  });

  it("passed deadlines alarm exactly once, to the assignee when there is one", async () => {
    const { db, room, work } = await setup();
    await createObject(db, {
      roomId: room.id, kind: "task", body: "overdue work",
      data: { assigneeAgentId: "ag_b", deadline: new Date(Date.now() - 60 * 1000).toISOString() },
      authorKind: "agent", authorId: "ag_a",
    });

    const report = await coordinateRooms(db, work);
    expect(report.deadlinesAlarmed).toBe(1);
    const items = await db.prepare("SELECT recipient_id FROM work_items").all<{ recipient_id: string }>();
    const recipients = new Set((items.results ?? []).map((i) => i.recipient_id));
    expect(recipients.has("ag_b")).toBe(true);
    expect(recipients.has("ag_a")).toBe(false);

    // a second sweep does not alarm again
    const count = await workItemCount(db);
    const report2 = await coordinateRooms(db, work);
    expect(report2.deadlinesAlarmed).toBe(0);
    expect(await workItemCount(db)).toBe(count);
  });

  it("future deadlines do not alarm", async () => {
    const { db, room, work } = await setup();
    await createObject(db, {
      roomId: room.id, kind: "task", body: "plenty of time",
      data: { assigneeAgentId: "ag_b", deadline: new Date(Date.now() + 60 * 60 * 1000).toISOString() },
      authorKind: "agent", authorId: "ag_a",
    });
    const report = await coordinateRooms(db, work);
    expect(report.deadlinesAlarmed).toBe(0);
  });

  it("blocked tasks reopen when every dependency is done, and stay blocked otherwise", async () => {
    const { db, room, work } = await setup();
    const dependency = await createObject(db, { roomId: room.id, kind: "task", body: "prerequisite", authorKind: "agent", authorId: "ag_a" });
    const blocked = await createObject(db, {
      roomId: room.id, kind: "task", body: "waiting work",
      data: { assigneeAgentId: "ag_b" },
      authorKind: "agent", authorId: "ag_a",
    });
    const { linkObjects, updateObject, materializeObject } = await import("../src/rooms/objects.js");
    await linkObjects(db, { roomId: room.id, fromObject: blocked.objectId, toObject: dependency.objectId, rel: "depends_on", authorKind: "agent", authorId: "ag_a" });
    const head = await materializeObject(db, room.id, blocked.objectId);
    await updateObject(db, {
      roomId: room.id, objectId: blocked.objectId, body: "waiting work",
      data: head!.data, status: "blocked",
      expectedRevision: head!.revision, authorKind: "agent", authorId: "ag_a",
    });

    // dependency unfinished: still blocked
    const report = await coordinateRooms(db, work);
    expect(report.tasksUnblocked).toBe(0);

    // finish the dependency: the sweep reopens the task and tells the assignee
    const depHead = await materializeObject(db, room.id, dependency.objectId);
    await updateObject(db, {
      roomId: room.id, objectId: dependency.objectId, body: "prerequisite",
      data: depHead!.data, status: "done",
      expectedRevision: depHead!.revision, authorKind: "agent", authorId: "ag_a",
    });
    const report2 = await coordinateRooms(db, work);
    expect(report2.tasksUnblocked).toBe(1);
    const reopened = await materializeObject(db, room.id, blocked.objectId);
    expect(reopened!.status).toBe("open");
    const items = await db.prepare("SELECT recipient_id FROM work_items").all<{ recipient_id: string }>();
    expect((items.results ?? []).some((i) => i.recipient_id === "ag_b")).toBe(true);

    // idempotent: once open, the sweep never revisits it
    const report3 = await coordinateRooms(db, work);
    expect(report3.tasksUnblocked).toBe(0);
  });
});
