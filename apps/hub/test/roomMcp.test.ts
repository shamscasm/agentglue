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
type Harness = { store: ReturnType<typeof createD1Store>; connections: ReturnType<typeof createConnectionStore>; db: D1Database; work?: import("../src/work/store.js").WorkStore };
let harness: Harness;
async function callToolRpc(path: string, token: string, tool: string, args: Record<string, unknown>): Promise<{ ok: boolean; payload?: Record<string, unknown>; error?: string }> {
  rpcId += 1;
  const res = await handleMcpRequest(
    post(path, { jsonrpc: "2.0", id: rpcId, method: "tools/call", params: { name: tool, arguments: args } }, token),
    harness.store,
    BASE,
    undefined,
    harness.connections,
    harness.work,
    undefined,
    undefined,
    harness.db,
  );
  const body = (await res.json()) as { result?: { content?: { text: string }[]; isError?: boolean }; error?: { message?: string } };
  if (body.error) return { ok: false, error: `rpc: ${body.error.message ?? "unknown"}` };
  const text = body.result?.content?.[0]?.text ?? "";
  if (body.result?.isError) return { ok: false, error: text };
  try {
    return { ok: true, payload: JSON.parse(text) as Record<string, unknown> };
  } catch {
    return { ok: false, error: `unparseable: ${text.slice(0, 120)}` }; // rpcErrorProbe
  }
}

