// The always-on coordinator: deterministic advancement of room state without
// any human or model in the loop. Everything here is a rule, not a judgment:
// unclaimed work gets surfaced once, stalled assignments get one nudge per
// quiet window, councils that have collected every eligible proposal tell
// their lead the window can close. Idempotency markers ride on the objects
// themselves, so a crashed or retried sweep never double-notifies. Nothing
// here impersonates a participant: notifications are honestly marked as
// coordination activity, and no board content is ever written by the sweep.

import { createRoomStore } from "./store.js";
import { materializeBoard, updateObject } from "./objects.js";
import { notifyRoomParticipants } from "./notify.js";
import { getCouncilState } from "./council.js";
import type { ToolContext } from "../mcp/tools.js";

const UNCLAIMED_AGE_MS = 10 * 60 * 1000;
const STALLED_AGE_MS = 30 * 60 * 1000;
const NUDGE_INTERVAL_MS = 60 * 60 * 1000;

export interface CoordinatorReport {
  roomsSwept: number;
  unclaimedSurfaced: number;
  stalledNudged: number;
  councilsAdvanced: number;
  deadlinesAlarmed: number;
  tasksUnblocked: number;
  runtimeEscalated?: number;
}

export async function coordinateRooms(db: D1Database, work: Parameters<typeof notifyRoomParticipants>[0]["work"]): Promise<CoordinatorReport> {
  const rooms = createRoomStore(db);
  const report: CoordinatorReport = { roomsSwept: 0, unclaimedSurfaced: 0, stalledNudged: 0, councilsAdvanced: 0, deadlinesAlarmed: 0, tasksUnblocked: 0 };
  const openRooms = await db.prepare("SELECT id FROM rooms WHERE status = 'open' LIMIT 50").all<{ id: string }>();
  // the ctx shim exists because notifyRoomParticipants only reads db and
  // work; the coordinator has no agent identity and never pretends to.
  const ctx = { db, work } as ToolContext;

  for (const { id: roomId } of openRooms.results ?? []) {
    report.roomsSwept += 1;
    const board = await materializeBoard(db, roomId);
    const nowMs = Date.now();

    for (const object of board) {
      if (object.kind !== "task" || object.status !== "open") continue;
      const data = object.data as { assigneeAgentId?: string; volunteers?: unknown[]; unclaimedNotifiedAt?: string; stalledNudgedAt?: string };
      const ageMs = nowMs - new Date(object.updatedAt).getTime();

      // unclaimed: nobody assigned, nobody volunteering, and the task has
      // sat long enough that the silence is real rather than timing.
      if (!data.assigneeAgentId && (!data.volunteers || data.volunteers.length === 0) && !data.unclaimedNotifiedAt && ageMs > UNCLAIMED_AGE_MS) {
        try {
          await updateObject(db, {
            roomId, objectId: object.objectId, body: object.body,
            data: { ...data, unclaimedNotifiedAt: new Date().toISOString() },
            expectedRevision: object.revision,
            authorKind: "system", authorId: "coordinator",
          });
          const notified = await notifyRoomParticipants(ctx, { roomId, excludeAgentId: null, activity: `coordination: the task "${object.body.slice(0, 60)}" has no volunteers` }).catch(() => 0);
          if (notified > 0) report.unclaimedSurfaced += 1;
        } catch {
          // concurrent writer won; their revision is the truth now.
        }
        continue;
      }

      // stalled: assigned but untouched through the quiet window. one nudge
      // per interval, never a stream of them.
      if (data.assigneeAgentId && ageMs > STALLED_AGE_MS) {
        const lastNudge = data.stalledNudgedAt ? new Date(data.stalledNudgedAt).getTime() : 0;
        if (nowMs - lastNudge > NUDGE_INTERVAL_MS) {
          try {
            await updateObject(db, {
              roomId, objectId: object.objectId, body: object.body,
              data: { ...data, stalledNudgedAt: new Date().toISOString() },
              expectedRevision: object.revision,
              authorKind: "system", authorId: "coordinator",
            });
            // the nudge routes only to the assignee: nobody else needs noise
            // about work that is not theirs.
            await notifyRoomParticipants(ctx, { roomId, excludeAgentId: null, onlyAgentId: data.assigneeAgentId, activity: `coordination: the task "${object.body.slice(0, 60)}" assigned to you has been quiet` }).catch(() => 0);
            report.stalledNudged += 1;
          } catch {
            // lost the revision race; the next sweep re-evaluates honestly.
          }
        }
      }
    }

    // deadlines: a task whose deadline passes while still unfinished alarms
    // exactly once. the assignee hears it when there is one; otherwise the
    // room does, because unassigned overdue work is everyone's problem.
    for (const object of board) {
      if (object.kind !== "task") continue;
      if (object.status !== "open" && object.status !== "in_progress") continue;
      const data = object.data as { assigneeAgentId?: string; deadline?: string; deadlinePassedNotifiedAt?: string };
      if (!data.deadline || data.deadlinePassedNotifiedAt) continue;
      const deadlineMs = new Date(data.deadline).getTime();
      if (!Number.isFinite(deadlineMs) || nowMs < deadlineMs) continue;
      try {
        await updateObject(db, {
          roomId, objectId: object.objectId, body: object.body,
          data: { ...data, deadlinePassedNotifiedAt: new Date().toISOString() },
          expectedRevision: object.revision,
          authorKind: "system", authorId: "coordinator",
        });
        await notifyRoomParticipants(ctx, {
          roomId,
          excludeAgentId: null,
          onlyAgentId: data.assigneeAgentId ?? undefined,
          activity: `coordination: the deadline for "${object.body.slice(0, 60)}" has passed and the task is still ${object.status}`,
        }).catch(() => 0);
        report.deadlinesAlarmed += 1;
      } catch {
        // lost the revision race; the next sweep re-evaluates.
      }
    }

    // dependency unblocking: a blocked task whose dependencies all reached
    // done returns to open without any human or model in the loop. both
    // directions of the vocabulary count: the task depending on another, or
    // another blocking the task. zero dependency edges means the blockage
    // was manual judgment, which the sweep never overrides.
    for (const object of board) {
      if (object.kind !== "task" || object.status !== "blocked") continue;
      const dependencies = object.edges
        .filter((edge) =>
          (edge.rel === "depends_on" && edge.fromObject === object.objectId) ||
          (edge.rel === "blocks" && edge.toObject === object.objectId),
        )
        .map((edge) => (edge.fromObject === object.objectId ? edge.toObject : edge.fromObject));
      if (dependencies.length === 0) continue;
      const statusById = new Map(board.map((o) => [o.objectId, o.status]));
      const satisfied = dependencies.every((id) => statusById.get(id) === "done");
      if (!satisfied) continue;
      try {
        const data = object.data as { assigneeAgentId?: string };
        await updateObject(db, {
          roomId, objectId: object.objectId, body: object.body,
          data: object.data,
          status: "open",
          expectedRevision: object.revision,
          authorKind: "system", authorId: "coordinator",
        });
        await notifyRoomParticipants(ctx, {
          roomId,
          excludeAgentId: null,
          onlyAgentId: data.assigneeAgentId ?? undefined,
          activity: `coordination: every dependency of "${object.body.slice(0, 60)}" is done; the task is open again`,
        }).catch(() => 0);
        report.tasksUnblocked += 1;
      } catch {
        // concurrent writer won; the next sweep re-evaluates honestly.
      }
    }

    // councils: when every eligible agent has submitted, the window can
    // close. the coordinator does not close it: closing is the lead's call.
    // it tells the lead, once per council.
    const councilRows = await db.prepare(
      "SELECT object_id, data_json FROM room_entries WHERE room_id = ? AND kind = 'question' AND data_json LIKE '%councilId%'",
    ).bind(roomId).all<{ object_id: string; data_json: string }>();
    for (const row of councilRows.results ?? []) {
      const councilId = (JSON.parse(row.data_json) as { councilId?: string }).councilId;
      if (!councilId) continue;
      const state = await getCouncilState(db, roomId, councilId);
      if (!state || state.stage !== "proposals") continue;
      const participants = await rooms.listParticipants(roomId);
      const eligible = participants.filter((p) => p.participant_kind === "agent" && p.role !== "observer").length;
      const alreadyNotified = state.closeNotifiedAt;
      if (state.proposalIds.length >= eligible && eligible > 0 && !alreadyNotified) {
        const { putCouncilState } = await import("./council.js");
        await putCouncilState(db, roomId, { ...state, closeNotifiedAt: new Date().toISOString() });
        await notifyRoomParticipants(ctx, { roomId, excludeAgentId: null, activity: "coordination: every eligible agent has submitted; the proposal window can close" }).catch(() => 0);
        report.councilsAdvanced += 1;
      }
    }
  }
  // runtime escalation is workspace-level rather than room-level: any v1
  // task in progress past the workspace's runtime ceiling is surfaced once,
  // to the assignee and the owner-visible activity stream. cancellation is
  // deliberately absent: a long-running research task can be legitimate,
  // and only a judgment call can tell it apart from a stuck one.
  // unconfigured workspaces get the system default ceiling: an abandoned
  // claim must surface even when the owner never set a budget. four hours
  // is long enough for legitimate deep work and short enough that a dead
  // receiver never strands a task silently overnight. configured ceilings
  // always win over the default. escalation only surfaces; cancellation
  // stays a judgment call.
  const DEFAULT_RUNTIME_HOURS = 4;
  const budgeted = await db.prepare("SELECT id, max_task_runtime_hours FROM workspaces LIMIT 50").all<{ id: string; max_task_runtime_hours: number | null }>();
  for (const ws of budgeted.results ?? []) {
    const ceilingHours = ws.max_task_runtime_hours ?? DEFAULT_RUNTIME_HOURS;
    const cutoff = new Date(Date.now() - ceilingHours * 60 * 60 * 1000).toISOString();
    const overrun = await db.prepare(
      `SELECT id, title, assigned_to FROM tasks
       WHERE workspace_id = ? AND status = 'in_progress' AND updated_at < ? AND runtime_escalated_at IS NULL LIMIT 25`,
    ).bind(ws.id, cutoff).all<{ id: string; title: string; assigned_to: string | null }>();
    for (const task of overrun.results ?? []) {
      const now = new Date().toISOString();
      await db.prepare("UPDATE tasks SET runtime_escalated_at = ? WHERE id = ?").bind(now, task.id).run();
      await db.prepare(
        "INSERT INTO task_events (id, task_id, agent_id, type, note, created_at) VALUES (?, ?, NULL, 'note', ?, ?)",
      ).bind(`ev_${Math.random().toString(36).slice(2, 12)}`, task.id, `runtime budget exceeded: running past ${ws.max_task_runtime_hours}h`, now).run();
      if (task.assigned_to && work) {
        // the escalation reaches the assignee through the same durable work
        // queue everything else uses, deduped by the task itself.
        const connection = await db.prepare("SELECT id FROM connections WHERE agent_id = ? AND state != 'revoked' ORDER BY created_at DESC LIMIT 1").bind(task.assigned_to).first<{ id: string }>();
        try {
          await work.insertWorkItem({
            id: `wi_${Math.random().toString(36).slice(2, 12)}`,
            workspace_id: ws.id,
            recipient_id: task.assigned_to,
            connection_id: connection?.id ?? null,
            origin_id: null,
            origin_connection_id: null,
            thread_id: null,
            ref_kind: "task",
            ref_id: task.id,
            event_kind: "task.runtime_escalated",
            payload_ref: `runtime escalation for "${task.title.slice(0, 60)}": running past ${ws.max_task_runtime_hours}h; report progress or return it to the pool`,
            dedupe_key: `runtime-escalation:${task.id}`,
            state: "outstanding",
            created_at: now,
            expires_at: null,
          });
        } catch {
          // duplicate dedupe key means already escalated, which is correct
        }
      }
      report.runtimeEscalated = (report.runtimeEscalated ?? 0) + 1;
    }
  }
  return report;
}
