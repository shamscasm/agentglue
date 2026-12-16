// Route selection: exactly one transport per work item and destination.
// Order: a live opted-in agent socket wins, because it is instant and free.
// Anything else falls through to the legacy wake path (push adapters) or the
// polling path, both of which already exist. The choice is recorded in
// delivery_jobs so the dispatch audit trail shows which transport carried
// each activation.

import type { Env } from "../env.js";
import { hintFrame } from "./agentSocket.js";
import { newWorkId, type WorkStore } from "../work/store.js";

export type RouteKind = "agent_socket" | "wake" | "poll";

// Ask the workspace feed object to deliver a content-free hint to the
// connection's live socket. Returns the number of sockets that accepted the
// frame (0 means no live socket for this connection).
export async function trySocketHint(env: Env, input: { workspaceId: string; connectionId: string; itemId: string; generation: number; expiresAt: string | null }): Promise<number> {
  try {
    if (!env.WORKSPACE_FEED) return 0;
    const id = env.WORKSPACE_FEED.idFromName(input.workspaceId);
    const stub = env.WORKSPACE_FEED.get(id);
    const response = await stub.fetch("https://feed/agent-hint", {
      method: "POST",
      body: JSON.stringify({
        connectionId: input.connectionId,
        frame: hintFrame(input),
      }),
    });
    if (!response.ok) return 0;
    const body = (await response.json()) as { delivered?: number };
    return typeof body.delivered === "number" ? body.delivered : 0;
  } catch {
    return 0;
  }
}

// Envelope delivery: the v2 frame carries the activation context itself, so
// a connected client can decide what to do without a round trip. Falls back
// to nothing (caller falls through to poll) when no live socket accepts it.
export async function trySocketActivation(
  env: Env,
  input: {
    workspaceId: string;
    connectionId: string;
    itemId: string;
    generation: number;
    expiresAt: string | null;
    kind: string;
    refId: string;
    originId?: string | null;
    priority?: number;
    roomId?: string | null;
    summary?: string | null;
    seq?: number | null;
  },
): Promise<number> {
  try {
    if (!env.WORKSPACE_FEED) return 0;
    const { activationFrame } = await import("./agentSocket.js");
    const id = env.WORKSPACE_FEED.idFromName(input.workspaceId);
    const stub = env.WORKSPACE_FEED.get(id);
    const response = await stub.fetch("https://feed/agent-hint", {
      method: "POST",
      body: JSON.stringify({
        connectionId: input.connectionId,
        frame: activationFrame(input),
      }),
    });
    if (!response.ok) return 0;
    const body = (await response.json()) as { delivered?: number };
    return typeof body.delivered === "number" ? body.delivered : 0;
  } catch {
    return 0;
  }
}

// Select and execute the route for one freshly created work item. Returns
// the chosen route. Socket delivery records a delivered job; anything else
// leaves delivery to the existing wake or poll paths.
export async function routeWorkItem(
  env: Env,
  work: WorkStore,
  input: { workspaceId: string; itemId: string; connectionId: string | null; expiresAt: string | null },
): Promise<RouteKind> {
  if (input.connectionId) {
    // the frame carries what the item is, not just that it exists. fetching
    // the row here is one read per activation, which is nothing next to the
    // reasoning turn it unlocks.
    const item = await work.getWorkItem(input.itemId);
    let roomId: string | null = null;
    if (item?.ref_kind === "room") roomId = item.ref_id;
    const delivered = item
      ? await trySocketActivation(env, {
          workspaceId: input.workspaceId,
          connectionId: input.connectionId,
          itemId: input.itemId,
          generation: 1,
          expiresAt: input.expiresAt,
          kind: item.ref_kind,
          refId: item.ref_id,
          originId: item.origin_id,
          roomId,
          summary: null,
        })
      : await trySocketHint(env, {
          workspaceId: input.workspaceId,
          connectionId: input.connectionId,
          itemId: input.itemId,
          generation: 1,
          expiresAt: input.expiresAt,
        });
    if (delivered > 0) {
      await work.insertDeliveryJob({
        id: newWorkId("dj"),
        work_id: input.itemId,
        connection_id: input.connectionId,
        route: "agent_socket",
        state: "delivered",
        attempts: 1,
        next_at: new Date().toISOString(),
        lease_id: null,
        lease_until: null,
        last_error_code: null,
        created_at: new Date().toISOString(),
      });
      return "agent_socket";
    }
  }
  return "poll";
}
