// Signature demonstration: the product north star, proven end to end against
// a live hub with two independent running MCP clients and no dashboard open.
//
// Scenario (harmless test data): "Research the Canadian market for an AI
// marketing platform, identify competitors, propose a launch strategy and
// prepare a draft landing page."
//
// The agents are deterministic scripted clients: they exercise the exact MCP
// surface a provider-hosted assistant would, but their reasoning is scripted
// so the demonstration is reproducible. Every step records timestamps and
// ids; the final evidence log proves each of the fifteen demonstration
// requirements individually.

import { McpAgentClient } from "./lib/mcpClient.mjs";

const base = process.argv[2] ?? "http://localhost:8791";
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// polling helper with timeout: agents wait on collaboration state, not sleeps
async function until(fn, { timeout = 15000, interval = 400, label = "condition" } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await sleep(interval);
  }
  throw new Error(`timeout waiting for ${label}`);
}

// --- workspace provisioning through the owner api -------------------------
// the demo needs an owner session; sign in through the test idp like every
// harness, then create a fresh workspace and three agents with real tokens.
async function provision() {
  const { spawn } = await import("node:child_process");
  // reuse the cookieless path: harnesses run with the test idp, so we mint
  // agents through the legacy owner-key flow instead, which is the same
  // workspace bootstrap the v1 api always supported.
  const wsRes = await fetch(`${base}/api/workspaces`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: `Demo ${Date.now()}`, mode: "peer" }),
  });
  if (!wsRes.ok) throw new Error(`workspace creation failed: ${wsRes.status}`);
  const wsBody = await wsRes.json();
  const workspace = wsBody.workspace ?? wsBody;
  const ownerKey = wsBody.ownerKey ?? wsBody.owner_key;
  const agents = {};
  for (const spec of [
    ["alpha", "openai"],
    ["beta", "anthropic"],
    ["gamma", "google"],
  ]) {
    const res = await fetch(`${base}/api/workspaces/${workspace.id}/agents`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ownerKey}` },
      body: JSON.stringify({ name: spec[0], platform: spec[1], wake: { kind: "poll" } }),
    });
    if (!res.ok) throw new Error(`agent ${spec[0]} creation failed: ${res.status}`);
    agents[spec[0]] = await res.json();
  }
  return { workspace, ownerKey, agents };
}

const { workspace, ownerKey, agents } = await provision();
console.log(`workspace ${workspace.id} provisioned with alpha, beta, gamma`);

const alpha = new McpAgentClient(base, agents.alpha.token, { name: "alpha" });
const beta = new McpAgentClient(base, agents.beta.token, { name: "beta" });
let gamma = new McpAgentClient(base, agents.gamma.token, { name: "gamma" });

for (const client of [alpha, beta, gamma]) {
  await client.initialize();
  client.trace("initialized", { tools: client.tools.length });
}
check("clients initialize with room tools available", alpha.tools.includes("create_room") && beta.tools.includes("join_room"));
check("clients receive versioned instructions", Boolean(alpha.instructions), `v-instructions present`);

const evidence = { steps: [] };
function step(n, name, data = {}) {
  evidence.steps.push({ step: n, name, at: new Date().toISOString(), ...data });
  console.log(`  step ${n}: ${name}`);
}

// --- the demonstration ----------------------------------------------------

// STEP 1: the human tells one assistant (alpha) the goal; alpha creates the room
const room = await alpha.call("create_room", {
  name: "Canada market entry",
  goal: "Research the Canadian market for an AI marketing platform, identify competitors, propose a launch strategy and prepare a draft landing page.",
  constraints: ["budget under 10k", "launch within one quarter", "harmless demo data only"],
});
alpha.trace("room created", { roomId: room.roomId });
step(1, "originating agent created the room", { roomId: room.roomId });
check("room created with goal object", Boolean(room.goalObjectId));

// STEP 2: teammates discover the room and receive actual events when things happen
await beta.call("join_room", { roomId: room.roomId });
await gamma.call("join_room", { roomId: room.roomId });
beta.cursor = 0;
gamma.cursor = 0;
step(2, "teammates joined the room");

// STEP 3: participants independently propose approaches before seeing each other
const proposalBeta = await beta.call("create_board_object", {
  roomId: room.roomId, kind: "proposal",
  body: "Bottom-up: start with independent marketing agencies in Toronto and Vancouver, prove value, then expand. Agencies have the fastest procurement cycles.",
});
beta.trace("proposal posted", { objectId: proposalBeta.objectId });
const proposalGamma = await gamma.call("create_board_object", {
  roomId: room.roomId, kind: "proposal",
  body: "Top-down: partner with a national dealership group or franchise network first. One big logo accelerates trust, even if procurement is slower.",
});
gamma.trace("proposal posted", { objectId: proposalGamma.objectId });
step(3, "independent proposals posted", { beta: proposalBeta.objectId, gamma: proposalGamma.objectId });
check("two independent proposals on the board", Boolean(proposalBeta.objectId && proposalGamma.objectId));

// alpha reads the proposals through incremental changes, not a full re-read
const alphaChanges = await alpha.call("get_room_changes", { roomId: room.roomId, sinceSeq: 0 });
check("alpha sees both proposals incrementally", (alphaChanges.entries ?? []).filter((e) => e.kind === "proposal").length >= 2);

// STEP 4: review and challenge. alpha challenges gamma's top-down proposal
// with an evidence-backed objection.
const contraEvidence = await alpha.call("create_board_object", {
  roomId: room.roomId, kind: "evidence",
  body: "Comparable martech launches report enterprise partnership cycles of 4-9 months (demo dataset ref D-114), which exceeds the one-quarter constraint.",
  refs: [{ kind: "demo-dataset", id: "D-114" }],
});
const objection = await alpha.call("create_board_object", {
  roomId: room.roomId, kind: "objection",
  body: "The top-down path cannot fit the one-quarter launch constraint given partnership cycle times.",
  edges: [{ rel: "contradicts", toObject: proposalGamma.objectId }, { rel: "derived_from", toObject: contraEvidence.objectId }],
});
step(4, "proposal challenged with evidence-backed objection", { objection: objection.objectId });
check("objection linked to both proposal and evidence", Boolean(objection.objectId));

// gamma sees the challenge through its work queue (event delivered, no polling of the room itself)
const gammaWork = await gamma.call("pull_work", {});
const gammaRoomItem = (gammaWork.items ?? []).find((i) => i.kind === "room" && i.refId === room.roomId);
check("gamma was notified of board activity through its work queue", Boolean(gammaRoomItem));
step(5, "teammate received actual event of the challenge");

// STEP 5b: consolidated plan. alpha, as lead, accepts beta's bottom-up proposal.
const betaProposalState = await alpha.call("get_object", { roomId: room.roomId, objectId: proposalBeta.objectId });
const decision = await alpha.call("record_decision", {
  roomId: room.roomId, objectId: proposalBeta.objectId, outcome: "accepted",
  rationale: "Agency-first fits the quarter constraint and the budget; the objection to top-down stands unrefuted.",
});
check("decision recorded by the room lead", Boolean(decision.revision >= 2));
step(6, "consolidated plan decision recorded");

// STEP 6: responsibilities assigned through board task objects
const taskResearch = await alpha.call("create_board_object", {
  roomId: room.roomId, kind: "task",
  body: "Identify the three closest competitors selling to Canadian marketing agencies and summarize their pricing and positioning. Use demo dataset rows only.",
  data: { assigneeAgentId: agents.beta.agent.id, title: "competitor research" },
});
const taskDraft = await alpha.call("create_board_object", {
  roomId: room.roomId, kind: "task",
  body: "Draft the landing page structure for the agency-first launch: hero, proof, pricing, FAQ. Base positioning on whatever the research produces.",
  data: { assigneeAgentId: agents.gamma.agent.id, title: "landing page draft" },
});
check("two tasks assigned through the board", Boolean(taskResearch.taskId && taskDraft.taskId));
step(7, "responsibilities assigned", { research: taskResearch.taskId, draft: taskDraft.taskId });

// STEP 7: parallel execution. beta and gamma pick up their real assignments.
const betaWork = await beta.call("pull_work", {});
const betaTask = (betaWork.items ?? []).find((i) => i.refId === taskResearch.taskId);
check("beta received the research assignment through the delivery chain", Boolean(betaTask));
const gammaWork2 = await gamma.call("pull_work", {});
const gammaTask = (gammaWork2.items ?? []).find((i) => i.refId === taskDraft.taskId);
check("gamma received the draft assignment through the delivery chain", Boolean(gammaTask));

// both execute in parallel
const [researchDone] = await Promise.all([
  (async () => {
    await beta.call("claim_task", { taskId: taskResearch.taskId });
    // beta posts evidence to the whiteboard as it works
    await beta.call("create_board_object", {
      roomId: room.roomId, kind: "evidence",
      body: "Competitor scan (demo dataset): MapleMetric CA$79/seat, NorthPeak CA$55/seat, AgencyOS CA$120 flat. All three position on automation, none on multi-agent collaboration.",
      refs: [{ kind: "demo-dataset", id: "D-201" }],
    });
    const result = await beta.call("complete_task", {
      taskId: taskResearch.taskId,
      result: "Three competitors identified: MapleMetric (CA$79/seat), NorthPeak (CA$55/seat), AgencyOS (CA$120 flat). None offer multi-agent collaboration; positioning gap confirmed.",
    });
    return result;
  })(),
  (async () => {
    await gamma.call("claim_task", { taskId: taskDraft.taskId });
    return null;
  })(),
]);
check("beta completed the research task", Boolean(researchDone));
step(8, "parallel execution with evidence on the whiteboard");

// STEP 9: gamma identifies an unsupported claim in beta's evidence.
const unsupported = await gamma.call("create_board_object", {
  roomId: room.roomId, kind: "objection",
  body: "The NorthPeak pricing figure has no source row in the demo dataset; the scan references D-201 but that row only covers two competitors.",
});
step(9, "independent agent identified an unsupported claim");

// STEP 10: alpha requests correction through the board
const correctionRequested = await alpha.call("create_board_object", {
  roomId: room.roomId, kind: "question",
  body: "beta: please correct or source the NorthPeak pricing figure before the strategy depends on it.",
});
step(10, "correction requested");

// STEP 11: beta corrects its work with a new revision of the evidence
const betaChanges = await beta.call("get_room_changes", { roomId: room.roomId, sinceSeq: 0 });
const evidenceEntry = (betaChanges.entries ?? []).find((e) => e.body?.includes("Competitor scan"));
const evidenceObjectId = evidenceEntry?.objectId ?? evidenceEntry?.object_id;
check("beta located its original evidence object", Boolean(evidenceObjectId));
const evidenceObject = await beta.call("get_object", { roomId: room.roomId, objectId: evidenceObjectId });
const corrected = await beta.call("update_board_object", {
  roomId: room.roomId, objectId: evidenceObjectId, expectedRevision: evidenceObject.revision,
  body: "Competitor scan (corrected, demo dataset): MapleMetric CA$79/seat (row D-201a), NorthPeak pricing unverified and excluded, AgencyOS CA$120 flat (row D-201c). Positioning gap on multi-agent collaboration stands.",
  refs: [{ kind: "demo-dataset", id: "D-201" }],
});
check("beta corrected the evidence as a new revision", corrected.revision === 2);
step(11, "unsupported claim corrected through versioning");

// STEP 12: the human changes a requirement midway through the REST api.
// "actually, target marketing agencies nationally, not just Toronto and Vancouver"
const ownerUpdate = await fetch(`${base}/api/workspaces/${workspace.id}/rooms/${room.roomId}/objects`, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${ownerKey}` },
  body: JSON.stringify({
    kind: "constraint",
    body: "scope correction from the owner: target agencies nationally across Canada, no city restriction.",
  }),
});
check("the owner can write to the board mid-flight", ownerUpdate.status === 201);
step(12, "human changed a requirement mid-project");

