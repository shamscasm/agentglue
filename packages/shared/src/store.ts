import type {
  ActivityEntry,
  Agent,
  FeedEvent,
  HumanQuestion,
  InboxNudgePayload,
  Message,
  OutboxRow,
  OutboxStatus,
  Task,
  TaskEvent,
  TaskStatus,
  Thread,
  WakeConfig,
  Workspace,
  WorkspaceMode,
} from "./types.js";

// Optional mutation hooks. Store implementations accept these in their
// constructors (createD1Store(db, hooks), createFakeStore(hooks)). After every
// mutation the store emits the matching FeedEvent through onEvent. The hub uses
// this single chokepoint to enqueue wake nudges and publish to the live feed,
// so no caller can forget a side effect. Events fire after the state change
// completes. Outbox mutations emit nothing; the wake dispatcher publishes its
// own "wake" events.
export interface StoreHooks {
  onEvent?: (event: FeedEvent) => void | Promise<void>;
}

// Persistence contract for the hub. Two implementations exist:
//   apps/hub/src/store/d1Store.ts   production, on Cloudflare D1
//   packages/shared/src/testing/fakeStore.ts  in-memory, for tests and the dashboard mock
//
// Semantics that BOTH implementations must honor exactly:
//
// Tokens and keys
// - createWorkspace returns the owner key in plaintext once and stores only hashToken(key).
// - createAgent returns the agent token in plaintext once and stores only its hash.
// - verifyOwnerKey / getAgentByToken take the plaintext secret, hash it internally
//   (hashToken from shared/ids.ts) and compare against the stored hash.
//
// Inbox and read cursor
// - An agent's inbox is every message in the workspace where toAgentId = the agent,
//   plus broadcast messages (toAgentId null) in threads the agent participates in,
//   EXCLUDING messages the agent sent itself.
// - Messages have a monotonically increasing insertion sequence per workspace
//   (rowid in D1, a counter in the fake), independent of timestamps.
// - getInbox returns messages inserted after the agent's readCursor (or, when
//   `since` is given, messages with createdAt strictly greater than it), oldest
//   first, up to limit. The cursor stores the id of the newest consumed message
//   and comparison is by insertion sequence, so same-millisecond posts are never skipped.
// - When markRead is true, the read cursor advances past the newest returned message.
//   When nothing is returned the cursor does not move.
//
// Hops
// - postMessage does NOT enforce hop limits; the MCP layer does. The store only stores
//   the hop number the caller passes and increments thread.hops via incrementThreadHops.
//
// Claims
// - claimTask is atomic: it succeeds only when the task exists, has status "open",
//   and claimedBy is null. When it fails it returns null and changes nothing.
//   On success it sets claimedBy, assignedTo, status "claimed" and writes a "claimed"
//   task event.
//
// Ordering and cursors
// - All list methods return newest first unless documented otherwise, except
//   listMessages and getInbox which return oldest first.
// - Cursor params are the `id` of the last item seen; null/undefined means from the start.
export interface Store {
  // workspaces
  createWorkspace(input: { name: string; mode?: WorkspaceMode }): Promise<{
    workspace: Workspace;
    ownerKey: string;
  }>;
  getWorkspace(id: string): Promise<Workspace | null>;
  updateWorkspace(
    id: string,
    patch: Partial<Pick<Workspace, "name" | "mode" | "hopLimit" | "paused">>,
  ): Promise<Workspace | null>;
  verifyOwnerKey(workspaceId: string, key: string): Promise<boolean>;
  // Deletes the workspace and everything that belongs to it: agents, threads,
  // messages, tasks, activity, outbox rows, questions and event subscriptions.
  // Returns false when the workspace does not exist. Irreversible.
  deleteWorkspace(id: string): Promise<boolean>;

  // agents
  createAgent(
    workspaceId: string,
    input: {
      name: string;
      platform: string;
      role?: Agent["role"];
      description?: string;
      skills?: string[];
      wake?: WakeConfig;
    },
  ): Promise<{ agent: Agent; token: string }>;
  getAgent(id: string): Promise<Agent | null>;
  getAgentByToken(token: string): Promise<Agent | null>;
  listAgents(workspaceId: string): Promise<Agent[]>;
  updateAgent(
    id: string,
    patch: Partial<Pick<Agent, "name" | "description" | "skills" | "role" | "status" | "wake">>,
  ): Promise<Agent | null>;
  rotateAgentToken(id: string): Promise<{ token: string } | null>;
  touchAgent(id: string, at: string): Promise<void>;

