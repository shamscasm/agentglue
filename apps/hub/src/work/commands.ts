// Work commands: the exactly-once assignment and result return paths.
//
// Assignment: delegating to an assignee creates one work item keyed
// assigned:<taskId>. Retried or duplicated delegation never double-enqueues.
//
// Completion return: completing a task enqueues one task.result item for the
// original delegator keyed result:<taskId>, even when the worker never posts
// a reply. The winner of the dedupe race also mirrors one direct legacy
// inbox message referencing the task and thread, so v1 polling clients see
// the result too. Exactly one durable result per task, whichever path reads
// it first.

import { nowIso, type Agent, type Store, type Task } from "@agentglue/shared";
import type { WorkStore, WorkItemRow } from "./store.js";
import { newWorkId } from "./store.js";

export interface WorkItemView {
  id: string;
  kind: string;
  refId: string;
  threadId: string | null;
  originId: string | null;
  payload: unknown;
  state: string;
  createdAt: string;
}

function view(row: WorkItemRow): WorkItemView {
  let payload: unknown = null;
  if (row.payload_ref) {
    try {
      payload = JSON.parse(row.payload_ref);
    } catch {
      payload = null;
    }
  }
  return {
    id: row.id,
    kind: row.ref_kind,
    refId: row.ref_id,
    threadId: row.thread_id,
    originId: row.origin_id,
    payload,
    state: row.state,
    createdAt: row.created_at,
  };
}

async function legacyConnectionId(work: WorkStore, connections: { listByAgent(agentId: string): Promise<Array<{ id: string }>> } | undefined, agentId: string): Promise<string | null> {
  if (!connections) return null;
  const rows = await connections.listByAgent(agentId);
  return rows[0]?.id ?? null;
}

// Enqueue the assignment work item for a delegate. Returns true when this
// call won the dedupe race (first enqueue for this task).
export async function enqueueAssignment(
  work: WorkStore,
  connections: { listByAgent(agentId: string): Promise<Array<{ id: string }>> } | undefined,
  input: { workspaceId: string; task: Task; assignee: Agent; origin: Agent },
): Promise<string | null> {
  const connId = await legacyConnectionId(work, connections, input.assignee.id);
  const originConnId = await legacyConnectionId(work, connections, input.origin.id);
  const id = newWorkId("wi");
  const won = await work.insertWorkItem({
    id,
    workspace_id: input.workspaceId,
    recipient_id: input.assignee.id,
    connection_id: connId,
    origin_id: input.origin.id,
    origin_connection_id: originConnId,
    thread_id: input.task.threadId ?? null,
    ref_kind: "task.assigned",
    ref_id: input.task.id,
    event_kind: "work.available",
    payload_ref: JSON.stringify({
      v: 1,
      taskId: input.task.id,
      title: input.task.title,
      brief: input.task.brief,
      priority: input.task.priority,
      threadId: input.task.threadId ?? null,
    }),
    dedupe_key: `assigned:${input.task.id}`,
    state: "outstanding",
    created_at: nowIso(),
    expires_at: null,
  });
  return won ? id : null;
}

// Enqueue the completion result for the original delegator. Returns the
// winning row when this call is the first to enqueue, null when the result
// already exists (retry, double completion, or a reply race).
export async function enqueueResult(
  work: WorkStore,
  connections: { listByAgent(agentId: string): Promise<Array<{ id: string }>> } | undefined,
  input: { workspaceId: string; task: Task; worker: Agent; delegatorId: string; result: string },
): Promise<WorkItemRow | null> {
  // No self-return: a task the delegator completed themselves has nothing to send back.
  if (input.delegatorId === input.worker.id) return null;
  const connId = await legacyConnectionId(work, connections, input.delegatorId);
  const originConnId = await legacyConnectionId(work, connections, input.worker.id);
  const row: WorkItemRow = {
    id: newWorkId("wi"),
    workspace_id: input.workspaceId,
    recipient_id: input.delegatorId,
    connection_id: connId,
    origin_id: input.worker.id,
    origin_connection_id: originConnId,
    thread_id: input.task.threadId ?? null,
    ref_kind: "task.result",
    ref_id: input.task.id,
    event_kind: "work.available",
    payload_ref: JSON.stringify({
      v: 1,
      taskId: input.task.id,
      title: input.task.title,
      result: input.result,
      threadId: input.task.threadId ?? null,
    }),
    dedupe_key: `result:${input.task.id}`,
    state: "outstanding",
    created_at: nowIso(),
    expires_at: null,
  };
  const won = await work.insertWorkItem(row);
  return won ? row : null;
}

