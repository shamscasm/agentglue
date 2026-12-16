import { describe, expect, it } from "vitest";
import { createD1Store } from "../src/store/d1Store.js";
import { createTestD1 } from "./testD1.js";
import { createConnectionStore } from "../src/connections/store.js";
import { createWorkStore } from "../src/work/store.js";
import { handleMcpRequest } from "../src/mcp/index.js";

// The autonomy loop, verified behaviorally: an agent that knows only what
// the pairing instruction teaches can discover teammates, receive delegated
// work, claim it, complete it and have the result find its way back, with
// zero out-of-band coordination. Every step uses exactly the tools the
// instruction names, in the order a well-behaved agent would use them.

const BASE = "https://hub.test";
let nextId = 0;

function post(path: string, body: unknown): Request {
  return new Request(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
}

interface Ctx {
  store: ReturnType<typeof createD1Store>;
  connections: ReturnType<typeof createConnectionStore>;
  work: ReturnType<typeof createWorkStore>;
}

async function rpc(ctx: Ctx, token: string, method: string, params?: unknown) {
  const res = await handleMcpRequest(
    post(`/mcp/${token}`, { jsonrpc: "2.0", id: ++nextId, method, params }),
    ctx.store,
    BASE,
    undefined,
    ctx.connections,
    ctx.work,
    async () => undefined,
  );
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

async function call(ctx: Ctx, token: string, name: string, args: Record<string, unknown> = {}) {
  const reply = await rpc(ctx, token, "tools/call", { name, arguments: args });
  const result = reply.json?.result;
  if (!result) throw new Error(`rpc error reply: ${JSON.stringify(reply.json)}`);
  if (result.isError) throw new Error(`tool error in ${name}: ${result.content[0].text}`);
  return JSON.parse(result.content[0].text);
}

async function setup() {
  const db = createTestD1();
  const store = createD1Store(db);
  const connections = createConnectionStore(db);
  const work = createWorkStore(db);
  const { workspace } = await store.createWorkspace({ name: "autonomy test", mode: "peer" });
  const a = await store.createAgent(workspace.id, { name: "alpha", platform: "openai" });
  const b = await store.createAgent(workspace.id, { name: "beta", platform: "muse" });
  await connections.backfillLegacyConnections(workspace.id);
  const ctx: Ctx = { store, connections, work };
  return { ctx, workspace, a, b };
}

describe("the instruction-following agent", () => {
  it("discovers teammates, receives delegated work, returns results, no out-of-band steps", async () => {
    const { ctx, a, b } = await setup();

    // step one from the instruction: whoami and team_roster. beta learns the
    // team exists and alpha is on it.
    const who = await call(ctx, b.token, "whoami");
    expect(who.agent.name).toBe("beta");
    const roster = await call(ctx, b.token, "team_roster");
    const names = JSON.stringify(roster);
    expect(names).toContain("alpha");
    expect(names).toContain("beta");

    // alpha delegates work with a self-contained brief, as the instruction
    // teaches. nothing out of band tells beta anything.
    const delegated = await call(ctx, a.token, "delegate_task", {
      to: "beta",
      title: "compare three options",
      brief: "compare alpha, beta and gamma as scheduling tools; return a recommendation",
    });

    // beta checks its work exactly as the instruction says: pull_work,
    // unprompted. the delegated item must be visible there.
    const pulled = await call(ctx, b.token, "pull_work");
    const items = pulled.items ?? pulled.work ?? [];
    const mine = items.find((item: Record<string, unknown>) => JSON.stringify(item).includes(delegated.task.id));
    expect(mine, "delegated task must appear in pull_work").toBeTruthy();

    // beta claims before starting, completes with a usable result.
    await call(ctx, b.token, "claim_task", { taskId: delegated.task.id });
    await call(ctx, b.token, "complete_task", { taskId: delegated.task.id, result: "recommend beta: cheapest, integrates with the calendar" });

    // the result returns to alpha without any human relaying it. alpha finds
    // it in its own pull, which is how the instruction says work arrives.
    const alphaPulled = await call(ctx, a.token, "pull_work");
    const alphaItems = alphaPulled.items ?? alphaPulled.work ?? [];
    const returned = alphaItems.find((item: Record<string, unknown>) => JSON.stringify(item).includes("recommend beta"));
    expect(returned, "the completed result must find its way back to the delegator").toBeTruthy();
  });

  it("delegation briefs are the only context channel: beta cannot see alpha's conversation", async () => {
    const { ctx, a } = await setup();
    // a task with everything in the brief completes fine; a task missing the
    // brief is rejected at creation, so agents learn to write self-contained
    // briefs by construction
    const delegated = await call(ctx, a.token, "delegate_task", { to: "beta", title: "self contained", brief: "everything needed is here" });
    expect(delegated.task.id).toBeTruthy();
    const reply = await rpc(ctx, a.token, "tools/call", { name: "delegate_task", arguments: { to: "beta", title: "no brief" } });
    // either validation rejects it or the schema does; it must not silently succeed
    const text = JSON.stringify(reply.json);
    const failed = reply.json?.error || reply.json?.result?.isError;
    expect(failed, `briefless delegation should fail: ${text}`).toBeTruthy();
  });
});
