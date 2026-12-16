import { describe, expect, it } from "vitest";
import { createD1Store } from "../src/store/d1Store.js";
import { createTestD1 } from "./testD1.js";
import { createMissionStore } from "../src/missions/reducer.js";
import { createRoutineStore, createMemoryStore, buildTransferPacket } from "../src/missions/routines.js";
import { starterPlan } from "../src/missions/planner.js";

// ticket 09 gate: replay uses fresh permission checks, schedule overlap never
// duplicates work, original artifact remains readable.

async function acceptedMission() {
  const db = createTestD1();
  const store = createD1Store(db);
  const missions = createMissionStore(db, store);
  const routines = createRoutineStore(db, missions);
  const memory = createMemoryStore(db);
  const { workspace } = await store.createWorkspace({ name: "repeat test", mode: "peer" });
  const alpha = await store.createAgent(workspace.id, { name: "alpha", platform: "chatgpt", wake: { kind: "poll" }, role: "member" });
  // run an ask-return mission to accepted completion
  const spec = starterPlan("ask-return", { goal: "weekly status summary", assigneeAgentId: alpha.agent.id });
  const created = await missions.createMission({ workspaceId: workspace.id, goal: spec.goal, spec, starter: "ask-return", actor: "owner" });
  if (!created.ok) throw new Error("setup");
  await missions.startMission({ workspaceId: workspace.id, missionId: created.missionId, actor: "owner" });
  const tasks = await store.listTasks(workspace.id, {});
  await store.claimTask(tasks[0]!.id, alpha.agent.id);
  const answer = JSON.stringify({ answer: "the answer" });
  await store.updateTask(tasks[0]!.id, alpha.agent.id, { status: "done", result: answer });
  await missions.onTaskCompleted({ workspaceId: workspace.id, taskId: tasks[0]!.id, resultBody: answer, actor: alpha.agent.id });
  return { db, store, missions, routines, memory, workspace, missionId: created.missionId, alpha: alpha.agent };
}

describe("routines", () => {
  it("accepted missions become templates and manual rerun creates a fresh mission", async () => {
    const { routines, workspace, missionId, missions } = await acceptedMission();
    const saved = await routines.saveTemplate({ workspaceId: workspace.id, missionId, actor: "owner" });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    const ran = await routines.runTemplate(workspace.id, saved.templateId!, "owner");
    expect(ran.ok).toBe(true);
    expect(ran.missionId).toBeTruthy();
    expect(ran.missionId).not.toBe(missionId);
    // the replay is a real mission in the running state
    const detail = await missions.getMission(workspace.id, ran.missionId!);
    expect(detail?.mission.status).toBe("running");
    // original artifact remains readable: the accepted source mission is untouched
    const original = await missions.getMission(workspace.id, missionId);
    expect(original?.mission.status).toBe("accepted");
  });

  it("only accepted missions become templates", async () => {
    const { routines, workspace } = await acceptedMission();
    const rejected = await routines.saveTemplate({ workspaceId: workspace.id, missionId: "mi_nonexistent", actor: "owner" });
    expect(rejected.ok).toBe(false);
  });

  it("overlap never duplicates: the same occurrence instant fires once", async () => {
    const { routines, db, workspace, missionId } = await acceptedMission();
    const saved = await routines.saveTemplate({ workspaceId: workspace.id, missionId, actor: "owner", cadenceMinutes: 60 });
    if (!saved.ok) throw new Error("setup");
    // force the template due and fire twice at the same instant
    const dueAt = new Date(Date.now() - 1000).toISOString();
    await db.prepare("UPDATE templates SET next_at = ? WHERE id = ?").bind(dueAt, saved.templateId).run();
    const first = await routines.fireDue(new Date().toISOString());
    expect(first.fired).toBe(1);
    // rewind the clock: same instant comes due again
    await db.prepare("UPDATE templates SET next_at = ? WHERE id = ?").bind(dueAt, saved.templateId).run();
    const second = await routines.fireDue(new Date().toISOString());
    expect(second.fired).toBe(0);
    expect(second.skipped).toBe(1);
  });

  it("stripped templates never carry the original assignee", async () => {
    const { routines, db, workspace, missionId, alpha } = await acceptedMission();
    const saved = await routines.saveTemplate({ workspaceId: workspace.id, missionId, actor: "owner" });
    if (!saved.ok) throw new Error("setup");
    const row = await db.prepare("SELECT spec_json FROM templates WHERE id = ?").bind(saved.templateId).first<{ spec_json: string }>();
    expect(row?.spec_json).not.toContain(alpha.id);
  });
});

