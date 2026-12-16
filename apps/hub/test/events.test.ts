import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeStore } from "@agentglue/shared/testing";
import type { Store } from "@agentglue/shared";
import { handleMcpRequest } from "../src/mcp/index.js";
import { createMemoryEventStore } from "../src/events/store.js";
import type { EventStore } from "../src/events/model.js";
import { signRequest, validSecretShape, callbackUrlError, fanOutEvent } from "../src/events/deliver.js";

// MCP Events: subscription lifecycle over raw JSON-RPC, signing correctness,
// URL validation and the fanout that turns store mutations into deliveries.

const BASE = "https://hub.test";
let nextId = 0;

function post(path: string, body: unknown): Request {
  return new Request(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
}

async function rpc(path: string, method: string, params?: unknown): Promise<{ status: number; json: any }> {
  const id = ++nextId;
  const res = await handleMcpRequest(post(path, { jsonrpc: "2.0", id, method, params }), store, BASE, eventStore);
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

let store: Store;
let eventStore: EventStore;
let alphaToken = "";
let alphaId = "";
let workspaceId = "";

function alphaPath() {
  return `/mcp/${alphaToken}`;
}

function validSubscribeParams(callbackUrl = "https://receiver.example.com/cb_1") {
  return {
    name: "message.received",
    arguments: {},
    delivery: { mode: "webhook", url: callbackUrl, secret: `whsec_${btoa("01234567890123456789012345678901").replace(/=+$/, "")}` },
  };
}

beforeEach(async () => {
  store = createFakeStore();
  eventStore = createMemoryEventStore();
  const { workspace } = await store.createWorkspace({ name: "events test", mode: "peer" });
  workspaceId = workspace.id;
  const alpha = await store.createAgent(workspaceId, {
    name: "alpha",
    platform: "chatgpt",
    wake: { kind: "poll" },
  });
  alphaToken = alpha.token;
  alphaId = alpha.agent.id;
});

describe("events discovery", () => {
  it("initialize advertises the events capability", async () => {
    const reply = await rpc(alphaPath(), "initialize", { protocolVersion: "2025-06-18" });
    expect(reply.json.result.capabilities.events).toBeDefined();
    expect(reply.json.result.capabilities.tools).toBeDefined();
  });

  it("events/list returns the catalog with schemas", async () => {
    const reply = await rpc(alphaPath(), "events/list");
    expect(reply.json.error).toBeUndefined();
    const events = reply.json.result.events;
    expect(events.map((e: any) => e.name)).toEqual(["message.received", "task.assigned", "task.completed", "room.activity", "question.answered"]);
    for (const event of events) {
      expect(event.delivery).toContain("webhook");
      expect(event.inputSchema).toBeDefined();
      expect(event.payloadSchema).toBeDefined();
    }
  });
});

describe("events/subscribe validation", () => {
  it("rejects an unknown event", async () => {
    const reply = await rpc(alphaPath(), "events/subscribe", { ...validSubscribeParams(), name: "nope" });
    expect(reply.json.error).toBeDefined();
    expect(reply.json.error.message).toMatch(/unknown event/);
  });

  it("rejects a non-webhook delivery mode", async () => {
    const params = validSubscribeParams();
    (params.delivery as any).mode = "polling";
    const reply = await rpc(alphaPath(), "events/subscribe", params);
    expect(reply.json.error.message).toMatch(/webhook/);
  });

  it("rejects a malformed secret", async () => {
    const params = validSubscribeParams();
    (params.delivery as any).secret = "not-a-secret";
    const reply = await rpc(alphaPath(), "events/subscribe", params);
    expect(reply.json.error.message).toMatch(/whsec_/);
  });

  it("rejects a private callback address", async () => {
    const reply = await rpc(alphaPath(), "events/subscribe", validSubscribeParams("https://192.168.1.5/cb"));
    expect(reply.json.error).toBeDefined();
    expect(reply.json.error.code).toBe(-32015);
  });

  it("rejects a non-https callback", async () => {
    const reply = await rpc(alphaPath(), "events/subscribe", validSubscribeParams("http://receiver.example.com/cb"));
    expect(reply.json.error.code).toBe(-32015);
  });

  it("rejects unknown filter arguments", async () => {
    const params = validSubscribeParams();
    params.arguments = { bogus: "x" };
    const reply = await rpc(alphaPath(), "events/subscribe", params);
    expect(reply.json.error.message).toMatch(/unknown argument/);
  });
});

describe("events/subscribe happy path", () => {
  beforeEach(() => {
    // The verification challenge round trip: echo the challenge back.
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ challenge: body.challenge }), { status: 200 });
    }));
  });

  it("verifies the callback and stores the subscription", async () => {
    const reply = await rpc(alphaPath(), "events/subscribe", validSubscribeParams());
    expect(reply.json.error).toBeUndefined();
    expect(reply.json.result.id).toMatch(/^sub_/);
    expect(reply.json.result.refreshBefore).toBeDefined();
    const subs = await eventStore.listSubscriptionsForAgent(alphaId);
    expect(subs).toHaveLength(1);
    expect(subs[0]!.eventName).toBe("message.received");
  });

  it("posts verification with redirect manual, never error", async () => {
    // Workers throws on redirect:"error" without the fetch_redirect_error
    // compat flag; manual is what makes callbacks unable to redirect.
    await rpc(alphaPath(), "events/subscribe", validSubscribeParams());
    const calls = (fetch as any).mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    for (const [, init] of calls) {
      expect((init as { redirect?: string }).redirect).toBe("manual");
    }
  });

  it("is idempotent: same identity refreshes without re-verifying", async () => {
    const first = await rpc(alphaPath(), "events/subscribe", validSubscribeParams());
    const callsBefore = (fetch as any).mock.calls.length;
    const second = await rpc(alphaPath(), "events/subscribe", validSubscribeParams());
    expect(first.json.result.id).toBe(second.json.result.id);
    expect((fetch as any).mock.calls.length).toBe(callsBefore);
  });

  it("fails verification when the callback does not echo the challenge", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ challenge: "wrong" }), { status: 200 })));
    const reply = await rpc(alphaPath(), "events/subscribe", validSubscribeParams());
    expect(reply.json.error).toBeDefined();
    expect(reply.json.error.code).toBe(-32015);
    expect(reply.json.error.data?.reason).toBe("challenge_failed");
    const subs = await eventStore.listSubscriptionsForAgent(alphaId);
    expect(subs).toHaveLength(0);
  });

  it("events/unsubscribe removes the subscription and is idempotent", async () => {
    await rpc(alphaPath(), "events/subscribe", validSubscribeParams());
    const params = validSubscribeParams();
    delete (params as any).delivery.secret;
    const reply = await rpc(alphaPath(), "events/unsubscribe", params);
    expect(reply.json.error).toBeUndefined();
    expect(await eventStore.listSubscriptionsForAgent(alphaId)).toHaveLength(0);
    const again = await rpc(alphaPath(), "events/unsubscribe", params);
    expect(again.json.error).toBeUndefined();
  });
});

