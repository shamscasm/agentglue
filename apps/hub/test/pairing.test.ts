import { describe, expect, it } from "vitest";
import { createD1Store } from "../src/store/d1Store.js";
import { createTestD1 } from "./testD1.js";
import { createConnectionStore } from "../src/connections/store.js";
import { createWorkStore } from "../src/work/store.js";
import { handleMcpRequest } from "../src/mcp/index.js";
import { createPairIntent } from "../src/connections/pair.js";

// Pairing over the real MCP wire: the code proves knowledge of the
// invitation, the challenge echo proves a second authenticated round trip.
// Neither step alone verifies anything.

const BASE = "https://hub.test";
let nextId = 0;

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
  const work = createWorkStore(db);
  const { workspace } = await store.createWorkspace({ name: "pair test", mode: "peer" });
  const agent = await store.createAgent(workspace.id, { name: "doggie", platform: "muse" });
  const other = await store.createAgent(workspace.id, { name: "chigger", platform: "openai" });
  return { db, store, connections, work, workspace, agent, other };
}

async function call(h: Awaited<ReturnType<typeof setup>>, token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await handleMcpRequest(post(`/mcp/${token}`, { jsonrpc: "2.0", id: ++nextId, method: "tools/call", params: { name, arguments: args } }), h.store, BASE, undefined, h.connections, h.work);
  const body = await res.json() as { result?: { isError?: boolean; content: { text: string }[] } };
  if (!body.result) throw new Error("rpc error");
  if (body.result.isError) return { error: body.result.content[0]!.text };
  return { data: JSON.parse(body.result.content[0]!.text) };
}

describe("confirm_pairing", () => {
  it("full handshake: code then challenge echo verifies the connection", async () => {
    const h = await setup();
    const intent = await createPairIntent(h.db, { workspaceId: h.workspace.id, surface: "muse", agentId: null });

    const step1 = await call(h, h.agent.token, "confirm_pairing", { code: intent.code });
    expect(step1.data?.phase).toBe("challenged");
    expect(step1.data?.echo).toBeTruthy();
    expect(step1.data?.challengeId).toBeTruthy();

    const step2 = await call(h, h.agent.token, "confirm_pairing", { challengeId: step1.data!.challengeId, echo: step1.data!.echo });
    expect(step2.data?.phase).toBe("verified");
    expect(step2.data?.surface).toBe("muse");

    // the intent is consumed: a second agent cannot redeem it
    const replay = await call(h, h.other.token, "confirm_pairing", { code: intent.code });
    expect(replay.error).toMatch(/already used|does not match/);
  });

  it("code alone verifies nothing: skipping the echo leaves the intent unverified", async () => {
    const h = await setup();
    const intent = await createPairIntent(h.db, { workspaceId: h.workspace.id, surface: "muse", agentId: null });
    await call(h, h.agent.token, "confirm_pairing", { code: intent.code });
    const row = await h.db.prepare("SELECT state FROM pair_intents WHERE id = ?").bind(intent.intentId).first<{ state: string }>();
    expect(row?.state).not.toBe("verified");
  });

  it("a wrong echo never verifies", async () => {
    const h = await setup();
    const intent = await createPairIntent(h.db, { workspaceId: h.workspace.id, surface: "muse", agentId: null });
    const step1 = await call(h, h.agent.token, "confirm_pairing", { code: intent.code });
    const step2 = await call(h, h.agent.token, "confirm_pairing", { challengeId: step1.data!.challengeId, echo: "wrong-echo" });
    expect(step2.error).toMatch(/expired|mismatched|already used/);
    const row = await h.db.prepare("SELECT state FROM pair_intents WHERE id = ?").bind(intent.intentId).first<{ state: string }>();
    expect(row?.state).not.toBe("verified");
  });

  it("challenge replay is consumed once", async () => {
    const h = await setup();
    const intent = await createPairIntent(h.db, { workspaceId: h.workspace.id, surface: "muse", agentId: null });
    const step1 = await call(h, h.agent.token, "confirm_pairing", { code: intent.code });
    await call(h, h.agent.token, "confirm_pairing", { challengeId: step1.data!.challengeId, echo: step1.data!.echo });
    const replay = await call(h, h.agent.token, "confirm_pairing", { challengeId: step1.data!.challengeId, echo: step1.data!.echo });
    expect(replay.error).toMatch(/expired|mismatched|already used/);
  });

  it("codes are workspace-scoped: a foreign workspace agent cannot redeem", async () => {
    const h = await setup();
    const ws2 = await h.store.createWorkspace({ name: "other team", mode: "peer" });
    const foreign = await h.store.createAgent(ws2.workspace.id, { name: "intruder", platform: "custom" });
    const intent = await createPairIntent(h.db, { workspaceId: h.workspace.id, surface: "muse", agentId: null });
    const res = await call(h, foreign.token, "confirm_pairing", { code: intent.code });
    expect(res.error).toMatch(/does not match/);
    // generic error: no hint that the code exists elsewhere
    expect(res.error).not.toMatch(/another workspace|foreign/);
  });

  it("identity-bound intents reject the wrong agent", async () => {
    const h = await setup();
    const intent = await createPairIntent(h.db, { workspaceId: h.workspace.id, surface: "muse", agentId: h.agent.agent.id });
    const res = await call(h, h.other.token, "confirm_pairing", { code: intent.code });
    expect(res.error).toMatch(/belongs to another connection/);
    // but the right agent can redeem
    const ok = await call(h, h.agent.token, "confirm_pairing", { code: intent.code });
    expect(ok.data?.phase).toBe("challenged");
  });

  it("expired codes fail closed", async () => {
    const h = await setup();
    const intent = await createPairIntent(h.db, { workspaceId: h.workspace.id, surface: "muse", agentId: null });
    // age the intent past expiry
    await h.db.prepare("UPDATE pair_intents SET expires_at = ? WHERE id = ?").bind(new Date(Date.now() - 1000).toISOString(), intent.intentId).run();
    const res = await call(h, h.agent.token, "confirm_pairing", { code: intent.code });
    expect(res.error).toMatch(/expired/);
  });
});
