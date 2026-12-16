import { describe, expect, it } from "vitest";
import { createD1Store } from "../src/store/d1Store.js";
import { createTestD1 } from "./testD1.js";
import { createConnectionStore } from "../src/connections/store.js";
import { handleMcpRequest } from "../src/mcp/index.js";
import { correlateActivations, ACTIVATION_CORRELATION_MINUTES } from "../src/delivery/activation.js";
import { createWorkStore, newWorkId } from "../src/work/store.js";

const BASE = "https://hub.test";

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
  const { workspace } = await store.createWorkspace({ name: "activation test", mode: "peer" });
  const alpha = await store.createAgent(workspace.id, { name: "alpha", platform: "openai" });
  await connections.backfillLegacyConnections(workspace.id);
  const conn = (await connections.listByAgent(alpha.agent.id))[0]!;
  return { db, store, connections, work, workspace, alpha, conn };
}

async function seedDeliveredJob(work: ReturnType<typeof createWorkStore>, connId: string, agentId: string, workspaceId: string, createdAt: string) {
  const itemId = newWorkId("wi");
  await work.insertWorkItem({
    id: itemId,
    workspace_id: workspaceId,
    recipient_id: agentId,
    connection_id: connId,
    origin_id: null,
    origin_connection_id: null,
    thread_id: null,
    ref_kind: "task",
    ref_id: "t1",
    event_kind: "task.assigned",
    payload_ref: null,
    dedupe_key: `test-${itemId}`,
    state: "outstanding",
    created_at: createdAt,
    expires_at: null,
  });
  const jobId = newWorkId("dj");
  await work.insertDeliveryJob({
    id: jobId,
    work_id: itemId,
    connection_id: connId,
    route: "agent_socket",
    state: "delivered",
    attempts: 1,
    next_at: createdAt,
    lease_id: null,
    lease_until: null,
    last_error_code: null,
    created_at: createdAt,
  });
  return { itemId, jobId };
}

describe("activation correlation", () => {
  it("a contact inside the window marks the job activated as diagnostic evidence only, without promoting verified mode", async () => {
    const { db, connections, alpha, conn, work, workspace } = await setup();
    const deliveryAt = new Date(Date.now() - 4 * 60_000).toISOString();
    const { jobId } = await seedDeliveredJob(work, conn.id, alpha.agent.id, workspace.id, deliveryAt);
    const contactAt = new Date().toISOString();
    const recorded = await correlateActivations(db, connections, { agentId: alpha.agent.id, contactAt });
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.route).toBe("agent_socket");
    const job = (await work.listDeliveryJobsForWork((await db.prepare("SELECT work_id FROM delivery_jobs WHERE id = ?").bind(jobId).first<{ work_id: string }>())!.work_id)).find((j) => j.id === jobId)!;
    expect((job as unknown as { activated_at: string | null }).activated_at).toBe(contactAt);
    const updated = (await connections.listByAgent(alpha.agent.id))[0]!;
    expect(updated.verified_mode).toBeNull();
  });

  it("contact outside the window proves nothing", async () => {
    const { db, connections, alpha, conn, work, workspace } = await setup();
    const longAgo = new Date(Date.now() - (ACTIVATION_CORRELATION_MINUTES + 5) * 60_000).toISOString();
    const { jobId } = await seedDeliveredJob(work, conn.id, alpha.agent.id, workspace.id, longAgo);
    const recorded = await correlateActivations(db, connections, { agentId: alpha.agent.id, contactAt: new Date().toISOString() });
    expect(recorded).toHaveLength(0);
    const row = await db.prepare("SELECT activated_at FROM delivery_jobs WHERE id = ?").bind(jobId).first<{ activated_at: string | null }>();
    expect(row!.activated_at).toBeNull();
    const updated = (await connections.listByAgent(alpha.agent.id))[0]!;
    expect(updated.verified_mode).toBeNull();
  });

  it("without a confirmed delivery there is nothing to correlate", async () => {
    const { db, connections, alpha } = await setup();
    const recorded = await correlateActivations(db, connections, { agentId: alpha.agent.id, contactAt: new Date().toISOString() });
    expect(recorded).toHaveLength(0);
  });

  it("a pending or failed delivery never activates", async () => {
    const { db, connections, alpha, conn, work, workspace } = await setup();
    const recent = new Date(Date.now() - 2 * 60_000).toISOString();
    const { itemId } = await seedDeliveredJob(work, conn.id, alpha.agent.id, workspace.id, recent);
    // downgrade the job to failed: delivery never actually happened
    await db.prepare("UPDATE delivery_jobs SET state = 'failed' WHERE work_id = ?").bind(itemId).run();
    const recorded = await correlateActivations(db, connections, { agentId: alpha.agent.id, contactAt: new Date().toISOString() });
    expect(recorded).toHaveLength(0);
  });

  it("the full chain through real MCP contact records activation diagnostically without promotion", async () => {
    const { db, store, connections, alpha, conn, work, workspace } = await setup();
    const recent = new Date(Date.now() - 3 * 60_000).toISOString();
    const { jobId } = await seedDeliveredJob(work, conn.id, alpha.agent.id, workspace.id, recent);
    const res = await handleMcpRequest(
      post(`/mcp/${alpha.token}`, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } }),
      store,
      BASE,
      undefined,
      connections,
      undefined,
      undefined,
      undefined,
      db,
    );
    expect(res.status).toBe(200);
    const row = await db.prepare("SELECT activated_at FROM delivery_jobs WHERE id = ?").bind(jobId).first<{ activated_at: string | null }>();
    expect(row!.activated_at).not.toBeNull();
    const updated = (await connections.listByAgent(alpha.agent.id))[0]!;
    expect(updated.verified_mode).toBeNull();
  });
});
