import { describe, expect, it } from "vitest";
import { createTestD1 } from "./testD1.js";
import { createD1Store } from "../src/store/d1Store.js";
import { disconnectAgent, pauseAgent, resumeAgent, removeAgent, deleteAgent, lifecycleOf } from "../src/agents/lifecycle.js";

async function setup() {
  const db = createTestD1();
  const store = createD1Store(db);
  const { workspace } = await store.createWorkspace({ name: "ws", mode: "peer" });
  const { agent, token } = await store.createAgent(workspace.id, { name: "tester", platform: "devin" });
  return { db, store, workspace, agent, token };
}

describe("agent lifecycle", () => {
  it("pause and resume transition cleanly and reject invalid moves", async () => {
    const { db, agent } = await setup();
    expect(await lifecycleOf(db, agent.id)).toBe("active");
    const paused = await pauseAgent(db, agent.id);
    expect(paused.ok).toBe(true);
    expect(await lifecycleOf(db, agent.id)).toBe("paused");
    // pausing twice is refused: the operation is honest about state
    expect((await pauseAgent(db, agent.id)).ok).toBe(false);
    expect((await resumeAgent(db, agent.id)).ok).toBe(true);
    expect(await lifecycleOf(db, agent.id)).toBe("active");
    // resuming an active agent is equally refused
    expect((await resumeAgent(db, agent.id)).ok).toBe(false);
  });

  it("disconnection kills the credential so the old token resolves to nothing", async () => {
    const { db, store, agent, token } = await setup();
    // sanity: the token authenticates before disconnect
    expect((await store.getAgentByToken(token))?.id).toBe(agent.id);
    const result = await disconnectAgent(db, agent.id);
    expect(result.ok).toBe(true);
    expect(result.effects).toContain("credentials revoked");
    // the same token presented after disconnection must match nothing
    expect(await store.getAgentByToken(token)).toBeNull();
    expect(await lifecycleOf(db, agent.id)).toBe("disconnected");
    // a disconnected agent cannot resume: reconnection is the only path back
    expect((await resumeAgent(db, agent.id)).ok).toBe(false);
  });

  it("disconnection cancels subscriptions, wakes and pairing intents", async () => {
    const { db, agent, workspace } = await setup();
    const workspaceIdOf = (_a: unknown) => workspace.id;
    const now = new Date().toISOString();
    await db.prepare("INSERT INTO event_subscriptions (id, workspace_id, agent_id, event_name, arguments_json, callback_url, secret, refresh_before, created_at) VALUES ('es1', ?, ?, 'message.received', '{}', 'https://example.com/hook', 'whsec_x', ?, ?)")
      .bind(workspaceIdOf(agent), agent.id, new Date(Date.now() + 3600000).toISOString(), now).run();
    await db.prepare("INSERT INTO outbox (id, workspace_id, agent_id, event, payload, status, attempts, next_attempt_at, created_at) VALUES ('ob1', ?, ?, 'inbox_nudge', '{}', 'pending', 0, ?, ?)")
      .bind(workspaceIdOf(agent), agent.id, now, now).run();
    await db.prepare("INSERT INTO pair_intents (id, workspace_id, agent_id, surface, code_hash, state, expires_at, created_at) VALUES ('pi1', ?, ?, 'devin', 'hash', 'pending', ?, ?)")
      .bind(workspaceIdOf(agent), agent.id, new Date(Date.now() + 60000).toISOString(), now).run();
    const result = await disconnectAgent(db, agent.id);
    expect(result.ok).toBe(true);
    expect(result.effects.join(" ")).toContain("event subscription(s) deleted");
    expect(result.effects.join(" ")).toContain("wake(s) cancelled");
    expect(result.effects.join(" ")).toContain("pairing intent(s) cancelled");
    const sub = await db.prepare("SELECT COUNT(*) AS n FROM event_subscriptions WHERE agent_id = ?").bind(agent.id).first<{ n: number }>();
    expect(sub!.n).toBe(0);
    const wake = await db.prepare("SELECT status FROM outbox WHERE id = 'ob1'").first<{ status: string }>();
    expect(wake!.status).toBe("skipped");
    const intent = await db.prepare("SELECT state FROM pair_intents WHERE id = 'pi1'").first<{ state: string }>();
    expect(intent!.state).toBe("cancelled");
  });

  it("removal returns unfinished tasks to the pool with an audit trail", async () => {
    const { db, store, workspace, agent } = await setup();
    const task = await store.createTask({ workspaceId: workspace.id, title: "in flight", brief: "b", createdBy: agent.id });
    await store.claimTask(task.id, agent.id);
    const before = await store.getTask(task.id);
    expect(before!.status).toBe("claimed");
    const result = await removeAgent(db, store, agent.id);
    expect(result.ok).toBe(true);
    expect(result.effects.join(" ")).toContain("returned to the open pool");
    const after = await store.getTask(task.id);
    expect(after!.status).toBe("open");
    expect(after!.assignedTo).toBeNull();
    const activity = await store.listActivity(workspace.id);
    expect(activity.some((e) => e.summary.includes("returned to the pool"))).toBe(true);
    expect(await lifecycleOf(db, agent.id)).toBe("removed");
  });

  it("removal is terminal for disconnection and preserves attribution", async () => {
    const { db, store, workspace, agent } = await setup();
    const thread = await store.createThread({ workspaceId: workspace.id, subject: "s", createdBy: agent.id });
    await store.postMessage({ workspaceId: workspace.id, threadId: thread.id, fromAgentId: agent.id, toAgentId: null, body: "hello", format: "text", hop: 1 });
    await removeAgent(db, store, agent.id);
    expect((await disconnectAgent(db, agent.id)).ok).toBe(false);
    // the agent's authored messages still attribute to it
    const messages = await store.listMessages(thread.id);
    expect(messages[0]!.fromAgentId).toBe(agent.id);
  });

  it("deletion scrubs identity but keeps the row for attribution", async () => {
    const { db, store, workspace, agent } = await setup();
    const result = await deleteAgent(db, store, agent.id);
    expect(result.ok).toBe(true);
    expect(result.effects.join(" ")).toContain("identity scrubbed");
    const row = await db.prepare("SELECT name, description, lifecycle FROM agents WHERE id = ?").bind(agent.id).first<{ name: string; description: string; lifecycle: string }>();
    expect(row!.name).toBe("Former agent");
    expect(row!.description).toBe("");
    expect(row!.lifecycle).toBe("removed");
    // the row survives: historical references never dangle
    expect(row).not.toBeNull();
  });

  it("cross-tenant isolation: lifecycle operations never leak across workspaces", async () => {
    const { db, store, workspace, agent, token } = await setup();
    const { workspace: other } = await store.createWorkspace({ name: "other", mode: "peer" });
    const { agent: foreign, token: foreignToken } = await store.createAgent(other.id, { name: "foreign", platform: "devin" });
    // disconnecting the foreign agent must not touch anything in the first workspace
    await disconnectAgent(db, foreign.id);
    const firstWsAgents = await store.listAgents(workspace.id);
    expect(firstWsAgents.some((a) => a.id === agent.id)).toBe(true);
    // the first workspace's own token still authenticates untouched
    expect((await store.getAgentByToken(token))?.id).toBe(agent.id);
    // and the foreign token dies
    expect(await store.getAgentByToken(foreignToken)).toBeNull();
  });

  it("removal is terminal even if a new token is written: resolution refuses removed agents", async () => {
    const { db, store, agent } = await setup();
    await removeAgent(db, store, agent.id);
    // simulate the rotation hole: a fresh credential lands on the row
    const { token: freshToken } = await store.rotateAgentToken(agent.id) ?? {};
    expect(freshToken).toBeTruthy();
    // the token exists but must never resolve: removal is terminal at the
    // resolution layer, not just at the credential layer.
    expect(await store.getAgentByToken(freshToken!)).toBeNull();
  });

  it("reconnection restores a disconnected agent with fresh credentials and refuses other states", async () => {
    const { db, store, agent, token } = await setup();
    // active agents do not need reconnection
    const { reconnectAgent } = await import("../src/agents/lifecycle.js");
    expect((await reconnectAgent(db, store, agent.id)).ok).toBe(false);
    await disconnectAgent(db, agent.id);
    expect(await store.getAgentByToken(token)).toBeNull();
    const result = await reconnectAgent(db, store, agent.id);
    expect(result.ok).toBe(true);
    expect(result.token).toBeTruthy();
    expect(await lifecycleOf(db, agent.id)).toBe("active");
    // the fresh token authenticates and the old one stays dead
    expect((await store.getAgentByToken(result.token!))?.id).toBe(agent.id);
    expect(await store.getAgentByToken(token)).toBeNull();
    // removed agents never come back
    await removeAgent(db, store, agent.id);
    expect((await reconnectAgent(db, store, agent.id)).ok).toBe(false);
  });
});
