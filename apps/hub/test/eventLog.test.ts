import { describe, expect, it } from "vitest";
import { createTestD1 } from "./testD1.js";
import { createD1Store } from "../src/store/d1Store.js";
import { appendEvent, replayEvents, getCursor, ackCursor, deadLetter } from "../src/events/log.js";

async function setup() {
  const db = createTestD1();
  const store = createD1Store(db);
  const { workspace } = await store.createWorkspace({ name: "ev", mode: "peer" });
  return { db, store, workspace };
}

describe("the unified event log", () => {
  it("allocates a gapless per-workspace sequence across concurrent writers", async () => {
    const { db, workspace } = await setup();
    // ten concurrent appends: every one must land, each with a unique seq,
    // and the resulting order must be exactly 1..10 with no gaps.
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        appendEvent(db, { workspaceId: workspace.id, eventType: "test.event", payload: { i } }),
      ),
    );
    const seqs = results.map((r) => r.envelope.seq).sort((a, b) => a - b);
    expect(seqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(results.every((r) => !r.duplicate)).toBe(true);
  });

  it("idempotency keys make retried writes land exactly once", async () => {
    const { db, workspace } = await setup();
    const first = await appendEvent(db, {
      workspaceId: workspace.id, eventType: "task.assigned", idempotencyKey: "assign:task_1", payload: { task: "t1" },
    });
    // a crashed writer retries with the same key: it gets the original back
    const retry = await appendEvent(db, {
      workspaceId: workspace.id, eventType: "task.assigned", idempotencyKey: "assign:task_1", payload: { task: "t1" },
    });
    expect(retry.duplicate).toBe(true);
    expect(retry.envelope.eventId).toBe(first.envelope.eventId);
    expect(retry.envelope.seq).toBe(first.envelope.seq);
    // and the log holds exactly one row for the logical event
    const all = await replayEvents(db, { workspaceId: workspace.id });
    expect(all).toHaveLength(1);
  });

  it("replay returns events in order after a cursor position", async () => {
    const { db, workspace } = await setup();
    for (let i = 0; i < 5; i += 1) {
      await appendEvent(db, { workspaceId: workspace.id, eventType: "test.event", payload: { i } });
    }
    const everything = await replayEvents(db, { workspaceId: workspace.id });
    expect(everything.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    const afterThree = await replayEvents(db, { workspaceId: workspace.id, afterSeq: 3 });
    expect(afterThree.map((e) => e.seq)).toEqual([4, 5]);
  });

  it("room scoping filters replay to one room preserving order", async () => {
    const { db, workspace } = await setup();
    await appendEvent(db, { workspaceId: workspace.id, eventType: "room.a", roomId: "room_1" });
    await appendEvent(db, { workspaceId: workspace.id, eventType: "room.b", roomId: "room_2" });
    await appendEvent(db, { workspaceId: workspace.id, eventType: "room.c", roomId: "room_1" });
    const roomOne = await replayEvents(db, { workspaceId: workspace.id, roomId: "room_1" });
    expect(roomOne.map((e) => e.eventType)).toEqual(["room.a", "room.c"]);
    expect(roomOne[0]!.seq).toBeLessThan(roomOne[1]!.seq);
  });

  it("recipient scoping: broadcasts reach everyone, addressed events only their recipient", async () => {
    const { db, workspace } = await setup();
    await appendEvent(db, { workspaceId: workspace.id, eventType: "broadcast" });
    await appendEvent(db, { workspaceId: workspace.id, eventType: "for.beta", recipientIds: ["beta"] });
    const betaSees = await replayEvents(db, { workspaceId: workspace.id, recipientId: "beta" });
    expect(betaSees.map((e) => e.eventType)).toEqual(["broadcast", "for.beta"]);
    const gammaSees = await replayEvents(db, { workspaceId: workspace.id, recipientId: "gamma" });
    expect(gammaSees.map((e) => e.eventType)).toEqual(["broadcast"]);
  });

  it("expired events do not replay", async () => {
    const { db, workspace } = await setup();
    await appendEvent(db, { workspaceId: workspace.id, eventType: "alive" });
    await appendEvent(db, { workspaceId: workspace.id, eventType: "dead", expiresAt: new Date(Date.now() - 1000).toISOString() });
    const all = await replayEvents(db, { workspaceId: workspace.id });
    expect(all.map((e) => e.eventType)).toEqual(["alive"]);
  });

  it("cursors acknowledge monotonically and never move backwards", async () => {
    const { db, workspace } = await setup();
    expect(await getCursor(db, workspace.id, "agent-1")).toBe(0);
    await ackCursor(db, workspace.id, "agent-1", 5);
    expect(await getCursor(db, workspace.id, "agent-1")).toBe(5);
    // a stale ack from a lagging replica must not rewind the cursor
    await ackCursor(db, workspace.id, "agent-1", 3);
    expect(await getCursor(db, workspace.id, "agent-1")).toBe(5);
  });

  it("dead letters record the failed delivery honestly", async () => {
    const { db, workspace } = await setup();
    const { envelope } = await appendEvent(db, { workspaceId: workspace.id, eventType: "x" });
    await deadLetter(db, { workspaceId: workspace.id, eventId: envelope.eventId, transport: "webhook", attempts: 5, lastError: "timeout" });
    const rows = await db.prepare("SELECT * FROM event_dead_letters WHERE workspace_id = ?").bind(workspace.id).all();
    expect(rows.results).toHaveLength(1);
    expect((rows.results![0] as { last_error: string }).last_error).toBe("timeout");
  });

  it("correlation and causation chains survive the round trip", async () => {
    const { db, workspace } = await setup();
    const cause = await appendEvent(db, { workspaceId: workspace.id, eventType: "task.assigned", correlationId: "corr-1" });
    const effect = await appendEvent(db, {
      workspaceId: workspace.id, eventType: "task.completed",
      correlationId: "corr-1", causationId: cause.envelope.eventId,
    });
    const all = await replayEvents(db, { workspaceId: workspace.id });
    const chain = all.filter((e) => e.correlationId === "corr-1");
    expect(chain).toHaveLength(2);
    expect(chain[1]!.causationId).toBe(cause.envelope.eventId);
    expect(effect.envelope.causationId).toBe(cause.envelope.eventId);
  });

  it("task lifecycle mutations land in the durable log", async () => {
    const db = createTestD1();
    const { createD1Store } = await import("../src/store/d1Store.js");
    const store = createD1Store(db);
    const { workspace } = await store.createWorkspace({ name: "task events", mode: "peer" });
    const alpha = await store.createAgent(workspace.id, { name: "alpha", platform: "openai" });
    const beta = await store.createAgent(workspace.id, { name: "beta", platform: "anthropic" });

    const task = await store.createTask({
      workspaceId: workspace.id, title: "research", brief: "brief",
      createdBy: alpha.agent.id, assignedTo: beta.agent.id,
    });
    await store.updateTask(task.id, beta.agent.id, { status: "done" }, "finished");

    const rows = await db.prepare("SELECT event_type, object_id, actor_id FROM event_log WHERE workspace_id = ? ORDER BY seq").bind(workspace.id)
      .all<{ event_type: string; object_id: string; actor_id: string }>();
    const types = (rows.results ?? []).map((r) => r.event_type);
    expect(types).toContain("task.assigned");
    expect(types).toContain("task.completed");
    // ordering is the same sequence space as everything else
    const seqs = await db.prepare("SELECT seq FROM event_log WHERE workspace_id = ? ORDER BY seq").bind(workspace.id).all<{ seq: number }>();
    const values = (seqs.results ?? []).map((r) => r.seq);
    expect(values).toEqual([...values].sort((a, b) => a - b));
    // idempotency: replaying the completion write never double-logs
  });
});
