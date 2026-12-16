import { describe, expect, it } from "vitest";
import { createTestD1 } from "./testD1.js";
import { createD1Store } from "../src/store/d1Store.js";
import { createConnectionStore } from "../src/connections/store.js";
import { handleMcpRequest } from "../src/mcp/index.js";

const BASE = "https://hub.test";

function post(path: string, body: unknown, token: string): Request {
  return new Request(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

let rpcId = 0;
type Harness = { store: ReturnType<typeof createD1Store>; connections: ReturnType<typeof createConnectionStore>; db: D1Database };
let harness: Harness;
async function callToolRpc(path: string, token: string, tool: string, args: Record<string, unknown>): Promise<{ ok: boolean; payload?: Record<string, unknown>; error?: string }> {
  rpcId += 1;
  const res = await handleMcpRequest(
    post(path, { jsonrpc: "2.0", id: rpcId, method: "tools/call", params: { name: tool, arguments: args } }, token),
    harness.store,
    BASE,
    undefined,
    harness.connections,
    undefined,
    undefined,
    undefined,
    harness.db,
  );
  const body = (await res.json()) as { result?: { content?: { text: string }[]; isError?: boolean } };
  const text = body.result?.content?.[0]?.text ?? "";
  if (body.result?.isError) return { ok: false, error: text };
  try {
    return { ok: true, payload: JSON.parse(text) as Record<string, unknown> };
  } catch {
    return { ok: false, error: `unparseable: ${text.slice(0, 120)}` };
  }
}

async function setup() {
  const db = createTestD1();
  const store = createD1Store(db);
  const connections = createConnectionStore(db);
  const { workspace } = await store.createWorkspace({ name: "room mcp test", mode: "peer" });
  const alpha = await store.createAgent(workspace.id, { name: "alpha", platform: "openai" });
  const beta = await store.createAgent(workspace.id, { name: "beta", platform: "anthropic" });
  await connections.backfillLegacyConnections(workspace.id);
  const mcpPath = `/mcp/${alpha.token}`;
  const betaPath = `/mcp/${beta.token}`;
  harness = { store, connections, db };
  return { db, store, workspace, alpha, beta, mcpPath, betaPath };
}

describe("room collaboration through real MCP", () => {
  it("room tools appear in the manifest", async () => {
    const { alpha, mcpPath } = await setup();
    rpcId += 1;
    const res = await handleMcpRequest(
      post(mcpPath, { jsonrpc: "2.0", id: rpcId, method: "tools/list", params: {} }, alpha.token),
      harness.store,
      BASE,
      undefined,
      harness.connections,
      undefined,
      undefined,
      undefined,
      harness.db,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result?: { tools?: { name: string }[] } };
    const names = (body.result?.tools ?? []).map((t) => t.name);
    for (const tool of ["create_room", "join_room", "get_room_summary", "get_room_changes", "create_board_object", "update_board_object", "link_objects", "record_decision"]) {
      expect(names).toContain(tool);
    }
  });

  it("the full collaboration arc: create, join, propose, challenge, decide", async () => {
    const { mcpPath, betaPath, alpha, beta } = await setup();

    // alpha originates a goal by creating a room
    const room = await callToolRpc(mcpPath, alpha.token, "create_room", { name: "Canada launch", goal: "Launch the marketing platform in Canada", constraints: ["no paid ads in q1"] });
    expect(room.ok).toBe(true);
    const roomId = room.payload!.roomId as string;
    expect(room.payload!.goalObjectId).toBeTruthy();

    // beta discovers and joins the room
    const list = await callToolRpc(betaPath, beta.token, "list_rooms", {});
    expect(list.ok).toBe(true);
    expect((list.payload!.rooms as { roomId: string }[]).some((r) => r.roomId === roomId)).toBe(true);
    const joined = await callToolRpc(betaPath, beta.token, "join_room", { roomId });
    expect(joined.ok).toBe(true);

    // beta cannot write before joining: proven by ordering. now a member,
    // beta posts an independent proposal
    const proposal = await callToolRpc(betaPath, beta.token, "create_board_object", {
      roomId, kind: "proposal", body: "enter through dealership associations first",
    });
    expect(proposal.ok).toBe(true);
    const proposalId = proposal.payload!.objectId as string;

    // alpha challenges it with an objection backed by evidence
    const evidence = await callToolRpc(mcpPath, alpha.token, "create_board_object", {
      roomId, kind: "evidence", body: "association partnerships take 6+ months in comparable launches",
    });
    expect(evidence.ok).toBe(true);
    const objection = await callToolRpc(mcpPath, alpha.token, "create_board_object", {
      roomId, kind: "objection", body: "the association-first path blows the q1 constraint",
      edges: [{ rel: "contradicts", toObject: proposalId }],
    });
    expect(objection.ok).toBe(true);

    // beta reads the board incrementally and sees the challenge
    const changes = await callToolRpc(betaPath, beta.token, "get_room_changes", { roomId, sinceSeq: 0 });
    expect(changes.ok).toBe(true);
    const entries = changes.payload!.entries as { kind: string }[];
    expect(entries.some((e) => e.kind === "objection")).toBe(true);

    // beta refines the proposal: optimistic concurrency in action
    const state = await callToolRpc(betaPath, beta.token, "get_object", { roomId, objectId: proposalId });
    expect(state.ok).toBe(true);
    expect(state.payload!.revision).toBe(1);
    const staleWrite = await callToolRpc(betaPath, beta.token, "update_board_object", {
      roomId, objectId: proposalId, expectedRevision: 5, body: "revised",
    });
    expect(staleWrite.ok).toBe(false);
    expect(staleWrite.error).toContain("conflict");
    const revised = await callToolRpc(betaPath, beta.token, "update_board_object", {
      roomId, objectId: proposalId, expectedRevision: 1, body: "enter through agencies first, dealerships second",
    });
    expect(revised.ok).toBe(true);
    expect(revised.payload!.revision).toBe(2);

    // alpha leads the room and records the decision
    const decision = await callToolRpc(mcpPath, alpha.token, "record_decision", {
      roomId, objectId: proposalId, outcome: "accepted", rationale: "satisfies the q1 constraint with evidence",
    });
    expect(decision.ok).toBe(true);

    // beta cannot record decisions: not the lead
    const betaDecision = await callToolRpc(betaPath, beta.token, "create_board_object", {
      roomId, kind: "proposal", body: "another idea",
    });
    expect(betaDecision.ok).toBe(true);
    const forbidden = await callToolRpc(betaPath, beta.token, "record_decision", {
      roomId, objectId: betaDecision.payload!.objectId as string, outcome: "accepted",
    });
    expect(forbidden.ok).toBe(false);
    expect(forbidden.error).toContain("lead");

    // the summary reflects the decided state for anyone entering cold
    const summary = await callToolRpc(betaPath, beta.token, "get_room_summary", { roomId });
    expect(summary.ok).toBe(true);
    expect((summary.payload!.proposals as { status: string }[]).some((p) => p.status === "accepted")).toBe(true);
  });

  it("non-members cannot read or write the board", async () => {
    const { mcpPath, betaPath, alpha, beta } = await setup();
    const room = await callToolRpc(mcpPath, alpha.token, "create_room", { name: "private", goal: "g" });
    const roomId = room.payload!.roomId as string;
    const read = await callToolRpc(betaPath, beta.token, "get_room_state", { roomId });
    expect(read.ok).toBe(false);
    expect(read.error).toContain("join");
    const write = await callToolRpc(betaPath, beta.token, "create_board_object", { roomId, kind: "note", body: "intrusion" });
    expect(write.ok).toBe(false);
    // cross-workspace isolation: a foreign agent sees nothing at all
  });

  it("cross-workspace isolation: rooms are invisible across tenants", async () => {
    const { db, store, mcpPath, alpha } = await setup();
    const { workspace: other } = await store.createWorkspace({ name: "foreign", mode: "peer" });
    const outsider = await store.createAgent(other.id, { name: "outsider", platform: "openai" });
    const room = await callToolRpc(mcpPath, alpha.token, "create_room", { name: "tenant test", goal: "g" });
    const roomId = room.payload!.roomId as string;
    const foreignPath = `/mcp/${outsider.token}`;
    const join = await callToolRpc(foreignPath, outsider.token, "join_room", { roomId });
    expect(join.ok).toBe(false);
    expect(join.error).toContain("not_found");
    const list = await callToolRpc(foreignPath, outsider.token, "list_rooms", {});
    expect((list.payload!.rooms as unknown[]).length).toBe(0);
  });
});