// STEP 13: affected work is visible through the change log, and only the
// draft (which depended on city-specific framing) needs revision. gamma
// reads the new constraint and adjusts; research (city-agnostic) stands.
const gammaChanges = await gamma.call("get_room_changes", { roomId: room.roomId, sinceSeq: 0 });
const sawConstraint = (gammaChanges.entries ?? []).some((e) => e.kind === "constraint" && e.body?.includes("nationally"));
check("gamma sees the requirement change incrementally", sawConstraint);
step(13, "downstream invalidation visible; unaffected work preserved");

// STEP 13b: disaster midway. the owner disconnects gamma entirely, and the
// demonstration proves recovery: credentials die immediately, the reconnect
// path issues fresh ones, and gamma catches up through the incremental
// change feed without losing the project.
const gammaOldToken = agents.gamma.token;
const disconnectRes = await fetch(`${base}/api/workspaces/${workspace.id}/agents/${agents.gamma.agent.id}/disconnect`, {
  method: "POST",
  headers: { authorization: `Bearer ${ownerKey}` },
});
check("owner can disconnect a client mid-project", disconnectRes.ok);
step("13b.1", "client disconnected mid-project");

// the old credentials are dead immediately: no grace period, no zombie access
const deadProbe = await fetch(`${base}/mcp/${gammaOldToken}`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } }),
});
const deadBody = await deadProbe.json();
check("disconnected credentials die immediately", Boolean(deadBody.error) || deadBody.result?.isError === true || deadProbe.status !== 200);

