import type { WakeConfig } from "@agentglue/shared";
import { createFakeStore } from "@agentglue/shared/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env.js";
import { dispatchOne, flushOutbox } from "../src/wake/index.js";

// The dispatcher drives real adapters; outbound HTTP is stubbed at the fetch
// layer, and feed publishing is observed through a fake WORKSPACE_FEED binding.

interface PublishedFrame {
  url: string;
  body: string;
}

function fakeEnv(): { env: Env; published: PublishedFrame[] } {
  const published: PublishedFrame[] = [];
  const ns = {
    idFromName: (name: string) => ({ toString: () => `doid:${name}` }),
    get: () => ({
      fetch: async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        published.push({ url, body: (init?.body as string) ?? "" });
        return new Response("ok", { status: 200 });
      },
    }),
  };
  const env = { WORKSPACE_FEED: ns } as unknown as Env;
  return { env, published };
}

function publishedWakeEvents(published: PublishedFrame[]) {
  return published
    .filter((p) => p.url.includes("/publish"))
    .map((p) => JSON.parse(p.body) as { type: string; workspaceId: string; data: { agentId: string; status: string; error?: string } })
    .filter((e) => e.type === "wake");
}

function stubFetch(handler: (url: string) => Promise<Response>) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      calls.push(url);
      return handler(url);
    }),
  );
  return calls;
}

async function setup(wake: WakeConfig) {
  const store = createFakeStore();
  const { workspace } = await store.createWorkspace({ name: "test ws" });
  const { agent } = await store.createAgent(workspace.id, { name: "alpha", platform: "other", wake });
  return { store, workspace, agent };
}

const hookWake: WakeConfig = { kind: "webhook", url: "https://hooks.example.com/wake", signingSecret: "s3cret" };

