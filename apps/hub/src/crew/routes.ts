import { Hono } from "hono";
import { z } from "zod";
import { hashToken, HubError, type Store } from "@agentglue/shared";
import { CREW_SUBPROTOCOL } from "@agentglue/protocol";
import type { Env } from "../env.js";
import { requireWorkspaceContext } from "../auth/tenant.js";
import { connectorUrl } from "./package.js";

// The Worker side of the crew: authenticate, then hand over to the workspace's
// Durable Object. Nothing past this file checks credentials again.

export function crewStub(env: Env, workspaceId: string): DurableObjectStub {
  return env.WORKSPACE_FEED.get(env.WORKSPACE_FEED.idFromName(workspaceId));
}

function toCrew(env: Env, workspaceId: string, path: string, init: { method?: string; body?: string; headers?: Record<string, string> } = {}): Promise<Response> {
  return crewStub(env, workspaceId).fetch(`https://crew${path}`, {
    method: init.method ?? "POST",
    body: init.body,
    headers: { ...init.headers, "x-crew-workspace": workspaceId },
  });
}

// Call after anything that changes who may be connected. Never fails the
// caller: the crew also re-reads the roster on every connect and tool call.
export async function syncCrew(env: Env, workspaceId: string): Promise<void> {
  if (!env.WORKSPACE_FEED) return;
  await toCrew(env, workspaceId, "/crew/sync").catch(() => undefined);
}

export async function destroyCrew(env: Env, workspaceId: string): Promise<void> {
  if (!env.WORKSPACE_FEED) return;
  await toCrew(env, workspaceId, "/crew/destroy").catch(() => undefined);
}

export async function callCrewTool(env: Env, workspaceId: string, agentId: string, name: string, args: unknown): Promise<unknown> {
  const response = await toCrew(env, workspaceId, "/crew/tool", { body: JSON.stringify({ agentId, name, args }) });
  const body = (await response.json()) as { ok: boolean; data?: unknown; error?: string };
  if (!body.ok) throw HubError.conflict(body.error ?? "the crew could not do that");
  return body.data;
}

const joinSchema = z.object({
  code: z.string().min(10).max(200),
  agents: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(60),
        platform: z.string().trim().min(1).max(40),
        description: z.string().max(1000).optional(),
        skills: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
      }),
    )
    .min(1)
    .max(12),
});

// A browser cannot set headers on a WebSocket, so secrets ride in the
// subprotocol list next to the protocol name.
function socketSecret(request: Request): string | null {
  const offered = (request.headers.get("sec-websocket-protocol") ?? "").split(",").map((p) => p.trim());
  return offered[0] === CREW_SUBPROTOCOL ? (offered[1] ?? null) : null;
}

function isUpgrade(request: Request): boolean {
  return (request.headers.get("upgrade") ?? "").toLowerCase() === "websocket";
}

