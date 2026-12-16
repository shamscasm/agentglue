import { hashToken } from "@agentglue/shared";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env.js";
import { publishFeedEvent, publishWakeEvent } from "../src/feed/publish.js";
import { WorkspaceFeed } from "../src/feed/workspaceFeed.js";

// Plain-class tests for the WorkspaceFeed Durable Object. The websocket
// upgrade path itself cannot run in Node (undici refuses to construct 101
// responses and WebSocketPair is a workers-only global), so upgrade, hello
// frames and close codes are covered by the workerd integration test in
// feed-integration.test.ts.

interface FakeSocket {
  sent: string[];
  closed: { code: number; reason: string }[];
  throws: boolean;
  attachment: unknown;
  serializeAttachment(a: unknown): void;
  deserializeAttachment(): unknown;
  send(m: string): void;
  close(code?: number, reason?: string): void;
}

function fakeSocket(throws = false, attachment: unknown = null): FakeSocket {
  const sock: FakeSocket = {
    sent: [],
    closed: [],
    throws,
    attachment,
    serializeAttachment(a: unknown) {
      sock.attachment = a;
    },
    deserializeAttachment() {
      return sock.attachment;
    },
    send(m: string) {
      if (sock.throws) throw new Error("socket dead");
      sock.sent.push(m);
    },
    close(code = 1000, reason = "") {
      sock.closed.push({ code, reason });
    },
  };
  return sock;
}

function makeHarness(opts: { ctxId?: string; rowForHash?: (hash: string) => { id: string } | null; sockets?: FakeSocket[] } = {}) {
  const sockets = opts.sockets ?? [];
  const accepted: unknown[] = [];
  const ctx = {
    id: { toString: () => opts.ctxId ?? "doid:ws_1" },
    getWebSockets: () => sockets,
    acceptWebSocket: (ws: unknown) => {
      accepted.push(ws);
    },
  };
  const prepareCalls: { sql: string; binds: unknown[] }[] = [];
  const env = {
    DB: {
      prepare: (sql: string) => ({
        bind: (...binds: unknown[]) => ({
          first: async () => {
            prepareCalls.push({ sql, binds });
            return opts.rowForHash ? opts.rowForHash(binds[0] as string) : null;
          },
        }),
      }),
    },
    WORKSPACE_FEED: {
      idFromName: (name: string) => ({ toString: () => `doid:${name}` }),
    },
  } as unknown as Env;
  const feed = new WorkspaceFeed(ctx as never, env);
  return { feed, sockets, accepted, prepareCalls, env };
}

const sampleEvent = {
  type: "message",
  workspaceId: "ws_1",
  data: {
    id: "msg_1",
    workspaceId: "ws_1",
    threadId: "th_1",
    fromAgentId: "ag_1",
    toAgentId: null,
    body: "hello",
    format: "text",
    hop: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
  },
};