  // threads and messages
  createThread(input: {
    workspaceId: string;
    subject: string;
    createdBy: string;
    taskId?: string;
  }): Promise<Thread>;
  getThread(id: string): Promise<Thread | null>;
  listThreads(workspaceId: string, opts?: { limit?: number; cursor?: string }): Promise<Thread[]>;
  postMessage(input: {
    workspaceId: string;
    threadId: string;
    fromAgentId: string | null;
    toAgentId: string | null;
    body: string;
    format: "markdown" | "text";
    hop: number;
  }): Promise<Message>;
  listMessages(threadId: string, opts?: { afterId?: string; limit?: number }): Promise<Message[]>;
  threadParticipants(threadId: string): Promise<string[]>;
  incrementThreadHops(threadId: string): Promise<number>;
  resetThreadHops(threadId: string): Promise<void>;
  // Fixed-window rate limiting: increments the agent's counter for the current
  // minute window and returns true while under maxPerMinute, false once exceeded.
  checkRateLimit(agentId: string, maxPerMinute: number): Promise<boolean>;
  getInbox(
    agentId: string,
    opts?: { since?: string; limit?: number; markRead?: boolean },
  ): Promise<Message[]>;

  // tasks
  createTask(input: {
    workspaceId: string;
    threadId?: string;
    title: string;
    brief: string;
    priority?: number;
    createdBy: string;
    assignedTo?: string;
  }): Promise<Task>;
  getTask(id: string): Promise<Task | null>;
  listTasks(
    workspaceId: string,
    opts?: { status?: TaskStatus; assignedTo?: string; limit?: number; cursor?: string },
  ): Promise<Task[]>;
  claimTask(taskId: string, agentId: string): Promise<Task | null>;
  updateTask(
    taskId: string,
    agentId: string | null,
    patch: { status?: TaskStatus; result?: string },
    note?: string,
  ): Promise<Task | null>;
  listTaskEvents(taskId: string): Promise<TaskEvent[]>;

  // activity
  logActivity(input: {
    workspaceId: string;
    agentId: string | null;
    kind: string;
    summary: string;
    refType?: ActivityEntry["refType"];
    refId?: string;
  }): Promise<ActivityEntry>;
  listActivity(
    workspaceId: string,
    opts?: { limit?: number; cursor?: string },
  ): Promise<ActivityEntry[]>;

  // wake outbox
  // enqueueWake dedupes per agent: if a pending row already exists for this
  // agent, return it unchanged instead of creating a second one. Bots read
  // their full inbox when they wake, so one pending nudge carries everything.
  // This is the coalescing guardrail that keeps wake costs flat on busy teams.
  enqueueWake(input: {
    workspaceId: string;
    agentId: string;
    payload: InboxNudgePayload;
  }): Promise<OutboxRow>;
  dueOutbox(nowIso: string, limit: number): Promise<OutboxRow[]>;
  markOutbox(
    id: string,
    patch: { status: OutboxStatus; lastError?: string; nextAttemptAt?: string; deliveredAt?: string },
  ): Promise<void>;
  listOutbox(workspaceId: string, opts?: { status?: OutboxStatus; limit?: number }): Promise<OutboxRow[]>;

  // human questions
  createQuestion(input: {
    workspaceId: string;
    agentId: string;
    question: string;
    context?: string;
    threadId?: string;
  }): Promise<HumanQuestion>;
  getQuestion(id: string): Promise<HumanQuestion | null>;
  answerQuestion(id: string, answer: string, visibleTo: "all" | "asker"): Promise<HumanQuestion | null>;
  listQuestions(workspaceId: string, opts?: { status?: HumanQuestion["status"] }): Promise<HumanQuestion[]>;
}

// Additive v2 lease primitives for the ticket 03 dispatcher. This interface
// is new; the v1 Store contract above is unchanged. Both store
// implementations implement it. Every finalize is fenced by the lease id so
// a stale worker can never overwrite a newer owner's outcome.
export interface StoreLeases {
  getOutboxRow(id: string): Promise<OutboxRow | null>;
  claimOutboxLease(id: string, leaseId: string, leaseUntil: string, now: string): Promise<OutboxRow | null>;
  settleOutboxSuccess(id: string, leaseId: string, now: string): Promise<"delivered" | "followup" | "lost">;
  settleOutboxFailure(id: string, leaseId: string, patch: { status: "pending" | "failed" | "skipped"; lastError: string; nextAttemptAt?: string }): Promise<boolean>;
}
