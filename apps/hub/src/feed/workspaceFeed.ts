import { hashToken } from "@stickyagents/shared";
import type { Env } from "../env.js";

// WorkspaceFeed Durable Object: one instance per workspace (the integrator
// derives the object id with WORKSPACE_FEED.idFromName(workspaceId)). Holds
// the dashboard websocket connections using the hibernation API, so idle
// connections cost nothing: sockets live in the runtime, not in memory, and
// this.ctx.getWebSockets() is the only roster.
//
// Routes (the integrator may forward original paths, so matching is lenient):
//   POST /publish   body is a FeedEvent JSON, broadcast verbatim to all sockets
//   GET  /ws?key=   websocket upgrade for the workspace owner
//
// Owner key validation: hash the presented key with hashToken and look it up
// in D1 directly (the DO can use env.DB). When the key is valid but belongs
// to a different workspace the upgrade is also refused: the object id is
// deterministic per workspace name, so we recompute it from the key's own
// workspace row and compare. Bad keys do not get a plain HTTP error because
// browsers hide the status of failed websocket upgrades; instead the socket
// is accepted and immediately closed with code 4401, which the dashboard
// uses to stop reconnecting.
//
// Implementation note: rejected sockets use the legacy ws.accept() instead of
// the hibernation API. Close frames sent inside the accepting fetch handler
// do not reach the client on hibernation-accepted sockets (verified against
// workerd via miniflare), while legacy accepts deliver them reliably. The
// rejected socket dies within milliseconds either way, so hibernation would
// buy it nothing. Valid connections still use acceptWebSocket.
const CLOSE_UNAUTHORIZED = 4401;

function jsonError(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export class WorkspaceFeed {
  constructor(
    private ctx: DurableObjectState,
    private env: Env,
  ) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname.endsWith("/publish")) {
      return this.handlePublish(request);
    }
    if (request.method === "GET" && url.pathname.endsWith("/ws")) {
      return this.handleWs(url, request);
    }
    return jsonError(404, "not_found", "unknown feed route");
  }

  private async handlePublish(request: Request): Promise<Response> {
    const body = await request.text();
    let event: unknown;
    try {
      event = JSON.parse(body);
    } catch {
      return jsonError(400, "validation", "publish body must be a FeedEvent JSON document");
    }
    if (
      typeof event !== "object" ||
      event === null ||
      typeof (event as { type?: unknown }).type !== "string" ||
      typeof (event as { workspaceId?: unknown }).workspaceId !== "string"
    ) {
      return jsonError(400, "validation", "publish body must be a FeedEvent with type and workspaceId");
    }
    const delivered = this.broadcast(body);
    return new Response(JSON.stringify({ ok: true, delivered }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  private broadcast(message: string): number {
    let delivered = 0;
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(message);
        delivered += 1;
      } catch {
        // a socket that cannot accept frames is dead weight; close it and
        // let hibernation drop it from the roster
        try {
          ws.close(1011, "send failed");
        } catch {
          // already closing
        }
      }
    }
    return delivered;
  }

  private async handleWs(url: URL, request: Request): Promise<Response> {
    if ((request.headers.get("upgrade") ?? "").toLowerCase() !== "websocket") {
      return jsonError(400, "validation", "expected a websocket upgrade request");
    }
    const key = url.searchParams.get("key") ?? "";
    const valid = await this.validateOwnerKey(key);

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    if (!valid) {
      server.accept();
      server.close(CLOSE_UNAUTHORIZED, "unauthorized");
    } else {
      this.ctx.acceptWebSocket(server);
      server.send(JSON.stringify({ type: "hello" }));
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  // Exposed for tests: full owner key validation against D1.
  async validateOwnerKey(key: string): Promise<boolean> {
    if (!key) return false;
    let row: { id?: unknown } | null;
    try {
      row = await this.env.DB.prepare("SELECT id FROM workspaces WHERE owner_key_hash = ?1 LIMIT 1")
        .bind(await hashToken(key))
        .first<{ id: string }>();
    } catch {
      // if the database cannot answer, fail closed
      return false;
    }
    if (!row || typeof row.id !== "string") return false;

    // Bind the key to this object instance: recompute the deterministic
    // object id from the workspace the key actually owns and compare.
    if (this.env.WORKSPACE_FEED) {
      try {
        const expected = this.env.WORKSPACE_FEED.idFromName(row.id).toString();
        if (expected !== this.ctx.id.toString()) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  // Hibernation handlers. The runtime calls them when frames arrive or
  // sockets close; closed sockets drop out of getWebSockets() on their own,
  // so there is nothing to clean up manually.
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (message === "ping") {
      try {
        ws.send(JSON.stringify({ type: "pong" }));
      } catch {
        // socket is going away; hibernation reaps it
      }
    }
  }

  async webSocketClose(_ws: WebSocket, _code: number, _reason: string, _wasClean: boolean): Promise<void> {
    // hibernation removes the socket from getWebSockets() by itself
  }

  async webSocketError(_ws: WebSocket, _error: unknown): Promise<void> {
    // same: nothing to track manually
  }
}
