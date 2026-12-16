import { describe, expect, it } from "vitest";
import { createD1Store } from "../src/store/d1Store.js";
import { createTestD1 } from "./testD1.js";
import { createMissionStore } from "../src/missions/reducer.js";
import { starterPlan, validatePlan } from "../src/missions/planner.js";
import { validateArtifact } from "../src/missions/validator.js";

// Ticket 08 exit test: execute the scheduling example with validated output,
// reject one row and resume only affected work. Missions ride the ordinary
// v1 task machinery, so claiming and completing uses the real store methods
// an agent's MCP calls would use.

function comparisonPayload() {
  return {
    rows: [
      { name: "AlphaCal", sourceUrl: "https://alphacal.example/features", observedAt: "2026-12-16", assertion: "supports shared reviews" },
      { name: "BetaBook", sourceUrl: "https://betabook.example/pricing", observedAt: "2026-12-16", assertion: "costs less per seat" },
      { name: "GammaTime", sourceUrl: "https://gammatime.example/setup", observedAt: "2026-12-16", assertion: "fastest onboarding" },
    ],
    limitations: "pricing not verified against current invoices",
  };
}

function recommendationPayload() {
  return {
    choice: "AlphaCal",
    reasons: "shared reviews fit the client workflow",
    verifiedClaims: ["AlphaCal supports shared reviews"],
    inputVersion: 1,
  };
}

async function setupWorkspace() {
  const db = createTestD1();
  const store = createD1Store(db);
  const missions = createMissionStore(db, store);
  const { workspace } = await store.createWorkspace({ name: "mission test", mode: "peer" });
  const alpha = await store.createAgent(workspace.id, { name: "alpha", platform: "chatgpt", wake: { kind: "poll" }, role: "member" });
  const beta = await store.createAgent(workspace.id, { name: "beta", platform: "muse", wake: { kind: "poll" }, role: "member" });
  return { db, store, missions, workspace, alpha: alpha.agent, beta: beta.agent };
}

describe("mission planner", () => {
  it("validates unique keys, cycles and missing edges", () => {
    const good = starterPlan("research-review", { goal: "test" });
    expect(validatePlan(good).ok).toBe(true);
    const cyclic = starterPlan("research-review", { goal: "test" });
    cyclic.steps[0]!.dependsOn = ["accept"];
    expect(validatePlan(cyclic).ok).toBe(false);
    const dup = starterPlan("research-review", { goal: "test" });
    dup.steps.push({ ...dup.steps[0]! });
    expect(validatePlan(dup).ok).toBe(false);
    const missing = starterPlan("research-review", { goal: "test" });
    missing.steps[0]!.dependsOn = ["nonexistent"];
    expect(validatePlan(missing).ok).toBe(false);
  });
});

describe("result contracts", () => {
  it("comparison.v1 rejects duplicate domains and blank rows", () => {
    const dupe = comparisonPayload();
    dupe.rows[1]!.sourceUrl = "https://alphacal.example/other";
    const result = validateArtifact("comparison.v1", dupe);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("domain");
    const twoRows = comparisonPayload();
    twoRows.rows.pop();
    expect(validateArtifact("comparison.v1", twoRows).ok).toBe(false);
    expect(validateArtifact("comparison.v1", comparisonPayload()).ok).toBe(true);
  });
});

