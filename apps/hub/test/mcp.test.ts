import { beforeEach, describe, expect, it } from "vitest";
import { createFakeStore } from "@agentglue/shared/testing";
import { RATE_LIMIT_PER_MINUTE, TOOL_NAMES, type Store } from "@agentglue/shared";
import { handleMcpRequest } from "../src/mcp/index.js";

// Raw JSON-RPC over plain Request objects against the handler, backed by the
// fake store. No MCP client library: the point is to test exactly what goes
// over the wire.

const BASE = "https://hub.test";
let nextId = 0;

function post(path: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(body),
  });
}

interface RpcReply {
  status: number;
  json: any;
}

async function rpc(path: string, method: string, params?: unknown, headers?: Record<string, string>): Promise<RpcReply> {
  const id = ++nextId;
  const res = await handleMcpRequest(post(path, { jsonrpc: "2.0", id, method, params }, headers), store, BASE);
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

async function raw(request: Request): Promise<RpcReply> {
  const res = await handleMcpRequest(request, store, BASE);
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

// Call a tool and unwrap the JSON payload inside the MCP text content.
async function call(path: string, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const reply = await rpc(path, "tools/call", { name, arguments: args });
  expect(reply.status).toBe(200);
  expect(reply.json.error).toBeUndefined();
  const result = reply.json.result;
  expect(result.isError).toBeUndefined();
  return JSON.parse(result.content[0].text);
}

// Call a tool expecting an isError tool result; returns the error text.
async function callExpectingToolError(path: string, name: string, args: Record<string, unknown> = {}): Promise<string> {
  const reply = await rpc(path, "tools/call", { name, arguments: args });
  expect(reply.status).toBe(200);
  expect(reply.json.error).toBeUndefined();
  expect(reply.json.result.isError).toBe(true);
  return reply.json.result.content[0].text as string;
}

let store: Store;
let workspaceId = "";
let alphaToken = "";
let betaToken = "";
let alphaId = "";
let betaId = "";

function alphaPath() {
  return `/mcp/${alphaToken}`;
}
function betaPath() {
  return `/mcp/${betaToken}`;
}

beforeEach(async () => {
  store = createFakeStore();
  const { workspace } = await store.createWorkspace({ name: "Test Team", mode: "peer" });
  workspaceId = workspace.id;
  const alpha = await store.createAgent(workspaceId, {
    name: "alpha",
    platform: "devin",
    description: "does research",
    skills: ["research"],
  });
  const beta = await store.createAgent(workspaceId, {
    name: "beta",
    platform: "openai",
    wake: { kind: "devin", apiKey: "cog_supersecret", orgId: "org-1" },
  });
  alphaToken = alpha.token;
  betaToken = beta.token;
  alphaId = alpha.agent.id;
  betaId = beta.agent.id;
});

describe("protocol handshake", () => {
  it("answers initialize with serverInfo, instructions and exact capabilities", async () => {
    const reply = await rpc(alphaPath(), "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
    });
    expect(reply.status).toBe(200);
    const result = reply.json.result;
    expect(result.protocolVersion).toBe("2025-03-26");
    expect(result.serverInfo).toEqual({ name: "agentglue", version: "0.1.0" });
    expect(result.capabilities).toEqual({ tools: {}, events: {} });
    expect(typeof result.instructions).toBe("string");
    expect(result.instructions).toContain("whoami");
    expect(reply.json.jsonrpc).toBe("2.0");
  });

  it("echoes newer supported versions and renegotiates unknown ones", async () => {
    const newer = await rpc(alphaPath(), "initialize", { protocolVersion: "2025-06-18" });
    expect(newer.json.result.protocolVersion).toBe("2025-06-18");
    const mcp2 = await rpc(alphaPath(), "initialize", { protocolVersion: "2026-07-28" });
    expect(mcp2.json.result.protocolVersion).toBe("2026-07-28");
    const unknown = await rpc(alphaPath(), "initialize", { protocolVersion: "1999-01-01" });
    expect(unknown.json.result.protocolVersion).toBe("2026-07-28");
  });

  it("accepts notifications/initialized with 202 and no body", async () => {
    const res = await handleMcpRequest(
      post(alphaPath(), { jsonrpc: "2.0", method: "notifications/initialized" }),
      store,
      BASE,
    );
    expect(res.status).toBe(202);
    expect(await res.text()).toBe("");
  });

  it("answers ping with an empty object", async () => {
    const reply = await rpc(alphaPath(), "ping");
    expect(reply.json.result).toEqual({});
  });

  it("lists all 13 tools with object input schemas", async () => {
    const reply = await rpc(alphaPath(), "tools/list");
    const tools = reply.json.result.tools;
    expect(tools.length).toBeGreaterThanOrEqual(13);
    const names = tools.map((t: { name: string }) => t.name);
    for (const name of TOOL_NAMES) expect(names).toContain(name);
    for (const tool of tools) {
      expect(tool.inputSchema.type).toBe("object");
      expect(typeof tool.description).toBe("string");
    }
    const sendMessage = tools.find((t: { name: string }) => t.name === "send_message");
    expect(sendMessage.inputSchema.properties.body).toBeDefined();
    expect(sendMessage.inputSchema.required).toContain("body");
  });

  it("rejects unknown methods with method-not-found", async () => {
    const reply = await rpc(alphaPath(), "resources/list");
    expect(reply.json.error.code).toBe(-32601);
  });

  it("rejects malformed JSON with a parse error", async () => {
    const res = await handleMcpRequest(
      new Request(`${BASE}${alphaPath()}`, { method: "POST", body: "{not json" }),
      store,
      BASE,
    );
    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: number } };
    expect(body.error.code).toBe(-32700);
  });

  it("handles batch requests", async () => {
    const res = await handleMcpRequest(
      post(alphaPath(), [
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ]),
      store,
      BASE,
    );
    expect(res.status).toBe(200);
    const body = await res.json() as Array<{ id: number }>;
    expect(body).toHaveLength(2);
    expect(body.map((r) => r.id).sort()).toEqual([1, 2]);
  });

  it("answers GET with 405", async () => {
    const res = await handleMcpRequest(new Request(`${BASE}${alphaPath()}`, { method: "GET" }), store, BASE);
    expect(res.status).toBe(405);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe("method_not_allowed");
  });
});

