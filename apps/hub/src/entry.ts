import { Hono } from "hono";
import type { Context } from "hono";
import type { Store } from "@agentglue/shared";
import type { Env } from "./env.js";
import { createD1Store, getWorkspaceBySlug } from "./store/d1Store.js";
import { createHubHooks } from "./lib/hooks.js";
import { createApiRouter } from "./api/router.js";
import { handleMcpRequest } from "./mcp/index.js";
import { dispatchOne, flushOutbox, wakeAdapters } from "./wake/index.js";
import { createD1EventStore } from "./events/store.js";
import { createConnectionStore } from "./connections/store.js";
import { createV2Api } from "./api/v2.js";
import { createWorkStore } from "./work/store.js";
import { createMissionStore } from "./missions/reducer.js";
import { routeWorkItem } from "./delivery/selectRoute.js";
import { flushEventDeliveries } from "./events/deliver.js";
import { WorkspaceFeed } from "./feed/index.js";
import { createAuthRouter } from "./api/auth.js";

// One store per request. The hooks close over the store getter, which is only
// ever called when events fire, after construction. dispatch and waitUntil make
// wake delivery immediate instead of waiting for the cron tick.
function makeStore(env: Env, waitUntil?: (p: Promise<unknown>) => void): Store {
  const eventStore = createD1EventStore(env.DB);
  const store = createD1Store(
    env.DB,
    createHubHooks(() => store, env, {
      dispatch: (outboxId) => dispatchOne(store, env, outboxId),
      eventStore,
      dispatchEvent: async (deliveryId) => {
        const { claimAndAttempt } = await import("./events/deliver.js");
        await claimAndAttempt(eventStore, deliveryId);
      },
      waitUntil,
    }),
  );
  return store;
}

function baseUrl(env: Env, request: Request): string {
  return env.HUB_BASE_URL ?? new URL(request.url).origin;
}

function wakeContext(env: Env): { env: Record<string, string | undefined> } {
  return { env: { DEVIN_API_KEY: env.DEVIN_API_KEY, WEBHOOK_SIGNING_SECRET: env.WEBHOOK_SIGNING_SECRET } };
}

const app = new Hono<{ Bindings: Env }>();

app.get("/healthz", (c) => c.json({ ok: true, name: c.env.HUB_NAME ?? "agentglue" }));

// MCP endpoint: token in path or bearer header. The handler 405s non-POST itself.
app.all("/mcp", (c) =>
  (() => {
    const store = makeStore(c.env, (p) => c.executionCtx.waitUntil(p));
    return handleMcpRequest(c.req.raw, store, baseUrl(c.env, c.req.raw), createD1EventStore(c.env.DB), createConnectionStore(c.env.DB), createWorkStore(c.env.DB), async (input) => {
      await routeWorkItem(c.env, createWorkStore(c.env.DB), input);
    }, createMissionStore(c.env.DB, store));
  })(),
);
app.all("/mcp/:token", (c) =>
  (() => {
    const store = makeStore(c.env, (p) => c.executionCtx.waitUntil(p));
    return handleMcpRequest(c.req.raw, store, baseUrl(c.env, c.req.raw), createD1EventStore(c.env.DB), createConnectionStore(c.env.DB), createWorkStore(c.env.DB), async (input) => {
      await routeWorkItem(c.env, createWorkStore(c.env.DB), input);
    }, createMissionStore(c.env.DB, store));
  })(),
);

// Agent socket: the DO validates and consumes the single-use ticket itself.
// The workspace is derived from the ticket inside the object, so this route
// cannot be used to attach across tenants.
app.get("/agent/v1", async (c) => {
  const ticket = new URL(c.req.url).searchParams.get("ticket") ?? "";
  const { createHash } = await import("node:crypto");
  const hash = createHash("sha256").update(`agtkt:${ticket}`).digest("hex");
  const row = await c.env.DB.prepare("SELECT workspace_id FROM ws_tickets WHERE hash = ?").bind(hash).first<{ workspace_id: string }>();
  if (!row) return new Response("unknown ticket", { status: 401 });
  const stub = c.env.WORKSPACE_FEED.get(c.env.WORKSPACE_FEED.idFromName(row.workspace_id));
  const url = new URL(c.req.url);
  url.pathname = "/agent-ws";
  return stub.fetch(new Request(url.toString(), c.req.raw));
});

// Live feed websocket: the DO validates the owner key itself.
app.get("/api/workspaces/:id/ws", (c) => {
  const workspaceId = c.req.param("id");
  const stub = c.env.WORKSPACE_FEED.get(c.env.WORKSPACE_FEED.idFromName(workspaceId));
  const url = new URL(c.req.url);
  url.pathname = "/ws";
  return stub.fetch(new Request(url.toString(), c.req.raw));
});