describe("decision memory", () => {
  it("rules activate, expire and delete honestly", async () => {
    const { memory, workspace } = await acceptedMission();
    const id = await memory.addRule({ workspaceId: workspace.id, rule: "quote prices in CAD", actor: "owner" });
    let rules = await memory.activeRules(workspace.id);
    expect(rules.length).toBe(1);
    expect(rules[0]!.rule).toBe("quote prices in CAD");
    // expired rules never surface
    await memory.addRule({ workspaceId: workspace.id, rule: "old rule", expiresAt: new Date(Date.now() - 1000).toISOString(), actor: "owner" });
    rules = await memory.activeRules(workspace.id);
    expect(rules.length).toBe(1);
    await memory.correctRule(workspace.id, id, "quote prices in CAD unless the client is US-based", "owner");
    rules = await memory.activeRules(workspace.id);
    expect(rules[0]!.rule).toContain("unless");
    await memory.deleteRule(workspace.id, id);
    rules = await memory.activeRules(workspace.id);
    expect(rules.length).toBe(0);
  });
});

describe("transfer packets", () => {
  it("packets carry goal, accepted outputs and remaining work without transcripts", async () => {
    const { db, workspace, missionId, missions } = await acceptedMission();
    const built = await buildTransferPacket(db, missions, { workspaceId: workspace.id, missionId, actor: "owner" });
    expect(built.ok).toBe(true);
    const row = await db.prepare("SELECT packet_json FROM transfer_packets WHERE id = ?").bind(built.packetId).first<{ packet_json: string }>();
    const packet = JSON.parse(row!.packet_json);
    expect(packet.goal).toBe("weekly status summary");
    expect(packet.acceptedOutputs.length).toBe(1);
    expect(JSON.stringify(packet)).not.toContain("transcript");
  });
});

it("active memory rules travel with materialized mission tasks", async () => {
  const db = createTestD1();
  const store = createD1Store(db);
  const missions = createMissionStore(db, store);
  const { workspace } = await store.createWorkspace({ name: "memory test", mode: "peer" });
  const alpha = await store.createAgent(workspace.id, { name: "alpha", platform: "chatgpt", wake: { kind: "poll" }, role: "member" });
  await db
    .prepare("INSERT INTO memory_rules (id, workspace_id, rule, scope, readers, source_artifact_id, created_by, expires_at, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, ?)")
    .bind("mr_1", workspace.id, "prefer tools with a free tier", "workspace", "agents", "owner", new Date().toISOString())
    .run();
  const spec = starterPlan("ask-return", { goal: "pick a tool", assigneeAgentId: alpha.agent.id });
  const created = await missions.createMission({ workspaceId: workspace.id, goal: spec.goal, spec, starter: "ask-return", actor: "owner" });
  if (!created.ok) throw new Error("setup");
  await missions.startMission({ workspaceId: workspace.id, missionId: created.missionId, actor: "owner" });
  const tasks = await store.listTasks(workspace.id, {});
  expect(tasks[0]?.brief).toContain("prefer tools with a free tier");
});

it("transfer delivery creates a scoped continuation task for the destination", async () => {
  const db = createTestD1();
  const store = createD1Store(db);
  const missions = createMissionStore(db, store);
  const { workspace } = await store.createWorkspace({ name: "transfer test", mode: "peer" });
  const alpha = await store.createAgent(workspace.id, { name: "alpha", platform: "chatgpt", wake: { kind: "poll" }, role: "member" });
  const beta = await store.createAgent(workspace.id, { name: "beta", platform: "muse", wake: { kind: "poll" }, role: "member" });
  const spec = starterPlan("ask-return", { goal: "write the launch brief", assigneeAgentId: alpha.agent.id });
  const created = await missions.createMission({ workspaceId: workspace.id, goal: spec.goal, spec, starter: "ask-return", actor: "owner" });
  if (!created.ok) throw new Error("setup");
  await missions.startMission({ workspaceId: workspace.id, missionId: created.missionId, actor: "owner" });
  const tasks = await store.listTasks(workspace.id, {});
  await store.claimTask(tasks[0]!.id, alpha.agent.id);
  await store.updateTask(tasks[0]!.id, alpha.agent.id, { status: "done", result: JSON.stringify({ answer: "draft one" }) });
  await missions.onTaskCompleted({ workspaceId: workspace.id, taskId: tasks[0]!.id, resultBody: JSON.stringify({ answer: "draft one" }), actor: alpha.agent.id });

  const { buildTransferPacket, deliverTransferPacket } = await import("../src/missions/routines.js");
  const built = await buildTransferPacket(db, missions, { workspaceId: workspace.id, missionId: created.missionId, actor: "owner" });
  expect(built.ok).toBe(true);
  const delivered = await deliverTransferPacket(db, store, { workspaceId: workspace.id, packetId: built.packetId!, destinationAgentId: beta.agent.id });
  expect(delivered.ok).toBe(true);

  const after = await store.listTasks(workspace.id, {});
  const continuation = after.find((t) => t.id === delivered.taskId)!;
  expect(continuation.assignedTo).toBe(beta.agent.id);
  expect(continuation.brief).toContain("write the launch brief");
  expect(continuation.brief).toContain("draft one");
  // no transcript scraping: the brief carries scoped outputs, not chat history
  expect(continuation.brief).not.toContain("claimed");
});
