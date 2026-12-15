import type { FeedEvent, InboxNudgePayload, Store, StoreHooks } from "@stickyagents/shared";
import type { Env } from "../env.js";

// Hub-side reaction to store mutations. One chokepoint, wired in entry.ts:
//   const store = createD1Store(env.DB, createHubHooks(store-ref, env, { dispatch }))
// Every message, task and question automatically wakes the right agents and
// updates the live feed, no matter which layer (MCP tool or REST route) caused it.

export interface HubHooksOptions {
  // Injected in phase 2 wiring: immediately attempt delivery of a freshly
  // enqueued outbox row instead of waiting for the next cron tick.
  // Signature matches dispatchOne in apps/hub/src/wake/dispatcher.ts.
  dispatch?: (outboxId: string) => Promise<void>;
  // Workers execution-context waitUntil, so fire-and-forget work survives the response.
  waitUntil?: (promise: Promise<unknown>) => void;
  // Injected for tests: receive every event after processing.
  onProcessed?: (event: FeedEvent) => void;
}

// The store is passed as a getter because of the construction cycle:
//   const store = createD1Store(env.DB, createHubHooks(() => store, env, opts))
// The getter is only ever called when events fire, after construction finishes.
export function createHubHooks(getStore: () => Store, env: Env, opts: HubHooksOptions = {}): StoreHooks {
  async function publish(event: FeedEvent): Promise<void> {
    try {
      if (!env.WORKSPACE_FEED) return;
      const id = env.WORKSPACE_FEED.idFromName(event.workspaceId);
      const stub = env.WORKSPACE_FEED.get(id);
      await stub.fetch("https://feed/publish", {
        method: "POST",
        body: JSON.stringify(event),
      });
    } catch {
      // the live feed is best-effort; never fail a mutation because of it
    }
  }

  async function nudge(agentId: string, workspaceId: string, payload: InboxNudgePayload): Promise<void> {
    const agent = await getStore().getAgent(agentId);
    if (!agent || agent.status !== "active") return;
    if (agent.wake.kind === "poll") return; // polls on its own schedule
    const row = await getStore().enqueueWake({ workspaceId, agentId, payload });
    if (opts.dispatch) {
      // fire and forget; delivery failures are retried by cron
      const delivery = opts.dispatch(row.id).catch(() => undefined);
      if (opts.waitUntil) opts.waitUntil(delivery);
    }
  }

  async function process(event: FeedEvent): Promise<void> {
    try {
      if (event.type === "message") {
        const msg = event.data;
        const recipients = new Set<string>();
        if (msg.toAgentId) {
          recipients.add(msg.toAgentId);
        } else {
          for (const id of await getStore().threadParticipants(msg.threadId)) recipients.add(id);
        }
        if (msg.fromAgentId) recipients.delete(msg.fromAgentId);
        const preview = msg.body.slice(0, 140);
        await Promise.all(
          [...recipients].map((agentId) =>
            nudge(agentId, event.workspaceId, { reason: "message", summary: preview, threadId: msg.threadId }),
          ),
        );
      } else if (event.type === "task") {
        const task = event.data;
        if (task.assignedTo && task.status !== "done" && task.status !== "cancelled") {
          await nudge(task.assignedTo, event.workspaceId, {
            reason: "task_assigned",
            summary: `Task: ${task.title}`,
            taskId: task.id,
          });
        }
      } else if (event.type === "question") {
        const q = event.data;
        if (q.status === "answered") {
          await nudge(q.agentId, event.workspaceId, {
            reason: "question_answered",
            summary: `Answered: ${q.question.slice(0, 100)}`,
          });
        }
      }
    } finally {
      await publish(event);
      opts.onProcessed?.(event);
    }
  }

  return { onEvent: process };
}
