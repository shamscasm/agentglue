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
}

export async function coordinateRooms(db: D1Database, work: Parameters<typeof notifyRoomParticipants>[0]["work"]): Promise<CoordinatorReport> {
  const rooms = createRoomStore(db);
  const report: CoordinatorReport = { roomsSwept: 0, unclaimedSurfaced: 0, stalledNudged: 0, councilsAdvanced: 0 };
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
  return report;
}