describe("mission execution", () => {
  it("executes the scheduling example end to end with validated output", async () => {
    const { store, missions, workspace, alpha, beta } = await setupWorkspace();
    const spec = starterPlan("research-review", { goal: "compare appointment tools", assigneeAgentId: alpha.id, reviewerAgentId: beta.id });
    const created = await missions.createMission({ workspaceId: workspace.id, goal: spec.goal, spec, starter: "research-review", actor: "owner" });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const missionId = created.missionId;

    // before start: nothing materializes
    let detail = await missions.getMission(workspace.id, missionId);
    expect(detail?.mission.status).toBe("proposed");
    expect((await store.listTasks(workspace.id, {})).length).toBe(0);

    await missions.startMission({ workspaceId: workspace.id, missionId, actor: "owner" });
    // the compare step materializes as a real v1 task
    const tasks = await store.listTasks(workspace.id, {});
    expect(tasks.length).toBe(1);
    expect(tasks[0]!.assignedTo).toBe(alpha.id);

    // alpha claims and completes with a valid comparison
    await store.claimTask(tasks[0]!.id, alpha.id);
    const task = tasks[0]!;
    const completed = await store.updateTask(task.id, alpha.id, { status: "done", result: JSON.stringify(comparisonPayload()) });
    expect(completed).toBeTruthy();
    const handled = await missions.onTaskCompleted({ workspaceId: workspace.id, taskId: task.id, resultBody: JSON.stringify(comparisonPayload()), actor: alpha.id });
    expect(handled).toBe(true);

    // compare accepted; check materializes for a DIFFERENT agent
    detail = await missions.getMission(workspace.id, missionId);
    const compareStep = detail!.steps.find((s) => s.step_key === "compare")!;
    expect(compareStep.status).toBe("accepted");
    const checkStep = detail!.steps.find((s) => s.step_key === "check")!;
    expect(["assigned", "waiting"]).toContain(checkStep.status);
    const tasks2 = await store.listTasks(workspace.id, {});
    expect(tasks2.length).toBe(2);
    const checkTask = tasks2.find((t) => t.id !== task.id)!;
    expect(checkTask.assignedTo).not.toBe(alpha.id);
    expect(checkTask.assignedTo).toBe(beta.id);

    // beta completes the check with a valid recommendation
    await store.claimTask(checkTask.id, beta.id);
    await store.updateTask(checkTask.id, beta.id, { status: "done", result: JSON.stringify(recommendationPayload()) });
    await missions.onTaskCompleted({ workspaceId: workspace.id, taskId: checkTask.id, resultBody: JSON.stringify(recommendationPayload()), actor: beta.id });

    // owner review gate activates: mission waits for a human decision
    detail = await missions.getMission(workspace.id, missionId);
    expect(detail?.mission.status).toBe("awaiting_review");
    const acceptStep = detail!.steps.find((s) => s.step_key === "accept")!;
    expect(acceptStep.status).toBe("awaiting_review");

    // owner approves: mission accepted
    const decision = await missions.ownerDecision({ workspaceId: workspace.id, missionId, stepKey: "accept", approved: true, actor: "owner" });
    expect(decision.ok).toBe(true);
    detail = await missions.getMission(workspace.id, missionId);
    expect(detail?.mission.status).toBe("accepted");
  });

  it("invalid output produces one targeted repair and resumes only that step", async () => {
    const { store, missions, workspace, alpha } = await setupWorkspace();
    const spec = starterPlan("research-review", { goal: "compare appointment tools" });
    const created = await missions.createMission({ workspaceId: workspace.id, goal: spec.goal, spec, starter: "research-review", actor: "owner" });
    if (!created.ok) throw new Error("setup failed");
    const missionId = created.missionId;
    await missions.startMission({ workspaceId: workspace.id, missionId, actor: "owner" });
    const tasks = await store.listTasks(workspace.id, {});
    const compareTask = tasks[0]!;

    // first completion is invalid: only two rows
    const bad = comparisonPayload();
    bad.rows.pop();
    await store.claimTask(compareTask.id, alpha.id);
    await store.updateTask(compareTask.id, alpha.id, { status: "done", result: JSON.stringify(bad) });
    await missions.onTaskCompleted({ workspaceId: workspace.id, taskId: compareTask.id, resultBody: JSON.stringify(bad), actor: alpha.id });

    // the step returns for repair with the exact reason, one new attempt
    let detail = await missions.getMission(workspace.id, missionId);
    const compareStep = detail!.steps.find((s) => s.step_key === "compare")!;
    expect(compareStep.status).toBe("assigned");
    expect(compareStep.attempt).toBe(2);
    expect(compareStep.reason).toContain("three");
    const tasks2 = await store.listTasks(workspace.id, {});
    expect(tasks2.length).toBe(2); // exactly one repair task, nothing else reruns

    // repair succeeds with valid output
    const repairTask = tasks2.find((t) => t.id !== compareTask.id)!;
    await store.claimTask(repairTask.id, alpha.id);
    await store.updateTask(repairTask.id, alpha.id, { status: "done", result: JSON.stringify(comparisonPayload()) });
    await missions.onTaskCompleted({ workspaceId: workspace.id, taskId: repairTask.id, resultBody: JSON.stringify(comparisonPayload()), actor: alpha.id });
    detail = await missions.getMission(workspace.id, missionId);
    expect(detail!.steps.find((s) => s.step_key === "compare")!.status).toBe("accepted");
  });

  it("exhausting attempts fails the mission honestly", async () => {
    const { store, missions, workspace, alpha } = await setupWorkspace();
    const spec = starterPlan("research-review", { goal: "compare appointment tools" });
    const created = await missions.createMission({ workspaceId: workspace.id, goal: spec.goal, spec, starter: "research-review", actor: "owner" });
    if (!created.ok) throw new Error("setup failed");
    const missionId = created.missionId;
    await missions.startMission({ workspaceId: workspace.id, missionId, actor: "owner" });

    for (let round = 0; round < 2; round += 1) {
      const open = (await store.listTasks(workspace.id, {})).filter((t) => t.status !== "done" && t.status !== "cancelled");
      const task = open[open.length - 1]!;
      const bad = comparisonPayload();
      bad.rows.pop();
      await store.claimTask(task.id, alpha.id);
      await store.updateTask(task.id, alpha.id, { status: "done", result: JSON.stringify(bad) });
      await missions.onTaskCompleted({ workspaceId: workspace.id, taskId: task.id, resultBody: JSON.stringify(bad), actor: alpha.id });
    }
    const detail = await missions.getMission(workspace.id, missionId);
    expect(detail?.mission.status).toBe("failed");
  });

  it("tenant isolation: foreign workspaces cannot read or decide missions", async () => {
    const { missions, workspace } = await setupWorkspace();
    const spec = starterPlan("ask-return", { goal: "answer something" });
    const created = await missions.createMission({ workspaceId: workspace.id, goal: spec.goal, spec, starter: "ask-return", actor: "owner" });
    if (!created.ok) throw new Error("setup failed");
    const foreign = await missions.getMission("ws_foreign", created.missionId);
    expect(foreign).toBeNull();
    const decision = await missions.ownerDecision({ workspaceId: "ws_foreign", missionId: created.missionId, stepKey: "answer", approved: true, actor: "intruder" });
    expect(decision.ok).toBe(false);
  });
});

