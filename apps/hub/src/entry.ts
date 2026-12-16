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
import { attemptDelivery, flushEventDeliveries } from "./events/deliver.js";
import { WorkspaceFeed } from "./feed/index.js";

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
        const due = await eventStore.dueDeliveries("9999-12-31T23:59:59.999Z", 500);
        const delivery = due.find((d) => d.id === deliveryId);
        if (!delivery) return;
        const sub = await eventStore.getSubscription(delivery.subscriptionId);
        if (!sub) return;
        await attemptDelivery(eventStore, sub, delivery);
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
  handleMcpRequest(c.req.raw, makeStore(c.env, (p) => c.executionCtx.waitUntil(p)), baseUrl(c.env, c.req.raw), createD1EventStore(c.env.DB), createConnectionStore(c.env.DB), createWorkStore(c.env.DB)),
);
app.all("/mcp/:token", (c) =>
  handleMcpRequest(c.req.raw, makeStore(c.env, (p) => c.executionCtx.waitUntil(p)), baseUrl(c.env, c.req.raw), createD1EventStore(c.env.DB), createConnectionStore(c.env.DB), createWorkStore(c.env.DB)),
);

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
  const v2 = createV2Api({
    store,
    connections: createConnectionStore(c.env.DB),
    requireOwnerWorkspace: async (workspaceId, authorization) => {
      const { HubError } = await import("@agentglue/shared");
      const header = authorization ?? "";
      const match = /^Bearer\s+(.+)$/i.exec(header.trim());
      const key = match?.[1]?.trim();
      if (!key) throw HubError.unauthorized();
      if (!(await store.verifyOwnerKey(workspaceId, key))) throw HubError.unauthorized();
      const workspace = await store.getWorkspace(workspaceId);
      if (!workspace) throw HubError.notFound("workspace");
      return workspace;
    },
  });
  // Strip the /api/v2 prefix: the v2 router is written in terms of
  // /workspaces/... so the version prefix never leaks into route code.
  const url = new URL(c.req.url);
  url.pathname = url.pathname.replace(/^\/api\/v2/, "") || "/";
  return v2.fetch(new Request(url.toString(), c.req.raw), c.env, c.executionCtx);
}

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
  },
};

export { WorkspaceFeed };