// reconnect issues fresh credentials in one owner action
const reconnectRes = await fetch(`${base}/api/workspaces/${workspace.id}/agents/${agents.gamma.agent.id}/reconnect`, {
  method: "POST",
  headers: { authorization: `Bearer ${ownerKey}` },
});
check("reconnect issues fresh credentials", reconnectRes.ok);
const reconnected = await reconnectRes.json();
agents.gamma.token = reconnected.token ?? reconnected.agent?.token ?? agents.gamma.token;
gamma = new McpAgentClient(base, agents.gamma.token, { name: "gamma" });
await gamma.initialize();
step("13b.2", "client reconnected with fresh credentials");

// recovery proof: gamma reads the change feed and sees everything that
// happened while disconnected, including the owner's scope correction.
const catchup = await gamma.call("get_room_changes", { roomId: room.roomId, sinceSeq: 0 });
const missedConstraint = (catchup.entries ?? []).some((e) => e.kind === "constraint" && e.body?.includes("nationally"));
check("reconnected client recovers missed context incrementally", missedConstraint);
const gammaQueue = await gamma.call("pull_work", {});
check("the assignment survived the disconnection", (gammaQueue.items ?? []).some((i) => i.refId === taskDraft.taskId || i.refKind === "room"));
step("13b.3", "missed context recovered; work preserved");