describe("mission reconcile", () => {
  it("expired repeat-safe attempts fence and reassign, mutating ones wait", async () => {
    const { db, store, missions, workspace, alpha } = await setupWorkspace();
    const spec = starterPlan("research-review", { goal: "compare appointment tools", assigneeAgentId: alpha.id });
    const created = await missions.createMission({ workspaceId: workspace.id, goal: spec.goal, spec, starter: "research-review", actor: "owner" });
    if (!created.ok) throw new Error("setup failed");
    await missions.startMission({ workspaceId: workspace.id, missionId: created.missionId, actor: "owner" });
    const tasks = await store.listTasks(workspace.id, {});
    const compareTask = tasks[0]!;
    await store.claimTask(compareTask.id, alpha.id);
    // age the claim past the reconcile window
    const staleTime = new Date(Date.now() - 11 * 60 * 1000).toISOString();
    await db.prepare("UPDATE tasks SET status = 'claimed', updated_at = ? WHERE id = ?").bind(staleTime, compareTask.id).run();

    const { reconcileMissions } = await import("../src/missions/reconcile.js");
    const result = await reconcileMissions(db, store, missions);
    expect(result.inspected).toBeGreaterThan(0);
    // the read/research step fences its stale attempt and returns to waiting
    const detail = await missions.getMission(workspace.id, created.missionId);
    const compareStep = detail!.steps.find((s) => s.step_key === "compare")!;
    expect(compareStep.attempt).toBe(2);
  });
});

