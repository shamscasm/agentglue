import { describe, expect, it } from "vitest";
import { createTestD1 } from "./testD1.js";
import { createD1Store } from "../src/store/d1Store.js";
import { createConnectionStore } from "../src/connections/store.js";
import { acknowledgeDeliveryTest, hashChallenge, newChallenge, newTestId } from "../src/delivery/testDelivery.js";

async function setup() {
  const db = createTestD1();
  const store = createD1Store(db);
  const connections = createConnectionStore(db);
  const { workspace } = await store.createWorkspace({ name: "delivery tests", mode: "peer" });
  const alpha = await store.createAgent(workspace.id, { name: "alpha", platform: "openai" });
  const beta = await store.createAgent(workspace.id, { name: "beta", platform: "anthropic" });
  await connections.backfillLegacyConnections(workspace.id);
  const conn = (await connections.listByAgent(alpha.agent.id))[0]!;
  return { db, store, connections, workspace, alpha, beta, conn };
}

async function insertPushedTest(db: D1Database, input: { workspaceId: string; agentId: string; connectionId: string; challenge: string; ttlSeconds?: number }) {
  const now = new Date();
  const id = newTestId();
  await db
    .prepare("INSERT INTO delivery_tests (id, workspace_id, agent_id, connection_id, route, challenge_hash, state, created_at, pushed_at, expires_at) VALUES (?, ?, ?, ?, 'agent_socket', ?, 'pushed', ?, ?, ?)")
    .bind(
      id,
      input.workspaceId,
      input.agentId,
      input.connectionId,
      hashChallenge(input.challenge),
      now.toISOString(),
      now.toISOString(),
      new Date(now.getTime() + (input.ttlSeconds ?? 180) * 1000).toISOString(),
    )
    .run();
  return id;
}

describe("challenge-based delivery verification", () => {
  it("a correct echo promotes verified mode with stage timings", async () => {
    const { db, workspace, alpha, conn } = await setup();
    const challenge = newChallenge();
    await insertPushedTest(db, { workspaceId: workspace.id, agentId: alpha.agent.id, connectionId: conn.id, challenge });
    const result = await acknowledgeDeliveryTest(db, { agentId: alpha.agent.id, challenge });
    expect(result.ok).toBe(true);
    expect(result.row!.state).toBe("acknowledged");
    expect(result.row!.acknowledged_at).not.toBeNull();
    const updated = await db.prepare("SELECT verified_mode, verified_at FROM connections WHERE id = ?").bind(conn.id).first<{ verified_mode: string; verified_at: string }>();
    expect(updated!.verified_mode).toBe("agent_socket");
    expect(updated!.verified_at).not.toBeNull();
  });

  it("the wrong agent cannot consume another agent's challenge", async () => {
    const { db, workspace, alpha, beta, conn } = await setup();
    const challenge = newChallenge();
    await insertPushedTest(db, { workspaceId: workspace.id, agentId: alpha.agent.id, connectionId: conn.id, challenge });
    const result = await acknowledgeDeliveryTest(db, { agentId: beta.agent.id, challenge });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("not issued to you");
    const row = await db.prepare("SELECT state FROM delivery_tests").first<{ state: string }>();
    expect(row!.state).toBe("pushed");
  });

  it("challenges are single use even under correct repetition", async () => {
    const { db, workspace, alpha, conn } = await setup();
    const challenge = newChallenge();
    await insertPushedTest(db, { workspaceId: workspace.id, agentId: alpha.agent.id, connectionId: conn.id, challenge });
    expect((await acknowledgeDeliveryTest(db, { agentId: alpha.agent.id, challenge })).ok).toBe(true);
    const second = await acknowledgeDeliveryTest(db, { agentId: alpha.agent.id, challenge });
    expect(second.ok).toBe(false);
    expect(second.error).toContain("consumed");
  });

  it("expired challenges are rejected and marked expired", async () => {
    const { db, workspace, alpha, conn } = await setup();
    const challenge = newChallenge();
    await insertPushedTest(db, { workspaceId: workspace.id, agentId: alpha.agent.id, connectionId: conn.id, challenge, ttlSeconds: -10 });
    const result = await acknowledgeDeliveryTest(db, { agentId: alpha.agent.id, challenge });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("expired");
    const conn2 = await db.prepare("SELECT verified_mode FROM connections WHERE id = ?").bind(conn.id).first<{ verified_mode: string | null }>();
    expect(conn2!.verified_mode).toBeNull();
  });

  it("a challenge that was never pushed cannot be acknowledged", async () => {
    const { db, workspace, alpha, conn } = await setup();
    const challenge = newChallenge();
    const now = new Date();
    await db
      .prepare("INSERT INTO delivery_tests (id, workspace_id, agent_id, connection_id, route, challenge_hash, state, created_at, expires_at) VALUES (?, ?, ?, ?, 'agent_socket', ?, 'no_route', ?, ?)")
      .bind(newTestId(), workspace.id, alpha.agent.id, conn.id, hashChallenge(challenge), now.toISOString(), new Date(now.getTime() + 180000).toISOString())
      .run();
    const result = await acknowledgeDeliveryTest(db, { agentId: alpha.agent.id, challenge });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("never delivered");
  });

  it("an invented challenge matches nothing", async () => {
    const { db, alpha } = await setup();
    const result = await acknowledgeDeliveryTest(db, { agentId: alpha.agent.id, challenge: "agc-fabricated000000000" });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("unknown");
  });

  it("acknowledgment through a revoked connection's test is refused", async () => {
    const { db, workspace, alpha, conn } = await setup();
    const challenge = newChallenge();
    await insertPushedTest(db, { workspaceId: workspace.id, agentId: alpha.agent.id, connectionId: conn.id, challenge });
    await db.prepare("UPDATE connections SET state = 'revoked', revoked_at = ? WHERE id = ?").bind(new Date().toISOString(), conn.id).run();
    const result = await acknowledgeDeliveryTest(db, { agentId: alpha.agent.id, challenge });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("no longer exists");
  });

  it("credential rotation after verification erases the earned evidence", async () => {
    const { db, store, workspace, alpha, conn } = await setup();
    const challenge = newChallenge();
    await insertPushedTest(db, { workspaceId: workspace.id, agentId: alpha.agent.id, connectionId: conn.id, challenge });
    await acknowledgeDeliveryTest(db, { agentId: alpha.agent.id, challenge });
    expect((await db.prepare("SELECT verified_mode FROM connections WHERE id = ?").bind(conn.id).first<{ verified_mode: string }>())!.verified_mode).toBe("agent_socket");
    await store.rotateAgentToken(alpha.agent.id);
    const after = await db.prepare("SELECT verified_mode, verified_at FROM connections WHERE id = ?").bind(conn.id).first<{ verified_mode: string | null; verified_at: string | null }>();
    expect(after!.verified_mode).toBeNull();
    expect(after!.verified_at).toBeNull();
  });
});
