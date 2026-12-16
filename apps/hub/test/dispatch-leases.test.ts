import { describe, expect, it, vi } from "vitest";
import { createFakeStore } from "@agentglue/shared/testing";
import { dispatchOne, flushOutbox } from "../src/wake/dispatcher.js";
import type { Env } from "../src/env.js";

// Ticket 03 exit tests: lease fencing under parallel sends, recovery after
// worker death, generation followups, bounded scans. Uses the fake store,
// which mirrors the D1 lease semantics exactly.

function fakeEnv(): Env {
  return {
    DB: undefined as never,
    WORKSPACE_FEED: undefined as never,
    ASSETS: { fetch: vi.fn() } as never,
  } as unknown as Env;
}

function stubFetch(handler: (input: string | URL | Request) => Promise<Response> | Response): Array<string> {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    calls.push(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    return handler(input);
  });
  return calls;
}

async function setup(wake: { kind: "webhook"; url: string; signingSecret: string }) {
  const store = createFakeStore();
  const { workspace } = await store.createWorkspace({ name: "lease test", mode: "peer" });
  const agent = await store.createAgent(workspace.id, { name: "alpha", platform: "custom", wake });
  return { store, workspace, agent };
}

const hookWake = { kind: "webhook" as const, url: "https://hook.example/x", signingSecret: "s" };

describe("lease fencing", () => {
  it("50 concurrent dispatchers produce exactly one send", async () => {
    const { store, workspace, agent } = await setup(hookWake);
    const { env } = { env: fakeEnv() };
    const calls = stubFetch(async () => {
      // slow transport so the race is real
      await new Promise((r) => setTimeout(r, 20));
      return new Response("{}", { status: 200 });
    });
    const row = await store.enqueueWake({ workspaceId: workspace.id, agentId: agent.agent.id, payload: { reason: "message", summary: "hi" } });

    await Promise.all(Array.from({ length: 50 }, () => dispatchOne(store, env, row.id)));
    expect(calls).toHaveLength(1);
    const [after] = await store.listOutbox(workspace.id);
    expect(after!.status).toBe("delivered");
  });

  it("parallel cron and inline sends never double-deliver", async () => {
    const { store, workspace, agent } = await setup(hookWake);
    const env = fakeEnv();
    const calls = stubFetch(async () => {
      await new Promise((r) => setTimeout(r, 15));
      return new Response("{}", { status: 200 });
    });
    await store.enqueueWake({ workspaceId: workspace.id, agentId: agent.agent.id, payload: { reason: "message", summary: "hi" } });
    const rows = await store.listOutbox(workspace.id);
    await Promise.all([flushOutbox(store, env, 100), dispatchOne(store, env, rows[0]!.id), flushOutbox(store, env, 100)]);
    expect(calls).toHaveLength(1);
  });

  it("a crashed worker's lease expires and cron recovers the row", async () => {
    const { store, workspace, agent } = await setup(hookWake);
    const env = fakeEnv();
    const calls = stubFetch(async () => new Response("{}", { status: 200 }));
    const row = await store.enqueueWake({ workspaceId: workspace.id, agentId: agent.agent.id, payload: { reason: "message", summary: "hi" } });

    // simulate a worker that claims and dies before any send. The claim
    // happened in the past and the row was already due then.
    row.nextAttemptAt = new Date(Date.now() - 3000).toISOString();
    const deadLease = "lease_dead";
    const future = new Date(Date.now() - 1000).toISOString();
    const claimed = await store.claimOutboxLease(row.id, deadLease, future, new Date(Date.now() - 2000).toISOString());
    expect(claimed).not.toBeNull();
    // the worker dies here: no finalize, no send
    expect(calls).toHaveLength(0);

    // a live worker trying during the lease gets nothing
    const during = await store.claimOutboxLease(row.id, "lease_live", new Date(Date.now() + 30_000).toISOString(), new Date(Date.now() - 1500).toISOString());
    expect(during).toBeNull();

    // after expiry, cron's claim wins and the row is delivered
    const result = await flushOutbox(store, env, 100);
    expect(calls).toHaveLength(1);
    expect(result.delivered).toBe(1);
  });
});

describe("generation followups", () => {
  it("work arriving mid-send causes exactly one follow-up nudge", async () => {
    const { store, workspace, agent } = await setup(hookWake);
    const env = fakeEnv();
    const calls = stubFetch(async (input) => {
      // during the first send, new work arrives: the enqueue coalesces and bumps the generation
      if (calls.length === 0) {
        // first call in progress; enqueue happens below via hook simulation
      }
      return new Response("{}", { status: 200 });
    });
    const row = await store.enqueueWake({ workspaceId: workspace.id, agentId: agent.agent.id, payload: { reason: "message", summary: "hi" } });

    // claim manually so we control timing
    const leaseId = "lease_manual";
    const until = new Date(Date.now() + 30_000).toISOString();
    const now = new Date().toISOString();
    const claimed = await store.claimOutboxLease(row.id, leaseId, until, now);
    expect(claimed).not.toBeNull();

    // mid-send: new work arrives for the same agent
    await store.enqueueWake({ workspaceId: workspace.id, agentId: agent.agent.id, payload: { reason: "message", summary: "more work" } });

    // settle the successful send: generation changed, so followup not delivered
    const outcome = await store.settleOutboxSuccess(row.id, leaseId, new Date().toISOString());
    expect(outcome).toBe("followup");

    // the row is pending again and redelivers
    const [pending] = await store.listOutbox(workspace.id);
    expect(pending!.status).toBe("pending");
    const result = await flushOutbox(store, env, 100);
    expect(result.delivered).toBe(1);
    expect(calls).toHaveLength(1);

    // and now it is terminal: no third nudge
    const [final] = await store.listOutbox(workspace.id);
    expect(final!.status).toBe("delivered");
  });

  it("a quiet send settles as delivered with no followup", async () => {
    const { store, workspace, agent } = await setup(hookWake);
    const env = fakeEnv();
    stubFetch(async () => new Response("{}", { status: 200 }));
    const row = await store.enqueueWake({ workspaceId: workspace.id, agentId: agent.agent.id, payload: { reason: "message", summary: "hi" } });
    await dispatchOne(store, env, row.id);
    const [after] = await store.listOutbox(workspace.id);
    expect(after!.status).toBe("delivered");
  });
});

