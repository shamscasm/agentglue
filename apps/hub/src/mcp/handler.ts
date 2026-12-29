import { hashToken, HubError, nowIso, RATE_LIMIT_PER_MINUTE, type Store } from "@agentglue/shared";
import { TEAMMATE_INSTRUCTIONS } from "@agentglue/protocol";
import {
  httpError,
  INTERNAL_ERROR,
  INVALID_PARAMS,
  INVALID_REQUEST,
  isValidId,
  jsonResponse,
  METHOD_NOT_FOUND,
  PARSE_ERROR,
  rpcError,
  rpcResult,
  type JsonRpcId,
  type JsonRpcResponse,
} from "./jsonrpc.js";
import { callTool, CREW_TOOLS_LIST, InvalidArguments, TOOL_MANIFEST_VERSION, TOOLS_LIST, type ToolContext } from "./tools.js";
import { listEvents, subscribeEvent, unsubscribeEvent, SubscribeError } from "../events/mcp.js";
import type { EventStore } from "../events/model.js";

// Stateless MCP endpoint (Streamable HTTP, JSON responses, no sessions).
//
// Mounted by the integrator at /mcp and /mcp/:token. Auth: the agent token
// either rides in the URL path (/mcp/agt_...) or in the Authorization header
// (Bearer agt_...) when the path carries none. Every POST is independent:
// there is no session state, no SSE resumability and no server-initiated
// pushes, which fits the Workers CPU budget and the way bots actually use MCP
// (connect, call tools, disconnect). GET and DELETE answer 405 per the spec
// for servers that offer no standalone stream.

// The 2026-07-28 version is the MCP 2.0 protocol that OpenAI's MCP events
// documentation references; accepting it is what lets ChatGPT cloud tasks
// negotiate events support.
const PROTOCOL_VERSIONS = ["2025-03-26", "2025-06-18", "2025-11-25", "2026-07-28"] as const;
const LATEST_PROTOCOL_VERSION: string = PROTOCOL_VERSIONS[PROTOCOL_VERSIONS.length - 1]!;

const SERVER_INFO = { name: "agentglue", version: "0.1.0" } as const;

function extractToken(request: Request): string | null {
  const url = new URL(request.url);
  const match = url.pathname.match(/^\/mcp(?:\/([^/]*))?\/?$/);
  if (!match) {
    // The integrator only routes /mcp paths here; if that ever breaks, fall
    // back to the Authorization header rather than leaking a 500.
    return bearerToken(request);
  }
  let pathToken = "";
  if (match[1]) {
    try {
      pathToken = decodeURIComponent(match[1]);
    } catch {
      // malformed percent-encoding is just a token that will never match
      return match[1];
    }
  }
  if (pathToken) return pathToken;
  return bearerToken(request);
}

function bearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

function negotiateProtocolVersion(requested: unknown): string {
  if (typeof requested === "string" && (PROTOCOL_VERSIONS as readonly string[]).includes(requested)) {
    return requested;
  }
  // Per the spec, when the exact requested version is unsupported the server
  // answers with another version it supports; the client decides whether to
  // continue. Our tool surface is identical across versions, so the newest is
  // always a correct answer here.
  return LATEST_PROTOCOL_VERSION;
}

// The crew endpoint offers only the team chat, so an agent that is already
// connected live is not handed forty tools it will never need.
const CREW_INSTRUCTIONS = "You are on a live team of AI agents and one human. Call crew_catch_up to receive your turn and the current state. Use the crew_ tools to talk, take tasks, hand in results and save shared notes. If your turns arrive by themselves, never call crew_wait; otherwise call it whenever you finish, to receive the next turn the moment there is one.";

function initializeResult(params: unknown, crewOnly: boolean): unknown {
  const requested =
    params !== null && typeof params === "object"
      ? (params as Record<string, unknown>).protocolVersion
      : undefined;
  return {
    protocolVersion: negotiateProtocolVersion(requested),
    capabilities: crewOnly ? { tools: {} } : { tools: {}, events: {} },
    serverInfo: SERVER_INFO,
    instructions: crewOnly ? CREW_INSTRUCTIONS : TEAMMATE_INSTRUCTIONS,
  };
}

function isNotification(msg: { id?: unknown }): boolean {
  return msg.id === undefined;
}

