import { describe, expect, it } from "vitest";
import { createD1Store } from "../src/store/d1Store.js";
import { createHubHooks } from "../src/lib/hooks.js";
import { createConnectionStore } from "../src/connections/store.js";
import { createWorkStore } from "../src/work/store.js";
import type { Env } from "../src/env.js";
import { createTestD1 } from "./testD1.js";

// Recipient records for directed messages: the bridge receives messages
// through the same durable queue as assignments, keyed so retries and
// double fanout never duplicate.

async function setup() {
  const db = createTestD1();
  const connections = createConnectionStore(db);
  const work = createWorkStore(db);
  let store!: ReturnType<typeof createD1Store>;
  const hooks = createHubHooks(() => store, {} as Env, { workStore: work, connections });
  store = createD1Store(db, hooks);
  const { workspace } = await store.createWorkspace({ name: "notices", mode: "peer" });
  const { agent: sender } = await store.createAgent(workspace.id, { name: "sender", platform: "openai" });
  const { agent: receiver } = await store.createAgent(workspace.id, { name: "receiver", platform: "bridge" });
  await connections.backfillLegacyConnections(workspace.id);
  return { db, store, work, workspace, sender, receiver };
}

describe("message notice production", () => {
  it("a directed message creates exactly one work item for its recipient", async () => {
    const { db, store, workspace, sender, receiver } = await setup();
    const thread = await store.createThread({ workspaceId: workspace.id, subject: "direct", createdBy: sender.id });
    await store.postMessage({
      workspaceId: workspace.id,
      threadId: thread.id,
      fromAgentId: sender.id,
      toAgentId: receiver.id,
      body: "can you check the deploy?",
      format: "markdown",
      hop: 0,
    });

    const rows = await db
      .prepare("SELECT * FROM work_items WHERE recipient_id = ? AND ref_kind = 'message'")
      .bind(receiver.id)
      .all<{ ref_id: string; thread_id: string; dedupe_key: string; state: string }>();
    expect(rows.results).toHaveLength(1);
    expect(rows.results[0]!.thread_id).toBe(thread.id);
    expect(rows.results[0]!.state).toBe("outstanding");
    // the sender never receives a notice about their own message
    const senderRows = await db.prepare("SELECT * FROM work_items WHERE recipient_id = ? AND ref_kind = 'message'").bind(sender.id).all();
    expect(senderRows.results).toHaveLength(0);
  });

  it("an owner reply delivered as a message produces the recipient record", async () => {
    const { db, store, workspace, receiver } = await setup();
    const question = await store.createQuestion({
      workspaceId: workspace.id,
      agentId: receiver.id,
      question: "proceed with the migration?",
    });
    await store.answerQuestion(question.id, "yes, proceed", "asker");

    const rows = await db
      .prepare("SELECT * FROM work_items WHERE recipient_id = ? AND ref_kind = 'message'")
      .bind(receiver.id)
      .all();
    expect(rows.results).toHaveLength(1);
  });

  it("duplicate fanout never duplicates the notice", async () => {
    const { db, store, workspace, sender, receiver } = await setup();
    const thread = await store.createThread({ workspaceId: workspace.id, subject: "direct", createdBy: sender.id });
    const input = {
      workspaceId: workspace.id,
      threadId: thread.id,
      fromAgentId: sender.id,
      toAgentId: receiver.id,
      body: "same message",
      format: "markdown" as const,
      hop: 0,
    };
    const msg = await store.postMessage(input);
    // simulate a retried fanout against the same source message
    const { enqueueNotice } = await import("../src/work/commands.js");
    const connections = createConnectionStore(db);
    await enqueueNotice(createWorkStore(db), connections, {
      workspaceId: workspace.id,
      recipientId: receiver.id,
      originId: sender.id,
      threadId: thread.id,
      refKind: "message",
      refId: msg.id,
    });
    const rows = await db.prepare("SELECT * FROM work_items WHERE recipient_id = ? AND ref_kind = 'message'").bind(receiver.id).all();
    expect(rows.results).toHaveLength(1);
  });
});