// Post exactly one legacy mirror message so v1 polling clients receive
// completion without any v2 tooling. Only the dedupe winner calls this. The
// mirror lands in the task's own thread when it has one, otherwise in a
// per-task results thread keyed by task id (reused if the task somehow
// completes twice). It is delivery infrastructure, not a conversational
// turn, so it never consumes thread hop budget.
export async function mirrorResultMessage(
  store: Store,
  input: { workspaceId: string; task: Task; worker: Agent; delegatorId: string; result: string },
): Promise<void> {
  let threadId = input.task.threadId;
  if (!threadId) {
    const threads = await store.listThreads(input.workspaceId);
    const existing = threads.find((t) => t.taskId === input.task.id);
    if (existing) {
      threadId = existing.id;
    } else {
      const thread = await store.createThread({
        workspaceId: input.workspaceId,
        subject: `Result: ${input.task.title}`,
        createdBy: input.worker.id,
        taskId: input.task.id,
      });
      threadId = thread.id;
    }
  }
  const threadRef = input.task.threadId ? ` in thread ${input.task.threadId}` : "";
  await store.postMessage({
    workspaceId: input.workspaceId,
    threadId,
    fromAgentId: input.worker.id,
    toAgentId: input.delegatorId,
    body: `Result for task "${input.task.title}" (task id: ${input.task.id}${threadRef}):\n\n${input.result}`,
    format: "markdown",
    hop: 0,
  });
}

// pull_work: outstanding items for the authenticated recipient, keyset
// paginated, never consumed. Restarting after a fetch re-reads the same
// items, which is what makes a crashed client recoverable.
export async function pullWork(
  work: WorkStore,
  input: { recipientId: string; cursor: string | null; limit: number },
): Promise<{ items: WorkItemView[]; nextCursor: string | null }> {
  let after: { createdAt: string; id: string } | null = null;
  if (input.cursor) {
    try {
      const decoded = JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8")) as { c: string; i: string };
      after = { createdAt: decoded.c, id: decoded.i };
    } catch {
      after = null;
    }
  }
  const rows = await work.listOutstanding(input.recipientId, after, input.limit + 1);
  const page = rows.slice(0, input.limit);
  const last = page[page.length - 1];
  const nextCursor = rows.length > input.limit && last ? Buffer.from(JSON.stringify({ c: last.created_at, i: last.id }), "utf8").toString("base64url") : null;
  return { items: page.map(view), nextCursor };
}

// Generic notice records: directed messages and owner replies reach the
// recipient through the same durable queue as assignments, so the bridge
// sees every supported type through one mechanism. Dedupe is keyed by the
// source object and the recipient, which makes retries and double fanout
// idempotent.
export async function enqueueNotice(
  work: WorkStore,
  connections: { listByAgent(agentId: string): Promise<Array<{ id: string }>> } | undefined,
  input: {
    workspaceId: string;
    recipientId: string;
    originId: string | null;
    threadId: string | null;
    refKind: "message" | "question";
    refId: string;
    payload?: Record<string, unknown>;
  },
): Promise<string | null> {
  const connId = await legacyConnectionId(work, connections, input.recipientId);
  const id = newWorkId("wi");
  const won = await work.insertWorkItem({
    id,
    workspace_id: input.workspaceId,
    recipient_id: input.recipientId,
    connection_id: connId,
    origin_id: input.originId,
    origin_connection_id: null,
    thread_id: input.threadId,
    ref_kind: input.refKind,
    ref_id: input.refId,
    event_kind: input.refKind === "message" ? "message.received" : "question.answered",
    payload_ref: input.payload ? JSON.stringify({ v: 1, ...input.payload }) : null,
    dedupe_key: `${input.refKind}:${input.refId}:agent:${input.recipientId}`,
    state: "outstanding",
    created_at: nowIso(),
    expires_at: null,
  });
  return won ? id : null;
}