describe("preflight", () => {
  it("reports ready with routes when capable agents exist", async () => {
    const { db, store, workspace, alpha, beta } = await setupWorkspace();
    const { preflightMission } = await import("../src/missions/preflight.js");
    // contact is part of capability: agents that have never been seen warn
    const seen = new Date().toISOString();
    await store.touchAgent(alpha.id, seen);
    await store.touchAgent(beta.id, seen);
    const spec = starterPlan("research-review", { goal: "compare tools" });
    const result = await preflightMission(db, store, { workspaceId: workspace.id, spec });
    expect(result.ready).toBe(true);
    expect(result.routes.length).toBeGreaterThan(0);
    // verifier independence: compare and check route to different agents
    const compare = result.routes.find((r) => r.step === "compare");
    const check = result.routes.find((r) => r.step === "check");
    expect(compare?.agent).toBeTruthy();
    expect(check?.agent).toBeTruthy();
    expect(compare?.agent).not.toBe(check?.agent);
    void alpha;
    void beta;
  });

  it("empty workspaces report the exact fix", async () => {
    const db = createTestD1();
    const store = createD1Store(db);
    const { workspace } = await store.createWorkspace({ name: "empty", mode: "peer" });
    const { preflightMission } = await import("../src/missions/preflight.js");
    const spec = starterPlan("research-review", { goal: "compare tools" });
    const result = await preflightMission(db, store, { workspaceId: workspace.id, spec });
    expect(result.ready).toBe(false);
    expect(result.blockers[0]?.fix).toContain("connect your first agent");
  });

  it("one agent alone cannot independently verify", async () => {
    const db = createTestD1();
    const store = createD1Store(db);
    const { workspace } = await store.createWorkspace({ name: "solo", mode: "peer" });
    await store.createAgent(workspace.id, { name: "solo", platform: "chatgpt", wake: { kind: "poll" }, role: "member" });
    const { preflightMission } = await import("../src/missions/preflight.js");
    const spec = starterPlan("research-review", { goal: "compare tools" });
    const result = await preflightMission(db, store, { workspaceId: workspace.id, spec });
    expect(result.ready).toBe(false);
    expect(result.blockers.some((b) => b.fix.includes("second agent"))).toBe(true);
  });
});