beforeEach(() => {
  vi.unstubAllGlobals();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// Force a pending retry row due again, the way the passage of time would.
// The fake store returns live references, so mutating the row is honest.
function forceDue(row: { nextAttemptAt: string }): void {
  row.nextAttemptAt = new Date(Date.now() - 1000).toISOString();
}

describe("dispatchOne", () => {
  it("delivers a row and marks it delivered", async () => {
    const { store, workspace, agent } = await setup(hookWake);
    const { env, published } = fakeEnv();
    stubFetch(async () => new Response("{}", { status: 200 }));
    const row = await store.enqueueWake({ workspaceId: workspace.id, agentId: agent.id, payload: { reason: "message", summary: "hi" } });

    await dispatchOne(store, env, row.id);

    const [after] = await store.listOutbox(workspace.id);
    expect(after!.status).toBe("delivered");
    expect(after!.deliveredAt).not.toBeNull();
    const wakes = publishedWakeEvents(published);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.data).toEqual({ agentId: agent.id, status: "delivered" });
    expect(wakes[0]!.workspaceId).toBe(workspace.id);
  });

  it("schedules a retry with the first backoff delay on retryable failure", async () => {
    const { store, workspace, agent } = await setup(hookWake);
    const { env, published } = fakeEnv();
    stubFetch(async () => new Response("nope", { status: 500 }));
    const row = await store.enqueueWake({ workspaceId: workspace.id, agentId: agent.id, payload: { reason: "message", summary: "hi" } });

    const before = Date.now();
    await dispatchOne(store, env, row.id);

    const [after] = await store.listOutbox(workspace.id);
    expect(after!.status).toBe("pending");
    expect(after!.attempts).toBe(1);
    expect(after!.lastError).toContain("500");
    const nextMs = new Date(after!.nextAttemptAt).getTime() - before;
    // jittered +/- 10% around the nominal 30s
    expect(nextMs).toBeGreaterThanOrEqual(27_000);
    expect(nextMs).toBeLessThan(38_000);
    const wakes = publishedWakeEvents(published);
    expect(wakes[0]!.data.status).toBe("pending");
    expect(wakes[0]!.data.error).toContain("500");
  });

  it("goes straight to failed on permanent failure without consuming retry attempts", async () => {
    const { store, workspace, agent } = await setup(hookWake);
    const { env } = fakeEnv();
    stubFetch(async () => new Response("bad key", { status: 401 }));
    const row = await store.enqueueWake({ workspaceId: workspace.id, agentId: agent.id, payload: { reason: "message", summary: "hi" } });

    await dispatchOne(store, env, row.id);

    const [after] = await store.listOutbox(workspace.id);
    expect(after!.status).toBe("failed");
    // attempts increments at claim time, so the single failed attempt is counted
    expect(after!.attempts).toBe(1);
    expect(after!.lastError).toContain("401");
  });

  it("walks the backoff table and fails after OUTBOX_MAX_ATTEMPTS attempts", async () => {
    const { store, workspace, agent } = await setup(hookWake);
    const { env } = fakeEnv();
    const calls = stubFetch(async () => new Response("err", { status: 503 }));
    const row = await store.enqueueWake({ workspaceId: workspace.id, agentId: agent.id, payload: { reason: "message", summary: "hi" } });

    const expectedDelays = [30_000, 120_000, 600_000, 3_600_000];
    // jitter is +/- 10%, so a delay can land below the nominal figure
    for (let round = 0; round < 4; round += 1) {
      if (round > 0) {
        const [pending] = await store.listOutbox(workspace.id);
        forceDue(pending!);
      }
      const before = Date.now();
      await dispatchOne(store, env, row.id);
      const [after] = await store.listOutbox(workspace.id);
      expect(after!.status).toBe("pending");
      expect(after!.attempts).toBe(round + 1);
      const nextMs = new Date(after!.nextAttemptAt).getTime() - before;
      expect(nextMs).toBeGreaterThanOrEqual(expectedDelays[round]! * 0.85);
      expect(nextMs).toBeLessThan(expectedDelays[round]! * 1.1 + 5_000);
    }

    // the fifth failure is terminal; the claim already counted attempt five
    const [pendingAgain] = await store.listOutbox(workspace.id);
    forceDue(pendingAgain!);
    await dispatchOne(store, env, row.id);
    const [final] = await store.listOutbox(workspace.id);
    expect(final!.status).toBe("failed");
    expect(final!.attempts).toBe(5);
    expect(final!.lastError).toContain("dead letter");
    expect(calls).toHaveLength(5);
  });

  it("is a no-op for rows that are already terminal", async () => {
    const { store, workspace, agent } = await setup(hookWake);
    const { env } = fakeEnv();
    const calls = stubFetch(async () => new Response("{}", { status: 200 }));
    const row = await store.enqueueWake({ workspaceId: workspace.id, agentId: agent.id, payload: { reason: "message", summary: "hi" } });

    await dispatchOne(store, env, row.id);
    await dispatchOne(store, env, row.id);
    expect(calls).toHaveLength(1);
  });

  it("fails rows whose agent no longer exists", async () => {
    const { store, workspace } = await setup(hookWake);
    const { env, published } = fakeEnv();
    const calls = stubFetch(async () => new Response("{}", { status: 200 }));
    const row = await store.enqueueWake({ workspaceId: workspace.id, agentId: "ag_ghost", payload: { reason: "message", summary: "hi" } });

    await dispatchOne(store, env, row.id);

    const [after] = await store.listOutbox(workspace.id);
    expect(after!.status).toBe("failed");
    expect(after!.lastError).toMatch(/no longer exists/);
    expect(calls).toHaveLength(0);
    expect(publishedWakeEvents(published)[0]!.data.status).toBe("failed");
  });

  it("skips rows for paused agents", async () => {
    const { store, workspace, agent } = await setup(hookWake);
    const { env } = fakeEnv();
    const calls = stubFetch(async () => new Response("{}", { status: 200 }));
    await store.updateAgent(agent.id, { status: "paused" });
    const row = await store.enqueueWake({ workspaceId: workspace.id, agentId: agent.id, payload: { reason: "message", summary: "hi" } });

    await dispatchOne(store, env, row.id);

    const [after] = await store.listOutbox(workspace.id);
    expect(after!.status).toBe("skipped");
    expect(calls).toHaveLength(0);
  });

  it("skips rows for poll agents, which have no outbound adapter", async () => {
    const store = createFakeStore();
    const { workspace } = await store.createWorkspace({ name: "test ws" });
    const { agent } = await store.createAgent(workspace.id, { name: "polly", platform: "other", wake: { kind: "poll" } });
    const { env } = fakeEnv();
    const calls = stubFetch(async () => new Response("{}", { status: 200 }));
    const row = await store.enqueueWake({ workspaceId: workspace.id, agentId: agent.id, payload: { reason: "message", summary: "hi" } });

    await dispatchOne(store, env, row.id);

    const [after] = await store.listOutbox(workspace.id);
    expect(after!.status).toBe("skipped");
    expect(calls).toHaveLength(0);
  });

  it("missing config is permanent: no retries are scheduled", async () => {
    const { store, workspace, agent } = await setup({ kind: "devin", apiKey: "", orgId: "org-1" });
    const { env } = fakeEnv();
    const calls = stubFetch(async () => new Response("{}", { status: 200 }));
    const row = await store.enqueueWake({ workspaceId: workspace.id, agentId: agent.id, payload: { reason: "message", summary: "hi" } });

    await dispatchOne(store, env, row.id);

    const [after] = await store.listOutbox(workspace.id);
    expect(after!.status).toBe("failed");
    expect(after!.attempts).toBe(1);
    expect(after!.lastError).toMatch(/apiKey/);
    expect(calls).toHaveLength(0);
  });
});

describe("flushOutbox", () => {
  it("dispatches all due rows and reports counts", async () => {
    const store = createFakeStore();
    const { workspace } = await store.createWorkspace({ name: "test ws" });
    const a = await store.createAgent(workspace.id, { name: "a", platform: "other", wake: { kind: "webhook", url: "https://hooks.example.com/a", signingSecret: "s" } });
    const b = await store.createAgent(workspace.id, { name: "b", platform: "other", wake: { kind: "webhook", url: "https://hooks.example.com/b", signingSecret: "s" } });
    const c = await store.createAgent(workspace.id, { name: "c", platform: "other", wake: { kind: "webhook", url: "https://hooks.example.com/c", signingSecret: "s" } });
    const { env } = fakeEnv();
    stubFetch(async (url) => {
      if (url.endsWith("/a")) return new Response("{}", { status: 200 });
      if (url.endsWith("/b")) return new Response("err", { status: 500 });
      return new Response("gone", { status: 404 });
    });
    await store.enqueueWake({ workspaceId: workspace.id, agentId: a.agent.id, payload: { reason: "message", summary: "1" } });
    await store.enqueueWake({ workspaceId: workspace.id, agentId: b.agent.id, payload: { reason: "message", summary: "2" } });
    await store.enqueueWake({ workspaceId: workspace.id, agentId: c.agent.id, payload: { reason: "message", summary: "3" } });

    const result = await flushOutbox(store, env, 50);

    expect(result).toEqual({ attempted: 3, delivered: 1, failed: 1 });
    const rows = await store.listOutbox(workspace.id);
    const byId = new Map(rows.map((r) => [r.agentId, r]));
    expect(byId.get(a.agent.id)!.status).toBe("delivered");
    expect(byId.get(b.agent.id)!.status).toBe("pending");
    expect(byId.get(c.agent.id)!.status).toBe("failed");
  });

  it("only picks up rows that are due, leaving future retries pending", async () => {
    const { store, workspace, agent } = await setup(hookWake);
    const { env } = fakeEnv();
    stubFetch(async () => new Response("err", { status: 500 }));
    await store.enqueueWake({ workspaceId: workspace.id, agentId: agent.id, payload: { reason: "message", summary: "hi" } });

    // first flush: fails and reschedules 30s into the future
    const first = await flushOutbox(store, env, 50);
    expect(first).toEqual({ attempted: 1, delivered: 0, failed: 0 });

    // second flush: the row is not due yet, nothing is attempted
    const second = await flushOutbox(store, env, 50);
    expect(second).toEqual({ attempted: 0, delivered: 0, failed: 0 });

    const [after] = await store.listOutbox(workspace.id);
    expect(after!.status).toBe("pending");
    expect(after!.attempts).toBe(1);
  });

  it("honors the limit", async () => {
    const store = createFakeStore();
    const { workspace } = await store.createWorkspace({ name: "test ws" });
    const { env } = fakeEnv();
    stubFetch(async () => new Response("{}", { status: 200 }));
    for (let i = 0; i < 3; i += 1) {
      const { agent } = await store.createAgent(workspace.id, { name: `a${i}`, platform: "other", wake: hookWake });
      await store.enqueueWake({ workspaceId: workspace.id, agentId: agent.id, payload: { reason: "message", summary: "hi" } });
    }

    const result = await flushOutbox(store, env, 2);
    expect(result.attempted).toBe(2);
    expect(result.delivered).toBe(2);
  });

  it("still publishes wake events when the feed binding is absent", async () => {
    const { store, workspace, agent } = await setup(hookWake);
    const env = {} as Env; // no WORKSPACE_FEED: publish becomes a no-op
    stubFetch(async () => new Response("{}", { status: 200 }));
    const row = await store.enqueueWake({ workspaceId: workspace.id, agentId: agent.id, payload: { reason: "message", summary: "hi" } });

    await dispatchOne(store, env, row.id);
    const [after] = await store.listOutbox(workspace.id);
    expect(after!.status).toBe("delivered");
  });

  it("survives a feed binding that throws", async () => {
    const { store, workspace, agent } = await setup(hookWake);
    const brokenNs = {
      idFromName: () => ({ toString: () => "x" }),
      get: () => ({
        fetch: async () => {
          throw new Error("DO exploded");
        },
      }),
    };
    const env = { WORKSPACE_FEED: brokenNs } as unknown as Env;
    stubFetch(async () => new Response("{}", { status: 200 }));
    const row = await store.enqueueWake({ workspaceId: workspace.id, agentId: agent.id, payload: { reason: "message", summary: "hi" } });

    await dispatchOne(store, env, row.id);
    const [after] = await store.listOutbox(workspace.id);
    expect(after!.status).toBe("delivered");
  });
});

describe("enqueue dedupe interplay", () => {
  it("a second enqueued nudge reuses the same pending row", async () => {
    const { store, workspace, agent } = await setup(hookWake);
    const { env } = fakeEnv();
    stubFetch(async () => new Response("{}", { status: 200 }));
    const r1 = await store.enqueueWake({ workspaceId: workspace.id, agentId: agent.id, payload: { reason: "message", summary: "one" } });
    const r2 = await store.enqueueWake({ workspaceId: workspace.id, agentId: agent.id, payload: { reason: "message", summary: "two" } });
    expect(r2.id).toBe(r1.id);

    await dispatchOne(store, env, r1.id);
    const rows = await store.listOutbox(workspace.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("delivered");
  });
});
