import { expect, it, vi } from "vitest";
import { McpClient } from "../../../examples/harness/run.mjs";
import { runStep } from "../../../scripts/agents.mjs";
import { createTestD1 } from "./testD1.js";
import { createD1Store } from "../src/store/d1Store.js";
import { createMissionStore } from "../src/missions/reducer.js";
import { createV2Api } from "../src/api/v2.js";
import { handleMcpRequest } from "../src/mcp/handler.js";

async function setup() {
  const db = createTestD1();
  const store = createD1Store(db);
  const missions = createMissionStore(db, store);
  const { workspace } = await store.createWorkspace({ name: "runner test", mode: "peer" });
  const workspaceId = workspace.id;
  const base = "https://hub.test";
  async function connect(provider) {
    const { agent, token } = await store.createAgent(workspaceId, {
      name: provider, platform: provider, role: "member", wake: { kind: "poll" },
    });
    const client = new McpClient({
      url: base + "/mcp/" + token,
      transport: (url, init) => handleMcpRequest(new Request(url, init), store, base,
        undefined, undefined, undefined, undefined, missions, db),
    });
    await client.initialize();
    await client.notifyInitialized();
    return { client, agent, config: { provider, key: provider + "-secret", model: provider + "-model" } };
  }
  const writer = await connect("openai");
  const reviewer = await connect("anthropic");
  const goal = "Explain tides";
  const starter = "draft-review";
  const api = createV2Api({ db, store, missions, requireOwnerWorkspace: async () => workspace });
  const post = (path, body) => api.request(`/workspaces/${workspaceId}/${path}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const request = { starter, goal, assigneeAgentId: writer.agent.id, reviewerAgentId: reviewer.agent.id };
  expect((await post("missions", { ...request, reviewerAgentId: writer.agent.id })).ok).toBe(false);
  const preview = await (await post("preflight", request)).json();
  expect(preview.routes.map((r) => r.agent)).toEqual([writer.agent.id, reviewer.agent.id, null]);
  const { mission } = await (await post("missions", request)).json();
  const path = `missions/${mission.id}`;
  expect((await post(path + "/start")).ok).toBe(true);
  return {
    writer, reviewer, store, workspaceId,
    detail: () => missions.getMission(workspaceId, mission.id),
    approve: () => post(path + "/decisions", { stepKey: "accept", approved: true }),
  };
}

it("passes a full draft through MCP to a different model and stops at owner review", async () => {
  const { writer, reviewer, store, workspaceId, detail, approve } = await setup();
  const [task] = await store.listTasks(workspaceId, {});
  await expect(reviewer.client.callTool("claim_task", { taskId: task.id })).rejects.toThrow();
  const draft = "a".repeat(3200) + " end of draft";
  const provider = vi.fn()
    .mockResolvedValueOnce(Response.json({ status: "completed", output: [{ content: [{ type: "output_text", text: draft }] }] }))
    .mockResolvedValueOnce(Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: "Corrected answer" }] }));
  expect(await runStep(reviewer.client, reviewer.config, provider)).toBe(false);
  expect(await runStep(writer.client, writer.config, provider)).toBe(true);
  expect(await runStep(writer.client, writer.config, provider)).toBe(false);
  expect(await runStep(reviewer.client, reviewer.config, provider)).toBe(true);
  expect(await runStep(reviewer.client, reviewer.config, provider)).toBe(false);
  expect(provider).toHaveBeenCalledTimes(2);
  const [[url, first], [reviewUrl, second]] = provider.mock.calls;
  expect(url).toBe("https://api.openai.com/v1/responses");
  expect(first.headers.authorization).toBe("Bearer openai-secret");
  expect(JSON.parse(first.body).input).toContain("Explain tides");
  expect(reviewUrl).toBe("https://api.anthropic.com/v1/messages");
  expect(second.headers["x-api-key"]).toBe("anthropic-secret");
  expect(JSON.parse(second.body).messages[0].content).toContain(draft);
  expect(second.body).not.toContain("secret");
  expect((await detail()).mission.status).toBe("awaiting_review");
  expect((await store.listTasks(workspaceId, {})).find((t) => t.assignedTo === reviewer.agent.id).result)
    .toBe(JSON.stringify({ text: "Corrected answer" }));
  expect((await approve()).ok).toBe(true);
  expect((await detail()).mission.status).toBe("accepted");
});

it("blocks failed calls without repeated charges or sending a partial draft", async () => {
  const { writer, reviewer, store, workspaceId } = await setup();
  const provider = vi.fn().mockResolvedValue(new Response("sensitive", { status: 429 }));
  await runStep(writer.client, writer.config, provider);
  expect((await store.listTasks(workspaceId, {}))[0].status).toBe("blocked");
  expect(await runStep(writer.client, writer.config, provider)).toBe(false);
  expect(await runStep(reviewer.client, reviewer.config, provider)).toBe(false);
  expect(provider).toHaveBeenCalledTimes(1);
});
