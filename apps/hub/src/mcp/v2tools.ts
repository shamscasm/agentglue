// v2 MCP tools. The v1 tools in packages/shared stay frozen and contractual;
// these additions live in the hub and are merged into the same tools/list
// and dispatch. Grant restrictions per scope land with ticket 04.

import { z } from "zod";
import { HubError } from "@agentglue/shared";
import type { ToolContext } from "./tools.js";
import { advanceProbe, projectProbe } from "../connections/probes.js";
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

export const V2_TOOLS = [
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
] as const;

async function resolveConnectionForAgent(ctx: V2ToolContext) {
  if (!ctx.connections) return null;
  const rows = await ctx.connections.listByAgent(ctx.agent.id);
  return rows.find((r) => r.state !== "revoked") ?? rows[0] ?? null;
}

export const v2Handlers: Record<string, (args: Args, ctx: V2ToolContext) => Promise<unknown>> = {
  async connection_status(_args, ctx) {
    const connection = await resolveConnectionForAgent(ctx);
    return {
      agent: { id: ctx.agent.id, name: ctx.agent.name, platform: ctx.agent.platform },
      workspace: { id: ctx.workspace.id, name: ctx.workspace.name, mode: ctx.workspace.mode },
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
        note: "receive modes are labeled from evidence, not configuration; a polling or manual path is honest, not broken",
      },
      repair: null,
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
};

export function isV2Tool(name: string): boolean {
  return V2_TOOLS.some((t) => t.name === name);
}
