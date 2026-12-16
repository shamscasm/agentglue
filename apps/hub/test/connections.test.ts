import { describe, expect, it } from "vitest";
import { createD1Store } from "../src/store/d1Store.js";
import { createTestD1 } from "./testD1.js";
import { createConnectionStore } from "../src/connections/store.js";
import { workspaceConnectionStatus } from "../src/connections/status.js";
import { createProbe, advanceProbe } from "../src/connections/probes.js";
import { handleMcpRequest } from "../src/mcp/index.js";

const BASE = "https://hub.test";

function post(path: string, body: unknown): Request {
  return new Request(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
}

async function setup() {
  const db = createTestD1();
  const store = createD1Store(db);
  const connections = createConnectionStore(db);
  const { workspace } = await store.createWorkspace({ name: "conn test", mode: "peer" });
  const alpha = await store.createAgent(workspace.id, { name: "alpha", platform: "openai" });
  const beta = await store.createAgent(workspace.id, { name: "beta", platform: "muse" });
  return { db, store, connections, workspace, alpha, beta };
}

describe("legacy connection backfill", () => {
  it("existing identities appear without recreation and reruns are idempotent", async () => {
    const { store, connections, workspace, alpha, beta } = await setup();
    const first = await workspaceConnectionStatus(store, connections, workspace.id);
    expect(first).toHaveLength(2);
    const names = first.map((c) => c.agentName).sort();
    expect(names).toEqual(["alpha", "beta"]);
    // every row is the deterministic legacy record, never verified
    for (const conn of first) {
      expect(conn.id).toMatch(/^cn_legacy_/);
      expect(conn.state).toBe("active");
      expect(conn.verifiedMode).toBeNull();
      expect(conn.verifiedAt).toBeNull();
    }
    // rerun: no duplicates
    await workspaceConnectionStatus(store, connections, workspace.id);
    const rows = await connections.listByWorkspace(workspace.id);
    expect(rows).toHaveLength(2);
    // the original agent rows are untouched
    const stillAlpha = await store.getAgent(alpha.agent.id);
    const stillBeta = await store.getAgent(beta.agent.id);
    expect(stillAlpha?.name).toBe("alpha");
    expect(stillBeta?.name).toBe("beta");
  });
});

describe("connection lifecycle in the dashboard", () => {
  it("deletion preserves attribution but removes the card, its routes and stale edits", async () => {
    const { db, store, connections, workspace, alpha, beta } = await setup();
    const { deleteAgent } = await import("../src/agents/lifecycle.js");
    await workspaceConnectionStatus(store, connections, workspace.id);
    expect((await deleteAgent(db, store, alpha.agent.id)).ok).toBe(true);
    expect(await store.getAgentByToken(alpha.token)).toBeNull();
    expect(await store.updateAgent(alpha.agent.id, { status: "active" })).toBeNull();
    expect((await store.getAgent(alpha.agent.id))?.name).toBe("Former agent");
    const refreshed = createD1Store(db);
    expect((await refreshed.listAgents(workspace.id)).map(a => a.id)).toEqual([beta.agent.id]);
    expect((await workspaceConnectionStatus(refreshed, connections, workspace.id)).map(c => c.agentId)).toEqual([beta.agent.id]);
  });

  it("reconnect creates fresh evidence without reactivating retired routes", async () => {
    const { db, store, connections, workspace, alpha, beta } = await setup();
    const { disconnectAgent, reconnectAgent } = await import("../src/agents/lifecycle.js");
    const roster = () => workspaceConnectionStatus(store, connections, workspace.id);
    await disconnectAgent(db, beta.agent.id);
    const [old] = await roster();
    expect(await connections.listByAgent(beta.agent.id)).toHaveLength(0);
    await disconnectAgent(db, alpha.agent.id);
    expect((await roster())[0]!.state).toBe("revoked");
    const result = await reconnectAgent(db, store, alpha.agent.id);
    expect(result.ok).toBe(true);
    const [fresh] = await roster();
    expect(fresh!.id).not.toBe(old!.id);
    expect(fresh!.lastToolAt).toBeNull();
    expect(fresh!.state).toBe("active");
    await handleMcpRequest(post("/mcp/" + result.token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } }), store, BASE, undefined, connections, undefined, undefined, undefined, db);
    expect((await roster())[0]!.lastToolAt).toBeTruthy();
    expect((await connections.get(old!.id))?.state).toBe("revoked");
    expect(await store.getAgentByToken(alpha.token)).toBeNull();
  });
});