// REST API and the public teamplay doc. The router owns full paths internally,
// so it is built per request and mounted at root for these two prefixes.
async function apiHandler(c: Context<{ Bindings: Env }>) {
  const store = makeStore(c.env, (p) => c.executionCtx.waitUntil(p));
  const router = createApiRouter(store, {
    wakeTester: async (agentId) => {
      const agent = await store.getAgent(agentId);
      if (!agent) return { ok: false, error: "agent not found" };
      const adapter = wakeAdapters[agent.wake.kind as keyof typeof wakeAdapters];
      if (!adapter) return { ok: false, error: `wake kind "${agent.wake.kind}" has no outbound adapter; this agent polls` };
      const result = await adapter.wake(
        agent,
        { reason: "message", summary: "test nudge from your agentglue dashboard" },
        wakeContext(c.env),
      );
      return result.ok ? { ok: true } : { ok: false, error: result.error ?? "unknown error" };
    },
    getWorkspaceBySlug: (slug) => getWorkspaceBySlug(c.env.DB, slug),
  });
  return router.fetch(c.req.raw, c.env, c.executionCtx);
}

async function v2ApiHandler(c: Context<{ Bindings: Env }>) {
  const store = makeStore(c.env, (p) => c.executionCtx.waitUntil(p));
  const missionStore = createMissionStore(c.env.DB, store);
  const { createRoutineStore, createMemoryStore } = await import("./missions/routines.js");
  const v2 = createV2Api({
    store,
    connections: createConnectionStore(c.env.DB),
    requireOwnerWorkspace: async (workspaceId) => {
      // Unified tenant boundary: owner sessions with membership, or the
      // legacy workspace key. Foreign tenants and missing workspaces are
      // indistinguishable.
      const { requireWorkspaceContext } = await import("./auth/tenant.js");
      const ctx = await requireWorkspaceContext(c.env.DB, store, c.req.raw, workspaceId);
      return ctx.workspace;
    },
    missions: missionStore,
    routines: createRoutineStore(c.env.DB, missionStore),
    memory: createMemoryStore(c.env.DB),
    db: c.env.DB,
    insertTicket: async (row) => {
      await c.env.DB.prepare("INSERT INTO ws_tickets (hash, workspace_id, session_ref, expires_at, consumed_at) VALUES (?, ?, ?, ?, NULL)")
        .bind(row.hash, row.workspace_id, row.session_ref, row.expires_at)
        .run();
    },
  });
  // Strip the /api/v2 prefix: the v2 router is written in terms of
  // /workspaces/... so the version prefix never leaks into route code.
  const url = new URL(c.req.url);
  url.pathname = url.pathname.replace(/^\/api\/v2/, "") || "/";
  return v2.fetch(new Request(url.toString(), c.req.raw), c.env, c.executionCtx);
}

// Cloud account and OAuth-lite routes. These are path-exact inside the
// router, so the wildcard here never shadows the legacy API.
async function authHandler(c: Context<{ Bindings: Env }>) {
  const store = makeStore(c.env, (p) => c.executionCtx.waitUntil(p));
  const router = createAuthRouter({ store, db: c.env.DB });
  return router.fetch(c.req.raw, c.env, c.executionCtx);
}

app.all("/auth/*", authHandler);
app.all("/oauth/*", authHandler);
app.all("/api/v2/session", authHandler);
app.all("/api/v2/logout", authHandler);
app.all("/api/v2/logout-all", authHandler);
app.all("/api/v2/workspaces", authHandler);
app.all("/api/v2/workspaces/claim", authHandler);
app.all("/api/v2/workspaces/:wid/pair-intents", authHandler);
app.all("/api/v2/workspaces/:wid/pair-intents/:id", authHandler);
app.all("/api/v2/workspaces/:wid/onboarding", authHandler);
app.all("/api/v2/workspaces/:wid/last-opened", authHandler);
app.all("/api/v2/workspaces/:wid/drafts/objective", authHandler);
app.all("/api/v2/*", v2ApiHandler);
app.all("/api/*", apiHandler);
app.get("/w/:slug/teamplay.md", apiHandler);

// Dashboard static assets for everything else.
app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return app.fetch(request, env, ctx);
  },
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    const store = makeStore(env, (p) => ctx.waitUntil(p));
    ctx.waitUntil(flushOutbox(store, env, 100));
    ctx.waitUntil(flushEventDeliveries(createD1EventStore(env.DB)));
    // expired mission attempts get their single inspection pass per tick
    const { reconcileMissions } = await import("./missions/reconcile.js");
    const { createMissionStore } = await import("./missions/reducer.js");
    const missionStore = createMissionStore(env.DB, store);
    ctx.waitUntil(reconcileMissions(env.DB, store, missionStore));
    const { createRoutineStore } = await import("./missions/routines.js");
    ctx.waitUntil(createRoutineStore(env.DB, missionStore).fireDue(new Date().toISOString()));
  },
};

export { WorkspaceFeed };