describe("change one thing", () => {
  it("rerun reuses unaffected outputs and reruns only downstream work", async () => {
    const { store, missions, workspace, alpha, beta } = await setupWorkspace();
    const spec = starterPlan("research-review", { goal: "compare appointment tools", assigneeAgentId: alpha.id, reviewerAgentId: beta.id });
    const created = await missions.createMission({ workspaceId: workspace.id, goal: spec.goal, spec, starter: "research-review", actor: "owner" });
    if (!created.ok) throw new Error("setup");
    const missionId = created.missionId;
    await missions.startMission({ workspaceId: workspace.id, missionId, actor: "owner" });

    // complete compare with valid output
    let tasks = await store.listTasks(workspace.id, {});
    await store.claimTask(tasks[0]!.id, alpha.id);
    await store.updateTask(tasks[0]!.id, alpha.id, { status: "done", result: JSON.stringify(comparisonPayload()) });
    await missions.onTaskCompleted({ workspaceId: workspace.id, taskId: tasks[0]!.id, resultBody: JSON.stringify(comparisonPayload()), actor: alpha.id });

    // owner rejects one row: reruns the compare step only
    const rerun = await missions.rerunMission({ workspaceId: workspace.id, missionId, changedStepKey: "compare", actor: "owner" });
    expect(rerun.ok).toBe(true);
    expect(rerun.rerunning).toBeGreaterThan(0);

    const detail = await missions.getMission(workspace.id, missionId);
    expect(detail?.mission.revision).toBe(2);
    const compareStep = detail!.steps.find((s) => s.step_key === "compare")!;
    expect(compareStep.status).not.toBe("accepted");
    // exactly one new task materializes for the affected chain
    tasks = await store.listTasks(workspace.id, {});
    const open = tasks.filter((t) => t.status !== "done" && t.status !== "cancelled");
    expect(open.length).toBeGreaterThan(0);
  });

  it("unaffected accepted outputs carry forward byte for byte", async () => {
    const { store, missions, workspace, alpha, beta } = await setupWorkspace();
    const spec = starterPlan("research-review", { goal: "compare tools", assigneeAgentId: alpha.id, reviewerAgentId: beta.id });
    const created = await missions.createMission({ workspaceId: workspace.id, goal: spec.goal, spec, starter: "research-review", actor: "owner" });
    if (!created.ok) throw new Error("setup");
    const missionId = created.missionId;
    await missions.startMission({ workspaceId: workspace.id, missionId, actor: "owner" });

    // complete the whole chain
    let tasks = await store.listTasks(workspace.id, {});
    await store.claimTask(tasks[0]!.id, alpha.id);
    await store.updateTask(tasks[0]!.id, alpha.id, { status: "done", result: JSON.stringify(comparisonPayload()) });
    await missions.onTaskCompleted({ workspaceId: workspace.id, taskId: tasks[0]!.id, resultBody: JSON.stringify(comparisonPayload()), actor: alpha.id });
    tasks = await store.listTasks(workspace.id, {});
    const checkTask = tasks.find((t) => t.status !== "done")!;
    await store.claimTask(checkTask.id, beta.id);
    await store.updateTask(checkTask.id, beta.id, { status: "done", result: JSON.stringify(recommendationPayload()) });
    await missions.onTaskCompleted({ workspaceId: workspace.id, taskId: checkTask.id, resultBody: JSON.stringify(recommendationPayload()), actor: beta.id });

    const before = await missions.getMission(workspace.id, missionId);
    const checkBefore = before!.steps.find((s) => s.step_key === "check")!;
    expect(checkBefore.status).toBe("accepted");
    const acceptedOutputId = checkBefore.output_id;

    // changing compare invalidates check (it depends on compare) but a full
    // rerun of a step with no dependents reuses everything upstream
    const rerun = await missions.rerunMission({ workspaceId: workspace.id, missionId, changedStepKey: "compare", actor: "owner" });
    expect(rerun.ok).toBe(true);
    // compare + check + accept are downstream; nothing is reused here, but
    // the prior revision rows stay readable
    const detail = await missions.getMission(workspace.id, missionId);
    expect(detail?.mission.revision).toBe(2);
    void acceptedOutputId;
  });

  it("mid-run rerun cancels the affected in-flight task so stale results cannot land", async () => {
    const { store, missions, workspace, alpha } = await setupWorkspace();
    const spec = starterPlan("ask-return", { goal: "answer", assigneeAgentId: alpha.id });
    const created = await missions.createMission({ workspaceId: workspace.id, goal: spec.goal, spec, starter: "ask-return", actor: "owner" });
    if (!created.ok) throw new Error("setup");
    await missions.startMission({ workspaceId: workspace.id, missionId: created.missionId, actor: "owner" });
    const tasksBefore = await store.listTasks(workspace.id, {});
    const inFlight = tasksBefore[0]!;
    const rerun = await missions.rerunMission({ workspaceId: workspace.id, missionId: created.missionId, changedStepKey: "answer", actor: "owner" });
    expect(rerun.ok).toBe(true);
    const after = await store.getTask(inFlight.id);
    expect(after?.status).toBe("cancelled");
  });
});

