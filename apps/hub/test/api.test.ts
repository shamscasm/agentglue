import { describe, expect, it } from "vitest";
import { createFakeStore } from "@agentglue/shared/testing";
import type { Store, Workspace } from "@agentglue/shared";
import { createApiRouter } from "../src/api/router.js";

type ApiApp = ReturnType<typeof createApiRouter>;

function authHeaders(ownerKey: string): Record<string, string> {
  return { authorization: `Bearer ${ownerKey}` };
}

function jsonRequest(method: string, body: unknown, ownerKey?: string): RequestInit {
  return {
    method,
    headers: {
      "content-type": "application/json",
      ...(ownerKey ? authHeaders(ownerKey) : {}),
    },
    body: JSON.stringify(body),
  };
}

async function createWorkspaceThroughApi(app: ApiApp) {
  const response = await app.request(
    "/api/workspaces",
    jsonRequest("POST", { name: "API Team", mode: "peer" }),
    { HUB_BASE_URL: "https://hub.test" },
  );
  expect(response.status).toBe(201);
  return (await response.json()) as { workspace: Workspace; ownerKey: string };
}

async function setup(store: Store = createFakeStore()) {
  const app = createApiRouter(store);
  const created = await createWorkspaceThroughApi(app);
  return { store, app, workspace: created.workspace, ownerKey: created.ownerKey };
}

