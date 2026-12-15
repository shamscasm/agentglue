import type { FeedEvent, OutboxStatus } from "@stickyagents/shared";
import type { Env } from "../env.js";

// Publish a feed event to the workspace's Durable Object, which broadcasts it
// to every connected dashboard websocket. Mirrors the publish path in
// lib/hooks.ts: best-effort, never throws, because the live feed must never
// take down a mutation or a wake delivery with it.
export async function publishFeedEvent(env: Env, event: FeedEvent): Promise<void> {
  try {
    if (!env.WORKSPACE_FEED) return;
    const id = env.WORKSPACE_FEED.idFromName(event.workspaceId);
    const stub = env.WORKSPACE_FEED.get(id);
    await stub.fetch("https://feed/publish", {
      method: "POST",
      body: JSON.stringify(event),
    });
  } catch {
    // the live feed is best-effort; never fail the caller because of it
  }
}

// Wake events are emitted by the dispatcher itself (store outbox mutations
// emit nothing through hooks, see store.ts), so the dashboard outbox drawer
// stays live: pending means a retry is scheduled, delivered/failed/skipped
// are terminal states.
export async function publishWakeEvent(
  env: Env,
  workspaceId: string,
  agentId: string,
  status: OutboxStatus,
  error?: string,
): Promise<void> {
  await publishFeedEvent(env, {
    type: "wake",
    workspaceId,
    data: error === undefined ? { agentId, status } : { agentId, status, error },
  });
}
