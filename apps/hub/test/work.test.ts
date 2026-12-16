import { describe, expect, it } from "vitest";
import { createD1Store } from "../src/store/d1Store.js";
import { createTestD1 } from "./testD1.js";
import { createConnectionStore } from "../src/connections/store.js";
import { createWorkStore } from "../src/work/store.js";
import { handleMcpRequest } from "../src/mcp/index.js";

// Ticket 02 exit tests: strict claims, exactly-once completion return,
// non-consuming pull, restart recovery. All over the real MCP wire against
// the real D1 store on the sqlite shim.

const BASE = "https://hub.test";
let nextId = 0;

function post(path: string, body: unknown): Request {
  return new Request(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
}

interface Ctx {
  store: ReturnType<typeof createD1Store>;
  connections: ReturnType<typeof createConnectionStore>;
  work: ReturnType<typeof createWorkStore>;
  routed: { itemId: string; connectionId: string | null }[];
}

async function rpc(ctx: Ctx, token: string, method: string, params?: unknown) {
  const res = await handleMcpRequest(
    post(`/mcp/${token}`, { jsonrpc: "2.0", id: ++nextId, method, params }),
    ctx.store,
    BASE,
    undefined,
    ctx.connections,
    ctx.work,
    async (input) => {
      ctx.routed.push({ itemId: input.itemId, connectionId: input.connectionId ?? null });
    },
  );
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

async function call(ctx: Ctx, token: string, name: string, args: Record<string, unknown> = {}) {
  const reply = await rpc(ctx, token, "tools/call", { name, arguments: args });
  expect(reply.status).toBe(200);
  const result = reply.json.result;
  if (!result) throw new Error(`rpc error reply: ${JSON.stringify(reply.json)}`);
  if (result.isError) throw new Error(`tool error: ${result.content[0].text}`);
  return JSON.parse(result.content[0].text);
}

async function setup() {
  const db = createTestD1();
  const store = createD1Store(db);
  const connections = createConnectionStore(db);
  const work = createWorkStore(db);
  const { workspace } = await store.createWorkspace({ name: "work test", mode: "peer" });
  const a = await store.createAgent(workspace.id, { name: "alpha", platform: "openai" });
  const b = await store.createAgent(workspace.id, { name: "beta", platform: "muse" });
  const c = await store.createAgent(workspace.id, { name: "gamma", platform: "grok" });
  await connections.backfillLegacyConnections(workspace.id);
  const ctx: Ctx = { store, connections, work, routed: [] };
  return { ctx, workspace, a, b, c };
}

describe("strict claims", () => {
  it("a task assigned to beta cannot be claimed by gamma", async () => {
    const { ctx, a, b, c } = await setup();
    const { task } = await call(ctx, a.token, "delegate_task", { to: "beta", title: "assigned work", brief: "do it" });
    expect(task.assignedTo).toBe(b.agent.id);
    const reply = await rpc(ctx, c.token, "tools/call", { name: "claim_task", arguments: { taskId: task.id } });
    expect(reply.json.result.isError).toBe(true);
    // but beta can claim it
    const claimed = await call(ctx, b.token, "claim_task", { taskId: task.id });
    expect(claimed.task.claimedBy).toBe(b.agent.id);
  });
});

describe("exactly-once completion return", () => {
  it("A delegates, B completes without posting, A gets exactly one durable result", async () => {
    const { ctx, workspace, a, b } = await setup();
    const { task } = await call(ctx, a.token, "delegate_task", { to: "beta", title: "compare tools", brief: "three options" });

    // assignment work item exists for beta exactly once
    const betaPull = await call(ctx, b.token, "pull_work", {});
    expect(betaPull.items).toHaveLength(1);
    expect(betaPull.items[0].kind).toBe("task.assigned");
    expect(betaPull.items[0].refId).toBe(task.id);

    // pulling never consumes: a restarted client sees the same item
    const betaRepull = await call(ctx, b.token, "pull_work", {});
    expect(betaRepull.items).toHaveLength(1);
    expect(betaRepull.items[0].id).toBe(betaPull.items[0].id);

    // beta claims and completes without ever sending a message
    await call(ctx, b.token, "claim_task", { taskId: task.id });
    await call(ctx, b.token, "complete_task", { taskId: task.id, result: "recommend Option B" });

    // alpha pulls: exactly one result
    const alphaPull = await call(ctx, a.token, "pull_work", {});
    const results = alphaPull.items.filter((i: { kind: string }) => i.kind === "task.result");
    expect(results).toHaveLength(1);
    expect(results[0].refId).toBe(task.id);
    expect(results[0].payload.result).toBe("recommend Option B");
    expect(results[0].originId).toBe(b.agent.id);

    // the v1 inbox mirror exists exactly once, referencing task and thread
    const inbox = await call(ctx, a.token, "read_inbox", {});
    const mirrors = inbox.messages.filter((m: { body: string }) => m.body.includes(`task id: ${task.id}`) && m.body.includes("recommend Option B"));
    expect(mirrors).toHaveLength(1);
    expect(mirrors[0].fromAgentId).toBe(b.agent.id);

    // raw table check: exactly one result row for the task
    const rows = await ctx.work.listOutstanding(a.agent.id, null, 50);
    expect(rows.filter((r) => r.ref_kind === "task.result" && r.ref_id === task.id)).toHaveLength(1);
    expect(workspace.id).toBeTruthy();
  });

  it("double completion paths never double-enqueue the result", async () => {
    const { ctx, a, b } = await setup();
    const { task } = await call(ctx, a.token, "delegate_task", { to: "beta", title: "t", brief: "b" });
    await call(ctx, b.token, "claim_task", { taskId: task.id });
    await call(ctx, b.token, "complete_task", { taskId: task.id, result: "first" });
    // enqueue again directly, simulating a retried completion path
    const { enqueueResult } = await import("../src/work/commands.js");
    const agent = (await ctx.store.getAgent(b.agent.id))!;
    const taskRow = (await ctx.store.getTask(task.id))!;
    const won = await enqueueResult(ctx.work, ctx.connections, {
      workspaceId: taskRow.workspaceId,
      task: taskRow,
      worker: agent,
      delegatorId: a.agent.id,
      result: "duplicate",
    });
    expect(won).toBeNull();
    const rows = await ctx.work.listOutstanding(a.agent.id, null, 50);
    expect(rows.filter((r) => r.ref_kind === "task.result" && r.ref_id === task.id)).toHaveLength(1);
  });

  it("self-completed tasks produce no result item", async () => {
    const { ctx, a } = await setup();
    const { task } = await call(ctx, a.token, "delegate_task", { title: "own task", brief: "mine" });
    await call(ctx, a.token, "claim_task", { taskId: task.id });
    await call(ctx, a.token, "complete_task", { taskId: task.id, result: "done myself" });
    const pull = await call(ctx, a.token, "pull_work", {});
    expect(pull.items.filter((i: { kind: string }) => i.kind === "task.result")).toHaveLength(0);
  });
});

describe("ack evidence", () => {
  it("ack records each phase once and never consumes the item", async () => {
    const { ctx, a, b } = await setup();
    const { task } = await call(ctx, a.token, "delegate_task", { to: "beta", title: "t", brief: "b" });
    const pull = await call(ctx, b.token, "pull_work", {});
    const item = pull.items[0];

    const ack1 = await call(ctx, b.token, "ack_work", { itemId: item.id, phase: "fetched" });
    expect(ack1.recorded).toBe(true);
    const ack2 = await call(ctx, b.token, "ack_work", { itemId: item.id, phase: "fetched" });
    expect(ack2.recorded).toBe(false);

    // item still there after acks
    const repull = await call(ctx, b.token, "pull_work", {});
    expect(repull.items).toHaveLength(1);

    // alpha cannot ack beta's work
    const reply = await rpc(ctx, a.token, "tools/call", { name: "ack_work", arguments: { itemId: item.id, phase: "fetched" } });
    expect(reply.json.result.isError).toBe(true);
    expect(task.id).toBeTruthy();
  });
});

describe("pull pagination", () => {
  it("keyset cursor pages without loss or duplication", async () => {
    const { ctx, a, b } = await setup();
    for (let i = 0; i < 3; i++) {
      await call(ctx, a.token, "delegate_task", { to: "beta", title: `task ${i}`, brief: "b" });
    }
    const page1 = await call(ctx, b.token, "pull_work", { limit: 2 });
    expect(page1.items).toHaveLength(2);
    expect(page1.nextCursor).toBeTruthy();
    const page2 = await call(ctx, b.token, "pull_work", { limit: 2, cursor: page1.nextCursor });
    expect(page2.items).toHaveLength(1);
    const ids = new Set([...page1.items, ...page2.items].map((i: { id: string }) => i.id));
    expect(ids.size).toBe(3);
  });
});

describe("long-queue routing regressions", () => {
  it("assignment hints fire even when the assignee's queue is full of older items", async () => {
    // Ticket 03A bug: the route lookup scanned outstanding items with a small
    // limit and missed the fresh assignment whenever older results filled the
    // window, silently dropping the hint. Reproduce the exact shape: ten
    // result items for beta first, then a new assignment for beta.
    const { ctx, a, b } = await setup();
    for (let i = 0; i < 10; i++) {
      const { task } = await call(ctx, b.token, "delegate_task", { to: "alpha", title: `seed-${i}`, brief: "x" });
      await call(ctx, a.token, "claim_task", { taskId: task.id });
      await call(ctx, a.token, "complete_task", { taskId: task.id, result: `r${i}` });
    }
    // beta now has ten outstanding result items
    const before = await call(ctx, b.token, "pull_work", {});
    expect(before.items.filter((i: { kind: string }) => i.kind === "task.result")).toHaveLength(10);

    ctx.routed.length = 0;
    const { task } = await call(ctx, a.token, "delegate_task", { to: "beta", title: "fresh", brief: "must route" });
    const assignmentHints = ctx.routed.filter((r) => r.connectionId !== null);
    expect(assignmentHints.length).toBeGreaterThan(0);
    // and the item must be visible in beta's pull
    const after = await call(ctx, b.token, "pull_work", {});
    expect(after.items.some((i: { refId: string; kind: string }) => i.refId === task.id && i.kind === "task.assigned")).toBe(true);
  });

  it("completion closes the assignment even when the worker's queue exceeds fifty items", async () => {
    // Same bug class in the closure path: the scan window of 50 silently
    // skipped closing when the worker's queue was longer, leaving finished
    // work pullable forever.
    const { ctx, workspace, a, b } = await setup();
    // seed 55 outstanding filler items for beta directly: the test is about
    // queue length at closure time, not about how the queue got long
    for (let i = 0; i < 55; i++) {
      await ctx.work.insertWorkItem({
        id: `wi_fill_${i}`,
        workspace_id: workspace.id,
        recipient_id: b.agent.id,
        connection_id: null,
        origin_id: a.agent.id,
        origin_connection_id: null,
        thread_id: null,
        ref_kind: "task.result",
        ref_id: `task_fill_${i}`,
        event_kind: "work.available",
        payload_ref: null,
        dedupe_key: `result:task_fill_${i}`,
        state: "outstanding",
        created_at: new Date(Date.now() - (60 - i) * 1000).toISOString(),
        expires_at: null,
      });
    }
    const { task } = await call(ctx, a.token, "delegate_task", { to: "beta", title: "closure-check", brief: "x" });
    await call(ctx, b.token, "claim_task", { taskId: task.id });
    await call(ctx, b.token, "complete_task", { taskId: task.id, result: "done" });
    // the assignment must be closed even though beta's queue held 55+ items
    const rows = await ctx.work.findByDedupeKey((await ctx.store.getTask(task.id))!.workspaceId, `assigned:${task.id}`);
    expect(rows?.state).toBe("done");
    // paginate the whole queue: the finished assignment must never reappear
    let cursor: string | undefined;
    const seen: { refId: string; kind: string }[] = [];
    do {
      const page = await call(ctx, b.token, "pull_work", cursor ? { cursor } : {});
      seen.push(...page.items);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen.length).toBeGreaterThanOrEqual(55);
    expect(seen.some((i) => i.refId === task.id && i.kind === "task.assigned")).toBe(false);
  });
});