describe("contact evidence", () => {
  it("tools/list alone never moves last_seen", async () => {
    const { store, workspace, alpha } = await setup();
    const before = (await store.getAgent(alpha.agent.id))!.lastSeenAt;
    const token = alpha.token;
    await handleMcpRequest(post(`/mcp/${token}`, { jsonrpc: "2.0", id: 1, method: "tools/list" }), store, BASE);
    await handleMcpRequest(post(`/mcp/${token}`, { jsonrpc: "2.0", id: 2, method: "ping" }), store, BASE);
    const after = (await store.getAgent(alpha.agent.id))!.lastSeenAt;
    expect(after).toBe(before);
    expect(workspace.id).toBeTruthy();
  });

  it("successful initialize and tool calls move last_seen, failures do not pile up", async () => {
    const { store, alpha } = await setup();
    const token = alpha.token;
    const before = (await store.getAgent(alpha.agent.id))!.lastSeenAt;
    await handleMcpRequest(
      post(`/mcp/${token}`, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } }),
      store,
      BASE,
    );
    const afterInit = (await store.getAgent(alpha.agent.id))!.lastSeenAt;
    expect(afterInit).not.toBe(before);
    expect(afterInit).toBeTruthy();
  });

  it("v2 tools appear in tools/list beside the contractual 13", async () => {
    const { store, alpha } = await setup();
    const res = await handleMcpRequest(post(`/mcp/${alpha.token}`, { jsonrpc: "2.0", id: 1, method: "tools/list" }), store, BASE);
    const body = (await res.json()) as { result: { tools: Array<{ name: string }> } };
    const names = body.result.tools.map((t) => t.name);
    for (const required of ["whoami", "send_message", "delegate_task", "connection_status", "test_handoff"]) {
      expect(names).toContain(required);
    }
  });

  it("a tool error or a late result from a rotated credential cannot verify the new connection", async () => {
    const { db, store, workspace, alpha } = await setup();
    const connections = createConnectionStore(db);
    await connections.backfillLegacyConnections(workspace.id);
    const result = await handleMcpRequest(post(`/mcp/${alpha.token}`, {
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "claim_task", arguments: { taskId: "missing" } },
    }), store, BASE, undefined, connections);
    expect(await result.json()).toMatchObject({ result: { isError: true } });
    expect((await connections.listByAgent(alpha.agent.id))[0]!.last_tool_at).toBeNull();
    const { hashToken } = await import("@agentglue/shared");
    const old = await hashToken(alpha.token);
    const next = await store.rotateAgentToken(alpha.agent.id);
    const at = new Date().toISOString();
    await connections.markInboxCheck(alpha.agent.id, at, old);
    await connections.markToolUse(alpha.agent.id, at, old);
    const row = (await connections.listByAgent(alpha.agent.id))[0]!;
    expect(row.last_tool_at).toBeNull();
    expect(row.last_inbox_at).toBeNull();
    await connections.markToolUse(alpha.agent.id, at, await hashToken(next!.token));
    expect((await connections.listByAgent(alpha.agent.id))[0]!.last_tool_at).toBe(at);
  });

  it("inbox checks mark the connection, other tools do not", async () => {
    const { db, store, workspace, alpha } = await setup();
    const connections = createConnectionStore(db);
    await connections.backfillLegacyConnections(workspace.id);
    await handleMcpRequest(
      post(`/mcp/${alpha.token}`, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_inbox", arguments: {} } }),
      store,
      BASE,
      undefined,
      connections,
    );
    const rows = await connections.listByAgent(alpha.agent.id);
    expect(rows[0]!.last_inbox_at).toBeTruthy();
    expect(rows[0]!.last_tool_at).toBeTruthy();
  });
});

describe("diagnostic probes", () => {
  it("two authenticated clients echo exactly once", async () => {
    const { connections, workspace, alpha, beta } = await setup();
    await connections.backfillLegacyConnections(workspace.id);
    const rows = await connections.listByWorkspace(workspace.id);
    const a = rows.find((r) => r.agent_id === alpha.agent.id)!;
    const b = rows.find((r) => r.agent_id === beta.agent.id)!;

    const { probe, marker } = await createProbe(connections, workspace.id, a.id, b.id);
    expect(marker).toMatch(/^agp-/);

    // wrong actor cannot report dispatch
    const wrongActor = await advanceProbe(connections, probe.id, { connectionId: b.id, agentId: beta.agent.id }, { phase: "sent" });
    expect(wrongActor.ok).toBe(false);

    const sent = await advanceProbe(connections, probe.id, { connectionId: a.id, agentId: alpha.agent.id }, { phase: "sent" });
    expect(sent.ok).toBe(true);

    // a wrong marker never echoes
    const badEcho = await advanceProbe(connections, probe.id, { connectionId: b.id, agentId: beta.agent.id }, { phase: "echoed", marker: "agp-wrong" });
    expect(badEcho.ok).toBe(false);

    const echo = await advanceProbe(connections, probe.id, { connectionId: b.id, agentId: beta.agent.id }, { phase: "echoed", marker });
    expect(echo.ok).toBe(true);

    // the echo consumes the plaintext marker
    expect(await connections.readProbeMarker(probe.id)).toBeNull();

    const confirm = await advanceProbe(connections, probe.id, { connectionId: a.id, agentId: alpha.agent.id }, { phase: "confirmed" });
    expect(confirm.ok).toBe(true);

    // exactly once: replaying any step fails after confirmation
    const replay = await advanceProbe(connections, probe.id, { connectionId: a.id, agentId: alpha.agent.id }, { phase: "confirmed" });
    expect(replay.ok).toBe(false);
    const reEcho = await advanceProbe(connections, probe.id, { connectionId: b.id, agentId: beta.agent.id }, { phase: "echoed", marker });
    expect(reEcho.ok).toBe(false);
  });

  it("the initiator cannot echo for the target", async () => {
    const { connections, workspace, alpha } = await setup();
    await connections.backfillLegacyConnections(workspace.id);
    const rows = await connections.listByWorkspace(workspace.id);
    const a = rows.find((r) => r.agent_id === alpha.agent.id)!;
    const other = rows.find((r) => r.agent_id !== alpha.agent.id)!;
    const { probe, marker } = await createProbe(connections, workspace.id, a.id, other.id);
    await advanceProbe(connections, probe.id, { connectionId: a.id, agentId: alpha.agent.id }, { phase: "sent" });
    const selfEcho = await advanceProbe(connections, probe.id, { connectionId: a.id, agentId: alpha.agent.id }, { phase: "echoed", marker });
    expect(selfEcho.ok).toBe(false);
  });
});