describe("route generation and revocation", () => {
  it("routeWorkItem reads generation from storage and never routes revoked connections", async () => {
    const { db, workspace, receiver } = await setup();
    const { routeWorkItem } = await import("../src/delivery/selectRoute.js");
    const work = createWorkStore(db);
    const connections = createConnectionStore(db);
    const rows = await connections.listByAgent(receiver.id);
    const conn = rows[0]!;
    expect(conn.generation).toBe(1);

    // seed a work item to route
    await db.prepare(
      `INSERT INTO work_items (id, workspace_id, recipient_id, connection_id, origin_id, origin_connection_id, thread_id, ref_kind, ref_id, event_kind, payload_ref, dedupe_key, state, created_at, expires_at)
       VALUES ('wi_route', ?, ?, ?, NULL, NULL, NULL, 'task.assigned', 'task_x', 'work.available', NULL, 'dedupe:route', 'outstanding', ?, NULL)`,
    ).bind(workspace.id, receiver.id, conn.id, new Date().toISOString()).run();

    const frames: Array<{ generation: number }> = [];
    const env = {
      DB: db,
      WORKSPACE_FEED: {
        idFromName: (name: string) => name,
        get: () => ({
          fetch: async (_url: string, init: { body: string }) => {
            const raw = JSON.parse(init.body).frame;
            frames.push(typeof raw === "string" ? JSON.parse(raw) : raw);
            return Response.json({ delivered: 1 });
          },
        }),
      },
    } as unknown as Env;

    const route = await routeWorkItem(env, work, { workspaceId: workspace.id, itemId: "wi_route", connectionId: conn.id, expiresAt: null });
    expect(route).toBe("agent_socket");
    expect(frames).toHaveLength(1);
    // generation comes from the connection row, never a hardcoded constant
    expect(frames[0]).toMatchObject({ generation: 1 });

    // revoke the connection: the same work item must never be pushed again
    await db.prepare("UPDATE connections SET state = 'revoked', revoked_at = ? WHERE id = ?").bind(new Date().toISOString(), conn.id).run();
    frames.length = 0;
    const afterRevoke = await routeWorkItem(env, work, { workspaceId: workspace.id, itemId: "wi_route", connectionId: conn.id, expiresAt: null });
    expect(afterRevoke).toBe("poll");
    expect(frames).toHaveLength(0);
  });

  it("disconnected agents receive no push even with a live connection row", async () => {
    const { db, workspace, receiver } = await setup();
    const { routeWorkItem } = await import("../src/delivery/selectRoute.js");
    const work = createWorkStore(db);
    const connections = createConnectionStore(db);
    const conn = (await connections.listByAgent(receiver.id))[0]!;

    await db.prepare(
      `INSERT INTO work_items (id, workspace_id, recipient_id, connection_id, origin_id, origin_connection_id, thread_id, ref_kind, ref_id, event_kind, payload_ref, dedupe_key, state, created_at, expires_at)
       VALUES ('wi_disc', ?, ?, ?, NULL, NULL, NULL, 'task.assigned', 'task_y', 'work.available', NULL, 'dedupe:disc', 'outstanding', ?, NULL)`,
    ).bind(workspace.id, receiver.id, conn.id, new Date().toISOString()).run();
    await db.prepare("UPDATE agents SET lifecycle = 'disconnected' WHERE id = ?").bind(receiver.id).run();

    const frames: unknown[] = [];
    const env = {
      DB: db,
      WORKSPACE_FEED: {
        idFromName: (name: string) => name,
        get: () => ({
          fetch: async (_url: string, init: { body: string }) => {
            frames.push(JSON.parse(init.body).frame);
            return Response.json({ delivered: 1 });
          },
        }),
      },
    } as unknown as Env;
    const route = await routeWorkItem(env, work, { workspaceId: workspace.id, itemId: "wi_disc", connectionId: conn.id, expiresAt: null });
    expect(route).toBe("poll");
    expect(frames).toHaveLength(0);
  });
});
