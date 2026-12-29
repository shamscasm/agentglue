import { hashToken } from "@agentglue/shared";
import { hashTicket } from "../delivery/agentSocket.js";
import { CrewHost } from "../crew/host.js";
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
//   /crew/*         the live team: see crew/host.ts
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

  // Created on first use: a workspace that never opens its team chat never
  // allocates storage for one.
  private crewHost: CrewHost | null = null;
  private destroyed = false;
  private crew(): CrewHost {
    this.crewHost ??= new CrewHost(this.ctx, this.env);
    return this.crewHost;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/crew/")) {
      if (this.destroyed) return jsonError(404, "not_found", "this workspace was deleted");
      const response = await this.crew().fetch(request, url.pathname);
      if (url.pathname === "/crew/destroy") {
        this.destroyed = true;
        this.crewHost = null;
      }
      return response;
    }
    if (request.method === "POST" && url.pathname.endsWith("/publish")) {
      return this.handlePublish(request);
    }
    if (request.method === "GET" && url.pathname.endsWith("/ws")) {
      return this.handleWs(url, request);
    }
    if (request.method === "GET" && url.pathname.endsWith("/agent-ws")) {
      return this.handleAgentWs(url, request);
    }
    if (request.method === "POST" && url.pathname.endsWith("/agent-hint")) {
      return this.handleAgentHint(request);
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
    // an agent was added, paused or renamed somewhere else in the hub
    if (this.crewHost && (event as { type: string }).type.startsWith("agent")) this.ctx.waitUntil(this.crewHost.refresh());
    return new Response(JSON.stringify({ ok: true, delivered }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  // Every socket is tagged at upgrade time. Owner feed events carry
  // workspace-wide state, so they are owner-only: agent and future bridge
  // sockets must never observe them (tenant and role isolation). A socket
  // with no attachment is an owner socket from before tagging shipped, so it
  // is treated as owner; agent sockets always carry their tag.
  private socketRole(ws: WebSocket): string {
    try {
      const meta = ws.deserializeAttachment() as { role?: string } | null;
      return typeof meta?.role === "string" ? meta.role : "owner";
    } catch {
      return "owner";
    }
  }

  private broadcast(message: string): number {
    let delivered = 0;
    for (const ws of this.ctx.getWebSockets()) {
      if (this.socketRole(ws) !== "owner") continue;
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

  // Agent channel sockets carry a serialized attachment describing which
  // connection they serve. Attachments survive hibernation, so this is the
  // only state the object needs for targeted delivery.
  private agentConnection(ws: WebSocket): string | null {
    try {
      const meta = ws.deserializeAttachment() as { role?: string; connectionId?: string } | null;
      if (meta && meta.role === "agent" && typeof meta.connectionId === "string") return meta.connectionId;
      return null;
    } catch {
      return null;
    }
  }

  private async handleAgentHint(request: Request): Promise<Response> {
    let body: { connectionId?: unknown; frame?: unknown };
    try {
      body = (await request.json()) as { connectionId?: unknown; frame?: unknown };
    } catch {
      return jsonError(400, "validation", "hint body must be JSON");
    }
    if (typeof body.connectionId !== "string" || typeof body.frame !== "string") {
      return jsonError(400, "validation", "hint requires connectionId and frame");
    }
    let delivered = 0;
    for (const ws of this.ctx.getWebSockets()) {
      if (this.agentConnection(ws) !== body.connectionId) continue;
      try {
        ws.send(body.frame);
        delivered += 1;
      } catch {
        try {
          ws.close(1011, "send failed");
        } catch {
          // already closing
        }
      }
    }
    return new Response(JSON.stringify({ ok: true, delivered }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  // Agent socket upgrade. The ticket is single-use and 30-second lived,
  // bound to one workspace and one connection generation. Consumption is
  // atomic: a replayed or stale ticket never attaches.
  private async handleAgentWs(url: URL, request: Request): Promise<Response> {
    if ((request.headers.get("upgrade") ?? "").toLowerCase() !== "websocket") {
      return jsonError(400, "validation", "expected a websocket upgrade request");
    }
    const ticket = url.searchParams.get("ticket") ?? "";
    const binding = await this.consumeAgentTicket(ticket);

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    if (!binding) {
      server.accept();
      server.close(CLOSE_UNAUTHORIZED, "unauthorized");
    } else {
      server.serializeAttachment({ role: "agent", connectionId: binding.connectionId, agentId: binding.agentId, workspaceId: binding.workspaceId });
      this.ctx.acceptWebSocket(server);
      server.send(JSON.stringify({ type: "hello", role: "agent", connectionId: binding.connectionId }));
      // resume: everything addressed to this agent (or broadcast, or in its
      // rooms) since the cursor it last acknowledged, in order. a disconnect
      // never silently loses work because the log, not the socket, is the
      // source of truth and replay is always possible.
      this.ctx.waitUntil(this.replayMissed(server, binding.agentId, binding.workspaceId));
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  private async consumeAgentTicket(ticket: string): Promise<{ connectionId: string; agentId: string; workspaceId: string } | null> {
    if (!ticket) return null;
    try {
      const hash = hashTicket(ticket);
      const now = new Date().toISOString();
      const consumed = await this.env.DB.prepare("UPDATE ws_tickets SET consumed_at = ? WHERE hash = ? AND consumed_at IS NULL AND expires_at > ?")
        .bind(now, hash, now)
        .run();
      if (consumed.meta.changes !== 1) return null;
      const row = await this.env.DB.prepare("SELECT workspace_id, session_ref FROM ws_tickets WHERE hash = ?").bind(hash).first<{ workspace_id: string; session_ref: string }>();
      if (!row) return null;
      // the ticket must belong to this object's workspace
      if (this.env.WORKSPACE_FEED) {
        try {
          const expected = this.env.WORKSPACE_FEED.idFromName(row.workspace_id).toString();
          if (expected !== this.ctx.id.toString()) return null;
        } catch {
          return null;
        }
      }
      // session_ref shape: agent:<id>:conn:<id>:gen:<n>
      const match = /^agent:([^:]+):conn:([^:]+):gen:(\d+)$/.exec(row.session_ref);
      if (!match) return null;
      // reject stale generations: the connection must still be at the
      // generation the ticket was issued for
      const conn = await this.env.DB.prepare("SELECT generation, state FROM connections WHERE id = ?").bind(match[2]).first<{ generation: number; state: string }>();
      if (!conn || conn.state === "revoked" || conn.generation !== Number(match[3])) return null;
      return { agentId: match[1]!, connectionId: match[2]!, workspaceId: row.workspace_id };
    } catch {
      return null;
    }
  }

  // Resume replay: workspace broadcasts, directly addressed events and
  // room-scoped events for rooms the agent participates in, after its
  // acknowledged cursor. Frames are the envelope itself: the client never
  // has to poll to discover what happened while it was gone.
  private async replayMissed(server: WebSocket, agentId: string, workspaceId: string): Promise<void> {
    try {
      const cursor = await this.env.DB.prepare("SELECT last_seq FROM event_cursors WHERE workspace_id = ? AND cursor_owner = ?")
        .bind(workspaceId, `agent:${agentId}`)
        .first<{ last_seq: number }>();
      const rows = await this.env.DB.prepare(
        `SELECT el.event_id, el.seq, el.event_type, el.room_id, el.object_id, el.object_version, el.priority, el.payload_json, el.actor_kind, el.actor_id, el.created_at
         FROM event_log el
         WHERE el.workspace_id = ? AND el.seq > ?
           AND (el.expires_at IS NULL OR el.expires_at > ?)
           AND (
             el.recipient_ids_json LIKE ?
             OR (el.recipient_ids_json IS NULL AND el.permission_scope = 'workspace')
             OR (el.permission_scope = 'room' AND el.room_id IN (SELECT room_id FROM room_participants WHERE participant_kind = 'agent' AND participant_id = ?))
           )
         ORDER BY el.seq ASC LIMIT 200`,
      )
        .bind(workspaceId, cursor?.last_seq ?? 0, new Date().toISOString(), `%"${agentId}"%`, agentId)
        .all<Record<string, unknown>>();
      for (const row of rows.results ?? []) {
        try {
          server.send(JSON.stringify({
            v: 2,
            type: "event",
            eventId: row.event_id,
            seq: row.seq,
            eventType: row.event_type,
            roomId: row.room_id,
            objectId: row.object_id,
            objectVersion: row.object_version,
            priority: row.priority,
            actorKind: row.actor_kind,
            actorId: row.actor_id,
            payload: JSON.parse((row.payload_json as string) ?? "{}"),
            at: row.created_at,
          }));
        } catch {
          return; // the socket died mid-replay; the next connect replays again
        }
      }
    } catch {
      // replay is best effort at attach time: pull_work remains the fallback
    }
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
      server.serializeAttachment({ role: "owner" });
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
      return;
    }
    if (!this.destroyed && this.isCrewSocket(ws)) {
      await this.crew().onMessage(ws, message);
      return;
    }
    if (typeof message !== "string") return;
    let frame: { type?: unknown; itemId?: unknown };
    try {
      frame = JSON.parse(message) as { type?: unknown; itemId?: unknown };
    } catch {
      return;
    }
    // cursor acknowledgement: the agent says it has processed every event up
    // to this sequence. monotonic in the database, so stale or duplicated
    // acks can never rewind what was already acknowledged.
    if (frame.type === "ack" && typeof (frame as { seq?: unknown }).seq === "number") {
      try {
        const meta = ws.deserializeAttachment() as { role?: string; agentId?: string; workspaceId?: string } | null;
        if (!meta || meta.role !== "agent" || !meta.agentId || !meta.workspaceId) return;
        const seq = Math.floor((frame as { seq: number }).seq);
        if (!Number.isFinite(seq)) return;
        const now = new Date().toISOString();
        await this.env.DB.prepare(
          `INSERT INTO event_cursors (workspace_id, cursor_owner, last_seq, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (workspace_id, cursor_owner) DO UPDATE SET last_seq = MAX(last_seq, excluded.last_seq), updated_at = excluded.updated_at`,
        )
          .bind(meta.workspaceId, `agent:${meta.agentId}`, seq, now)
          .run();
      } catch {
        // a failed ack write means the next connect replays the event again,
        // which is exactly what at-least-once means; never throw here.
      }
      return;
    }
    if (frame.type !== "hint.received" || typeof frame.itemId !== "string") return;
    const connectionId = this.agentConnection(ws);
    if (!connectionId) return;
    // Socket-level receipt: evidence that the hint frame arrived at a live
    // client. This is transport receipt only; it never marks pickup, since
    // pickup requires an authenticated pull or claim through MCP.
    try {
      const conn = await this.env.DB.prepare("SELECT workspace_id FROM connections WHERE id = ?").bind(connectionId).first<{ workspace_id: string }>();
      if (!conn) return;
      const item = await this.env.DB.prepare("SELECT id FROM work_items WHERE id = ? AND workspace_id = ?").bind(frame.itemId, conn.workspace_id).first();
      if (!item) return;
      await this.env.DB.prepare("INSERT OR IGNORE INTO receipts (item_id, connection_id, phase, at, proof_ref) VALUES (?, ?, ?, ?, NULL)")
        .bind(frame.itemId, connectionId, "hint", new Date().toISOString())
        .run();
      ws.send(JSON.stringify({ type: "hint.recorded", itemId: frame.itemId }));
    } catch {
      // receipt recording is best-effort; the work item itself is durable
    }
  }

  async webSocketClose(ws: WebSocket, _code: number, _reason: string, _wasClean: boolean): Promise<void> {
    // hibernation removes the socket from getWebSockets() by itself; only the
    // crew cares that somebody left
    if (!this.destroyed && this.isCrewSocket(ws)) this.crew().onClose(ws);
  }

  async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    if (!this.destroyed && this.isCrewSocket(ws)) this.crew().onClose(ws);
  }

  async alarm(): Promise<void> {
    if (!this.destroyed) this.crew().alarm();
  }

  private isCrewSocket(ws: WebSocket): boolean {
    try {
      const meta = ws.deserializeAttachment() as { role?: string; crew?: boolean } | null;
      return meta?.role === "crew" || meta?.crew === true;
    } catch {
      return false;
    }
  }
}
