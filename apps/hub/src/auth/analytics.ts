// Append-only product analytics. Events carry counts, timestamps and coarse
// metadata only: never message bodies, artifact contents, tokens or IPs.
// Emission is fire-and-forget at call sites; a failed insert must never
// break a user-facing path, so every caller awaits inside try/catch.

import { randomBytes } from "node:crypto";

export type AnalyticsEvent =
  | "landing_visit"
  | "signup"
  | "login"
  | "workspace_created"
  | "agent_connected"
  | "first_a2a"
  | "mission_created"
  | "mission_completed"
  | "connection_failed"
  | "onboarding_step"
  | "admin_action";

export async function emitAnalytics(
  db: D1Database,
  input: { event: AnalyticsEvent; ownerId?: string | null; workspaceId?: string | null; visitorId?: string | null; meta?: Record<string, unknown> },
): Promise<void> {
  try {
    await db
      .prepare("INSERT INTO analytics_events (id, owner_id, workspace_id, event, visitor_id, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(
        `ae_${randomBytes(10).toString("hex")}`,
        input.ownerId ?? null,
        input.workspaceId ?? null,
        input.event,
        input.visitorId ?? null,
        input.meta ? JSON.stringify(input.meta) : null,
        new Date().toISOString(),
      )
      .run();
  } catch {
    // analytics never break the product path they observe
  }
}