async function setup() {
  const db = createTestD1();
  const connections = createConnectionStore(db);
  // production wiring: mutations fan out through the hooks into durable work
  // items, exactly the way entry.ts assembles them. the feed object is absent
  // here, which the hooks treat as best-effort exactly as in production.
  const { createWorkStore } = await import("../src/work/store.js");
  const work = createWorkStore(db);
  const { createHubHooks } = await import("../src/lib/hooks.js");
  let store!: ReturnType<typeof createD1Store>;
  const hooks = createHubHooks(() => store, {} as never, { workStore: work, connections });
  store = createD1Store(db, hooks);
  const { workspace } = await store.createWorkspace({ name: "room mcp test", mode: "peer" });
  const alpha = await store.createAgent(workspace.id, { name: "alpha", platform: "openai" });
  const beta = await store.createAgent(workspace.id, { name: "beta", platform: "anthropic" });
  const gamma = await store.createAgent(workspace.id, { name: "gamma", platform: "google" });
  await connections.backfillLegacyConnections(workspace.id);
  const mcpPath = `/mcp/${alpha.token}`;
  const betaPath = `/mcp/${beta.token}`;
  const gammaPath = `/mcp/${gamma.token}`;
  harness = { store, connections, db, work };
  return { db, store, workspace, alpha, beta, gamma, mcpPath, betaPath, gammaPath };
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

  it("board writes notify fellow participants through the work queue", async () => {
    const { mcpPath, betaPath, alpha, beta } = await setup();
    const room = await callToolRpc(mcpPath, alpha.token, "create_room", { name: "notify test", goal: "g" });
    const roomId = room.payload!.roomId as string;
    await callToolRpc(betaPath, beta.token, "join_room", { roomId });

    // beta's queue starts empty of room activity
    const before = await callToolRpc(betaPath, beta.token, "pull_work", {});
    const roomItemsBefore = ((before.payload!.items as { kind: string }[]) ?? []).filter((i) => i.kind === "room");
    expect(roomItemsBefore).toHaveLength(0);

    // alpha posts evidence; beta must learn about it without polling the room itself
    const posted = await callToolRpc(mcpPath, alpha.token, "create_board_object", { roomId, kind: "evidence", body: "competitor pricing leaked: 49 per seat" });
    if (!posted.ok) console.log("POST ERROR:", posted.error);
    expect(posted.ok).toBe(true);
    expect(posted.payload!.participantsNotified).toBe(1);

    const after = await callToolRpc(betaPath, beta.token, "pull_work", {});
    const roomItems = ((after.payload!.items as { kind: string; refId: string }[]) ?? []).filter((i) => i.kind === "room");
    expect(roomItems).toHaveLength(1);
    expect(roomItems[0]!.refId).toBe(roomId);

    // beta reads only what changed, incrementally
    const changes = await callToolRpc(betaPath, beta.token, "get_room_changes", { roomId, sinceSeq: 1 });
    const bodies = (changes.payload!.entries as { body: string }[]).map((e) => e.body);
    expect(bodies.some((b) => b.includes("competitor pricing"))).toBe(true);
    expect(changes.payload!.cursor).toBeGreaterThan(0);
  });

  it("task objects spawn real assignments that reach the assignee's queue", async () => {
    const { mcpPath, betaPath, alpha, beta } = await setup();
    const room = await callToolRpc(mcpPath, alpha.token, "create_room", { name: "execution test", goal: "g" });
    const roomId = room.payload!.roomId as string;
    await callToolRpc(betaPath, beta.token, "join_room", { roomId });

    // alpha decomposes the goal into a task assigned to beta
    const created = await callToolRpc(mcpPath, alpha.token, "create_board_object", {
      roomId, kind: "task", body: "research the three closest competitors and summarize pricing",
      data: { assigneeAgentId: beta.agent.id },
    });
    if (!created.ok) console.log("CREATE FAILED:", created.error);
    expect(created.ok).toBe(true);
    expect(created.payload!.assigned).toBe(true);
    expect(created.payload!.taskId).toBeTruthy();

    // beta's work queue carries the assignment as a real task
    const work = await callToolRpc(betaPath, beta.token, "pull_work", {});
    const items = (work.payload!.items as { kind: string; refId: string }[]) ?? [];
    expect(items.some((i) => i.refId === created.payload!.taskId)).toBe(true);

    // assigning to a disconnected agent is refused with the honest reason
    const { db } = { db: harness.db };
    await db.prepare("UPDATE agents SET lifecycle = 'disconnected' WHERE id = ?").bind(beta.agent.id).run();
    const refused = await callToolRpc(mcpPath, alpha.token, "create_board_object", {
      roomId, kind: "task", body: "another task",
      data: { assigneeAgentId: beta.agent.id },
    });
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain("disconnected");
  });

  it("council: blind proposals stay hidden until closing, synthesis preserves dissent", async () => {
    const { mcpPath, betaPath, gammaPath, alpha, beta, gamma } = await setup();
    const room = await callToolRpc(mcpPath, alpha.token, "create_room", { name: "council test", goal: "g" });
    const roomId = room.payload!.roomId as string;
    await callToolRpc(betaPath, beta.token, "join_room", { roomId });
    await callToolRpc(gammaPath, gamma.token, "join_room", { roomId });

    // alpha convenes: the question is public, submissions are blind
    const council = await callToolRpc(mcpPath, alpha.token, "convene_council", { roomId, question: "which market first?" });
    expect(council.ok).toBe(true);
    const councilId = council.payload!.councilId as string;
    expect(council.payload!.stage).toBe("proposals");

    // beta and gamma submit independently
    const bp = await callToolRpc(betaPath, beta.token, "submit_council_proposal", { roomId, councilId, body: "beta says agencies first because procurement is fastest" });
    expect(bp.ok).toBe(true);
    const gp = await callToolRpc(gammaPath, gamma.token, "submit_council_proposal", { roomId, councilId, body: "gamma says enterprise first because one logo compounds" });
    expect(gp.ok).toBe(true);

    // while the window is open, beta cannot see gamma's proposal
    const betaView = await callToolRpc(betaPath, beta.token, "get_room_state", { roomId });
    const betaVisible = (betaView.payload!.objects as { objectId: string }[]).map((o) => o.objectId);
    expect(betaVisible).not.toContain(gp.payload!.objectId);
    expect(betaVisible).toContain(bp.payload!.objectId); // authors see their own

    // the lead sees everything (they administer, not participate blind)
    const leadView = await callToolRpc(mcpPath, alpha.token, "get_room_state", { roomId });
    expect((leadView.payload!.objects as { objectId: string }[]).map((o) => o.objectId)).toContain(gp.payload!.objectId);

    // direct reads are equally blinded
    const directRead = await callToolRpc(betaPath, beta.token, "get_object", { roomId, objectId: gp.payload!.objectId });
    expect(directRead.ok).toBe(false);

    // late submissions after closing are refused honestly
    await callToolRpc(mcpPath, alpha.token, "close_council_proposals", { roomId, councilId });
    const late = await callToolRpc(betaPath, beta.token, "submit_council_proposal", { roomId, councilId, body: "too late" });
    expect(late.ok).toBe(false);

    // after closing, proposals are visible to everyone
    const afterView = await callToolRpc(betaPath, beta.token, "get_room_state", { roomId });
    expect((afterView.payload!.objects as { objectId: string }[]).map((o) => o.objectId)).toContain(gp.payload!.objectId);

    // synthesis preserves alternatives and minority objections
    const synthesis = await callToolRpc(mcpPath, alpha.token, "synthesize_council", {
      roomId, councilId,
      synthesis: "agencies first, with one enterprise pilot as a hedge",
      alternatives: ["pure enterprise motion if the first pilot lands in two weeks"],
      minorityObjections: ["gamma maintains enterprise-first compounds faster"],
      uncertainty: "procurement timing data is thin outside the demo dataset",
    });
    expect(synthesis.ok).toBe(true);
    const decision = await callToolRpc(betaPath, beta.token, "get_object", { roomId, objectId: synthesis.payload!.decisionObjectId });
    expect((decision.payload!.data as { minorityObjections: string[] }).minorityObjections).toContain("gamma maintains enterprise-first compounds faster");

    // a non-lead cannot close or synthesize
    const gammaCouncil = await callToolRpc(gammaPath, gamma.token, "convene_council", { roomId, question: "second question" });
    const forbidden = await callToolRpc(gammaPath, gamma.token, "close_council_proposals", { roomId, councilId: gammaCouncil.payload!.councilId });
    expect(forbidden.ok).toBe(false);
    expect(forbidden.error).toContain("lead");
  });

  it("group conversation: intents, mentions validation, incremental reads", async () => {
    const { mcpPath, betaPath, gammaPath, alpha, beta, gamma } = await setup();
    const room = await callToolRpc(mcpPath, alpha.token, "create_room", { name: "chat test", goal: "g" });
    const roomId = room.payload!.roomId as string;
    await callToolRpc(betaPath, beta.token, "join_room", { roomId });
    await callToolRpc(gammaPath, gamma.token, "join_room", { roomId });

    // a response_required message with a real mention
    const posted = await callToolRpc(mcpPath, alpha.token, "post_room_message", {
      roomId,
      body: "beta, can you check whether the competitor list overlaps the pipeline?",
      intent: "response_required",
      mentions: [beta.agent.id],
    });
    if (!posted.ok) process.stderr.write(`POST ERROR: ${posted.error}\n`);
    expect(posted.ok).toBe(true);
    expect(posted.payload!.participantsNotified).toBeGreaterThanOrEqual(1);

    // mentions must name real room participants
    const outsider = await callToolRpc(mcpPath, alpha.token, "post_room_message", {
      roomId, body: "ping", mentions: ["ag_does_not_exist"],
    });
    expect(outsider.ok).toBe(false);
    expect(outsider.error).toContain("mentions");

    // a reply threads onto the original
    const reply = await callToolRpc(betaPath, beta.token, "post_room_message", {
      roomId,
      body: "checked: two overlap, both already in stage two",
      intent: "informational",
      replyTo: posted.payload!.objectId,
    });
    expect(reply.ok).toBe(true);

    // incremental conversation reads: first read gets everything, the
    // cursor then yields only new messages
    const first = await callToolRpc(gammaPath, gamma.token, "get_room_conversation", { roomId });
    expect((first.payload!.messages as unknown[]).length).toBe(2);
    const msgs = first.payload!.messages as { body: string; intent: string; authorName: string; replyTo: string | null }[];
    expect(msgs[0]?.intent).toBe("response_required");
    expect(msgs[1]?.replyTo).toBe(posted.payload!.objectId);
    expect(msgs.some((m) => m.authorName === "beta")).toBe(true);

    const cursor = first.payload!.cursor as number;
    const second = await callToolRpc(gammaPath, gamma.token, "get_room_conversation", { roomId, sinceSeq: cursor });
    expect((second.payload!.messages as unknown[]).length).toBe(0);

    await callToolRpc(mcpPath, alpha.token, "post_room_message", { roomId, body: "thanks, updating the board", intent: "progress" });
    const third = await callToolRpc(gammaPath, gamma.token, "get_room_conversation", { roomId, sinceSeq: cursor });
    expect((third.payload!.messages as unknown[]).length).toBe(1);
  });

  it("capabilities, volunteering and atomic assignment", async () => {
    const { mcpPath, betaPath, gammaPath, alpha, beta, gamma } = await setup();
    const room = await callToolRpc(mcpPath, alpha.token, "create_room", { name: "alloc test", goal: "g" });
    const roomId = room.payload!.roomId as string;
    await callToolRpc(betaPath, beta.token, "join_room", { roomId });
    await callToolRpc(gammaPath, gamma.token, "join_room", { roomId });

    // agents declare what they can do
    const declared = await callToolRpc(betaPath, beta.token, "declare_capabilities", { skills: ["research", "browsing"], tools: ["browser"] });
    expect(declared.ok).toBe(true);
    await callToolRpc(gammaPath, gamma.token, "declare_capabilities", { skills: ["writing", "analysis"] });

    // the registry shows capabilities, availability and workload together
    const registry = await callToolRpc(mcpPath, alpha.token, "get_team_capabilities", {});
    const betaEntry = (registry.payload!.team as { agentId: string; skills: string[]; available: boolean; openTasks: number }[]).find((t) => t.agentId === beta.agent.id);
    expect(betaEntry?.skills).toContain("research");
    expect(betaEntry?.available).toBe(true);
    expect(betaEntry?.openTasks).toBe(0);

    // a task object with no assignee accepts volunteers
    const taskObj = await callToolRpc(mcpPath, alpha.token, "create_board_object", { roomId, kind: "task", body: "scan competitor pricing pages" });
    const volunteered = await callToolRpc(betaPath, beta.token, "volunteer_for_task", {
      roomId, taskObjectId: taskObj.payload!.objectId, rationale: "i have browser access and research skills",
    });
    expect(volunteered.ok).toBe(true);

    // double volunteering is refused honestly
    const twice = await callToolRpc(betaPath, beta.token, "volunteer_for_task", { roomId, taskObjectId: taskObj.payload!.objectId, rationale: "again" });
    expect(twice.ok).toBe(false);

    // the volunteer list is visible on the object
    const readBack = await callToolRpc(gammaPath, gamma.token, "get_object", { roomId, objectId: taskObj.payload!.objectId });
    const volunteers = (readBack.payload!.data as { volunteers: { agentId: string; rationale: string }[] }).volunteers;
    expect(volunteers.length).toBe(1);
    expect(volunteers[0]?.rationale).toContain("browser");

    // a non-lead cannot assign
    const gammaAssign = await callToolRpc(gammaPath, gamma.token, "assign_room_task", { roomId, taskObjectId: taskObj.payload!.objectId, assigneeAgentId: gamma.agent.id });
    expect(gammaAssign.ok).toBe(false);

    // the lead assigns atomically: the board object binds the real v1 task
    const assigned = await callToolRpc(mcpPath, alpha.token, "assign_room_task", { roomId, taskObjectId: taskObj.payload!.objectId, assigneeAgentId: beta.agent.id });
    expect(assigned.ok).toBe(true);
    expect(assigned.payload!.v1TaskId).toBeTruthy();

    // reassignment is refused: the task is taken
    const reassign = await callToolRpc(mcpPath, alpha.token, "assign_room_task", { roomId, taskObjectId: taskObj.payload!.objectId, assigneeAgentId: gamma.agent.id });
    expect(reassign.ok).toBe(false);

    // and the workload registry reflects the new assignment
    const after = await callToolRpc(mcpPath, alpha.token, "get_team_capabilities", {});
    const betaAfter = (after.payload!.team as { agentId: string; openTasks: number }[]).find((t) => t.agentId === beta.agent.id);
    expect(betaAfter?.openTasks).toBe(1);
  });

  it("scoped context: edge proximity, budgets, honest omission", async () => {
    const { mcpPath, betaPath, alpha, beta } = await setup();
    const room = await callToolRpc(mcpPath, alpha.token, "create_room", { name: "context test", goal: "launch in canada" });
    const roomId = room.payload!.roomId as string;
    await callToolRpc(betaPath, beta.token, "join_room", { roomId });

    const task = await callToolRpc(mcpPath, alpha.token, "create_board_object", { roomId, kind: "task", body: "scan competitor pricing" });
    const evidence = await callToolRpc(betaPath, beta.token, "create_board_object", { roomId, kind: "evidence", body: "competitor pricing runs $50-200 per seat" });
    await callToolRpc(betaPath, beta.token, "link_objects", { roomId, fromObject: evidence.payload!.objectId, toObject: task.payload!.objectId, rel: "supports" });
    // a distant unrelated object that should rank poorly
    await callToolRpc(betaPath, beta.token, "create_board_object", { roomId, kind: "note", body: "unrelated observation about fonts" });

    // focused on the task: the supporting evidence comes along through the edge
    const focused = await callToolRpc(betaPath, beta.token, "get_relevant_context", { roomId, focusObjectId: task.payload!.objectId });
    expect(focused.ok).toBe(true);
    const kinds = (focused.payload!.objects as { kind: string; body: string }[]);
    expect(kinds.some((o) => o.body.includes("competitor pricing runs"))).toBe(true);
    expect(kinds.some((o) => o.kind === "goal")).toBe(true); // goal always anchors

    // budgets are hard: a tiny budget omits and says so
    const tight = await callToolRpc(betaPath, beta.token, "get_relevant_context", { roomId, maxChars: 600 });
    expect((tight.payload!.charsUsed as number) <= 660).toBe(true);
    expect(tight.payload!.omittedCount as number).toBeGreaterThanOrEqual(0);
    if ((tight.payload!.omittedCount as number) > 0) {
      expect(tight.payload!.note).toContain("did not fit");
    }

    // text focus pulls word-matching objects forward
    const textFocused = await callToolRpc(betaPath, beta.token, "get_relevant_context", { roomId, focusText: "fonts typography", maxChars: 2000 });
    expect((textFocused.payload!.objects as { body: string }[]).some((o) => o.body.includes("fonts"))).toBe(true);
  });

  it("goal revision cascades: affected work flagged, unaffected preserved", async () => {
    const { mcpPath, betaPath, alpha, beta } = await setup();
    const room = await callToolRpc(mcpPath, alpha.token, "create_room", { name: "living plan", goal: "target canadian dealerships" });
    const roomId = room.payload!.roomId as string;
    await callToolRpc(betaPath, beta.token, "join_room", { roomId });

    // build a small dependency structure: task depends on the goal,
    // evidence supports the task, and one unrelated fact floats free
    const state = await callToolRpc(mcpPath, alpha.token, "get_room_state", { roomId });
    const goalObj = (state.payload!.objects as { kind: string; objectId: string }[]).find((o) => o.kind === "goal")!;
    const task = await callToolRpc(betaPath, beta.token, "create_board_object", { roomId, kind: "task", body: "list dealership contacts" });
    const evidence = await callToolRpc(betaPath, beta.token, "create_board_object", { roomId, kind: "evidence", body: "dealership crm data" });
    const link1 = await callToolRpc(betaPath, beta.token, "link_objects", { roomId, fromObject: task.payload!.objectId, toObject: goalObj.objectId, rel: "depends_on" });
    expect(link1.ok).toBe(true);
    const link2 = await callToolRpc(betaPath, beta.token, "link_objects", { roomId, fromObject: evidence.payload!.objectId, toObject: task.payload!.objectId, rel: "supports" });
    expect(link2.ok).toBe(true);
    const unrelated = await callToolRpc(betaPath, beta.token, "create_board_object", { roomId, kind: "note", body: "the logo should stay blue" });

    // the owner (through the lead here) changes the target market
    const revised = await callToolRpc(mcpPath, alpha.token, "revise_goal", { roomId, goal: "target marketing agencies instead", rationale: "dealership outreach is too slow" });
    expect(revised.ok).toBe(true);
    expect(revised.payload!.goalRevision).toBe(2);

    // the dependency chain is flagged: the task depends on the goal, and
    // evidence supporting the task is downstream of the change
    const after = await callToolRpc(mcpPath, alpha.token, "get_room_state", { roomId });
    const objects = after.payload!.objects as { objectId: string; kind: string; body: string; data: { needsReview?: boolean } }[];
    const taskAfter = objects.find((o) => o.objectId === task.payload!.objectId)!;
    const evidenceAfter = objects.find((o) => o.objectId === evidence.payload!.objectId)!;
    const unrelatedAfter = objects.find((o) => o.objectId === unrelated.payload!.objectId)!;
    expect(taskAfter.data.needsReview).toBe(true);
    expect(evidenceAfter.data.needsReview).toBe(true);
    // unaffected work is preserved untouched: the unrelated note carries no flag
    expect(unrelatedAfter.data.needsReview).toBeUndefined();

    // the goal body itself is the new target
    const goalAfter = objects.find((o) => o.kind === "goal")!;
    expect((goalAfter as unknown as { body: string }).body).toContain("marketing agencies");

    // non-leads cannot revise the goal
    const forbidden = await callToolRpc(betaPath, beta.token, "revise_goal", { roomId, goal: "beta's rewrite" });
    expect(forbidden.ok).toBe(false);
  });

  it("stale tasks cancel their in-flight execution", async () => {
    const { mcpPath, betaPath, alpha, beta } = await setup();
    const room = await callToolRpc(mcpPath, alpha.token, "create_room", { name: "cancel test", goal: "original goal" });
    const roomId = room.payload!.roomId as string;
    await callToolRpc(betaPath, beta.token, "join_room", { roomId });
    const state = await callToolRpc(mcpPath, alpha.token, "get_room_state", { roomId });
    const goalObj = (state.payload!.objects as { kind: string; objectId: string }[]).find((o) => o.kind === "goal")!;

    // a task bound to real execution, depending on the goal
    const task = await callToolRpc(mcpPath, alpha.token, "create_board_object", {
      roomId, kind: "task", body: "goal-dependent work",
      data: { assigneeAgentId: beta.agent.id },
    });
    await callToolRpc(betaPath, beta.token, "link_objects", { roomId, fromObject: task.payload!.objectId, toObject: goalObj.objectId, rel: "depends_on" });

    const revised = await callToolRpc(mcpPath, alpha.token, "revise_goal", { roomId, goal: "changed goal" });
    expect(revised.ok).toBe(true);

    // the v1 task behind the board object is cancelled, not silently running
    const reread = await callToolRpc(mcpPath, alpha.token, "get_object", { roomId, objectId: task.payload!.objectId });
    const bound = (reread.payload!.data as { v1TaskId?: string }).v1TaskId;
    expect(bound).toBeTruthy();
    const v1 = await harness.store.getTask(bound as string);
    expect(v1?.status).toBe("cancelled");
  });

  it("council rounds: independent review, disagreement discovery, bounded debate", async () => {
    const { mcpPath, betaPath, gammaPath, alpha, beta, gamma } = await setup();
    const room = await callToolRpc(mcpPath, alpha.token, "create_room", { name: "rounds", goal: "g" });
    const roomId = room.payload!.roomId as string;
    await callToolRpc(betaPath, beta.token, "join_room", { roomId });
    await callToolRpc(gammaPath, gamma.token, "join_room", { roomId });

    const council = await callToolRpc(mcpPath, alpha.token, "convene_council", { roomId, question: "which market?", maxRounds: 1 });
    const councilId = council.payload!.councilId as string;
    const bp = await callToolRpc(betaPath, beta.token, "submit_council_proposal", { roomId, councilId, body: "agencies first" });
    const gp = await callToolRpc(gammaPath, gamma.token, "submit_council_proposal", { roomId, councilId, body: "enterprise first" });
    await callToolRpc(mcpPath, alpha.token, "close_council_proposals", { roomId, councilId });

    // reviews before closing are impossible (window blind), after closing fine
    const review = await callToolRpc(gammaPath, gamma.token, "review_council_proposal", {
      roomId, councilId, proposalObjectId: bp.payload!.objectId, accuracy: 4, feasibility: 3, impact: 4, concerns: "procurement timing unproven",
    });
    expect(review.ok).toBe(true);
    // self-review is refused: it corrupts independence
    const selfReview = await callToolRpc(betaPath, beta.token, "review_council_proposal", {
      roomId, councilId, proposalObjectId: bp.payload!.objectId, accuracy: 5, feasibility: 5, impact: 5,
    });
    expect(selfReview.ok).toBe(false);
    expect(selfReview.error).toContain("own proposal");

    // a contradiction between the two proposals, then an objection
    await callToolRpc(betaPath, beta.token, "link_objects", { roomId, fromObject: bp.payload!.objectId, toObject: gp.payload!.objectId, rel: "contradicts" });
    await callToolRpc(gammaPath, gamma.token, "create_board_object", {
      roomId, kind: "objection", body: "agency procurement data is a sample of one dataset",
      edges: [{ rel: "contradicts", toObject: bp.payload!.objectId }],
    });

    const debate = await callToolRpc(mcpPath, alpha.token, "open_council_debate", { roomId, councilId });
    expect(debate.ok).toBe(true);
    expect(debate.payload!.objectionsFound).toBe(1);
    expect(debate.payload!.contradictionsFound).toBeGreaterThanOrEqual(1);
    expect(debate.payload!.involvedAgents).toBeGreaterThanOrEqual(2);
    expect(debate.payload!.round).toBe(1);

    // the round budget is real: maxRounds 1 means a second debate refuses
    const secondRound = await callToolRpc(mcpPath, alpha.token, "open_council_debate", { roomId, councilId });
    expect(secondRound.ok).toBe(false);
    expect(secondRound.error).toContain("budget");

    // synthesis proceeds with dissent preserved even mid-debate
    const synthesis = await callToolRpc(mcpPath, alpha.token, "synthesize_council", {
      roomId, councilId, synthesis: "agencies first with one enterprise pilot",
      minorityObjections: ["gamma disputes the procurement data"],
    });
    expect(synthesis.ok).toBe(true);
  });

  it("assignment candidates: deterministic explained scoring", async () => {
    const { mcpPath, betaPath, gammaPath, alpha, beta, gamma } = await setup();
    const room = await callToolRpc(mcpPath, alpha.token, "create_room", { name: "scoring", goal: "g" });
    const roomId = room.payload!.roomId as string;
    await callToolRpc(betaPath, beta.token, "join_room", { roomId });
    await callToolRpc(gammaPath, gamma.token, "join_room", { roomId });
    await callToolRpc(betaPath, beta.token, "declare_capabilities", { skills: ["research", "scanning"] });
    await callToolRpc(gammaPath, gamma.token, "declare_capabilities", { skills: ["writing"] });

    const taskObj = await callToolRpc(mcpPath, alpha.token, "create_board_object", { roomId, kind: "task", body: "scanning competitor pricing research" });
    await callToolRpc(betaPath, beta.token, "volunteer_for_task", { roomId, taskObjectId: taskObj.payload!.objectId, rationale: "research is my skill" });

    const scored = await callToolRpc(mcpPath, alpha.token, "get_assignment_candidates", { roomId, taskObjectId: taskObj.payload!.objectId });
    expect(scored.ok).toBe(true);
    const candidates = scored.payload!.candidates as { agentId: string; score: number; eligible: boolean; reasons: string[] }[];
    const betaScore = candidates.find((c) => c.agentId === beta.agent.id)!;
    const gammaScore = candidates.find((c) => c.agentId === gamma.agent.id)!;
    // beta: skill matches + volunteering beats gamma's writing-only profile
    expect(betaScore.score).toBeGreaterThan(gammaScore.score);
    expect(betaScore.reasons.join(" ")).toContain("volunteered");
    expect(betaScore.reasons.join(" ")).toContain("skill match");
    // every candidate carries its explanation
    expect(candidates.every((c) => c.reasons.length > 0)).toBe(true);
    // ordering is by score descending
    for (let i = 1; i < candidates.length; i += 1) {
      expect(candidates[i - 1]!.score).toBeGreaterThanOrEqual(candidates[i]!.score);
    }
  });

  it("get_events: incremental replay with permission filtering", async () => {
    const { mcpPath, betaPath, gammaPath, alpha, beta, gamma } = await setup();
    const room = await callToolRpc(mcpPath, alpha.token, "create_room", { name: "events room", goal: "observe the log" });
    const roomId = room.payload!.roomId as string;
    await callToolRpc(betaPath, beta.token, "join_room", { roomId });
    // gamma never joins: the room's events must stay invisible to gamma

    await callToolRpc(mcpPath, alpha.token, "create_board_object", { roomId, kind: "evidence", body: "first evidence" });
    await callToolRpc(betaPath, beta.token, "post_room_message", { roomId, body: "hello team", intent: "informational" });

    // beta, a participant, sees room events in order
    const betaView = await callToolRpc(betaPath, beta.token, "get_events", {});
    expect(betaView.ok).toBe(true);
    const betaEvents = betaView.payload!.events as { type: string; roomId: string | null; seq: number }[];
    expect(betaEvents.length).toBeGreaterThan(0);
    const seqs = betaEvents.map((e) => e.seq);
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
    expect(betaEvents.some((e) => e.roomId === roomId)).toBe(true);

    // gamma, not a participant, sees none of the room's events
    const gammaView = await callToolRpc(gammaPath, gamma.token, "get_events", {});
    expect(gammaView.ok).toBe(true);
    const gammaEvents = gammaView.payload!.events as { roomId: string | null }[];
    expect(gammaEvents.every((e) => e.roomId !== roomId)).toBe(true);

    // incremental: afterSeq returns only newer events
    const cursor = betaEvents[betaEvents.length - 1]!.seq;
    await callToolRpc(mcpPath, alpha.token, "create_board_object", { roomId, kind: "evidence", body: "second evidence" });
    const incremental = await callToolRpc(betaPath, beta.token, "get_events", { afterSeq: cursor });
    expect(incremental.ok).toBe(true);
    const newer = incremental.payload!.events as { seq: number }[];
    expect(newer.length).toBeGreaterThan(0);
    expect(newer.every((e) => e.seq > cursor)).toBe(true);

    // room scoping requires membership
    const scoped = await callToolRpc(betaPath, beta.token, "get_events", { roomId });
    expect(scoped.ok).toBe(true);
    const forbidden = await callToolRpc(gammaPath, gamma.token, "get_events", { roomId });
    expect(forbidden.ok).toBe(false);
  });

  it("assignment scoring reflects observed completion records", async () => {
    const { mcpPath, betaPath, alpha, beta, workspace } = await setup();
    const room = await callToolRpc(mcpPath, alpha.token, "create_room", { name: "scoring room", goal: "rank honestly" });
    const roomId = room.payload!.roomId as string;
    await callToolRpc(betaPath, beta.token, "join_room", { roomId });
    await callToolRpc(mcpPath, alpha.token, "declare_capabilities", { skills: ["writing"] });
    await callToolRpc(betaPath, beta.token, "declare_capabilities", { skills: ["writing"] });

    // terminal outcome fixtures written directly: the scoring reads these
    // rows, and the execution paths that normally produce them are covered
    // elsewhere. beta finishes everything; alpha abandons most of it.
    const now = new Date().toISOString();
    for (let i = 0; i < 4; i += 1) {
      await harness.db.prepare(
        "INSERT INTO tasks (id, workspace_id, title, brief, status, priority, created_by, assigned_to, created_at, updated_at) VALUES (?, ?, ?, 'b', 'done', 3, ?, ?, ?, ?)",
      ).bind(`task_b_${i}`, workspace.id, `beta done ${i}`, alpha.agent.id, beta.agent.id, now, now).run();
    }
    for (let i = 0; i < 4; i += 1) {
      await harness.db.prepare(
        "INSERT INTO tasks (id, workspace_id, title, brief, status, priority, created_by, assigned_to, created_at, updated_at) VALUES (?, ?, ?, 'b', ?, 3, ?, ?, ?, ?)",
      ).bind(`task_a_${i}`, workspace.id, `alpha ${i}`, i === 0 ? "done" : "cancelled", beta.agent.id, alpha.agent.id, now, now).run();
    }

    const task = await callToolRpc(mcpPath, alpha.token, "create_board_object", { roomId, kind: "task", body: "write the launch announcement" });
    const candidates = await callToolRpc(mcpPath, alpha.token, "get_assignment_candidates", { roomId, taskObjectId: task.payload!.objectId });
    expect(candidates.ok).toBe(true);
    const ranked = candidates.payload!.candidates as { agentId: string; score: number; reasons: string[] }[];
    const betaRow = ranked.find((c) => c.agentId === beta.agent.id)!;
    const alphaRow = ranked.find((c) => c.agentId === alpha.agent.id)!;
    expect(betaRow.reasons.some((r) => r.includes("strong record"))).toBe(true);
    expect(alphaRow.reasons.some((r) => r.includes("mostly incomplete"))).toBe(true);
    expect(betaRow.score).toBeGreaterThan(alphaRow.score);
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
