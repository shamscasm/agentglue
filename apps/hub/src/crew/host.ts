import { hashToken, type Agent, type InboxNudgePayload } from "@agentglue/shared";
import { CREW_SUBPROTOCOL, type CrewAgentCommand, type CrewAgentFrame, type CrewOwnerAct, type CrewOwnerFrame } from "@agentglue/protocol";
import type { Env } from "../env.js";
import { CrewEngine, CrewError, type CrewProfile } from "./engine.js";

// Connects the crew engine to the outside world: agent and owner sockets,
// held requests for tool-only agents, wake-ups for agents on other platforms,
// and the invites that let new agents in. Lives inside the workspace's
// Durable Object, next to the older feed, and shares its owner sockets.
//
// Only the Worker can reach these routes, and it authenticates callers first
// (see crew/routes.ts). The x-crew-* headers it sets are therefore trusted.

const WAIT_MS = 50_000;
const INVITE_TTL_MS = 7 * 24 * 60 * 60_000;
const INVITE_USES = 50;

interface AgentAttachment {
  role: "crew";
  agentId: string;
  tokenHash: string;
}

interface OwnerAttachment {
  role: "owner";
  crew: true;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

export class CrewHost {
  readonly engine: CrewEngine;
  private waiters = new Map<string, () => void>();

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Env,
  ) {
    const sql = ctx.storage.sql;
    this.engine = new CrewEngine(
      {
        all: <T>(query: string, ...params: unknown[]) => sql.exec(query, ...(params as SqlStorageValue[])).toArray() as T[],
        run: (query, ...params) => void sql.exec(query, ...(params as SqlStorageValue[])).toArray(),
      },
      {
        now: () => Date.now(),
        isLive: (id) => this.agentSockets(id).length > 0,
        send: (id, frame) => this.agentSockets(id).forEach((ws) => trySend(ws, frame)),
        offerWaiter: (id) => {
          const wake = this.waiters.get(id);
          if (wake) wake();
          return !!wake;
        },
        wake: (id, summary) => this.ctx.waitUntil(this.wakeElsewhere(id, summary)),
        broadcast: (frame) => this.ownerSockets().forEach((ws) => trySend(ws, frame)),
        setAlarm: (at) => void this.ctx.storage.setAlarm(Math.max(at, Date.now() + 1)),
      },
    );
    // keepalives are answered by the runtime without waking this object
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'));
    sql.exec("CREATE TABLE IF NOT EXISTS crew_invites (hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, uses INTEGER NOT NULL)");
  }

  // Tags survive hibernation and let the runtime find sockets by name.
  // Sockets being closed stay listed briefly, so readiness is checked too.
  private agentSockets(id: string): WebSocket[] {
    return this.ctx.getWebSockets(`crew:${id}`).filter((ws) => ws.readyState === 1);
  }

  private ownerSockets(): WebSocket[] {
    return this.ctx.getWebSockets("crew-owner").filter((ws) => ws.readyState === 1);
  }

  async fetch(request: Request, path: string): Promise<Response> {
    const workspaceId = request.headers.get("x-crew-workspace") ?? "";
    try {
      switch (path) {
        case "/crew/agent-ws":
          return await this.attachAgent(request, workspaceId);
        case "/crew/owner-ws":
          return await this.attachOwner(request, workspaceId);
        case "/crew/act":
          await this.sync(workspaceId);
          return json({ ok: true, data: this.engine.ownerAct((await request.json()) as CrewOwnerAct) ?? null });
        case "/crew/snapshot":
          await this.sync(workspaceId);
          return json(this.engine.snapshot());
        case "/crew/tool": {
          const { agentId, name, args } = (await request.json()) as { agentId: string; name: string; args: unknown };
          await this.sync(workspaceId);
          if (name === "crew_wait") return json({ ok: true, data: await this.wait(agentId) });
          return json({ ok: true, data: this.engine.toolWithNews(agentId, name, args) });
        }
        case "/crew/sync":
          await this.sync(workspaceId);
          return json({ ok: true });
        case "/crew/invite": {
          const secret = [...crypto.getRandomValues(new Uint8Array(18))].map((b) => b.toString(16).padStart(2, "0")).join("");
          const expiresAt = Date.now() + INVITE_TTL_MS;
          this.ctx.storage.sql.exec("DELETE FROM crew_invites WHERE expires_at < ? OR uses <= 0", Date.now());
          this.ctx.storage.sql.exec("INSERT INTO crew_invites (hash, expires_at, uses) VALUES (?, ?, ?)", await hashToken(secret), expiresAt, INVITE_USES);
          return json({ code: `${workspaceId}.${secret}`, expiresAt });
        }
        case "/crew/invite/revoke":
          this.ctx.storage.sql.exec("DELETE FROM crew_invites");
          return json({ ok: true });
        case "/crew/invite/use": {
          // spend before creating anything: two joins cannot share the last use
          const { secret, count } = (await request.json()) as { secret: string; count: number };
          const spent = this.ctx.storage.sql
            .exec("UPDATE crew_invites SET uses = uses - ? WHERE hash = ? AND uses >= ? AND expires_at > ? RETURNING uses", count, await hashToken(secret), count, Date.now())
            .toArray();
          return json({ ok: spent.length === 1 });
        }
        case "/crew/destroy":
          for (const ws of this.ctx.getWebSockets()) ws.close(4401, "workspace deleted");
          await this.ctx.storage.deleteAlarm();
          await this.ctx.storage.deleteAll();
          return json({ ok: true });
        default:
          return json({ ok: false, error: "unknown crew route" }, 404);
      }
    } catch (err) {
      if (err instanceof CrewError) return json({ ok: false, error: err.message }, 409);
      throw err;
    }
  }