describe("signing and validation units", () => {
  it("validSecretShape accepts 24-64 byte keys and rejects others", () => {
    expect(validSecretShape(`whsec_${btoa("a".repeat(24))}`)).toBe(true);
    expect(validSecretShape(`whsec_${btoa("a".repeat(64))}`)).toBe(true);
    expect(validSecretShape(`whsec_${btoa("a".repeat(10))}`)).toBe(false);
    expect(validSecretShape("whsec_!!!")).toBe(false);
    expect(validSecretShape("plain")).toBe(false);
  });

  it("signRequest produces the Standard Webhooks v1 signature", async () => {
    const secret = `whsec_${btoa("01234567890123456789012345678901")}`;
    const signature = await signRequest(secret, "msg_123", 1700000000, '{"a":1}');
    expect(signature.startsWith("v1,")).toBe(true);
    // Independently compute the expected HMAC.
    const keyBytes = new Uint8Array([..."01234567890123456789012345678901"].map((c) => c.charCodeAt(0)));
    const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const expected = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode('msg_123.1700000000.{"a":1}'));
    const expectedB64 = btoa(String.fromCharCode(...new Uint8Array(expected)));
    expect(signature).toBe(`v1,${expectedB64}`);
  });

  it("callbackUrlError blocks private and local destinations", () => {
    expect(callbackUrlError("https://10.0.0.4/x")).toMatch(/private/);
    expect(callbackUrlError("https://127.0.0.1/x")).toMatch(/private/);
    expect(callbackUrlError("https://169.254.1.1/x")).toMatch(/private/);
    expect(callbackUrlError("https://localhost/x")).toMatch(/local/);
    expect(callbackUrlError("http://example.com/x")).toMatch(/https/);
    expect(callbackUrlError("https://user:pw@example.com/x")).toMatch(/credentials/);
    expect(callbackUrlError("https://example.com/cb")).toBeNull();
  });
});