describe("REST API", () => {
  it("creates a workspace and returns the owner key only in the creation response", async () => {
    const store = createFakeStore();
    const app = createApiRouter(store);
    const created = await createWorkspaceThroughApi(app);
    expect(created.ownerKey).toMatch(/^ago_[a-f0-9]+$/);
    expect(created.workspace.name).toBe("API Team");
    expect("ownerKey" in created.workspace).toBe(false);

    const detailResponse = await app.request(`/api/workspaces/${created.workspace.id}`, {
      headers: authHeaders(created.ownerKey),
    });
    expect(detailResponse.status).toBe(200);
    const detail = (await detailResponse.json()) as Record<string, unknown>;
    expect(detail.ownerKey).toBeUndefined();
    expect(detail.id).toBe(created.workspace.id);
  });

  it("rejects missing and invalid owner auth with the contract error shape", async () => {
    const { app, workspace } = await setup();

    const missing = await app.request(`/api/workspaces/${workspace.id}`);
    expect(missing.status).toBe(401);
    expect(await missing.json()).toEqual({
      error: { code: "unauthorized", message: "missing or invalid credentials" },
    });

    const wrong = await app.request(`/api/workspaces/${workspace.id}`, {
      headers: authHeaders("ago_wrong"),
    });
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).toEqual({
      error: { code: "unauthorized", message: "missing or invalid credentials" },
    });
  });

  it("creates, lists and updates agents without leaking wake secrets", async () => {
    const { app, workspace, ownerKey } = await setup();
    const createResponse = await app.request(
      `/api/workspaces/${workspace.id}/agents`,
      jsonRequest(
        "POST",
        {
          name: "alpha",
          platform: "devin",
          role: "lead",
          description: "coordinates the team",
          skills: ["planning", "review"],
          wake: { kind: "devin", apiKey: "cog_secret_test", orgId: "org_123", sessionId: "sess_123" },
        },
        ownerKey,
      ),
      { HUB_BASE_URL: "https://hub.test" },
    );
    expect(createResponse.status).toBe(201);
    const created = (await createResponse.json()) as {
      agent: Record<string, unknown> & { id: string; wake: Record<string, unknown> };
      token: string;
      mcpUrl: string;
    };
    expect(created.token).toMatch(/^agt_/);
    expect(created.mcpUrl).toBe(`https://hub.test/mcp/${created.token}`);
    expect(created.agent.wake).toEqual({
      kind: "devin",
      orgId: "org_123",
      sessionId: "sess_123",
      hasApiKey: true,
    });
    expect(JSON.stringify(created.agent)).not.toContain("cog_secret_test");

    const listResponse = await app.request(`/api/workspaces/${workspace.id}/agents`, {
      headers: authHeaders(ownerKey),
    });
    expect(listResponse.status).toBe(200);
    const listed = (await listResponse.json()) as Array<Record<string, unknown>>;
    expect(listed).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain("cog_secret_test");

    const patchResponse = await app.request(
      `/api/workspaces/${workspace.id}/agents/${created.agent.id}`,
      jsonRequest(
        "PATCH",
        {
          description: "updated",
          status: "paused",
          wake: { kind: "xai", apiKey: "xai_secret_test", model: "grok-test" },
        },
        ownerKey,
      ),
    );
    expect(patchResponse.status).toBe(200);
    const patched = (await patchResponse.json()) as { wake: Record<string, unknown>; status: string };
    expect(patched.status).toBe("paused");
    expect(patched.wake).toEqual({ kind: "xai", model: "grok-test", hasApiKey: true });
    expect(JSON.stringify(patched)).not.toContain("xai_secret_test");
  });

  it("posts owner messages, delivers them and resets thread hops", async () => {
    const { store, app, workspace, ownerKey } = await setup();
    const agent = await store.createAgent(workspace.id, { name: "alpha", platform: "devin" });
    const thread = await store.createThread({ workspaceId: workspace.id, subject: "steer", createdBy: "owner" });
    await store.incrementThreadHops(thread.id);
    await store.incrementThreadHops(thread.id);

    const response = await app.request(
      `/api/workspaces/${workspace.id}/messages`,
      jsonRequest(
        "POST",
        {
          threadId: thread.id,
          toAgentId: agent.agent.id,
          body: "please focus on the API first",
          format: "markdown",
        },
        ownerKey,
      ),
    );
    expect(response.status).toBe(201);
    const message = (await response.json()) as {
      threadId: string;
      fromAgentId: string | null;
      toAgentId: string | null;
      body: string;
    };
    expect(message.threadId).toBe(thread.id);
    expect(message.fromAgentId).toBeNull();
    expect(message.toAgentId).toBe(agent.agent.id);
    expect(message.body).toBe("please focus on the API first");
    expect((await store.getThread(thread.id))?.hops).toBe(0);
    expect((await store.getInbox(agent.agent.id)).map((item) => item.body)).toEqual(["please focus on the API first"]);
  });

  it("creates a thread when the owner messages an agent directly", async () => {
    const { store, app, workspace, ownerKey } = await setup();
    const agent = await store.createAgent(workspace.id, { name: "beta", platform: "openai" });
    const response = await app.request(
      `/api/workspaces/${workspace.id}/messages`,
      jsonRequest("POST", { toAgentId: agent.agent.id, body: "hello beta" }, ownerKey),
    );
    expect(response.status).toBe(201);
    const message = (await response.json()) as { threadId: string };
    const thread = await store.getThread(message.threadId);
    expect(thread?.subject).toBe("Message to beta");
    expect(thread?.createdBy).toBe("owner");
  });

  it("creates a broadcast thread when the owner supplies only a subject", async () => {
    const { store, app, workspace, ownerKey } = await setup();
    const response = await app.request(
      `/api/workspaces/${workspace.id}/messages`,
      jsonRequest("POST", { subject: "team broadcast", toAgentId: null, body: "hello everyone" }, ownerKey),
    );
    expect(response.status).toBe(201);
    const message = (await response.json()) as { threadId: string; toAgentId: string | null; format: string };
    expect(message.toAgentId).toBeNull();
    expect(message.format).toBe("text");
    expect((await store.getThread(message.threadId))?.subject).toBe("team broadcast");
  });

  it("answers human questions through the store", async () => {
    const { store, app, workspace, ownerKey } = await setup();
    const agent = await store.createAgent(workspace.id, { name: "alpha", platform: "devin" });
    const question = await store.createQuestion({
      workspaceId: workspace.id,
      agentId: agent.agent.id,
      question: "which repository should I use?",
    });

    const response = await app.request(
      `/api/workspaces/${workspace.id}/questions/${question.id}/answer`,
      jsonRequest("POST", { answer: "use the main repository", visibleTo: "asker" }, ownerKey),
    );
    expect(response.status).toBe(200);
    const answered = (await response.json()) as {
      status: string;
      answer: string;
      answerVisibleTo: string;
      answeredAt: string | null;
    };
    expect(answered.status).toBe("answered");
    expect(answered.answer).toBe("use the main repository");
    expect(answered.answerVisibleTo).toBe("asker");
    expect(answered.answeredAt).toBeTruthy();
    expect((await store.getQuestion(question.id))?.status).toBe("answered");
  });

  it("calls the injected wake tester", async () => {
    const store = createFakeStore();
    const calls: string[] = [];
    const app = createApiRouter(store, {
      wakeTester: async (agentId) => {
        calls.push(agentId);
        return { ok: true };
      },
    });
    const created = await createWorkspaceThroughApi(app);
    const agent = await store.createAgent(created.workspace.id, { name: "alpha", platform: "devin" });
    const response = await app.request(
      `/api/workspaces/${created.workspace.id}/agents/${agent.agent.id}/test-wake`,
      { method: "POST", headers: authHeaders(created.ownerKey) },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(calls).toEqual([agent.agent.id]);
  });

  it("reports when the wake tester is not configured", async () => {
    const { store, app, workspace, ownerKey } = await setup();
    const agent = await store.createAgent(workspace.id, { name: "alpha", platform: "devin" });
    const response = await app.request(
      `/api/workspaces/${workspace.id}/agents/${agent.agent.id}/test-wake`,
      { method: "POST", headers: authHeaders(ownerKey) },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: false, error: "wake tester is not configured" });
  });

  it("serves teamplay markdown by workspace slug without auth", async () => {
    const store = createFakeStore();
    const { workspace } = await store.createWorkspace({ name: "Public Team" });
    await store.createAgent(workspace.id, { name: "alpha", platform: "devin", description: "writes code" });
    Object.assign(store, {
      getWorkspaceBySlug: async (slug: string) => (slug === workspace.slug ? workspace : null),
    });
    const app = createApiRouter(store);
    const response = await app.request(`/w/${workspace.slug}/teamplay.md`, {}, { HUB_BASE_URL: "https://hub.test" });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/markdown");
    const markdown = await response.text();
    expect(markdown).toContain("# Teamplay: Public Team");
    expect(markdown).toContain("alpha");
    expect(markdown).toContain("https://hub.test");
  });

  it("uses an explicitly injected slug lookup for teamplay", async () => {
    const store = createFakeStore();
    const { workspace } = await store.createWorkspace({ name: "Injected Team" });
    const app = createApiRouter(store, {
      getWorkspaceBySlug: async (slug) => (slug === workspace.slug ? workspace : null),
    });
    const response = await app.request(`/w/${workspace.slug}/teamplay.md`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("# Teamplay: Injected Team");
  });

  it("updates workspace settings", async () => {
    const { app, workspace, ownerKey } = await setup();
    const response = await app.request(
      `/api/workspaces/${workspace.id}`,
      jsonRequest("PATCH", { name: "Renamed", mode: "lead", hopLimit: 7, paused: true }, ownerKey),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      id: workspace.id,
      name: "Renamed",
      mode: "lead",
      hopLimit: 7,
      paused: true,
    });
  });

  it("rotates agent tokens", async () => {
    const { store, app, workspace, ownerKey } = await setup();
    const agent = await store.createAgent(workspace.id, { name: "alpha", platform: "devin" });
    const response = await app.request(
      `/api/workspaces/${workspace.id}/agents/${agent.agent.id}/rotate-token`,
      { method: "POST", headers: authHeaders(ownerKey) },
    );
    expect(response.status).toBe(200);
    const rotated = (await response.json()) as { token: string };
    expect(rotated.token).toMatch(/^agt_/);
    expect(await store.getAgentByToken(agent.token)).toBeNull();
    expect((await store.getAgentByToken(rotated.token))?.id).toBe(agent.agent.id);
  });

  it("serves thread, message, task, activity and outbox routes", async () => {
    const { store, app, workspace, ownerKey } = await setup();
    const agent = await store.createAgent(workspace.id, { name: "alpha", platform: "devin" });
    const thread = await store.createThread({ workspaceId: workspace.id, subject: "board", createdBy: agent.agent.id });
    await store.postMessage({
      workspaceId: workspace.id,
      threadId: thread.id,
      fromAgentId: agent.agent.id,
      toAgentId: null,
      body: "status update",
      format: "markdown",
      hop: 0,
    });

    const createTask = await app.request(
      `/api/workspaces/${workspace.id}/tasks`,
      jsonRequest(
        "POST",
        { threadId: thread.id, title: "write tests", brief: "cover the board", assignedTo: agent.agent.id, priority: 2 },
        ownerKey,
      ),
    );
    expect(createTask.status).toBe(201);
    const task = (await createTask.json()) as { id: string; assignedTo: string | null };
    expect(task.assignedTo).toBe(agent.agent.id);

    const tasksResponse = await app.request(`/api/workspaces/${workspace.id}/tasks?status=open`, {
      headers: authHeaders(ownerKey),
    });
    expect(tasksResponse.status).toBe(200);
    expect(((await tasksResponse.json()) as Array<{ id: string }>).map((item) => item.id)).toEqual([task.id]);

    const eventsResponse = await app.request(`/api/workspaces/${workspace.id}/tasks/${task.id}/events`, {
      headers: authHeaders(ownerKey),
    });
    expect(eventsResponse.status).toBe(200);
    expect(((await eventsResponse.json()) as Array<{ type: string }>).map((item) => item.type)).toEqual(["created"]);

    const threadsResponse = await app.request(`/api/workspaces/${workspace.id}/threads`, {
      headers: authHeaders(ownerKey),
    });
    expect(threadsResponse.status).toBe(200);
    expect(((await threadsResponse.json()) as Array<{ id: string }>).map((item) => item.id)).toEqual([thread.id]);

    const messagesResponse = await app.request(`/api/workspaces/${workspace.id}/threads/${thread.id}/messages`, {
      headers: authHeaders(ownerKey),
    });
    expect(messagesResponse.status).toBe(200);
    expect(((await messagesResponse.json()) as Array<{ body: string }>).map((item) => item.body)).toEqual(["status update"]);

    await store.logActivity({ workspaceId: workspace.id, agentId: agent.agent.id, kind: "test", summary: "route check" });
    const activityResponse = await app.request(`/api/workspaces/${workspace.id}/activity`, {
      headers: authHeaders(ownerKey),
    });
    expect(activityResponse.status).toBe(200);
    expect(((await activityResponse.json()) as Array<{ summary: string }>)[0]?.summary).toBe("route check");

    await store.enqueueWake({
      workspaceId: workspace.id,
      agentId: agent.agent.id,
      payload: { reason: "message", summary: "wake up" },
    });
    const outboxResponse = await app.request(`/api/workspaces/${workspace.id}/outbox?status=pending`, {
      headers: authHeaders(ownerKey),
    });
    expect(outboxResponse.status).toBe(200);
    expect(((await outboxResponse.json()) as Array<{ agentId: string }>)[0]?.agentId).toBe(agent.agent.id);
  });

  it("rejects resources from another workspace as not found", async () => {
    const { store, app, workspace, ownerKey } = await setup();
    const other = await store.createWorkspace({ name: "Other" });
    const outsider = await store.createAgent(other.workspace.id, { name: "outsider", platform: "devin" });
    const response = await app.request(
      `/api/workspaces/${workspace.id}/agents/${outsider.agent.id}`,
      jsonRequest("PATCH", { description: "not allowed" }, ownerKey),
    );
    expect(response.status).toBe(404);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe("not_found");
  });

    const a = await store.createAgent(workspace.id, { name: "a", platform: "openai" });
    await store.createAgent(workspace.id, { name: "b", platform: "anthropic" });

    const { removeAgent } = await import("../src/agents/lifecycle.js");
    await removeAgent(db, store, a.agent.id);

    const counts = await db
      .prepare("SELECT COUNT(*) as n, SUM(CASE WHEN COALESCE(lifecycle, 'active') = 'active' THEN 1 ELSE 0 END) as active FROM agents WHERE COALESCE(lifecycle, 'active') != 'removed' AND workspace_id = ?")
      .bind(workspace.id)
      .first<{ n: number; active: number }>();
    expect(counts?.n).toBe(1);
    expect(counts?.active).toBe(1);

    const unfiltered = await db.prepare("SELECT COUNT(*) as n FROM agents WHERE workspace_id = ?").bind(workspace.id).first<{ n: number }>();
    expect(unfiltered?.n).toBe(2);
  });

});
