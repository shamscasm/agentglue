import { Hono } from "hono";
import type { Context } from "hono";
import type { Store } from "@stickyagents/shared";
import type { Env } from "./env.js";
import { createD1Store, getWorkspaceBySlug } from "./store/d1Store.js";
import { createHubHooks } from "./lib/hooks.js";
import { createApiRouter } from "./api/router.js";
import { handleMcpRequest } from "./mcp/index.js";
import { dispatchOne, flushOutbox, wakeAdapters } from "./wake/index.js";
import { WorkspaceFeed } from "./feed/index.js";

// One store per request. The hooks close over the store getter, which is only
// ever called when events fire, after construction. dispatch and waitUntil make
// wake delivery immediate instead of waiting for the cron tick.
function makeStore(env: Env, waitUntil?: (p: Promise<unknown>) => void): Store {
  const store = createD1Store(
    env.DB,
    createHubHooks(() => store, env, {
      dispatch: (outboxId) => dispatchOne(store, env, outboxId),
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

app.get("/healthz", (c) => c.json({ ok: true, name: c.env.HUB_NAME ?? "stickyagents" }));

// MCP endpoint: token in path or bearer header. The handler 405s non-POST itself.
app.all("/mcp", (c) =>
  handleMcpRequest(c.req.raw, makeStore(c.env, (p) => c.executionCtx.waitUntil(p)), baseUrl(c.env, c.req.raw)),
);
app.all("/mcp/:token", (c) =>
  handleMcpRequest(c.req.raw, makeStore(c.env, (p) => c.executionCtx.waitUntil(p)), baseUrl(c.env, c.req.raw)),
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
        { reason: "message", summary: "test nudge from your stickyagents dashboard" },
        wakeContext(c.env),
      );
      return result.ok ? { ok: true } : { ok: false, error: result.error ?? "unknown error" };
    },
    getWorkspaceBySlug: (slug) => getWorkspaceBySlug(c.env.DB, slug),
  });
  return router.fetch(c.req.raw, c.env, c.executionCtx);
}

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
  },
};

export { WorkspaceFeed };
