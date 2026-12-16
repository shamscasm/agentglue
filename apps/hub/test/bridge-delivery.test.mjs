import { describe, expect, it, vi } from "vitest";
import { BridgeClient } from "../../bridge/src/client.mjs";
import { createApiRouter } from "../src/api/router.js";
import { createConnectionStore } from "../src/connections/store.js";
import { newChallenge, newTestId, testFrame } from "../src/delivery/testDelivery.js";
import { handleMcpRequest } from "../src/mcp/index.js";
import { createD1Store } from "../src/store/d1Store.js";
import { createTestD1 } from "./testD1.js";

const base = "https://hub.test";
const frame = () => testFrame({ testId: newTestId(), challenge: newChallenge() });

describe("local bridge push verification", () => {
  it("routes a dashboard test through the actual bridge and MCP tool without polling", async () => {
    const db = createTestD1();
    const store = createD1Store(db);
    const connections = createConnectionStore(db);
    const { workspace, ownerKey } = await store.createWorkspace({ name: "bridge test", mode: "peer" });
    const { agent, token } = await store.createAgent(workspace.id, { name: "local", platform: "bridge" });
    await connections.backfillLegacyConnections(workspace.id);
    const bridge = new BridgeClient({ hubUrl: base, token }, {});
    bridge.processing = true;
    const calls = [];
    bridge.rpc = async (method, params) => {
      calls.push(params.name);
      const request = new Request(base + "/mcp", {
        method: "POST",
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      const response = await handleMcpRequest(request, store, base, undefined, connections, undefined, undefined, undefined, db);
      return response.json();
    };
    let data;
    // Substitute only the socket boundary. Use the actual HTTP route and D1 migrations.
    const env = {
      DB: db,
      WORKSPACE_FEED: {
        idFromName: name => name,
        get: () => ({ fetch: async (_, init) => {
          data = JSON.parse(init.body).frame;
          return Response.json({ delivered: 1 });
        } }),
      },
    };
    const api = createApiRouter(store);
    const path = "/api/workspaces/" + workspace.id + "/agents/" + agent.id + "/test-delivery";
    const headers = { authorization: "Bearer " + ownerKey };
    const sent = await api.request(path, { method: "POST", headers }, env);
    expect(sent.status).toBe(201);
    const test = await sent.json();
    expect(test.state).toBe("pushed");
    await bridge.handleFrame(data);
    const status = await api.request(path + "/" + test.id, { headers }, env);
    expect(await status.json()).toMatchObject({ state: "acknowledged", route: "agent_socket" });
    expect(calls).toEqual(["acknowledge_delivery"]);
    expect(bridge.pending).toBe(false);
  });

  it("retries an early echo only while the server is recording the push", async () => {
    const bridge = new BridgeClient({}, {});
    bridge.callTool = vi.fn()
      .mockRejectedValueOnce(new Error("challenge was never delivered (state: created)"))
      .mockResolvedValueOnce({ verified: true });
    await bridge.handleFrame(frame());
    expect(bridge.callTool).toHaveBeenCalledTimes(2);
    bridge.callTool.mockRejectedValueOnce(new Error("expired"));
    await expect(bridge.handleFrame(frame())).rejects.toThrow("expired");
    expect(bridge.callTool).toHaveBeenCalledTimes(3);
  });

  it("ignores invalid tests and stops acknowledging after shutdown", async () => {
    const bridge = new BridgeClient({}, {});
    bridge.callTool = vi.fn();
    await bridge.handleFrame("bad JSON");
    await bridge.handleFrame(JSON.stringify({ type: "delivery.test", v: 1, testId: newTestId() }));
    await bridge.handleFrame(JSON.stringify({ ...JSON.parse(frame()), v: 2 }));
    bridge.stop();
    await bridge.handleFrame(frame());
    expect(bridge.callTool).not.toHaveBeenCalled();
  });
});

describe("bridge receiver core", () => {
  async function setupBridge() {
    const db = createTestD1();
    const store = createD1Store(db);
    const connections = createConnectionStore(db);
    const { workspace } = await store.createWorkspace({ name: "receiver core", mode: "peer" });
    const alpha = await store.createAgent(workspace.id, { name: "alpha", platform: "openai" });
    const beta = await store.createAgent(workspace.id, { name: "beta", platform: "bridge" });
    await connections.backfillLegacyConnections(workspace.id);
    const bridge = new BridgeClient({ hubUrl: base, token: beta.token }, {});
    const calls = [];
    bridge.rpc = async (method, params) => {
      if (params?.name) calls.push(params.name);
      const request = new Request(base + "/mcp", {
        method: "POST",
        headers: { authorization: "Bearer " + beta.token, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      const { createWorkStore } = await import("../src/work/store.js");
      const response = await handleMcpRequest(request, store, base, undefined, connections, createWorkStore(db), undefined, undefined, db);
      return response.json();
    };
    return { db, store, connections, workspace, alpha, beta, bridge, calls };
  }

  it("maps every wire kind to a typed action preserving original ids", async () => {
    const { mapItem } = await import("../../bridge/src/client.mjs");
    const assignment = mapItem({ id: "wi_1", kind: "task.assigned", refId: "task_1", threadId: "th_1", originId: "ag_a", payload: { title: "t", brief: "b", taskId: "task_1" } });
    expect(assignment).toMatchObject({ type: "assignment", taskId: "task_1", workItemId: "wi_1", threadId: "th_1", title: "t" });
    const result = mapItem({ id: "wi_2", kind: "task.result", refId: "task_2", originId: "ag_b", payload: { result: "done", title: "x" } });
    expect(result).toMatchObject({ type: "result", taskId: "task_2", result: "done" });
    // webhook-style names map onto the same actions
    expect(mapItem({ id: "wi_3", kind: "task.completed", refId: "task_2", payload: {} }).type).toBe("result");
    expect(mapItem({ id: "wi_4", kind: "room.activity", refId: "room_1", payload: {} })).toMatchObject({ type: "room", roomId: "room_1" });
    expect(mapItem({ id: "wi_5", kind: "message.received", refId: "msg_1", threadId: "th_9", payload: {} })).toMatchObject({ type: "message", messageId: "msg_1", threadId: "th_9" });
    expect(mapItem({ id: "wi_6", kind: "question.answered", refId: "q_1", payload: {} })).toMatchObject({ type: "question", questionId: "q_1" });
    expect(mapItem({ id: "wi_7", kind: "room", refId: "room_2", payload: {} }).type).toBe("room");
    expect(mapItem({ id: "wi_8", kind: "something-else", refId: "x", payload: {} }).type).toBe("unknown");
  });

  it("reaches an assignment on page two behind unrelated page-one work", async () => {
    const { db, store, workspace, alpha, beta, bridge } = await setupBridge();
    bridge.pageSize = 3;
    const handled = [];
    bridge.handleAction = async (action) => { handled.push(action); };

    // seed the backlog: filler room notices first, the assignment last, so
    // the assignment lands on page two at page size three.
    const now = Date.now();
    const insert = async (id, kind, refId, createdAt) => {
      await db.prepare(
        `INSERT INTO work_items (id, workspace_id, recipient_id, connection_id, origin_id, origin_connection_id, thread_id, ref_kind, ref_id, event_kind, payload_ref, dedupe_key, state, created_at, expires_at)
         VALUES (?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, 'work.available', NULL, ?, 'outstanding', ?, NULL)`,
      ).bind(id, workspace.id, beta.agent.id, kind, refId, `dedupe:${id}`, createdAt).run();
    };
    for (let i = 0; i < 4; i += 1) {
      await insert(`wi_filler_${i}`, "room", `room_${i}`, new Date(now + i * 1000).toISOString());
    }
    // the assignment itself is the last row, pushed to page two
    const task = await store.createTask({ workspaceId: workspace.id, title: "page two task", brief: "do it", createdBy: alpha.agent.id, assignedTo: beta.agent.id });
    await insert("wi_assignment", "task.assigned", task.id, new Date(now + 5000).toISOString());

    await bridge.drain();

    const types = handled.map((a) => a.type);
    expect(types.filter((t) => t === "room")).toHaveLength(4);
    const assignment = handled.find((a) => a.type === "assignment");
    expect(assignment?.taskId).toBe(task.id);
    // ordering: fillers precede the assignment in created order
    expect(types.indexOf("assignment")).toBe(4);
  });

  it("walks a multi-page backlog completely and resets the cursor when caught up", async () => {
    const { db, workspace, beta, bridge } = await setupBridge();
    bridge.pageSize = 2;
    const handled = [];
    bridge.handleAction = async (action) => { handled.push(action.workItemId); };
    const now = Date.now();
    for (let i = 0; i < 6; i += 1) {
      await db.prepare(
        `INSERT INTO work_items (id, workspace_id, recipient_id, connection_id, origin_id, origin_connection_id, thread_id, ref_kind, ref_id, event_kind, payload_ref, dedupe_key, state, created_at, expires_at)
         VALUES (?, ?, ?, NULL, NULL, NULL, NULL, 'room', ?, 'work.available', NULL, ?, 'outstanding', ?, NULL)`,
      ).bind(`wi_flood_${i}`, workspace.id, beta.agent.id, `room_${i}`, `dedupe:flood${i}`, new Date(now + i * 1000).toISOString()).run();
    }
    await bridge.drain();
    expect(handled).toHaveLength(6);
    expect(bridge.cursor).toBeNull();
  });

  it("assignments execute end to end and acknowledge their work item", async () => {
    const { db, store, workspace, alpha, beta, bridge, calls } = await setupBridge();
    const task = await store.createTask({ workspaceId: workspace.id, title: "echo me", brief: JSON.stringify({ command: "echo", args: ["hi"] }), createdBy: alpha.agent.id, assignedTo: beta.agent.id });
    const createdAt = new Date().toISOString();
    await db.prepare(
      `INSERT INTO work_items (id, workspace_id, recipient_id, connection_id, origin_id, origin_connection_id, thread_id, ref_kind, ref_id, event_kind, payload_ref, dedupe_key, state, created_at, expires_at)
       VALUES ('wi_exec', ?, ?, NULL, NULL, NULL, NULL, 'task.assigned', ?, 'work.available', ?, 'dedupe:exec', 'outstanding', ?, NULL)`,
    ).bind(workspace.id, beta.agent.id, task.id, JSON.stringify({ taskId: task.id, title: task.title, brief: task.brief }), createdAt).run();

    await bridge.drain();

    const done = await store.getTask(task.id);
    expect(done?.status).toBe("done");
    expect(calls).toContain("claim_task");
    expect(calls).toContain("complete_task");
    expect(calls).toContain("ack_work");
  });
});

describe("devin receiver runtime", () => {
  it("is unavailable without explicit configuration and reports what is missing", async () => {
    const { devinRuntime } = await import("../../bridge/src/runtimes.mjs");
    const saved = devinRuntime.config;
    devinRuntime.config = null;
    expect(devinRuntime.detect()).toBe(false);
    const outcome = await devinRuntime.execute({ title: "x", input: {} }, { hubUrl: base, token: "agt_x" });
    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toContain("not configured");
    devinRuntime.config = saved;
  });

  it("dispatches a self-contained prompt and returns dispatched, not a fabricated result", async () => {
    const { devinRuntime } = await import("../../bridge/src/runtimes.mjs");
    devinRuntime.config = { apiKey: "cog_test", orgId: "org_1" };
    expect(devinRuntime.detect()).toBe(true);
    let captured = null;
    const fetchImpl = async (url, init) => {
      captured = { url, body: JSON.parse(init.body), authorization: init.headers.authorization };
      return { ok: true, status: 200 };
    };
    const outcome = await devinRuntime.execute(
      { title: "reverse a string", input: {}, brief: "reverse the string abc123", taskId: "task_42" },
      { hubUrl: base, token: "agt_secret", agentName: "beta", fetchImpl },
    );
    expect(outcome.dispatched).toBe(true);
    expect(outcome.result).toBeNull();
    expect(captured.url).toBe("https://api.devin.ai/v3/organizations/org_1/sessions");
    expect(captured.authorization).toBe("Bearer cog_test");
    // the prompt is self-contained: brief, task id and the completion call
    expect(captured.body.prompt).toContain("reverse the string abc123");
    expect(captured.body.prompt).toContain("task_42");
    expect(captured.body.prompt).toContain("complete_task");
    expect(captured.body.prompt).toContain(base);
    devinRuntime.config = null;
  });

  it("an api refusal is an honest failure, never a silent swallow", async () => {
    const { devinRuntime } = await import("../../bridge/src/runtimes.mjs");
    devinRuntime.config = { apiKey: "cog_test", orgId: "org_1" };
    const outcome = await devinRuntime.execute(
      { title: "x", input: {}, taskId: "task_1" },
      { hubUrl: base, token: "agt_x", fetchImpl: async () => ({ ok: false, status: 403 }) },
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toContain("403");
    devinRuntime.config = null;
  });
});