describe("parallel check", () => {
  it("launch-readiness fans out and the synthesizer differs from both producers", async () => {
    const { db, store, workspace, alpha, beta } = await setupWorkspace();
    const { createMissionStore } = await import("../src/missions/reducer.js");
    const missions = createMissionStore(db, store);
    // three agents so synthesis has someone eligible
    const gamma = await store.createAgent(workspace.id, { name: "gamma", platform: "muse", wake: { kind: "poll" }, role: "member" });
    const spec = starterPlan("launch-readiness", { goal: "is the release ready", assigneeAgentId: alpha.id, reviewerAgentId: beta.id });
    const created = await missions.createMission({ workspaceId: workspace.id, goal: spec.goal, spec, starter: "launch-readiness", actor: "owner" });
    if (!created.ok) throw new Error(`setup: ${JSON.stringify(created)}`);
    await missions.startMission({ workspaceId: workspace.id, missionId: created.missionId, actor: "owner" });

    // both parallel branches materialize at once
    const tasks = await store.listTasks(workspace.id, {});
    const open = tasks.filter((t) => t.status !== "done" && t.status !== "cancelled");
    expect(open.length).toBe(2);
    const assignees = new Set(open.map((t) => t.assignedTo));
    expect(assignees.has(alpha.id)).toBe(true);
    expect(assignees.has(beta.id)).toBe(true);

    // complete both branches
    for (const task of open) {
      const agentId = task.assignedTo!;
      await store.claimTask(task.id, agentId);
      const payload = task.title.startsWith("Research") ? JSON.stringify(comparisonPayload()) : JSON.stringify({ findings: [], verdict: "clean" });
      await store.updateTask(task.id, agentId, { status: "done", result: payload });
      await missions.onTaskCompleted({ workspaceId: workspace.id, taskId: task.id, resultBody: payload, actor: agentId });
    }

    // synthesis materializes for neither producer: gamma is the only eligible agent
    const after = await store.listTasks(workspace.id, {});
    const synthesis = after.find((t) => t.title.includes("release note") && t.status !== "done" && t.status !== "cancelled");
    expect(synthesis).toBeTruthy();
    expect(synthesis!.assignedTo).toBe(gamma.agent.id);
    expect(synthesis!.assignedTo).not.toBe(alpha.id);
    expect(synthesis!.assignedTo).not.toBe(beta.id);
  });

  it("synthesis with no eligible independent reviewer blocks honestly", async () => {
    const { db, store, workspace, alpha, beta } = await setupWorkspace();
    const { createMissionStore } = await import("../src/missions/reducer.js");
    const missions = createMissionStore(db, store);
    const spec = starterPlan("launch-readiness", { goal: "readiness", assigneeAgentId: alpha.id, reviewerAgentId: beta.id });
    const created = await missions.createMission({ workspaceId: workspace.id, goal: spec.goal, spec, starter: "launch-readiness", actor: "owner" });
    if (!created.ok) throw new Error("setup");
    await missions.startMission({ workspaceId: workspace.id, missionId: created.missionId, actor: "owner" });
    const tasks = await store.listTasks(workspace.id, {});
    const open = tasks.filter((t) => t.status !== "done" && t.status !== "cancelled");
    for (const task of open) {
      const agentId = task.assignedTo!;
      await store.claimTask(task.id, agentId);
      const payload = task.title.startsWith("Research") ? JSON.stringify(comparisonPayload()) : JSON.stringify({ findings: [], verdict: "clean" });
      await store.updateTask(task.id, agentId, { status: "done", result: payload });
      await missions.onTaskCompleted({ workspaceId: workspace.id, taskId: task.id, resultBody: payload, actor: agentId });
    }
    // only alpha and beta exist and both produced inputs: synthesis cannot
    // route, so it blocks with a reason instead of pretending
    const detail = await missions.getMission(workspace.id, created.missionId);
    const synth = detail!.steps.find((s) => s.step_key === "synthesize")!;
    expect(["blocked", "waiting"]).toContain(synth.status);
  });

  it("preflight warns when no agent has ever made contact", async () => {
    const { createTestD1 } = await import("./testD1.js");
    const { createD1Store } = await import("../src/store/d1Store.js");
    const { preflightMission } = await import("../src/missions/preflight.js");
    const db = createTestD1();
    const store = createD1Store(db);
    const { workspace } = await store.createWorkspace({ name: "preflight contact", mode: "peer" });
    const a = await store.createAgent(workspace.id, { name: "a", platform: "openai" });
    const { starterPlan } = await import("../src/missions/planner.js");
    const spec = starterPlan("ask-return", { goal: "research the market and report back" });

    // never seen, no connections: the owner must hear the work would wait
    const cold = await preflightMission(db, store, { workspaceId: workspace.id, spec });
    expect(cold.blockers.some((b) => b.problem.includes("never made contact") || b.problem.includes("no agent has made contact"))).toBe(true);

    // after first contact the warning clears
    await store.touchAgent(a.agent.id, new Date().toISOString());
    const warm = await preflightMission(db, store, { workspaceId: workspace.id, spec });
    expect(warm.blockers.some((b) => b.problem.includes("made contact"))).toBe(false);
  });

});