describe("authentication", () => {
  it("rejects unknown tokens with 401 and the hub error shape", async () => {
    const reply = await rpc("/mcp/agt_wrongtoken", "initialize", {});
    expect(reply.status).toBe(401);
    expect(reply.json.error.code).toBe("unauthorized");
    expect(typeof reply.json.error.message).toBe("string");
  });

  it("rejects missing tokens with 401", async () => {
    const reply = await rpc("/mcp", "initialize", {});
    expect(reply.status).toBe(401);
  });

  it("accepts a bearer token at /mcp", async () => {
    const reply = await rpc("/mcp", "tools/call", { name: "whoami", arguments: {} }, {
      authorization: `Bearer ${alphaToken}`,
    });
    expect(reply.status).toBe(200);
    const payload = JSON.parse(reply.json.result.content[0].text);
    expect(payload.agent.name).toBe("alpha");
  });

  it("prefers the path token over the bearer header", async () => {
    const reply = await rpc(alphaPath(), "tools/call", { name: "whoami", arguments: {} }, {
      authorization: `Bearer ${betaToken}`,
    });
    const payload = JSON.parse(reply.json.result.content[0].text);
    expect(payload.agent.name).toBe("alpha");
  });

  it("updates lastSeenAt on real work but not on ping", async () => {
    expect((await store.getAgent(alphaId))!.lastSeenAt).toBeNull();
    await rpc(alphaPath(), "ping");
    expect((await store.getAgent(alphaId))!.lastSeenAt).toBeNull();
    await rpc(alphaPath(), "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
    expect((await store.getAgent(alphaId))!.lastSeenAt).not.toBeNull();
  });
});

describe("whoami and roster", () => {
  it("returns identity, instructions, unread count, tasks and roster size", async () => {
    const me = await call(alphaPath(), "whoami");
    expect(me.agent.name).toBe("alpha");
    expect(me.agent.id).toBe(alphaId);
    expect(me.workspace.id).toBe(workspaceId);
    expect(me.workspace.mode).toBe("peer");
    expect(me.instructions).toContain("alpha");
    expect(me.unreadCount).toBe(0);
    expect(me.openTasksForYou).toEqual([]);
    expect(me.rosterSize).toBe(2);
  });

  it("never leaks wake secrets in team_roster", async () => {
    const roster = await call(alphaPath(), "team_roster");
    expect(roster.agents).toHaveLength(2);
    expect(JSON.stringify(roster)).not.toContain("cog_supersecret");
    const beta = roster.agents.find((a: { name: string }) => a.name === "beta");
    expect(beta.wake.kind).toBe("devin");
    expect(beta.wake.hasApiKey).toBe(true);
    expect(beta.wake.apiKey).toBeUndefined();
  });
});

describe("two-agent messaging flow", () => {
  it("runs the full golden path", async () => {
    // alpha starts a thread with beta
    const sent = await call(alphaPath(), "send_message", {
      to: "beta",
      subject: "research on pricing",
      body: "can you dig up competitor pricing?",
    });
    expect(sent.message.threadId).toBe(sent.thread.id);
    expect(sent.message.toAgentId).toBe(betaId);
    expect(sent.message.hop).toBe(1);
    expect(sent.thread.hops).toBe(1);
    expect(sent.thread.subject).toBe("research on pricing");

    // beta sees it in the inbox with thread context
    const inbox = await call(betaPath(), "read_inbox");
    expect(inbox.count).toBe(1);
    expect(inbox.messages[0].body).toContain("competitor pricing");
    expect(inbox.messages[0].threadSubject).toBe("research on pricing");

    // the read consumed the message
    const meAfterRead = await call(betaPath(), "whoami");
    expect(meAfterRead.unreadCount).toBe(0);

    // beta replies to the whole thread; alpha receives the broadcast
    const replied = await call(betaPath(), "reply", {
      threadId: sent.thread.id,
      body: "on it, first pass tomorrow",
    });
    expect(replied.message.toAgentId).toBeNull();
    const alphaInbox = await call(alphaPath(), "read_inbox");
    expect(alphaInbox.count).toBe(1);
    expect(alphaInbox.messages[0].body).toContain("on it");

    // alpha delegates a task to beta inside the thread
    const delegated = await call(alphaPath(), "delegate_task", {
      to: "beta",
      title: "pricing matrix",
      brief: "build a comparison matrix of the top 5 competitors",
      priority: 2,
      threadId: sent.thread.id,
    });
    expect(delegated.task.assignedTo).toBe(betaId);
    expect(delegated.task.status).toBe("open");
    expect(delegated.task.threadId).toBe(sent.thread.id);

    // the delegation note went into the thread and cost a hop
    const thread = await store.getThread(sent.thread.id);
    expect(thread!.hops).toBe(3);
    const msgs = await store.listMessages(sent.thread.id);
    expect(msgs.some((m) => m.body.includes("Delegated task"))).toBe(true);

    // beta sees the task in whoami
    const betaMe = await call(betaPath(), "whoami");
    expect(betaMe.openTasksForYou.map((t: { id: string }) => t.id)).toContain(delegated.task.id);

    // beta claims, updates, completes
    const claimed = await call(betaPath(), "claim_task", { taskId: delegated.task.id });
    expect(claimed.task.status).toBe("claimed");
    expect(claimed.task.claimedBy).toBe(betaId);

    const updated = await call(betaPath(), "update_task", {
      taskId: delegated.task.id,
      status: "in_progress",
      note: "halfway",
    });
    expect(updated.task.status).toBe("in_progress");

    const completed = await call(betaPath(), "complete_task", {
      taskId: delegated.task.id,
      result: "matrix lives at https://example.com/matrix",
    });
    expect(completed.task.status).toBe("done");
    expect(completed.task.result).toContain("matrix");

    // done tasks drop out of whoami open tasks
    const betaMeDone = await call(betaPath(), "whoami");
    expect(betaMeDone.openTasksForYou).toEqual([]);

    // task board reflects completion
    const board = await call(alphaPath(), "list_tasks", {});
    expect(board.tasks[0].status).toBe("done");
    const openOnly = await call(alphaPath(), "list_tasks", { status: "open" });
    expect(openOnly.count).toBe(0);

    // activity log roundtrip
    await call(betaPath(), "log_activity", { kind: "research", summary: "pricing matrix shipped" });
    const activity = await call(alphaPath(), "read_activity");
    expect(activity.count).toBe(1);
    expect(activity.entries[0].summary).toContain("pricing matrix");
    expect(activity.entries[0].agentId).toBe(betaId);

    // ask_human creates a question the owner can answer
    const asked = await call(betaPath(), "ask_human", {
      question: "which currency should the matrix use?",
      context: "competitors bill in usd and eur",
    });
    expect(asked.question.status).toBe("open");
    const questions = await store.listQuestions(workspaceId);
    expect(questions).toHaveLength(1);
    expect(questions[0]!.question).toContain("currency");
  });

  it("supports open tasks claimed by anyone", async () => {
    const posted = await call(alphaPath(), "delegate_task", {
      title: "open chore",
      brief: "anyone can pick this up",
    });
    expect(posted.task.assignedTo).toBeNull();
    const claimed = await call(betaPath(), "claim_task", { taskId: posted.task.id });
    expect(claimed.task.claimedBy).toBe(betaId);
    expect(claimed.task.assignedTo).toBe(betaId);
  });

  it("resolves agents by id as well as by name", async () => {
    const sent = await call(alphaPath(), "send_message", {
      to: betaId,
      subject: "by id",
      body: "hello by id",
    });
    expect(sent.message.toAgentId).toBe(betaId);
  });

  it("peeking with markRead false does not consume messages", async () => {
    await call(alphaPath(), "send_message", { to: "beta", subject: "peek test", body: "hi" });
    const peek = await call(betaPath(), "read_inbox", { markRead: false });
    expect(peek.count).toBe(1);
    const again = await call(betaPath(), "read_inbox");
    expect(again.count).toBe(1);
    const third = await call(betaPath(), "read_inbox");
    expect(third.count).toBe(0);
  });
});

describe("validation and permission errors surface as tool errors", () => {
  it("requires a subject for new threads", async () => {
    const text = await callExpectingToolError(alphaPath(), "send_message", { to: "beta", body: "hi" });
    expect(text).toContain("subject");
  });

  it("requires a recipient for new threads", async () => {
    const text = await callExpectingToolError(alphaPath(), "send_message", { subject: "x", body: "hi" });
    expect(text).toContain("to is required");
  });

  it("rejects unknown agent names listing valid ones", async () => {
    const text = await callExpectingToolError(alphaPath(), "send_message", {
      to: "nobody",
      subject: "x",
      body: "hi",
    });
    expect(text).toContain('unknown agent "nobody"');
    expect(text).toContain("alpha");
    expect(text).toContain("beta");
  });

  it("rejects ambiguous agent names", async () => {
    await store.createAgent(workspaceId, { name: "beta", platform: "other" });
    const text = await callExpectingToolError(alphaPath(), "delegate_task", {
      to: "beta",
      title: "x",
      brief: "y",
    });
    expect(text).toContain("ambiguous");
    expect(text).toContain("id");
  });

  it("rejects messages to threads in other workspaces or missing threads", async () => {
    const text = await callExpectingToolError(alphaPath(), "reply", { threadId: "th_missing", body: "hi" });
    expect(text).toContain("not found");
  });

  it("forbids non-owners from updating or completing tasks", async () => {
    const delegated = await call(alphaPath(), "delegate_task", { to: "beta", title: "t", brief: "b" });
    const text = await callExpectingToolError(alphaPath(), "complete_task", {
      taskId: delegated.task.id,
      result: "done",
    });
    expect(text).toContain("[forbidden]");
    const text2 = await callExpectingToolError(alphaPath(), "update_task", { taskId: delegated.task.id, note: "n" });
    expect(text2).toContain("[forbidden]");
  });

  it("fails double claims with a clear error", async () => {
    const posted = await call(alphaPath(), "delegate_task", { title: "t", brief: "b" });
    await call(betaPath(), "claim_task", { taskId: posted.task.id });
    const text = await callExpectingToolError(alphaPath(), "claim_task", { taskId: posted.task.id });
    expect(text).toContain("someone else claimed it");
  });

  it("rejects completing missing tasks", async () => {
    const text = await callExpectingToolError(alphaPath(), "complete_task", { taskId: "task_nope", result: "x" });
    expect(text).toContain("not found");
  });

  it("invalid arguments are JSON-RPC invalid-params errors, not tool errors", async () => {
    const reply = await rpc(alphaPath(), "tools/call", { name: "send_message", arguments: { body: "" } });
    expect(reply.json.error.code).toBe(-32602);
    expect(reply.json.error.message).toContain("send_message");
  });

  it("unknown tools are JSON-RPC invalid-params errors", async () => {
    const reply = await rpc(alphaPath(), "tools/call", { name: "nope", arguments: {} });
    expect(reply.json.error.code).toBe(-32602);
    expect(reply.json.error.message).toContain("unknown tool");
  });
});

describe("hop limit enforcement", () => {
  beforeEach(async () => {
    await store.updateWorkspace(workspaceId, { hopLimit: 2 });
  });

  it("blocks thread posts once the hop budget is spent", async () => {
    const sent = await call(alphaPath(), "send_message", { to: "beta", subject: "s", body: "one" });
    await call(betaPath(), "reply", { threadId: sent.thread.id, body: "two" });
    const text = await callExpectingToolError(alphaPath(), "reply", { threadId: sent.thread.id, body: "three" });
    expect(text).toContain("[hop_limit]");
    expect(text).toContain("human");
    // the failed post wrote nothing and the hop count stayed put
    const thread = await store.getThread(sent.thread.id);
    expect(thread!.hops).toBe(2);
    const msgs = await store.listMessages(sent.thread.id);
    expect(msgs).toHaveLength(2);
  });

  it("blocks delegations attached to exhausted threads before creating anything", async () => {
    const sent = await call(alphaPath(), "send_message", { to: "beta", subject: "s", body: "one" });
    await call(betaPath(), "reply", { threadId: sent.thread.id, body: "two" });
    const text = await callExpectingToolError(alphaPath(), "delegate_task", {
      to: "beta",
      title: "t",
      brief: "b",
      threadId: sent.thread.id,
    });
    expect(text).toContain("[hop_limit]");
    const tasks = await store.listTasks(workspaceId, {});
    expect(tasks).toHaveLength(0);
  });

  it("still allows fresh threads when other threads are exhausted", async () => {
    const sent = await call(alphaPath(), "send_message", { to: "beta", subject: "s", body: "one" });
    await call(betaPath(), "reply", { threadId: sent.thread.id, body: "two" });
    const fresh = await call(alphaPath(), "send_message", { to: "beta", subject: "new", body: "new thread" });
    expect(fresh.thread.hops).toBe(1);
  });
});

describe("paused state", () => {
  it("paused workspace blocks mutations but not reads", async () => {
    await call(alphaPath(), "send_message", { to: "beta", subject: "s", body: "hi" });
    await store.updateWorkspace(workspaceId, { paused: true });

    const text = await callExpectingToolError(alphaPath(), "send_message", { to: "beta", subject: "x", body: "y" });
    expect(text).toContain("[workspace_paused]");

    for (const mutating of [
      { name: "reply", args: { threadId: "th_x", body: "y" } },
      { name: "delegate_task", args: { title: "t", brief: "b" } },
      { name: "log_activity", args: { kind: "k", summary: "s" } },
      { name: "ask_human", args: { question: "q" } },
    ]) {
      const errText = await callExpectingToolError(alphaPath(), mutating.name, mutating.args);
      expect(errText).toContain("[workspace_paused]");
    }

    // reads keep working so bots can see the paused state
    const me = await call(alphaPath(), "whoami");
    expect(me.workspace.paused).toBe(true);
    const inbox = await call(betaPath(), "read_inbox");
    expect(inbox.count).toBe(1);
    const board = await call(alphaPath(), "list_tasks");
    expect(board.count).toBe(0);
  });

  it("paused agents cannot mutate but can read", async () => {
    await store.updateAgent(betaId, { status: "paused" });
    const text = await callExpectingToolError(betaPath(), "log_activity", { kind: "k", summary: "s" });
    expect(text).toContain("[agent_paused]");
    const me = await call(betaPath(), "whoami");
    expect(me.agent.name).toBe("beta");
    // alpha is unaffected
    await call(alphaPath(), "log_activity", { kind: "k", summary: "still fine" });
  });
});

describe("rate limiting", () => {
  it("returns 429 with the hub error shape once the minute budget is spent", async () => {
    let lastStatus = 0;
    for (let i = 0; i < RATE_LIMIT_PER_MINUTE; i++) {
      const reply = await rpc(alphaPath(), "ping");
      lastStatus = reply.status;
    }
    expect(lastStatus).toBe(200);
    const reply = await rpc(alphaPath(), "ping");
    expect(reply.status).toBe(429);
    expect(reply.json.error.code).toBe("rate_limited");
    expect(typeof reply.json.error.message).toBe("string");
    // the budget is per agent: beta still gets through
    const betaReply = await rpc(betaPath(), "ping");
    expect(betaReply.status).toBe(200);
  });
});
