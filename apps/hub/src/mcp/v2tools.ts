// v2 MCP tools. The v1 tools in packages/shared stay frozen and contractual;
// these additions live in the hub and are merged into the same tools/list
// and dispatch. Grant restrictions per scope land with ticket 04.

import { z } from "zod";
import { HubError } from "@agentglue/shared";
import type { ToolContext } from "./tools.js";
import { advanceProbe, projectProbe } from "../connections/probes.js";
import { TEAMMATE_INSTRUCTIONS_VERSION } from "@agentglue/protocol";
import { TOOL_MANIFEST_VERSION, TOOLS_LIST as MANIFEST_LIST } from "./tools.js";
import type { ConnectionStore } from "../connections/store.js";

type Args = Record<string, unknown>;

export interface V2ToolContext extends ToolContext {
  connections?: ConnectionStore;
}

const connectionStatusShape = z.object({}).strict();

const testHandoffShape = z
  .object({
    probeId: z.string().min(1),
    phase: z.enum(["start", "sent", "echo", "confirm"]),
    marker: z.string().min(1).optional(),
  })
  .strict();

const pullWorkShape = z
  .object({
    cursor: z.string().min(1).optional(),
    limit: z.number().int().min(1).max(25).default(25).optional(),
  })
  .strict();

const ackWorkShape = z
  .object({
    itemId: z.string().min(1),
    phase: z.enum(["fetched", "accepted", "picked_up"]),
    operationId: z.string().min(1).max(128).optional(),
  })
  .strict();

const confirmPairingShape = z
  .object({
    code: z.string().min(4).max(32).optional(),
    challengeId: z.string().min(1).optional(),
    echo: z.string().min(1).optional(),
  })
  .strict();

export const V2_TOOLS = [
  {
    name: "confirm_pairing",
    description:
      "Confirm a pairing invitation from your team. First call with the displayed code to receive a server challenge, then call again with the challenge id and its echo to prove two authenticated round trips. The code alone never grants access.",
    schema: confirmPairingShape,
  },
  {
    name: "connection_status",
    description:
      "Show your connection identity, setup state, granted scopes, supported receive modes, evidence and repair guidance. Call this when you are unsure how work reaches you.",
    schema: connectionStatusShape,
  },
  {
    name: "test_handoff",
    description:
      "Advance a diagnostic handoff probe. The only permitted payload is the echo of the probe marker. Phases: start (initiator obtains the marker), sent (initiator reports dispatch), echo (target echoes the marker), confirm (initiator confirms retrieval).",
    schema: testHandoffShape,
  },
  {
    name: "pull_work",
    description:
      "List your outstanding work: assignments, messages, questions, test requests and returned results. Pulling never consumes anything, so you can restart and pull again. Claim a task before starting it, then report with the task tools.",
    schema: pullWorkShape,
  },
  {
    name: "ack_work",
    description:
      "Record evidence that you fetched or accepted a work item, or picked it up for execution. Acknowledging never removes the item and never completes the task.",
    schema: ackWorkShape,
  },
  {
    name: "get_execution_budget",
    description: "Read the workspace's execution budgets and your current usage against them: delegation depth ceiling, concurrent task ceiling, room write throttle, hop limit. Knowing the ceilings is how you plan work that fits instead of hitting walls.",
    schema: z.object({}).strict(),
  },
  {
    name: "acknowledge_delivery",
    description:
      "Echo a delivery test challenge you received through a pushed delivery.test frame. This is the only correct use of a challenge value: never request one, never invent one. A correct echo proves your delivery transport works unattended and upgrades your connection's verified delivery mode.",
    schema: z.object({ challenge: z.string().min(8).max(64) }).strict(),
  },
  {
    name: "get_events",
    description:
      "Read the workspace's durable event log incrementally. Pass afterSeq with the last sequence you processed to receive only newer events, in order. You see broadcasts, events addressed to you, and everything in rooms you participate in; other rooms are invisible. Use this to catch up after a disconnect instead of re-pulling every surface.",
    schema: z
      .object({
        afterSeq: z.number().int().min(0).optional(),
        roomId: z.string().min(1).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      })
      .strict(),
  },
] as const;

