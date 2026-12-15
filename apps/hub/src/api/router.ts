import { Hono } from "hono";
import { z } from "zod";
import {
  BRIEF_MAX,
  HubError,
  MAX_HOP_LIMIT,
  MESSAGE_MAX,
  SUBJECT_MAX,
  TITLE_MAX,
  publicAgent,
  renderTeamplay,
} from "@agentglue/shared";
import type {
  Agent,
  HumanQuestion,
  OutboxStatus,
  Store,
  Task,
  TaskStatus,
  Thread,
  Workspace,
} from "@agentglue/shared";

export type WakeTester = (agentId: string) => Promise<{ ok: boolean; error?: string }>;
export type WorkspaceSlugLookup = (slug: string) => Promise<Workspace | null>;

type ApiBindings = {
  HUB_BASE_URL?: string;
};

type StoreWithSlugLookup = Store & {
  getWorkspaceBySlug?: WorkspaceSlugLookup;
};

const wakeSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("devin"),
    apiKey: z.string().min(1),
    orgId: z.string().min(1),
    sessionId: z.string().min(1).optional(),
  }),
  z.object({
    kind: z.literal("openai_workspace"),
    accessToken: z.string().min(1),
    agentId: z.string().min(1),
    conversationKey: z.string().min(1).optional(),
  }),
  z.object({
    kind: z.literal("mouse"),
    webhookUrl: z.url(),
    token: z.string().min(1),
  }),
  z.object({
    kind: z.literal("manus"),
    apiKey: z.string().min(1),
    taskId: z.string().min(1).optional(),
  }),
  z.object({
    kind: z.literal("claude"),
    token: z.string().min(1),
    routineId: z.string().min(1),
  }),
  z.object({
    kind: z.literal("kimi"),
    apiKey: z.string().min(1),
    sessionId: z.string().min(1),
  }),
  z.object({
    kind: z.literal("xai"),
    apiKey: z.string().min(1),
    model: z.string().min(1).optional(),
  }),
  z.object({
    kind: z.literal("webhook"),
    url: z.url(),
    signingSecret: z.string().min(1),
    headers: z.record(z.string(), z.string()).optional(),
  }),
  z.object({ kind: z.literal("poll") }),
]);

const createWorkspaceSchema = z.object({
  name: z.string().trim().min(1),
  mode: z.enum(["lead", "peer"]).optional(),
});

const updateWorkspaceSchema = z
  .object({
    name: z.string().trim().min(1),
    mode: z.enum(["lead", "peer"]),
    hopLimit: z.number().int().min(1).max(MAX_HOP_LIMIT),
    paused: z.boolean(),
  })
  .partial()
  .refine((value) => Object.values(value).some((item) => item !== undefined), {
    message: "at least one field is required",
  });

const createAgentSchema = z.object({
  name: z.string().trim().min(1),
  platform: z.string().trim().min(1),
  role: z.enum(["lead", "member"]).optional(),
  description: z.string().optional(),
  skills: z.array(z.string().trim().min(1)).optional(),
  wake: wakeSchema.optional(),
});

const updateAgentSchema = z
  .object({
    name: z.string().trim().min(1),
    description: z.string(),
    skills: z.array(z.string().trim().min(1)),
    role: z.enum(["lead", "member"]),
    status: z.enum(["active", "paused"]),
    wake: wakeSchema,
  })
  .partial()
  .refine((value) => Object.values(value).some((item) => item !== undefined), {
    message: "at least one field is required",
  });

const postMessageSchema = z
  .object({
    threadId: z.string().min(1).optional(),
    toAgentId: z.string().min(1).nullable().optional(),
    subject: z.string().trim().min(1).max(SUBJECT_MAX).optional(),
    body: z.string().min(1).max(MESSAGE_MAX),
    format: z.enum(["markdown", "text"]).default("text"),
  })
  .refine(
    (value) =>
      value.threadId !== undefined ||
      (value.toAgentId !== undefined && value.toAgentId !== null) ||
      value.subject !== undefined,
    { message: "threadId, toAgentId or subject is required" },
  );