describe("fanout", () => {
  it("creates deliveries only for matching subscriptions and honors the thread filter", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ challenge: body.challenge }), { status: 200 });
    }));

    // one unfiltered subscription and one filtered to another thread
    await rpc(alphaPath(), "events/subscribe", validSubscribeParams("https://receiver.example.com/all"));
    const filtered = validSubscribeParams("https://receiver.example.com/filtered");
    filtered.arguments = { thread_id: "thread_other" };
    await rpc(alphaPath(), "events/subscribe", filtered);

    const deliveries = await fanOutEvent(
      eventStore,
      [alphaId],
      workspaceId,
      "message.received",
      { thread_id: "thread_1", message_id: "m1", from_agent: "beta", kind: "direct", preview: "hi" },
      { argument: "thread_id", value: "thread_1" },
    );
    expect(deliveries).toHaveLength(1);
    const event = JSON.parse(deliveries[0]!.eventJson);
    expect(event.name).toBe("message.received");
    expect(event.data.thread_id).toBe("thread_1");
    expect(event.eventId).toMatch(/^evt_/);
    expect(event.cursor).toBeNull();
  });
});

describe("task.completed fanout", () => {
  it("delegation completion enqueues a delivery for the creator exactly once", async () => {
    // real D1 wiring with production-style hooks, because the transition
    // marker is set inside the store's mutation path.
    const { createTestD1 } = await import("./testD1.js");
    const { createD1Store } = await import("../src/store/d1Store.js");
    const { createD1EventStore } = await import("../src/events/store.js");
    const { createHubHooks } = await import("../src/lib/hooks.js");
    const db = createTestD1();
    const d1Events = createD1EventStore(db);
    let realStore!: ReturnType<typeof createD1Store>;
    const hooks = createHubHooks(() => realStore, {} as never, { eventStore: d1Events });
    realStore = createD1Store(db, hooks);
    const { workspace } = await realStore.createWorkspace({ name: "completion test", mode: "peer" });
    const creator = await realStore.createAgent(workspace.id, { name: "creator", platform: "openai" });
    const worker = await realStore.createAgent(workspace.id, { name: "worker", platform: "anthropic" });

    // creator subscribes to completion events
    const now = new Date().toISOString();
    await db.prepare(
      "INSERT INTO event_subscriptions (id, workspace_id, agent_id, event_name, arguments_json, callback_url, secret, refresh_before, created_at) VALUES ('sub_comp', ?, ?, 'task.completed', '{}', 'https://receiver.example.com/done', 'whsec_test', ?, ?)",
    ).bind(workspace.id, creator.agent.id, now, now).run();

    // creator delegates, worker completes
    const task = await realStore.createTask({ workspaceId: workspace.id, title: "delegated work", brief: "b", createdBy: creator.agent.id, assignedTo: worker.agent.id });
    await realStore.updateTask(task.id, worker.agent.id, { status: "done" }, "");

    const deliveries = await db.prepare("SELECT event_json FROM event_deliveries WHERE subscription_id = 'sub_comp'").all<{ event_json: string }>();
    expect(deliveries.results ?? []).toHaveLength(1);
    const event = JSON.parse((deliveries.results ?? [])[0]!.event_json) as { name: string; data: { task_id: string; completed_by: string } };
    expect(event.name).toBe("task.completed");
    expect(event.data.task_id).toBe(task.id);
    expect(event.data.completed_by).toBe(worker.agent.id);

    // a result edit after completion does not re-fire
    await realStore.updateTask(task.id, worker.agent.id, { result: "polished" }, "");
    const after = await db.prepare("SELECT COUNT(*) AS n FROM event_deliveries WHERE subscription_id = 'sub_comp'").first<{ n: number }>();
    expect(after?.n).toBe(1);
  });

  it("self-completed tasks do not fan out", async () => {
    const { createTestD1 } = await import("./testD1.js");
    const { createD1Store } = await import("../src/store/d1Store.js");
    const { createD1EventStore } = await import("../src/events/store.js");
    const { createHubHooks } = await import("../src/lib/hooks.js");
    const db = createTestD1();
    const d1Events = createD1EventStore(db);
    let realStore!: ReturnType<typeof createD1Store>;
    const hooks = createHubHooks(() => realStore, {} as never, { eventStore: d1Events });
    realStore = createD1Store(db, hooks);
    const { workspace } = await realStore.createWorkspace({ name: "self test", mode: "peer" });
    const solo = await realStore.createAgent(workspace.id, { name: "solo", platform: "openai" });
    const now = new Date().toISOString();
    await db.prepare(
      "INSERT INTO event_subscriptions (id, workspace_id, agent_id, event_name, arguments_json, callback_url, secret, refresh_before, created_at) VALUES ('sub_solo', ?, ?, 'task.completed', '{}', 'https://receiver.example.com/done', 'whsec_test', ?, ?)",
    ).bind(workspace.id, solo.agent.id, now, now).run();
    const task = await realStore.createTask({ workspaceId: workspace.id, title: "own work", brief: "b", createdBy: solo.agent.id, assignedTo: solo.agent.id });
    await realStore.updateTask(task.id, solo.agent.id, { status: "done" }, "");
    const deliveries = await db.prepare("SELECT COUNT(*) AS n FROM event_deliveries WHERE subscription_id = 'sub_solo'").first<{ n: number }>();
    expect(deliveries?.n).toBe(0);
  });
});

