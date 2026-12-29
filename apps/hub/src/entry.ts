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
import { serveConnector } from "./crew/package.js";
import { callCrewTool, createCrewRouter, destroyCrew, syncCrew } from "./crew/routes.js";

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
      workStore: createWorkStore(env.DB),
      connections: createConnectionStore(env.DB),
      routeWork: async (input) => {
        await routeWorkItem(env, createWorkStore(env.DB), input);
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

// OAuth discovery for MCP clients. RFC 9728 protected resource metadata says
// which authorization server guards the resource; RFC 8414 authorization
// server metadata says how to register, authorize and exchange. Both are
// static documents derived from the request origin so every environment
// serves its own truth. The well-known is served at both the bare suffix and
// the mcp-suffixed variant because clients implement either construction.
const oauthMetadata = (c: Context<{ Bindings: Env }>) => {
  const origin = new URL(c.req.url).origin;
  return {
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    scopes_supported: ["agent"],
    bearer_methods_supported: ["header"],
    resource_documentation: "https://github.com/shamscasm/agentglue",
  };
};
const asMetadata = (c: Context<{ Bindings: Env }>) => {
  const origin = new URL(c.req.url).origin;
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    scopes_supported: ["agent"],
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code"],
    token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
  };
};
const metadataHeaders = { "content-type": "application/json", "cache-control": "public, max-age=300", "access-control-allow-origin": "*" };
app.get("/.well-known/oauth-protected-resource", (c) => c.json(oauthMetadata(c), 200, metadataHeaders));
app.get("/.well-known/oauth-protected-resource/mcp", (c) => c.json(oauthMetadata(c), 200, metadataHeaders));
app.get("/.well-known/oauth-authorization-server", (c) => c.json(asMetadata(c), 200, metadataHeaders));
// some clients implement CORS preflight on discovery documents
app.options("/.well-known/oauth-protected-resource", (c) => new Response(null, { status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, OPTIONS" } }));
app.options("/.well-known/oauth-protected-resource/mcp", (c) => new Response(null, { status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, OPTIONS" } }));
app.options("/.well-known/oauth-authorization-server", (c) => new Response(null, { status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, OPTIONS" } }));

// MCP endpoint: token in path or bearer header. The handler 405s non-POST itself.
// /crew/mcp is the same endpoint reduced to the live team chat.
function mcpHandler(c: Context<{ Bindings: Env }>, crewOnly: boolean): Promise<Response> {
  const store = makeStore(c.env, (p) => c.executionCtx.waitUntil(p));
  return handleMcpRequest(
    c.req.raw,
    store,
    baseUrl(c.env, c.req.raw),
    createD1EventStore(c.env.DB),
    createConnectionStore(c.env.DB),
    createWorkStore(c.env.DB),
    async (input) => {
      await routeWorkItem(c.env, createWorkStore(c.env.DB), input);
    },
    createMissionStore(c.env.DB, store),
    c.env.DB,
    { call: (agent, tool, args) => callCrewTool(c.env, agent.workspaceId, agent.id, tool, args), only: crewOnly },
  );
}
app.all("/mcp", (c) => mcpHandler(c, false));
app.all("/mcp/:token", (c) => mcpHandler(c, false));
app.all("/crew/mcp", (c) => mcpHandler(c, true));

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
    bridgePair: async ({ code, device }) => {
      // device pairing: the owner types the one-time intent code into their
      // own device, so the code itself is the consent proof. single use,
      // expiry enforced, and the created agent is bound to the device row.
      const { normalizeCode, hashDisplayCode } = await import("./connections/pair.js");
      const hash = hashDisplayCode(normalizeCode(code));
      const intent = await c.env.DB.prepare("SELECT * FROM pair_intents WHERE code_hash = ?").bind(hash).first<{ id: string; workspace_id: string; state: string; expires_at: string }>();
      if (!intent || intent.state !== "pending") return { ok: false, reason: "unknown or already used code" };
      if (new Date(intent.expires_at).getTime() < Date.now()) {
        await c.env.DB.prepare("UPDATE pair_intents SET state = 'expired' WHERE id = ?").bind(intent.id).run();
        return { ok: false, reason: "code expired; create a new one in the dashboard" };
      }
      const claimed = await c.env.DB.prepare("UPDATE pair_intents SET state = 'verified', consumed_at = ? WHERE id = ? AND state = 'pending'").bind(new Date().toISOString(), intent.id).run();
      if (!claimed.meta.changes) return { ok: false, reason: "code already used" };
      const name = `bridge-${(device.hostname ?? "device").slice(0, 24)}`;
      const created = await store.createAgent(intent.workspace_id, { name, platform: "bridge", wake: { kind: "poll" }, role: "member" });
      const deviceId = `dev_${Math.random().toString(16).slice(2, 14)}`;
      await c.env.DB.prepare("INSERT INTO bridge_devices (id, workspace_id, agent_id, identity_json, created_at) VALUES (?, ?, ?, ?, ?)")
        .bind(deviceId, intent.workspace_id, created.agent.id, JSON.stringify(device), new Date().toISOString())
        .run();
      const { emitAgentConnected } = await import("./auth/instrument.js");
      await emitAgentConnected(c.env.DB, intent.workspace_id, "bridge");
      return { ok: true, token: created.token, agentId: created.agent.id, deviceId };
    },
    bridgeRevoke: async ({ token, deviceId }) => {
      const agent = await store.getAgentByToken(token);
      if (!agent) return { ok: false, reason: "unknown token" };
      const device = await c.env.DB.prepare("SELECT * FROM bridge_devices WHERE id = ? AND agent_id = ?").bind(deviceId, agent.id).first<{ id: string }>();
      if (!device) return { ok: false, reason: "device not found for this token" };
      await c.env.DB.prepare("UPDATE bridge_devices SET revoked_at = ? WHERE id = ?").bind(new Date().toISOString(), deviceId).run();
      // revocation kills the credential immediately: rotating makes the old
      // token useless, and pausing stops new work routing to the device.
      if (store.rotateAgentToken) await store.rotateAgentToken(agent.id).catch(() => null);
      await store.updateAgent(agent.id, { status: "paused" });
      return { ok: true };
    },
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

// Platform administration: every path under /api/admin/* is gated inside the
// router itself. Non-admins get the plain 404 any unknown route produces.
async function adminHandler(c: Context<{ Bindings: Env }>) {
  const { createAdminRouter } = await import("./admin/routes.js");
  const router = createAdminRouter({ db: c.env.DB });
  const url = new URL(c.req.url);
  url.pathname = url.pathname.replace(/^\/api\/admin/, "") || "/";
  return router.fetch(new Request(url.toString(), c.req.raw), c.env, c.executionCtx);
}

// The live crew: agent and owner sockets, invites, owner actions.
const crewRouter = createCrewRouter(makeStore);
const crewHandler = (c: Context<{ Bindings: Env }>) => crewRouter.fetch(c.req.raw, c.env, c.executionCtx);

// Removing, pausing or re-keying an agent must cut its live connection now,
// not whenever it next speaks. Every route that can do that sits under a
// workspace, so one place covers them all.
app.use("/api/*", async (c, next) => {
  await next();
  if (c.req.method === "GET" || c.res.status >= 400) return;
  const match = /^\/api\/(?:v2\/)?workspaces\/([^/]+)(\/agents(?:\/|$)|$)/.exec(new URL(c.req.url).pathname);
  if (!match) return;
  const workspaceId = decodeURIComponent(match[1]!);
  c.executionCtx.waitUntil(c.req.method === "DELETE" && !match[2] ? destroyCrew(c.env, workspaceId) : syncCrew(c.env, workspaceId));
});

app.all("/crew/v1/*", crewHandler);
app.all("/api/v2/workspaces/:wid/crew", crewHandler);
app.all("/api/v2/workspaces/:wid/crew/*", crewHandler);
app.all("/api/admin/*", adminHandler);
app.all("/auth/*", authHandler);
app.all("/oauth/*", authHandler);
app.all("/api/v2/session", authHandler);
app.all("/api/v2/logout", authHandler);
app.all("/api/v2/logout-all", authHandler);
app.all("/api/v2/workspaces", authHandler);
app.all("/api/v2/workspaces/claim", authHandler);
app.all("/api/v2/workspaces/:wid/setup-intents", authHandler);
app.all("/api/v2/workspaces/:wid/pair-intents", authHandler);
app.all("/api/v2/workspaces/:wid/pair-intents/:id", authHandler);
app.all("/api/v2/workspaces/:wid/connector-installs", authHandler);
app.all("/api/v2/workspaces/:wid/onboarding", authHandler);
app.all("/api/v2/workspaces/:wid/last-opened", authHandler);
app.all("/api/v2/workspaces/:wid/drafts/objective", authHandler);
app.all("/api/v2/workspaces/:wid", authHandler);
app.all("/api/v2/workspaces/:wid/events", authHandler);
app.all("/api/v2/*", v2ApiHandler);
app.all("/api/*", apiHandler);
app.get("/w/:slug/teamplay.md", apiHandler);

app.get("/agentglue.tgz", (c) => serveConnector(c.env, c.req.url));
app.get("/get/:mark/agentglue.tgz", (c) => serveConnector(c.env, c.req.url));

// Dashboard static assets for everything else.
app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return app.fetch(request, env, ctx);
  },
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    // throttle gate for backstop sweeps: minute cron granularity is needed
    // for delivery retries, but sweeps whose correctness does not depend on
    // cadence run far less often. each gate is a primary-key read plus one
    // write, which is what keeps the idle cost of the whole worker near zero.
    const sweepDue = async (name: string, intervalMs: number): Promise<boolean> => {
      const row = await env.DB.prepare("SELECT last_run_at FROM sweep_state WHERE name = ?").bind(name).first<{ last_run_at: string | null }>();
      const last = row?.last_run_at ? new Date(row.last_run_at).getTime() : 0;
      if (Date.now() - last < intervalMs) return false;
      await env.DB.prepare(
        `INSERT INTO sweep_state (name, last_run_at, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (name) DO UPDATE SET last_run_at = excluded.last_run_at, updated_at = excluded.updated_at`,
      ).bind(name, new Date().toISOString(), new Date().toISOString()).run();
      return true;
    };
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
    // analytics retention: events older than the configured window are
    // deleted on every tick. privacy by deletion, not just by omission.
    // the purge deletes rows older than days; running it every minute never
    // deleted anything the previous minute's run would not have caught.
    if (await sweepDue("analytics_purge", 60 * 60 * 1000)) {
      const { purgeAnalytics } = await import("./auth/retention.js");
      ctx.waitUntil(purgeAnalytics(env.DB, env));
    }
    const { reconcileRoomEntries } = await import("./events/log.js");
    ctx.waitUntil(reconcileRoomEntries(env.DB).catch(() => 0));
    // the always-on coordinator: deterministic advancement of rooms without
    // anyone watching. unclaimed work surfaces once, stalled assignments
    // nudge their assignee on a bounded interval, complete councils tell
    // their lead. all idempotent through markers on the objects themselves.
    // the coordinator's thresholds are minutes-to-hours, so a five minute
    // cadence loses nothing and cuts the board materialization cost by 5x.
    if (await sweepDue("coordinator", 5 * 60 * 1000)) {
      const { coordinateRooms } = await import("./rooms/coordinator.js");
      const { createWorkStore } = await import("./work/store.js");
      ctx.waitUntil(coordinateRooms(env.DB, createWorkStore(env.DB)).catch(() => ({ roomsSwept: 0, unclaimedSurfaced: 0, stalledNudged: 0, councilsAdvanced: 0 })));
    }
  },
};

export { WorkspaceFeed };