  // Bring the roster in line with the database, and cut the connection of any
  // agent that was removed, disconnected or given a new token.
  private async sync(workspaceId: string): Promise<void> {
    if (workspaceId) await this.ctx.storage.put("workspace", workspaceId);
    const wid = workspaceId || (await this.ctx.storage.get<string>("workspace")) || "";
    const rows =
      (
        await this.env.DB.prepare(
          `SELECT a.id, a.name, a.platform, a.role, a.description, a.skills_json, a.status, a.wake_json, a.token_hash,
             EXISTS (SELECT 1 FROM event_subscriptions s WHERE s.agent_id = a.id AND s.event_name = 'message.received') AS subscribed
           FROM agents a WHERE a.workspace_id = ? AND COALESCE(a.lifecycle, a.status) IN ('active', 'paused') ORDER BY a.created_at, a.rowid`,
        )
          .bind(wid)
          .all<{ id: string; name: string; platform: string; role: string; description: string; skills_json: string; status: string; wake_json: string; token_hash: string; subscribed: number }>()
      ).results ?? [];
    const workspace = await this.env.DB.prepare("SELECT paused, archived FROM workspaces WHERE id = ?").bind(wid).first<{ paused: number; archived: number }>();
    const closed = !workspace || workspace.paused === 1 || workspace.archived === 1;
    const hashes = new Map(rows.map((r) => [r.id, r.token_hash]));
    for (const ws of this.ctx.getWebSockets()) {
      const meta = ws.deserializeAttachment() as Partial<AgentAttachment> | null;
      if (meta?.role === "crew" && hashes.get(meta.agentId!) !== meta.tokenHash) ws.close(4401, "access revoked");
    }
    const profiles: CrewProfile[] = rows.map((row) => ({
      id: row.id,
      name: row.name,
      platform: row.platform,
      skills: JSON.parse(row.skills_json) as string[],
      bio: row.description,
      lead: row.role === "lead",
      wakeable: (JSON.parse(row.wake_json) as { kind: string }).kind !== "poll" || row.subscribed === 1,
      paused: closed || row.status !== "active",
    }));
    this.engine.syncMembers(profiles);
  }

  refresh(): Promise<void> {
    return this.sync("");
  }

  private async crewName(): Promise<string> {
    const row = await this.env.DB.prepare("SELECT name FROM workspaces WHERE id = ?").bind((await this.ctx.storage.get<string>("workspace")) ?? "").first<{ name: string }>();
    return row?.name ?? "the team";
  }

  // --- sockets ----------------------------------------------------------------

  private upgrade(attachment: AgentAttachment | OwnerAttachment, tag: string): { response: Response; server: WebSocket } {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    server.serializeAttachment(attachment);
    this.ctx.acceptWebSocket(server, [tag]);
    return { response: new Response(null, { status: 101, webSocket: client, headers: { "sec-websocket-protocol": CREW_SUBPROTOCOL } }), server };
  }

  private async attachAgent(request: Request, workspaceId: string): Promise<Response> {
    const agentId = request.headers.get("x-crew-agent") ?? "";
    const tokenHash = request.headers.get("x-crew-token-hash") ?? "";
    await this.sync(workspaceId);
    // one identity, one connection: the newest wins
    for (const old of this.agentSockets(agentId)) old.close(4409, "connected from somewhere else");
    return this.upgrade({ role: "crew", agentId, tokenHash }, `crew:${agentId}`).response;
  }