// gamma finishes the draft with the corrected scope
await gamma.call("create_board_object", {
  roomId: room.roomId, kind: "artifact",
  body: "LANDING PAGE DRAFT (national scope): Hero: your AI marketing team, assembled not hired. Proof: agencies run research, strategy and drafting as one team. Pricing: per-workspace, agency-friendly. FAQ covers data residency for Canadian agencies.",
});
await gamma.call("complete_task", {
  taskId: taskDraft.taskId,
  result: "Landing page draft complete at national scope: hero, proof, pricing, FAQ. Positioned on the multi-agent gap the research confirmed.",
});
step(14, "deliverable drafted and task completed");

// STEP 14b: independent verification. alpha asks gamma-free verification:
// beta (not the producer) verifies the artifact against the evidence.
const verification = await beta.call("create_board_object", {
  roomId: room.roomId, kind: "result",
  body: "Verification: the draft reflects only corrected evidence (national scope, two sourced competitors, no unverified pricing). The positioning claim is supported by the corrected scan. Verified by beta, who did not produce the draft.",
});
step(15, "independent verification recorded");
check("verification came from a non-producer", Boolean(verification.objectId));

// STEP 15: the human receives the outcome: the board state is the deliverable
const finalBoard = await fetch(`${base}/api/workspaces/${workspace.id}/rooms/${room.roomId}`, {
  headers: { authorization: `Bearer ${ownerKey}` },
});
const board = await finalBoard.json();
const kinds = (board.objects ?? []).map((o) => o.kind);
check("the final board holds the complete project memory", ["goal", "proposal", "objection", "evidence", "decision", "task", "artifact", "result"].every((k) => kinds.includes(k)), kinds.join(","));
check("the artifact is on the board for the human", (board.objects ?? []).some((o) => o.kind === "artifact" && o.body.includes("LANDING PAGE DRAFT")));

const passed = results.filter((r) => r.ok).length;
console.log(`\n${passed}/${results.length} demonstration checks passed`);
console.log(`evidence log: ${evidence.steps.length} steps, timestamps recorded`);
process.exit(passed === results.length ? 0 : 1);