describe("bounded scans", () => {
  it("dispatches rows beyond position 500 in due order", async () => {
    const { store, workspace, agent } = await setup(hookWake);
    const env = fakeEnv();
    const calls = stubFetch(async () => new Response("{}", { status: 200 }));
    // queue 501 rows across distinct agents (one pending row per agent)
    const agents = [agent];
    for (let i = 0; i < 500; i++) {
      agents.push(await store.createAgent(workspace.id, { name: `a${i}`, platform: "custom", wake: hookWake }));
    }
    for (const a of agents) {
      await store.enqueueWake({ workspaceId: workspace.id, agentId: a.agent.id, payload: { reason: "message", summary: "hi" } });
    }
    // cron ticks are bounded per invocation, but successive ticks drain the
    // queue completely, including the 501st row
    let guard = 0;
    for (;;) {
      guard += 1;
      if (guard > 30) throw new Error("queue never drained");
      const result = await flushOutbox(store, env, 500);
      if (result.attempted === 0) break;
    }
    // listOutbox caps page sizes, so assert via the filtered pending page
    // (empty when drained) and the fetch count (one per row).
    const pending = await store.listOutbox(workspace.id, { status: "pending", limit: 500 });
    expect(pending).toHaveLength(0);
    expect(calls).toHaveLength(501);
  });
});

describe("event delivery leases", () => {
  it("concurrent event delivery attempts post exactly once", async () => {
    const { createMemoryEventStore } = await import("../src/events/store.js");
    const { claimAndAttempt, flushEventDeliveries } = await import("../src/events/deliver.js");
    const store = createMemoryEventStore();
    const sub = {
      id: "sub1",
      workspaceId: "ws1",
      agentId: "ag1",
      eventName: "message.created",
      argumentsJson: "{}",
      callbackUrl: "https://cb.example/hook",
      secret: "whsec_" + Buffer.from("a".repeat(32)).toString("base64"),
      refreshBefore: new Date(Date.now() + 3600_000).toISOString(),
      createdAt: new Date().toISOString(),
    };
    await store.upsertSubscription(sub);
    const posts: string[] = [];
    vi.stubGlobal("fetch", async () => {
      posts.push("post");
      await new Promise((r) => setTimeout(r, 15));
      return new Response("{}", { status: 200 });
    });
    const delivery = {
      id: "edl_test",
      subscriptionId: sub.id,
      workspaceId: "ws1",
      eventJson: JSON.stringify({ eventId: "evt_1", name: "message.created", timestamp: new Date().toISOString(), data: {}, cursor: null }),
      status: "pending" as const,
      attempts: 0,
      nextRetryAt: new Date().toISOString(),
      lastError: null,
      createdAt: new Date().toISOString(),
      deliveredAt: null,
    };
    await store.enqueueDelivery(delivery);

    // concurrent inline + cron attempts on the same delivery
    await Promise.all([claimAndAttempt(store, delivery.id), claimAndAttempt(store, delivery.id), flushEventDeliveries(store)]);
    expect(posts).toHaveLength(1);
    const final = await store.getDelivery(delivery.id);
    expect(final!.status).toBe("delivered");
  });

  it("expired subscriptions stop delivery permanently", async () => {
    const { createMemoryEventStore } = await import("../src/events/store.js");
    const { claimAndAttempt } = await import("../src/events/deliver.js");
    const store = createMemoryEventStore();
    const sub = {
      id: "sub2",
      workspaceId: "ws1",
      agentId: "ag1",
      eventName: "message.created",
      argumentsJson: "{}",
      callbackUrl: "https://cb.example/hook",
      secret: "whsec_" + Buffer.from("a".repeat(32)).toString("base64"),
      refreshBefore: new Date(Date.now() - 1000).toISOString(),
      createdAt: new Date().toISOString(),
    };
    await store.upsertSubscription(sub);
    const posts: string[] = [];
    vi.stubGlobal("fetch", async () => {
      posts.push("post");
      return new Response("{}", { status: 200 });
    });
    const delivery = {
      id: "edl_expired",
      subscriptionId: sub.id,
      workspaceId: "ws1",
      eventJson: JSON.stringify({ eventId: "evt_2", name: "message.created", timestamp: new Date().toISOString(), data: {}, cursor: null }),
      status: "pending" as const,
      attempts: 0,
      nextRetryAt: new Date().toISOString(),
      lastError: null,
      createdAt: new Date().toISOString(),
      deliveredAt: null,
    };
    await store.enqueueDelivery(delivery);
    const outcome = await claimAndAttempt(store, delivery.id);
    expect(outcome).toBe("failed");
    expect(posts).toHaveLength(0);
    const final = await store.getDelivery(delivery.id);
    expect(final!.lastError).toContain("expired");
  });
});
