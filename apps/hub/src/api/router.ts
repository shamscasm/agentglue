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
  DB?: D1Database;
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
    archived: z.boolean(),
    maxDelegationDepth: z.number().int().min(1).max(10),
    maxConcurrentTasks: z.number().int().min(1).max(200),
    maxRoomWritesPerMinute: z.number().int().min(5).max(200),
    maxTasksPerDay: z.number().int().min(1).max(10000).nullable(),
    maxTaskRuntimeHours: z.number().int().min(1).max(720).nullable(),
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

// Legacy API authorization boundary. The workspace key works as it always
// has for self-hosted and unmigrated rows. Alongside it, a signed-in owner
// session with an active membership passes the same boundary, so cloud
// workspaces (whose legacy keys are unusable sentinels) can use the full
// existing API surface during the v2 migration. Foreign tenants still see
// featureless denials.
async function requireOwnerWorkspace(store: Store, workspaceId: string, authorization: string | undefined, request?: Request, db?: D1Database): Promise<Workspace> {
  const key = bearerToken(authorization);
  if (key && (await store.verifyOwnerKey(workspaceId, key))) {
    const workspace = await store.getWorkspace(workspaceId);
    if (!workspace) throw HubError.notFound("workspace");
    return workspace;
  }
  if (request && db) {
    const { sessionTokenFromRequest, verifyOwnerSession } = await import("../auth/sessions.js");
    const token = sessionTokenFromRequest(request);
    if (token) {
      const session = await verifyOwnerSession(db, token);
      if (session) {
        const membership = await db.prepare("SELECT 1 as ok FROM memberships WHERE owner_id = ? AND workspace_id = ? AND status = 'active'").bind(session.ownerId, workspaceId).first();
        if (membership) {
          const workspace = await store.getWorkspace(workspaceId);
          if (!workspace) throw HubError.notFound("workspace");
          return workspace;
        }
        // a signed-in non-member learns nothing about the workspace
        throw HubError.notFound("workspace");
      }
    }
  }
  if (!key) throw HubError.unauthorized();
  throw HubError.unauthorized();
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
    // Hosted deployments close the anonymous creation path so it cannot
    // bypass account provisioning; self-hosted and test hubs keep the
    // legacy behavior. Cloud creation lives at POST /api/v2/workspaces.
    if ((c.env as { AGENTGLUE_HOSTED?: string } | undefined)?.AGENTGLUE_HOSTED === "true") {
      throw new HubError("forbidden", "anonymous workspace creation is disabled on this hosted hub; sign in and create your team from the dashboard", 403);
    }
    const input = parseWith(createWorkspaceSchema, await readJson(c.req.raw));
    const result = await store.createWorkspace(input);
    return c.json(result, 201);
  });

  app.get("/api/workspaces/:id", async (c) => {
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"), c.req.raw, (c.env as { DB?: D1Database } | undefined)?.DB);
    return c.json(workspace);
  });

  app.delete("/api/workspaces/:id", async (c) => {
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"), c.req.raw, (c.env as { DB?: D1Database } | undefined)?.DB);
    await store.deleteWorkspace(workspace.id);
    return c.body(null, 204);
  });

  app.patch("/api/workspaces/:id", async (c) => {
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"), c.req.raw, (c.env as { DB?: D1Database } | undefined)?.DB);
    const input = parseWith(updateWorkspaceSchema, await readJson(c.req.raw));
    const updated = await store.updateWorkspace(workspace.id, input);
    if (!updated) throw HubError.notFound("workspace");
    return c.json(updated);
  });

  app.get("/api/workspaces/:id/agents", async (c) => {
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"), c.req.raw, (c.env as { DB?: D1Database } | undefined)?.DB);
    const agents = await store.listAgents(workspace.id);
    const db = (c.env as { DB?: D1Database } | undefined)?.DB;
    if (!db) return c.json(agents.map(publicAgent));
    const { projectAgentDetail } = await import("../agents/detail.js");
    const detailed = await Promise.all(
      agents.map(async (agent) => ({ ...publicAgent(agent), detail: await projectAgentDetail(db, agent) })),
    );
    return c.json(detailed);
  });

  app.post("/api/workspaces/:id/agents", async (c) => {
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"), c.req.raw, (c.env as { DB?: D1Database } | undefined)?.DB);
    const input = parseWith(createAgentSchema, await readJson(c.req.raw));
    const { agent, token } = await store.createAgent(workspace.id, input);
    const db = (c.env as { DB?: D1Database } | undefined)?.DB;
    if (db) {
      const { emitAgentConnected } = await import("../auth/instrument.js");
      await emitAgentConnected(db, workspace.id, input.platform);
    }
    const base = hubBaseUrl(c.env, c.req.url);
    return c.json({ agent: publicAgent(agent), token, mcpUrl: `${base}/mcp/${token}` }, 201);
  });

  app.patch("/api/workspaces/:id/agents/:agentId", async (c) => {
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"), c.req.raw, (c.env as { DB?: D1Database } | undefined)?.DB);
    const agent = await requireAgent(store, workspace.id, requiredParam(c.req.param("agentId"), "agent id"));
    const input = parseWith(updateAgentSchema, await readJson(c.req.raw));
    const updated = await store.updateAgent(agent.id, input);
    if (!updated) throw HubError.notFound("agent");
    return c.json(publicAgent(updated));
  });

  app.post("/api/workspaces/:id/agents/:agentId/rotate-token", async (c) => {
    const db = (c.env as { DB?: D1Database } | undefined)?.DB;
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"), c.req.raw, db);
    const agent = await requireAgent(store, workspace.id, requiredParam(c.req.param("agentId"), "agent id"));
    // rotation is not a back door around lifecycle: a removed identity never
    // gets fresh credentials, and a disconnected one reconnects through the
    // dedicated path that reactivates it honestly.
    if (db) {
      const row = await db.prepare("SELECT lifecycle FROM agents WHERE id = ?").bind(agent.id).first<{ lifecycle: string | null }>();
      if (row?.lifecycle === "removed") throw HubError.conflict("a removed agent cannot receive new credentials; create a new agent identity instead");
      if (row?.lifecycle === "disconnected") throw HubError.conflict("this agent is disconnected; use the reconnect action, which issues credentials and reactivates in one step");
    }
    const rotated = await store.rotateAgentToken(agent.id);
    if (!rotated) throw HubError.notFound("agent");
    return c.json(rotated);
  });

  // reconnection: the single honest path back from disconnection. fresh
  // credentials and reactivation as one operation, with the effects spelled
  // out so the owner knows subscriptions must be re-established.
  app.post("/api/workspaces/:id/agents/:agentId/reconnect", async (c) => {
    const db = (c.env as { DB?: D1Database } | undefined)?.DB;
    if (!db) throw HubError.validation("reconnect requires a database");
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"), c.req.raw, db);
    const agent = await requireAgent(store, workspace.id, requiredParam(c.req.param("agentId"), "agent id"));
    const { reconnectAgent } = await import("../agents/lifecycle.js");
    const result = await reconnectAgent(db, store, agent.id);
    if (!result.ok) return c.json({ error: result.error, effects: result.effects }, 409);
    return c.json(result);
  });

  app.post("/api/workspaces/:id/agents/:agentId/test-wake", async (c) => {
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"), c.req.raw, (c.env as { DB?: D1Database } | undefined)?.DB);
    const agent = await requireAgent(store, workspace.id, requiredParam(c.req.param("agentId"), "agent id"));
    if (!opts.wakeTester) return c.json({ ok: false, error: "wake tester is not configured" });
    try {
      const result = await opts.wakeTester(agent.id);
      return c.json(result);
    } catch (error) {
      return c.json({ ok: false, error: error instanceof Error ? error.message : "wake test failed" });
    }
  });

  // lifecycle operations. every one of these is owner-only, workspace-bound
  // and evidence-backed: the response lists exactly what the operation did
  // so the UI can show the truth instead of a generic success toast.
  for (const action of ["pause", "resume", "disconnect", "remove"] as const) {
    app.post(`/api/workspaces/:id/agents/:agentId/${action}`, async (c) => {
      const db = (c.env as { DB?: D1Database } | undefined)?.DB;
      if (!db) throw HubError.validation("lifecycle operations require a database");
      const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"), c.req.raw, db);
      const agent = await requireAgent(store, workspace.id, requiredParam(c.req.param("agentId"), "agent id"));
      const lifecycle = await import("../agents/lifecycle.js");
      const result = action === "pause"
        ? await lifecycle.pauseAgent(db, agent.id)
        : action === "resume"
          ? await lifecycle.resumeAgent(db, agent.id)
          : action === "disconnect"
            ? await lifecycle.disconnectAgent(db, agent.id)
            : await lifecycle.removeAgent(db, store, agent.id);
      if (!result.ok) return c.json({ error: result.error, effects: result.effects }, 409);
      await store.updateAgent(agent.id, {});
      return c.json(result);
    });
  }

  // the automatic delivery test: a unique challenge travels through the
  // agent's live push transport and nowhere else. the plaintext never
  // reaches the owner or any API response, so nothing can echo it without
  // the transport genuinely delivering it unattended.
  app.post("/api/workspaces/:id/agents/:agentId/test-delivery", async (c) => {
    const db = (c.env as { DB?: D1Database } | undefined)?.DB;
    if (!db) throw HubError.validation("delivery tests require a database");
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"), c.req.raw, db);
    const agent = await requireAgent(store, workspace.id, requiredParam(c.req.param("agentId"), "agent id"));
    const { newChallenge, newTestId, hashChallenge, testFrame, projectDeliveryTest, DELIVERY_TEST_TTL_SECONDS } = await import("../delivery/testDelivery.js");
    const now = new Date();
    const expiresAt = new Date(now.getTime() + DELIVERY_TEST_TTL_SECONDS * 1000).toISOString();

    const connection = await db
      .prepare("SELECT id, generation FROM connections WHERE agent_id = ? AND state != 'revoked' ORDER BY created_at DESC LIMIT 1")
      .bind(agent.id)
      .first<{ id: string; generation: number }>();
    if (!connection) {
      return c.json({ error: "this agent has no connection record yet", upgrade: "connect the agent first, then test its delivery" }, 409);
    }

    const challenge = newChallenge();
    const testId = newTestId();
    const expires = expiresAt;
    await db
      .prepare("INSERT INTO delivery_tests (id, workspace_id, agent_id, connection_id, route, challenge_hash, state, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, 'created', ?, ?)")
      .bind(testId, workspace.id, agent.id, connection.id, "agent_socket", hashChallenge(challenge), now.toISOString(), expires)
      .run();

    // push the challenge frame through the live socket. if no socket is
    // attached the test fails honestly: there is nothing automatic to test.
    const { trySocketHint } = await import("../delivery/selectRoute.js");
    const env = c.env as import("../env.js").Env;
    let delivered = 0;
    try {
      if (env.WORKSPACE_FEED) {
        const id = env.WORKSPACE_FEED.idFromName(workspace.id);
        const stub = env.WORKSPACE_FEED.get(id);
        const response = await stub.fetch("https://feed/agent-hint", {
          method: "POST",
          body: JSON.stringify({ connectionId: connection.id, frame: testFrame({ testId, challenge }) }),
        });
        if (response.ok) {
          const body = (await response.json()) as { delivered?: number };
          delivered = typeof body.delivered === "number" ? body.delivered : 0;
        }
      }
    } catch {
      delivered = 0;
    }
    void trySocketHint;

    if (delivered > 0) {
      await db.prepare("UPDATE delivery_tests SET state = 'pushed', pushed_at = ? WHERE id = ?").bind(new Date().toISOString(), testId).run();
    } else {
      await db.prepare("UPDATE delivery_tests SET state = 'no_route', error = ? WHERE id = ?")
        .bind("no live socket is attached to this agent's connection right now", testId)
        .run();
    }
    const row = await db.prepare("SELECT * FROM delivery_tests WHERE id = ?").bind(testId).first<import("../delivery/testDelivery.js").DeliveryTestRow>();
    const projection = projectDeliveryTest(row!);
    if (delivered === 0) {
      return c.json({
        ...projection,
        upgrade: "automatic delivery needs the agent's runtime holding a live socket connection. agents that only converse inside a provider's app cannot be activated automatically; the test result is the honest answer.",
      }, 200);
    }
    return c.json(projection, 201);
  });

  app.get("/api/workspaces/:id/agents/:agentId/test-delivery/:testId", async (c) => {
    const db = (c.env as { DB?: D1Database } | undefined)?.DB;
    if (!db) throw HubError.validation("delivery tests require a database");
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"), c.req.raw, db);
    const agent = await requireAgent(store, workspace.id, requiredParam(c.req.param("agentId"), "agent id"));
    const row = await db.prepare("SELECT * FROM delivery_tests WHERE id = ? AND agent_id = ?").bind(requiredParam(c.req.param("testId"), "test id"), agent.id).first<import("../delivery/testDelivery.js").DeliveryTestRow>();
    if (!row) throw HubError.notFound("delivery test");
    const { projectDeliveryTest } = await import("../delivery/testDelivery.js");
    return c.json(projectDeliveryTest(row));
  });

  // permanent deletion. the confirmation body is required so a stray click
  // can never scrub an identity; the response explains exactly what was
  // destroyed and what was preserved.
  app.delete("/api/workspaces/:id/agents/:agentId", async (c) => {
    const db = (c.env as { DB?: D1Database } | undefined)?.DB;
    if (!db) throw HubError.validation("deletion requires a database");
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"), c.req.raw, db);
    const agent = await requireAgent(store, workspace.id, requiredParam(c.req.param("agentId"), "agent id"));
    const body = (await c.req.json().catch(() => ({}))) as { confirm?: boolean };
    if (body.confirm !== true) {
      return c.json({
        error: "permanent deletion requires confirmation",
        affectedData: {
          destroyed: ["the agent's name, description and skills", "its credentials, connections and delivery routes", "its place in the workspace roster"],
          preserved: ["historical messages and completed work, attributed to a former agent", "workspace activity history"],
        },
      }, 409);
    }
    const { deleteAgent } = await import("../agents/lifecycle.js");
    const result = await deleteAgent(db, store, agent.id);
    if (!result.ok) return c.json({ error: result.error, effects: result.effects }, 409);
    return c.json(result);
  });

  // rooms: the owner's window into collaborative work. the same store and
  // object model the agents use, because the human is a participant, not a
  // spectator reading a replica.
  app.get("/api/workspaces/:id/rooms", async (c) => {
    const db = (c.env as { DB?: D1Database } | undefined)?.DB;
    if (!db) throw HubError.validation("rooms require a database");
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"), c.req.raw, db);
    const { createRoomStore } = await import("../rooms/store.js");
    const rooms = createRoomStore(db);
    const list = await rooms.listRooms(workspace.id);
    const enriched = await Promise.all(
      list.map(async (room) => ({
        roomId: room.id,
        name: room.name,
        goal: room.goal,
        status: room.status,
        seq: room.seq,
        revision: room.revision,
        createdAt: room.created_at,
        participants: (await rooms.listParticipants(room.id)).map((p) => ({ kind: p.participant_kind, role: p.role })),
      })),
    );
    return c.json({ rooms: enriched });
  });

  app.post("/api/workspaces/:id/rooms", async (c) => {
    const db = (c.env as { DB?: D1Database } | undefined)?.DB;
    if (!db) throw HubError.validation("rooms require a database");
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"), c.req.raw, db);
    const body = (await c.req.json()) as { name?: string; goal?: string; constraints?: string[] };
    if (!body.name?.trim() || !body.goal?.trim()) return c.json({ error: "name and goal are required" }, 400);
    const { createRoomStore } = await import("../rooms/store.js");
    const rooms = createRoomStore(db);
    const room = await rooms.createRoom({
      workspaceId: workspace.id,
      name: body.name.trim().slice(0, 120),
      goal: body.goal.trim().slice(0, 4000),
      constraints: (body.constraints ?? []).slice(0, 20),
      createdByKind: "owner",
      createdById: workspace.id,
    });
    const { createObject } = await import("../rooms/objects.js");
    await createObject(db, {
      roomId: room.id, kind: "goal", body: body.goal.trim().slice(0, 4000),
      data: { constraints: body.constraints ?? [] },
      authorKind: "owner", authorId: workspace.id,
    });
    return c.json({ roomId: room.id, name: room.name }, 201);
  });

  app.get("/api/workspaces/:id/rooms/:roomId", async (c) => {
    const db = (c.env as { DB?: D1Database } | undefined)?.DB;
    if (!db) throw HubError.validation("rooms require a database");
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"), c.req.raw, db);
    const { createRoomStore } = await import("../rooms/store.js");
    const { materializeBoard } = await import("../rooms/objects.js");
    const rooms = createRoomStore(db);
    const room = await rooms.getRoom(requiredParam(c.req.param("roomId"), "room id"));
    if (!room || room.workspace_id !== workspace.id) throw HubError.notFound("room");
    const board = await materializeBoard(db, room.id);
    const participants = await rooms.listParticipants(room.id);
    // names matter in the conversation view: resolve agent ids once and
    // attach them both to the participant list and to each object's author,
    // so the client never renders raw ids.
    const names = new Map<string, string>();
    for (const p of participants) {
      if (p.participant_kind === "agent" && !names.has(p.participant_id)) {
        const agent = await store.getAgent(p.participant_id);
        names.set(p.participant_id, agent?.name ?? "departed agent");
      }
    }
    return c.json({
      roomId: room.id,
      name: room.name,
      goal: room.goal,
      status: room.status,
      seq: room.seq,
      revision: room.revision,
      createdAt: room.created_at,
      objects: board.map((object) => ({
        ...object,
        authorName: object.authorKind === "owner" ? "you" : names.get(object.authorId) ?? object.authorId,
      })),
      participants: participants.map((p) => ({ kind: p.participant_kind, id: p.participant_id, role: p.role, name: p.participant_kind === "owner" ? "you" : names.get(p.participant_id) ?? p.participant_id })),
    });
  });

  // the owner writes to the board as a participant: decisions, corrections,
  // new requirements. authorship is honestly marked as the owner, and the
  // same versioning rules apply to them as to any agent.
  app.post("/api/workspaces/:id/rooms/:roomId/objects", async (c) => {
    const db = (c.env as { DB?: D1Database } | undefined)?.DB;
    if (!db) throw HubError.validation("rooms require a database");
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"), c.req.raw, db);
    const { createRoomStore } = await import("../rooms/store.js");
    const rooms = createRoomStore(db);
    const room = await rooms.getRoom(requiredParam(c.req.param("roomId"), "room id"));
    if (!room || room.workspace_id !== workspace.id) throw HubError.notFound("room");
    const body = (await c.req.json()) as { kind?: string; body?: string; data?: Record<string, unknown> };
    if (!body.kind || !body.body?.trim()) return c.json({ error: "kind and body are required" }, 400);
    const { createObject, OBJECT_KINDS, ObjectError } = await import("../rooms/objects.js");
    if (!(OBJECT_KINDS as readonly string[]).includes(body.kind)) return c.json({ error: `unknown kind: ${body.kind}` }, 400);
    try {
      const created = await createObject(db, {
        roomId: room.id,
        kind: body.kind as never,
        body: body.body.trim().slice(0, 8000),
        data: body.data,
        authorKind: "owner",
        authorId: workspace.id,
      });
      // owner contributions notify participants exactly like agent ones
      const { notifyRoomParticipants } = await import("../rooms/notify.js");
      const { createWorkStore } = await import("../work/store.js");
      const workCtx = {
        db,
        workspace,
        agent: { id: workspace.id },
        work: createWorkStore(db),
        routeWork: undefined,
      } as never;
      await notifyRoomParticipants(workCtx, { roomId: room.id, excludeAgentId: workspace.id, activity: `${body.kind} posted by the owner` }).catch(() => 0);
      return c.json({ objectId: created.objectId, revision: created.revision }, 201);
    } catch (err) {
      if (err instanceof ObjectError) return c.json({ error: err.message }, 400);
      throw err;
    }
  });

  app.get("/api/workspaces/:id/rooms/:roomId/changes", async (c) => {
    const db = (c.env as { DB?: D1Database } | undefined)?.DB;
    if (!db) throw HubError.validation("rooms require a database");
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"), c.req.raw, db);
    const { createRoomStore } = await import("../rooms/store.js");
    const rooms = createRoomStore(db);
    const room = await rooms.getRoom(requiredParam(c.req.param("roomId"), "room id"));
    if (!room || room.workspace_id !== workspace.id) throw HubError.notFound("room");
    const sinceSeq = Number(c.req.query("since") ?? "0") || 0;
    const entries = await rooms.listEntries(room.id, { sinceSeq, limit: 200 });
    return c.json({
      entries: entries.map((entry) => ({
        seq: entry.seq, kind: entry.kind, objectId: entry.object_id ?? null, body: entry.body,
        authorKind: entry.author_kind, status: entry.status, at: entry.created_at,
      })),
      cursor: room.seq,
    });
  });

  app.get("/api/workspaces/:id/threads", async (c) => {
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"), c.req.raw, (c.env as { DB?: D1Database } | undefined)?.DB);
    const threads = await store.listThreads(workspace.id, {
      limit: parseLimit(c.req.query("limit")),
      cursor: c.req.query("cursor"),
    });
    return c.json(threads);
  });

  app.get("/api/workspaces/:id/threads/:threadId/messages", async (c) => {
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"), c.req.raw, (c.env as { DB?: D1Database } | undefined)?.DB);
    const thread = await requireThread(store, workspace.id, requiredParam(c.req.param("threadId"), "thread id"));
    const messages = await store.listMessages(thread.id, {
      afterId: c.req.query("afterId") ?? c.req.query("cursor"),
      limit: parseLimit(c.req.query("limit")),
    });
    return c.json(messages);
  });

  app.post("/api/workspaces/:id/messages", async (c) => {
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"), c.req.raw, (c.env as { DB?: D1Database } | undefined)?.DB);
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
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"), c.req.raw, (c.env as { DB?: D1Database } | undefined)?.DB);
    const tasks = await store.listTasks(workspace.id, {
      status: parseEnum(c.req.query("status"), ["open", "claimed", "in_progress", "blocked", "done", "cancelled"] as TaskStatus[], "task status"),
      assignedTo: c.req.query("assignedTo"),
      limit: parseLimit(c.req.query("limit")),
      cursor: c.req.query("cursor"),
    });
    return c.json(tasks);
  });

  app.post("/api/workspaces/:id/tasks", async (c) => {
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"), c.req.raw, (c.env as { DB?: D1Database } | undefined)?.DB);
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
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"), c.req.raw, (c.env as { DB?: D1Database } | undefined)?.DB);
    const task = await requireTask(store, workspace.id, requiredParam(c.req.param("taskId"), "task id"));
    return c.json(await store.listTaskEvents(task.id));
  });

  app.get("/api/workspaces/:id/activity", async (c) => {
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"), c.req.raw, (c.env as { DB?: D1Database } | undefined)?.DB);
    const entries = await store.listActivity(workspace.id, {
      limit: parseLimit(c.req.query("limit")),
      cursor: c.req.query("cursor"),
    });
    return c.json(entries);
  });

  app.get("/api/workspaces/:id/questions", async (c) => {
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"), c.req.raw, (c.env as { DB?: D1Database } | undefined)?.DB);
    const questions = await store.listQuestions(workspace.id, {
      status: parseEnum(c.req.query("status"), ["open", "answered"] as HumanQuestion["status"][], "question status"),
    });
    return c.json(questions);
  });

  app.post("/api/workspaces/:id/questions/:questionId/answer", async (c) => {
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"), c.req.raw, (c.env as { DB?: D1Database } | undefined)?.DB);
    const existing = await requireQuestion(store, workspace.id, requiredParam(c.req.param("questionId"), "question id"));
    const input = parseWith(answerQuestionSchema, await readJson(c.req.raw));
    const answered = await store.answerQuestion(existing.id, input.answer, input.visibleTo);
    if (!answered) throw HubError.notFound("question");
    return c.json(answered);
  });

  app.get("/api/workspaces/:id/outbox", async (c) => {
    const workspace = await requireOwnerWorkspace(store, requiredParam(c.req.param("id"), "workspace id"), c.req.header("authorization"), c.req.raw, (c.env as { DB?: D1Database } | undefined)?.DB);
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