describe("WorkspaceFeed publish route", () => {
  it("broadcasts the exact event body to every connected socket", async () => {
    const a = fakeSocket();
    const b = fakeSocket();
    const { feed } = makeHarness({ sockets: [a as never, b as never] });
    const body = JSON.stringify(sampleEvent);

    const res = await feed.fetch(new Request("https://feed/publish", { method: "POST", body }));

    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; delivered: number };
    expect(json).toEqual({ ok: true, delivered: 2 });
    expect(a.sent).toEqual([body]);
    expect(b.sent).toEqual([body]);
  });

  it("matches nested paths ending in /publish, for forwarded requests", async () => {
    const a = fakeSocket();
    const { feed } = makeHarness({ sockets: [a as never] });
    const body = JSON.stringify(sampleEvent);
    const res = await feed.fetch(new Request("https://feed/internal/publish", { method: "POST", body }));
    expect(res.status).toBe(200);
    expect(a.sent).toEqual([body]);
  });

  it("closes dead sockets without dropping the other recipients", async () => {
    const dead = fakeSocket(true);
    const alive = fakeSocket();
    const { feed } = makeHarness({ sockets: [dead as never, alive as never] });
    const body = JSON.stringify(sampleEvent);

    const res = await feed.fetch(new Request("https://feed/publish", { method: "POST", body }));
    const json = (await res.json()) as { delivered: number };
    expect(json.delivered).toBe(1);
    expect(alive.sent).toEqual([body]);
    expect(dead.closed.length).toBeGreaterThan(0);
  });

  it("never broadcasts owner feed events to agent sockets (isolation regression)", async () => {
    // Ticket 03A leak: feed events used to reach every socket, so an agent
    // connection could observe workspace-wide owner state. Tagged agent
    // sockets must be excluded while owner sockets still receive events.
    const owner = fakeSocket(false, { role: "owner" });
    const untagged = fakeSocket(false, null); // pre-tagging owner socket, treated as owner
    const agent = fakeSocket(false, { role: "agent", connectionId: "cn_legacy_1" });
    const { feed } = makeHarness({ sockets: [owner as never, untagged as never, agent as never] });
    const body = JSON.stringify(sampleEvent);

    const res = await feed.fetch(new Request("https://feed/publish", { method: "POST", body }));
    const json = (await res.json()) as { delivered: number };
    expect(json.delivered).toBe(2);
    expect(owner.sent).toEqual([body]);
    expect(untagged.sent).toEqual([body]);
    expect(agent.sent).toEqual([]);
  });

  it("targeted hints reach only the matching agent connection", async () => {
    const owner = fakeSocket(false, { role: "owner" });
    const agentA = fakeSocket(false, { role: "agent", connectionId: "cn_a" });
    const agentB = fakeSocket(false, { role: "agent", connectionId: "cn_b" });
    const { feed } = makeHarness({ sockets: [owner as never, agentA as never, agentB as never] });
    const frame = JSON.stringify({ v: 1, type: "work.available", itemId: "wi_1", connectionId: "cn_a", generation: 1, expiresAt: null });

    const res = await feed.fetch(
      new Request("https://feed/agent-hint", { method: "POST", body: JSON.stringify({ connectionId: "cn_a", frame }) }),
    );
    const json = (await res.json()) as { delivered: number };
    expect(json.delivered).toBe(1);
    expect(agentA.sent).toEqual([frame]);
    expect(agentB.sent).toEqual([]);
    expect(owner.sent).toEqual([]);
  });

  it("rejects invalid JSON with the hub error shape", async () => {
    const { feed } = makeHarness();
    const res = await feed.fetch(new Request("https://feed/publish", { method: "POST", body: "not json{" }));
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: { code: string; message: string } };
    expect(json.error.code).toBe("validation");
  });

  it("rejects JSON that is not a FeedEvent shape", async () => {
    const { feed } = makeHarness();
    const res = await feed.fetch(new Request("https://feed/publish", { method: "POST", body: JSON.stringify({ hello: 1 }) }));
    expect(res.status).toBe(400);
  });

  it("broadcasts to zero sockets without error when nobody is connected", async () => {
    const { feed } = makeHarness();
    const res = await feed.fetch(new Request("https://feed/publish", { method: "POST", body: JSON.stringify(sampleEvent) }));
    const json = (await res.json()) as { delivered: number };
    expect(res.status).toBe(200);
    expect(json.delivered).toBe(0);
  });
});

describe("WorkspaceFeed routing", () => {
  it("returns 404 for unknown routes", async () => {
    const { feed } = makeHarness();
    const res = await feed.fetch(new Request("https://feed/nope", { method: "GET" }));
    expect(res.status).toBe(404);
    const json = (await res.json()) as { error: { code: string } };
    expect(json.error.code).toBe("not_found");
  });

  it("rejects non-upgrade GETs to /ws", async () => {
    const { feed } = makeHarness();
    const res = await feed.fetch(new Request("https://feed/ws?key=whatever", { method: "GET" }));
    expect(res.status).toBe(400);
  });
});