const createTaskSchema = z.object({
  threadId: z.string().min(1).optional(),
  title: z.string().trim().min(1).max(TITLE_MAX),
  brief: z.string().min(1).max(BRIEF_MAX),
  priority: z.number().int().optional(),
  assignedTo: z.string().min(1).optional(),
});

const answerQuestionSchema = z.object({
  answer: z.string().min(1),
  visibleTo: z.enum(["all", "asker"]).default("asker"),
});

function errorJson(error: HubError): Response {
  return new Response(JSON.stringify({ error: { code: error.code, message: error.message } }), {
    status: error.status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw HubError.validation("request body must be valid JSON");
  }
}

function parseWith<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const path = issue && issue.path.length ? `${issue.path.join(".")}: ` : "";
  throw HubError.validation(`${path}${issue?.message ?? "invalid request"}`);
}

function bearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() ?? null;
}

async function requireOwnerWorkspace(store: Store, workspaceId: string, authorization: string | undefined): Promise<Workspace> {
  const key = bearerToken(authorization);
  if (!key) throw HubError.unauthorized();
  if (!(await store.verifyOwnerKey(workspaceId, key))) throw HubError.unauthorized();
  const workspace = await store.getWorkspace(workspaceId);
  if (!workspace) throw HubError.notFound("workspace");
  return workspace;
}

async function requireAgent(store: Store, workspaceId: string, agentId: string): Promise<Agent> {
  const agent = await store.getAgent(agentId);
  if (!agent || agent.workspaceId !== workspaceId) throw HubError.notFound("agent");
  return agent;
}

async function requireThread(store: Store, workspaceId: string, threadId: string): Promise<Thread> {
  const thread = await store.getThread(threadId);
  if (!thread || thread.workspaceId !== workspaceId) throw HubError.notFound("thread");
  return thread;
}

async function requireTask(store: Store, workspaceId: string, taskId: string): Promise<Task> {
  const task = await store.getTask(taskId);
  if (!task || task.workspaceId !== workspaceId) throw HubError.notFound("task");
  return task;
}

async function requireQuestion(store: Store, workspaceId: string, questionId: string): Promise<HumanQuestion> {
  const question = await store.getQuestion(questionId);
  if (!question || question.workspaceId !== workspaceId) throw HubError.notFound("question");
  return question;
}

function parseLimit(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1) throw HubError.validation("limit must be a positive integer");
  return limit;
}

function parseEnum<T extends string>(value: string | undefined, allowed: readonly T[], label: string): T | undefined {
  if (value === undefined) return undefined;
  if ((allowed as readonly string[]).includes(value)) return value as T;
  throw HubError.validation(`invalid ${label}`);
}

function hubBaseUrl(env: unknown, requestUrl: string): string {
  const configured = (env as ApiBindings | undefined)?.HUB_BASE_URL;
  const base = configured && configured.trim().length > 0 ? configured.trim() : new URL(requestUrl).origin;
  return base.replace(/\/+$/g, "");
}

function requiredParam(value: string | undefined, name: string): string {
  if (!value) throw HubError.validation(`${name} is required`);
  return value;
}

