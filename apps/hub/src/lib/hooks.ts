import type { FeedEvent, InboxNudgePayload, Store, StoreHooks } from "@agentglue/shared";
import type { Env } from "../env.js";
import type { EventStore } from "../events/model.js";
import { fanOutEvent } from "../events/deliver.js";

// Hub-side reaction to store mutations. One chokepoint, wired in entry.ts:
//   const store = createD1Store(env.DB, createHubHooks(store-ref, env, { dispatch }))
// Every message, task and question automatically wakes the right agents and
// updates the live feed, no matter which layer (MCP tool or REST route) caused it.

export interface HubHooksOptions {
  // Injected in phase 2 wiring: immediately attempt delivery of a freshly
  // enqueued outbox row instead of waiting for the next cron tick.
  // Signature matches dispatchOne in apps/hub/src/wake/dispatcher.ts.
  dispatch?: (outboxId: string) => Promise<void>;
  // MCP Events storage and immediate delivery. When present, every mutation
  // that would nudge an agent also fans out signed events to that agent's
  // webhook subscriptions (the ChatGPT/dots wake path).
  eventStore?: EventStore;
  dispatchEvent?: (deliveryId: string) => Promise<void>;
  // Workers execution-context waitUntil, so fire-and-forget work survives the response.
  waitUntil?: (promise: Promise<unknown>) => void;
  // Injected for tests: receive every event after processing.
  onProcessed?: (event: FeedEvent) => void;
  // Durable work queue for assignments. When present, any created task with
  // an assignee lands in the assignee's exactly-once queue no matter which
  // surface created it (REST, MCP or mission engine). The dedupe key makes
  // convergence with MCP-side enqueueing safe.
  workStore?: import("../work/store.js").WorkStore;
  connections?: import("../connections/store.js").ConnectionStore;
  routeWork?: (input: { workspaceId: string; itemId: string; connectionId: string | null; expiresAt: string | null }) => Promise<void>;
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

  async function fanout(agentIds: string[], eventName: "message.received" | "task.assigned" | "question.answered" | "task.completed", data: Record<string, unknown>, filterKey?: { argument: string; value: string }): Promise<void> {
    if (!opts.eventStore) return;
    const workspaceId = (data._workspaceId as string) ?? "";
    const clean = { ...data };
    delete clean._workspaceId;
    const active: string[] = [];
    for (const id of agentIds) {
      const agent = await getStore().getAgent(id);
      if (agent && agent.status === "active") active.push(id);
    }
    if (active.length === 0) return;
    const deliveries = await fanOutEvent(opts.eventStore, active, workspaceId, eventName, clean, filterKey);
    if (opts.dispatchEvent) {
      for (const delivery of deliveries) {
        const attempt = opts.dispatchEvent(delivery.id).catch(() => undefined);
        if (opts.waitUntil) opts.waitUntil(attempt);
      }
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
        await fanout(
          [...recipients],
          "message.received",
          {
            _workspaceId: event.workspaceId,
            thread_id: msg.threadId,
            message_id: msg.id,
            from_agent: msg.fromAgentId ?? "human",
            kind: msg.toAgentId ? "direct" : "thread",
            preview,
          },
          { argument: "thread_id", value: msg.threadId },
        );
        // durable notice records: the bridge receives directed messages
        // through the same exactly-once queue as assignments. mirrors the
        // recipient set above; the dedupe key makes retries no-ops.
        if (opts.workStore) {
          const { enqueueNotice } = await import("../work/commands.js");
          for (const agentId of recipients) {
            const itemId = await enqueueNotice(opts.workStore, opts.connections, {
              workspaceId: event.workspaceId,
              recipientId: agentId,
              originId: msg.fromAgentId ?? null,
              threadId: msg.threadId,
              refKind: "message",
              refId: msg.id,
              payload: { kind: msg.toAgentId ? "direct" : "thread" },
            });
            if (itemId && opts.routeWork) {
              const rows = opts.connections ? await opts.connections.listByAgent(agentId) : [];
              void Promise.resolve(opts.routeWork({ workspaceId: event.workspaceId, itemId, connectionId: rows[0]?.id ?? null, expiresAt: null })).catch(() => undefined);
            }
          }
        }
      } else if (event.type === "task") {
        const task = event.data;
        if (task.assignedTo && task.status !== "done" && task.status !== "cancelled") {
          // durable queue first: the assignee must be able to pull this work
          // exactly once no matter which surface created the task. the dedupe
          // key makes repeat enqueueing a no-op.
          if (opts.workStore) {
            const assignee = await getStore().getAgent(task.assignedTo);
            if (assignee) {
              const { enqueueAssignment } = await import("../work/commands.js");
              const origin = (task.createdBy ? await getStore().getAgent(task.createdBy) : null) ?? assignee;
              const itemId = await enqueueAssignment(opts.workStore, opts.connections, { workspaceId: event.workspaceId, task, assignee, origin });
              if (itemId && opts.routeWork) {
                const rows = opts.connections ? await opts.connections.listByAgent(assignee.id) : [];
                await opts.routeWork({ workspaceId: event.workspaceId, itemId, connectionId: rows[0]?.id ?? null, expiresAt: null });
              }
            }
          }
          await nudge(task.assignedTo, event.workspaceId, {
            reason: "task_assigned",
            summary: `Task: ${task.title}`,
            taskId: task.id,
          });
          await fanout([task.assignedTo], "task.assigned", {
            _workspaceId: event.workspaceId,
            task_id: task.id,
            title: task.title,
            priority: task.priority,
            status: task.status,
          });
        }
        // completion closes the delegation loop: the creator learns the
        // result exists through the same webhook channel the assignment
        // arrived on. the transition marker is set exactly once by the
        // store, so result edits after completion never re-notify.
        const transition = (task as { _transition?: string })._transition;
        if (transition === "completed" && task.createdBy) {
          const creator = await getStore().getAgent(task.createdBy);
          if (creator && creator.id !== task.assignedTo) {
            await fanout([creator.id], "task.completed", {
              _workspaceId: event.workspaceId,
              task_id: task.id,
              title: task.title,
              result_preview: typeof task.result === "string" ? task.result.slice(0, 140) : "",
              completed_by: task.assignedTo ?? "unknown",
            });
          }
        }
      } else if (event.type === "question") {
        const q = event.data;
        if (q.status === "answered") {
          // The ask_human contract says the answer arrives in the asking
          // agent's inbox, and polling agents never receive the nudge at all,
          // so the answer must land as a real inbox message before anything
          // else happens. It goes out as a human message in the question's
          // own thread when there is one, otherwise in a fresh thread.
          const store = getStore();
          let thread = q.threadId ? await store.getThread(q.threadId) : null;
          if (!thread) {
            thread = await store.createThread({
              workspaceId: event.workspaceId,
              subject: `Q: ${q.question.slice(0, 120)}`,
              createdBy: "owner",
            });
          }
          await store.postMessage({
            workspaceId: event.workspaceId,
            threadId: thread.id,
            fromAgentId: null,
            toAgentId: q.agentId,
            body: `You asked: ${q.question}\n\nAnswer: ${q.answer ?? ""}`,
            format: "text",
            hop: 0,
          });
          await store.resetThreadHops(thread.id);
          await nudge(q.agentId, event.workspaceId, {
            reason: "question_answered",
            summary: `Answered: ${q.question.slice(0, 100)}`,
          });
          await fanout([q.agentId], "question.answered", {
            _workspaceId: event.workspaceId,
            question_id: q.id,
            answer_preview: (q.answer ?? "").slice(0, 140),
            audience: q.answerVisibleTo,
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
