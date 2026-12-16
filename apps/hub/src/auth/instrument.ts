// Funnel instrumentation helpers. Each emission resolves the workspace owner
// so analytics can pivot by account without trusting client input. Ordinals
// are computed from live counts at emission time, so the funnel query never
// has to reconstruct ordering.

import { emitAnalytics } from "./analytics.js";

async function workspaceOwnerId(db: D1Database, workspaceId: string): Promise<string | null> {
  const row = await db.prepare("SELECT owner_id FROM memberships WHERE workspace_id = ? AND status = 'active' ORDER BY created_at ASC LIMIT 1").bind(workspaceId).first<{ owner_id: string }>();
  return row?.owner_id ?? null;
}

export async function emitAgentConnected(db: D1Database, workspaceId: string, platform: string | undefined): Promise<void> {
  const ownerId = await workspaceOwnerId(db, workspaceId);
  if (!ownerId) return;
  const count = await db.prepare("SELECT COUNT(*) as n FROM agents WHERE workspace_id = ?").bind(workspaceId).first<{ n: number }>();
  await emitAnalytics(db, {
    event: "agent_connected",
    ownerId,
    workspaceId,
    meta: { platform: platform ?? "unknown", ordinal: count?.n ?? 1 },
  });
}

export async function emitFirstA2A(db: D1Database, workspaceId: string, fromAgentId: string, toAgentId: string): Promise<void> {
  const ownerId = await workspaceOwnerId(db, workspaceId);
  if (!ownerId) return;
  // only the first successful cross-agent completion per workspace emits;
  // the dedupe is a cheap existence check on the event itself
  const existing = await db
    .prepare("SELECT 1 as x FROM analytics_events WHERE workspace_id = ? AND event = 'first_a2a' LIMIT 1")
    .bind(workspaceId)
    .first();
  if (existing) return;
  await emitAnalytics(db, { event: "first_a2a", ownerId, workspaceId, meta: { from: fromAgentId, to: toAgentId } });
}

export async function emitMissionEvent(db: D1Database, workspaceId: string, kind: "mission_created" | "mission_completed"): Promise<void> {
  const ownerId = await workspaceOwnerId(db, workspaceId);
  if (!ownerId) return;
  await emitAnalytics(db, { event: kind, ownerId, workspaceId });
}