export function createApiRouter(
  store: Store,
  opts: { wakeTester?: WakeTester; getWorkspaceBySlug?: WorkspaceSlugLookup } = {},
): Hono<{ Bindings: ApiBindings }> {
  const app = new Hono<{ Bindings: ApiBindings }>();

  app.onError((error) => {
    if (error instanceof HubError) return errorJson(error);
    return errorJson(new HubError("internal", "internal error", 500));
  });

  app.notFound(() => errorJson(HubError.notFound("route")));

  app.post("/api/workspaces", async (c) => {
    const input = parseWith(createWorkspaceSchema, await readJson(c.req.raw));
    const result = await store.createWorkspace(input);
    return c.json(result, 201);
  });

  app.get("/api/workspaces/:id", async (c) => {
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"));
    return c.json(workspace);
  });

  app.delete("/api/workspaces/:id", async (c) => {
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"));
    await store.deleteWorkspace(workspace.id);
    return c.body(null, 204);
  });

  app.patch("/api/workspaces/:id", async (c) => {
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"));
    const input = parseWith(updateWorkspaceSchema, await readJson(c.req.raw));
    const updated = await store.updateWorkspace(workspace.id, input);
    if (!updated) throw HubError.notFound("workspace");
    return c.json(updated);
  });

  app.get("/api/workspaces/:id/agents", async (c) => {
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"));
    const agents = await store.listAgents(workspace.id);
    return c.json(agents.map(publicAgent));
  });

  app.post("/api/workspaces/:id/agents", async (c) => {
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"));
    const input = parseWith(createAgentSchema, await readJson(c.req.raw));
    const { agent, token } = await store.createAgent(workspace.id, input);
    const base = hubBaseUrl(c.env, c.req.url);
    return c.json({ agent: publicAgent(agent), token, mcpUrl: `${base}/mcp/${token}` }, 201);
  });

  app.patch("/api/workspaces/:id/agents/:agentId", async (c) => {
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"));
    const agent = await requireAgent(store, workspace.id, requiredParam(c.req.param("agentId"), "agent id"));
    const input = parseWith(updateAgentSchema, await readJson(c.req.raw));
    const updated = await store.updateAgent(agent.id, input);
    if (!updated) throw HubError.notFound("agent");
    return c.json(publicAgent(updated));
  });

  app.post("/api/workspaces/:id/agents/:agentId/rotate-token", async (c) => {
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"));
    const agent = await requireAgent(store, workspace.id, requiredParam(c.req.param("agentId"), "agent id"));
    const rotated = await store.rotateAgentToken(agent.id);
    if (!rotated) throw HubError.notFound("agent");
    return c.json(rotated);
  });

  app.post("/api/workspaces/:id/agents/:agentId/test-wake", async (c) => {
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"));
    const agent = await requireAgent(store, workspace.id, requiredParam(c.req.param("agentId"), "agent id"));
    if (!opts.wakeTester) return c.json({ ok: false, error: "wake tester is not configured" });
    try {
      const result = await opts.wakeTester(agent.id);
      return c.json(result);
    } catch (error) {
      return c.json({ ok: false, error: error instanceof Error ? error.message : "wake test failed" });
    }
  });

  app.get("/api/workspaces/:id/threads", async (c) => {
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"));
    const threads = await store.listThreads(workspace.id, {
      limit: parseLimit(c.req.query("limit")),
      cursor: c.req.query("cursor"),
    });
    return c.json(threads);
  });

  app.get("/api/workspaces/:id/threads/:threadId/messages", async (c) => {
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"));
    const thread = await requireThread(store, workspace.id, requiredParam(c.req.param("threadId"), "thread id"));
    const messages = await store.listMessages(thread.id, {
      afterId: c.req.query("afterId") ?? c.req.query("cursor"),
      limit: parseLimit(c.req.query("limit")),
    });
    return c.json(messages);
  });

  app.post("/api/workspaces/:id/messages", async (c) => {
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"));
    const input = parseWith(postMessageSchema, await readJson(c.req.raw));
    let thread: Thread;
    if (input.threadId) {
      thread = await requireThread(store, workspace.id, input.threadId);
    } else {
      const recipient = input.toAgentId ? await requireAgent(store, workspace.id, input.toAgentId) : null;
      thread = await store.createThread({
        workspaceId: workspace.id,
        subject: input.subject ?? (recipient ? `Message to ${recipient.name}` : "Message from the human"),
        createdBy: "owner",
      });
    }
    if (input.toAgentId) await requireAgent(store, workspace.id, input.toAgentId);
    const message = await store.postMessage({
      workspaceId: workspace.id,
      threadId: thread.id,
      fromAgentId: null,
      toAgentId: input.toAgentId ?? null,
      body: input.body,
      format: input.format,
      hop: 0,
    });
    await store.resetThreadHops(thread.id);
    return c.json(message, 201);
  });

  app.get("/api/workspaces/:id/tasks", async (c) => {
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"));
    const tasks = await store.listTasks(workspace.id, {
      status: parseEnum(c.req.query("status"), ["open", "claimed", "in_progress", "blocked", "done", "cancelled"] as TaskStatus[], "task status"),
      assignedTo: c.req.query("assignedTo"),
      limit: parseLimit(c.req.query("limit")),
      cursor: c.req.query("cursor"),
    });
    return c.json(tasks);
  });

  app.post("/api/workspaces/:id/tasks", async (c) => {
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"));
    const input = parseWith(createTaskSchema, await readJson(c.req.raw));
    if (input.threadId) await requireThread(store, workspace.id, input.threadId);
    if (input.assignedTo) await requireAgent(store, workspace.id, input.assignedTo);
    const task = await store.createTask({
      workspaceId: workspace.id,
      threadId: input.threadId,
      title: input.title,
      brief: input.brief,
      priority: input.priority,
      createdBy: "owner",
      assignedTo: input.assignedTo,
    });
    return c.json(task, 201);
  });

  app.get("/api/workspaces/:id/tasks/:taskId/events", async (c) => {
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"));
    const task = await requireTask(store, workspace.id, requiredParam(c.req.param("taskId"), "task id"));
    return c.json(await store.listTaskEvents(task.id));
  });

  app.get("/api/workspaces/:id/activity", async (c) => {
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"));
    const entries = await store.listActivity(workspace.id, {
      limit: parseLimit(c.req.query("limit")),
      cursor: c.req.query("cursor"),
    });
    return c.json(entries);
  });

  app.get("/api/workspaces/:id/questions", async (c) => {
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"));
    const questions = await store.listQuestions(workspace.id, {
      status: parseEnum(c.req.query("status"), ["open", "answered"] as HumanQuestion["status"][], "question status"),
    });
    return c.json(questions);
  });

  app.post("/api/workspaces/:id/questions/:questionId/answer", async (c) => {
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"));
    const existing = await requireQuestion(store, workspace.id, requiredParam(c.req.param("questionId"), "question id"));
    const input = parseWith(answerQuestionSchema, await readJson(c.req.raw));
    const answered = await store.answerQuestion(existing.id, input.answer, input.visibleTo);
    if (!answered) throw HubError.notFound("question");
    return c.json(answered);
  });

  app.get("/api/workspaces/:id/outbox", async (c) => {
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"));
    const rows = await store.listOutbox(workspace.id, {
      status: parseEnum(c.req.query("status"), ["pending", "delivered", "failed", "skipped"] as OutboxStatus[], "outbox status"),
      limit: parseLimit(c.req.query("limit")),
    });
    return c.json(rows);
  });

  app.get("/w/:slug/teamplay.md", async (c) => {
    const slug = requiredParam(c.req.param("slug"), "workspace slug");
    const storeLookup = (store as StoreWithSlugLookup).getWorkspaceBySlug;
    const lookup = opts.getWorkspaceBySlug ?? storeLookup;
    if (!lookup) throw new HubError("internal", "workspace slug lookup is not configured", 500);
    const workspace = await lookup.call(store, slug);
    if (!workspace) throw HubError.notFound("workspace");
    const agents = await store.listAgents(workspace.id);
    const markdown = renderTeamplay(workspace, agents, hubBaseUrl(c.env, c.req.url));
    return new Response(markdown, {
      status: 200,
      headers: { "content-type": "text/markdown; charset=utf-8" },
    });
  });

  return app;
}