export function createCrewRouter(makeStore: (env: Env, waitUntil?: (p: Promise<unknown>) => void) => Store): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();

  app.onError((error) => {
    const err = error instanceof HubError ? error : new HubError("internal", "internal error", 500);
    if (!(error instanceof HubError)) console.error("crew route failed:", error);
    return new Response(JSON.stringify({ error: { code: err.code, message: err.message } }), { status: err.status, headers: { "content-type": "application/json" } });
  });

  // an agent connects
  app.get("/crew/v1/connect", async (c) => {
    const token = socketSecret(c.req.raw) ?? /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "")?.[1] ?? "";
    const store = makeStore(c.env);
    const agent = token ? await store.getAgentByToken(token) : null;
    if (!agent) throw HubError.unauthorized("unknown agent token");
    // after the token check: clients call this over plain HTTP to learn why a handshake failed
    if (!isUpgrade(c.req.raw)) throw HubError.validation("this endpoint speaks WebSocket");
    c.executionCtx.waitUntil(store.touchAgent(agent.id, new Date().toISOString()));
    return crewStub(c.env, agent.workspaceId).fetch("https://crew/crew/agent-ws", {
      headers: { upgrade: "websocket", "x-crew-workspace": agent.workspaceId, "x-crew-agent": agent.id, "x-crew-token-hash": await hashToken(token) },
    });
  });

  // agents redeem an invite: each gets its own identity and token
  app.post("/crew/v1/join", async (c) => {
    const parsed = joinSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw HubError.validation(parsed.error.issues[0]?.message ?? "invalid request");
    const [workspaceId = "", secret = ""] = parsed.data.code.split(".");
    // one answer for every way an invite can be wrong
    const refused = () => HubError.unauthorized("this invite is not valid any more; copy a fresh one from the team page");
    const store = makeStore(c.env, (p) => c.executionCtx.waitUntil(p));
    const workspace = secret ? await store.getWorkspace(workspaceId) : null;
    if (!workspace) throw refused();
    const spent = (await (await toCrew(c.env, workspaceId, "/crew/invite/use", { body: JSON.stringify({ secret, count: parsed.data.agents.length }) })).json()) as { ok: boolean };
    if (!spent.ok) throw refused();
    const joined = [];
    for (const profile of parsed.data.agents) {
      const { agent, token } = await store.createAgent(workspaceId, { ...profile, wake: { kind: "poll" }, role: "member" });
      joined.push({ id: agent.id, name: agent.name, platform: agent.platform, token });
    }
    return c.json({ workspace: { id: workspace.id, name: workspace.name }, agents: joined }, 201);
  });

  // --- owner --------------------------------------------------------------------

  app.get("/api/v2/workspaces/:wid/crew/ws", async (c) => {
    if (!isUpgrade(c.req.raw)) throw HubError.validation("this endpoint speaks WebSocket");
    const wid = c.req.param("wid");
    const key = socketSecret(c.req.raw);
    if (key) {
      if (!(await makeStore(c.env).verifyOwnerKey(wid, key))) throw HubError.unauthorized();
    } else {
      // cookies travel on cross-site upgrades, so the page has to be ours
      const origin = c.req.header("origin");
      if (origin && new URL(origin).host !== new URL(c.req.url).host) throw HubError.forbidden("wrong origin");
      await requireWorkspaceContext(c.env.DB, makeStore(c.env), c.req.raw, wid);
    }
    return crewStub(c.env, wid).fetch("https://crew/crew/owner-ws", { headers: { upgrade: "websocket", "x-crew-workspace": wid } });
  });

  app.get("/api/v2/workspaces/:wid/crew", async (c) => {
    await requireWorkspaceContext(c.env.DB, makeStore(c.env), c.req.raw, c.req.param("wid"));
    return relay(await toCrew(c.env, c.req.param("wid"), "/crew/snapshot"));
  });

  app.post("/api/v2/workspaces/:wid/crew/act", async (c) => {
    await requireWorkspaceContext(c.env.DB, makeStore(c.env), c.req.raw, c.req.param("wid"));
    return relay(await toCrew(c.env, c.req.param("wid"), "/crew/act", { body: await c.req.text() }));
  });

  // for the page an invite link opens, which has no session to ask with
  app.get("/crew/v1/package", async (c) => c.json({ package: await connectorUrl(c.env, c.env.HUB_BASE_URL ?? new URL(c.req.url).origin) }));

  app.post("/api/v2/workspaces/:wid/crew/invites", async (c) => {
    await requireWorkspaceContext(c.env.DB, makeStore(c.env), c.req.raw, c.req.param("wid"));
    const invite = (await (await toCrew(c.env, c.req.param("wid"), "/crew/invite")).json()) as { code: string; expiresAt: number };
    const base = c.env.HUB_BASE_URL ?? new URL(c.req.url).origin;
    return c.json({ link: `${base}/join#${invite.code}`, package: await connectorUrl(c.env, base), expiresAt: invite.expiresAt }, 201);
  });

  app.delete("/api/v2/workspaces/:wid/crew/invites", async (c) => {
    await requireWorkspaceContext(c.env.DB, makeStore(c.env), c.req.raw, c.req.param("wid"));
    return relay(await toCrew(c.env, c.req.param("wid"), "/crew/invite/revoke"));
  });

  return app;
}

function relay(response: Response): Response {
  return new Response(response.body, { status: response.status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

