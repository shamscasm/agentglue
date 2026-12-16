// Reconciliation: expired or orphaned mission-bound tasks get one honest
// inspection pass. Repeat-safe read/draft steps may auto-reassign inside their
// attempt budget; mutating or unknown outcomes surface for the owner instead
// of silently duplicating side effects. No sleeping loops: the cron tick
// calls reconcile once per run and the reducer does the rest.

import type { Store } from "@agentglue/shared";
import type { MissionRow, MissionStore } from "./reducer.js";

export async function reconcileMissions(db: D1Database, store: Store, missions: MissionStore): Promise<{ inspected: number; reassigned: number }> {
  let inspected = 0;
  let reassigned = 0;
  // tasks bound to attempts whose assignee never completed: done status never
  // arrived. An agent crash looks exactly like this after the claim lease
  // expires, so we only act on tasks claimed longer ago than a conservative
  // window.
  const cutoff = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const stale = await db
    .prepare(
      `SELECT s.mission_id, s.step_key, s.revision, a.number AS attempt, t.id AS task_id, t.status AS task_status, t.updated_at
       FROM attempts a JOIN steps s ON s.id = a.step_id JOIN tasks t ON t.id = a.task_id
       WHERE t.status IN ('claimed', 'in_progress') AND t.updated_at < ?`,
    )
    .bind(cutoff)
    .all<{ mission_id: string; step_key: string; revision: number; attempt: number; task_id: string; task_status: string }>();
  for (const row of stale.results ?? []) {
    inspected += 1;
    const mission = await db.prepare("SELECT workspace_id, revision, status FROM missions WHERE id = ?").bind(row.mission_id).first<MissionRow>();
    if (!mission || (mission.status !== "running" && mission.status !== "ready")) continue;
    const stepRow = await db
      .prepare("SELECT spec_json, status FROM steps WHERE mission_id = ? AND revision = ? AND step_key = ?")
      .bind(row.mission_id, row.revision, row.step_key)
      .first<{ spec_json: string; status: string }>();
    if (!stepRow || stepRow.status !== "assigned") continue;
    const spec = JSON.parse(stepRow.spec_json) as { policy?: string };
    if (spec.policy === "owner_review" || spec.policy === "mutating") {
      // mutating work never auto-repeats: a crashed mutation may already have
      // happened. The step stays claimed until an agent or owner resolves it.
      continue;
    }
    // repeat-safe: fence the stale attempt and reassign inside budget
    await db.prepare("UPDATE tasks SET status = 'cancelled', updated_at = ? WHERE id = ? AND status IN ('claimed', 'in_progress')")
      .bind(new Date().toISOString(), row.task_id)
      .run();
    await db
      .prepare("UPDATE steps SET status = 'waiting', attempt = attempt + 1, reason = 'previous attempt expired without a result' WHERE mission_id = ? AND revision = ? AND step_key = ? AND status = 'assigned'")
      .bind(row.mission_id, row.revision, row.step_key)
      .run();
    const detail = await missions.getMission(mission.workspace_id, row.mission_id);
    if (detail) {
      const step = detail.steps.find((s) => s.step_key === row.step_key);
      if (step && step.status === "waiting") {
        await missions.startMission({ workspaceId: mission.workspace_id, missionId: row.mission_id, actor: "reconcile" }).catch(() => {});
      }
    }
    reassigned += 1;
  }
  return { inspected, reassigned };
}
