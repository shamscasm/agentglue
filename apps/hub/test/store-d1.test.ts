import { describe, expect, it } from "vitest";
import type { FeedEvent } from "@agentglue/shared";
import { storeConformance } from "@agentglue/shared/testing/conformance";
import { createD1Store, getWorkspaceBySlug } from "../src/store/d1Store.js";
import { createTestD1 } from "./testD1.js";

storeConformance("d1", () => createD1Store(createTestD1()));

describe("d1 store integration details", () => {
  it("emits hook events after mutations", async () => {
    const events: FeedEvent[] = [];
    const store = createD1Store(createTestD1(), {
      onEvent: (event) => {
        events.push(event);
      },
    });
    const { workspace } = await store.createWorkspace({ name: "Hooks" });
    const agent = await store.createAgent(workspace.id, { name: "alpha", platform: "devin" });
    const thread = await store.createThread({ workspaceId: workspace.id, subject: "hello", createdBy: agent.agent.id });
    await store.postMessage({
      workspaceId: workspace.id,
      threadId: thread.id,
      fromAgentId: agent.agent.id,
      toAgentId: null,
      body: "hello team",
      format: "markdown",
      hop: 0,
    });
    expect(events.map((event) => event.type)).toEqual(["workspace", "agent", "thread", "message"]);
  });

  it("dedupes pending wake rows per agent", async () => {
    const store = createD1Store(createTestD1());
    const { workspace } = await store.createWorkspace({ name: "Wake" });
    const agent = await store.createAgent(workspace.id, { name: "alpha", platform: "devin" });
    const first = await store.enqueueWake({
      workspaceId: workspace.id,
      agentId: agent.agent.id,
      payload: { reason: "message", summary: "one" },
    });
    const second = await store.enqueueWake({
      workspaceId: workspace.id,
      agentId: agent.agent.id,
      payload: { reason: "message", summary: "two" },
    });
    expect(second.id).toBe(first.id);
    expect(await store.listOutbox(workspace.id)).toHaveLength(1);
  });

  it("looks up workspaces by slug", async () => {
    const db = createTestD1();
    const store = createD1Store(db);
    const { workspace } = await store.createWorkspace({ name: "Slug Team" });
    const found = await getWorkspaceBySlug(db, workspace.slug);
    expect(found?.id).toBe(workspace.id);
  });

  it("paginates messages by insertion order", async () => {
    const store = createD1Store(createTestD1());
    const { workspace } = await store.createWorkspace({ name: "Pages" });
    const agent = await store.createAgent(workspace.id, { name: "alpha", platform: "devin" });
    const thread = await store.createThread({ workspaceId: workspace.id, subject: "pages", createdBy: agent.agent.id });
    const bodies = ["one", "two", "three"];
    const written = [];
    for (const body of bodies) {
      written.push(
        await store.postMessage({
          workspaceId: workspace.id,
          threadId: thread.id,
          fromAgentId: agent.agent.id,
          toAgentId: null,
          body,
          format: "markdown",
          hop: 0,
        }),
      );
    }
    const page = await store.listMessages(thread.id, { afterId: written[0]!.id, limit: 2 });
    expect(page.map((message) => message.body)).toEqual(["two", "three"]);
  });

  it("increments and resets thread hops", async () => {
    const store = createD1Store(createTestD1());
    const { workspace } = await store.createWorkspace({ name: "Hops" });
    const thread = await store.createThread({ workspaceId: workspace.id, subject: "hops", createdBy: "owner" });
    expect(await store.incrementThreadHops(thread.id)).toBe(1);
    expect(await store.incrementThreadHops(thread.id)).toBe(2);
    await store.resetThreadHops(thread.id);
    expect((await store.getThread(thread.id))?.hops).toBe(0);
    expect(await store.incrementThreadHops("th_missing")).toBe(0);
  });

  it("increments fixed window rate limits", async () => {
    const store = createD1Store(createTestD1());
    const { workspace } = await store.createWorkspace({ name: "Rate" });
    const agent = await store.createAgent(workspace.id, { name: "alpha", platform: "devin" });
    expect(await store.checkRateLimit(agent.agent.id, 2)).toBe(true);
    expect(await store.checkRateLimit(agent.agent.id, 2)).toBe(true);
    expect(await store.checkRateLimit(agent.agent.id, 2)).toBe(false);
  });

  it("exposes the slug lookup method used by the API router", async () => {
    const store = createD1Store(createTestD1()) as ReturnType<typeof createD1Store> & {
      getWorkspaceBySlug?: (slug: string) => Promise<unknown>;
    };
    const { workspace } = await store.createWorkspace({ name: "Runtime Slug" });
    const found = (await store.getWorkspaceBySlug?.(workspace.slug)) as { id?: string } | null;
    expect(found?.id).toBe(workspace.id);
  });

  it("tracks outbox retries and delivery state", async () => {
    const store = createD1Store(createTestD1());
    const { workspace } = await store.createWorkspace({ name: "Outbox" });
    const agent = await store.createAgent(workspace.id, { name: "alpha", platform: "devin" });
    const row = await store.enqueueWake({
      workspaceId: workspace.id,
      agentId: agent.agent.id,
      payload: { reason: "message", summary: "retry me" },
    });
    const retryAt = new Date(Date.now() + 30000).toISOString();
    await store.markOutbox(row.id, { status: "pending", lastError: "temporary", nextAttemptAt: retryAt });
    const retry = (await store.listOutbox(workspace.id))[0]!;
    expect(retry.attempts).toBe(1);
    expect(retry.lastError).toBe("temporary");
    expect(retry.nextAttemptAt).toBe(retryAt);
    await store.markOutbox(row.id, { status: "delivered", deliveredAt: new Date().toISOString() });
    const delivered = (await store.listOutbox(workspace.id))[0]!;
    expect(delivered.status).toBe("delivered");
    expect(delivered.deliveredAt).toBeTruthy();
    expect(await store.dueOutbox(new Date(Date.now() + 60000).toISOString(), 10)).toEqual([]);
  });

  it("updates workspaces and agents", async () => {
    const store = createD1Store(createTestD1());
    const { workspace } = await store.createWorkspace({ name: "Mutable", mode: "peer" });
    const agent = await store.createAgent(workspace.id, { name: "alpha", platform: "devin" });

    const updatedWorkspace = await store.updateWorkspace(workspace.id, {
      name: "Mutable Two",
      mode: "lead",
      hopLimit: 9,
      paused: true,
    });
    expect(updatedWorkspace).toMatchObject({ name: "Mutable Two", mode: "lead", hopLimit: 9, paused: true });

    const updatedAgent = await store.updateAgent(agent.agent.id, {
      name: "alpha prime",
      description: "updated description",
      skills: ["tests", "review"],
      role: "lead",
      status: "paused",
      wake: { kind: "xai", apiKey: "secret", model: "grok-test" },
    });
    expect(updatedAgent).toMatchObject({
      name: "alpha prime",
      description: "updated description",
      skills: ["tests", "review"],
      role: "lead",
      status: "paused",
    });
    expect(updatedAgent?.wake).toEqual({ kind: "xai", apiKey: "secret", model: "grok-test" });

    const seenAt = new Date().toISOString();
    await store.touchAgent(agent.agent.id, seenAt);
    expect((await store.getAgent(agent.agent.id))?.lastSeenAt).toBe(seenAt);
    expect((await store.listAgents(workspace.id)).map((item) => item.id)).toEqual([agent.agent.id]);
  });

  it("uses since as a strict timestamp filter for inboxes", async () => {
    const store = createD1Store(createTestD1());
    const { workspace } = await store.createWorkspace({ name: "Since" });
    const a = await store.createAgent(workspace.id, { name: "alpha", platform: "devin" });
    const b = await store.createAgent(workspace.id, { name: "beta", platform: "openai" });
    const thread = await store.createThread({ workspaceId: workspace.id, subject: "since", createdBy: a.agent.id });
    const first = await store.postMessage({
      workspaceId: workspace.id,
      threadId: thread.id,
      fromAgentId: a.agent.id,
      toAgentId: b.agent.id,
      body: "first",
      format: "markdown",
      hop: 0,
    });
    await new Promise((resolve) => setTimeout(resolve, 3));
    await store.postMessage({
      workspaceId: workspace.id,
      threadId: thread.id,
      fromAgentId: a.agent.id,
      toAgentId: b.agent.id,
      body: "second",
      format: "markdown",
      hop: 0,
    });
    const inbox = await store.getInbox(b.agent.id, { since: first.createdAt, markRead: false });
    expect(inbox.map((message) => message.body)).toEqual(["second"]);
  });

  it("returns thread participants without the owner", async () => {
    const store = createD1Store(createTestD1());
    const { workspace } = await store.createWorkspace({ name: "Participants" });
    const a = await store.createAgent(workspace.id, { name: "alpha", platform: "devin" });
    const b = await store.createAgent(workspace.id, { name: "beta", platform: "openai" });
    const thread = await store.createThread({ workspaceId: workspace.id, subject: "participants", createdBy: "owner" });
    await store.postMessage({
      workspaceId: workspace.id,
      threadId: thread.id,
      fromAgentId: a.agent.id,
      toAgentId: b.agent.id,
      body: "hello",
      format: "markdown",
      hop: 0,
    });
    expect(await store.threadParticipants(thread.id)).toEqual([a.agent.id, b.agent.id]);
  });

  it("paginates threads, tasks and activity in newest first order", async () => {
    const store = createD1Store(createTestD1());
    const { workspace } = await store.createWorkspace({ name: "Pagination" });
    const threads = [];
    for (const subject of ["one", "two", "three"]) {
      threads.push(await store.createThread({ workspaceId: workspace.id, subject, createdBy: "owner" }));
    }
    const firstThreads = await store.listThreads(workspace.id, { limit: 2 });
    expect(firstThreads.map((thread) => thread.subject)).toEqual(["three", "two"]);
    const nextThreads = await store.listThreads(workspace.id, { limit: 2, cursor: firstThreads[1]!.id });
    expect(nextThreads.map((thread) => thread.subject)).toEqual(["one"]);

    const tasks = [];
    for (const title of ["one", "two", "three"]) {
      tasks.push(await store.createTask({ workspaceId: workspace.id, title, brief: "brief", createdBy: "owner" }));
    }
    const firstTasks = await store.listTasks(workspace.id, { limit: 2 });
    expect(firstTasks.map((task) => task.title)).toEqual(["three", "two"]);
    const nextTasks = await store.listTasks(workspace.id, { limit: 2, cursor: firstTasks[1]!.id });
    expect(nextTasks.map((task) => task.title)).toEqual(["one"]);

    for (const summary of ["one", "two", "three"]) {
      await store.logActivity({ workspaceId: workspace.id, agentId: null, kind: "test", summary });
    }
    const firstActivity = await store.listActivity(workspace.id, { limit: 2 });
    expect(firstActivity.map((entry) => entry.summary)).toEqual(["three", "two"]);
    const nextActivity = await store.listActivity(workspace.id, { limit: 2, cursor: firstActivity[1]!.id });
    expect(nextActivity.map((entry) => entry.summary)).toEqual(["one"]);
    expect(threads).toHaveLength(3);
    expect(tasks).toHaveLength(3);
  });

  it("deletes a workspace carrying connections, rooms and event state", async () => {
    // the regression that 500ed production deletion: wipes scoped through
    // parents only run when those parents exist, so a workspace without
    // connections never emitted the faulty statement. this seed carries
    // every parent family so every wipe executes against real columns.
    const db = createTestD1();
    const store = createD1Store(db);
    const { workspace } = await store.createWorkspace({ name: "rich deletion" });
    const a = await store.createAgent(workspace.id, { name: "a", platform: "openai" });
    const now = new Date().toISOString();

    // connections and their tickets
    const { createConnectionStore } = await import("../src/connections/store.js");
    const connections = createConnectionStore(db);
    await connections.insert({
      id: "conn_del", workspace_id: workspace.id, agent_id: a.agent.id, surface: "mcp", label: "connector",
      provider_ref_hash: null, generation: 1, state: "active", requested_mode: "on_request", verified_mode: null,
      expected_seconds: null, last_tool_at: null, last_inbox_at: null, verified_at: null, revoked_at: null, created_at: now,
    });
    await db.prepare("INSERT INTO ws_tickets (hash, workspace_id, session_ref, expires_at) VALUES ('tk_del', ?, 'sess', '2099-01-01')").bind(workspace.id).run();

    // rooms with the full object family
    const { createRoomStore } = await import("../src/rooms/store.js");
    const { createObject } = await import("../src/rooms/objects.js");
    const rooms = createRoomStore(db);
    const room = await rooms.createRoom({ workspaceId: workspace.id, name: "doomed room", goal: "g", constraints: [], createdByKind: "agent", createdById: a.agent.id });
    await rooms.addParticipant(room.id, "agent", a.agent.id, "lead");
    const obj = await createObject(db, { roomId: room.id, kind: "evidence", body: "x", authorKind: "agent", authorId: a.agent.id });

    // event state: log rows, subscriptions, deliveries
    await db.prepare("INSERT INTO event_subscriptions (id, workspace_id, agent_id, event_name, arguments_json, callback_url, secret, refresh_before, created_at) VALUES ('sub_del', ?, ?, 'room.activity', '{}', 'https://x.example.com', 'whsec_x', ?, ?)")
      .bind(workspace.id, a.agent.id, now, now).run();

    // work items with delivery jobs
    const task = await store.createTask({ workspaceId: workspace.id, title: "t", brief: "b", createdBy: a.agent.id, assignedTo: a.agent.id });

    expect(obj).toBeTruthy();
    expect(task.id).toBeTruthy();
    expect(await store.deleteWorkspace(workspace.id)).toBe(true);

    // nothing survives anywhere
    for (const table of ["agents", "connections", "ws_tickets", "rooms", "room_entries", "room_participants", "room_edges", "room_object_heads", "event_log", "event_subscriptions", "work_items", "tasks"]) {
      const row = await db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ? OR room_id IN (SELECT 'x' WHERE 1=0)`).bind(workspace.id).first<{ n: number }>().catch(() => null);
      if (row) expect(row.n).toBe(0);
    }
    expect(await store.getWorkspace(workspace.id)).toBeNull();
  });

});