async function resolveConnectionForAgent(ctx: V2ToolContext) {
  if (!ctx.connections) return null;
  const rows = await ctx.connections.listByAgent(ctx.agent.id);
  return rows.find((r) => r.state !== "revoked") ?? rows[0] ?? null;
}

export const v2Handlers: Record<string, (args: Args, ctx: V2ToolContext) => Promise<unknown>> = {
  async confirm_pairing(args, ctx) {
    if (!ctx.connections) throw HubError.validation("pairing is not enabled on this hub");
    const code = args.code as string | undefined;
    const challengeId = args.challengeId as string | undefined;
    const echo = args.echo as string | undefined;

    if (code && !challengeId) {
      const begun = await ctx.connections.beginPairing({ workspaceId: ctx.workspace.id, agentId: ctx.agent.id, code });
      if (!begun.ok) throw HubError.validation(begun.error);
      return {
        phase: "challenged",
        challengeId: begun.challengeId,
        echo: begun.echo,
        expiresAt: begun.expiresAt,
        instruction: "call confirm_pairing again with this challengeId and echo to finish verification",
      };
    }
    if (challengeId && echo) {
      const finished = await ctx.connections.finishPairing({ workspaceId: ctx.workspace.id, agentId: ctx.agent.id, challengeId, echo });
      if (!finished.ok) throw HubError.validation(finished.error);
      await ctx.connections.activateConnectionForAgent(ctx.agent.id, finished.surface);
      return {
        phase: "verified",
        intentId: finished.intentId,
        surface: finished.surface,
        agent: { id: ctx.agent.id, name: ctx.agent.name },
        workspace: { id: ctx.workspace.id, name: ctx.workspace.name },
        note: "pairing verified. Work as a teammate: check pull_work whenever you are active, claim what fits you, and act on waiting work without being asked again.",
      };
    }
    throw HubError.validation("pass either code (step one) or challengeId plus echo (step two)");
  },

  async connection_status(_args, ctx) {
    const connection = await resolveConnectionForAgent(ctx);
    // the delivery chain, counted from durable records. every stage means
    // exactly what it says: stored is work waiting, delivered is transport
    // success, activated is the agent observed acting inside the correlation
    // window afterwards, acknowledged is the agent's own receipts, completed
    // is finished work. nothing here is aspirational.
    let deliveryChain: Record<string, number> | null = null;
    if (ctx.db) {
      const count = async (sql: string, ...params: unknown[]) =>
        ((await ctx.db!.prepare(sql).bind(...params).first<{ n: number }>())?.n ?? 0);
      const outstanding = await count("SELECT COUNT(*) AS n FROM work_items WHERE recipient_id = ? AND state = 'outstanding'", ctx.agent.id);
      const delivered = await count(
        "SELECT COUNT(*) AS n FROM delivery_jobs dj JOIN connections c ON c.id = dj.connection_id WHERE c.agent_id = ? AND dj.state = 'delivered'",
        ctx.agent.id,
      );
      const activated = await count(
        "SELECT COUNT(*) AS n FROM delivery_jobs dj JOIN connections c ON c.id = dj.connection_id WHERE c.agent_id = ? AND dj.activated_at IS NOT NULL",
        ctx.agent.id,
      );
      const webhookActivated = await count(
        "SELECT COUNT(*) AS n FROM event_deliveries ed JOIN event_subscriptions es ON es.id = ed.subscription_id WHERE es.agent_id = ? AND ed.activated_at IS NOT NULL",
        ctx.agent.id,
      );
      const acknowledged = await count(
        "SELECT COUNT(*) AS n FROM receipts r JOIN connections c ON c.id = r.connection_id WHERE c.agent_id = ?",
        ctx.agent.id,
      );
      const completed = await count("SELECT COUNT(*) AS n FROM work_items WHERE recipient_id = ? AND state = 'done'", ctx.agent.id);
      deliveryChain = { outstanding, delivered, activated: activated + webhookActivated, acknowledged, completed };
    }
    // The state ladder, computed only from recorded evidence. Each rung means
    // exactly what it says and nothing more:
    //   authenticated: credentials exist and work. This very call proves it,
    //     because the hub authenticated the bearer token before dispatching.
    //   paired: the pairing handshake completed. Agents provisioned through
    //     oauth or the owner dashboard never pair; their verified rung comes
    //     from observed round trips instead, which is stronger evidence.
    //   verified: a real authenticated round trip has been recorded. This
    //     call is itself one, so any agent able to ask is verified.
    //   manuallyReachable: inbox reads observed, meaning the agent picks up
    //     work when its human or runtime asks it to.
    //   automaticallyReachable: a delivery route proved unattended pickup.
    //     Nothing else qualifies, however convenient the claim would be.
    const paired = Boolean(connection?.verified_at);
    const manuallyReachable = Boolean(connection?.last_inbox_at);
    const automaticallyReachable = Boolean(connection?.verified_mode && connection.verified_mode !== "on_request");
    return {
      agent: { id: ctx.agent.id, name: ctx.agent.name, platform: ctx.agent.platform },
      workspace: { id: ctx.workspace.id, name: ctx.workspace.name, mode: ctx.workspace.mode },
      states: {
        authenticated: true,
        paired,
        verified: true,
        manuallyReachable,
        automaticallyReachable,
      },
      instructionsVersion: TEAMMATE_INSTRUCTIONS_VERSION,
      server: {
        toolCount: MANIFEST_LIST.length,
        toolManifest: TOOL_MANIFEST_VERSION,
      },
      toolsetNote:
        "If the host application shows fewer tools than toolCount, its snapshot is stale: hosts discover tools when the connector is created and most never re-read them. Remove the connector or plugin there, add it again with the same URL, and the full set appears. No credential change is needed.",
      connection: connection
        ? {
            id: connection.id,
            surface: connection.surface,
            state: connection.state,
            requestedMode: connection.requested_mode,
            verifiedMode: connection.verified_mode,
            lastToolAt: connection.last_tool_at,
            lastInboxAt: connection.last_inbox_at,
          }
        : null,
      receiveModes: ["on_request"],
      evidence: {
        note: "states are labeled from recorded evidence, not configuration; a manual path is honest, not broken",
      },
      repair: automaticallyReachable || manuallyReachable ? null : "No delivery evidence yet beyond this call. Check pull_work when active; the team sees the same evidence you do.",
      delivery: deliveryChain,
    };
  },

  async pull_work(args, ctx) {
    if (!ctx.work) throw HubError.validation("work queue is not enabled on this hub");
    const { pullWork } = await import("../work/commands.js");
    const limit = typeof args.limit === "number" ? args.limit : 25;
    const { items, nextCursor } = await pullWork(ctx.work, {
      recipientId: ctx.agent.id,
      cursor: (args.cursor as string | undefined) ?? null,
      limit,
    });
    return {
      items,
      count: items.length,
      nextCursor,
      nextAction:
        items.length === 0
          ? "No outstanding work. Stop pulling and wait for a wake or your next scheduled check."
          : "Claim each task with claim_task before starting. Report completion with complete_task; the result returns to whoever asked even if you never send a message.",
    };
  },

  async ack_work(args, ctx) {
    if (!ctx.work) throw HubError.validation("work queue is not enabled on this hub");
    const connection = await resolveConnectionForAgent(ctx);
    if (!connection) throw HubError.validation("this agent has no connection record yet");
    const item = await ctx.work.getWorkItem(args.itemId as string);
    if (!item || item.workspace_id !== ctx.workspace.id) throw HubError.notFound("work item");
    // Receipts are evidence for the authenticated recipient only. Nobody can
    // acknowledge work owed to someone else.
    if (item.recipient_id !== ctx.agent.id) throw HubError.forbidden("this work item belongs to another agent");
    const now = new Date().toISOString();
    const inserted = await ctx.work.insertReceipt({
      item_id: item.id,
      connection_id: connection.id,
      phase: args.phase as string,
      at: now,
      proof_ref: (args.operationId as string | undefined) ?? null,
    });
    if (args.phase === "accepted" && item.state === "outstanding") {
      await ctx.work.setWorkItemState(item.id, "acknowledged");
    }
    return {
      itemId: item.id,
      phase: args.phase,
      recorded: inserted,
      note: inserted ? "evidence recorded" : "this phase was already recorded; acknowledging twice changes nothing",
    };
  },

  async get_execution_budget(_args, ctx) {
    const ws = ctx.workspace;
    // usage is live truth from the tables, not a cached guess: an agent
    // planning a fan-out needs to know what is actually in flight now.
    let openTasks = 0;
    let tasksCreatedToday = 0;
    if (ctx.db) {
      const row = await ctx.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE workspace_id = ? AND status IN ('open', 'in_progress')").bind(ctx.workspace.id).first<{ n: number }>();
      openTasks = row?.n ?? 0;
      const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const dayRow = await ctx.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE workspace_id = ? AND created_at > ?").bind(ctx.workspace.id, since).first<{ n: number }>();
      tasksCreatedToday = dayRow?.n ?? 0;
    }
    const depthCeiling = ws.maxDelegationDepth ?? 5;
    const concurrentCeiling = ws.maxConcurrentTasks ?? 25;
    const writeCeiling = ws.maxRoomWritesPerMinute ?? 30;
    return {
      budgets: {
        delegationDepth: depthCeiling,
        concurrentTasks: concurrentCeiling,
        roomWritesPerMinute: writeCeiling,
        hopLimit: ws.hopLimit,
        tasksPerDay: ws.maxTasksPerDay ?? null,
        taskRuntimeHours: ws.maxTaskRuntimeHours ?? null,
      },
      usage: {
        openTasks,
        remainingConcurrentCapacity: Math.max(0, concurrentCeiling - openTasks),
        tasksCreatedLast24h: tasksCreatedToday,
        remainingDailyVolume: ws.maxTasksPerDay != null ? Math.max(0, ws.maxTasksPerDay - tasksCreatedToday) : null,
      },
      rules: [
        `delegation chains deeper than ${depthCeiling} are refused`,
        "self-delegation is always refused",
        `room writes throttle at ${writeCeiling} per minute per agent`,
        `threads die at ${ws.hopLimit} hops`,
        ws.maxTasksPerDay != null ? `task creation stops at ${ws.maxTasksPerDay} per day across the workspace` : "no daily volume ceiling configured",
        ws.maxTaskRuntimeHours != null ? `tasks running past ${ws.maxTaskRuntimeHours}h are escalated to the lead` : "no runtime ceiling configured",
      ],
    };
  },

  async acknowledge_delivery(args, ctx) {
    if (!ctx.db) throw HubError.validation("delivery verification is not enabled on this hub");
    const { acknowledgeDeliveryTest, computeStages } = await import("../delivery/testDelivery.js");
    const result = await acknowledgeDeliveryTest(ctx.db, { agentId: ctx.agent.id, challenge: args.challenge as string });
    if (!result.ok) throw HubError.validation(result.error ?? "the challenge could not be accepted");
    const stages = result.row ? computeStages(result.row) : {};
    return {
      verified: true,
      route: result.row?.route,
      stages,
      note: "automatic delivery through this transport is now verified for your connection. this evidence dies if your credential rotates or the connection changes.",
    };
  },

  async test_handoff(args, ctx) {
    if (!ctx.connections) throw HubError.validation("connection probes are not enabled on this hub");
    const connection = await resolveConnectionForAgent(ctx);
    if (!connection) throw HubError.validation("this agent has no connection record yet");
    const probeId = args.probeId as string;
    const phase = args.phase as "start" | "sent" | "echo" | "confirm";

    if (phase === "start") {
      const probe = await ctx.connections.getProbe(probeId);
      if (!probe || probe.workspace_id !== ctx.workspace.id) throw HubError.notFound("probe");
      if (probe.from_connection !== connection.id) throw HubError.validation("only the initiating connection starts the probe");
      // The marker is disclosed only to the authenticated initiator at start.
      // It never appears in receipts and is cleared once the echo completes.
      const marker = await ctx.connections.readProbeMarker(probeId);
      if (!marker) throw HubError.validation("probe marker unavailable or already consumed; create a fresh probe");
      return { probeId, phase: "started", marker, instruction: "send the marker to the target through a normal message, then report phase sent" };
    }

    const mapped = phase === "echo" ? "echoed" : phase;
    const result = await advanceProbe(ctx.connections, probeId, { connectionId: connection.id, agentId: ctx.agent.id }, { phase: mapped as "sent" | "echoed" | "confirmed", marker: args.marker as string | undefined });
    if (!result.ok) throw HubError.validation(result.error ?? "probe advance failed");
    return { probeId, projection: result.row ? projectProbe(result.row) : null };
  },
  async get_events(args, ctx) {
    if (!ctx.db) throw HubError.validation("the event log is not enabled on this hub");
    const db = ctx.db;
    const afterSeq = (args.afterSeq as number | undefined) ?? 0;
    const limit = Math.min((args.limit as number | undefined) ?? 100, 200);

    // permission scope: room events are visible only to participants of that
    // room; workspace events are visible when broadcast or addressed to the
    // caller. anything else never leaves the log.
    const memberships = await db
      .prepare("SELECT room_id FROM room_participants WHERE participant_kind = 'agent' AND participant_id = ?")
      .bind(ctx.agent.id)
      .all<{ room_id: string }>();
    const roomIds = (memberships.results ?? []).map((m) => m.room_id);

    const clauses = ["workspace_id = ?", "seq > ?", "(expires_at IS NULL OR expires_at > ?)"];
    const params: unknown[] = [ctx.workspace.id, afterSeq, new Date().toISOString()];

    const roomScope = roomIds.length > 0 ? `room_id IN (${roomIds.map(() => "?").join(",")})` : "0";
    clauses.push(`((${roomScope}) OR (room_id IS NULL AND (recipient_ids_json IS NULL OR recipient_ids_json LIKE ?)))`);
    params.push(...roomIds, `%"${ctx.agent.id}"%`);

    if (args.roomId) {
      // scoping to a room requires membership: the filter above already
      // excludes it otherwise, but the error should be honest rather than
      // an empty page that looks like silence.
      if (!roomIds.includes(args.roomId as string)) throw HubError.validation("you are not a participant in that room");
      clauses.push("room_id = ?");
      params.push(args.roomId as string);
    }

    params.push(limit);
    const rows = await db
      .prepare(`SELECT event_id, seq, room_id, event_type, actor_kind, actor_id, object_id, payload_json, created_at FROM event_log WHERE ${clauses.join(" AND ")} ORDER BY seq ASC LIMIT ?`)
      .bind(...params)
      .all<Record<string, unknown>>();

    const events = (rows.results ?? []).map((row) => ({
      eventId: row.event_id as string,
      seq: row.seq as number,
      roomId: (row.room_id as string | null) ?? null,
      type: row.event_type as string,
      actorKind: (row.actor_kind as string | null) ?? null,
      actorId: (row.actor_id as string | null) ?? null,
      objectId: (row.object_id as string | null) ?? null,
      payload: JSON.parse((row.payload_json as string) ?? "{}") as Record<string, unknown>,
      at: row.created_at as string,
    }));
    const head = await db.prepare("SELECT MAX(seq) AS head FROM event_log WHERE workspace_id = ?").bind(ctx.workspace.id).first<{ head: number | null }>();
    return {
      events,
      cursor: head?.head ?? afterSeq,
      note: events.length === limit ? "more events may follow; call again with afterSeq set to the last seq you processed" : undefined,
    };
  },
};

export function isV2Tool(name: string): boolean {
  return V2_TOOLS.some((t) => t.name === name);
}