  private async attachOwner(_request: Request, workspaceId: string): Promise<Response> {
    await this.sync(workspaceId);
    const { response, server } = this.upgrade({ role: "owner", crew: true }, "crew-owner");
    trySend(server, this.engine.snapshot());
    return response;
  }

  async onMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const meta = ws.deserializeAttachment() as (Partial<AgentAttachment> & Partial<OwnerAttachment>) | null;
    const isAgent = (meta?.role as unknown) === "crew";
    if (typeof raw !== "string" || raw.length > 256_000) return;
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!frame || typeof frame !== "object") return;
    if (isAgent) {
      const id = meta!.agentId!;
      if (frame.type === "hello") this.engine.connected(id, await this.crewName(), typeof frame.running === "string" ? frame.running : null);
      else this.engine.command(id, frame as unknown as CrewAgentCommand);
      return;
    }
    if (frame.type === "ping") trySend(ws, { type: "pong" });
    if (frame.type === "act") {
      const id = String(frame.id ?? "");
      try {
        trySend(ws, { type: "crew.result", id, ok: true, data: this.engine.ownerAct(frame.act as CrewOwnerAct) ?? null });
      } catch (err) {
        if (!(err instanceof CrewError)) console.error("crew act failed", err);
        trySend(ws, { type: "crew.result", id, ok: false, error: err instanceof CrewError ? err.message : "that did not work" });
      }
    }
  }

  onClose(ws: WebSocket): void {
    const meta = ws.deserializeAttachment() as Partial<AgentAttachment> | null;
    if (meta?.role === "crew" && meta.agentId) this.engine.disconnected(meta.agentId);
  }

  alarm(): void {
    this.engine.alarm();
  }

  // --- agents without a socket --------------------------------------------------

  // The MCP equivalent of a push: the request is held open and answered the
  // instant there is a turn, so a tool-only agent reacts as fast as a live one.
  private async wait(agentId: string): Promise<unknown> {
    if (this.agentSockets(agentId).length) return { turn: false, prompt: "Your turns arrive by themselves. End this one; there is no need to wait." };
    if (this.engine.hasTurnFor(agentId)) return this.engine.catchUp(agentId);
    this.waiters.get(agentId)?.(); // an older call from the same agent gives way
    let timer: ReturnType<typeof setTimeout> | undefined;
    let release = () => {};
    const woken = await new Promise<boolean>((resolve) => {
      release = () => resolve(true);
      this.waiters.set(agentId, release);
      timer = setTimeout(() => resolve(false), WAIT_MS);
    });
    clearTimeout(timer);
    if (this.waiters.get(agentId) === release) this.waiters.delete(agentId);
    if (woken && this.engine.hasTurnFor(agentId)) return this.engine.catchUp(agentId);
    return { turn: false, prompt: "Nothing yet. Call crew_wait again to keep listening." };
  }

  // Reach an agent through its own platform, on the delivery machinery the hub
  // already has: outbox with retries for adapters, signed events for ChatGPT.
  private async wakeElsewhere(agentId: string, summary: string): Promise<void> {
    try {
      const { createD1Store } = await import("../store/d1Store.js");
      const { dispatchOne } = await import("../wake/index.js");
      const { createD1EventStore } = await import("../events/store.js");
      const { claimAndAttempt, fanOutEvent } = await import("../events/deliver.js");
      const store = createD1Store(this.env.DB);
      const agent: Agent | null = await store.getAgent(agentId);
      if (!agent || agent.status !== "active") return;
      if (agent.wake.kind !== "poll") {
        const payload: InboxNudgePayload = { reason: "crew", summary };
        const row = await store.enqueueWake({ workspaceId: agent.workspaceId, agentId, payload });
        await dispatchOne(store, this.env, row.id);
      }
      const events = createD1EventStore(this.env.DB);
      const deliveries = await fanOutEvent(events, [agentId], agent.workspaceId, "message.received", {
        thread_id: "crew",
        message_id: `crew_${Date.now()}`,
        from_agent: "crew",
        kind: "direct",
        preview: `${summary}. Call crew_catch_up now, act on it, then answer with crew_say.`,
      });
      for (const delivery of deliveries) await claimAndAttempt(events, delivery.id);
    } catch (err) {
      console.error("crew wake failed", err instanceof Error ? err.message : err);
    }
  }
}

function trySend(ws: WebSocket, frame: CrewAgentFrame | CrewOwnerFrame | { type: "pong" }): void {
  try {
    ws.send(JSON.stringify(frame));
  } catch {
    // the close handler deals with a dead socket
  }
}