describe("WorkspaceFeed owner key validation", () => {
  const goodKey = "ago_validkey123";
  const otherKey = "ago_otherkey999";

  async function harnessWithRows() {
    const goodHash = await hashToken(goodKey);
    const otherHash = await hashToken(otherKey);
    return makeHarness({
      ctxId: "doid:ws_1",
      rowForHash: (hash) => {
        if (hash === goodHash) return { id: "ws_1" };
        if (hash === otherHash) return { id: "ws_other" };
        return null;
      },
    });
  }

  it("accepts the key that owns this workspace", async () => {
    const { feed } = await harnessWithRows();
    expect(await feed.validateOwnerKey(goodKey)).toBe(true);
  });

  it("rejects unknown keys", async () => {
    const { feed } = await harnessWithRows();
    expect(await feed.validateOwnerKey("ago_nope")).toBe(false);
    expect(await feed.validateOwnerKey("")).toBe(false);
  });

  it("rejects a valid key that belongs to a different workspace", async () => {
    const { feed } = await harnessWithRows();
    expect(await feed.validateOwnerKey(otherKey)).toBe(false);
  });

  it("queries the workspaces table by owner key hash", async () => {
    const { feed, prepareCalls } = await harnessWithRows();
    await feed.validateOwnerKey(goodKey);
    expect(prepareCalls).toHaveLength(1);
    expect(prepareCalls[0]!.sql).toMatch(/workspaces/);
    expect(prepareCalls[0]!.sql).toMatch(/owner_key_hash/);
    expect(prepareCalls[0]!.binds[0]).toBe(await hashToken(goodKey));
    expect(prepareCalls[0]!.binds[0]).not.toBe(goodKey);
  });

  it("fails closed when the database errors", async () => {
    const env = {
      DB: {
        prepare: () => ({
          bind: () => ({
            first: async () => {
              throw new Error("d1 exploded");
            },
          }),
        }),
      },
    } as unknown as Env;
    const ctx = { id: { toString: () => "doid:ws_1" }, getWebSockets: () => [], acceptWebSocket: () => undefined };
    const feed = new WorkspaceFeed(ctx as never, env);
    expect(await feed.validateOwnerKey(goodKey)).toBe(false);
  });
});

describe("WorkspaceFeed hibernation handlers", () => {
  it("answers ping with a pong frame", async () => {
    const sock = fakeSocket();
    const { feed } = makeHarness();
    await feed.webSocketMessage(sock as never, "ping");
    expect(sock.sent).toEqual([JSON.stringify({ type: "pong" })]);
  });

  it("ignores non-ping messages", async () => {
    const sock = fakeSocket();
    const { feed } = makeHarness();
    await feed.webSocketMessage(sock as never, "hello hub");
    expect(sock.sent).toEqual([]);
  });

  it("close and error handlers are harmless no-ops", async () => {
    const sock = fakeSocket();
    const { feed } = makeHarness();
    await feed.webSocketClose(sock as never, 1000, "bye", true);
    await feed.webSocketError(sock as never, new Error("x"));
  });
});

describe("publishFeedEvent / publishWakeEvent", () => {
  function envCapture() {
    const frames: { url: string; body: string }[] = [];
    const env = {
      WORKSPACE_FEED: {
        idFromName: (name: string) => ({ toString: () => `doid:${name}` }),
        get: () => ({
          fetch: async (input: string, init?: RequestInit) => {
            frames.push({ url: input, body: (init?.body as string) ?? "" });
            return new Response("ok");
          },
        }),
      },
    } as unknown as Env;
    return { env, frames };
  }

  it("posts the event to the workspace DO publish route", async () => {
    const { env, frames } = envCapture();
    await publishFeedEvent(env, { type: "wake", workspaceId: "ws_9", data: { agentId: "ag_1", status: "delivered" } });
    expect(frames).toHaveLength(1);
    expect(frames[0]!.url).toBe("https://feed/publish");
    const parsed = JSON.parse(frames[0]!.body);
    expect(parsed.type).toBe("wake");
    expect(parsed.workspaceId).toBe("ws_9");
  });

  it("publishWakeEvent builds the wake event shape with and without error", async () => {
    const { env, frames } = envCapture();
    await publishWakeEvent(env, "ws_9", "ag_1", "failed", "http 500");
    await publishWakeEvent(env, "ws_9", "ag_1", "delivered");
    const first = JSON.parse(frames[0]!.body);
    const second = JSON.parse(frames[1]!.body);
    expect(first).toEqual({ type: "wake", workspaceId: "ws_9", data: { agentId: "ag_1", status: "failed", error: "http 500" } });
    expect(second).toEqual({ type: "wake", workspaceId: "ws_9", data: { agentId: "ag_1", status: "delivered" } });
    expect("error" in second.data).toBe(false);
  });

  it("never throws when the binding is missing or broken", async () => {
    await publishFeedEvent({} as Env, { type: "wake", workspaceId: "ws_9", data: { agentId: "ag_1", status: "delivered" } });
    const broken = {
      WORKSPACE_FEED: {
        idFromName: () => {
          throw new Error("broken");
        },
      },
    } as unknown as Env;
    await publishWakeEvent(broken, "ws_9", "ag_1", "failed", "x");
  });
});