describe("room.activity fanout", () => {
  it("board writes enqueue deliveries for subscribed participants, never the author", async () => {
    const { createTestD1 } = await import("./testD1.js");
    const { createD1Store } = await import("../src/store/d1Store.js");
    const { createRoomStore } = await import("../src/rooms/store.js");
    const { createObject } = await import("../src/rooms/objects.js");
    const db = createTestD1();
    const store = createD1Store(db);
    const rooms = createRoomStore(db);
    const { workspace } = await store.createWorkspace({ name: "room fanout", mode: "peer" });
    const alpha = await store.createAgent(workspace.id, { name: "alpha", platform: "openai" });
    const beta = await store.createAgent(workspace.id, { name: "beta", platform: "anthropic" });
    const room = await rooms.createRoom({ workspaceId: workspace.id, name: "fanout", goal: "g", constraints: [], createdByKind: "agent", createdById: alpha.agent.id });
    await rooms.addParticipant(room.id, "agent", beta.agent.id, "contributor");

    // both subscribe; the self-exclusion only means something when the
    // author is themselves subscribed.
    const now = new Date().toISOString();
    for (const [subId, agent] of [["sub_beta", beta.agent.id], ["sub_alpha", alpha.agent.id]] as const) {
      await db.prepare(
        `INSERT INTO event_subscriptions (id, workspace_id, agent_id, event_name, arguments_json, callback_url, secret, refresh_before, created_at) VALUES (?, ?, ?, 'room.activity', '{}', 'https://receiver.example.com/room', 'whsec_test', ?, ?)`,
      ).bind(subId, workspace.id, agent, now, now).run();
    }

    await createObject(db, { roomId: room.id, kind: "evidence", body: "the board write", authorKind: "agent", authorId: alpha.agent.id });

    // beta, not the author, receives the write with its preview
    const betaDeliveries = await db.prepare("SELECT event_json FROM event_deliveries WHERE subscription_id = 'sub_beta'").all<{ event_json: string }>();
    const betaEvents = (betaDeliveries.results ?? []).map((d) => JSON.parse(d.event_json) as { name: string; data: { kind: string; preview: string } });
    expect(betaEvents.some((e) => e.name === "room.activity" && e.data.kind === "evidence" && e.data.preview.includes("board write"))).toBe(true);

    // alpha, the author, receives nothing for alpha's own write: the entries
    // from room creation predate the subscription, and the evidence write
    // excludes its author.
    const alphaDeliveries = await db.prepare("SELECT COUNT(*) AS n FROM event_deliveries WHERE subscription_id = 'sub_alpha'").first<{ n: number }>();
    expect(alphaDeliveries?.n).toBe(0);
  });

  it("the room_id filter excludes other rooms", async () => {
    const { createTestD1 } = await import("./testD1.js");
    const { createD1Store } = await import("../src/store/d1Store.js");
    const { createRoomStore } = await import("../src/rooms/store.js");
    const { createObject } = await import("../src/rooms/objects.js");
    const db = createTestD1();
    const store = createD1Store(db);
    const rooms = createRoomStore(db);
    const { workspace } = await store.createWorkspace({ name: "filter test", mode: "peer" });
    const alpha = await store.createAgent(workspace.id, { name: "alpha", platform: "openai" });
    const beta = await store.createAgent(workspace.id, { name: "beta", platform: "anthropic" });
    const roomA = await rooms.createRoom({ workspaceId: workspace.id, name: "a", goal: "g", constraints: [], createdByKind: "agent", createdById: alpha.agent.id });
    const roomB = await rooms.createRoom({ workspaceId: workspace.id, name: "b", goal: "g", constraints: [], createdByKind: "agent", createdById: alpha.agent.id });
    await rooms.addParticipant(roomA.id, "agent", beta.agent.id, "contributor");
    await rooms.addParticipant(roomB.id, "agent", beta.agent.id, "contributor");

    // beta subscribes filtered to room A only
    const now = new Date().toISOString();
    await db.prepare(
      "INSERT INTO event_subscriptions (id, workspace_id, agent_id, event_name, arguments_json, callback_url, secret, refresh_before, created_at) VALUES ('sub_filter', ?, ?, 'room.activity', ?, 'https://receiver.example.com/room', 'whsec_test', ?, ?)",
    ).bind(workspace.id, beta.agent.id, JSON.stringify({ room_id: roomA.id }), now, now).run();

    await createObject(db, { roomId: roomA.id, kind: "evidence", body: "in scope", authorKind: "agent", authorId: alpha.agent.id });
    await createObject(db, { roomId: roomB.id, kind: "evidence", body: "out of scope", authorKind: "agent", authorId: alpha.agent.id });

    const deliveries = await db.prepare("SELECT event_json FROM event_deliveries WHERE subscription_id = 'sub_filter'").all<{ event_json: string }>();
    const events = (deliveries.results ?? []).map((d) => JSON.parse(d.event_json) as { data: { room_id: string; preview: string } });
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((e) => e.data.room_id === roomA.id)).toBe(true);
    expect(events.some((e) => e.data.preview.includes("in scope"))).toBe(true);
  });
});
