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
