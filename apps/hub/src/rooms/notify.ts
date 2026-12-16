// Room activity fanout. A board write is only collaboration when the other
// participants learn about it: every mutating room operation enqueues a
// content-light work item for each fellow participant, routed through the
// same delivery infrastructure as task assignments. Recipients pull the
// actual changes with their own cursor through get_room_changes, so the
// notification never carries content and nothing is ever lost to a missed
// frame: the work item waits in the queue until it is consumed.

import type { ToolContext } from "../mcp/tools.js";
import { createRoomStore } from "./store.js";
import { newWorkId } from "../work/store.js";

export async function notifyRoomParticipants(
  ctx: ToolContext,
  input: { roomId: string; excludeAgentId: string | null; activity: string; onlyAgentId?: string },
): Promise<number> {
  if (!ctx.db || !ctx.work) return 0;
  const rooms = createRoomStore(ctx.db);
  const room = await rooms.getRoom(input.roomId);
  if (!room) return 0;
  const participants = await rooms.listParticipants(input.roomId);
  const recipients = participants.filter(
    (p) =>
      p.participant_kind === "agent" &&
      p.participant_id !== input.excludeAgentId &&
      p.role !== "observer" &&
      (!input.onlyAgentId || p.participant_id === input.onlyAgentId),
  );
  let notified = 0;
  const now = new Date().toISOString();
  for (const recipient of recipients) {
    // lifecycle enforcement: disconnected and removed agents must never be
    // routed new work. paused agents skip push but the item still queues.
    const agent = await ctx.db.prepare("SELECT lifecycle, status FROM agents WHERE id = ?").bind(recipient.participant_id).first<{ lifecycle: string | null; status: string }>();
    if (!agent) continue;
    const lifecycle = agent.lifecycle ?? (agent.status === "active" ? "active" : "paused");
    if (lifecycle === "disconnected" || lifecycle === "removed") continue;

    const connection = await ctx.db
      .prepare("SELECT id FROM connections WHERE agent_id = ? AND state != 'revoked' ORDER BY created_at DESC LIMIT 1")
      .bind(recipient.participant_id)
      .first<{ id: string }>();

    // dedupe by room, sequence and recipient: retry or re-entry never double-notifies
    const itemId = newWorkId("wi");
    const dedupeKey = `room:${input.roomId}:seq:${room.seq}:agent:${recipient.participant_id}`;
    try {
      await ctx.work.insertWorkItem({
        id: itemId,
        workspace_id: room.workspace_id,
        recipient_id: recipient.participant_id,
        connection_id: connection?.id ?? null,
        origin_id: input.excludeAgentId,
        origin_connection_id: null,
        thread_id: null,
        ref_kind: "room",
        ref_id: input.roomId,
        event_kind: "room.activity",
        payload_ref: null,
        dedupe_key: dedupeKey,
        state: "outstanding",
        created_at: now,
        expires_at: null,
      });
    } catch {
      // duplicate dedupe key: already notified, which is the correct outcome
      continue;
    }
    notified += 1;
    if (lifecycle === "active" && ctx.routeWork) {
      const routing = ctx.routeWork({ workspaceId: room.workspace_id, itemId, connectionId: connection?.id ?? null, expiresAt: null });
      // routing is best-effort: the durable item is the guarantee
      void Promise.resolve(routing).catch(() => undefined);
    }
  }
  return notified;
}
