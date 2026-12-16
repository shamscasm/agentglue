// Read-only status projection for connections. The dashboard reads this to
// show who can receive work and on what evidence. Nothing here creates or
// mutates connections beyond the one-time legacy backfill.

import type { ConnectionProjection, DeliveryMode } from "@agentglue/protocol";
import type { Store } from "@agentglue/shared";
import type { ConnectionStore, ConnectionRow } from "./store.js";

// The honest evidence block, computed only from recorded observations. The
// dashboard must never invent a reachability state the records cannot
// support:
//   verified: a real authenticated round trip happened. Tool use is the
//     strongest signal; the pairing verifier counts too.
//   automatic: a route proved unattended delivery (a verified wake mode).
//     Nothing else qualifies, however plausible it sounds.
//   manual: the agent reads its inbox or uses tools when its human asks.
//   unknown: no evidence either way yet.
function evidenceFor(row: ConnectionRow): { label: string; detail: string; freshness: string | null; verification: "verified" | "unverified"; reachability: "automatic" | "manual" | "unknown" } {
  const verified = Boolean(row.verified_at ?? row.last_tool_at);
  const freshness = row.last_tool_at ?? row.last_inbox_at ?? null;
  const reachability = row.verified_mode && row.verified_mode !== "on_request" ? "automatic" : row.last_inbox_at || row.last_tool_at ? "manual" : "unknown";
  if (row.state === "revoked") {
    return { label: "Disconnected", detail: "This connection was revoked and no longer receives work.", freshness, verification: verified ? "verified" : "unverified", reachability: "unknown" };
  }
  if (!verified) {
    return {
      label: "Waiting for first contact",
      detail: "Credentials exist but the agent has not used them yet. Nothing is verified until the first authenticated round trip.",
      freshness,
      verification: "unverified",
      reachability: "unknown",
    };
  }
  if (reachability === "automatic") {
    return { label: "Verified, automatically reachable", detail: "Authenticated tool use observed, and a delivery route proved the hub can reach this agent without waiting for it to ask.", freshness, verification: "verified", reachability };
  }
  return {
    label: "Verified, reachable when active",
    detail: "Authenticated tool use observed. This agent picks up work when it checks in; the hub cannot interrupt it between sessions.",
    freshness,
    verification: "verified",
    reachability: "manual",
  };
}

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
    evidence: evidenceFor(row),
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
  // Retain historical rows in storage. Never synthesize a roster entry
  // for a removed agent or show a superseded route ahead of its replacement.
  const current = new Set(rows.filter(r => r.state !== "revoked").map(r => r.agent_id));
  const projections = rows
    .filter(r => names.has(r.agent_id) && (r.state !== "revoked" || !current.has(r.agent_id)))
    .map(r => project(r, names.get(r.agent_id)!));
  // An agent created after the last backfill still appears, labeled honestly.
  for (const agent of agents) {
    if (!covered.has(agent.id)) {
      await connections.backfillLegacyConnections(workspaceId);
      break;
    }
  }
  return projections;
}
