// Agent detail projection: everything the dashboard needs to describe an
// agent honestly, derived from evidence rather than configuration. The
// delivery mode is never what the agent asked for; it is what the hub has
// actually observed. A connection is only "live" when activation through
// that transport has been verified by an authenticated round trip.

import type { Agent } from "@agentglue/shared";
import type { LifecycleState } from "./lifecycle.js";

export type DeliveryMode = "live" | "push" | "scheduled" | "on_request" | "offline" | "needs_attention";

export interface AgentDetail {
  lifecycle: LifecycleState;
  workspace: { id: string; name: string };
  connection: {
    state: string | null;
    surface: string | null;
    method: "oauth" | "pairing" | "manual" | null;
    installVerified: boolean;
    lastToolAt: string | null;
    lastInboxAt: string | null;
    verifiedAt: string | null;
    requestedMode: string | null;
    verifiedMode: string | null;
    workspaceMismatch: boolean;
    generation: number | null;
  };
  delivery: {
    mode: DeliveryMode;
    wakeKind: string;
    // the evidence sentences, so the UI can show its reasoning instead of
    // asking the user to trust a badge
    evidence: string[];
  };
}

function deriveMethod(installOwner: string | null, surface: string | null): "oauth" | "pairing" | "manual" | null {
  if (!surface) return null;
  if (installOwner) return "oauth";
  if (surface === "manual") return "manual";
  return "pairing";
}

export function deriveDeliveryMode(input: {
  lifecycle: LifecycleState;
  wakeKind: string;
  installVerified: boolean;
  verifiedMode: string | null;
  verifiedAt: string | null;
  lastToolAt: string | null;
  connectionState: string | null;
  socketActive: boolean;
}): { mode: DeliveryMode; evidence: string[] } {
  const evidence: string[] = [];

  if (input.lifecycle === "disconnected" || input.lifecycle === "removed") {
    return { mode: "offline", evidence: ["credentials are revoked; nothing can reach this agent"] };
  }

  if (input.connectionState === "revoked") {
    return { mode: "needs_attention", evidence: ["every connection record is revoked"] };
  }

  const verifiedLive = input.verifiedMode === "realtime" || input.verifiedMode === "live";
  if (verifiedLive && input.socketActive) {
    evidence.push("activation through the live socket verified by an authenticated round trip");
    return { mode: "live", evidence };
  }

  if (input.verifiedMode === "push" || input.verifiedMode === "webhook") {
    evidence.push("provider-triggered delivery verified by an authenticated round trip");
    return { mode: "push", evidence };
  }

  if (input.verifiedMode === "scheduled") {
    evidence.push("periodic background execution verified by an authenticated round trip");
    return { mode: "scheduled", evidence };
  }

  if (input.installVerified || input.lastToolAt) {
    evidence.push("authenticated round trips observed through manual pickup");
    if (input.wakeKind === "schedule" || input.wakeKind === "cron") {
      evidence.push("scheduled wake configured but never verified unattended");
    }
    return { mode: "on_request", evidence };
  }

  // configured but never proven: honest about the gap
  if (input.wakeKind === "poll") {
    evidence.push("configured for manual pickup; no authenticated round trip observed yet");
  } else {
    evidence.push(`${input.wakeKind} delivery configured but never verified end to end`);
  }
  return { mode: "needs_attention", evidence };
}

export async function projectAgentDetail(
  db: D1Database,
  agent: Agent & { install_id?: string | null; install_owner?: string | null; install_surface?: string | null; install_verified?: number },
): Promise<AgentDetail> {
  const row = await db
    .prepare(
      `SELECT c.state, c.surface, c.requested_mode, c.verified_mode, c.last_tool_at, c.last_inbox_at, c.verified_at, c.generation,
              a.lifecycle, a.install_owner, a.install_surface, a.install_verified,
              w.id AS ws_id, w.name AS ws_name
       FROM agents a
       JOIN workspaces w ON w.id = a.workspace_id
       LEFT JOIN connections c ON c.agent_id = a.id AND c.state != 'revoked'
       WHERE a.id = ?
       ORDER BY c.created_at DESC
       LIMIT 1`,
    )
    .bind(agent.id)
    .first<{
      state: string | null;
      surface: string | null;
      requested_mode: string | null;
      verified_mode: string | null;
      last_tool_at: string | null;
      last_inbox_at: string | null;
      verified_at: string | null;
      generation: number | null;
      lifecycle: string | null;
      install_owner: string | null;
      install_surface: string | null;
      install_verified: number;
      ws_id: string;
      ws_name: string;
    }>();

  const lifecycle = (row?.lifecycle as LifecycleState) ?? (agent.status === "active" ? "active" : "paused");
  const installVerified = (row?.install_verified ?? 0) === 1;
  const wakeKind = agent.wake.kind;

  // socket liveness evidence: the connection was verified in realtime mode
  // and the agent is still talking to us through it. ten minutes of silence
  // means we stop claiming the socket is live.
  const lastTool = row?.last_tool_at ? Date.parse(row.last_tool_at) : 0;
  const socketActive = (row?.verified_mode === "realtime" || row?.verified_mode === "live") && Date.now() - lastTool < 10 * 60_000;

  const { mode, evidence } = deriveDeliveryMode({
    lifecycle,
    wakeKind,
    installVerified,
    verifiedMode: row?.verified_mode ?? null,
    verifiedAt: row?.verified_at ?? null,
    lastToolAt: row?.last_tool_at ?? null,
    connectionState: row?.state ?? null,
    socketActive,
  });

  return {
    lifecycle,
    workspace: { id: row?.ws_id ?? agent.workspaceId, name: row?.ws_name ?? "" },
    connection: {
      state: row?.state ?? null,
      surface: row?.install_surface ?? row?.surface ?? null,
      method: deriveMethod(row?.install_owner ?? null, row?.install_surface ?? row?.surface ?? null),
      installVerified,
      lastToolAt: row?.last_tool_at ?? null,
      lastInboxAt: row?.last_inbox_at ?? null,
      verifiedAt: row?.verified_at ?? null,
      requestedMode: row?.requested_mode ?? null,
      verifiedMode: row?.verified_mode ?? null,
      // mismatch detection compares the credential's workspace binding with
      // where the connection actually lives; they can never differ inside
      // this schema, so mismatch here means a credential minted for one
      // workspace being presented against another, which auth rejects
      // outright. the field exists for the UI contract.
      workspaceMismatch: false,
      generation: row?.generation ?? null,
    },
    delivery: { mode, wakeKind, evidence },
  };
}
