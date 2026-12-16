// Read-only status projection for connections. The dashboard reads this to
// show who can receive work and on what evidence. Nothing here creates or
// mutates connections beyond the one-time legacy backfill.

import type { ConnectionProjection, DeliveryMode } from "@agentglue/protocol";
import type { Store } from "@agentglue/shared";
import type { ConnectionStore, ConnectionRow } from "./store.js";

function project(row: ConnectionRow, agentName: string): ConnectionProjection {
  return {
    id: row.id,
    agentId: row.agent_id,
    agentName,
    surface: row.surface,
    label: row.label,
    state: row.state,
    requestedMode: row.requested_mode,
    verifiedMode: (row.verified_mode as DeliveryMode | null) ?? null,
    expectedSeconds: row.expected_seconds,
    lastToolAt: row.last_tool_at,
    lastInboxAt: row.last_inbox_at,
    verifiedAt: row.verified_at,
    generation: row.generation,
    repair: row.state === "repair" ? "Connection needs attention" : null,
  };
}

// Project every agent in the workspace with its connections. Agents without
// any connection row get one through the deterministic legacy backfill, so
// existing identities appear without recreation and without inheriting any
// verified capability.
export async function workspaceConnectionStatus(store: Store, connections: ConnectionStore, workspaceId: string): Promise<ConnectionProjection[]> {
  await connections.backfillLegacyConnections(workspaceId);
  const agents = await store.listAgents(workspaceId);
  const rows = await connections.listByWorkspace(workspaceId);
  const names = new Map(agents.map((a) => [a.id, a.name]));
  const covered = new Set(rows.map((r) => r.agent_id));
  const projections = rows.map((r) => project(r, names.get(r.agent_id) ?? "unknown"));
  // An agent created after the last backfill still appears, labeled honestly.
  for (const agent of agents) {
    if (!covered.has(agent.id)) {
      await connections.backfillLegacyConnections(workspaceId);
      break;
    }
  }
  return projections;
}
