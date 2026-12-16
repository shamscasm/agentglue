import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createFakeStore } from "@agentglue/shared/testing";
import { TOOL_NAMES } from "@agentglue/shared";
import { handleMcpRequest } from "../src/mcp/index.js";

// Compatibility smoke test: drive the endpoint with the official MCP client
// the way real bots will, through a fetch shim instead of a network socket.
// This catches wire-format regressions that raw JSON-RPC tests cannot, like
// content-type handling, the initialize handshake and session-less DELETE.

const BASE = "https://hub.test";

async function setup() {
  const store = createFakeStore();
  const { workspace } = await store.createWorkspace({ name: "Compat Team", mode: "peer" });
  const alpha = await store.createAgent(workspace.id, { name: "alpha", platform: "devin" });
  const beta = await store.createAgent(workspace.id, { name: "beta", platform: "openai" });
  const fetchShim = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = new Request(url, init);
    return handleMcpRequest(req, store, BASE);
  };
  return { store, workspace, alpha, beta, fetchShim };
}

async function connect(fetchShim: (url: string | URL | Request, init?: RequestInit) => Promise<Response>, token: string) {
  const client = new Client({ name: "compat-test", version: "0.0.1" });
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp/${token}`), {
    fetch: fetchShim as typeof fetch,
  });
  await client.connect(transport);
  return client;
}

describe("official MCP client compatibility", () => {
  it("connects, handshakes, lists tools and calls them", async () => {
    const { alpha, beta, fetchShim } = await setup();
    const client = await connect(fetchShim, alpha.token);
    try {
      expect(client.getServerVersion()).toEqual({ name: "agentglue", version: "0.1.0" });
      expect(client.getInstructions()).toContain("whoami");

      const tools = await client.listTools();
      const names = tools.tools.map((t) => t.name);
      for (const name of TOOL_NAMES) expect(names).toContain(name);

      const who = await client.callTool({ name: "whoami", arguments: {} });
      expect(who.isError).toBeFalsy();
      const me = JSON.parse((who.content as Array<{ text: string }>)[0]!.text);
      expect(me.agent.name).toBe("alpha");
      expect(me.rosterSize).toBe(2);

      const sent = await client.callTool({
        name: "send_message",
        arguments: { to: "beta", subject: "compat check", body: "hello beta" },
      });
      expect(sent.isError).toBeFalsy();

      // beta reads it through a second client connection
      const betaClient = await connect(fetchShim, beta.token);
      try {
        const inbox = await betaClient.callTool({ name: "read_inbox", arguments: {} });
        const payload = JSON.parse((inbox.content as Array<{ text: string }>)[0]!.text);
        expect(payload.count).toBe(1);
        expect(payload.messages[0].body).toBe("hello beta");
      } finally {
        await betaClient.close();
      }

      // tool errors arrive as isError results the client can read
      const err = await client.callTool({ name: "send_message", arguments: { subject: "x", body: "y" } });
      expect(err.isError).toBe(true);
      expect((err.content as Array<{ text: string }>)[0]!.text).toContain("to is required");
    } finally {
      // close() issues a session DELETE; the 405 answer is spec-valid and must not throw
      await client.close();
    }
  });

  it("surfaces validation failures as client-side protocol errors", async () => {
    const { alpha, fetchShim } = await setup();
    const client = await connect(fetchShim, alpha.token);
    try {
      await expect(client.callTool({ name: "claim_task", arguments: {} })).rejects.toThrow(/taskId|invalid/i);
    } finally {
      await client.close();
    }
  });
});