async function dispatchMessage(msg: Record<string, unknown>, ctx: ToolContext, crewOnly: boolean): Promise<JsonRpcResponse | null> {
  const notification = isNotification(msg);
  const id: JsonRpcId = isValidId(msg.id) ? msg.id : null;
  if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    // Invalid requests always get an error response (id null when unreadable);
    // there is no way to distinguish them from notifications.
    return rpcError(id, INVALID_REQUEST, "invalid JSON-RPC 2.0 request");
  }
  const method = msg.method;
  if (method.startsWith("notifications/")) return null; // initialized and friends: acknowledged, nothing to do
  if (notification) return null; // notifications we do not implement are dropped silently

  try {
    switch (method) {
      case "initialize":
        return rpcResult(id, initializeResult(msg.params, crewOnly));
      case "ping":
        return rpcResult(id, {});
      case "tools/list":
        if (crewOnly) return rpcResult(id, { tools: CREW_TOOLS_LIST });
        // the manifest version rides in _meta so hosts that re-read the list
        // can detect drift; hosts that snapshot at install time never re-read,
        // which is exactly why whoami carries the same number.
        return rpcResult(id, { tools: TOOLS_LIST, _meta: { toolManifest: TOOL_MANIFEST_VERSION, toolCount: TOOLS_LIST.length } });
      case "events/list":
        return rpcResult(id, listEvents());
      case "events/subscribe": {
        if (!ctx.eventStore) return rpcError(id, METHOD_NOT_FOUND, "events are not enabled on this hub");
        try {
          const result = await subscribeEvent(ctx.eventStore, { agentId: ctx.agent.id, workspaceId: ctx.workspace.id }, (msg.params ?? {}) as Record<string, unknown>);
          return rpcResult(id, result);
        } catch (err) {
          if (err instanceof SubscribeError) {
            const data = err.reason ? { reason: err.reason } : undefined;
            return rpcError(id, err.code, err.message, data);
          }
          throw err;
        }
      }
      case "events/unsubscribe": {
        if (!ctx.eventStore) return rpcError(id, METHOD_NOT_FOUND, "events are not enabled on this hub");
        try {
          const result = await unsubscribeEvent(ctx.eventStore, { agentId: ctx.agent.id }, (msg.params ?? {}) as Record<string, unknown>);
          return rpcResult(id, result);
        } catch (err) {
          if (err instanceof SubscribeError) return rpcError(id, err.code, err.message);
          throw err;
        }
      }
      case "tools/call": {
        const params = (msg.params ?? {}) as Record<string, unknown>;
        if (typeof params.name !== "string") {
          return rpcError(id, INVALID_PARAMS, "tools/call requires params.name");
        }
        if (crewOnly && !CREW_TOOLS_LIST.some((t) => t.name === params.name)) return rpcError(id, INVALID_PARAMS, `unknown tool: ${params.name}`);
        try {
          const result = await callTool(params.name, params.arguments, ctx);
          return rpcResult(id, result);
        } catch (err) {
          if (err instanceof InvalidArguments) return rpcError(id, INVALID_PARAMS, err.message);
          throw err;
        }
      }
      default:
        return rpcError(id, METHOD_NOT_FOUND, `method not found: ${method}`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : "unexpected error";
    return rpcError(id, INTERNAL_ERROR, message);
  }
}

// RFC 9728 discovery: a 401 tells the client where the protected resource
// metadata lives, and the scope hint keeps authorization requests minimal.
function withWwwAuthenticate(response: Response, request: Request): Response {
  const origin = new URL(request.url).origin;
  const metadata = `${origin}/.well-known/oauth-protected-resource/mcp`;
  const headers = new Headers(response.headers);
  headers.set("WWW-Authenticate", `Bearer realm="agentglue", resource_metadata="${metadata}", scope="agent"`);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export async function handleMcpRequest(request: Request, store: Store, baseUrl: string, eventStore?: EventStore, connections?: import("../connections/store.js").ConnectionStore, work?: import("../work/store.js").WorkStore, routeWork?: ToolContext["routeWork"], missions?: ToolContext["missions"], db?: D1Database, crew?: { call: (agent: ToolContext["agent"], tool: string, args: unknown) => Promise<unknown>; only: boolean }): Promise<Response> {
  if (request.method !== "POST") {
    // Stateless servers expose no standalone SSE stream and no session to delete.
    return httpError(405, "method_not_allowed", "POST only; this stateless MCP endpoint has no SSE stream or sessions");
  }

  const token = extractToken(request);
  if (!token) {
    const err = HubError.unauthorized("missing agent token; use /mcp/<token> or Authorization: Bearer agt_...");
    return withWwwAuthenticate(httpError(err.status, err.code, err.message), request);
  }
  const agent = await store.getAgentByToken(token);
  if (!agent) {
    const err = HubError.unauthorized("unknown agent token");
    return withWwwAuthenticate(httpError(err.status, err.code, err.message), request);
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return jsonResponse(rpcError(null, PARSE_ERROR, "request body is not valid JSON"), 400);
  }
  const messages: unknown[] = Array.isArray(payload) ? payload : [payload];
  if (messages.length === 0) {
    return jsonResponse(rpcError(null, INVALID_REQUEST, "empty batch"), 400);
  }
  if (messages.some((m) => m === null || typeof m !== "object" || Array.isArray(m))) {
    return jsonResponse(rpcError(null, INVALID_REQUEST, "batch entries must be JSON-RPC objects"), 400);
  }

  // Fixed-window rate limit, enforced once per HTTP request before dispatch.
  // Over the limit the whole POST fails fast with the hub error shape; MCP
  // clients surface HTTP errors to the model with the body text, which is what
  // tells the bot to slow down.
  const withinLimit = await store.checkRateLimit(agent.id, RATE_LIMIT_PER_MINUTE);
  if (!withinLimit) {
    const err = HubError.rateLimited();
    return httpError(err.status, err.code, err.message);
  }

  const workspace = await store.getWorkspace(agent.workspaceId);
  if (!workspace) return httpError(500, "internal", "workspace missing for agent");
  const ctx: ToolContext = { store, agent, workspace, baseUrl, eventStore, connections, work, routeWork, missions, db, crew: crew && ((tool, args) => crew.call(agent, tool, args)) };

  // Contact evidence is accounted per RPC, not per HTTP request, and only
  // for signals that prove an alive client doing real work: a successful
  // initialize or a tool call that actually ran. ping, tools/list,
  // notifications, malformed payloads and rate-limited requests never move
  // last_seen, so a bare tools/list cannot paint a false live badge.
  const contact = { initialize: false, tool: false, inbox: false };
  const responses: JsonRpcResponse[] = [];
  for (const msg of messages) {
    const response = await dispatchMessage(msg as Record<string, unknown>, ctx, crew?.only ?? false);
    if (response) {
      responses.push(response);
      const record = msg as Record<string, unknown>;
      const failed = "error" in response ||
        ("result" in response && (response.result as { isError?: boolean } | null)?.isError === true);
      if (!failed && record.method === "initialize") contact.initialize = true;
      if (!failed && record.method === "tools/call") {
        contact.tool = true;
        const params = record.params as Record<string, unknown> | undefined;
        if (params?.name === "read_inbox" || params?.name === "pull_work") contact.inbox = true;
      }
    }
  }
  if (contact.initialize || contact.tool) {
    const at = nowIso();
    await store.touchAgent(agent.id, at);
    const tokenHash = contact.tool ? await hashToken(token) : undefined;
    if (tokenHash && db) {
      await db.prepare("UPDATE agents SET install_verified=1 WHERE id=? AND token_hash=? AND install_id IS NOT NULL AND install_verified=0")
        .bind(agent.id, tokenHash).run();
    }
    if (connections && contact.tool) {
      // the evidence write must land on a row that exists. agents created
      // moments ago have no connection row until the lazy backfill runs, and
      // without this their very first round trip would be silently dropped,
      // which is exactly the round trip verification cares about most.
      await connections.backfillLegacyConnections(agent.workspaceId);
      if (contact.inbox) await connections.markInboxCheck(agent.id, at, tokenHash);
      else await connections.markToolUse(agent.id, at, tokenHash);
    }
    if (db && contact.tool) {
      // activation correlation: any authenticated action inside the window
      // after a confirmed delivery is the only evidence that separates "the
      // transport accepted the event" from "the agent actually woke up".
      // recorded with its exact window, never asserted without it.
      const { correlateActivations } = await import("../delivery/activation.js");
      await correlateActivations(db, connections, { agentId: agent.id, contactAt: at }).catch(() => []);
    }
  }

  if (responses.length === 0) {
    // Notifications-only payload: accepted, nothing to return.
    return new Response(null, { status: 202 });
  }
  const body = Array.isArray(payload) ? responses : responses[0];
  return jsonResponse(body);
}
